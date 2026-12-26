#!/bin/bash
# On the box, every minute (ajar-watch.timer): is everything well, told to
# healthchecks.io, which mails the maintainer when it is told no — or is told
# nothing, which is how a box that has gone altogether is heard of.
#
# GitHub's monitor (.github/workflows/monitor.yml) asks for every five minutes
# and is given a run every six hours: 53 in its first fifteen days, one of
# them eighteen hours after the last. It is kept, as a second opinion.
#
# Two checks there, because one that is failing already has nothing more to
# say: a disk filling for a week must not be what hides an outage.
#
#   sites   what a visitor needs, asked by its public name (sites-up.sh)
#   box     the services, the disk and the memory, before they are an outage
#
# Their addresses are in /etc/ajar/watch.env, on the box alone: whoever has
# one can say that all is well. With neither it only prints. What is sent is
# the lines below: no pad, no person, no address but the sites' own.
#
#   deploy/watch/watch.sh           # what it finds, and tells
#   deploy/watch/check.sh           # that it notices each thing it is for
set -uo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
SITES_UP="${SITES_UP:-$HERE/sites-up.sh}"
STATE="${STATE_DIRECTORY:-/var/lib/ajar-watch}"
CGROUPS="${CGROUPS:-/sys/fs/cgroup/system.slice}"
MEMINFO="${MEMINFO:-/proc/meminfo}"
SERVICES="${SERVICES:-nginx ajar-relay ajar-wisp}"
# Percent of the disk, and of its inodes, that may be used. A deploy stages a
# second copy of the pad's 1.5 GB, so it wants room to spare.
DISK_MAX="${DISK_MAX:-85}"
# Percent of its own MemoryMax a service may hold for itself (not the page
# cache, which is given back), and of the machine's memory that must be left.
SERVICE_MEMORY_MAX="${SERVICE_MEMORY_MAX:-85}"
MEMORY_LEFT_MIN="${MEMORY_LEFT_MIN:-7}"

# tell <address> <what is wrong, or nothing>
tell() {
    [ -n "$1" ] || return 0
    local to=$1
    [ -z "$2" ] || to="$1/fail"
    # The address is as good as a password: curl reads it from its standard
    # input, not from arguments every user of the box can list.
    printf 'url = "%s"\n' "$to" | curl -fsS -m 10 --retry 3 -o /dev/null --data-raw "${2:-all is well}" -K - 2>/dev/null \
        || echo "could not tell healthchecks.io" >&2
}

# A number that reads as one, or nothing.
number() { [[ "${1:-}" =~ ^[0-9]+$ ]] && echo "$1"; }

box() {
    local service used what state restarts before anon max total left
    for service in $SERVICES; do
        state=$(systemctl is-active "$service" 2>/dev/null)
        # A deploy restarts them: a second look before it is called down.
        if [ "$state" != active ]; then
            sleep "${AGAIN:-5}"
            state=$(systemctl is-active "$service" 2>/dev/null)
        fi
        [ "$state" = active ] || echo "$service is ${state:-not there}"
        # Those systemd made after it died, which `systemctl restart` puts
        # back to nought. Said once: the next minute finds nothing new.
        restarts=$(number "$(systemctl show -p NRestarts --value "$service" 2>/dev/null)")
        before=$(number "$(cat "$STATE/$service.restarts" 2>/dev/null)")
        if [ -n "$restarts" ]; then
            [ -z "$before" ] || [ "$restarts" -le "$before" ] || echo "$service died and was started again"
            echo "$restarts" > "$STATE/$service.restarts"
        fi
        anon=$(number "$(sed -n 's/^anon //p' "$CGROUPS/$service.service/memory.stat" 2>/dev/null)")
        max=$(number "$(cat "$CGROUPS/$service.service/memory.max" 2>/dev/null)")
        if [ -n "$anon" ] && [ -n "$max" ] && [ "$max" -gt 0 ]; then
            used=$((anon * 100 / max))
            [ "$used" -lt "$SERVICE_MEMORY_MAX" ] || echo "$service holds $used% of the memory it may"
        fi
    done
    for what in space inodes; do
        used=$(df "$([ $what = space ] && echo -P || echo -Pi)" "${DISK:-/}" | awk 'NR == 2 { sub("%", "", $5); print $5 }')
        used=$(number "$used")
        if [ -z "$used" ]; then echo "the disk's $what could not be read"
        elif [ "$used" -ge "$DISK_MAX" ]; then echo "the disk's $what is $used% used"; fi
    done
    total=$(number "$(awk '/^MemTotal:/ { print $2 }' "$MEMINFO")")
    left=$(number "$(awk '/^MemAvailable:/ { print $2 }' "$MEMINFO")")
    if [ -z "$total" ] || [ -z "$left" ]; then echo "the machine's memory could not be read"
    elif [ $((left * 100 / total)) -lt "$MEMORY_LEFT_MIN" ]; then echo "$((left * 100 / total))% of the machine's memory is left"; fi
}

report=$(mktemp)
trap 'rm -f "$report"' EXIT
sites=""
# Three times over twenty seconds, which a restart is well inside.
if ! REPORT="$report" WAIT="${WAIT:-10}" bash "$SITES_UP" > /dev/null; then
    sites=$(cat "$report")
    [ -n "$sites" ] || sites="the check itself did not finish"
fi
boxed=$(box)

echo "sites: ${sites:-all is well}"
echo "box: ${boxed:-all is well}"
tell "${AJAR_WATCH_SITES_URL:-}" "$sites"
tell "${AJAR_WATCH_BOX_URL:-}" "$boxed"
# Finding something wrong is this having worked, not it failing.
exit 0
