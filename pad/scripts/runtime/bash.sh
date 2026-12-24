#!/bin/bash
# Build the pad's bash for WASIX in a container: target/runtime/bash.wasm.
#
#   pad/scripts/runtime/bash.sh
#
# It is built with a C library of its own, made first from LIBC_COMMIT and
# libc.patch. What the compiler itself needs beside that, its builtins, comes
# from the registry's clang/clang, which the pad's mirror holds
# (pad/scripts/fetch-packages.mjs), and Wasmer's CLI, which unpacks it, from
# build-awk.mjs's downloads. CLANG_WEBC and WASMER_TAR name them if they are
# elsewhere.
set -euo pipefail
. "$(dirname "$0")/common.sh"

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
source_at "$WORK/bash" "$BASH_REPO" "$BASH_COMMIT"
git -C "$WORK/bash" checkout -q -f "$BASH_COMMIT"
git -C "$WORK/bash" apply "$HERE/bash.patch"
source_at "$WORK/libc" "$LIBC_REPO" "$LIBC_COMMIT"
git -C "$WORK/libc" checkout -q -f "$LIBC_COMMIT"
git -C "$WORK/libc" clean -qfd
git -C "$WORK/libc" apply "$HERE/libc.patch"
mkdir -p "$WORK/out"
podman run --rm -v "$WORK/bash":/in/bash:ro -v "$WORK/libc":/in/libc:ro -v "$HERE":/recipe:ro -v "$WORK/out":/out \
  -v "$CLANG_WEBC":/in/clang.webc:ro -v "$WASMER_TAR":/in/wasmer.tar.gz:ro \
  "$UBUNTU_IMAGE" bash /recipe/bash-build.sh
mv "$WORK/out/bash.wasm" "$WORK/bash.wasm"
ls -l "$WORK/bash.wasm"
