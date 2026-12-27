#!/usr/bin/env bash
# The container image, built and asked for what a visitor would ask it.
#
#   scripts/image-check.sh            # with docker, or podman where docker does not answer
#
# Some four minutes from nothing, most of it the relay's release build.
# .github/workflows/image.yml runs it when something the image is made of changes.
set -euo pipefail
cd "$(dirname "$0")/.."
# One that answers: a docker command with no engine behind it asks the keychain
# for a login, and waits.
engine=''
for it in docker podman; do
    if command -v "$it" >/dev/null && "$it" info >/dev/null 2>&1; then engine=$it; break; fi
done
[ -n "$engine" ] || { echo "neither docker nor podman answers here" >&2; exit 2; }
"$engine" build -t ajar-relay-check .
box=$("$engine" run -d -p 127.0.0.1::8787 ajar-relay-check)
trap '"$engine" rm -f "$box" >/dev/null' EXIT
at=http://$("$engine" port "$box" 8787 | head -1)

failed=0
ok() { echo "ok    $1"; }
bad() { echo "FAIL  $1" >&2; failed=1; }

ready=''
for _ in $(seq 40); do
    ready=$(curl -s -m 5 "$at/healthz?deep=1" || true)
    [ "$ready" = ready ] && break
    sleep 0.5
done
if [ "$ready" != ready ]; then
    bad "the relay never said it was ready: '${ready:-nothing}'"
    "$engine" logs "$box" 2>&1 | tail -20 >&2
    exit 1
fi
ok "it starts, and reads both its databases"
page=$(curl -s -m 5 "$at/")
script=$(grep -oE '/assets/[A-Za-z0-9_.-]+\.js' <<<"$page" | head -1 || true)
[ -n "$script" ] && [ "$(curl -s -m 5 -o /dev/null -w '%{http_code}' "$at$script")" = 200 ] && ok "it serves the page and its script" || bad "the page, or its script ($script)"
[ "$(curl -s -m 5 -H 'Accept-Encoding: br' -o /dev/null -D - "$at$script" | tr -d '\r' | grep -ci '^content-encoding: br')" = 1 ] && ok "compressed" || bad "the script goes out as it is"
curl -s -m 5 "$at/install.sh" | head -1 | grep -q '^#!' && ok "it serves the installer" || bad "the installer"
curl -s -m 5 "$at/api/" | grep -q pad && ok "it says how its API is used" || bad "GET /api/"
name=image-check-$RANDOM
code=$(curl -s -m 5 -o /dev/null -w '%{http_code}' -X PUT --data-binary hello "$at/api/pad/$name/files/a.txt")
[ "$code" = 200 ] && [ "$(curl -s -m 5 "$at/api/pad/$name/files/a.txt")" = hello ] && ok "it keeps a pad" || bad "a file put in a pad ($code)"
exit "$failed"
