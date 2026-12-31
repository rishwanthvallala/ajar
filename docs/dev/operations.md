# Operations

One small ARM box in `ap-south-1` serves all three origins —
`ajar.rishwanth.dev`, `code.rishwanth.dev` and `preview.rishwanth.dev`
([below](#the-three-origins)). ajar sessions live in memory and die with the relay. Three
things are durable: the pad store, the accounts database with its key, and the
usage counts the admin page shows ([what is on disk](#what-is-on-disk)).

## Deploying

```sh
./deploy/deploy.sh ajar-relay --bootstrap     # first time on a fresh box
./deploy/deploy.sh ajar-relay                 # every time after
./deploy/deploy.sh ajar-relay --config-only   # the front's config alone: nginx's, or the Caddyfile (AJAR_CADDY_RESTART=1 restarts Caddy)
```

It builds from the working tree, not from a commit — the relay, the web client
and the pad are all built by `deploy.sh` from whatever is on disk — so deploy
from a clean tree at a commit CI passed, and do not edit while a deploy is
waiting to run. Nothing in the script refuses either: an uncommitted edit
ships as if it had been tested, marked only by `-dirty` in
`/srv/ajar/deployed`, and an untracked file not even by that.

Cross-compiles the relay for `aarch64-unknown-linux-gnu`, builds both browser
clients, ships everything, and restarts the service. Idempotent. Before it
builds the pad it stops on a wasm mirror with no `manifest.json`, no
`registry.json`, or an `own.json` that does not name both `ajar/java` and
`ajar/cxx`, and says which script makes what is missing. Once the files are
swapped in it writes the commit it shipped to `/srv/ajar/deployed` — `-dirty`
when a tracked file differs from that commit — which a deploy from CI measures
itself against; then it updates the front — nginx, or Caddy, as `deploy/front`
says ([the front](#the-front)) — and it ends by waiting, twenty tries a
second apart, for `/healthz?deep=1` to answer 200, and then asking for
everything else a visitor needs (`scripts/sites-up.sh`)
([verifying a deploy](#verifying-a-deploy)).

**The order of it**, since 23 December. The unit and the limits go in with the
binary they belong to, once everything has gone over: a deploy cut off in the
middle used to leave the old binary to start against the new unit. The files
go in place in three steps — what the pages name, then the pages, then what
is no longer there is taken away — so somebody loading one meanwhile gets a
page whose scripts exist. And what is served is root's, not the relay's or
the egress server's to write. The pages that only the checks open
(`check.html`, `probe.html`, `net.html`, `wisp.html`) are taken out of the
build, and so off the box: anyone could open them there, and make pads.

### Deploying from CI

Since 16 October a run of `.github/workflows/ci.yml` that passes on `main` —
every job, but for a Mac's that GitHub never gave a machine to, which is named in
a warning (`scripts/ci-gate.py`, 26 December) —
deploys, with `deploy.sh`, from a GitHub runner: the same script as from a
laptop, so nothing differs in what ships, and nothing stops it when a lid
shuts. `deploy/from-ci.sh` is what the job runs. GitHub keeps no secret: the
job trades its own token for a role that can open SSH to the relay over SSM
and read the CI key from Parameter Store, and nothing more, and it checks the
relay's host key against `deploy/known_hosts`.

The pad's runtime packages are the one thing a runner cannot make — 1 GB, not
in git, and partly our own builds' — Java's (`pad/scripts/build-java.mjs`,
which takes containers and about ten minutes the first time, two after) and C++'s (`build-cxx.mjs`). So the job takes them from the relay, which
serves exactly the ones deployed, cached between runs. That is right only while
nothing has changed what they would be, so it deploys only when:

- the relay names the commit it runs, a clean one this commit descends from;
- nothing that makes the packages has changed since — the Java and C++
  builds, the trim, `fetch-packages.mjs`, the service worker's pin;
- and every package the code pins, at its version, is among them.

Otherwise it deploys nothing and says why, as a warning on a green run:
deploy that one from a machine that builds the packages, with `deploy.sh`.

The pad's own runtime — the engine, bash, git, vim and the rest — is built
here as well, in containers, and `pad/scripts/runtime/built.json` names each
file by a hash of what is in it. A change to it does not stop a CI deploy, as
long as the files are on the relay before the push that names them:

    pad/scripts/runtime/build.sh                    # or only the parts changed
    deploy/deploy.sh ajar-relay --runtime           # adds files, changes nothing

The new names are beside the old ones, so nobody's page changes until the push
is deployed. [The runtime's README](../../pad/scripts/runtime/README.md),
"Changing it", has every step.

Set up once, by hand, with `deploy/ci-aws-setup.sh`, which says what it makes:
the GitHub identity provider and the role in AWS, a key for CI alone in
Parameter Store and in the relay's `authorized_keys`, and the two files to
commit, `deploy/ci-deploy.pub` and `deploy/known_hosts`. Until they are on
`main`, each run says CI deploys are not set up. Then one deploy from a laptop,
which records the commit the relay runs. `--rotate` makes a new key; the
script's header says how to undo all of it.

The role trusts the subject GitHub's tokens actually carry for this
repository, which the script asks GitHub for: this one uses the immutable
form, `repo:rishwanthvallala@115866700/ajar@1345791454:ref:refs/heads/main`,
with the owner's and the repository's ids. The first CI deploy failed at
"Configure AWS credentials" with `Not authorized to perform
sts:AssumeRoleWithWebIdentity` because the role named `repo:rishwanthvallala/ajar`;
that error, from a role that exists, is a subject or audience that does not
match, and running the script again rewrites the trust.

`deploy/` holds the front's config — `deploy/nginx/` (TLS, routing, the
headers the pad needs and the per-address rate limits) and, kept for going
back, the `Caddyfile` with `deploy/caddy`, the Caddy that served until 13
November ([the front](#the-front)) — two hardened systemd units,
`ajar-relay.service` and `ajar-wisp.service`, the egress endpoint they run,
`deploy.sh`, and for CI `from-ci.sh`, `ci-aws-setup.sh` and the two files that
writes.

### From an x86_64 machine

The box is ARM, so the relay is cross-compiled. `deploy.sh` tries `cross`, then
a plain `cargo build --target`, then a container. The second is the lightest to
make work — a cross linker and three variables, so the C in `ring` builds too:

```sh
sudo apt-get install gcc-aarch64-linux-gnu libc6-dev-arm64-cross zstd
rustup target add aarch64-unknown-linux-gnu
export CARGO_TARGET_AARCH64_UNKNOWN_LINUX_GNU_LINKER=aarch64-linux-gnu-gcc \
       CC_aarch64_unknown_linux_gnu=aarch64-linux-gnu-gcc \
       AR_aarch64_unknown_linux_gnu=aarch64-linux-gnu-ar
```

Built against Ubuntu 24.04's cross libc, which is what the box runs. The pad
also needs its wasm mirror before a deploy will proceed: `npm run build:pad &&
node pad/scripts/fetch-packages.mjs` (it compresses with `zstd`), and our own
packages beside it, `node pad/scripts/build-java.mjs` and `node
pad/scripts/build-cxx.mjs`, which write `own.json`.

Only with `caddy` in `deploy/front` is Caddy built too, which needs **Go** —
any release at or above the `go` line in `deploy/caddy/go.mod`; an older one
fetches the right toolchain itself. From [go.dev/dl](https://go.dev/dl/), checking the
tarball against the SHA-256 listed beside it before unpacking. Go cross-compiles
without a linker, so nothing else is needed for it.

**On Windows, deploy from WSL** with the build copy inside the WSL filesystem.
Not from Git Bash — `deploy.sh` needs `rsync` and a Linux toolchain — and not
from a checkout under `C:\`, least of all a synced folder like OneDrive, where
`target/` and `node_modules/` are gigabytes of sync traffic and file operations
run about twenty times slower. Git Bash also rewrites any argument beginning
with `/` into a Windows path, so `wsl -- bash /mnt/c/...` from it needs
`MSYS_NO_PATHCONV=1` in front.

### Things that have gone wrong here

**`caddy validate` as root** created root-owned log files the caddy user could
not write to afterwards.

**Config before assets** produced a valid certificate and a 404.

**The systemd unit only shipped on `--bootstrap`.** A new binary wanted
`--pad-dir`, the old unit did not pass it, and the relay exited on every
start.

**`.webc` was served uncompressed.** Caddy's `encode` decides from
Content-Type and does not know that extension; it needs `precompressed zstd
gzip`.

**A stale wasm mirror shipped without complaint.** `pad/public/packages` is
not in git, so each machine has its own, and the deploy checks only that one
is there — `manifest.json`, `registry.json`, and `own.json` with Java and C++
in it — not that it is current. On 2 October one from 14 September went out: python untrimmed and
bash's coreutils missing, so every visitor fetched that from Wasmer's CDN.
After a package or trim change, or on a machine that has not deployed for a
while, refresh it before deploying — `npm run build:pad && node
pad/scripts/fetch-packages.mjs` — and after, `app-check.mjs` against the live
site must report every package served from this origin.

**The SSM tunnel dropped at "updating caddy", on every deploy from 2 to 4
October** — `Timeout, server … not responding` — after everything before it had
worked. It was read as a flaky tunnel, and the relay and clients had shipped,
so it looked harmless. It was not: on 4 October a `--config-only` push got
through the upload and the validation and then sat for ten minutes in
`systemctl reload caddy`, with the old config still serving. Caddy's default
`grace_period` is for ever, a reload waits for every open connection to close,
and this site holds connections open for hours; SSM closes a session idle for
twenty minutes, which is the "timeout". So **no Caddyfile change in those
deploys went live** — the `/auth` route for signing in among them, and most
likely the pad's 100-an-hour file limit. The Caddyfile now sets
`grace_period 10s`, and a restart clears a reload that is already stuck:

```sh
AJAR_CADDY_RESTART=1 ./deploy/deploy.sh ajar-relay --config-only
```

`--config-only` pushes, validates and loads the Caddyfile and does nothing
else — unless the file on the box already matches, in which case it leaves
Caddy alone and says so ("the Caddyfile is unchanged; caddy left as it is").
`AJAR_CADDY_RESTART=1` forces a restart either way. **Check a Caddyfile change from outside after every deploy** — a route
answering as the relay rather than with `index.html`, a header that changed —
because a deploy that ends without one says nothing about whether it loaded.

From 5 October the reload failed outright now and then — `Job for
caddy.service failed`, two deploys in four — ending the deploy before its own
check, with the previous config, identical, still serving. Why is in the
journal on the box. The deploy now skips the reload when the Caddyfile there
already matches and Caddy's own binary has not changed, which is nearly every deploy,
and prints the last of Caddy's journal when a reload it does make fails.
Confirm the relay the same way: a WebSocket to `/ws` that never says hello is
closed after ten seconds by any relay from v0.0.6 on, and the live asset hashes
say whether the clients went out.

**On 16 October a reload loaded the new config and never returned.** The
journal showed:
1. `/load` received, the new servers running, and the grace period started.
2. The old admin endpoint failing to stop within its own 10 s timeout.
3. From then on, systemd timing out the reload and "Killing reload process"
   every 90 s.

The deploy waited in `systemctl reload-or-restart caddy` for ten minutes,
until its ssh was ended by hand. It then stopped short of its own check,
saying what it was running before was still serving. It was not: from
outside, the preview origin served the new control page and worker. So a
stuck reload is not proof that the old config is live. Check from outside,
as above. A restart clears the stuck job, at the cost of every open
connection:

```sh
AJAR_CADDY_RESTART=1 ./deploy/deploy.sh ajar-relay --config-only
```

**The pad's 1.1 GB went up whole on every deploy until 16 October.** On 15
October three deploys in a row died on the way: `Bad packet length`, `Timeout,
server … not responding`, `scp: Connection closed`. Each was read as the
tunnel, and each was the Mac — its lid shut at 22:41, and `pmset -g log` says
so (`Clamshell Sleep`). **Check that before anything else** when a deploy from
a laptop dies. Nothing was swapped in any of the three — the files are staged
in `/tmp` and moved into `/srv` only once all of them are there — so the site
kept serving the deploy before. The staging folders are kept between deploys
now and compared by content (`rsync --checksum`), so a deploy sends what
changed, and one that was cut off takes up where it stopped. A box that was
rebooted has empty ones, and its first deploy is a whole one again.

**The Caddy build checked its plugin by running a Linux binary.** It compared
only the architecture, so on an Apple-silicon Mac it tried, failed, and
reported the plugin missing. It reads the build info now.

**`{ : < /dev/tty; }` in `run.sh`** killed the script silently on dash. `:` is
a POSIX special built-in, so a redirect error exits the shell.

## The three origins

| | Serves |
|---|---|
| `ajar.rishwanth.dev` | The relay, the landing page and session client, `/install.sh`, `/run.sh`, `/ws` |
| `code.rishwanth.dev` | The pad, its dashboard and `/admin`, sign-in at `/auth`, the store at `/api`, `/privacy`. Cross-origin isolated, which WASIX threads require |
| `preview.rishwanth.dev` | Whatever somebody is running inside their folder |

The separation is forced rather than chosen. Cross-origin isolation is a
property of a whole document, so the pad cannot live on a path under the
session client. And the preview origin exists because the sandbox's HTTP
responses are **somebody else's code** — served from the pad's origin they
could script it, read its storage and reach its service worker.

The preview origin serves the SDK's host script, taken from the vendored SDK
the pad already ships so it can never be a different version from the client
talking to it — the build's copy beside the SDK's version-named folder,
`vendor/wasmer/service-worker-host.js`, since 21 October; since 16 October the pad's own control-page script and service
worker, `pad/preview/` copied by the build, the worker in place of the SDK's;
a one-line control page written inline in the front's config; and 404 for
everything else. Nothing is stored there and
nothing is proxied.

**`preview.rishwanth.dev` needs an A record to `13.207.222.42`.** DNS for the
zone is on Netlify DNS (NS1's nameservers), not Route 53, so it is added by hand. It exists, and the
default build has previews on. On a new domain, until the record exists, deploy
with `AJAR_PREVIEW_ORIGIN=` empty:

```sh
AJAR_PREVIEW_ORIGIN= ./deploy/deploy.sh ajar-relay
```

An empty value compiles the pad with previews disabled, and the button never
appears. A value pointing at an origin that does not resolve is worse than
none: the button appears and pressing it fails.

The rest of a new domain is three more settings. `AJAR_DOMAIN` replaces
`ajar.rishwanth.dev` in the front's config; `AJAR_WISP_URL` (default
`wss://code.rishwanth.dev/wisp`) is compiled into the pad; and
`AJAR_PUBLIC_ORIGIN` in `/etc/ajar/relay.env` is the origin sign-in returns to
— and, since 18 October, the one page origin whose requests may use the
sign-in cookie (`Auth::trusts_cookie_from`); `AJAR_TRUSTED_ORIGINS`,
comma-separated, adds others if the pad is ever served from a second address.
`AJAR_TARGET` picks the relay's build target, and rarely needs changing. The
egress endpoint's packages are whatever `deploy/wisp/package-lock.json`
names ([dependencies.md](dependencies.md#the-egress-servers-packages)).

## Signing in

Accounts — pads you own, with view and edit links — need sign-in with Google
or GitHub, and that needs an OAuth app at each. **Until the ids are on the
box, nobody is offered sign-in**: the dashboard says it is not set up, and
everything else works as before. Production has had both since 4 October
2026, and the Google app is published. Design and behaviour: [accounts](accounts.md).

### The apps

| | Where | Callback URL |
|---|---|---|
| Google | console.cloud.google.com → APIs & Services → Credentials → *Create OAuth client ID* → Web application. The consent screen needs only the default `openid`, `email` and `profile` scopes | `https://code.rishwanth.dev/auth/google/callback` |
| GitHub | github.com → Settings → Developer settings → *OAuth Apps* → New. Not a GitHub App: an OAuth app is the one that hands back a user id and nothing more | `https://code.rishwanth.dev/auth/github/callback` |

Google's consent screen starts in *testing*, which lets only listed test users
sign in; publish it to let anyone. Publishing needs a privacy policy on the
authorised domain: `https://code.rishwanth.dev/privacy`, which is
`pad/public/privacy.html` served by its own route in the front's config. **It says
exactly what is collected — change it in the same commit as anything that
changes what the relay or the page stores or sends.** No logo: one sends the
app to Google's verification review, and the three basic scopes need none.

### The secrets

They go in `/etc/ajar/relay.env`, which the deploy creates root-only with the
public origin in it and never overwrites. Nothing secret is in the repository:

```sh
ssh ajar-relay
sudo -e /etc/ajar/relay.env
#   AJAR_PUBLIC_ORIGIN=https://code.rishwanth.dev
#   AJAR_GOOGLE_CLIENT_ID=...apps.googleusercontent.com
#   AJAR_GOOGLE_CLIENT_SECRET=...
#   AJAR_GITHUB_CLIENT_ID=...
#   AJAR_GITHUB_CLIENT_SECRET=...
#   AJAR_RAZORPAY_KEY_ID=rzp_live_...         (paying: docs/dev/billing.md)
#   AJAR_RAZORPAY_KEY_SECRET=...
#   AJAR_RAZORPAY_WEBHOOK_SECRET=...
sudo systemctl restart ajar-relay
sudo journalctl -u ajar-relay -n 5 -o cat   # "sign-in offered with ["google", "github"]"
```

A provider with no id is simply not offered, so one can go live before the
other.

**The admin page**, `/admin`, is for the people named in `AJAR_ADMINS` in the
same file — comma-separated, each an email (Google's only when Google says it
is verified; GitHub's only if it is public on the profile) or a
`provider:id` (`github:583231`; a GitHub id is at
`api.github.com/users/<login>`). Anyone else gets a 404 and the page says
`/admin` is not a pad address. It shows only what the relay already keeps —
see [accounts](accounts.md#as-built).

```sh
#   AJAR_ADMINS=you@example.com,github:583231
sudo systemctl restart ajar-relay
```

Rotating a secret is the same edit and a restart; sign-ins survive it, since
they are kept in the accounts database.

### What is on disk

Copied to Cloudflare R2 as it changes, once the bucket's key is on the box:
[the backups](#the-backups).

`/var/lib/ajar/usage.db` (SQLite, WAL) holds the usage counts the admin page
shows — counts only, nobody's; losing it loses the history and nothing else.
See [accounts](accounts.md#as-built), "Usage, counted as it happens".

`/var/lib/ajar/accounts.db` (SQLite, WAL) holds users, sessions, pads and
links, and `/var/lib/ajar/accounts.key` beside it seals link codes so the
dashboard can show a link again. **The two together are every edit link**;
either alone is not. [The backups](#the-backups) take the database and never
the key: what copies the one cannot read the other. Keep the key once, by
hand, in a password manager.
Losing the key costs only the dashboard's copies of existing links: owners
reset them and share again. The relay makes a new key when there is none, and
says so in the journal, as an error, when there were links sealed with the old.

How many pads an account may have, how much in them, and how many under names
it chose are settings, by plan: [the storage limits](#the-storage-limits).

`/var/lib/ajar/pads/` is the pad store, since 11 October 2026
([pad-store.md](pad-store.md)): `store.db` (SQLite, WAL, `synchronous =
FULL`) lists the pads and their files and leases, their versions and each
one's last run (`last_runs`), and `blobs/` holds each file's text once, named
by its hash, in a folder named by the hash's first two characters. Back them
up together, the database first: a blob nothing lists is
harmless, a listed blob that is missing is a file that will not load. The
first start of a relay with this store brought every `<name>.json` the old one
kept into it, and moved those files into `pads/legacy/`, where they stay until
someone deletes them.

All of `/var/lib/ajar` is the relay's alone since 23 December
(`StateDirectoryMode=0700`, `UMask=0077` in the unit). SQLite makes a file
readable by everybody unless told otherwise, so any user of the box could read
the accounts' names and addresses; as another user now, `sudo` is needed to
look.

**Going back to a relay from before the change:** stop the relay, write the
pads out the old way, and put them where the old binary looks.

```sh
sudo systemctl stop ajar-relay
sudo -u ajar /usr/local/bin/ajar-relay --pad-dir /var/lib/ajar/pads \
  --accounts-db /var/lib/ajar/accounts.db --export-pads /var/lib/ajar/pads-export
# then install the older binary, and move pads-export/*.json into pads/
```

The export carries every pad as it stands, with each one's lease as the file's
modification time, which is what the old relay reads. `pads/legacy/` is the
store as it was when the new relay first started, and misses everything since.

### The storage limits

What the relay holds pads, accounts and addresses to is configuration, since
29 October: each limit is a flag of `ajar-relay` and an environment variable,
and the unit sets them from two files.

- **`deploy/limits.env`**, in the repository, is installed by every deploy as
  `/etc/ajar/limits.env`. A change here is a commit and a deploy, no code.
- **`/etc/ajar/relay.env`**, on the box, is read after it, and no deploy
  touches it, so a line there overrides the same one from the repository —
  for when a change cannot wait: edit it, then
  `systemctl restart ajar-relay`. It is the file sign-in's secrets are in.
  Move the value into `deploy/limits.env` afterwards, or the next person
  reading the repository is told the wrong number.

**Two plans, since 3 November.** Most limits have a value for the free plan
and one for the paid plan (`crates/ajar-relay/src/plan.rs`). The free plan is
everyone not signed in and every account not paying; the paid plan is an
account a payment holds there — ₹99 for 30 days with UPI since 5 November,
[billing.md](billing.md), its price and days `AJAR_PAID_PRICE_INR` and
`AJAR_PAID_DAYS` here and Razorpay's keys in `/etc/ajar/relay.env` — or one
named in **`AJAR_PAID_ACCOUNTS`**, comma-separated, each an email or
`provider:id`, as `AJAR_ADMINS` is, which is set in `/etc/ajar/relay.env` on
the box, being people, and never in the repository. `Accounts::standing` says
which, and everything that asks `plan_of` follows it.

- **A pad is held to its owner's plan.** A pad nobody owns is a free one,
  whoever writes in it.
- **What an address may add a day follows the writer**: the paid allowance
  for a signed-in paying account, the free one for everyone else, from one
  count per address.
- **An account's own room follows its plan.**
- **A pad already past its plan's limits** — made under higher ones, or its
  owner's plan since lowered — still takes any write that does not take it
  further past them: it can be edited and shrunk, not grown.
- **The store's ceiling and the lease** are the server's, one value each.

| Variable (free / paid) | Flag (free / paid) | In `limits.env` (free / paid) | Default | |
|---|---|---|---|---|
| `AJAR_FREE_PAD_MAX_BYTES` / `AJAR_PAID_PAD_MAX_BYTES` | `--free-pad-max-bytes` / `--paid-pad-max-bytes` | 50 MiB / 200 MiB | 200 MiB | one pad |
| `AJAR_FREE_PAD_MAX_FILES` / `AJAR_PAID_…` | `--free-pad-max-files` / `--paid-…` | 500 / 2,000 | 500 | one pad, at most 5,000 |
| `AJAR_FREE_OWNED_PAD_MAX_FILES` | `--free-owned-pad-max-files` | 1,500 | the free pad's | the files of a pad that is an account's on the free plan, since 9 December (`plan::Tier`): between the free pad's and the paid one's, which the relay's tests hold it to. Its bytes and history are the free pad's |
| `AJAR_FREE_PAD_VERSIONS` / `AJAR_PAID_…` | `--free-pad-versions` / `--paid-…` | 10 / 30 | 30 | a pad's history |
| `AJAR_FREE_PAD_HISTORY_BYTES` / `AJAR_PAID_…` | `--free-pad-history-bytes` / `--paid-…` | 50 MiB / 500 MiB | 200 MiB | of files a pad's versions name; the newest is kept whatever its size |
| `AJAR_FREE_PAD_VERSION_DAYS` / `AJAR_PAID_…` | `--free-pad-version-days` / `--paid-…` | 14 / 90 | 30 | how old a version may be |
| `AJAR_FREE_GROWTH_PER_ADDRESS` / `AJAR_PAID_…` | `--free-growth-per-address` / `--paid-…` | 256 MiB / 1 GiB | 512 MiB | what one address may add in a day; growth only |
| `AJAR_FREE_ACCOUNT_MAX_PADS` / `AJAR_PAID_…` | `--free-account-max-pads` / `--paid-…` | 10 / 50 | 20 | pads an account owns |
| `AJAR_FREE_ACCOUNT_MAX_BYTES` / `AJAR_PAID_…` | `--free-account-max-bytes` / `--paid-…` | 100 MiB / 1 GiB | 250 MiB | what they hold together |
| `AJAR_FREE_ACCOUNT_MAX_NAMED` / `AJAR_PAID_…` | `--free-account-max-named` / `--paid-…` | 1 / 10 | 3 | of them with a chosen name |
| `AJAR_PAD_STORE_BYTES` | `--max-store-bytes` | 4 GiB | 4 GiB | every pad together, each file's text counted once however many pads hold it, and each pad's last run |
| `AJAR_PAD_LEASE_DAYS` | `--pad-lease-days` | 90 | 90 | a pad nobody owns, unopened and unwritten |
| `AJAR_PAID_ACCOUNTS` | `--paid-accounts` | — (on the box) | none | who is on the paid plan without paying |
| `AJAR_PAID_PRICE_INR` | `--paid-price-inr` | 99 | 99 | what the paid plan costs, in whole rupees ([billing.md](billing.md)) |
| `AJAR_PAID_DAYS` | `--paid-days` | 30 | 30 | the days one payment adds |
| `AJAR_RAZORPAY_KEY_ID`, `_KEY_SECRET`, `_WEBHOOK_SECRET` | — | — (on the box, secrets) | none | paying; without the key nothing can be bought |

The defaults are the code's constants, for both plans, so a relay given no
configuration behaves as one before plans did. The old names, before plans —
`--pad-max-bytes`, `--account-max-pads` and the rest — are the free plan's.
Sizes take `200MiB`, `4GiB` or a number of bytes. A flag on the command line
wins over the variable, and the variable over the default. The relay says
the limits it runs with as it starts (`free plan: …` and `paid plan: …` in
the journal, and how many accounts are paid) and refuses to start on ones
that will not do — a pad bigger than the store, more than 5,000 files, a
lease under an hour — rather than meet them as odd refusals later. And the
relay's tests read `deploy/limits.env`: a name it does not read, a value it
does not take, or a paid limit below the free one fails CI before a deploy
can put it on the box, where it would stop the relay starting.

The page asks the relay what they are (`GET /api/limits`, `pad/src/limits.ts`)
for what it checks before sending — a zip too big to import, a download into
the sandbox too big to keep — so changing one needs no release of the page.
In a pad it asks with `?pad=<name>` and is told that pad's plan's (told the
free plan's when it may not open the pad, so nothing is learnt of whose it
is); on the dashboard, the person's own. The answer names the plan and gives
both plans' limits too, for saying what paying would give. Until the relay
answers, and from one too old to, it goes by the defaults. The dashboard
says the plan beside what an account uses (`/api/me`'s `plan`).

What is still in code: a request's size (33 MiB) and the bodies read at once
(66 MiB), which `main.rs` holds to the unit's `MemoryMax` at compile time; a
request's changes, edits and the parse bound on them (`MAX_WRITES_READ`, four
times the most files a pad may be set to); the per-address rate limits; and
the agent's own limits. A save no
longer costs the pad's size — the store streams the files a save names, and
an edit from one blob to the next — but a single request is still read off
the wire whole, up to 33 MiB. Since 18 October bodies take room as their bytes
arrive, out of 66 MiB for every body at once, and two are parsed and stored
at a time; `main.rs` asserts that the bodies with the text parsed out of
them, 132 MiB, stay under 256 MiB of the unit's `MemoryMax=512M`. Lowering
`MemoryMax` is therefore a code change as well. An account's 250 MB holds one
full pad and a quarter of another, at the defaults.

What a writer is told when these bite: **408** for a body that sent nothing
for 20 seconds or had not finished in ten minutes (an upload that stopped
part-way, audit B04); **503**, "busy saving other pads", after 20 seconds
waiting for room, which the page tries again after; **413** for more than
2,000 changes, 1,000 edits to a file or 10,000 edits in one request (the page
sends at most 1,000 changes and one edit a file); **507** for a last run, as
for a file, once the store is at `--max-store-bytes`. A run of 408s or 503s
in the journal with nobody uploading is someone holding uploads open.

`/var/log/nginx/{ajar,code,preview}.log` are nginx's access logs, a line of
JSON each (`log_format ajar` in `deploy/nginx/nginx.conf`): time, address,
site, method, path without its query, status, size, time taken, the
browser's description of itself, and whether a pad read said what the page
has. No header that is as good as a sign-in or a link, and no query string,
so no OAuth code. Rotated daily by the package's logrotate, fourteen kept.

`/var/log/caddy/{ajar,code,preview}.log` are Caddy's, from before 13
November, JSON, five rolls of 10 MiB each. Since 18 October they keep no `X-Pad-Code` (a link's
code, as good as the link), `Cookie`, `Authorization` or `Set-Cookie`, nor an
OAuth callback's `code` from its URL — see `format filter` in
`deploy/Caddyfile`. **Logs from before that deploy may hold link codes**:
once it is live, delete the rolled files in `/var/log/caddy/` and truncate the
current ones, and reset the links of any pad that matters, since anyone who
read them could have kept a copy.

The unit also fixes glibc's mmap threshold at 1 MiB
(`MALLOC_MMAP_THRESHOLD_`). Without it the allocator keeps what large requests
used: after uploads of 25, 60 and 99 MB files a relay held 261 MB with none of
it in use, and 59 MB with it ([pad-store.md](pad-store.md#one-large-file)).

## Reaching the server

**There is no inbound SSH.** Port 22 was closed on 14 September 2026; the
security group allows 80 and 443 only.

```sh
ssh ajar-relay                                      # ssh, scp and rsync, tunnelled
aws ssm start-session --target i-0ffebdae47c7b633d   # a shell as ssm-user
```

`~/.ssh/config` points `ajar-relay` at the instance id with an SSM
`ProxyCommand`, so `deploy.sh` runs unchanged — it uses `ssh`, `scp` and
`rsync -e ssh`, and all three read that config. `SSH_CONNECTION` on the far
side reads `127.0.0.1`, because the agent hands the connection to sshd locally
rather than it arriving from outside.

**`deploy.sh` gives up on a connection that says nothing**: a minute for the
first answer, two to two and a half at any point after it (`SSH_LIMITS`). ssh
has no limit of its own. On 22 December the tunnel opened, the ssh inside it never
answered, and a deploy sat in its first line for two hours, having built and
sent nothing; the next try went straight through. So when it stops with
"no connection to ajar-relay", run it again. One that stops later has staged
some of its files: run that again too, and it takes up where it stopped.

The instance carries the `ajar-relay-ssm` instance profile
(`AmazonSSMManagedInstanceCore`). The agent was already installed; the missing
piece was only ever the IAM role.

### Setting up a new machine

Everything below is per machine; nothing is shared between them but the AWS
account.

**Go is needed only to go back to Caddy** (`caddy` in `deploy/front`);
`deploy.sh` stops and points here when it is and `go` is missing. The version
and its checksum are under [From an x86_64 machine](#from-an-x86_64-machine).

**Sign in with `aws login`, not access keys.** It needs AWS CLI 2.32 or later.
It reuses the console sign-in and hands the CLI credentials that last at most
twelve hours, so no long-lived key sits on the disk. Signing in as an IAM user
rather than root needs the `SignInLocalDevelopmentAccess` policy on that user.

```sh
aws configure set region ap-south-1 --profile personal
aws login --profile personal       # prints a URL; any browser on the machine works
aws sts get-caller-identity --profile personal
```

**Install the Session Manager plugin** — `aws ssm start-session`, and so ssh,
cannot open a tunnel without it — then add the host block `deploy.sh` expects:

```
Host ajar-relay
    HostName i-0ffebdae47c7b633d
    User ubuntu
    IdentityFile ~/.ssh/ajar-relay
    IdentitiesOnly yes
    ProxyCommand sh -c "aws ssm start-session --target %h --document-name AWS-StartSSHSession --parameters portNumber=%p --profile personal --region ap-south-1"
```

**The private key lives only on the machine that made it.** The EC2 key pair
`ajar-relay` was created on the first machine, and a new one does not have it.
That needs no inbound access to fix: make a key locally and append its public
half through SSM Run Command, which runs as root on the box.

```sh
ssh-keygen -t ed25519 -f ~/.ssh/ajar-relay -C "ajar-relay deploy from $(hostname)"
# append ~/.ssh/ajar-relay.pub to /home/ubuntu/.ssh/authorized_keys with
aws ssm send-command --instance-ids i-0ffebdae47c7b633d \
  --document-name AWS-RunShellScript --parameters file://params.json
```

Append, never replace: `authorized_keys` holds one key per machine that deploys,
two as of 25 September 2026. Remove a machine's line when the machine is
retired.

**What must not be lost is the AWS sign-in itself** — the root account's email,
password and MFA. Every other piece of access is rebuilt from it in minutes.

### Getting back in

Closing the port was a small decision **only because re-opening it needs no
access to the instance**:

```sh
aws ec2 authorize-security-group-ingress --group-id sg-00195dc456fe6c099 \
  --ip-permissions 'IpProtocol=tcp,FromPort=22,ToPort=22,IpRanges=[{CidrIp=<your ip>/32}]' \
  --profile personal --region ap-south-1
```

An `ajar-relay-direct` host block pointing at `13.207.222.42` works the moment
such a rule exists.

A deeper break-glass exists and is not set up: `t4g` is Nitro, so EC2 Serial
Console works, but it needs a password on an OS user.

## The AWS account, and what it can cost

The account is on AWS's **Free plan** (the post-July-2025 credit model), and
that decides everything about money:

| | As of 25 September 2026 |
|---|---|
| Plan | `FREE` — the account cannot be billed at all |
| Credits left | $94.66, which the box, its disk and its public IPv4 draw down |
| Plan ends | **25 February 2027**, or when the credits run out if sooner |

When it ends the account closes, and with it the relay, the pads and all three
sites; AWS deletes the contents 90 days later unless the account is upgraded to
the Paid plan. **Upgrading is what turns billing on**, and a Paid account has no
hard spending cap: a zero-spend budget and budget alerts warn, and a budget
action can stop the instance, but billing data lags by hours and the disk and
address keep charging while it is stopped.

```sh
aws freetier get-account-plan-state --region us-east-1 --profile personal
```

That call is free. **Cost Explorer's API is not** — $0.01 a request — so cost
questions go to the Billing console instead.

## Put the relay near the people using it

The relay sits in the path of every keystroke: `guest → relay → agent → back`.
Latency to it is doubled and paid on every character.

| Relay location, for users in India | Keystroke to echo |
|---|---|
| Mumbai or Bangalore | ~20–40 ms |
| Singapore | ~200–250 ms |
| Germany | ~500–600 ms |

The cheapest host and the right host are usually not the same one. Pick the
region first, then the provider.

**Cloudflare closes a WebSocket idle for 100 seconds** on its free and Pro
plans. Written on 14 September, this said not to proxy the sockets through it
at all: a terminal nobody touched for two minutes dropped. Since 7 October the
relay pings every socket it serves every 20 seconds (`PING_EVERY` in
`ws.rs`), so none of them is idle; the sandbox's wisp tunnel is pinged by
wisp-js every 30 seconds, and is to be checked at the cutover. Putting the sites behind Cloudflare, by
Cloudflare Tunnel, is proposed in [cloudflare.md](cloudflare.md).

## Releasing

```sh
./scripts/dist.sh --all     # tarballs + checksums into dist/
docker build -t ajar-relay .
```

The image is the relay and the guest's page, for a relay of one's own;
production does not run it (`deploy.sh` copies a binary). By 19 November it
neither built on arm64 nor started anywhere, and from 9 December to the 23rd it
did not build, and nothing said so
([open-points.md](../open-points.md), "Closed on 19 November"). Since 27 December
`.github/workflows/image.yml` builds it, starts it and asks it for its pages and a
pad whenever what it is made of changes; `scripts/image-check.sh` does the same
here, with docker or podman.
What the build is sent leaves out this machine's own `node_modules`, `dist`,
packages and any relay's data (`.dockerignore`).
It keeps everything under `/var/lib/ajar`, its one volume, and serves no
suggestion model, so its page shows no Suggest.

Release tarballs are `ajar-<target>.tar.gz` with a `.sha256` beside each; the
installer verifies and refuses on a mismatch (a missing checksum file is
tolerated). `install.sh` is compiled into the relay and served at
`/install.sh`, so the published installer cannot drift from the binary that
was built.

`install.sh` fetches the latest release unless `AJAR_VERSION` names a tag —
`AJAR_VERSION=v0.0.6 sh install.sh`, with the `v`, because it is used as the
tag in the download URL. That is how to reproduce a report against an older
agent. A release is a `v*` tag on `main`: `.github/workflows/release.yml`
builds the four targets and publishes them. The current release is v0.0.10
(24 December).

The Linux targets are musl, statically linked, and the workflow fails one
that is not. Built against the runner's glibc, as they were up to 0.0.7, the
binary needed glibc 2.39 — for `pidfd_spawnp` and `pidfd_getpid`, among
others — and would not start on Ubuntu 22.04, Debian 12, RHEL 8 or 9, or
Amazon Linux; `install.sh` said "installed" all the same. Each is also
published under its old `-gnu` name, for an `install.sh` from before the
change, which asks for that. `install.sh` asks for `-musl` and falls back to
`-gnu` for a release that has only that. `scripts/dist.sh` on Linux builds
the musl target too, which needs `rustup target add <arch>-unknown-linux-musl`
and musl-tools.

Try the whole install path without publishing:

```sh
./scripts/dist.sh
AJAR_DIST=$PWD/dist AJAR_BIN_DIR=/tmp/ajar-bin sh install.sh
```

**The agent reaches users only through a tagged release.** Redeploying the
relay ships the browser clients and the relay binary; it does nothing for
`crates/ajar`. A fix to the agent is not in anyone's hands until a release is
cut.

### Cutting one

The workspace version and the tag move together. `.github/workflows/release.yml`
fires on `v*`, runs the Rust checks on Linux and macOS, builds `-p ajar` for
four targets, and publishes assets named exactly as `install.sh` expects. Only
the job that publishes may write to the repository; the ones that run other
people's build scripts may only read it.

```sh
# bump `version` in the root Cargo.toml, then
cargo build --release -p ajar-relay -p ajar    # updates Cargo.lock
git commit -am "release: 0.0.3"
git tag -a v0.0.3 -m "…"
git push origin main && git push origin v0.0.3
```

**The GitHub API lags the workflow badly.** After v0.0.3 the release reported
zero assets for about nine minutes and then briefly 404'd, while the run had
already succeeded. Check `actions/runs` rather than `releases/latest`, and
don't conclude anything from the first answer.

### A wire change means the release goes first

`install.sh` serves whatever the **latest release** holds, unless the person
installing pins `AJAR_VERSION`. So when a change
makes an older agent unable to talk to the current browser client — anything
that bumps `PROTOCOL_VERSION` — the order is not a preference:

1. Cut the release, so `install.sh` serves an agent that can talk to what is
   about to be deployed.
2. Confirm it is really published: the workflow green, the assets listed, the
   checksum matching, and the downloaded binary reporting the new version.
3. Then `deploy.sh`.

Deploying first breaks the product for **everyone, including people installing
for the first time**. A fresh `curl | sh` would fetch the old agent, the new
client would correctly report it as too old, and the command in that notice
would reinstall the same old agent. The message is accurate and the fix it
names does not work, which is worse than the silent failure it replaced.

This is why `deploy.sh` does not publish the agent and never should: the two
have to be sequenced by hand, and a script that did both would hide which one
went first.

## Verifying a deploy

The script's own health check is not enough — it has reported success while
the thing that mattered was broken. Check from outside:

```sh
curl -sS https://ajar.rishwanth.dev/healthz
curl -sS 'https://ajar.rishwanth.dev/healthz?deep=1'
PAD_ORIGIN=https://code.rishwanth.dev node pad/scripts/app-check.mjs
```

`/healthz` says `ok` from a relay that is running, whatever state its
databases are in — it is what the local checks wait for, and it should stay
that cheap. `/healthz?deep=1` says `ready` only when the accounts database and
the pad store's both answer a query on the table every request reads, within
five seconds, and otherwise 503 with which did not and why (audit B12). Since
18 October it is what `deploy.sh` waits for, and on a failure the deploy prints
its answer and the end of `systemctl status ajar-relay`. It proves the relay
can serve pads, not that the page, the preview or the runtime packages are
right — `app-check.mjs` is for those.

Comparing the live asset hash against a fresh local build is the strongest
cheap check available: Vite hashes filenames by content, so a matching sha
means the deployed bytes *are* the committed source.

```sh
W=$(ls web/dist/assets/index-*.js | head -1)
curl -sS "https://ajar.rishwanth.dev/assets/$(basename $W)" | shasum -a256
shasum -a256 "$W"
```

Do the same for `pad/dist` against `code.rishwanth.dev`, and read the relay's
own account of its start — it says how full the store is, and anything it had
to clean up on the way:

```sh
ssh ajar-relay 'sudo journalctl -u ajar-relay --since "10 min ago" -o cat'
```

`app-check.mjs` against the live site leaves one pad behind under a minted
name. It is an ordinary pad and expires like one.

## Going back

```sh
./deploy/deploy.sh ajar-relay --back
```

puts the release before this one back and asks every site whether it answers.
Nothing is built and nothing but the script goes over, so it is seconds. Each
deploy since 27 December keeps what it is about to replace, in `/srv/ajar-before` —
the pages and packages, the relay with its unit and limits, the egress server,
nginx's settings (`deploy/release/release.sh`) — provided that one's own checks had
passed: a deploy cut off half way, or found wanting, is never what is gone back
to. What both releases have is on the disk once.

- **The databases stay as they are.** A relay that has changed their tables has
  changed them for good; whether the one before can read them is to be known before
  going back over such a change (`migrate` in `accounts.rs`).
- **`main` still has what was wrong**, and the next push that passes deploys it
  again. Revert it, or push nothing until it is mended.
- The watcher and the backups' scripts are not taken back: they serve nobody.

`deploy/release/check.sh`, in the gate, does it in a folder with two releases.
On the box it was first done on 28 December, twenty hours after the deploy it took
back (`d838998`: a slow line had no terminal), and every site answered on the release
before.

## Verifying a protocol change, both ways

The 0.0.3 deploy is the pattern worth repeating, because a version guard that
is only tested against a fixture proves very little.

Two agents were run against production and joined with a real browser:

| agent | expected | got |
|---|---|---|
| **0.0.3**, from the release just published | session opens | no notice; `hello.py` appeared in the tree |
| **0.0.2**, downloaded from the previous release | refused, with a reason | the mismatch notice, naming `install.sh` |

The first is the stronger of the two. The file tree crosses the **encrypted**
fs channel, so a folder arriving is the direction-byte change working end to
end against the live relay — not a unit test agreeing with itself.

The second needed the real old binary. A fixture can only assert that the
client does the right thing with a number; downloading v0.0.2 and watching a
genuine pre-change agent get refused is what shows the number arrives at all.

Both are cheap: `curl` the tarball from the release, run it against
`--relay https://ajar.rishwanth.dev`, and drive the printed link.

## The history rewrite of 15 September 2026

`pad/.wasmer/` — the wasmer SDK's own package cache — was committed by accident
with the first runtime commit: three blobs totalling 66 MB, one of them 58.9 MB
and so over GitHub's 50 MB warning threshold. Nothing ever read them; the
packages the app serves are mirrored into `public/packages/` by
`scripts/fetch-packages.mjs` and are ignored.

They were untracked first, which stops new commits carrying them but leaves
every old one intact, so the history was rewritten with
`git filter-repo --path pad/.wasmer --invert-paths`.

| | before | after |
|---|---|---|
| a fresh clone | ~28 MB | **1.0 MB** |
| largest blob | 58.9 MB | 90 KB (`Cargo.lock`) |
| commits | 76 | 76 |
| `HEAD` tree | `d4ef963` | `d4ef963` |

The tree hash is the check that matters: **the content is byte-for-byte what it
was**, and only commit ids changed. `feature/ui-improvements` was deleted from
the remote because it still carried ten of those objects; it was verified
merged into `main` beforehand, and the full pre-rewrite state is in a bundle
under `~/ajar-backup-<timestamp>/`. `feature/ajar-1` carried none and was left
alone.

Two things that were not obvious:

- **A worktree kept the old objects alive.** After the rewrite `.git` was still
  21 MB with only 5 MB reachable. A leftover worktree held a detached HEAD on a
  pre-rewrite commit, and no amount of `gc --prune=now` touches what a worktree
  references. `git worktree prune` first, then collect.
- **Tags need forcing too.** `v0.0.2` pointed into rewritten history and moved;
  `v0.0.1` predates the bad commit, so it was untouched.

**Anyone holding a clone must re-clone**, or reset onto the new history — every
commit id from the first runtime commit onward is different, so a plain `git
pull` will try to merge the two histories together.

## Being told

Since 26 December the box looks at itself and at the sites every minute
(`ajar-watch.timer`, `deploy/watch/watch.sh`) and tells
[healthchecks.io](https://healthchecks.io), which mails when it is told that
something is wrong — or is told nothing for a few minutes, which is how a box
that has gone altogether is heard of. Two checks there, so that a slow trouble
does not hide an outage:

| | What it says |
|---|---|
| `sites` | what `scripts/sites-up.sh` asks, by the sites' public names: the relay's deep health, the pages, the API, the preview, the egress server, each certificate's days |
| `box` | a service that is not running, or died and was started again; the disk's space or inodes 85% used; a service holding 85% of the memory it may; under 7% of the machine's memory left |

**It tells nobody until its two addresses are on the box.** Once, by hand: an
account at healthchecks.io (free, twenty checks), two checks in it, *ajar sites*
and *ajar box*, each with a period of 1 minute and a grace of 5, and then

```sh
ssh ajar-relay 'sudo nano /etc/ajar/watch.env'          # the two ping addresses
ssh ajar-relay 'sudo systemctl start ajar-watch'        # tells them now; both turn green
```

Whoever has an address can say that all is well, so they are kept as the other
secrets are: root's to read, never in the repository, never touched by a
deploy, which says each time if one is missing. The free plan mails and does not
phone; it can also tell Telegram, Slack or a push service, set there. What is
sent is the lines in the table: no pad, no person. `deploy/watch/check.sh`, in
the gate, holds it to noticing each.

`deploy/aws-alarms.sh <address>`, run once by hand, adds two from AWS's side:
over 5 GB sent in an hour, and AWS's own checks of the box failing.

## The backups

Built on 26 December, in `deploy/backup/`; why it is so, and what it costs, is in
[durability](durability.md#as-built-26-december). Everything in
`/var/lib/ajar` but the sealing key goes to a bucket at Cloudflare R2:

| | What | How often | How long it is kept |
|---|---|---|---|
| `ajar-litestream.service` | `accounts.db` and `pads/store.db`, by Litestream (`litestream.yml`) | ten seconds after a change | any moment of the last 30 days |
| `ajar-backup.timer` | the pads' files, `pads/blobs/`, each once and again every four weeks while it is in use; the usage counts, once a day | every minute | five weeks at least after it is deleted here |
| `ajar-backup-test.timer` | brings both databases back into a scratch folder, checks them, looks for every file they name, and reads twenty of them | 21:30 UTC | |

So at worst the last ten seconds are lost, and of a file being typed in the last
minute. **A lock on the bucket refuses to delete or replace any of it for 28
days, whoever asks**: not the box's key, nor somebody who has taken the box. Only
the Cloudflare account can lift it.

Whether all is well goes to healthchecks.io every minute, a third check beside
[the other two](#being-told): files or databases not copied for ten minutes, a
test that failed, no test for two days, or the bucket past 8 of its 10 free GB.

### Setting them up

Once, by hand. **Until it is done nothing is copied**, and every deploy says so.
On hold since 27 December, for the card that step 2 asks for.

1. What people are told, first: `git apply deploy/backup/privacy.patch`, with the
   day it takes effect put right, and a deploy. /privacy says nothing of copies at
   Cloudflare until then, there being none.
2. At [dash.cloudflare.com](https://dash.cloudflare.com), **R2 object storage**,
   and turn it on: it asks for a card, and the free 10 GB, a million writes and
   ten million reads a month are more than this can use as it is.
3. Under **Manage API tokens**, a token with **Admin Read & Write**, for a day.
   Then, from any clone of this repository:

   ```sh
   deploy/backup/setup-r2.sh <account id>      # asks for the token's value; makes the bucket, its lock and its lifecycle
   ```

   and delete that token.
4. A second token, **Object Read & Write**, for the bucket `ajar-backups` alone,
   that does not expire. It shows an access key id and a secret, once.
5. At healthchecks.io a check, *ajar backups*, period 1 minute, grace 15.
6. On the box, after a deploy has made the file:

   ```sh
   ssh ajar-relay
   sudo nano /etc/ajar/backup.env        # the endpoint, the bucket, the id, the secret, the check's address
   sudo systemctl restart ajar-litestream ajar-backup      # the first copy: everything there is
   sudo systemctl start ajar-backup-test && sudo journalctl -u ajar-backup-test -n 3 -o cat
   ```

   The last says how many pads and files can be restored.
7. `/var/lib/ajar/accounts.key`, `/etc/ajar/relay.env` and `/etc/ajar/backup.env`
   into a password manager. A restore on a new machine needs the last, and none
   of the three is in any backup.

### Bringing it back

**Onto a new machine, or an empty disk.** Deploy to it first, which installs
everything (`--bootstrap` the first time), and put the three files of step 7 in
their places. Then, on it:

```sh
sudo systemctl stop ajar-relay ajar-litestream ajar-backup.timer
sudo mv /var/lib/ajar /var/lib/ajar.before && sudo install -d -m 700 -o ajar -g ajar /var/lib/ajar
sudo systemd-run --pipe --wait -p User=ajar -p EnvironmentFile=/etc/ajar/backup.env -p StateDirectory=ajar-backup \
  -E AJAR_DATA=/var/lib/ajar -E LITESTREAM_SOCKET=/none /usr/local/lib/ajar/backup.py restore /var/lib/ajar
sudo install -m 600 -o ajar -g ajar /var/lib/ajar.before/accounts.key /var/lib/ajar/     # or from the password manager
sudo systemctl start ajar-relay ajar-litestream ajar-backup.timer
```

It checks each file against its name as it comes, and names any whose last
minute had not been copied: that file is as its newest version was, or, never
copied, not there. The backups go on from it into the same bucket. The old
machine's `ajar-litestream` must be stopped first — two writing to one bucket
spoil each other's.

**As it was at a moment**, after a mistake: the same with `--at
2026-12-26T09:30:00Z` at the end, any second of the last 30 days. To get one pad
back and leave the rest, restore into another empty folder the user `ajar` can
write, start a second relay on it (`--bind 127.0.0.1:8790 --pad-dir … --accounts-db
…`), and take the files from `/api/pad/<name>/files/`.

`counts.json`, beside what comes back, is the usage counts' last copy; the relay
starts new ones, and nothing reads that file.

`deploy/backup/check.sh` does all of this with the real relay and Litestream
against a stand-in for R2, in the gate, in under a minute.

## When the sites are down

`.github/workflows/monitor.yml` asks from outside too, when GitHub starts it
(`scripts/sites-up.sh`: the relay's deep health, both pages, the pad's API,
the preview's page, the egress server, and each certificate's days) and opens
an issue, "The sites are down", when something is wrong three times in a
minute — which is a mail to the repository's owner. It adds to that issue
while it lasts and closes it when everything answers. It is asked for every five
minutes and is given a run about every six hours — 53 from 11 to 26 December,
two of them eighteen hours apart — so it is the second to hear, after
[the box's own watch](#being-told).

Everything is asked at once, so a box that answers nothing at all is said
within two minutes. Until 23 December it was asked in turn, which took twelve
when every question waited out its time; the job was stopped at ten, and the
step that opens the issue did not run after one that was stopped. A box that
is gone was the one outage it would not have mentioned. A check that does not
finish, for whatever reason, counts as down now.

What to look at, in order:

1. **Is it refused, or silent?** `curl -sv https://code.rishwanth.dev/`. Refused
   at once is the box answering with nothing on the port: the front. A
   timeout is the box, or the way to it.
2. **The box**: `aws --profile personal --region ap-south-1 ec2
   describe-instance-status --instance-ids i-0ffebdae47c7b633d`.
3. **The services**, and why one stopped:
   `ssh ajar-relay 'systemctl is-active nginx ajar-relay ajar-wisp; sudo journalctl -u nginx -u ajar-relay -n 40 --no-pager'`
4. **nginx**: `sudo nginx -t && sudo systemctl start nginx`. If the test
   fails, the line it names is the cause; do not force a start.
5. A 502 with nginx up is the relay: `sudo systemctl restart ajar-relay`,
   and its journal for why.

### 10 December 2026: three hours down, for a name nginx could not look up

All three sites refused connections from 11:45 to about 14:40 IST. The box
was up, the relay and the egress server were running, and nothing had been
deployed for nineteen hours.

At 06:15:16 UTC the nightly package run restarted nginx — as it had on 4
December, when nobody noticed. This time the box's resolver did not answer
in the moment nginx started, and nginx will not start with a name in a
`proxy_pass` it cannot look up: `host not found in upstream
"cloudflare-dns.com" in /etc/nginx/ajar/sites.conf:153`. That name is the
resolver one route hands the sandbox's lookups to, needed by nothing but
`pip install` in a pad. The package's unit tries a start once. It stayed
down until the maintainer opened a page; step 4 above brought it back, the
lookup working by then.

Three things were wrong, and each is changed:

- **Nothing in the front's configuration may need the network to load.**
  The route goes to `upstream doh`, Cloudflare's resolver's four addresses
  (`nginx.conf`); the name is still what the request and the handshake say.
  `deploy/nginx/check.sh` refuses an upstream that is a name — since 23
  December; as first written it looked in files that were not there, and
  passed whatever the config said. In a
  container with no resolver the configuration as shipped passes `nginx
  -t`, and with the name put back it fails with the journal's own words.
- **A start that fails is tried again**, every five seconds
  (`/etc/systemd/system/nginx.service.d/ajar-restart.conf`, written by
  `switch.sh`).
- **Somebody is told** (above).

## The egress endpoint

`ajar-wisp.service` runs `deploy/wisp-server.mjs` on loopback:8788, as a user
of its own that systemd makes when it starts and that cannot see
`/var/lib/ajar` or `/etc/ajar`; nginx
proxies `wss://code.rishwanth.dev/wisp` to it and `/dns-query` to Cloudflare so
the sandbox's DoH lookups are same-origin. Node exists on the box only for
this — the relay is a static binary — and `deploy.sh` installs it on demand.
What the server runs on is `deploy/wisp/package-lock.json`, installed with
`npm ci` whenever the box's copy of that file differs, and the deploy asks
`/healthz` after the restart
([dependencies.md](dependencies.md#the-egress-servers-packages) — which also
says why the box's Node wants looking at).

```sh
systemctl status ajar-wisp
journalctl -u ajar-wisp -f          # its start, a tunnel over the limits, a host it could not reach
curl -s http://127.0.0.1:8788/healthz
```

A host that is not on the list is refused to the browser that asked, and not
in the journal: the line held whatever name a stranger had sent, and a
visitor's address beside it. Widening the list means editing `ALLOWED` in
`deploy/wisp-server.mjs` — deliberately one place, and deliberately in the
repository rather than in a config file on the box.

Two failure modes seen so far: the service dying on a bad option (it is
`Restart=always`, with no limit on how often since 23 December, and
`journalctl` shows the stack), and a front whose route
does not match `/wisp/` with its trailing slash, which presents as a 200 and a
WebSocket handshake failure rather than a 404. The monitor asks for it every
five minutes, where it is a 426: it wants a WebSocket.

## The front

**nginx since 14 November 2026**, in place of Caddy: `deploy/nginx/`, which
`deploy.sh` installs as `/etc/nginx/nginx.conf` and `/etc/nginx/ajar/`.
Measured on a t4g.small set up as the box is, through each with TLS and its
access log, a small pad's read went from 3,100 a second through Caddy to
8,100 through nginx, `/healthz` from 5,600 to 33,700, and the 99th
percentile from 40–50 ms to 16–26 ([scaling.md](scaling.md), "On the box's
own hardware"). Caddy was four-fifths of the box's CPU.

**Which one serves is one word**, in `deploy/front`: `nginx` or `caddy`. A
deploy installs that one's config; when the other is serving, it switches.
- **To nginx** (`deploy/nginx/switch.sh`, run on the box):
  - its packages are installed, without starting nginx while Caddy has the
    ports: nginx and Ubuntu's headers-more and brotli modules, and certbot;
  - the config is installed and tested (`nginx -t`), and if nginx does not
    take it the files that were there are put back. Until 23 December they
    were not: what was serving went on, and the next restart — a nightly
    package run — would have found the bad ones;
  - each site's certificate is put where nginx reads it,
    `/etc/ajar/tls/<site>/` — certbot's if it has one, otherwise Caddy's own,
    from Caddy's store — so the switch needs nothing issued first. A new box
    has neither, and gets one made on it that no browser takes, until certbot
    has issued the real one through nginx, at that deploy or the next;
  - Caddy is stopped and nginx started, and all three sites are asked for a
    page through it. If any does not answer, nginx is stopped and Caddy
    started again, and the deploy fails saying so. If they do, Caddy is
    disabled — still installed;
  - certbot then issues each site's certificate over nginx's port 80
    (`/var/www/acme`), and renews them by its own timer. `tls-hook.sh`
    copies each new one to `/etc/ajar/tls` and reloads nginx. Until certbot
    has one, nginx serves Caddy's, and the deploy says until when.
- **Back to Caddy**: `caddy` in `deploy/front`, and a deploy stops and
  disables nginx, enables and starts Caddy, and updates it as before.
  Caddy's certificates were never touched.

Rehearsed on staging on 13 November, polling the pad's API ten times a
second throughout: the switch to nginx answered nothing for 0.7 s, and the
way back 1.4 s.

**Switched on 14 November** by CI's deploy of f4874da, the first green run
with `nginx` in `deploy/front`. certbot issued all three sites' certificates
through nginx at 06:42–06:43 UTC (Let's Encrypt, to 12 February 2027), and
nginx serves them. From outside afterwards: `healthz?deep=1` ready, the
page's headers and policy as before, the packages sent as brotli, and a
fresh visit's terminal answering in 10 s. The one live `app-check.mjs` run
through it passed 41 checks and failed 3, none refused with 429 and the box
idle: the visit whose packages it holds back 25 s never got its runtime in
the 120 s allowed, and a later fresh page took over 30 s to load. The
maintainer's Mac it ran on was asleep, lid shut, through all of it (`pmset
-g log`: asleep from 10:05 IST, a dark wake every 15–20 minutes), and a
browser that is frozen while the clock runs fails on exactly such waits.
Through nginx on staging with this config the same check had passed all 62.
Run again on 15 November with the Mac awake (`caffeinate -i`, no sleep in
`pmset -g log` through the run), against production through nginx: **all
62 passed**, nothing refused with 429.

**What changed with it**, on purpose:
- The packages are sent as brotli, from copies `deploy.sh` writes beside them
  (`pad/scripts/brotli-packages.mjs`): Ubuntu's nginx has no zstd. Brotli at
  its highest setting is a little smaller than zstd -19 was, and slow to
  make — several minutes for the whole mirror, once; a copy already there is
  kept, and the box's copies come back to CI with the rest of the mirror.
- The rate limits are buckets that refill rather than events in a window:
  the same allowance at once, then a trickle.
- `/dns-query` no longer passes the visitor's cookies, link codes or address
  on to Cloudflare's resolver. Caddy forwarded every header.
- The access logs leave out the query string altogether.
- No HTTP/3: Ubuntu's nginx 1.24 has none.

**The session page's files go out as the relay sends them**, since
20 November: compressed — a brotli and a gzip copy beside each, made at the
deploy (`pad/scripts/compress-static.mjs web/dist`) and sent in its place —
and with what a browser may keep: everything under `/assets/`, which the
build names for its contents, for a year; the page itself asked about each
time (`keep_page_files`, the relay's `main.rs`). Until then the relay said
nothing and sent them whole; this front gzipped them on the way through, each
time, and a browser guessed how long to keep them — it asked about every file
again on every visit. A relay with no front now does the same as this one
behind it.

**One thing on `ajar.rishwanth.dev` is not the relay's**, since 19 November:
the suggestion model, which a guest's page offers as the pad does. It is the
pad's own copy — `/packages/ajar-complete.json` and the two files it names,
served from `/srv/ajar/pad` under that site's own headers — so the page asks
its own origin and its policy stays `'self'`. The Caddyfile has the same.
A relay with no front, or a front without this, answers that address with
the page, which is not a model's list, and the page then shows no Suggest
switch at all.

**Checked** by `deploy/nginx/check.sh`, in CI against a real nginx with
Ubuntu's modules: the rate limits by file and address, a class of sixty behind
one address, the tunnel's visitors and claimed addresses, the routes, the
headers and what is cached, the compressed copies, cookies too big to read
over HTTP/1.1 and HTTP/2, module scripts' type, and that no cookie or code
reaches the log. A `.mjs` sent as `application/octet-stream`, which Ubuntu's nginx
does unless told — and which kept the SDK from loading — was found by the
fresh-browser check run through this config before it served anyone.

### Lost packets

Until 31 December a large file from here now and then took ten times as long as
usual, or more, and the live check failed three times in a day for a runtime
still on its way. The box was idle. That day one place on a home line took the
same 9.7 MB in turns from three servers, 55 times each:

| | Median | Over 4 s | Longest |
|---|---|---|---|
| this box, in Mumbai | 2.5 s | 11 | 58 s |
| Amazon's S3, in Mumbai | 2.5 s | 7 | 70 s |
| Cloudflare | 2.4 s | 2 | 7.9 s |

So it was the way there and not the box, and it can be answered from here: what
decides how a sender takes a lost packet is the sender. Linux's default, CUBIC,
takes one for a full line and slows down; BBR goes by the speed the line has
shown. nginx sending the same file over a made line of 31 Mbit/s and 22 ms
(`scripts/perf/loss.sh`), four times each:

| Packets lost | CUBIC | BBR |
|---|---|---|
| none | 2.7 s | 2.7 s |
| 1% | 14–15 s | 2.8 s |
| 3% | 29–31 s | 2.8–2.9 s |
| 6% | 44–48 s | 2.9–3.2 s |

`deploy/network.sh`, run by every deploy, turns BBR on and keeps it on over a
restart: `/etc/modules-load.d/ajar-network.conf` and
`/etc/sysctl.d/90-ajar-network.conf`. It is for connections made after it, and
nothing is restarted. Its head says how to undo it; `--back` does not. How many
packets that home line loses was not measured, only that its slow downloads look
like the made line's.

Live the same afternoon, and asked again from the same place, 53 times each in the
same ten minutes. S3 has not changed, so the line was no better than before:

| | Median | Over 4 s | Longest |
|---|---|---|---|
| this box, with BBR | 2.4 s | 0 | 2.7 s |
| Amazon's S3, in Mumbai | 2.5 s | 10 | 16 s |
| Cloudflare | 2.4 s | 0 | 3.2 s |

## Caddy, built with the rate-limit plugin

(The front until 14 November, and kept for going back: [the front](#the-front).)

The packaged Caddy cannot rate-limit, and the files it serves off disk — about
15 MB of wasm to every cache-cold pad visitor — are the one thing the relay never
sees. So the server runs a Caddy built from `deploy/caddy`: stock Caddy plus
[`mholt/caddy-ratelimit`](https://github.com/mholt/caddy-ratelimit), and
nothing else. What the limits are and why is in
[security.md](security.md#at-the-edge).

**Built here, not downloaded.** Caddy's build service would hand back a binary
with the plugin in, but a different one each time, with no published checksum
to hold it to. `deploy/caddy/go.mod` and `go.sum` pin Caddy, the plugin and
every module under them by hash, `-mod=readonly` refuses anything that
disagrees, and the same Go produces the same bytes. It is what `xcaddy` does,
without the tool.

**`deploy.sh` ships it** like everything else. It builds
`dist/caddy-linux-arm64`, and when that differs from `/usr/local/bin/caddy` on
the box — by checksum — it uploads it, runs it there once to see the plugin is
in, and only then moves it into place with a systemd drop-in,
`deploy/caddy/caddy.service.conf`. The drop-in changes the two `Exec` paths and
nothing else, so the package's user, environment and limits all stand.

Three things that are easy to get wrong:

1. **A new binary needs a restart, not a reload.** `systemctl reload` asks the
   *running* process to take the new config, and the old binary refuses
   `rate_limit` and carries on as it was — which looks like success. The
   deploy restarts when it swapped the binary, reloads when only the
   Caddyfile changed, and leaves Caddy alone when neither did. A reload that
   fails prints the last of Caddy's journal, since that is the only place the
   reason is.
2. **Validate with the binary by path.** `/usr/bin/caddy` is still the apt
   package's, and it rejects this Caddyfile outright. The deploy runs
   `/usr/local/bin/caddy validate`.
3. **An apt upgrade no longer upgrades what runs.** The package stays installed
   for its unit and its user, and an upgrade restarts the service onto our
   binary, unchanged. Upgrading Caddy means changing the version in `go.mod`
   (`go get github.com/caddyserver/caddy/v2@vX.Y.Z && go mod tidy` in
   `deploy/caddy`), running the check below, and deploying.

**The check.** `deploy/caddy/check.sh` runs the Caddyfile that ships against a
real Caddy — hostnames turned into a local port, upstreams into a closed one —
and requires every limit to let its allowance through and refuse the next
request, from two source addresses. CI runs it on every push to `main` and on
every pull request, after building for arm64 as well.

**Going back to the packaged Caddy** is the config first, then the binary. The
packaged one refuses to *start* on a Caddyfile with `rate_limit` in it, so
restarting onto it with the limits still in place takes all three sites down.
Remove the `rate_limit` block from `/etc/caddy/Caddyfile`, check it with
`/usr/bin/caddy validate --config /etc/caddy/Caddyfile --adapter caddyfile`,
then:

```sh
sudo rm /etc/systemd/system/caddy.service.d/ajar.conf
sudo systemctl daemon-reload && sudo systemctl restart caddy
```

The next `deploy.sh` would put it all back, so the same change belongs in the
repository.

**Checking a binary before running it on the box** matters more than it looks.
Downloading an executable, marking it executable and running it in one SSH
command is indistinguishable from malware staging; on 24 September a monitored
machine flagged exactly that, correctly. The deploy copies, checks, then moves,
as separate steps.

## Do not casually regenerate package-lock.json

`npm install` on a mac **prunes every platform binary but this one** out of the
lockfile. Measured: 34 `lightningcss` entries across 11 platforms before, 12
entries and no platform packages after. `--package-lock-only` does it too.

The next `npm ci` then installs a tree with no native CSS minifier and the web
build dies on `Cannot find module '../lightningcss.darwin-arm64.node'`, which
names a file for the platform you are on and so reads like a local problem
rather than a lockfile one.

This has cost two sessions. It arrived in PR #2 as a lockfile generated on
Windows that carried win32 binaries only, and again when a dependency was moved
between workspaces and the lock was regenerated to match.

**So: change it through `scripts/relock.mjs`**, which is npm's command run
where it cannot prune and with what it left out put back, and let
`scripts/check-deps.mjs` — in the gate since 28 November — say whether every
platform's packages are still there:

```sh
node scripts/relock.mjs update --before=2026-11-21 vite    # any npm arguments
npm ci && npm run build && node scripts/check-deps.mjs
```

What an update should and should not take, how a version in use is asked
about, and where everything else that runs gets its version, are in
[dependencies.md](dependencies.md).
