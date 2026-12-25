#!/bin/bash
# Keep what was changed in a checkout under target/runtime: its patch here is
# written again from it.
#
#   pad/scripts/runtime/save.sh [wasmer|sdk|libc|bash]...      all four, or those
set -euo pipefail
. "$(dirname "$0")/common.sh"
[ $# -gt 0 ] || set -- wasmer sdk libc bash
for name; do
  case $name in
    wasmer) patch=engine.patch ;;
    sdk | libc | bash) patch=$name.patch ;;
    *) echo "usage: $0 [wasmer|sdk|libc|bash]..." >&2; exit 2 ;;
  esac
  edits "$name" >"$HERE/$patch.new"
  [ -s "$HERE/$patch.new" ] || { echo "$WORK/$name has nothing changed: $patch is left as it is" >&2; rm "$HERE/$patch.new"; continue; }
  mv "$HERE/$patch.new" "$HERE/$patch"
  git hash-object "$HERE/$patch" >"$WORK/$name.patched"
  echo "  $patch: $(grep -c '^diff' "$HERE/$patch") files"
done
