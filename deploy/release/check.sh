#!/bin/bash
# That a deploy can be taken back (release.sh): two releases, in a folder that
# stands for the box, with a systemctl and an nginx that only write down what
# they were asked. Seconds, no network, a Mac or Linux.
#
#   deploy/release/check.sh
set -euo pipefail
cd "$(dirname "$0")"
box=$(mktemp -d)
trap 'rm -rf "$box"' EXIT
export ROOT=$box/root BOX=$box PATH="$box/bin:$PATH"
mkdir -p "$box/bin" "$ROOT"/{srv/ajar,usr/local/bin,etc/systemd/system,etc/ajar,etc/nginx/ajar}
printf '#!/bin/bash\necho "$*" >> "$BOX/asked"\n' > "$box/bin/systemctl"
printf '#!/bin/bash\n[ ! -e "$BOX/refuses" ]\n' > "$box/bin/nginx"
chmod +x "$box"/bin/*
failed=0
ok() { echo "ok    $1"; }
bad() { echo "FAIL  $1" >&2; failed=1; }

# As deploy.sh puts one in: rsync for the pages, a rename for the rest.
release() { # <name> <relay's version>
    local s=$box/staged; rm -rf "$s"; mkdir -p "$s"/{web/assets,pad/packages}
    echo "<script src=/assets/$1.js>" > "$s/web/index.html"; echo "$1" > "$s/web/assets/$1.js"
    echo "<pad $1>" > "$s/pad/index.html"; echo same > "$s/pad/packages/python.webc"; echo "$1" > "$s/pad/packages/bash-$1.webc"
    mkdir -p "$ROOT"/srv/ajar/{web,pad,wisp}
    rsync -a --checksum --delete "$s/web/" "$ROOT/srv/ajar/web/"; rsync -a --checksum --delete "$s/pad/" "$ROOT/srv/ajar/pad/"
    put() { echo "$2" > "$ROOT/$1.new"; mv "$ROOT/$1.new" "$ROOT/$1"; }
    put srv/ajar/wisp/wisp-server.mjs wisp-1
    put usr/local/bin/ajar-relay "relay $2"; put etc/systemd/system/ajar-relay.service "unit $2"; put etc/ajar/limits.env "limits $2"
    put etc/systemd/system/ajar-wisp.service wisp-unit; put etc/nginx/nginx.conf "front $1"; put etc/nginx/ajar/sites.conf "sites $1"
    echo "$1" > "$ROOT/srv/ajar/deployed"
}
all() { (cd "$ROOT" && find . -type f ! -path './srv/ajar-before*' ! -name well | sort | while read -r f; do echo "$f $(cat "$f")"; done); }
run() { bash ./release.sh "$@" > "$box/said" 2>&1; }

run back && bad "went back to nothing" || ok "with none kept it says so, and changes nothing"
release one 1; run well; one=$(all)
run keep two; release two 2
[ "$(stat -f %i "$ROOT/srv/ajar/pad/packages/python.webc" 2>/dev/null || stat -c %i "$ROOT/srv/ajar/pad/packages/python.webc")" = \
  "$(stat -f %i "$ROOT/srv/ajar-before/srv/ajar/pad/packages/python.webc" 2>/dev/null || stat -c %i "$ROOT/srv/ajar-before/srv/ajar/pad/packages/python.webc")" ] \
    && ok "what both have is on the disk once" || bad "a package both have is there twice"
# The second is found wanting, so a third over it does not lose the first.
run keep three; release three 3
: > "$box/asked"
run back && [ "$(all)" = "$one" ] && ok "back is the last that was well, whole: pages, relay, unit, limits, front" || { bad "not as it was"; diff <(echo "$one") <(all) >&2 || true; }
grep -q 'restart ajar-relay' "$box/asked" && grep -q 'reload nginx' "$box/asked" && ! grep -q 'restart ajar-wisp' "$box/asked" \
    && ok "what changed is started again, and what did not is left running" || bad "asked: $(cat "$box/asked")"
[ "$(cat "$ROOT/srv/ajar/deployed")" = one ] && ok "and it says which it is" || bad "deployed says $(cat "$ROOT/srv/ajar/deployed")"
# Pages alone: nobody's session ends.
run keep four; release four 1; echo "front one" > "$ROOT/etc/nginx/nginx.conf"; echo "sites one" > "$ROOT/etc/nginx/ajar/sites.conf"
: > "$box/asked"; run back
[ "$(all)" = "$one" ] && ! grep -q restart "$box/asked" && ok "going back on pages alone restarts nothing" || bad "asked: $(cat "$box/asked")"
# Settings nginx no longer takes
run keep five; release five 5; run well; touch "$box/refuses"; run back; rm "$box/refuses"
[ "$(cat "$ROOT/etc/nginx/nginx.conf")$(cat "$ROOT/etc/nginx/ajar/sites.conf")" = "front fivesites five" ] && ok "settings nginx refuses are not left there" || bad "nginx has $(cat "$ROOT/etc/nginx/nginx.conf")"
# The same commit deployed twice does not become the one before itself.
release six 6; run well; run keep six; [ "$(cat "$ROOT/srv/ajar-before/commit")" = one ] && ok "deploying the same again keeps the one before" || bad "kept: $(cat "$ROOT/srv/ajar-before/commit")"
exit "$failed"
