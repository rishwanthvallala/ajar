#!/bin/bash
# Build the programs the pad fetches when they are first used, from source and
# in a container: target/runtime/programs/<name>.wasm, and beside each the
# files it needs, in <name>/.
#
#   pad/scripts/runtime/programs.sh [name...]      all of them, or those named
#
# Downloads about 60 MB the first time, kept in target/runtime/sources.
# pack.mjs packs what this makes; build.sh runs both.
set -euo pipefail
. "$(dirname "$0")/common.sh"
. "$HERE/programs.env"
compiler
library
mkdir -p "$WORK/sources" "$WORK/programs"
while read -r name version sum url; do
  [ -n "$name" ] || continue
  file="$WORK/sources/$name-$version.${url##*.tar.}"
  if [ ! -s "$file" ]; then
    curl -fsSL --retry 3 -o "$file.part" "$url"
    mv "$file.part" "$file"
  fi
  if ! echo "$sum  $file" | shasum -a 256 -c - >/dev/null; then
    echo "$file is not the source this was made with" >&2
    exit 1
  fi
done <<<"$SOURCES"
podman run --rm "${IN[@]}" -v "$WORK/sources":/in/sources:ro -v "$WORK/programs":/out \
  "$UBUNTU_IMAGE" bash /recipe/programs-build.sh "$@"
ls -l "$WORK"/programs/*.wasm
