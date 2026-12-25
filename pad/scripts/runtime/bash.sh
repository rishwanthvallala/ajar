#!/bin/bash
# Build the pad's bash for WASIX in a container: target/runtime/bash.wasm.
#
#   pad/scripts/runtime/bash.sh
#
# It is built with a C library of its own, made first (toolchain.sh).
set -euo pipefail
. "$(dirname "$0")/common.sh"

compiler
patched bash "$BASH_REPO" "$BASH_COMMIT" bash.patch
library
mkdir -p "$WORK/out"
podman run --rm -v "$WORK/bash":/in/bash:ro -v "$WORK/out":/out "${IN[@]}" "$UBUNTU_IMAGE" bash /recipe/bash-build.sh
mv "$WORK/out/bash.wasm" "$WORK/bash.wasm"
ls -l "$WORK/bash.wasm"
