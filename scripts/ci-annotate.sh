#!/usr/bin/env bash
# Run a command in CI; if it fails, the end of its output becomes an annotation.
#
#   scripts/ci-annotate.sh "<title>" <command> [args...]
#
# A job's log can only be read signed in, and its annotations can be read by
# anyone through the API and on the run's page — which is the difference
# between a macOS-only failure being diagnosable from a terminal or not. An
# annotation keeps about its first 4 KB, so this is the *end* of the output:
# colour codes and the build's size tables out, the last 3.5 KB of what is left.
#
# With CI_LIMIT (`40m`), a command that never ends is stopped then, before the
# job's own limit: a job that GitHub cancels leaves no annotation, so nobody
# could say which suite had stopped (22 December). Not for the deploy, which is
# not to be cut off half way; and macOS has no `timeout`.
# `-a`: one byte that is no text, and grep said only that the log was binary (1 January).
set -o pipefail
title=$1
shift
limit=()
[ -n "${CI_LIMIT:-}" ] && command -v timeout >/dev/null && limit=(timeout -k 30 "$CI_LIMIT")
${limit[@]+"${limit[@]}"} "$@" 2>&1 | tee ci.log || {
  status=$?
  LC_ALL=C sed -E 's/\x1b\[[0-9;]*[A-Za-z]//g' ci.log \
    | grep -a -v -E '^dist/|│ gzip|chunks are larger|dynamic import|manualChunks|chunkSizeWarningLimit|codeSplitting|^\s*$' \
    | tail -c 3500 | sed 's/%/%25/g' \
    | awk 'BEGIN { ORS = "%0A" } { gsub(/\r/, "%0D"); print }' > ci-tail.txt
  echo "::error title=${title}::$(cat ci-tail.txt)"
  exit "$status"
}
