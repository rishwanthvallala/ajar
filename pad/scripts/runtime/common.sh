# Read by engine.sh, bash.sh and programs.sh.
HERE=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
ROOT=$(cd "$HERE/../../.." && pwd)
. "$HERE/pins.env"
WORK=${RUNTIME_WORK:-$ROOT/target/runtime}
mkdir -p "$WORK"

# source_at <dir> <repo> <commit>: that commit, without its history.
source_at() {
  if [ ! -d "$1/.git" ]; then
    git init -q "$1"
    git -C "$1" remote add origin "$2"
  fi
  if [ "$(git -C "$1" rev-parse -q --verify HEAD 2>/dev/null)" != "$3" ]; then
    git -C "$1" fetch -q --depth 1 origin "$3"
    git -C "$1" checkout -q -f "$3"
  fi
}

# compiler: what the containers need beside Ubuntu's clang. The compiler's own
# builtins come from the registry's clang/clang, which the pad's mirror holds
# (pad/scripts/fetch-packages.mjs), and Wasmer's CLI, which unpacks it, from
# build-awk.mjs's downloads. CLANG_WEBC and WASMER_TAR name them if they are
# elsewhere.
compiler() {
  if [ -z "${CLANG_WEBC:-}" ]; then
    CLANG_WEBC=$(python3 -I - "$ROOT/pad/public" <<'P'
import json, sys
public = sys.argv[1]
held = json.load(open(f"{public}/packages/manifest.json"))
print(public + next(v for k, v in held.items() if "c127b7bfc0041d02" in k))
P
)
  fi
  WASMER_TAR=${WASMER_TAR:-$ROOT/target/awk/wasmer-7.5.0-arm64.tar.gz}
}

# library: the C library's source, as pins.env and libc.patch have it.
library() {
  source_at "$WORK/libc" "$LIBC_REPO" "$LIBC_COMMIT"
  git -C "$WORK/libc" checkout -q -f "$LIBC_COMMIT"
  git -C "$WORK/libc" clean -qfd
  git -C "$WORK/libc" apply "$HERE/libc.patch"
  IN=(-v "$WORK/libc":/in/libc:ro -v "$HERE":/recipe:ro -v "$CLANG_WEBC":/in/clang.webc:ro -v "$WASMER_TAR":/in/wasmer.tar.gz:ro)
}
