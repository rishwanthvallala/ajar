#!/usr/bin/env bash
# Are the sites up, as somebody outside would find them? Each thing asked
# three times, twenty seconds apart, before it is called down: one lost
# request is the internet, three in a minute is the site.
#
#   scripts/sites-up.sh          # exits 1, saying what is wrong, when something is
#
# Run every few minutes by .github/workflows/monitor.yml, which is what tells
# the maintainer, and at the end of a deploy. Written on 10 December, after
# three hours down that a person found by opening a page
# (docs/dev/operations.md).
#
# Everything is asked at once, and every question has a limit, so when nothing
# answers at all this says so within two minutes. Asked one after another it
# took twelve and more, and the monitor's job was stopped at ten having told
# nobody: a box that has gone altogether was the one outage it could not say.
set -uo pipefail

AJAR="${AJAR_SITE:-https://ajar.rishwanth.dev}"
PAD="${PAD_SITE:-https://code.rishwanth.dev}"
PREVIEW="${PREVIEW_SITE:-https://preview.rishwanth.dev}"
TRIES="${TRIES:-3}"
WAIT="${WAIT:-20}"
# Days a certificate must still have: certbot renews with thirty left, so
# under fourteen means renewing has been failing for a fortnight.
CERT_DAYS="${CERT_DAYS:-14}"

# What it is, its address, the status wanted, and a word the body must have.
# The first is the front, the relay and the pad store together: the one address
# that says all three work. The last is the egress server, which `pip install`
# goes through and no page needs: alive, it says that it wants a websocket.
asks=(
    "the relay, its pad store and the front|$AJAR/healthz?deep=1|200|ready"
    "the session page|$AJAR/|200|<title"
    "the pad's page|$PAD/|200|<title"
    "the pad's API|$PAD/api/limits|200|\"pad\""
    "the preview's page|$PREVIEW/.wasmer/host.html|200|"
    "the pad's way out, for pip|$PAD/wisp/|426|"
)

said=$(mktemp -d)
trap 'rm -rf "$said"' EXIT
wrong=()

# ask <n>: what is wrong with its answer, in $said/<n>, or nothing there.
ask() {
    local what url want word body code
    IFS='|' read -r what url want word <<<"${asks[$1]}"
    body=$(curl -sS -m 20 -o - -w '\n%{http_code}' "$url" 2>&1)
    code=${body##*$'\n'}
    body=${body%$'\n'*}
    if [ "$code" = "$want" ] && { [ -z "$word" ] || grep -q -- "$word" <<<"$body"; }; then
        rm -f "$said/$1"
    else
        echo "answered ${code:-nothing}$([ "$code" = "$want" ] || [ -z "$code" ] || echo ", not $want"): $(head -c 160 <<<"$body" | tr '\n' ' ')" > "$said/$1"
    fi
}

for n in "${!asks[@]}"; do : > "$said/$n"; done
for try in $(seq "$TRIES"); do
    [ "$try" = 1 ] || sleep "$WAIT"
    for n in "${!asks[@]}"; do
        if [ -e "$said/$n" ]; then ask "$n" & fi
    done
    wait
    [ -n "$(ls "$said")" ] || break
done
for n in "${!asks[@]}"; do
    IFS='|' read -r what url _ <<<"${asks[$n]}"
    if [ -e "$said/$n" ]; then
        echo "DOWN  $what — $(cat "$said/$n")"
        wrong+=("$what ($url) $(cat "$said/$n")")
    else
        echo "ok    $what"
    fi
done

for site in "$AJAR" "$PAD" "$PREVIEW"; do
    # Whoever signed it: an answer with a certificate nobody takes is said above.
    curl -skv -m 10 -o /dev/null "$site/" 2>&1 | sed -n 's/^\*  *expire date: //p' > "$said/${site#https://}" &
done
wait
for site in "$AJAR" "$PAD" "$PREVIEW"; do
    host=${site#https://}
    ends=$(cat "$said/$host")
    [ -n "$ends" ] || continue # said above: it did not answer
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
