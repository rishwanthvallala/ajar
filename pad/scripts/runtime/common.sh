# Read by engine.sh and bash.sh.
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
