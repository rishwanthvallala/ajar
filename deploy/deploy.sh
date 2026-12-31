#!/usr/bin/env bash
# Build the relay for the server and ship it.
#
#     ./deploy/deploy.sh ajar-relay
#
# `ajar-relay` is ssh's name for the box, over SSM: nothing answers on its
# address (docs/dev/operations.md, "Setting up a new machine").
#
# Cross-compiles for aarch64 Linux, builds the web client, copies both up,
# and restarts the service. Idempotent: run it again for every deploy.
#
# `--runtime` only adds the pad's own runtime to the packages there, the files
# pad/scripts/runtime/built.json names, for a push that names them to be
# deployed by CI: nothing that is served changes.
#
# `--back` serves the release before this one again, which each deploy keeps on
# the box (deploy/release/release.sh): seconds, and nothing is built.
#
# First time on a fresh box, run `./deploy/deploy.sh <host> --bootstrap` to
# create the relay's user and folders first, with Caddy, for going back to; the
# rest of the deploy installs nginx, the units and everything else.

set -euo pipefail
cd "$(dirname "$0")/.."
export PATH="$HOME/.cargo/bin:$PATH"

HOST="${1:-}"
MODE="${2:-}"
TARGET="${AJAR_TARGET:-aarch64-unknown-linux-gnu}"
DOMAIN="${AJAR_DOMAIN:-ajar.rishwanth.dev}"
[ -n "$HOST" ] || { echo "usage: $0 user@host [--bootstrap | --config-only | --runtime | --back]" >&2; exit 1; }

# How long a connection to the box may say nothing, for every ssh, scp and
# rsync below. ssh has no limit of its own on either: on 22 December the tunnel
# opened, the ssh inside it never answered, and the deploy sat in its first
# line for two hours with an empty log.
#
#   ConnectTimeout    the box's first words
#   ServerAlive*      everything after them: four questions, 30 s apart, with no
#                     answer. sshd answers these itself, so a command that is
#                     busy and prints nothing is not cut off by them.
SSH_LIMITS=(-o ConnectTimeout=60 -o ServerAliveInterval=30 -o ServerAliveCountMax=4)
ssh() { command ssh "${SSH_LIMITS[@]}" "$@"; }
scp() { command scp "${SSH_LIMITS[@]}" "$@"; }

# Everything below writes to /usr/local/bin, /etc and /srv. Root does that
# directly; anyone else needs sudo, and a cloud image's default user is never
# root. Resolved once rather than guessed at each call site.
if ! SUDO=$(ssh "$HOST" 'if [ "$(id -u)" = 0 ]; then echo; else echo sudo; fi'); then
    echo "  no connection to $HOST; nothing was built or sent. Run it again; if it keeps" >&2
    echo "  failing, see docs/dev/operations.md, \"Reaching the server\"" >&2
    exit 1
fi

say() { printf '\n  %s\n' "$*"; }

# Which front serves the sites: `caddy` or `nginx`, one word in deploy/front.
# nginx since 14 November (deploy/nginx/nginx.conf says why); the word is how
# the switch is made, and made back — a deploy with the other word stops the
# one and starts the other. See docs/dev/operations.md, "The front".
FRONT=$(tr -d '[:space:]' < deploy/front)
case "$FRONT" in
    caddy | nginx) ;;
    *) echo "deploy/front says '$FRONT'; it has to be caddy or nginx" >&2; exit 1 ;;
esac
# The sites nginx serves, each with a certificate of its own.
SITES="$DOMAIN code.rishwanth.dev preview.rishwanth.dev"

# nginx's config: its packages installed if they are not (and not started
# while Caddy has the ports), the files pushed and tested, and then either
# reloaded or, the first time, switched to — with Caddy put back if the sites
# do not answer through it.
push_nginx() {
    local staged
    staged=$(mktemp -d)
    # The bare domain only, as for the Caddyfile: code. and preview. stay.
    for f in deploy/nginx/*.conf deploy/nginx/tls-hook.sh deploy/nginx/switch.sh; do
        sed "s|\\bajar\\.rishwanth\\.dev|$DOMAIN|g" "$f" > "$staged/$(basename "$f")"
    done
    ssh "$HOST" "rm -rf /tmp/ajar-nginx && mkdir -p /tmp/ajar-nginx"
    scp -q "$staged"/* "$HOST:/tmp/ajar-nginx/"
    rm -rf "$staged"
    if ! ssh "$HOST" "$SUDO env SITES='$SITES' bash -euo pipefail /tmp/ajar-nginx/switch.sh"; then
        echo "  nginx was not updated; what was serving before is serving still, and its files are back" >&2
        return 1
    fi
}

# The Caddyfile: pushed, validated, then loaded. Every deploy ends with this,
# and `--config-only` does nothing else — for a change to the Caddyfile alone,
# and for a deploy whose tunnel dropped before it got here (see
# docs/dev/operations.md), which leaves the old config running.
push_caddyfile() {
    # Only the bare domain is rewritten, anchored, so a name that already carries a
    # prefix — code.rishwanth.dev — is left alone rather than becoming
    # code.<newdomain>.
    local rendered want have
    rendered=$(sed "s|\\bajar\\.rishwanth\\.dev|$DOMAIN|g" deploy/Caddyfile)
    # Unchanged, and the binary too: nothing to reload. Every deploy reloaded
    # anyway, and from 5 October that reload failed now and then — "Job for
    # caddy.service failed" — stopping the deploy short of its own check with
    # the old config still serving, identical to the new.
    want=$(printf '%s\n' "$rendered" | (sha256sum 2>/dev/null || shasum -a 256) | cut -d' ' -f1)
    have=$(ssh "$HOST" "sha256sum /etc/caddy/Caddyfile 2>/dev/null | cut -d' ' -f1" || true)
    if [ "$want" = "$have" ] && [ -z "$CADDY_SWAPPED" ] && [ -z "${AJAR_CADDY_RESTART:-}" ]; then
        printf '  the Caddyfile is unchanged; caddy left as it is\n'
        return 0
    fi
    # The one it replaces is kept beside it, and put back if this one is not
    # valid: left there, it was what the next restart would have read.
    printf '%s\n' "$rendered" \
        | ssh "$HOST" "cat > /tmp/Caddyfile && $SUDO sh -c 'cp -p /etc/caddy/Caddyfile /etc/caddy/Caddyfile.before 2>/dev/null; mv /tmp/Caddyfile /etc/caddy/Caddyfile'"
    # Validated before it is loaded: a reload with a broken file leaves the old
    # config running, which looks like the deploy did nothing at all. By the binary
    # that will run it, named by path — the packaged one at /usr/bin rejects the
    # rate limits outright.
    #
    # `validate` opens the log files named in the config, and running it as root
    # creates any that are missing owned by root — which the caddy user then cannot
    # write, so the very next reload fails on a file the validation step made. The
    # chown afterwards is not tidying; it is repairing what validating did.
    VALIDATE="$SUDO /usr/local/bin/caddy validate --config /etc/caddy/Caddyfile --adapter caddyfile"
    if ! ssh "$HOST" "$VALIDATE" >/dev/null 2>&1; then
        echo "  the Caddyfile is not valid; nothing was reloaded" >&2
        ssh "$HOST" "$VALIDATE" >&2 || true
        ssh "$HOST" "$SUDO sh -c '[ ! -f /etc/caddy/Caddyfile.before ] || mv /etc/caddy/Caddyfile.before /etc/caddy/Caddyfile'"
        return 1
    fi
    ssh "$HOST" "$SUDO chown -R caddy:caddy /var/log/caddy"
    # A new binary needs a restart. A reload would hand the new config to the old
    # process, which lacks the plugin, refuses it, and carries on with the old one.
    # AJAR_CADDY_RESTART=1 asks for one too: for a Caddy whose reloads are stuck.
    local how="reload-or-restart"
    if [ -n "$CADDY_SWAPPED" ] || [ -n "${AJAR_CADDY_RESTART:-}" ]; then how="restart"; fi
    if ! ssh "$HOST" "$SUDO systemctl $how caddy"; then
        # Say why, here: a reload that fails leaves the old config serving, and
        # the reason is only in the journal on the box.
        echo "  caddy did not $how; what it was running before is still serving. Its journal:" >&2
        ssh "$HOST" "$SUDO journalctl -u caddy -n 30 --no-pager" >&2 || true
        return 1
    fi
}

if [ "$MODE" = "--config-only" ]; then
    CADDY_SWAPPED=""
    if [ "$FRONT" = nginx ]; then
        say "updating nginx's config, and nothing else"
        push_nginx
        say "nginx is up to date"
    else
        say "updating the Caddyfile, and nothing else"
        push_caddyfile
        say "caddy is up to date"
    fi
    exit 0
fi

if [ "$MODE" = "--back" ]; then
    say "going back to the release before"
    ssh "$HOST" "$SUDO bash -s back" < deploy/release/release.sh
    AJAR_SITE="https://$DOMAIN" TRIES=3 WAIT=5 CERT_DAYS=0 scripts/sites-up.sh
    exit
fi

# The pad's engine, bash and programs, where a build of them has made new ones
# (pad/scripts/runtime/README.md, "Changing it"), and nothing else. Each is
# named for what is in it and no page asks for one until a deploy brings
# built.json, so this changes nothing for anybody: it is what lets CI, which
# cannot build them, fetch them, check them and deploy them. None is taken away
# here; the deploy does that.
if [ "$MODE" = "--runtime" ]; then
    say "sending the pad's engine, bash and programs"
    node pad/scripts/runtime/built.mjs
    node pad/scripts/brotli-packages.mjs
    # Each with the copies nginx sends in its place.
    sending=$(mktemp)
    python3 -c 'import json
for built in json.load(open("pad/scripts/runtime/built.json")).values():
    for copy in ("", ".br", ".gz", ".zst"):
        print(built["file"] + copy)' | while read -r file; do
        if [ -f "pad/public/packages/$file" ]; then echo "$file"; fi
    done > "$sending"
    ssh "$HOST" "mkdir -p /tmp/ajar-runtime"
    # -L: a worktree's mirror is links into another's.
    # --compare-dest: not those it has already, 100 MB when only the engine is new.
    rsync -aL --checksum --compare-dest=/srv/ajar/pad/packages/ --files-from="$sending" -e "ssh ${SSH_LIMITS[*]}" pad/public/packages/ "$HOST:/tmp/ajar-runtime/"
    rm -f "$sending"
    ssh "$HOST" "$SUDO rsync -a --checksum --chown=root:root --chmod=a+r /tmp/ajar-runtime/ /srv/ajar/pad/packages/ && rm -rf /tmp/ajar-runtime"
    say "they are at $HOST; built.json, committed and pushed, is what moves the pad to them"
    exit 0
fi

# ---------------------------------------------------------------- build

say "building the relay for $TARGET"
if ! rustup target list --installed | grep -qx "$TARGET"; then
    rustup target add "$TARGET"
fi

# Rust plus a little C — SQLite, bundled, and ring's TLS primitives, for
# signing in — and the linker has to emit Linux aarch64, which a stock macOS
# toolchain will not. Three ways, in order of how little they assume (the
# container's image already has the C compiler):
BIN="target/$TARGET/release/ajar-relay"
built=$(mktemp)
if command -v cross >/dev/null 2>&1; then
    cross build --release --target "$TARGET" -p ajar-relay
elif cargo build --release --target "$TARGET" -p ajar-relay 2>"$built"; then
    :
else
    # Said, because a mistake in the code ends here as well as a machine with
    # no linker, and thrown away it was ten minutes in a container to hear it.
    echo "  cargo alone could not build it here:" >&2
    { grep -m 3 -A 3 '^error' "$built" || tail -n 5 "$built"; } >&2
    # Borrow a Linux toolchain. On an arm64 host this is a native build
    # rather than a cross one, which is why no linker had to be found.
    runtime=""
    for candidate in podman docker; do
        if command -v "$candidate" >/dev/null 2>&1 && "$candidate" info >/dev/null 2>&1; then
            runtime="$candidate"; break
        fi
    done
    if [ -z "$runtime" ]; then
        echo "  nothing here can build for $TARGET." >&2
        echo "  install one of:" >&2
        echo "      cargo install cross --git https://github.com/cross-rs/cross" >&2
        echo "      podman, or docker" >&2
        exit 1
    fi
    say "no local linker for $TARGET — building in $runtime"
    "$runtime" run --rm -v "$PWD":/src -w /src docker.io/library/rust:slim \
        bash -c "CARGO_TARGET_DIR=/src/target/container cargo build --release -p ajar-relay"
    BIN="target/container/release/ajar-relay"
fi

rm -f "$built"

say "installing the frontend workspace"
npm ci --silent --no-audit --no-fund

say "building the web client"
npm run build:ajar --silent >/dev/null
# A brotli and a gzip copy beside each of its files, which the relay sends in
# place of the file (compress-static.mjs; `router` in the relay's main.rs).
# Until 20 November the front compressed them on the way through, each time,
# at gzip's ordinary setting: the editor went out as 1.1 MB where brotli at
# its best makes it 0.8.
node pad/scripts/compress-static.mjs web/dist

say "building the pad"
# The mirrored wasm packages are about 1.1 GB of binaries, so they are not in git.
# Refusing here beats shipping a build that silently falls back to Wasmer's
# CDN — which works, but at four times the download and with the CSP's
# connect-src doing the only complaining.
if [ ! -f pad/public/packages/manifest.json ]; then
    echo "  pad/public/packages is empty — run:" >&2
    echo "      npm run build:pad && node pad/scripts/fetch-packages.mjs" >&2
    exit 1
fi
# The registry's answers, likewise: without them every start asks
# registry.wasmer.io where each package is, and Run never answers if it does
# not reply. The packages being there says nothing about these.
if [ ! -f pad/public/packages/registry.json ]; then
    echo "  pad/public/packages has no registry.json — run:" >&2
    echo "      npm run build:pad && node pad/scripts/fetch-packages.mjs --registry-only" >&2
    exit 1
fi
# Java and C++ are packages of our own, which no registry has: without
# own.json, or without one of them in it, the first `java` says the package
# does not exist. The engine, bash and the programs beside it are the pad's
# build's to see to, which stops without them (runtime/built.mjs).
for own in ajar/java:build-java ajar/cxx:build-cxx; do
    if ! grep -q "\"${own%%:*}\"" pad/public/packages/own.json 2>/dev/null; then
        echo "  pad/public/packages/own.json has no ${own%%:*} — run:" >&2
        echo "      node pad/scripts/${own##*:}.mjs" >&2
        exit 1
    fi
done
# The suggestion model, likewise not in git. Not a refusal: without it the
# pad has no Suggest switch and is otherwise the same.
if [ ! -f pad/public/packages/ajar-complete.json ]; then
    echo "  pad/public/packages has no suggestion model; the pad ships without suggestions. To add it:" >&2
    echo "      node packages/complete/scripts/install-model.mjs <model.bin> <tokenizer.json>" >&2
fi
# The preview origin is compiled in: the pad has to know which origin may
# serve what a visitor runs, and an empty value disables previews entirely,
# which is the right behaviour for a deploy without that subdomain.
# The egress endpoint is compiled in the same way and for the same reason: an
# empty value means no network policy beyond the preview's, which is what every
# build that is not this one gets.
# A brotli copy beside each package for nginx to send (brotli-packages.mjs):
# made once, in a minute and a half for each 46 MB, and kept after that.
node pad/scripts/brotli-packages.mjs
# One address may have so many of the biggest packages, all of them counted
# together, and nginx.conf names which those are. One it does not name — a
# language moved to a new version, with a new hash — would be limited on its
# own instead, on top of the rest (docs/dev/security.md, "At the edge").
big=$(sed -nE 's/^ *"~\^(.*)" \$addr_key;$/\1/p' deploy/nginx/nginx.conf | paste -sd '|' -)
unnamed=$(find pad/public/packages/ -name '*.gz' -size +15000000c | sed 's|^pad/public||; s|\.gz$||' | grep -vE "^($big)" || true)
if [ -n "$unnamed" ]; then
    echo "  over 15 MB as gzip, and not among the big packages in deploy/nginx/nginx.conf (\$big_key):" >&2
    echo "$unnamed" | sed 's/^/      /' >&2
    exit 1
fi
VITE_PREVIEW_ORIGIN="${AJAR_PREVIEW_ORIGIN:-https://preview.rishwanth.dev}" \
VITE_WISP_URL="${AJAR_WISP_URL:-wss://code.rishwanth.dev/wisp}" \
    npm run build:pad --silent >/dev/null
# Not the pages the repository's own checks open: check.html makes pads in
# whichever store it is served beside, and probe.html runs what its link says.
# Taken out of the build rather than left out of the copying, so the copies
# already on the box go too: rsync's --exclude keeps --delete from them.
rm -f pad/dist/{check,probe,net,wisp}.html
# And of the build itself: a brotli and a gzip copy beside each script, style,
# wasm and font, for nginx to send as stored (compress-static.mjs). Without
# them the SDK's 4.6 MB of wasm went to every first visit uncompressed.
node pad/scripts/compress-static.mjs
say "$(ls pad/public/packages/*.webc | wc -l | tr -d ' ') wasm packages mirrored, $(du -sh pad/public/packages | cut -f1) raw"

if [ "$FRONT" = caddy ]; then
say "building caddy with the rate-limit plugin"
# The packaged Caddy cannot rate-limit, and refuses the Caddyfile that does, so
# the one the server runs is built here from the versions pinned in
# deploy/caddy. Go is needed on this machine only.
case "$TARGET" in
    aarch64-*) CADDY_ARCH=arm64 ;;
    x86_64-*) CADDY_ARCH=amd64 ;;
    *) echo "  no Go architecture for $TARGET" >&2; exit 1 ;;
esac
if ! command -v go >/dev/null 2>&1; then
    echo "  go is not installed, and the server's caddy is built from deploy/caddy" >&2
    echo "  see docs/dev/operations.md#setting-up-a-new-machine" >&2
    exit 1
fi
CADDY_BIN=$(GOARCH="$CADDY_ARCH" deploy/caddy/build.sh)
fi

say "$(du -h "$BIN" | cut -f1) binary, $(du -sh web/dist | cut -f1) client, $(du -sh pad/dist | cut -f1) pad"

# Every inline script of the pad's page, allowed by the Caddyfile's
# Content-Security-Policy, which names each by its hash (pad/scripts/csp-check.mjs).
node pad/scripts/csp-check.mjs >/dev/null || exit 1

# ------------------------------------------------------------ bootstrap

if [ "$MODE" = "--bootstrap" ]; then
    say "bootstrapping $HOST"
    # Quoted delimiter: everything below is for the remote shell, so nothing
    # in it should be expanded here. Unquoted, the backticks in the comment
    # further down ran `caddy` on the *deploying* machine — harmless by luck,
    # but the same rule would have let a $VAR silently resolve to this box's
    # value and bootstrap the server with it.
    ssh "$HOST" "$SUDO bash -euo pipefail -s" <<'BOOTSTRAP'
# A service account with no shell and no home. It only runs one binary.
id -u ajar >/dev/null 2>&1 || useradd --system --no-create-home --shell /usr/sbin/nologin ajar
mkdir -p /srv/ajar/web /srv/ajar/pad

if ! command -v caddy >/dev/null 2>&1; then
    apt-get update -qq
    apt-get install -y -qq debian-keyring debian-archive-keyring apt-transport-https curl
    curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/gpg.key' \
        | gpg --dearmor -o /usr/share/keyrings/caddy-stable-archive-keyring.gpg
    curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/debian.deb.txt' \
        > /etc/apt/sources.list.d/caddy-stable.list
    apt-get update -qq && apt-get install -y -qq caddy
fi

# After the package, because installing it creates the `caddy` user. The log
# directory has to belong to whoever Caddy runs as, or it refuses the config
# with a permission error that looks nothing like a permissions problem.
mkdir -p /var/log/caddy
chown -R caddy:caddy /var/log/caddy
BOOTSTRAP

    say "bootstrapped — point $DOMAIN at this host's IP before the first request"
fi

# --------------------------------------------------------------- deploy

say "shipping to $HOST"
commit=$(git rev-parse HEAD)
[ -z "$(git status --porcelain --untracked-files=no)" ] || commit="$commit-dirty"
# What is served now, kept before any of it is changed.
ssh "$HOST" "$SUDO bash -s keep $commit" < deploy/release/release.sh
# The unit every time, not only on a bootstrap. It carries the flags the binary
# is invoked with, so a release that needs a new one starts against the old
# arguments and fails — which is how this deploy took the relay down: a binary
# that wanted --pad-dir met a unit that had never heard of it.
#
# Only as far as /tmp here, and the limits below. They are put in place with
# the binary, once the gigabyte between has gone over: a deploy cut off in the
# middle of that left an old binary to start against the new unit.
scp -q deploy/ajar-relay.service "$HOST:/tmp/ajar-relay.service"

# Sign-in's settings. Made once, with the public origin and nothing secret;
# the OAuth client ids and secrets are added on the box by hand (see
# docs/dev/operations.md) and this never touches the file again.
ssh "$HOST" "$SUDO bash -euo pipefail -s" <<'RELAYENV'
mkdir -p /etc/ajar
if [ ! -f /etc/ajar/relay.env ]; then
    umask 077
    printf '%s\n' \
        '# ajar-relay.service reads this. Secrets live here and nowhere else.' \
        'AJAR_PUBLIC_ORIGIN=https://code.rishwanth.dev' \
        '# AJAR_GOOGLE_CLIENT_ID=' '# AJAR_GOOGLE_CLIENT_SECRET=' \
        '# AJAR_GITHUB_CLIENT_ID=' '# AJAR_GITHUB_CLIENT_SECRET=' '# AJAR_ADMINS=you@example.com' \
        '# The paid plan (deploy/limits.env): who is on it, as AJAR_ADMINS names people.' \
        '# AJAR_PAID_ACCOUNTS=you@example.com,github:12345' \
        '# Paying for it with UPI (docs/dev/billing.md): Razorpay key, and the webhook secret.' \
        '# AJAR_RAZORPAY_KEY_ID=rzp_live_' '# AJAR_RAZORPAY_KEY_SECRET=' '# AJAR_RAZORPAY_WEBHOOK_SECRET=' \
        > /etc/ajar/relay.env
fi
RELAYENV

# The storage limits, the repo's every time (deploy/limits.env). An override
# for this box alone goes in /etc/ajar/relay.env, read after it, which the
# deploy leaves alone. The relay's tests have read this file already, so a
# value the relay would not take does not get here.
scp -q deploy/limits.env "$HOST:/tmp/ajar-limits.env"

# The egress endpoint. Node only exists on the box for this — the relay is a
# static binary — so it is installed on demand rather than in the bootstrap,
# which keeps a box that never runs it from carrying it.
scp -q deploy/wisp-server.mjs "$HOST:/tmp/wisp-server.mjs"
scp -q deploy/wisp/package.json "$HOST:/tmp/ajar-wisp-package.json"
scp -q deploy/wisp/package-lock.json "$HOST:/tmp/ajar-wisp-package-lock.json"
scp -q deploy/ajar-wisp.service "$HOST:/tmp/ajar-wisp.service"
ssh "$HOST" "$SUDO bash -euo pipefail -s" <<'WISP'
if ! command -v node >/dev/null; then
    apt-get update -qq
    apt-get install -y -qq nodejs npm
fi
mkdir -p /srv/ajar/wisp
# What it runs on is what deploy/wisp/package-lock.json names and nothing
# else: `npm ci` installs exactly those versions and refuses a package whose
# bytes are not the ones locked, and the tree is made again whenever the
# lockfile here differs from the one it was made from. Until 28 November it
# was `npm install wisp-js@0.4.1 ws ipaddr.js`, once, if the folder was not
# there: `ws` — the library that reads every frame a stranger sends this
# process — at whatever was newest on the day the box was first set up, and
# never again. An update to it in the repository reached nothing.
#
# Installed on the box rather than rsynced, so the tree is npm's and not a
# laptop's; into a folder of its own and then moved, so one that fails half
# way leaves what is running as it was. --ignore-scripts: nothing a package
# brings runs as root here, and bufferutil — a dependency of wisp-js, a
# speed-up for ws — is not compiled; ws uses the build its package carries
# for this machine if it has one, and its own JavaScript if not.
if ! cmp -s /tmp/ajar-wisp-package-lock.json /srv/ajar/wisp/package-lock.json \
    || [ ! -d /srv/ajar/wisp/node_modules/@mercuryworkshop/wisp-js ]; then
    rm -rf /srv/ajar/wisp.next
    mkdir -p /srv/ajar/wisp.next
    install -m 644 /tmp/ajar-wisp-package.json /srv/ajar/wisp.next/package.json
    install -m 644 /tmp/ajar-wisp-package-lock.json /srv/ajar/wisp.next/package-lock.json
    if ! (cd /srv/ajar/wisp.next && npm ci --omit=dev --ignore-scripts --no-fund --no-audit) >/tmp/ajar-wisp-npm.log 2>&1; then
        echo "  the egress server's packages did not install; what was running still is. npm said:" >&2
        tail -n 20 /tmp/ajar-wisp-npm.log >&2
        exit 1
    fi
    rm -rf /srv/ajar/wisp/node_modules
    mv /srv/ajar/wisp.next/node_modules /srv/ajar/wisp/node_modules
    mv /srv/ajar/wisp.next/package.json /srv/ajar/wisp.next/package-lock.json /srv/ajar/wisp/
    rmdir /srv/ajar/wisp.next
    echo "  the egress server's packages: installed from deploy/wisp/package-lock.json"
fi
rm -f /tmp/ajar-wisp-package.json /tmp/ajar-wisp-package-lock.json /tmp/ajar-wisp-npm.log
mv /tmp/wisp-server.mjs /srv/ajar/wisp/wisp-server.mjs
# Root's, and everyone's to read: the unit runs it as a user made for the
# occasion, who should not be able to write what it runs.
chown -R root:root /srv/ajar/wisp
chmod -R a+rX /srv/ajar/wisp
mv /tmp/ajar-wisp.service /etc/systemd/system/ajar-wisp.service
systemctl daemon-reload
systemctl enable --quiet ajar-wisp
systemctl restart ajar-wisp
# It was restarted and never asked: a tree it could not start on would have
# shown as `pip install` hanging in somebody's pad, days later.
for _ in 1 2 3 4 5 6 7 8 9 10; do
    if curl -fs -m 2 -o /dev/null http://127.0.0.1:8788/healthz; then
        echo "  the egress server answers"
        exit 0
    fi
    sleep 1
done
echo "  the egress server does not answer on 127.0.0.1:8788 after its restart. Its journal:" >&2
# From CI this is an annotation anybody can read, so nobody's address goes in.
journalctl -u ajar-wisp -n 30 --no-pager | sed -E 's/([0-9]{1,3}\.){3}[0-9]{1,3}|([0-9a-f]{0,4}:){3,}[0-9a-f]{0,4}/(address)/g' >&2 || true
exit 1
WISP
# To a temporary name first, then moved into place: a half-copied binary that
# systemd tries to exec is a worse outage than a few seconds of downtime.
scp -q "$BIN" "$HOST:/tmp/ajar-relay.new"
# Staged through a directory the deploy user owns, then moved into place.
#
# Kept from one deploy to the next, and compared by content: the pad is 1.1 GB,
# nearly all of it packages that did not change, and it went whole every time.
# A deploy cut off half way — on 15 October three were, the Mac they ran from
# asleep with its lid shut — started all of it again; now only what changed
# travels, and the next one takes up where that stopped. --delete still takes
# out whatever the build no longer has.
ssh "$HOST" "mkdir -p /tmp/ajar-web /tmp/ajar-pad"
rsync -a --delete --checksum -e "ssh ${SSH_LIMITS[*]}" web/dist/ "$HOST:/tmp/ajar-web/"
rsync -a --delete --checksum -e "ssh ${SSH_LIMITS[*]}" pad/dist/ "$HOST:/tmp/ajar-pad/"

ssh "$HOST" "$SUDO bash -euo pipefail -s" <<'SWAP'
# What the relay runs with, before and after: a restart ends every session and
# drops every pad being read, and a deploy of the pages alone — most of them —
# has no need of one. The pages' files are read as they are asked for.
runs_with() { sha256sum /usr/local/bin/ajar-relay /etc/systemd/system/ajar-relay.service /etc/ajar/limits.env 2>/dev/null || true; }
before=$(runs_with)
chmod 755 /tmp/ajar-relay.new
# Moved rather than copied: a half-written binary systemd tries to exec is a
# worse outage than the second of downtime a restart costs.
mv /tmp/ajar-relay.new /usr/local/bin/ajar-relay
# What it is started with, in the same breath.
mv /tmp/ajar-relay.service /etc/systemd/system/ajar-relay.service
install -m 644 /tmp/ajar-limits.env /etc/ajar/limits.env
rm -f /tmp/ajar-limits.env
systemctl daemon-reload
# Every time: on a new box the bootstrap used to enable it before the unit was
# there, which failed without a word, and the first reboot left no relay.
systemctl enable --quiet ajar-relay
# What the pages name first, then the pages (and the copies nginx sends for
# them), and only then is anything taken away, so whoever loads one meanwhile
# gets a page whose scripts are there. The first is by content, as above: a
# build gives every file a new time, and by time all 1.4 GB of the packages
# was written again at every deploy.
place() {
    mkdir -p "$2"
    rsync -a --checksum --exclude '*.html*' --exclude '/sw.js*' --exclude '/packages/*.json*' "$1/" "$2/"
    rsync -a --delete-after "$1/" "$2/"
}
place /tmp/ajar-web /srv/ajar/web
place /tmp/ajar-pad /srv/ajar/pad
# Nobody's to write but the deploy's: the relay reads one and nginx the other.
chown -R root:root /srv/ajar
chmod -R a+rX /srv/ajar
# And relay.env, which is changed by hand: read when the relay starts, so one
# changed since then is waiting for this.
started=$(date -d "$(systemctl show -p ActiveEnterTimestamp --value ajar-relay)" +%s 2>/dev/null || echo 0)
if [ "$before" = "$(runs_with)" ] && systemctl is-active --quiet ajar-relay \
    && [ "$(stat -c %Y /etc/ajar/relay.env)" -lt "$started" ]; then
    echo "  the relay is what it was; left running, and everyone on it"
else
    systemctl restart ajar-relay
fi
SWAP
# Which commit is running, for a deploy from CI to measure itself against
# (deploy/from-ci.sh). -dirty when the tree had changes git does not have.
ssh "$HOST" "echo $commit | $SUDO tee /srv/ajar/deployed >/dev/null"

# --------------------------------------------------------------- web config
#
# Every deploy, not only a bootstrap: a header, a route or a policy is as much
# a part of what is shipped as the binary, and a config that moves only on the
# rare path drifts from the repository silently.
#
# *After* the files, deliberately. Reloading a config that points at a
# directory which does not exist yet gets you a certificate and a 404 — the
# site answers, so nothing looks broken, and the deploy has already stopped.

if [ "$FRONT" = nginx ]; then
    push_nginx
else
# Back from nginx, if it is what serves: it lets go of the ports first.
if ssh "$HOST" "systemctl is-active --quiet nginx"; then
    say "switching the front back from nginx to Caddy"
    ssh "$HOST" "$SUDO systemctl stop nginx && $SUDO systemctl disable --quiet nginx && $SUDO systemctl enable --quiet caddy && $SUDO systemctl start caddy"
fi
say "updating caddy"
# The binary first, and only when it differs from what is there. It is checked
# on the box before it replaces anything: a file that does not run there, or
# runs without the plugin, never reaches /usr/local/bin.
CADDY_SWAPPED=""
want=$( (sha256sum "$CADDY_BIN" 2>/dev/null || shasum -a 256 "$CADDY_BIN") | cut -d' ' -f1)
have=$(ssh "$HOST" "sha256sum /usr/local/bin/caddy 2>/dev/null | cut -d' ' -f1" || true)
if [ "$want" != "$have" ]; then
    scp -q "$CADDY_BIN" "$HOST:/tmp/caddy.new"
    scp -q deploy/caddy/caddy.service.conf "$HOST:/tmp/caddy.conf"
    ssh "$HOST" "$SUDO bash -euo pipefail -s" <<'CADDY'
chmod 755 /tmp/caddy.new
/tmp/caddy.new list-modules | grep -qx http.handlers.rate_limit
mv /tmp/caddy.new /usr/local/bin/caddy
mkdir -p /etc/systemd/system/caddy.service.d
mv /tmp/caddy.conf /etc/systemd/system/caddy.service.d/ajar.conf
systemctl daemon-reload
CADDY
    CADDY_SWAPPED=1
    say "caddy is now $(ssh "$HOST" '/usr/local/bin/caddy version' | cut -d' ' -f1), with the plugin"
fi

push_caddyfile
fi

# ------------------------------------------------------------- the network

# How it recovers from packets lost on the way to a visitor.
ssh "$HOST" "$SUDO bash -s" < deploy/network.sh

# --------------------------------------------------------------- the watch

# What tells the maintainer when something is wrong here, or when the box has
# stopped saying anything at all (deploy/watch/watch.sh). The two addresses it
# tells are the maintainer's, put on the box by hand and never touched again;
# until they are there it looks and tells nobody, which is said here each time.
ssh "$HOST" "mkdir -p /tmp/ajar-watch"
scp -q deploy/watch/watch.sh deploy/watch/ajar-watch.service deploy/watch/ajar-watch.timer scripts/sites-up.sh "$HOST:/tmp/ajar-watch/"
ssh "$HOST" "$SUDO bash -euo pipefail -s" <<'WATCH'
id -u ajar-watch >/dev/null 2>&1 || useradd --system --no-create-home --shell /usr/sbin/nologin ajar-watch
mkdir -p /usr/local/lib/ajar /etc/ajar
install -m 755 /tmp/ajar-watch/watch.sh /tmp/ajar-watch/sites-up.sh /usr/local/lib/ajar/
install -m 644 /tmp/ajar-watch/ajar-watch.service /tmp/ajar-watch/ajar-watch.timer /etc/systemd/system/
rm -rf /tmp/ajar-watch
if [ ! -f /etc/ajar/watch.env ]; then
    umask 077
    printf '%s\n' \
        '# ajar-watch.service reads this: the two addresses at healthchecks.io it tells' \
        '# (docs/dev/operations.md, "Being told"). Whoever has one can say all is well.' \
        '# AJAR_WATCH_SITES_URL=https://hc-ping.com/' '# AJAR_WATCH_BOX_URL=https://hc-ping.com/' \
        > /etc/ajar/watch.env
fi
systemctl daemon-reload
systemctl enable --quiet --now ajar-watch.timer
for url in AJAR_WATCH_SITES_URL AJAR_WATCH_BOX_URL; do
    grep -q "^$url=https" /etc/ajar/watch.env \
        || echo "  nobody is told when something is wrong: $url is not in /etc/ajar/watch.env (operations.md, \"Being told\")"
done
WATCH

# ------------------------------------------------------------- the backups

# Everything people have made here, copied to Cloudflare R2 as it changes
# (deploy/backup/; docs/dev/operations.md, "The backups"). The bucket and its
# key are put on the box once, by hand; until then nothing is copied, which is
# said here each time.
case "$TARGET" in
    aarch64-*) LITESTREAM_BIN=$(deploy/backup/fetch-litestream.sh arm64) ;;
    x86_64-*) LITESTREAM_BIN=$(deploy/backup/fetch-litestream.sh x86_64) ;;
    *) echo "  no litestream for $TARGET" >&2; exit 1 ;;
esac
ssh "$HOST" "mkdir -p /tmp/ajar-backup"
rsync -a --checksum --compare-dest=/usr/local/bin/ -e "ssh ${SSH_LIMITS[*]}" "$LITESTREAM_BIN" "$HOST:/tmp/ajar-backup/"
scp -q deploy/backup/{backup.py,litestream.yml} deploy/backup/ajar-*.service deploy/backup/ajar-*.timer "$HOST:/tmp/ajar-backup/"
ssh "$HOST" "$SUDO bash -euo pipefail -s" <<'BACKUP'
copies_with() { sha256sum /usr/local/bin/litestream /usr/local/lib/ajar/litestream.yml /etc/systemd/system/ajar-litestream.service 2>/dev/null || true; }
before=$(copies_with)
cd /tmp/ajar-backup
mkdir -p /usr/local/lib/ajar /etc/ajar
# Not sent when the box has the same one. Put in place by a rename: the one
# before may be running.
if [ -f litestream ]; then
    install -m 755 litestream /usr/local/bin/litestream.new
    mv /usr/local/bin/litestream.new /usr/local/bin/litestream
fi
install -m 755 backup.py /usr/local/lib/ajar/
install -m 644 litestream.yml /usr/local/lib/ajar/
install -m 644 ajar-*.service ajar-*.timer /etc/systemd/system/
cd /
rm -rf /tmp/ajar-backup
if [ ! -f /etc/ajar/backup.env ]; then
    umask 077
    printf '%s\n' \
        '# The backups (docs/dev/operations.md, "The backups"): the R2 bucket, the key' \
        '# that may write to it and nothing else, and the address at healthchecks.io.' \
        '# Then: systemctl restart ajar-litestream ajar-backup' \
        '# AJAR_BACKUP_ENDPOINT=https://ACCOUNT_ID.r2.cloudflarestorage.com' \
        '# AJAR_BACKUP_BUCKET=ajar-backups' \
        '# AJAR_BACKUP_KEY_ID=' '# AJAR_BACKUP_SECRET=' \
        '# AJAR_WATCH_BACKUP_URL=https://hc-ping.com/' \
        > /etc/ajar/backup.env
fi
systemctl daemon-reload
systemctl enable --quiet ajar-litestream
systemctl enable --quiet --now ajar-backup.timer ajar-backup-test.timer
if ! grep -q '^AJAR_BACKUP_SECRET=.' /etc/ajar/backup.env; then
    echo '  NOTHING IS BACKED UP: the bucket and its key are not in /etc/ajar/backup.env (operations.md, "The backups")'
elif [ "$before" != "$(copies_with)" ] || ! systemctl is-active --quiet ajar-litestream; then
    systemctl restart ajar-litestream
fi
if ! grep -q '^AJAR_WATCH_BACKUP_URL=https' /etc/ajar/backup.env; then
    echo '  nobody is told if the backups stop: AJAR_WATCH_BACKUP_URL is not in /etc/ajar/backup.env'
fi
BACKUP

# ---------------------------------------------------------------- check

say "checking"
# The deep check: the relay answering, and both its databases too — a relay
# that started but cannot read its accounts or its pads answered the plain
# /healthz with 200 (audit B12). A relay from before it ignores the query
# and answers as /healthz does.
for i in $(seq 1 20); do
    code=$(curl -s -o /dev/null -m 10 -w '%{http_code}' "https://$DOMAIN/healthz?deep=1" || true)
    if [ "$code" = "200" ]; then
        printf '  healthz (deep): 200\n'
        printf '  version: %s\n' "$(ssh "$HOST" '/usr/local/bin/ajar-relay --version' 2>/dev/null || echo '?')"
        # And everything else a visitor needs, on all three sites: a header or
        # a route broken on one of the others was a deploy that ended green.
        # A certificate near its end is the monitor's to say, not a deploy's.
        AJAR_SITE="https://$DOMAIN" TRIES=3 WAIT=5 CERT_DAYS=0 scripts/sites-up.sh || {
            echo "  the release before is on the box: ./deploy/deploy.sh $HOST --back" >&2
            exit 1
        }
        ssh "$HOST" "$SUDO bash -s well" < deploy/release/release.sh
        printf '\n  share something at it:\n      ajar ~/some/project --relay https://%s\n\n' "$DOMAIN"
        exit 0
    fi
    sleep 1
done

echo "  the release before is on the box: ./deploy/deploy.sh $HOST --back" >&2
echo "  healthz?deep=1 never returned 200 (last: ${code:-none}): $(curl -s -m 10 "https://$DOMAIN/healthz?deep=1" || true)" >&2
ssh "$HOST" "$SUDO systemctl status ajar-relay --no-pager -l | tail -20" \
    | sed -E 's/([0-9]{1,3}\.){3}[0-9]{1,3}|([0-9a-f]{0,4}:){3,}[0-9a-f]{0,4}/(address)/g' >&2
exit 1
