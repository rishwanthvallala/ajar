# What runs on other people's code, and how it is kept current

Everything in production that somebody else wrote: where its version is
decided, how it is brought up to date, and how it is known whether a version
in use has a published flaw. Written 28 November 2026, when the maintainer
asked for production's packages to be updated after a season of advisories;
what that found and changed is [at the end](#28-november-2026-what-was-found-and-changed).

```sh
node scripts/audit.mjs                 # every version locked, asked of OSV.dev; exit 1 on an advisory not already known
node scripts/audit.mjs --fresh         # and which versions, new since HEAD, were published under a week ago
node scripts/relock.mjs update --before=2026-11-21 vite     # an npm command that changes the lockfile, safely
node scripts/check-deps.mjs            # after `npm run build`: what the dependency files must keep true (in the gate)
```

## What runs where

| | Runs | Its version is decided by | Brought up to date by |
|---|---|---|---|
| The relay's crates (420 of them) | on the box | `Cargo.lock` | `cargo update`, a deploy |
| The agent's crates (the same lockfile) | on every host's machine | `Cargo.lock` at the release's tag | a release — a deploy does nothing for an agent already installed |
| What is bundled into the two pages: Monaco, xterm, Yjs, DOMPurify, marked, the formatters, `@wasmer/sdk` | in visitors' browsers | `package-lock.json` | `scripts/relock.mjs`, a deploy |
| What builds the pages: Vite, Rolldown, esbuild, TypeScript, Playwright | here and in CI | `package-lock.json` | the same; never served |
| The egress server's packages: `wisp-js`, `ws` | on the box, facing the internet through nginx | `deploy/wisp/package-lock.json`, since 28 November | `relock.mjs` for the root lockfile, the same versions in that one, a deploy |
| Litestream, which copies the databases | on the box, reading every account and pad | a version and two SHA-256s in `deploy/backup/fetch-litestream.sh` | by hand: that file, `deploy/backup/check.sh`, a deploy |
| Node, nginx and its modules, OpenSSL, certbot, the kernel | on the box | Ubuntu 24.04's archive, and whatever applies its updates | **the box itself — nothing in this repository** ([below](#the-boxs-own-packages)) |
| The Rust toolchain | CI | `stable` on the day of the run | every run |
| The actions CI runs, the deploy among them | GitHub | a commit, with the tag it was in a comment | by hand ([below](#the-actions)) |
| The AWS CLI and the Session Manager plugin, in the job that deploys | GitHub | a version and a SHA-256 in `ci.yml` | the same |
| The sandbox's packages: Python, bash, `ajar/java`, `ajar/cxx` | in a visitor's own tab | `pad/src/runtime.ts`, the mirror | `fetch-packages.mjs`. A flaw in one reaches the code its own visitor chose to run, in their tab |
| Caddy and its plugin (`deploy/caddy/go.mod`) | nowhere since 14 November | — | before going back to it; not audited |

## Two questions, two scripts

**Does a version in use have a published flaw?** `scripts/audit.mjs` reads
the four lockfiles and asks [OSV.dev](https://osv.dev), which holds
RustSec's, GitHub's and npm's advisories together. It prints each, with the
version that fixes it, and exits 1 — unless the advisory is listed in the
script under `KNOWN`, with why it stays. Four are:

- `smallstr`: a notice that it has no maintainer, not a flaw. `yrs`, the
  agent's CRDT, depends on it up to its newest release.
- Two copies of DOMPurify that Monaco's `package.json` names, 3.2.7 and
  3.4.8, with 23 and 10 advisories. npm installs them; no page is built with
  them ([below](#one-dompurify-in-a-page)).
- `memmap2` 0.6 in `pad/scripts/webc-trim`, which `webc` names: about three
  calls nothing there makes, in a tool that runs where the packages are
  mirrored.

It is not in the gate. It needs the network, and an advisory published
tomorrow says nothing about the commit being checked today: a red CI run
for it would stop a deploy that has nothing to do with it. Run it before
and after an update, and when a CVE is in the news. Since 27 December
`.github/workflows/audit.yml` asks each Monday, apart from the gate: a run that
fails is a mail, and stops nothing.

**Is what the dependency files promise still true?** `scripts/check-deps.mjs`
is in the gate (`check.sh web`), needs no network, and holds three things
that have each gone wrong, or could, with every page working and every
other check green: every platform's packages are in the lockfile; the
egress server's lockfile names the versions the root one does, so what
`wisp-check.mjs` runs here is what runs there; each built page carries one
DOMPurify, at the version pinned. Each was proved by breaking it.

## An update takes what is a week old

A release a day old has been read by nobody. The packages hijacked in the
last two years were found and withdrawn within days, and the projects hit
were the ones that installed the newest of everything; a lockfile is what
kept the rest out. So an update moves to the newest release **published at
least seven days ago**, unless a newer one is what closes an advisory.

- npm: `--before=<a week ago>` on the command, through `relock.mjs`.
- cargo has no such flag. `cargo update`, then `node scripts/audit.mjs
  --fresh` lists what is under a week old, and each is stepped back:
  `cargo update -p hyper --precise 1.12.0`. Crates that pin each other
  (`clap` and `clap_builder`, `zerocopy` and its derive) follow the first.

On 28 November this held back nineteen crates — `hyper` 1.13.0 at four days
and `cc` 1.12.0 at one among them — and two npm packages, `ws` 8.23.1 and
`postcss` 8.5.34, both a day old. One stayed: `cookie` 0.18.3, five days
old, because it is the fix for an advisory and is compiled into nothing
here.

## Changing what the lockfile holds

npm, asked to change `package-lock.json` on one machine, leaves out of it
some packages that are built for other machines. On a Mac the eleven
`lightningcss-*` packages become one — `--package-lock-only` does it too,
and worse with a `node_modules` beside it — and the next `npm ci` on Linux
installs a tree with no CSS minifier: `Cannot find module
'../lightningcss.linux-x64-gnu.node'`, which reads like a local problem.
It has cost two sessions: a lockfile from Windows in PR #2 that carried
win32 binaries only, and one regenerated on a Mac when a dependency moved
between workspaces.

`scripts/relock.mjs` is npm's command, run in a copy that has the manifests
and the lockfile and nothing else, with what npm left out put back — as it
was where the version asked for has not changed, from the registry's record
of that version where it has. It prints every version that changed.
`check-deps.mjs` then says whether every platform's packages are there: 99
of them on 28 November.

Two things it does not do. It will not move a package *back*: `npm update
--before` leaves a newer version alone, and naming the older one to
`npm install` nests a second copy under one workspace. The two that were
stepped back on 28 November had their entries rewritten from the registry's
record of the older version — its address and its hash — and `npm ci`,
which checks each package's bytes against the hash locked, installed them.
And it does not touch `deploy/wisp/package-lock.json`, which has no
platform packages: `npm install --package-lock-only --before=…` in a copy
of that folder.

## The actions

Every action in `.github/workflows/` is named by commit since 23 December,
with the tag it was in a comment. A tag is moved by whoever has the action's
repository — in March 2025 one that some 23,000 repositories used was moved to
a commit that printed their secrets — and the deploy's job holds a role that
opens SSH to the box. To move one, the commit its tag names now:

```sh
git ls-remote https://github.com/actions/checkout 'refs/tags/v4*'     # the line ending ^{} is the commit, where there is one
```

`dtolnay/rust-toolchain` has a branch for each toolchain, so named by commit it
is told which: `toolchain: stable`, which floats, as before. The two programs
the deploy installs as root are downloaded by version and held to a hash in
the workflow.

## One DOMPurify in a page

DOMPurify decides what of a Markdown file's HTML may be drawn, and a pad's
Markdown file is a stranger's: it is the one bundled package whose flaws
are an attack on a visitor. `packages/workspace-ui` pins it exactly.

Monaco has its own. Its package ships a copy inside its build
(`esm/vs/base/browser/dompurify/dompurify.js`) and imports it by that path,
so the version its `package.json` names is never what a page gets, and no
update, override or `npm audit fix` reaches it: the copy is whatever was
current when that Monaco was cut. Until 28 November the pad's page carried
3.2.7 that way, the session's 3.4.8, each beside the 3.4.8 the pages used
themselves.

Both builds now point Monaco's import at ours
(`packages/workspace-ui/build/one-sanitizer.ts`, an alias in each
`vite.config.ts`). The two files export the same thing; Monaco 0.55's code
that calls it is byte for byte Monaco 0.56's, which ships a 3.4 itself.
Monaco uses the module's default sanitizer and takes every hook off it
after each use; `markdown.ts` makes one of its own, so its hook — what
keeps a code block's language — is not Monaco's to remove. `src/check.ts`
draws a hover's Markdown through Monaco and then formats a file, and holds
both; with a sanitizer that does nothing in Monaco's place it fails.

None of the eight advisories between 3.4.8 and 3.4.18 matched how the
pages call it: they are about `IN_PLACE`, `SAFE_FOR_TEMPLATES`,
`setConfig`, a Trusted Types policy, an XHTML parser and custom elements,
none of which is used here, by us or by Monaco. That was luck of
configuration, not a property to rely on. What the pad's Monaco was open
to with 3.2.7 was not worked out — some of those twenty-one are about any
use at all — but nothing in these pages hands Monaco a stranger's
Markdown: no hover or completion here carries any.

Monaco itself is two minors behind (0.55.1 in the pad, 0.56.0 in a
session's page, 0.58.0 current) with no advisory of its own. Moving it is a
piece of work — 0.56 already loads its editor features differently — and
is in [open-points.md](../open-points.md).

## The egress server's packages

`deploy/wisp-server.mjs` is the one Node process on the box, and `ws` is
what reads every frame a stranger's browser sends it. Until 28 November the
deploy installed its packages with `npm install wisp-js@0.4.1 ws
ipaddr.js`, once, if the folder was not there. So `ws` was whatever was
newest on the day the box was first set up — 15 September or soon after,
which makes it 8.21.3, past the two advisories of May and June, if nothing
else happened; nobody had looked — and no update in this repository could
reach it. Run today, the same line installs a `ws` published yesterday.

It has a manifest and a lockfile now (`deploy/wisp/`), and the deploy runs
`npm ci` from them — exact versions, each checked against its hash — into a
folder of its own, moved into place only when it has installed, whenever
the lockfile on the box differs from the repository's. Nothing a package
brings runs at install (`--ignore-scripts`). Then it asks the restarted
service for `/healthz`, which nothing did before: a tree it could not start
on would have shown as `pip install` hanging in somebody's pad.

Rehearsed on 28 November in a container of what the box is — Ubuntu 24.04
on arm64, with the archive's own Node 18.19.1 and npm 9.2.0: `npm ci` from
the lockfile installed the six packages (npm warns that `commander` wants
Node 20; nothing here loads it), the server started on them as the `ajar`
user, and `wisp-check.mjs` passed through it — DNS, TLS end to end, a host
and a port off the allowlist refused, `pip install six`. The step's own
lines that swap the folders were read and syntax-checked, not run.

`ws` is asked for by name since 23 December, at the version `wisp-js` brought:
`deploy/wisp-server.mjs` makes its own `WebSocketServer`, where `wisp-js`'s had
no limit of ours on a message. And `wisp-js` is AGPL-3.0, the one package here
that is — both halves of it, the client being served with the pad. It is used
as published; read the licence before changing it.

## The box's own packages

Nothing in the repository decides or records these, and an agent in the
maintainer's sessions may not look. What Ubuntu 24.04's archive offers
today, which is what the box has if it applies its updates:

| | Version offered | From |
|---|---|---|
| nginx | 1.24.0-2ubuntu7.21 | `noble-security`, `main` |
| OpenSSL | 3.0.13-0ubuntu3.16 | `noble-security`, `main` |
| the kernel (`linux-image-aws`) | 7.0.0-1018 | `noble-updates`, `main` — in use only after a reboot |
| **Node** | **18.19.1** | `noble`, `universe`: the release as it was in April 2024 |
| nginx's brotli and headers-more modules, certbot | as released | `noble`, `universe` |

Two things follow, and both need the maintainer.

**Node is the one that is behind, if the deploy installed it** — and
`apt-get install nodejs npm` is the only way the deploy has. 18.19.1 is of
February 2024; Node 18 left its own project's support on 30 April 2025, and
`universe` receives security fixes only through Ubuntu Pro. It runs the
egress server: behind nginx, on loopback, reading WebSocket frames from
anybody and opening connections to three hostnames. `commander`, which
`wisp-js` brings, asks for Node 20 or later, and this repository and CI run
24. Two ways out, either or both:

- Node 24 from NodeSource's apt repository, installed by `deploy.sh`, so
  that a new box gets it too, with its origin added to unattended-upgrades.
  What runs there is then what is tested here.
- `pro attach` (Ubuntu Pro is free for five machines): fixes for
  `universe` — Node 18 as far as Canonical carries them, certbot, the nginx
  modules — arrive like any other update, and Livepatch applies most kernel
  fixes without a reboot.

**Whether updates are applied at all is not known from here.** One command
says it:

```sh
ssh ajar-relay 'node --version; apt-cache policy nodejs | sed -n 2,3p; nginx -v 2>&1; openssl version; uname -r; uptime -s
  systemctl is-enabled unattended-upgrades; ls /var/run/reboot-required 2>/dev/null; apt list --upgradable 2>/dev/null | tail -n +2 | wc -l
  ls /srv/ajar/wisp/node_modules/ws/package.json >/dev/null && node -p "require(\"/srv/ajar/wisp/node_modules/ws/package.json\").version"; pro status 2>/dev/null | head -n 4'
```

A kernel fix counts from the reboot after it; `uptime -s` against
`/var/run/reboot-required` says whether one is owed. A reboot is about a
minute of every session and pad being away.

## 28 November 2026: what was found and changed

**Rust.** Twelve advisories across nine crates at the versions locked, and
the notice about `smallstr`. All are closed in `Cargo.lock`; 124 versions
moved.

| Crate | What | Reaches us? |
|---|---|---|
| `rustls` 0.23.43 → 0.23.46 (four), `rustls-webpki`, `webpki-roots` | Handshake messages taken at the wrong encryption level; a ServerHello nobody authenticated downgrading later key exchanges; a certificate's decompression allocating up to 1 GiB; **certificate chains through intermediates whose private keys are public accepted** | Yes: the relay's calls out — Google's and GitHub's sign-in, Razorpay — and every agent's connection to the relay. A session's contents are sealed end to end beneath that; sign-in's exchanges are not |
| `libsqlite3-sys` 0.38.2 → 0.40.0 (`rusqlite` 0.40 → 0.43; SQLite 3.54.1) | A database opened beside a write-ahead log of another page size returns stale memory | No: the relay opens only the files it wrote |
| `ctutils` 0.4.2 → 0.4.8 | Comparisons meant to take constant time that could branch | In principle: it is under AES-GCM, in the relay and the agent |
| `tokio` 1.53.1 → 1.54.1 | `AsyncFd` constructible from a descriptor not owned | No: nothing here constructs one that way |
| `rustix`, `url`, `cookie` | xattr buffers; a stack overflow in `Url::origin()`; private-cookie nonces after `fork()` | No: not called, not called, not compiled |

The relay's half is live with the deploy of this change. The agent's is in
0.0.10, of 23 December: a host running 0.0.9 has the old `rustls` until it
installs again.

**npm.** DOMPurify 3.4.8 → 3.4.18 in what the pages use, and Monaco's own
copies (3.2.7, 3.4.8) out of both pages. Vite 7.3.6 → 7.3.8 and 8.3.0 →
8.3.8, for five advisories about its development server — two of them
Windows-only, one of those rated high — and `source-map-js` 1.2.1 → 1.2.4.
Neither is served, but a contributor runs the first on Windows. With them:
Rolldown 1.2.19, PostCSS 8.5.33, Yjs 13.6.33, `ws` 8.23.0.

**The egress server**: its packages pinned, as above.

**What was measured.** `cargo test` (408), clippy, the type checks; the
pad's in-page checks, user, terminal, accounts, billing, pair, search and
suggestion checks; the session's UI, file-operation and guest-page checks —
all on this tree, one at a time. Three of the user check's lines failed in
a run the laptop slept through, lid shut on battery, and passed in the run
after it. The pages' scripts are 24 KB and 20 KB smaller, a DOMPurify
fewer each (5.301 → 5.277 MB a session's, 5.663 → 5.643 MB the pad's); the
agent is 33 KB larger and the relay 34 KB. A session in the lab on the
office link, the binaries and page of the commit before against these in
one sitting, three runs each: a file saved on the host reaches a guest's
editor in 98 ms and 98 ms, a key reaches the host's disk in 328 and 328, a
terminal's echo in 149 and 147. One tail looked worse, a save's 95th
percentile at 222 against 275 ms; over 48 saves each, interleaved, it was
115 against 113. The baseline was left as it is: the laptop was on
battery, and nothing was changed for speed.

Not measured: the pad's own scorecard and the relay's requests a second,
which want mains power and the podman lab, and production's numbers.

**After the deploy** (CI's, of b338bca, the same evening): `healthz?deep=1`
says `ready`; both live pages name the files this tree builds, and the
pad's entry script is the same bytes. The egress endpoint answers a
WebSocket handshake from outside, and `wisp-check.mjs` through it passes
all seven — so the box installed from the lockfile and started on it. The
one live `app-check.mjs` opened the pad in a fresh browser under the real
Content-Security-Policy, ran a program and saved it, and passed 30 lines;
its last 3 failed with the page saying it could not reach the server,
while the laptop running it went to sleep with its lid shut (`pmset`'s log
has it asleep from 21:41, mid-run). The same check against this tree's
build, awake, passes all 62. It was not run at production a second time:
that is the maintainer's
(`PAD_ORIGIN=https://code.rishwanth.dev node pad/scripts/app-check.mjs`).

## 23 December 2026: four advisories, and what they reach

`audit.mjs` listed `serde_json` 1.0.154 and DOMPurify 3.4.18. Both taken,
each to its newest release a week old: 1.0.157 and 3.5.1.

- **`serde_json`, three.** All need its `raw_value` feature, and the relay has
  it: `axum` turns it on (`cargo tree -e features -i serde_json`). The agent
  does not. The one that matters is a JSON text that nests past the parser's
  limit by naming the feature's private key, and ends the process with its
  stack overflowed. It works on a parse into a `serde_json::Value`, and the
  relay does that in three places: what Google, GitHub and Razorpay answer,
  and Razorpay's webhook once its signature holds. A stranger's body is parsed
  into types of ours, which do not go that way. So nobody could reach it; one
  `Json<Value>` in a new route and anybody could have.
- **DOMPurify, one**: a way round `SAFE_FOR_TEMPLATES`, which nothing here
  sets. 3.5 types what it returns as possibly null, for XHTML that does not
  parse; `markdown.ts` gives it HTML.

`audit.mjs` reads the trimmer's lockfile too now
(`pad/scripts/webc-trim/Cargo.lock`), and asks for the rest of an answer that
comes in pages. That found `url` 2.5.8 there, taken to 2.5.9, and the same
`serde_json`; the Python package trimmed with the old and the new is the same
bytes.
