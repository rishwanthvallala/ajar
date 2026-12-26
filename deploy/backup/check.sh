#!/usr/bin/env bash
# check.py, with what it needs: a relay built for Linux and the pinned
# Litestream. On a Mac in podman, with the relay a deploy built there.
#
#   deploy/backup/check.sh [ajar-relay]
set -euo pipefail
cd "$(dirname "$0")/../.."
# What /privacy is to say once anything is copied: it still fits the page, or is in it.
git apply --check deploy/backup/privacy.patch 2>/dev/null || git apply --check -R deploy/backup/privacy.patch \
    || { echo "deploy/backup/privacy.patch no longer fits pad/public/privacy.html" >&2; exit 1; }
if [ "$(uname)" = Linux ]; then
    litestream=$(deploy/backup/fetch-litestream.sh "$(uname -m)")
    exec python3 deploy/backup/check.py "${1:-target/debug/ajar-relay}" "$litestream"
fi
relay="${1:-target/container/release/ajar-relay}"
[ -f "$relay" ] || { echo "no relay for Linux at $relay: deploy.sh builds it, or name one" >&2; exit 1; }
litestream=$(deploy/backup/fetch-litestream.sh "$(uname -m)")
exec podman run --rm -v "$PWD:/src:ro" -w /src -e PYTHONDONTWRITEBYTECODE=1 docker.io/library/python:3.12-slim \
    python3 deploy/backup/check.py "$relay" "$litestream"
