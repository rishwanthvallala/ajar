#!/usr/bin/env bash
# The bucket the backups go to, made once, from any machine: its place, its
# lock and its lifecycle. Run again, it puts the last two back as they are here.
#
#   deploy/backup/setup-r2.sh <account id> [bucket]
#
# It asks for a Cloudflare token that may administer R2, which is wanted for
# this alone: delete it afterwards. The box has another, for this bucket's
# files only (docs/dev/operations.md, "The backups").
set -euo pipefail
ACCOUNT="${1:-}"
BUCKET="${2:-ajar-backups}"
[[ "$ACCOUNT" =~ ^[0-9a-f]{32}$ ]] || { echo "usage: $0 <account id: 32 letters and digits, on R2's overview page> [bucket]" >&2; exit 2; }
API="https://api.cloudflare.com/client/v4/accounts/$ACCOUNT/r2/buckets"

# Nothing under these can be deleted or replaced for 28 days, by anybody, with
# any key: Litestream keeps 30 (litestream.yml), and backup.py sends a file
# again when its lock runs out. All of what Litestream makes but level 0, the
# last hour in ten-second pieces, which it tidies away once level 1 has them.
LOCKED="blobs/ counts/ db/accounts/0001/ db/accounts/0002/ db/accounts/0003/ db/accounts/0009/ db/store/0001/ db/store/0002/ db/store/0003/ db/store/0009/"
LOCK_DAYS=28
# And these go by themselves, longer after the last time they were sent than a
# database that could name them is kept. Not db/: Litestream sees to its own,
# and keeps the newest however old it is.
EXPIRE_DAYS=65

[ -n "${CLOUDFLARE_API_TOKEN:-}" ] || { read -rsp "the R2 admin token's value (not shown): " CLOUDFLARE_API_TOKEN; echo; }

# ask <method> <path> <body>: the token by curl's standard input, not in what
# every user of this machine can list.
ask() {
    printf 'header = "Authorization: Bearer %s"\n' "$CLOUDFLARE_API_TOKEN" \
        | curl -sS -m 30 -X "$1" "$API$2" -H "Content-Type: application/json" ${3:+--data-raw "$3"} -K -
}
# good <what> <answer>
good() {
    python3 -c 'import json, sys
answer = json.loads(sys.argv[2])
if not answer.get("success"):
    sys.exit("%s: %s" % (sys.argv[1], "; ".join(e.get("message", "") for e in answer.get("errors", [])) or answer))
print("  " + sys.argv[1])' "$1" "$2"
}

if [[ "$(ask GET "/$BUCKET")" != *'"success":true'* && "$(ask GET "/$BUCKET")" != *'"success": true'* ]]; then
    good "$BUCKET is made, in Asia" "$(ask POST "" "{\"name\": \"$BUCKET\", \"locationHint\": \"apac\"}")"
fi
good "what is in it is locked for $LOCK_DAYS days" "$(ask PUT "/$BUCKET/lock" "$(python3 -c 'import json, sys
print(json.dumps({"rules": [{"id": "keep " + p, "enabled": True, "prefix": p,
    "condition": {"type": "Age", "maxAgeSeconds": int(sys.argv[2]) * 86400}} for p in sys.argv[1].split()]}))' "$LOCKED" "$LOCK_DAYS")")"
good "files no longer sent go after $EXPIRE_DAYS days" "$(ask PUT "/$BUCKET/lifecycle" "$(python3 -c 'import json, sys
print(json.dumps({"rules": [{"id": "expire " + p, "enabled": True, "conditions": {"prefix": p},
    "deleteObjectsTransition": {"condition": {"type": "Age", "maxAge": int(sys.argv[1]) * 86400}}} for p in ("blobs/", "counts/")]
  + [{"id": "unfinished uploads", "enabled": True, "conditions": {"prefix": ""},
    "abortMultipartUploadsTransition": {"condition": {"type": "Age", "maxAge": 86400}}}]}))' "$EXPIRE_DAYS")")"
echo "  its rules, as Cloudflare has them:"
ask GET "/$BUCKET/lock" | python3 -c 'import json, sys
for r in json.load(sys.stdin)["result"]["rules"]: print("    %-20s %s" % (r.get("prefix"), r["condition"]))'
