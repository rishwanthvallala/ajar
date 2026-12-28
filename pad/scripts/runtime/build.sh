#!/bin/bash
# Build what the pad runs and the registry has not, and put it into the pad:
# the one command after a change to a patch or a version here.
#
#   pad/scripts/runtime/build.sh                       everything
#   pad/scripts/runtime/build.sh engine|bash|first|<program>...   those
#
# Then try it (npm run dev --workspace=ajar-pad), run the pad's checks, and
# commit built.json with the change. README.md, "Changing it", has the rest.
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
PROGRAMS=(make git vim less perl procps lua zsh man)
[ $# -gt 0 ] || set -- engine bash first "${PROGRAMS[@]}"
engine='' bash='' programs=()
for name; do
  case $name in
    engine) engine=1 ;;
    bash) bash=1 ;;
    first) ;; # pack.mjs makes it, of the mirror's python
    *)
      if [[ " ${PROGRAMS[*]} " != *" $name "* ]]; then
        echo "usage: $0 [engine] [bash] [first]$(printf ' [%s]' "${PROGRAMS[@]}")" >&2
        exit 2
      fi
      programs+=("$name")
      ;;
  esac
done

# The engine is Rust and shares nothing with the rest, which share a C library.
if [ -n "$engine" ]; then
  mkdir -p "$here/../../../target/programs"
  log=$here/../../../target/programs/engine.log
  bash "$here/engine.sh" >"$log" 2>&1 &
  building=$!
fi
if [ -n "$bash" ]; then bash "$here/bash.sh"; fi
if [ ${#programs[@]} -gt 0 ]; then bash "$here/programs.sh" "${programs[@]}"; fi
if [ -n "$engine" ]; then
  echo "  waiting for the engine: $log"
  wait "$building" || { tail -40 "$log" >&2; exit 1; }
fi
node "$here/pack.mjs" "$@"
echo "  in the pad; built.json names them, and is to be committed"
