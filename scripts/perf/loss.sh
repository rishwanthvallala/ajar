#!/bin/bash
# How long nginx takes to send the pad's largest package's worth, 9.74 MB, over
# a line of 31 Mbit/s and 22 ms that loses packets, by how it recovers from them
# (deploy/network.sh; docs/dev/operations.md, "Lost packets").
#
#   scripts/perf/loss.sh cubic "0% 1%"     # about a minute and a half
#   scripts/perf/loss.sh bbr "0% 1% 3% 6%"
#
# Needs the lab's image (scripts/perf/lab.sh builds it) and, for bbr, the module
# in the kernel podman runs on: `podman machine ssh sudo modprobe tcp_bbr`.
set -euo pipefail
cd "$(dirname "$0")/../.."
exec podman run --rm --privileged -i localhost/ajar-bench-nginx:latest bash -s "${1:-cubic}" "${2:-1%}" "${3:-4}" <<'INSIDE'
set -euo pipefail
# Loopback made to send as a network does: whole 64 kB pieces would each be lost as one.
ip link set lo mtu 1500 gso_max_segs 1 gso_max_size 1500
head -c 9743281 /dev/urandom > /tmp/f
echo 'events{} http{sendfile on; tcp_nopush on; tcp_nodelay on; access_log off; server{listen 8443; root /tmp;}}' > /tmp/n.conf
echo "$1" > /proc/sys/net/ipv4/tcp_congestion_control
nginx -c /tmp/n.conf
for loss in $2; do
    tc qdisc del dev lo root 2>/dev/null || true
    tc qdisc add dev lo root handle 1: prio
    tc qdisc add dev lo parent 1:3 handle 30: netem rate 31mbit delay 22ms loss "$loss" limit 200
    tc filter add dev lo protocol ip parent 1:0 prio 3 u32 match ip sport 8443 0xffff flowid 1:3
    took=""
    for _ in $(seq "$3"); do took="$took $(curl -s -m 60 -o /dev/null -w '%{time_total}' http://127.0.0.1:8443/f || echo '(cut off)')"; done
    echo "$1, $loss lost:$took"
done
INSIDE
