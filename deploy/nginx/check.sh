#!/bin/bash
# deploy/nginx's config, exercised against a real nginx: the rate limits, the
# routes, the headers and what is cached, as deploy/caddy/check.sh did for the
# Caddyfile it replaced.
#
#   deploy/nginx/check.sh            # on Linux, with nginx and its modules installed:
#   apt-get install nginx libnginx-mod-http-headers-more-filter libnginx-mod-http-brotli-static libnginx-mod-http-brotli-filter
#
# Runs the config that ships, not a copy of it: the sites become plain HTTP
# on local ports, the pad's root a temp directory, and every upstream a closed
# port — a request let through is answered 502 or by the file, one refused
# 429, and that difference is most of what is asserted.
#
# Linux only — two loopback source addresses stand in for two visitors, and
# 127.0.0.1 also for cloudflared, the one address whose CF-Connecting-IP the
# config believes.
set -euo pipefail

cd "$(dirname "$0")/../.."
NGINX="${NGINX:-$(command -v nginx || echo /usr/sbin/nginx)}"
[ -x "$NGINX" ] || { echo "no nginx — apt-get install nginx and the modules above" >&2; exit 1; }
PORT=18080 HTTP_PORT=18079 H2_PORT=18078 RELAY_PORT=18077
tmp=$(mktemp -d)
trap '[ -f "$tmp/nginx.pid" ] && kill "$(cat "$tmp/nginx.pid")" 2>/dev/null; rm -rf "$tmp"' EXIT

# The allowance each zone was given, read from the config rather than repeated
# here, so a changed number is tested as it stands: burst + 1 at once.
allowance() {
    sed -nE "s/.*limit_req zone=$1 burst=([0-9]+).*/\1/p" deploy/nginx/sites.conf | head -1 | awk '{print $1 + 1}'
}
FILES=$(allowance pad_files)
PACKAGES=$(allowance pad_packages)
BIG=$(allowance pad_big)
LISTS=$(allowance pad_lists)
DNS=$(allowance pad_dns)
WISP=$(allowance pad_wisp)
AUTH=$(allowance pad_auth)

mkdir -p "$tmp/web/assets" "$tmp/pad/packages" "$tmp/pad/vendor/wasmer" "$tmp/pad/vendor/preview" "$tmp/pad/assets" "$tmp/acme/.well-known/acme-challenge" "$tmp/conf" "$tmp/temp"
head -c 200000 /dev/zero > "$tmp/pad/packages/big.webc"
printf 'brotli' > "$tmp/pad/packages/big.webc.br"
printf 'gzipped' > "$tmp/pad/packages/big.webc.gz"
echo small > "$tmp/pad/packages/small.webc"
for i in $(seq 10); do echo runtime > "$tmp/pad/packages/runtime$i.webc"; done
# Two of the packages nginx.conf names as big, and what else it names.
LANGUAGES="09b132804d674876 2385460b834b15c0 b8a6bda37fcbe410 6ebfb25ef0f5b484 ajar-cxx-0b51 ajar-java-01d9"
for l in $LANGUAGES; do echo language > "$tmp/pad/packages/$l.webc"; done
echo '{}' > "$tmp/pad/packages/manifest.json"
echo '{}' > "$tmp/pad/packages/registry.json"
echo '{"format":1}' > "$tmp/pad/packages/ajar-complete.json"
head -c 50000 /dev/zero > "$tmp/pad/packages/ajar-complete-model-0a1b2c3d4e5f.bin"
printf 'brotli-model' > "$tmp/pad/packages/ajar-complete-model-0a1b2c3d4e5f.bin.br"
echo 'export {}' > "$tmp/pad/vendor/sdk.js"
echo 'export {}' > "$tmp/pad/vendor/module.mjs"
echo 'export {}' > "$tmp/pad/assets/app.js"
echo '// host' > "$tmp/pad/vendor/wasmer/service-worker-host.js"
echo '// relay' > "$tmp/pad/vendor/preview/relay.js"
echo '// sw' > "$tmp/pad/vendor/preview/sw.js"
head -c 100000 /dev/zero > "$tmp/pad/vendor/wasmer/sdk.wasm"
printf 'brotli-wasm' > "$tmp/pad/vendor/wasmer/sdk.wasm.br"
head -c 4096 /dev/zero > "$tmp/pad/assets/plain.wasm"
head -c 4096 /dev/zero > "$tmp/pad/assets/icons.ttf"
echo '<!doctype html><title>pad</title>' > "$tmp/pad/index.html"
echo '<!doctype html><title>Privacy — pad</title>' > "$tmp/pad/privacy.html"
echo '<!doctype html><title>Terms — pad</title>' > "$tmp/pad/terms.html"
echo 'export {}' > "$tmp/web/assets/session.js"
echo token > "$tmp/acme/.well-known/acme-challenge/t0k3n"
# Readable by nginx's workers, which run as www-data when it is started as
# root; and somewhere they may write request bodies.
chmod -R a+rX "$tmp"
chmod 1777 "$tmp/temp"

# The config as shipped, its paths moved here and its upstreams to a closed
# port, but for the relay's: one that answers 502 too, and says what
# compression it was asked for.
for f in deploy/nginx/*.conf; do
    sed -E \
        -e "s#/etc/nginx/ajar/#$tmp/conf/#g" \
        -e "s#/srv/ajar/pad#$tmp/pad#g" \
        -e "s#/srv/ajar/web#$tmp/web#g" \
        -e "s#server 127\.0\.0\.1:8787;#server 127.0.0.1:$RELAY_PORT;#" \
        -e "s#/var/www/acme#$tmp/acme#g" \
        -e "s#/var/log/nginx/#$tmp/#g" \
        -e "s#/run/nginx.pid#$tmp/nginx.pid#" \
        -e "s#server 127\.0\.0\.1:8788;#server 127.0.0.1:9;#" \
        -e "s#proxy_pass https://doh;#proxy_pass http://127.0.0.1:9;#" \
        -e "s#listen 443 ssl http2;#listen $PORT; listen $H2_PORT http2;#" \
        -e "/listen \[::\]:/d" \
        -e "s#listen 80 default_server;#listen $HTTP_PORT default_server;#" \
        -e "/ssl_certificate/d" \
        "$f" > "$tmp/conf/$(basename "$f")"
done
echo "server { listen 127.0.0.1:$RELAY_PORT; access_log off; add_header X-Asked \"\$http_accept_encoding\" always; return 502; }" >> "$tmp/conf/sites.conf"
# The packaged modules name themselves relative to nginx's prefix, which is
# here now.
ln -s /usr/lib/nginx/modules "$tmp/modules"
# Where nginx keeps request bodies and upstream answers, somewhere it may
# write when it is not root.
sed -i "s#^http {#http {\n    client_body_temp_path $tmp/temp/body;\n    proxy_temp_path $tmp/temp/proxy;\n    fastcgi_temp_path $tmp/temp/fastcgi;\n    uwsgi_temp_path $tmp/temp/uwsgi;\n    scgi_temp_path $tmp/temp/scgi;#" "$tmp/conf/nginx.conf"

"$NGINX" -t -p "$tmp" -e "$tmp/error.log" -c "$tmp/conf/nginx.conf" 2>"$tmp/test.err" || { cat "$tmp/test.err" >&2; exit 1; }
"$NGINX" -p "$tmp" -e "$tmp/error.log" -c "$tmp/conf/nginx.conf"
for _ in $(seq 50); do
    curl -s -o /dev/null "http://127.0.0.1:$PORT/" && break
    sleep 0.1
done

pass=0 fail=0
ok() { pass=$((pass + 1)); echo "  ok    $1"; }
bad() { fail=$((fail + 1)); echo "  FAIL  $1"; }

# status <from> <path> [curl args…], to the pad's site
status() {
    local from="$1" path="$2"
    shift 2
    curl -s -o /dev/null -w '%{http_code}' --interface "$from" \
        --resolve "code.rishwanth.dev:$PORT:127.0.0.1" "$@" \
        "http://code.rishwanth.dev:$PORT$path"
}
# spend <n> <from> <path>: make n requests, echo how many were refused
spend() {
    local n="$1" refused=0
    for _ in $(seq "$n"); do
        [ "$(status "$2" "$3")" = 429 ] && refused=$((refused + 1))
    done
    echo "$refused"
}
# headers <host> <path> [curl args…]
headers() {
    local host="$1" path="$2"
    shift 2
    curl -s -D - -o /dev/null --resolve "$host:$PORT:127.0.0.1" "$@" "http://$host:$PORT$path" | tr -d '\r'
}

# Nothing in what ships may need a lookup to load: nginx resolves every name
# in a `server` or a `proxy_pass` as it starts, and exits if one cannot be —
# which took all three sites down on 10 December, for a name one route uses.
# How many there are to look at comes first: until 23 December this read two
# files by a path that was never set, found nothing in them, and said ok.
upstreams=$(grep -hE '^[[:space:]]*(server|proxy_pass)[[:space:]]' deploy/nginx/nginx.conf deploy/nginx/sites.conf | grep -vE 'server[[:space:]]*\{' || true)
named=$(echo "$upstreams" | grep -vE 'server[[:space:]]+(127\.0\.0\.1|\[?[0-9a-f:.]+\]?):[0-9]+|proxy_pass https?://(relay|wisp|doh);' || true)
[ "$(echo "$upstreams" | grep -c .)" -ge 10 ] && [ -z "$named" ] && ok "no upstream is a name nginx would have to look up to start" || bad "an upstream needs DNS at start, or none were found: ${named:-$upstreams}"

echo "pad_packages: $PACKAGES per file per address"
r=$(spend "$PACKAGES" 127.0.0.1 /packages/big.webc)
[ "$r" = 0 ] && ok "the first $PACKAGES fetches of a file are served" || bad "$r of the first $PACKAGES were refused"
[ "$(status 127.0.0.1 /packages/big.webc)" = 429 ] && ok "fetch $((PACKAGES + 1)) is refused" || bad "fetch $((PACKAGES + 1)) was served"

h=$(curl -s -D - -o "$tmp/body" --interface 127.0.0.1 --resolve "code.rishwanth.dev:$PORT:127.0.0.1" \
    "http://code.rishwanth.dev:$PORT/packages/big.webc" | tr -d '\r')
echo "$h" | grep -qi '^retry-after: [0-9]' && ok "the refusal says when to retry" || bad "no Retry-After"
echo "$h" | grep -qi '^cache-control: no-store' && ! echo "$h" | grep -qi immutable && ok "the refusal is not cached" || bad "refusal cached: $(echo "$h" | grep -i '^cache-control')"
grep -q "Too many requests" "$tmp/body" && ok "the refusal says what happened" || bad "body: $(head -c 80 "$tmp/body")"
echo "$h" | grep -qi '^cross-origin-embedder-policy: require-corp' && ok "and is still cross-origin isolated" || bad "a refusal lost the isolation headers"

for spelling in /packages//big.webc /packages/./big.webc /packages/x/../big.webc \
    //packages/big.webc /./packages/big.webc /%70ackages/big.webc; do
    s=$(status 127.0.0.1 "$spelling" --path-as-is)
    [ "$s" = 429 ] && ok "respelt as $spelling it is the same file ($s)" || bad "respelt as $spelling it got a fresh budget ($s)"
done

[ "$(status 127.0.0.1 /packages/small.webc)" = 200 ] && ok "another file from the same address is still served" || bad "another file was refused"
[ "$(status 127.0.0.2 /packages/big.webc)" = 200 ] && ok "the same file from another address is still served" || bad "another address was refused"
r=$(spend $((PACKAGES + 5)) 127.0.0.1 /packages/no-such-file.webc)
s=$(status 127.0.0.1 /packages/no-such-file.webc)
[ "$r" = 0 ] && [ "$s" = 404 ] && ok "a path that is not a file is never limited, and is not found ($s)" || bad "a missing file: $r refused, then $s"
body=$(curl -s --resolve "code.rishwanth.dev:$PORT:127.0.0.1" "http://code.rishwanth.dev:$PORT/assets/gone.js")
h=$(headers code.rishwanth.dev /assets/gone.js)
[ "$body" = "not found" ] && echo "$h" | grep -qi '^cache-control: no-store' && echo "$h" | grep -qi '^content-type: text/plain' &&
    ok "a missing script is not found, not the page, not a script, and not kept" || bad "a missing script: ${body:0:40} / $(echo "$h" | grep -iE '^(cache-control|content-type)')"
r=$(spend "$FILES" 127.0.0.1 /assets/app.js)
s=$(status 127.0.0.1 /assets/app.js)
[ "$r" = 0 ] && [ "$s" = 429 ] && ok "the page's scripts are limited too: $FILES, and then refused" || bad "the page's scripts: $r of the first $FILES refused, then $s"

cachecontrol() { headers code.rishwanth.dev "$1" --interface 127.0.0.2 | grep -i '^cache-control' || true; }
for f in /vendor/sdk.js /assets/app.js /packages/small.webc; do
    cc=$(cachecontrol "$f")
    echo "$cc" | grep -q immutable && ok "$f is immutable" || bad "$f: $cc"
done
for page in /some-pad /index.html /; do
    cc=$(cachecontrol "$page")
    echo "$cc" | grep -qi 'no-cache' && ! echo "$cc" | grep -q immutable &&
        ok "the page at $page is asked again each visit ($cc)" || bad "the page at $page: $cc"
done
for list in manifest.json registry.json; do
    cc=$(cachecontrol "/packages/$list")
    echo "$cc" | grep -qi 'no-cache' && ! echo "$cc" | grep -q immutable &&
        ok "$list is asked again each visit ($cc)" || bad "$list: $cc"
done

for f in /vendor/sdk.js /vendor/module.mjs; do
    ct=$(headers code.rishwanth.dev "$f" --interface 127.0.0.6 | grep -i '^content-type' | cut -d' ' -f2- || true)
    echo "$ct" | grep -qE '^(text|application)/javascript' && ok "$f is a script ($ct), as a module has to be" || bad "$f is sent as '$ct', which a browser refuses as a module"
done

# many <from> <path…>: ask for each on one connection, echo how many were
# answered 429 — quicker than a curl for each, for the crowds below.
many() {
    local from="$1" path
    shift
    for path in "$@"; do
        printf 'url = "http://code.rishwanth.dev:%s%s"\noutput = /dev/null\nwrite-out = "%%{http_code}\\n"\n' "$PORT" "$path"
    done > "$tmp/many"
    curl -s --interface "$from" --resolve "code.rishwanth.dev:$PORT:127.0.0.1" -K "$tmp/many" | grep -c '^429$' || true
}

# What the limits have to let through, and what they are for (security.md,
# "What the worst caller still gets").
echo "pad_big: $BIG of the biggest packages per address, whichever they are"
set -- $LANGUAGES
crowd=()
for person in $(seq 60); do
    crowd+=(/vendor/sdk.js /assets/app.js /packages/{manifest,registry,ajar-complete}.json)
    for i in $(seq 10); do crowd+=("/packages/runtime$i.webc"); done
    crowd+=(/packages/ajar-complete-model-0a1b2c3d4e5f.bin "/packages/${1}.webc")
    set -- "${@:2}" "$1" # the next person's language
done
r=$(many 127.0.0.7 "${crowd[@]}")
[ "$r" = 0 ] && ok "sixty people behind one address open a pad at once, each with a language and the model" || bad "$r of ${#crowd[@]} requests of a class of sixty were refused"
r=$(many 127.0.0.8 $(for i in $(seq "$BIG"); do echo "/packages/$([ "$i" -le "$PACKAGES" ] && echo 09b132804d674876 || echo ajar-cxx-0b51).webc"; done))
s=$(status 127.0.0.8 /packages/ajar-java-01d9.webc)
[ "$r" = 0 ] && [ "$s" = 429 ] && ok "past $BIG, one nobody has asked for yet is refused" || bad "$r of $BIG refused, then $s to one more"
[ "$(status 127.0.0.8 /packages/runtime1.webc)" = 200 ] && ok "and what every pad starts with is not" || bad "the runtime was refused with the big ones"
r=$(many 127.0.0.8 $(for i in $(seq 300); do echo /packages/manifest.json; done))
[ "$r" = 0 ] && ok "nor are the lists, to three hundred people coming back" || bad "$r of 300 returning visits were refused a list"
r=$(many 127.0.0.8 $(for i in $(seq "$LISTS"); do echo /packages/manifest.json; done))
[ "$r" -gt 0 ] && ok "though they too have an end" || bad "the lists are not limited"

echo "stored compressed"
# From an address that has spent nothing on big.webc yet.
e=$(curl -s --interface 127.0.0.3 --resolve "code.rishwanth.dev:$PORT:127.0.0.1" -H "Accept-Encoding: br, gzip" "http://code.rishwanth.dev:$PORT/packages/big.webc" -o "$tmp/enc" -D - | tr -d '\r' | grep -i '^content-encoding' | awk '{print $2}' || true)
[ "$e" = br ] && [ "$(cat "$tmp/enc")" = brotli ] && ok "a browser taking brotli gets the brotli copy" || bad "brotli: '$e', $(head -c 20 "$tmp/enc")"
e=$(curl -s --interface 127.0.0.3 --resolve "code.rishwanth.dev:$PORT:127.0.0.1" -H "Accept-Encoding: gzip" "http://code.rishwanth.dev:$PORT/packages/big.webc" -o "$tmp/enc" -D - | tr -d '\r' | grep -i '^content-encoding' | awk '{print $2}' || true)
[ "$e" = gzip ] && [ "$(cat "$tmp/enc")" = gzipped ] && ok "one taking only gzip, the gzip copy" || bad "gzip: '$e', $(head -c 20 "$tmp/enc")"
e=$(curl -s --interface 127.0.0.3 --resolve "code.rishwanth.dev:$PORT:127.0.0.1" "http://code.rishwanth.dev:$PORT/packages/big.webc" -o "$tmp/enc" -D - | tr -d '\r' | grep -i '^content-encoding' | awk '{print $2}' || true)
[ "$e" = gzip ] && [ "$(cat "$tmp/enc")" = gzipped ] && ok "and one that asks for neither, the gzip copy too, not the 200 KB" || bad "with no Accept-Encoding: '$e', $(wc -c < "$tmp/enc") bytes"
s="$(status 127.0.0.3 /packages/big.webc.br) $(status 127.0.0.3 /packages/big.webc.gz) $(status 127.0.0.3 /vendor/wasmer/sdk.wasm.br)"
[ "$s" = "404 404 404" ] && ok "a copy is not to be had by its own name, for a budget of its own" || bad "the copies by name: $s"
# The SDK's wasm, as the build stores it (compress-static.mjs): its brotli
# copy, as wasm — a browser compiles it as it arrives only with that type.
h=$(curl -s --interface 127.0.0.4 --resolve "code.rishwanth.dev:$PORT:127.0.0.1" -H "Accept-Encoding: br, gzip" "http://code.rishwanth.dev:$PORT/vendor/wasmer/sdk.wasm" -o "$tmp/enc" -D - | tr -d '\r')
[ "$(echo "$h" | grep -i '^content-encoding' | awk '{print $2}')" = br ] && [ "$(cat "$tmp/enc")" = brotli-wasm ] && echo "$h" | grep -qi '^content-type: application/wasm' &&
    ok "the SDK's wasm goes as its stored brotli copy, typed as wasm" || bad "the SDK's wasm: $(echo "$h" | grep -i '^content-')"
# And wasm or a font the build stored no copy of is compressed all the same:
# until 16 November they went out raw, 4.6 MB of the SDK's to every first visit.
for f in plain.wasm icons.ttf; do
    e=$(curl -s --interface 127.0.0.4 --resolve "code.rishwanth.dev:$PORT:127.0.0.1" -H "Accept-Encoding: gzip" "http://code.rishwanth.dev:$PORT/assets/$f" -o /dev/null -D - | tr -d '\r' | grep -i '^content-encoding' | awk '{print $2}' || true)
    [ "$e" = gzip ] && ok "$f with no stored copy is compressed on the way" || bad "$f went out as '${e:-raw}'"
done

# The suggestion model on the session client's site: the pad's copy, under
# that site's own policy. And nothing else of the pad's packages with it.
echo "the suggestion model, on ajar's site"
h=$(headers ajar.rishwanth.dev /packages/ajar-complete.json)
body=$(curl -s --resolve "ajar.rishwanth.dev:$PORT:127.0.0.1" "http://ajar.rishwanth.dev:$PORT/packages/ajar-complete.json")
[ "$body" = '{"format":1}' ] && echo "$h" | grep -qi '^content-type: application/json' && echo "$h" | grep -qi '^cache-control: no-cache' &&
    ok "its list is served there, as JSON, and asked again each visit" || bad "the model's list on ajar's site: ${body:0:40} / $(echo "$h" | grep -iE '^(content-type|cache-control)')"
h=$(curl -s --resolve "ajar.rishwanth.dev:$PORT:127.0.0.1" -H "Accept-Encoding: br, gzip" "http://ajar.rishwanth.dev:$PORT/packages/ajar-complete-model-0a1b2c3d4e5f.bin" -o "$tmp/enc" -D - | tr -d '\r')
[ "$(cat "$tmp/enc")" = brotli-model ] && echo "$h" | grep -qi '^content-encoding: br' && echo "$h" | grep -q immutable &&
    ok "the model goes as its stored brotli copy, and is kept" || bad "the model on ajar's site: $(echo "$h" | grep -iE '^(content-encoding|cache-control)')"
echo "$h" | grep -qi "^content-security-policy: default-src 'self'; script-src 'self' 'wasm-unsafe-eval'" &&
    ok "under that site's own policy" || bad "the model on ajar's site has no policy, or the pad's: $(echo "$h" | grep -i '^content-security-policy' | cut -c1-90)"
body=$(curl -s --resolve "ajar.rishwanth.dev:$PORT:127.0.0.1" "http://ajar.rishwanth.dev:$PORT/packages/big.webc" | head -c 5 | od -An -c | tr -d ' \n')
[ "$body" != '\0\0\0\0\0' ] && ok "and no other package of the pad's is served from there" || bad "ajar's site served the pad's packages"
model=/packages/ajar-complete-model-0a1b2c3d4e5f.bin
spend "$PACKAGES" 127.0.0.9 "$model" >/dev/null
h=$(headers ajar.rishwanth.dev "$model" --interface 127.0.0.9)
echo "$h" | grep -q '^HTTP/1.1 429' && echo "$h" | grep -qi '^retry-after' && echo "$h" | grep -qi "^content-security-policy: default-src 'self'" &&
    ok "and an address the pad's site has refused the model is refused it there too" || bad "the model on ajar's site, its budget spent: $(echo "$h" | head -1)"

# lookups <n> <from> [<claimed address>]: that many on one connection, echo how
# many were refused; `%d` in the claim is each one's number. Two a second come
# back, and with a curl for each the last of 130 found some that had (CI, on 14
# November and 29 December).
lookups() {
    local i
    for i in $(seq "$1"); do
        [ "$i" = 1 ] || echo next
        printf 'url = "http://code.rishwanth.dev:%s/dns-query"\noutput = /dev/null\nwrite-out = "%%{http_code}\\n"\n' "$PORT"
        printf 'interface = "%s"\nresolve = "code.rishwanth.dev:%s:127.0.0.1"\n' "$2" "$PORT"
        [ -z "${3:-}" ] || echo "header = \"CF-Connecting-IP: ${3/\%d/$i}\""
    done > "$tmp/lookups"
    curl -s -K "$tmp/lookups" | grep -c '^429$' || true
}
echo "pad_dns: $DNS at once per address, then a trickle"
r=$(lookups "$DNS" 127.0.0.1)
[ "$r" = 0 ] && ok "the first $DNS lookups pass" || bad "$r of the first $DNS were refused"
r=$(lookups 10 127.0.0.1)
[ "$r" -ge 5 ] && ok "past them, lookups are refused ($r of the next 10)" || bad "past them, only $r of the next 10 were refused"
[ "$(status 127.0.0.2 /dns-query)" != 429 ] && ok "another address still resolves" || bad "another address was refused"
h=$(headers code.rishwanth.dev /dns-query --interface 127.0.0.2 -X PUT)
echo "$h" | grep -q '^HTTP/1.1 405' && echo "$h" | grep -qi '^content-type: text/plain' && ok "a lookup is a GET or a POST, nothing else" || bad "a PUT to /dns-query: $(echo "$h" | grep -iE '^(HTTP|content-type)')"

# 127.0.0.1 is loopback, where cloudflared connects from through Cloudflare
# Tunnel, so its CF-Connecting-IP is the visitor; 127.0.0.2 is anyone else,
# and the header from them is a claim. 127.0.0.1 has spent its own DNS
# allowance above; 127.0.0.2 spends its own below, before it claims to be
# anyone else.
echo "the visitor behind the tunnel"
s=$(status 127.0.0.1 /dns-query -H "CF-Connecting-IP: 203.0.113.7")
[ "$s" != 429 ] && ok "through the tunnel a visitor has a budget of their own, not loopback's ($s)" || bad "a visitor through the tunnel was given loopback's spent budget"
refused=$(lookups $((DNS + 10)) 127.0.0.1 203.0.113.7)
[ "$refused" -ge 1 ] && ok "and spends it" || bad "a visitor through the tunnel was never limited"
s=$(status 127.0.0.1 /dns-query -H "CF-Connecting-IP: 203.0.113.8")
[ "$s" != 429 ] && ok "another visitor through the tunnel is not ($s)" || bad "another visitor through the tunnel shared the first one's budget"
# Spent past the allowance, then asked from the same /64 and the next. Not
# the 121st alone refused: the bucket refills two a second, and on CI's
# container 120 lookups took long enough for one to come back (14 November).
refused=$(lookups $((DNS + 10)) 127.0.0.1 2001:db8:1:2::1)
neighbour=$(lookups 5 127.0.0.1 2001:db8:1:2::2)
s2=$(status 127.0.0.1 /dns-query -H "CF-Connecting-IP: 2001:db8:1:3::1")
[ "$refused" -ge 1 ] && [ "$neighbour" -ge 3 ] && [ "$s2" != 429 ] &&
    ok "an IPv6 visitor is counted by their /64 ($neighbour of 5 refused to a neighbour)" ||
    bad "an IPv6 visitor through the tunnel: $refused of their own refused, $neighbour of 5 in the same /64, then $s2 in the next"
lookups $((DNS + 10)) 127.0.0.2 >/dev/null
r=$(lookups 10 127.0.0.2)
[ "$r" -ge 5 ] || bad "127.0.0.2 still had lookups left ($r of 10 refused); the claims below prove nothing"
refused=$(lookups 20 127.0.0.2 198.51.100.%d)
# Most, not all: a lookup or two comes back as the bucket refills while the
# twenty are asked. Believed, the header would have bought every one.
[ "$refused" -ge 15 ] && ok "from anywhere else the header is ignored: a new claimed address each time is no new budget ($refused of 20 refused)" || bad "a claimed CF-Connecting-IP from outside bought $((20 - refused)) of 20 lookups"

echo "pad_wisp: $WISP at once per address"
r=$(spend "$WISP" 127.0.0.4 /wisp/)
[ "$r" = 0 ] && ok "the first $WISP connections pass" || bad "$r of the first $WISP were refused"
r=$(spend 5 127.0.0.4 /wisp)
[ "$r" -ge 3 ] && ok "past them, connections are refused, with or without the slash ($r of 5)" || bad "past them, only $r of 5 were refused"

echo "pad_auth: $AUTH at once per address"
r=$(many 127.0.0.6 $(for i in $(seq 60); do echo "/auth/google/start /auth/google/callback"; done))
[ "$r" = 0 ] && ok "sixty people behind one address sign in together" || bad "$r of their 120 requests were refused"
r=$(many 127.0.0.6 $(for i in $(seq "$AUTH"); do echo /auth/google/start; done))
[ "$r" -ge 100 ] && ok "and a loop does not go on for ever ($r of the next $AUTH refused)" || bad "past them, only $r of the next $AUTH were refused"
s=$(headers ajar.rishwanth.dev /auth/google/start --interface 127.0.0.6 | head -1)
[[ "$s" == *429* ]] && ok "nor by asking the other site" || bad "sign-in on ajar's site, the budget spent: $s"

# What a page run in a preview can set for the whole domain: forty cookies of
# the largest a browser keeps.
echo "more cookies than a visitor has any use for"
largest=$(head -c 3900 /dev/zero | tr '\0' y)
# From a file: they are longer than an argument may be.
printf 'header = "Cookie: %s"\n' "$(for i in $(seq 40); do printf 'x%s=%s; ' "$i" "$largest"; done)" > "$tmp/cookies"
for site in code ajar preview; do
    h=$(headers "$site.rishwanth.dev" /some-pad -K "$tmp/cookies")
    body=$(curl -s --resolve "$site.rishwanth.dev:$PORT:127.0.0.1" -K "$tmp/cookies" "http://$site.rishwanth.dev:$PORT/some-pad")
    echo "$h" | grep -qi '^clear-site-data: "cookies"' && echo "$h" | grep -qi '^cache-control: no-store' && echo "$h" | grep -qi '^content-type: text/plain' && [[ "$body" == *"Reload the page"* ]] &&
        ok "$site: the answer clears them and says to reload" || bad "$site: $(echo "$h" | head -1) ${body:0:80}"
    # And over HTTP/2, which is how a browser asks, each cookie a field of its
    # own: there nginx says nothing about a header it will not read, it closes
    # the connection. By hand, since curl will not send so much of one.
    got=$(python3 - "$H2_PORT" "$site.rishwanth.dev" "$largest" <<'H2'
import socket, struct, sys
port, host, largest = int(sys.argv[1]), sys.argv[2], sys.argv[3]
def number(n, prefix):
    most = (1 << prefix) - 1
    if n < most: return bytes([n])
    out, n = [most], n - most
    while n > 127: out.append(n & 127 | 128); n >>= 7
    return bytes(out + [n])
def field(name, value):  # a literal, not indexed and not Huffman coded
    return b"\0" + number(len(name), 7) + name.encode() + number(len(value), 7) + value.encode()
def frame(kind, flags, stream, body=b""):
    return struct.pack(">I", len(body))[1:] + bytes([kind, flags]) + struct.pack(">I", stream) + body
block = field(":method", "GET") + field(":scheme", "http") + field(":path", "/some-pad") + field(":authority", host)
block += b"".join(field("cookie", f"x{i}={largest}") for i in range(40))
parts = [block[i:i + 16384] for i in range(0, len(block), 16384)]
s = socket.create_connection(("127.0.0.1", port), 10)
s.settimeout(10)
s.sendall(b"PRI * HTTP/2.0\r\n\r\nSM\r\n\r\n" + frame(4, 0, 0) + b"".join(
    frame(1 if i == 0 else 9, (1 if i == 0 else 0) | (4 if i == len(parts) - 1 else 0), 1, p) for i, p in enumerate(parts)))
data, said = b"", b""
try:
    while True:
        while len(data) < 9 or len(data) < 9 + int.from_bytes(data[:3], "big"):
            more = s.recv(65536)
            if not more: raise EOFError
            data += more
        size, kind, flags = int.from_bytes(data[:3], "big"), data[3], data[4]
        body, data = data[9:9 + size], data[9 + size:]
        if kind == 7: said = b"closed the connection, error %d" % int.from_bytes(body[4:8], "big"); break
        if kind == 0: said += body
        if kind == 0 and flags & 1: break
except (OSError, EOFError) as e: said = said or str(e or "nothing").encode()
print(said.decode())
H2
)
    [[ "$got" == *"Reload the page"* ]] && ok "$site: and over HTTP/2" || bad "$site, over HTTP/2: ${got:0:80}"
done
h=$(headers code.rishwanth.dev / -H "Cookie: __Host-ajar=$largest" -H "Cookie: other=$largest")
echo "$h" | grep -q '^HTTP/1.1 200' && ! echo "$h" | grep -qi '^clear-site-data' && ok "and eight kilobytes of them are left alone" || bad "8 KB of cookies: $(echo "$h" | head -1)"

echo "the routes"
[ "$(status 127.0.0.5 /some-folder-name)" = 200 ] && ok "a folder page is the page" || bad "a folder page was not"
[ "$(status 127.0.0.5 /api/pad/x)" = 502 ] && ok "the relay's paths go to the relay (502 here: nothing listens)" || bad "/api went elsewhere"
[ "$(status 127.0.0.5 /auth/github/start)" = 502 ] && ok "and sign-in" || bad "/auth went elsewhere"
[ "$(status 127.0.0.5 /ws)" = 502 ] && ok "and the socket" || bad "/ws went elsewhere"
[ "$(status 127.0.0.5 /some-pad -A 'Slackbot-LinkExpanding 1.0')" = 502 ] && ok "a link-preview fetcher asking for a pad is sent to the relay's preview" || bad "a link-preview fetcher got the page"
[ "$(status 127.0.0.5 /some.thing -A 'Slackbot-LinkExpanding 1.0')" = 200 ] && ok "and for anything that cannot be a pad's name, the page" || bad "a fetcher for a non-name"
for page in privacy terms; do
    t=$(curl -s --resolve "code.rishwanth.dev:$PORT:127.0.0.1" "http://code.rishwanth.dev:$PORT/$page")
    echo "$t" | grep -qi "<title>${page^} — pad" && ok "/$page is its own page, not the pad's" || bad "/$page served: ${t:0:60}"
done
h=$(headers code.rishwanth.dev /api/pad/x)
echo "$h" | grep -qi '^cross-origin-opener-policy: same-origin' && echo "$h" | grep -qi '^content-security-policy: .*sha256-' &&
    ok "the API's answers carry the site's headers too" || bad "API headers: $(echo "$h" | head -12)"
echo "$h" | grep -qi '^server:' && bad "a Server header is sent: $(echo "$h" | grep -i '^server:')" || ok "no Server header"

echo "the other sites"
h=$(headers ajar.rishwanth.dev /)
echo "$h" | grep -q '^HTTP/1.1 502' && echo "$h" | grep -qi "^content-security-policy: .*wss://ajar.rishwanth.dev" &&
    ok "ajar.rishwanth.dev goes to the relay, with its own policy" || bad "ajar site: $(echo "$h" | head -8)"
# Its page's files, which the relay sends and does not limit.
refused=0
for _ in $(seq "$FILES"); do
    headers ajar.rishwanth.dev /assets/session.js --interface 127.0.0.11 | grep -q '^HTTP/1.1 429' && refused=$((refused + 1))
done
s=$(headers ajar.rishwanth.dev /assets/session.js --interface 127.0.0.11 | head -1)
[ "$refused" = 0 ] && [[ "$s" == *429* ]] && ok "a file of its page is served $FILES times at once to an address, and then refused" || bad "the session page's file: $refused refused of $FILES, then $s"
s=$(headers ajar.rishwanth.dev /assets/session.js --interface 127.0.0.12 | head -1)
[[ "$s" == *502* ]] && ok "and is still served to another" || bad "the session page's file, another address: $s"
for ext in br gz; do
    s=$(headers ajar.rishwanth.dev "/assets/session.js.$ext" | head -1)
    [[ "$s" == *404* ]] && ok "its .$ext copy is not an address" || bad "the session page's .$ext copy: $s"
done
a=$(headers ajar.rishwanth.dev /assets/session.js | grep -i '^x-asked' || true)
b=$(headers ajar.rishwanth.dev /assets/session.js -H 'Accept-Encoding: gzip, deflate, br, zstd' | grep -i '^x-asked' || true)
[ "$a" = "X-Asked: gzip" ] && [ "$b" = "X-Asked: br, gzip" ] && ok "and the relay is asked for a compressed copy, whoever asks" || bad "the relay was asked for '$a' and '$b'"
t=$(curl -s --resolve "preview.rishwanth.dev:$PORT:127.0.0.1" "http://preview.rishwanth.dev:$PORT/.wasmer/host.html")
echo "$t" | grep -q 'src="/wasmer-host.js"' && ok "the preview's control document" || bad "host.html: ${t:0:80}"
h=$(headers preview.rishwanth.dev /wasmer-service-worker.js)
echo "$h" | grep -qi '^service-worker-allowed: /' && echo "$h" | grep -qi '^content-type: text/javascript' && echo "$h" | grep -qi '^cross-origin-resource-policy: cross-origin' &&
    ok "its worker, allowed the whole origin" || bad "the preview's worker: $(echo "$h" | head -10)"
h=$(headers preview.rishwanth.dev /wasmer-host.js)
echo "$h" | grep -qi '^content-type: text/javascript' && ok "the SDK's half, as a script" || bad "wasmer-host.js: $(echo "$h" | grep -i content-type)"
[ "$(curl -s -o /dev/null -w '%{http_code}' --resolve "preview.rishwanth.dev:$PORT:127.0.0.1" "http://preview.rishwanth.dev:$PORT/anything")" = 404 ] &&
    ok "and nothing else there" || bad "preview served something else"
loc=$(curl -s -o /dev/null -w '%{redirect_url}' "http://127.0.0.1:$HTTP_PORT/some-pad?x=1" -H 'Host: code.rishwanth.dev')
[ "$loc" = "https://code.rishwanth.dev/some-pad?x=1" ] && ok "http goes to https, address and all" || bad "http redirect: $loc"
t=$(curl -s "http://127.0.0.1:$HTTP_PORT/.well-known/acme-challenge/t0k3n" -H 'Host: code.rishwanth.dev')
[ "$t" = token ] && ok "and certbot's challenges are answered over http" || bad "acme challenge: ${t:0:40}"

log=$(tail -1 "$tmp/code.log" 2>/dev/null || true)
echo "$log" | python3 -c 'import json,sys; e=json.loads(sys.stdin.read()); assert {"ts","ip","uri","status"} <= e.keys()' 2>/dev/null &&
    ok "each request is logged as a line of JSON" || bad "the log: ${log:0:120}"
curl -s -o /dev/null --resolve "code.rishwanth.dev:$PORT:127.0.0.1" -H 'Cookie: __Host-ajar=SECRET1' -H 'X-Pad-Code: SECRET2' \
    "http://code.rishwanth.dev:$PORT/auth/github/callback?code=SECRET3&state=s"
sleep 0.2
grep -q SECRET "$tmp/code.log" && bad "a cookie, a link's code or an OAuth code reached the log" || ok "and no cookie, link code or OAuth code is in it"

echo "$pass passed, $fail failed"
[ "$fail" = 0 ]
