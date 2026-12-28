#!/usr/bin/env bash
# Everything that has to be green before a commit.
set -euo pipefail
cd "$(dirname "$0")/.."
export PATH="$HOME/.cargo/bin:$PATH"

# In parts, so CI can run them side by side (.github/workflows/ci.yml); with
# none named, all of them, in this order, which is what a commit needs.
#
#   ./scripts/check.sh               everything
#   ./scripts/check.sh rust          fmt, clippy, cargo test
#   ./scripts/check.sh web           typecheck, every frontend build
#   ./scripts/check.sh ajar          the agent, relay and guest page: smoke and UI
#   ./scripts/check.sh pad           the pad's browser checks
#   ./scripts/check.sh pad-more      the rest of them: accounts, paying, two places, suggestions, the preview
#
# `ajar`, `pad` and `pad-more` need what `web` builds; CI builds it first in each job.

# Skipping is deliberate and opt-in, never something a missing dependency
# decides. Whatever is skipped is named in the summary, so "all green" keeps
# meaning every check ran.
skipped=""

part_rust() {
  echo "── cargo fmt ─────────────────────────────────────────"
  cargo fmt --check

  echo "── cargo clippy ──────────────────────────────────────"
  cargo clippy --all-targets -- -D warnings

  echo "── cargo test ────────────────────────────────────────"
  cargo test --quiet
}

part_web() {
  echo "── frontend typecheck ─────────────────────────────────"
  npm run typecheck
  npm run test:editor-layout
  npm run test:editor-recovery

  echo "── frontend builds ────────────────────────────────────"
  npm run build

  # The pad page's inline scripts against the Caddyfile's policy, which allows
  # each by its hash: a build that changed one passed every check here and
  # started no command in the live pad (21 October). deploy.sh asks the same.
  echo "── the pad page's inline scripts, against the CSP ────"
  node pad/scripts/csp-check.mjs

  # What the dependency files have to keep true and nothing else notices:
  # every platform's packages in the lockfile, the egress server's lockfile
  # in step with this one, one DOMPurify in each page and it the one pinned.
  echo "── the lockfiles, and each page's sanitizer ──────────"
  node scripts/check-deps.mjs

  echo "── the box's watcher notices what it is for ──────────"
  deploy/watch/check.sh

  echo "── a deploy can be taken back ────────────────────────"
  deploy/release/check.sh

  # Deleting a workspace and forgetting the Dockerfile is a build that only
  # breaks at release time. This is the cheap half of `docker build`.
  echo "── dockerfile: every COPY source exists ──────────────"
  missing=$(awk '/^COPY / && $2 !~ /^--from=/ { for (i = 2; i < NF; i++) print $i }' Dockerfile \
    | while read -r src; do [ -e "$src" ] || echo "  $src"; done)
  if [ -n "$missing" ]; then
    echo "Dockerfile copies paths that do not exist:" >&2
    echo "$missing" >&2
    exit 1
  fi
  # And the other half: what the relay has built into it from outside crates/
  # is copied. The guide for programs was not, from 9 December, and no image
  # built. (What it reads from deploy/, only its tests do.)
  missing=$(grep -rhoE 'include_(str|bytes)!\("(\.\./)+[^"]+' crates | sed 's|.*\.\./||' | grep -v '^deploy/' | sort -u \
    | while read -r src; do grep -q "^COPY $src " Dockerfile || echo "  $src"; done)
  if [ -n "$missing" ]; then
    echo "the relay is built with files the Dockerfile does not copy:" >&2
    echo "$missing" >&2
    exit 1
  fi
}

part_ajar() {
  if [ "${AJAR_SKIP_UI:-}" = "1" ]; then
    echo "── ui: layout and boot ─── skipped (AJAR_SKIP_UI=1) ──"
    skipped="the UI suite"
  else
    echo "── ui: layout and boot ───────────────────────────────"
    node scripts/test-ui.cjs
  fi

  echo "── build for the smoke tests ─────────────────────────"
  cargo build --quiet

  # The real relay and the real Litestream, which is Linux's: on a Mac in
  # podman, with the relay a deploy built there. CI's Mac has neither.
  echo "── what is backed up can be brought back ─────────────"
  if [ "$(uname)" = Linux ] || { [ -f target/container/release/ajar-relay ] && podman info >/dev/null 2>&1; }; then
    deploy/backup/check.sh
  else
    skipped="${skipped:+$skipped, and }the backups, which need Linux or podman"
  fi

  echo "── smoke: the spine ──────────────────────────────────"
  node scripts/smoke.mjs

  echo "── smoke: workspace ──────────────────────────────────"
  node scripts/smoke-workspace.mjs

  echo "── smoke: what the host does to the folder for a guest ─"
  node scripts/smoke-files.mjs

  echo "── smoke: editing ────────────────────────────────────"
  node scripts/smoke-editing.mjs

  echo "── smoke: sync ───────────────────────────────────────"
  node scripts/smoke-sync.mjs

  echo "── smoke: encryption ─────────────────────────────────"
  node scripts/smoke-encryption.mjs

  echo "── smoke: host controls ──────────────────────────────"
  node scripts/smoke-control.mjs

  echo "── smoke: what a guest's shell inherits ──────────────"
  node scripts/smoke-environment.mjs

  echo "── smoke: reconnect ──────────────────────────────────"
  node scripts/smoke-reconnect.mjs

  echo "── smoke: the host's blip ────────────────────────────"
  node scripts/smoke-hostdrop.mjs

  if [ "${AJAR_SKIP_UI:-}" = "1" ]; then
    echo "── ui: a host's blip, in the browser ─── skipped (AJAR_SKIP_UI=1) ──"
  else
    echo "── ui: a host's blip, in the browser ─────────────────"
    node scripts/check-host-drop.mjs
  fi

  if [ "${AJAR_SKIP_UI:-}" = "1" ]; then
    echo "── ui: a guest's page through what goes wrong ─── skipped (AJAR_SKIP_UI=1) ──"
  else
    echo "── ui: a guest's page through what goes wrong ────────"
    node scripts/check-guest.mjs
  fi

  if [ "${AJAR_SKIP_UI:-}" = "1" ]; then
    echo "── ui: a guest's page, with what the pad's has ─── skipped (AJAR_SKIP_UI=1) ──"
  else
    echo "── ui: a guest's page, with what the pad's has ───────"
    node scripts/check-guest-tools.mjs
  fi

  if [ "${AJAR_SKIP_UI:-}" = "1" ]; then
    echo "── ui: what a guest's page does to the guest ─── skipped (AJAR_SKIP_UI=1) ──"
  else
    echo "── ui: what a guest's page does to the guest ─────────"
    node scripts/check-guest-page.mjs
  fi

  if [ "${AJAR_SKIP_UI:-}" = "1" ]; then
    echo "── ui: a guest's terminal, key by key ─── skipped (AJAR_SKIP_UI=1) ──"
  else
    echo "── ui: a guest's terminal, key by key ────────────────"
    node scripts/check-terminal.mjs
  fi

  echo "── smoke: peer sessions ──────────────────────────────"
  node scripts/smoke-peer.mjs

  echo "── smoke: accounts — sign-in, and roles in the store and the room"
  node scripts/smoke-accounts.mjs

  # On whichever Node this is; CI runs it on the box's as well (ci.yml).
  echo "── the egress server: what one tunnel can do to it ───"
  node scripts/check-egress.mjs

  echo "── smoke: abuse ──────────────────────────────────────"
  node scripts/smoke-abuse.mjs

  echo "── acceptance ────────────────────────────────────────"
  node scripts/acceptance.mjs
}

part_pad() {
  echo "── build for the pad's checks: the relay ─────────────"
  cargo build --quiet -p ajar-relay

  echo "── the pad's shell commands, held to the real ones ───"
  python3 pad/scripts/tools-check.py

  # The pad's own checks lived only in `npm run check` under pad/, which nothing
  # ran, and an error Run never showed went unnoticed for two weeks. These two
  # are the ones a person would notice. Without a mirror here the packages come
  # from Wasmer's CDN, which the service worker falls back to on its own.
  if [ "${AJAR_SKIP_UI:-}" = "1" ]; then
    echo "── ui: the pad, as a person uses it ─── skipped (AJAR_SKIP_UI=1) ──"
    skipped="the UI suite"
  else
    echo "── ui: the pad, as a person uses it ──────────────────"
    # check.ts, in a real browser: what has to be true underneath — among it,
    # documents bound to real editors — and nothing ran it but `npm run check`.
    node pad/scripts/browser-check.mjs
    node pad/scripts/terminal-check.mjs
    node pad/scripts/shell-check.mjs
    node pad/scripts/programs-check.mjs
    node pad/scripts/user-check.mjs
    node pad/scripts/upload-check.mjs
    node pad/scripts/search-check.mjs
    # The whole of it in one visit. Here since 28 December: the day before, it was
    # run only against the live site, and found there that a slow line had no terminal.
    node pad/scripts/app-check.mjs
    # And a first Run that waits for none of the runtime.
    node pad/scripts/first-check.mjs
  fi
}

# The rest of the pad's browser checks, apart so CI can run them beside the
# ones above: together they were the longest job by far. Needs a built pad,
# as `web` leaves it, and builds the relay itself.
part_pad-more() {
  echo "── build for the pad's checks: the relay ─────────────"
  cargo build --quiet -p ajar-relay
  if [ "${AJAR_SKIP_UI:-}" = "1" ]; then
    echo "── ui: accounts, two places, the preview ─── skipped (AJAR_SKIP_UI=1) ──"
    skipped="the UI suite"
  else
    echo "── ui: accounts — owner, editor and viewer ───────────"
    node pad/scripts/accounts-check.mjs
    echo "── ui: paying for the paid plan ──────────────────────"
    node pad/scripts/billing-check.mjs
    echo "── ui: what the pad's pages do to the person at them ─"
    node pad/scripts/page-check.mjs
    echo "── ui: two places in one pad ─────────────────────────"
    node pad/scripts/pair-check.mjs
    echo "── ui: what is typed and made in a pad is kept ───────"
    node pad/scripts/keep-check.mjs
    # Skips without the model in pad/public/packages, which CI does not have,
    # and is then named at the end with whatever else was.
    echo "── ui: suggestions as you type ───────────────────────"
    node pad/scripts/complete-check.mjs
    [ -f pad/public/packages/ajar-complete.json ] || skipped="suggestions as you type, for want of the model"
    # Last, because it needs a build of its own: the preview origin is
    # compiled in, and this one is the check's local host. The dist it leaves
    # is that build; deploy.sh makes its own.
    echo "── ui: the preview, a small browser ──────────────────"
    (cd pad && VITE_PREVIEW_ORIGIN=http://127.0.0.1:5251 npx vite build --logLevel warn && node scripts/preview-check.mjs)
  fi
}

[ $# -gt 0 ] || set -- rust web ajar pad pad-more
for part in "$@"; do
  case "$part" in
    rust | web | ajar | pad | pad-more) "part_$part" ;;
    *) echo "check.sh: no part called $part — rust, web, ajar, pad or pad-more" >&2; exit 2 ;;
  esac
done

echo
if [ -n "$skipped" ]; then
  echo "all green except $skipped — skipped, so this is not a full gate"
else
  echo "all green"
fi
