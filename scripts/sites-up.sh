#!/usr/bin/env bash
# Are the sites up, as somebody outside would find them? Each thing asked
# three times, twenty seconds apart, before it is called down: one lost
# request is the internet, three in a minute is the site.
#
#   scripts/sites-up.sh          # exits 1, saying what is wrong, when something is
#
# Run every few minutes by .github/workflows/monitor.yml, which is what tells
# the maintainer. Written on 10 December, after three hours down that a
# person found by opening a page (docs/dev/operations.md).
set -uo pipefail

AJAR="${AJAR_SITE:-https://ajar.rishwanth.dev}"
PAD="${PAD_SITE:-https://code.rishwanth.dev}"
PREVIEW="${PREVIEW_SITE:-https://preview.rishwanth.dev}"
TRIES="${TRIES:-3}"
WAIT="${WAIT:-20}"
# Days a certificate must still have: certbot renews with thirty left, so
# under fourteen means renewing has been failing for a fortnight.
CERT_DAYS="${CERT_DAYS:-14}"

wrong=()

# `asked <what it is> <url> <status wanted> [a word the body must have]`
asked() {
    local what=$1 url=$2 want=$3 word=${4:-} said=""
    for try in $(seq "$TRIES"); do
        local body code
        body=$(curl -sS -m 20 -o - -w '\n%{http_code}' "$url" 2>&1)
        code=${body##*$'\n'}
        body=${body%$'\n'*}
        if [ "$code" = "$want" ] && { [ -z "$word" ] || grep -q -- "$word" <<<"$body"; }; then
            echo "ok    $what"
            return 0
        fi
        said="answered ${code:-nothing}$([ "$code" = "$want" ] || [ -z "$code" ] || echo ", not $want"): $(head -c 160 <<<"$body" | tr '\n' ' ')"
        [ "$try" = "$TRIES" ] || sleep "$WAIT"
    done
    echo "DOWN  $what — $said"
    wrong+=("$what ($url) $said")
}

# The front, the relay and the pad store together: the one address that says
# all three work.
asked "the relay, its pad store and the front" "$AJAR/healthz?deep=1" 200 ready
asked "the session page" "$AJAR/" 200 "<title"
asked "the pad's page" "$PAD/" 200 "<title"
asked "the pad's API" "$PAD/api/limits" 200 '"pad"'
asked "the preview's page" "$PREVIEW/.wasmer/host.html" 200

for site in "$AJAR" "$PAD" "$PREVIEW"; do
    host=${site#https://}
    ends=$(echo | openssl s_client -servername "$host" -connect "$host:443" 2>/dev/null | openssl x509 -noout -enddate 2>/dev/null | cut -d= -f2)
    if [ -z "$ends" ]; then
        # Said above, if the site is down; a certificate that cannot be read
        # on a site that answers is its own trouble.
        continue
    fi
    left=$(( ($(date -d "$ends" +%s 2>/dev/null || date -j -f '%b %e %T %Y %Z' "$ends" +%s) - $(date +%s)) / 86400 ))
    if [ "$left" -lt "$CERT_DAYS" ]; then
        echo "SOON  $host's certificate ends in $left days"
        wrong+=("$host's certificate ends in $left days ($ends): renewing is failing")
    else
        echo "ok    $host's certificate has $left days"
    fi
done

if [ ${#wrong[@]} -gt 0 ]; then
    {
        echo "wrong:"
        printf -- '- %s\n' "${wrong[@]}"
    } > "${REPORT:-/dev/stderr}"
    exit 1
fi
