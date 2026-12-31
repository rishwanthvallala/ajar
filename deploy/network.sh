#!/bin/bash
# On the box, as root, by every deploy: how what it sends recovers from a lost
# packet. Linux's default, CUBIC, takes a loss for a full line and slows down;
# BBR goes by the speed the line has shown. On a line that loses 1 in 100 the
# pad's largest package takes 15 s with the one and 2.8 s with the other
# (docs/dev/operations.md, "Lost packets").
#
# For connections made from here on; nothing is restarted. A kernel without BBR
# keeps what it has, and says so: slower on such a line, and no reason to stop
# a deploy.
#
# To undo: remove the two files, then `sysctl -w net.ipv4.tcp_congestion_control=cubic`,
# and take the call out of deploy.sh, or the next deploy puts them back.
set -euo pipefail
MODULES=/etc/modules-load.d/ajar-network.conf
SETTINGS=/etc/sysctl.d/90-ajar-network.conf
now() { cat /proc/sys/net/ipv4/tcp_congestion_control; }
before=$(now)
modprobe tcp_bbr 2>/dev/null || true
if grep -qw bbr /proc/sys/net/ipv4/tcp_available_congestion_control &&
    echo bbr > /proc/sys/net/ipv4/tcp_congestion_control; then
    # And after a restart: the module first, which the setting needs.
    echo tcp_bbr > "$MODULES"
    echo 'net.ipv4.tcp_congestion_control = bbr' > "$SETTINGS"
    [ "$before" = bbr ] || echo "  what is sent recovers from lost packets with bbr now; it was $before"
else
    rm -f "$MODULES" "$SETTINGS"
    echo "  WARNING: this kernel has no bbr; $(now) stays, slow on lines that lose packets (operations.md, \"Lost packets\")" >&2
fi
