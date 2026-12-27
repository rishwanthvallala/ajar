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

# edits <name>: how that checkout differs from its source, as a patch. Of the
# SDK only its Rust: engine.sh changes the rest of it for each build.
edits() {
  local within=(.)
  [ "$1" != sdk ] || within=(rust js/bindgen)
  git -C "$WORK/$1" add -AN "${within[@]}"
  git -C "$WORK/$1" diff --no-ext-diff --no-color -- "${within[@]}"
}

# patched <name> <repo> <commit> <patch>: that source, with the patch here in
# it. What was changed in the checkout since and not saved stops it, as this
# would throw it away.
patched() {
  source_at "$WORK/$1" "$2" "$3"
  if [ -e "$WORK/$1.patched" ] && [ "$(edits "$1" | git hash-object --stdin)" != "$(cat "$WORK/$1.patched")" ] &&
    [ "$(edits "$1" | git hash-object --stdin)" != "$(git hash-object "$HERE/$4")" ]; then
    echo "$WORK/$1 has changes that $4 has not." >&2
    echo "Keep them: $HERE/save.sh $1    Or drop them: rm $WORK/$1.patched" >&2
    exit 1
  fi
  git -C "$WORK/$1" checkout -q -f "$3"
  # Not what is ignored: that is what the last build made, and the next goes on from.
  git -C "$WORK/$1" reset -q
  git -C "$WORK/$1" clean -qfd
  git -C "$WORK/$1" apply "$HERE/$4"
  edits "$1" | git hash-object --stdin >"$WORK/$1.patched"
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
  patched libc "$LIBC_REPO" "$LIBC_COMMIT" libc.patch
  IN=(-v "$WORK/libc":/in/libc:ro -v "$HERE":/recipe:ro -v "$CLANG_WEBC":/in/clang.webc:ro -v "$WASMER_TAR":/in/wasmer.tar.gz:ro)
}
