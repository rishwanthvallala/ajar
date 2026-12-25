#!/bin/bash
# Build the pad's bash for WASIX in a container: target/runtime/bash.wasm.
#
#   pad/scripts/runtime/bash.sh
#
# It is built with a C library of its own, made first (toolchain.sh).
set -euo pipefail
. "$(dirname "$0")/common.sh"

compiler
source_at "$WORK/bash" "$BASH_REPO" "$BASH_COMMIT"
git -C "$WORK/bash" checkout -q -f "$BASH_COMMIT"
git -C "$WORK/bash" apply "$HERE/bash.patch"
library
mkdir -p "$WORK/out"
podman run --rm -v "$WORK/bash":/in/bash:ro -v "$WORK/out":/out "${IN[@]}" "$UBUNTU_IMAGE" bash /recipe/bash-build.sh
mv "$WORK/out/bash.wasm" "$WORK/bash.wasm"
ls -l "$WORK/bash.wasm"
