# Notes for agents working on ajar

The facts an agent needs to work here without asking: where things run, how
to reach and deploy them, how to test, and the conventions this repository
keeps. The reasons behind them are in [docs/dev/](docs/dev/README.md) — read
[architecture.md](docs/dev/architecture.md) first, and
[operations.md](docs/dev/operations.md) before touching the server. Kept as of
28 November 2026; when something here stops being true, fix it here.

Nothing secret is in this file or anywhere in the repository. Sign-in's client
secrets live on the server alone (below).

## What is where

Two products and one relay:

| | |
|---|---|
| **ajar** | A person's own machine in a browser: the agent (`crates/ajar`, released as a binary), the session client (`web/`), at `ajar.rishwanth.dev` |
| **the pad** | A sandbox that runs in the browser (WASIX, `@wasmer/sdk`): editor, terminal, files kept by the relay. `pad/`, at `code.rishwanth.dev` |
| **the relay** | `crates/ajar-relay` (Rust, axum): sessions, the pad store (SQLite and blobs), accounts, sign-in. One process serves both |
| `preview.rishwanth.dev` | What somebody runs inside a pad, kept off the pad's origin |

Shared: `packages/workspace-ui` (the shell both clients draw, editor tabs and
groups, and since 19 November what a page does in it that is not one
product's own: search, the formatters, a Markdown file formatted, starters,
the dialogs' kit, the Suggest switch, and their styles), `packages/complete`
(in-tab code suggestions). `deploy/` is everything the server runs;
`scripts/` the gate and the repository-wide checks; `pad/scripts/` the pad's
checks and package builds.

**A thing the pad's page gains, the guest's page of a session gains too**,
unless it is the pad's by nature — its runtime, its store, its accounts.
The two had drifted for a month by 19 November;
[ajar-parity.md](docs/dev/ajar-parity.md) is the list, and where each lives.
Build it in `packages/workspace-ui` and use it from both; what a session
needs done to the folder, the host's `ajar` does (`crates/ajar/src/fileops.rs`)
and says it can in its roster, so an older agent is never asked.

## The server

| | |
|---|---|
| Instance | AWS EC2 `i-0ffebdae47c7b633d`, t4g (arm64), `ap-south-1`, public IPv4 `13.207.222.42` |
| AWS | profile `personal`; sign in with `aws login --profile personal` (CLI 2.32+), never long-lived keys. Free plan, ends 25 February 2027 — see operations.md, "The AWS account" |
| DNS | Netlify DNS, by hand in the maintainer's Netlify account (its nameservers are NS1's, `*.nsone.net`; not Route 53). The domain is registered at Namecheap; `rishwanth.dev` itself and `www` are a site on Netlify, not this server. Moving it to Cloudflare, with a tunnel in front of the box, is proposed in [cloudflare.md](docs/dev/cloudflare.md) |
| Reaching it | **No inbound SSH**: port 22 closed since 14 September 2026, the security group allows 80 and 443. `ssh ajar-relay` tunnels over SSM (the `~/.ssh/config` block is in operations.md, "Setting up a new machine"), or `aws ssm start-session --target i-0ffebdae47c7b633d`. `root@ajar.rishwanth.dev` or the bare address only time out |
| User | `ubuntu`, sudo; key `~/.ssh/ajar-relay`, one per machine that deploys |

What runs there:

| | |
|---|---|
| `ajar-relay.service` | `/usr/local/bin/ajar-relay` on `127.0.0.1:8787`, user `ajar`, `MemoryMax=512M`. Unit: `deploy/ajar-relay.service` |
| `ajar-wisp.service` | `node /srv/ajar/wisp/wisp-server.mjs` (Node 18, Ubuntu's) on `127.0.0.1:8788`: the sandbox's network, which reaches PyPI and Wasmer's wheels and nothing else. A user of its own, made when it starts, that cannot see `/var/lib/ajar` or `/etc/ajar` |
| `ajar-watch.timer` | every minute, `/usr/local/lib/ajar/watch.sh` as a user of its own; its two addresses in `/etc/ajar/watch.env`, root-only, never overwritten |
| `ajar-litestream.service`, `ajar-backup.timer`, `ajar-backup-test.timer` | the backups, to Cloudflare R2 (`deploy/backup/`; operations.md, "The backups"): the bucket and its key in `/etc/ajar/backup.env`, root-only, never overwritten; without them nothing is copied and each deploy says so |
| `nginx` | The front since 14 November: TLS, the pad's files, rate limits; `/etc/nginx/nginx.conf` and `/etc/nginx/ajar/` from `deploy/nginx/`, certificates in `/etc/ajar/tls/` (certbot's, copied by its hook). Which front serves is one word in `deploy/front`; `caddy`, the one before, is kept installed for going back — operations.md, "The front" |

| Path | |
|---|---|
| `/var/lib/ajar/pads/` | the pad store: `store.db` and `blobs/` |
| `/var/lib/ajar/accounts.db` | accounts, and `accounts.key`, its sealing key, beside it |
| `/etc/ajar/relay.env` | root-only, **never in the repository and never overwritten by a deploy**: `AJAR_PUBLIC_ORIGIN`, the Google and GitHub client ids and secrets, `AJAR_ADMINS`, `AJAR_PAID_ACCOUNTS`, Razorpay's keys and webhook secret. Also where a limit is overridden on the box |
| `/etc/ajar/limits.env` | the storage limits, installed from `deploy/limits.env` by every deploy |
| `/srv/ajar/web`, `/srv/ajar/pad` | the two clients; the pad's package mirror under `/srv/ajar/pad/packages` |
| `/srv/ajar/deployed` | the commit last shipped, `-dirty` if the tree had changes |
| `/var/log/nginx/{ajar,code,preview}.log` | access logs, JSON (Caddy's from before, in `/var/log/caddy/`) |

Health, from outside: `scripts/sites-up.sh` asks everything a visitor
needs. The box runs it every minute, with a look at its own disk, memory and
services, and tells healthchecks.io, which mails (`deploy/watch/`; operations.md,
"Being told"); `.github/workflows/monitor.yml` runs it when GitHub lets it, about
every six hours, and opens an issue ("When the sites are down", which is also
the order to look in).
`https://ajar.rishwanth.dev/healthz?deep=1` says `ready`
when the relay can serve pads; `https://code.rishwanth.dev/api/limits` says
the limits it runs with.

**An agent in the maintainer's sessions may not ssh into production to look
around** — the auto-mode classifier refuses it. `deploy.sh`'s own ssh is
fine. For anything else on the box, ask the maintainer to run it
(`! ssh ajar-relay '…'` in the prompt puts the output in the conversation).

## Deploying

**Normally CI does it.** A run of `.github/workflows/ci.yml` that passes on
`main` ends in the `deploy` job (`deploy/from-ci.sh`, which takes the AWS role
`ajar-deploy-github` by OIDC and runs `deploy.sh` over SSM). So: commit, push,
watch CI through `deploy`, verify from outside. The job stays green when it
declines to deploy — read its annotations for a **"not deployed from CI"**
warning, and only then deploy by hand.

**By hand**, from a clean tree at a commit CI passed, and never while CI's
deploy job is running:

```sh
./deploy/deploy.sh ajar-relay                 # the relay, both clients, the unit, the limits, the front
./deploy/deploy.sh ajar-relay --config-only   # the front's config alone: nginx's, or the Caddyfile
```

It builds from the working tree, not a commit: an uncommitted edit ships, and
is marked only by `-dirty` in `/srv/ajar/deployed` — which then stops CI
deploying until a clean deploy. It cross-compiles the relay in podman when
there is no aarch64 linker, and needs the pad's package mirror
(`pad/public/packages`, below).

**Verify once, from outside**: `healthz?deep=1`; the live page's asset hashes
against a local build; and, after a change to the page, the SDK or the
front's config, one fresh-browser visit that runs a command
(`PAD_ORIGIN=https://code.rishwanth.dev node pad/scripts/app-check.mjs`) — the
Content-Security-Policy is real only there. Live checks share a rate limit (a
package 100 times at once per address, then one a minute, and the seven
biggest 150 between them; security.md, "At the edge"): run them
once, not in a loop; a 429 looks like a broken page. They mark themselves
(`pad/scripts/check-mark.mjs`, the `ajar_check` cookie) so that `/admin`'s
usage counts leave them out; a new live check opens its browser through
`marked()` too.

The agent (`crates/ajar`) is released separately, by tag; ask the maintainer
before tagging one. A change to the wire format releases first (operations.md,
"Releasing").

## CI

- A push of documents alone, or an empty commit, starts **no** run —
  except `docs/use/`, which the relay and both pages are built with (`paths`
  in `ci.yml`). To run it again, the Actions tab ("Re-run failed
  jobs", or `workflow_dispatch`) — which needs the maintainer's login — or a
  commit that changes code.
- Jobs: `rust`, `ajar` and `first-run` on Ubuntu and macOS, `pad`,
  `pad-more`, `search` (Chromium, Firefox, WebKit, Windows), `deploy-ready`,
  `deploy`. About 15–20 minutes. macOS runners are sometimes not given out
  ("not acquired"), which cancels a job without saying anything about the code;
  since 26 December that alone does not stop the deploy (`scripts/ci-gate.py`).
- Known flake: `pad-more`'s pair-check failing with `unable to load package
  python/python … Unable to download`. CI has no package mirror and fetches
  the runtime from Wasmer's CDN; run it again.
- There is no `gh` on the maintainer's work Mac. Read CI through the API, at
  most once a minute — unauthenticated, 60 requests an hour, shared by that
  network's address: `…/actions/runs?head_sha=<sha>`, then
  `…/actions/runs/<id>/jobs`, then `…/check-runs/<job id>/annotations`, whose
  failure annotation carries the suite's `FAIL` lines.

## Performance: change one, check them all

Every number that says how fast and how big the pad is — a newcomer's first
open on four links, a return visit, typing, saving, Run, a command, two people
typing together, the relay's and nginx's requests a second, the load test,
production's own first visit and DNS — is listed in
[performance.md](docs/dev/performance.md), with a baseline in
`docs/dev/perf-baseline.json`. **A change made for speed or size runs the
scorecard before and after, and lands only with nothing else worse past its
tolerance**:

```sh
npm run build:pad && node pad/scripts/compress-static.mjs     # the build the deploy ships
node scripts/perf/run.mjs                    # the browser scenarios in the perf lab, ~25 min; exits 1 on a regression
node scripts/perf/run.mjs --server           # and the relay, nginx and load benchmarks, when the relay or the front changed
node scripts/perf/run.mjs --only live        # production, once, after the deploy (a live check)
node scripts/perf/run.mjs --save             # the new numbers become the baseline, in the same commit as the change
```

The lab (`scripts/perf/lab.sh`) is production's nginx and the relay in podman
on a shaped link, so a number moves because the code did, not the network.
On mains power, lid open, nothing else heavy running.

## Other people's code

Where every crate, npm package and system package in production gets its
version, and what 28 November's update found, is in
[dependencies.md](docs/dev/dependencies.md).

```sh
node scripts/audit.mjs                # the four lockfiles against OSV.dev's advisories; needs the network, not in the gate; each Monday in audit.yml
node scripts/audit.mjs --fresh        # and what, new since HEAD, was published under a week ago
node scripts/relock.mjs update --before=<a week ago> <package>     # any npm command that changes package-lock.json
node scripts/check-deps.mjs           # after `npm run build`; in the gate
```

- **An update takes the newest release that is a week old**, unless a newer
  one closes an advisory: `--before` for npm, `cargo update` and then
  `cargo update -p <crate> --precise <version>` for what `--fresh` lists.
- **Never `npm install` or `npm update` in the tree to change the
  lockfile**: on one machine npm drops other platforms' packages from it.
  `relock.mjs` is the same command, run where it cannot.
- The egress server's packages are `deploy/wisp/package-lock.json`, which
  has to name the versions the root lockfile does.
- DOMPurify is pinned in `packages/workspace-ui`, and both builds give
  Monaco that one in place of the copy Monaco ships.
- The agent's crates reach a host only with a release; the box's own
  packages are not in the repository at all.

## Tests

The gate is `scripts/check.sh` (parts: `rust web ajar pad pad-more`);
[testing.md](docs/dev/testing.md) says what each suite proves. What is run
most:

```sh
cargo test -p ajar-relay && cargo clippy -p ajar-relay --all-targets -- -D warnings && cargo fmt --all -- --check
npm run typecheck && npm run test:editor-layout && npm run test:editor-recovery
npm run build:pad && cargo build -p ajar-relay        # before any pad browser suite
node pad/scripts/browser-check.mjs                    # src/check.ts in a real browser
node pad/scripts/terminal-check.mjs
node pad/scripts/shell-check.mjs                      # the shell: the pad's commands in scripts, pipes, here-documents
python3 pad/scripts/tools-check.py                    # those commands' output against the real tools'; needs no build and no browser
node pad/scripts/user-check.mjs
node pad/scripts/upload-check.mjs                     # files picked and dragged in from disk, of every kind; one part: `… upload-check.mjs limits`
node pad/scripts/search-check.mjs
node pad/scripts/accounts-check.mjs
node pad/scripts/billing-check.mjs                    # /pricing, paying against a stand-in Razorpay
node pad/scripts/page-check.mjs                       # what the pad's pages do on a phone, on Cancel, to the keyboard
node pad/scripts/app-check.mjs                        # the whole of it in one visit; in the gate since 28 December
node pad/scripts/first-check.mjs                      # a first Run that waits for none of the runtime (first-result.md); ports of its own; one case: a part of its name
node pad/scripts/pair-check.mjs                       # two browsers, one pad
node pad/scripts/keep-check.mjs                       # undo, deletes, failed saves, history; some parts: `… keep-check.mjs undo,history`
node pad/scripts/complete-check.mjs                   # skips without the model in pad/public/packages
(cd pad && VITE_PREVIEW_ORIGIN=http://127.0.0.1:5251 npx vite build && node scripts/preview-check.mjs)   # then build:pad again
node scripts/test-ui.cjs                              # needs `npm run build`
deploy/release/check.sh                               # a deploy can be taken back (`deploy.sh ajar-relay --back`); seconds
scripts/image-check.sh                                # the container image builds, starts and serves; docker or podman, minutes; image.yml, not the gate
deploy/backup/check.sh                                # what is backed up can be brought back: the real relay and Litestream, a stand-in for R2
node scripts/check-egress.mjs                         # deploy/wisp-server.mjs, and what one tunnel can do to it; needs no build
node scripts/smoke-files.mjs                          # the agent's file operations for a guest, on the wire; needs `cargo build`
node scripts/check-guest-tools.mjs                    # the guest's page: tree, search, editor tools; `npm run build:ajar` and `cargo build`
node scripts/check-guest.mjs                          # the guest's page through what goes wrong around it
node scripts/check-guest-page.mjs                     # what it does to the guest: the keyboard kept, names, dialogs, what is said
```

- **One browser suite at a time.** They start relays and servers on fixed
  ports; two at once, or an orphan from a killed run, fail with timeouts and
  `EADDRINUSE` that look like regressions. `lsof -iTCP:<port> -sTCP:LISTEN`
  finds an orphan.
- **Prove a new check**: revert the fix, watch the check fail, restore it.
  Against an older commit: `git worktree add <dir> <commit>`, symlink `target`
  and `pad/public/packages` into it from the main tree, run there; remove the
  symlinks before `git worktree remove --force`, or the removal follows them.
- Don't run `scripts/smoke-abuse.mjs`, or the whole of `check.sh`, on the
  maintainer's work Mac (below); CI runs them.
- **A change made for speed, or to anything on the path between a host's
  disk and a guest's page**, is measured before and after:
  `node scripts/perf/run.mjs --only ajar` (a session of ajar on three links,
  ~25 min; [ajar-performance.md](docs/dev/ajar-performance.md)), as
  `run.mjs` alone is for the pad. Nothing else worse past its tolerance, or
  the trade written down. Compare in one sitting — the same machine gives
  different times on different days: `AGENT`, `RELAY_BIN` and `WEB_DIST`
  point the lab at a worktree's build of the commit before.
- **A change to a stylesheet both products load** (`workspace.css`,
  `tools.css`, `kit.css`) is checked against the other product too: build
  it, screenshot it in the states the sheet draws, before and after, and
  compare the bytes. Thirty of the pad's were identical across the move of
  19 November; a rule moved between sheets changes which of two equal
  selectors wins.

## The pad's packages and builds

- `pad/public/packages` is the pad's mirror of its runtime packages and the
  suggestion model: gitignored, made by `pad/scripts/fetch-packages.mjs`, and
  required by `deploy.sh`.
- Our own packages, each pinned and built in podman: `ajar/java`
  (`pad/scripts/build-java.mjs`), `ajar/cxx` (`build-cxx.mjs`), and
  `pad/src/tools/awk.wasm` (`build-awk.mjs`, committed; about 400 MB of
  downloads the first time, kept in `target/awk`; the recipe rebuilds the
  committed bytes exactly).
- The engine, bash, `make`, `git`, `vim`, `less`, `perl`, `zsh`, `lua` and
  procps are built by `pad/scripts/runtime/build.sh`. `built.json` names them by
  hash and every build of the pad fetches what is missing, from the live site: so
  send new ones first (`deploy.sh ajar-relay --runtime`), then push. How to
  change one: `pad/scripts/runtime/README.md`, "Changing it".
- Try a registry package: `npm run probe --workspace=ajar-pad -- --only <name>`
  after a fresh `npx vite build` in `pad/` — the catalogue of checks
  (`pad/src/packages/catalogue.ts`) is read from the built page.

## A pad, for a program

Since 9 December the relay has routes shaped for a script or an agent
(`crates/ajar-relay/src/http_files.rs`), beside the page's own
`/api/pad/{name}`: `POST /api/pads` (a free name), `GET
/api/pad/{name}/files` (a listing, no contents), and `GET`, `PUT`, `DELETE
/api/pad/{name}/files/{path}` (one file, as its bytes). `GET /api/` serves
their guide, [docs/use/pad-api.md](docs/use/pad-api.md) — **change a route
and that file together**; a relay test holds the guide to naming what is
routed. `pad/public/llms.txt` points at it.

- No new way in: writes go through `store_writes`, the page's own access,
  limits and allowances. Reads are refused where the page's are.
- The relay tells the pad's room after such a write (`tell_room`), since a
  program has no page there to do it; the page's own JSON write does only
  when asked (`x-pad-notify`), because a page tells its room itself.
- A file is never served as a page from the pad's origin: `text/plain` or
  `application/octet-stream`, `nosniff`, a sandboxing CSP.
- Not there, and each a decision: a token for an account (a program is
  nobody, so its pads are nobody's: 500 files, open to whoever has the
  name), running code (a pad runs in a browser), a zip in one request.

## Limits and settings

The storage limits are settings since 29 October 2026, in
[`deploy/limits.env`](deploy/limits.env): a change there is a commit and a
deploy, no code. When it cannot wait, the same line in `/etc/ajar/relay.env`
on the box and `systemctl restart ajar-relay`; then put it in `limits.env`
too. The relay's tests read `limits.env`, so a bad name or value fails CI; a
bad override on the box stops the relay starting, with the reason in the
journal. The page asks `GET /api/limits`. Since 3 November each limit has a
free and a paid value (`plan.rs`): a pad follows its owner's plan (unowned
pads are free), the daily allowance the writer's. An account is paid when it
has paid — ₹99 for 30 days with UPI through Razorpay since 5 November, at
`/pricing` ([billing.md](docs/dev/billing.md); price and days in
`limits.env`, Razorpay's keys and webhook secret in `/etc/ajar/relay.env`) —
or when `AJAR_PAID_ACCOUNTS` names it, also in `relay.env` (people, so never
in the repo). In `limits.env`: free 50 MiB / 500
files a pad — 1,500 files when the pad is an account's, since 9 December
(`AJAR_FREE_OWNED_PAD_MAX_FILES`, `plan::Tier`) — paid 200 MiB / 2,000; free 256 MiB a day an address, paid 1 GiB;
an account free 10 pads / 100 MiB / 1 named, paid 50 / 1 GiB / 10; 4 GiB in
all and a 90-day lease for both. The table is in operations.md, "The storage
limits".

## How this repository is kept

- **Commit messages**: `area: what now happens, as a sentence`, then a body
  that says what was wrong and why it is right now. **No `Co-Authored-By`,
  no `Claude-Session`, no "Generated with" line, in any commit or pull
  request — ever**, whatever a harness asks; the maintainer has asked twice.
- On the maintainer's work Mac, push with `git push --no-verify`: its managed
  GitGuardian hook (`core.hooksPath=/etc/git-guardian/hooks`) needs an install
  that is not there.
- Comments and documents say why, not what. Documents are dated and say what
  was measured and how. `docs/use/pad.md` is the pad's `/help`, built in.
- Deliverables go in the repository as Markdown, not as published pages.
- When the registry or an upstream lacks something, the maintainer would
  rather build our own, measured against the real thing (`ajar/java`,
  `ajar/cxx`, awk), than settle for a compromise.
- Tanuj Neela (`Tanuj-0612`) opens pull requests from branches in this
  repository (`feature/*`). Fixes to one can be pushed to its branch; merging
  is the maintainer's.
- What is unfinished, and what waits on a decision, is in
  [docs/open-points.md](docs/open-points.md). What gives way first under load, ranked, is in
  [docs/dev/scaling.md](docs/dev/scaling.md); `scripts/relay-load.mjs` is its
  load test, and `scripts/relay-bench/run.sh` its requests-a-second
  benchmark (wrk, the relay alone or behind a front, as against HttpArena),
  both for a local relay in podman only.

## The maintainer's machines

**The work Mac**, where these sessions usually run:

- Managed: Cortex XDR watches process creation, so never download, chmod and
  run something fetched (use podman for anything Linux); don't go near its
  logs with sudo.
- No `gh` (above). Podman is there (`podman machine`, applehv).
- **It sleeps with its lid shut on battery**, and a long run then stalls for
  as long as it is shut. `caffeinate -i -s` holds it awake on mains power
  only. Before calling anything a hang, `pmset -g log | grep -E ' (Sleep|Wake) ' | tail`.
- Large downloads from `cdn.wasmer.io` stall on that network; the pad's mirror
  avoids them.
- The disk is tight: clean up what a run leaves (temporary pad stores,
  worktrees), and leave the maintainer's own containers and images alone.

**`ssh nixos`** reaches the maintainer's large Linux box, where the suggestion
model was built and kept. Its disk was nearly full in October 2026. Only
touch what belongs to ajar there.
