#!/bin/bash
# The release before this one, kept on the box to go back to. deploy.sh runs
# this there, as root:
#
#   release.sh keep <commit>   before <commit> goes in: what is served now, if its deploy's checks passed
#   release.sh well            this one's checks passed
#   release.sh back            the kept one, served again
#
# What a release is: the pages, the relay with its unit and limits, the egress
# server, and nginx's settings. Not the databases, which nothing takes back
# (docs/dev/operations.md, "Going back"), nor what is put on the box by hand. A
# file that both releases have is on the disk once: they are links to it.
#
# ROOT is for check.sh, which tries it in a folder.
set -euo pipefail
ROOT="${ROOT:-}"
live=$ROOT/srv/ajar kept=$ROOT/srv/ajar-before
files="usr/local/bin/ajar-relay etc/systemd/system/ajar-relay.service etc/systemd/system/ajar-wisp.service etc/ajar/limits.env etc/nginx/nginx.conf"
folders="etc/nginx/ajar"
said() { cat "$live/$1" 2>/dev/null || true; }

keep() {
    local commit; commit=$(said deployed)
    # One that was cut off, or whose checks failed, is not one to go back to: the
    # one kept before it still is.
    if [ -z "$commit" ] || [ "$commit" != "$(said well)" ]; then
        echo "  what is served was not found well when it was deployed; what was kept before it stays kept"
        return
    fi
    # The same again: keeping it would lose the one before.
    [ "$commit" != "$1" ] || return 0
    rm -rf "$kept.new"
    (umask 077 && mkdir -p "$kept.new/srv")
    # Links, and safe as such: a deploy writes a changed file beside the old one
    # and renames it into place.
    rsync -a --link-dest="$live/" "$live/" "$kept.new/srv/ajar/"
    for it in $files $folders; do
        [ -e "$ROOT/$it" ] || continue
        mkdir -p "$kept.new/$(dirname "$it")"
        cp -Rp "$ROOT/$it" "$kept.new/$it"
    done
    echo "$commit" > "$kept.new/commit"
    rm -rf "$kept"
    mv "$kept.new" "$kept"
    echo "  ${commit:0:7} is kept, to go back to"
}

# What the pages name first, then the pages, then what is gone: deploy.sh's
# `place`, which says why.
place() {
    rsync -a --checksum --exclude '*.html*' --exclude '/sw.js*' --exclude '/packages/*.json*' "$1/" "$2/"
    rsync -a --delete-after "$1/" "$2/"
}

back() {
    local commit relay='' wisp='' front='' it
    commit=$(cat "$kept/commit" 2>/dev/null) || { echo "  no release is kept here to go back to" >&2; exit 1; }
    diff -rq "$kept/srv/ajar/wisp" "$live/wisp" >/dev/null 2>&1 || wisp=1
    for it in $files; do
        [ -e "$kept/$it" ] || continue
        cmp -s "$kept/$it" "$ROOT/$it" && continue
        case $it in *ajar-wisp*) wisp=1 ;; *nginx*) front=1 ;; *) relay=1 ;; esac
        cp -p "$kept/$it" "$ROOT/$it.back"
        # Kept until nginx has been asked whether it takes the other
        case $it in *nginx*) cp -p "$ROOT/$it" "$ROOT/$it.now" ;; esac
        mv "$ROOT/$it.back" "$ROOT/$it"
    done
    if [ -d "$kept/etc/nginx/ajar" ] && ! diff -rq "$kept/etc/nginx/ajar" "$ROOT/etc/nginx/ajar" >/dev/null 2>&1; then
        front=1
        rm -rf "$ROOT/etc/nginx/ajar.now"
        mv "$ROOT/etc/nginx/ajar" "$ROOT/etc/nginx/ajar.now"
        cp -Rp "$kept/etc/nginx/ajar" "$ROOT/etc/nginx/ajar"
    fi
    place "$kept/srv/ajar/web" "$live/web"
    place "$kept/srv/ajar/pad" "$live/pad"
    systemctl daemon-reload
    if [ -n "$wisp" ]; then
        rsync -a --checksum --delete "$kept/srv/ajar/wisp/" "$live/wisp/"
        systemctl restart ajar-wisp
        echo "  the egress server: as it was, and started again"
    fi
    if [ -n "$relay" ]; then
        systemctl restart ajar-relay
        echo "  the relay: as it was, and started again"
    fi
    if [ -n "$front" ]; then
        if nginx -t >/dev/null 2>&1; then
            systemctl reload nginx
            echo "  nginx's settings: as they were"
        else
            [ ! -e "$ROOT/etc/nginx/nginx.conf.now" ] || mv "$ROOT/etc/nginx/nginx.conf.now" "$ROOT/etc/nginx/nginx.conf"
            [ ! -e "$ROOT/etc/nginx/ajar.now" ] || { rm -rf "$ROOT/etc/nginx/ajar"; mv "$ROOT/etc/nginx/ajar.now" "$ROOT/etc/nginx/ajar"; }
            echo "  nginx does not take the settings it had; it is left with those of now" >&2
        fi
        rm -rf "$ROOT/etc/nginx/ajar.now" "$ROOT/etc/nginx/nginx.conf.now"
    fi
    echo "$commit" > "$live/deployed"
    echo "$commit" > "$live/well"
    echo "  ${commit:0:7} is served again"
}

case "${1:-}" in
    keep) keep "${2:?the commit that is to go in}" ;;
    well) cp "$live/deployed" "$live/well" ;;
    back) back ;;
    *) echo "usage: $0 keep <commit> | well | back" >&2; exit 2 ;;
esac
