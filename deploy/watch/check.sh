#!/bin/bash
# That the box's watcher (watch.sh) notices each thing it is for and tells the
# right one of its two addresses, with a box made of stand-ins: systemctl, df,
# curl and sites-up.sh by name, and files where the kernel keeps its own.
# Seconds, no network, a Mac or Linux.
#
#   deploy/watch/check.sh
set -uo pipefail
cd "$(dirname "$0")"
box=$(mktemp -d)
trap 'rm -rf "$box"' EXIT
mkdir -p "$box"/{bin,state,cgroups/ajar-relay.service}
cat > "$box/bin/systemctl" <<'S'
#!/bin/bash
case "$1" in
    is-active) if [ "$2" = "$(cat "$BOX/stopped" 2>/dev/null)" ]; then echo failed; exit 3; fi; echo active ;;
    show) cat "$BOX/restarts" ;;
esac
S
cat > "$box/bin/df" <<'S'
#!/bin/bash
echo "Filesystem 1024-blocks Used Available Capacity Mounted on"
if [ "$1" = -Pi ]; then echo "/dev/root 100 1 1 $(cat "$BOX/inodes")% /"; else echo "/dev/root 100 1 1 $(cat "$BOX/space")% /"; fi
S
# What it was told: the address, which it reads as watch.sh gives it, and the body.
cat > "$box/bin/curl" <<'S'
#!/bin/bash
while [ $# -gt 0 ]; do [ "$1" != --data-raw ] || body=$2; shift; done
echo "$(sed -n 's/^url = "\(.*\)"$/\1/p') $body" >> "$BOX/told"
S
cat > "$box/sites-up.sh" <<'S'
[ ! -s "$BOX/down" ] || { cat "$BOX/down" > "$REPORT"; exit 1; }
[ ! -e "$BOX/broken" ] || exit 1
S
chmod +x "$box"/bin/*

well() {
    rm -f "$box"/{stopped,down,broken}
    echo 0 > "$box/restarts"; echo 40 > "$box/space"; echo 3 > "$box/inodes"
    echo 536870912 > "$box/cgroups/ajar-relay.service/memory.max"
    printf 'anon 60000000\nfile 470000000\n' > "$box/cgroups/ajar-relay.service/memory.stat"
    printf 'MemTotal: 1000000 kB\nMemFree: 10000 kB\nMemAvailable: 500000 kB\n' > "$box/meminfo"
}
watch() {
    : > "$box/told"
    said=$(env BOX="$box" PATH="$box/bin:$PATH" STATE_DIRECTORY="$box/state" CGROUPS="$box/cgroups" MEMINFO="$box/meminfo" \
        SITES_UP="$box/sites-up.sh" AGAIN=0 AJAR_WATCH_SITES_URL="${SITES-https://hc/sites}" AJAR_WATCH_BOX_URL="${BOXED-https://hc/box}" \
        bash ./watch.sh 2>&1)
}
failed=0
# told <what this shows> <line it was to be told>...
told() {
    local what=$1 line
    shift
    for line in "$@"; do
        if ! grep -qxF -- "$line" "$box/told"; then
            echo "FAIL  $what: not told \"$line\", but:"; sed 's/^/        /' "$box/told"; echo "$said" | sed 's/^/        | /'
            failed=1
            return
        fi
    done
    echo "ok    $what"
}

SITES_WELL="https://hc/sites all is well" BOX_WELL="https://hc/box all is well"
well; watch
told "all well is told to both, a page cache that fills a service's memory with it" "$SITES_WELL" "$BOX_WELL"
well; echo "- the pad's page answered 502" > "$box/down"; watch
told "a site that is down, to the sites' alone" "https://hc/sites/fail - the pad's page answered 502" "$BOX_WELL"
well; touch "$box/broken"; watch
told "a check that did not finish is not well" "https://hc/sites/fail the check itself did not finish"
well; echo nginx > "$box/stopped"; watch
told "a service that stopped" "https://hc/box/fail nginx is failed" "$SITES_WELL"
well; watch; echo 2 > "$box/restarts"; SERVICES=ajar-relay watch
told "a service that died and came back" "https://hc/box/fail ajar-relay died and was started again"
SERVICES=ajar-relay watch
told "which is said once" "$BOX_WELL"
well; SERVICES=ajar-relay watch
told "and a deploy's own restart is not one" "$BOX_WELL"
well; echo 85 > "$box/space"; watch
told "a disk that is filling" "https://hc/box/fail the disk's space is 85% used"
well; echo 97 > "$box/inodes"; watch
told "or has no more room for files" "https://hc/box/fail the disk's inodes is 97% used"
well; echo "" > "$box/space"; watch
told "a disk that cannot be read is not well" "https://hc/box/fail the disk's space could not be read"
well; echo "anon 480000000" > "$box/cgroups/ajar-relay.service/memory.stat"; watch
told "a relay near its limit" "https://hc/box/fail ajar-relay holds 89% of the memory it may"
well; printf 'MemTotal: 1000000 kB\nMemAvailable: 30000 kB\n' > "$box/meminfo"; watch
told "a machine nearly out of memory" "https://hc/box/fail 3% of the machine's memory is left"
well; SITES="" BOXED="" watch
if [ ! -s "$box/told" ] && [ "$said" = $'sites: all is well\nbox: all is well' ]; then echo "ok    with no address it only prints"
else echo "FAIL  with no address it only prints: $said"; failed=1; fi
exit $failed
