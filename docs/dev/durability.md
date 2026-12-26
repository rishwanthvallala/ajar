# Keeping the data: durability options

What pad holds, what can lose it, the ways to keep it, and what each costs in
money, work and fragility — for a service that should run for years with
nobody watching it, for free. Written 17 October 2026, before any of it was
built. **What was built on 26 December is [the next section](#as-built-26-december)**,
and how to run it is in [operations](operations.md#the-backups); everything after
that is the study as it was, kept for its reasons.

## As built, 26 December

Option C, to Cloudflare R2, in `deploy/backup/`. It copies nothing until the
bucket and its key are on the box, which is the maintainer's to do.

**What is different from the proposal below, and why.**

- **R2 first, not B2.** The maintainer's choice; Cloudflare is where the names are
  going too. What B2 was picked for, a key that cannot delete, R2 does with
  **bucket locks**: an object younger than 28 days can be neither deleted nor
  replaced, by any key. Only the account lifts a lock.
- **A tool of our own for the files, not rclone** (`backup.py`, Python's standard
  library alone). It has to do what rclone does not: send a file again when its
  lock has run out and it is still in use, so that the bucket can throw away
  whatever has not been sent for 65 days and a file in use is never among that.
  The box then never deletes anything, and needs no list of what it might.
- **The test is daily, not weekly**, and restores for real: both databases, a check
  of each, every file they name looked for in the bucket, and twenty read whole.
- **The usage counts go once a day as numbers, not as the database.** `usage.db`
  holds the day's key for telling two visitors apart, and /privacy says that key is
  destroyed when the day ends. A copy with thirty days of history would have kept
  thirty of them.
- **Files are locked and databases almost all locked.** Litestream's level 0, the
  ten-second pieces, is not: it tidies those itself once they are in the
  one-minute pieces, which are.

**What it loses at worst**: ten seconds of both databases, and of a file being
typed the last minute. A pad that names a file whose last minute never left comes
back with that file as its newest copied version, and the restore names it.

**Two things found by building it.**

- *Litestream keeps the database's log open for reading, always.* Deleting an
  account empties that log, so that the deleted row is not left in it, and waited
  for every reader to finish: five seconds, the whole of the busy time, with
  every other sign-in and account request behind it. It does not wait now
  (`empty_log` in `accounts.rs`); Litestream empties the log itself.
- *Its own numbers do not show a failed upload.* So the watch asks it, over its
  socket, when each database was last synced, and does not read its metrics.

**What it asks of the bucket.** R2 counts an upload and a list alike, a million a
month free. Litestream 0.5.21 with these settings, for twenty minutes against the
stand-in on 26 December, a write each second to the pads' database in one run and
none in the other:

| | uploads | lists | a month at that rate |
|---|---:|---:|---:|
| written to without a pause | 164 | 45 | 451,000 |
| nobody there | 6 | 6 | 26,000 |

To that `backup.py` adds one upload for each file changed, a minute at most for
each. Deletes are free. What matters is `monitor-interval`: an object goes up for
each turn in which it finds something new, and `sync-interval` does not gather
them, so at the one second it comes with, constant writing is 2.7 million a month.
Litestream took 50 MB of memory, and a write never waited longer than 49 ms.

### What is left

- **A second copy, with somebody else.** The lock keeps the copy from us and from
  whoever has the box; nothing keeps it from Cloudflare closing the account.
  Backblaze B2, or a machine at home that pulls, as below.
- **`accounts.key`, `relay.env` and `backup.env`** are in no backup, on purpose:
  a password manager, once, by hand.
- **The real bucket.** All of it was tried against a stand-in that checks
  signatures and keeps locks the way R2 says it does; R2 itself has not been asked.

## In short, as proposed in October

- **What to keep:** `accounts.db`, `pads/store.db` and `pads/blobs/` —
  everything; `usage.db` if the charts matter; `accounts.key` and
  `/etc/ajar/relay.env` once, by hand, in a password manager; one copy of the 1 GB of
  runtime packages. The store cannot pass 4 GiB, so all of it fits a 10 GB
  free tier.
- **How:** continuously, not daily — losing a day is not acceptable.
  Litestream ships each database change within a second and can restore to
  any moment of the last 30 days; the blobs, which never change once written,
  are copied every minute.
- **Where:** two independent places, because no free service is promised for
  ten years. Backblaze B2 first (10 GB free since 2015, a key that cannot
  delete); a nightly second copy on the NixOS machine or Cloudflare R2. (If
  the domain moves to Cloudflare, [cloudflare.md](cloudflare.md) of 5
  November, R2 may as well be first.)
- **Unattended:** an alarm that emails when a backup stops (healthchecks.io,
  free), a weekly restore test on the server that is what feeds the alarm,
  nothing that expires, pinned tools, retention that keeps it inside the free
  tier by itself, and a restore runbook here.
- **February:** if AWS extends the Free plan nothing changes; if pad moves,
  the move is a restore from B2 — Oracle's free ARM machines or the NixOS
  machine behind Cloudflare Tunnel are the free places that fit.

### What there was to decide before building it

1. A Backblaze B2 account (and whether it asks for a card).
2. The second copy: the NixOS machine, or Cloudflare R2 (which needs a card).
3. A healthchecks.io account, at the address alerts should go to.
4. The real sizes, from the `du` command below.

The B2 and healthchecks.io keys go into a root-only env file on the server,
never into this repository.

## What there is to keep

All of it is under `/var/lib/ajar` on the relay, plus a few secrets in
`/etc/ajar`.

| What | Path | Changes | If lost | Copy it how |
|---|---|---|---|---|
| Accounts: people, sign-ins, who owns which pad, share links (as hashes and sealed copies), chosen names | `accounts.db` (SQLite, WAL) | on every sign-in, new pad, setting | every owned pad becomes nobody's; every edit link stops working | as SQLite (below), never as a plain file copy |
| The key that opens the sealed copies of links, so the dashboard can show a link again | `accounts.key` (32 bytes) | never, after the first start | the dashboard cannot show existing links again; **the links themselves keep working** | once, by hand, into a password manager — and *not* with the database (together they are every edit link) |
| The pads: which exist, their files, leases, history, last runs | `pads/store.db` (SQLite, WAL) | on every save — half a second after typing stops | every pad | as SQLite |
| The files' contents | `pads/blobs/ab/<sha-256>` | added on save; never changed; deleted when nothing holds them | the pads' text | as files: content-addressed and immutable, so copying only new ones is enough |
| Pads from before 11 October, as imported | `pads/legacy/` | never | nothing current | once |
| Usage counts for `/admin` | `usage.db` (SQLite, WAL) | every 30 s | the history of the charts | as SQLite; optional |
| Secrets: OAuth client ids and secrets, `AJAR_ADMINS`, `AJAR_PUBLIC_ORIGIN` | `/etc/ajar/relay.env` (the wisp unit has no env file; its two settings are in the unit, in git) | when a secret is rotated | sign-in stops until re-entered | once, by hand, into a password manager |

How big: the store has a ceiling of **4 GiB** (`pad::MAX_STORE_BYTES`),
history and last runs included, so a full copy of everything is under 5 GB however busy
pad gets. The real figure is on `/admin` (Storage) or:

```sh
! ssh ajar-relay 'sudo du -sh /var/lib/ajar/*.db /var/lib/ajar/pads/store.db /var/lib/ajar/pads/blobs /var/lib/ajar/pads/legacy'
```

**Not worth keeping:** Caddy's certificates (Let's Encrypt issues new ones on
the first start), logs, the deployed binaries and the site (all built from
git). **Worth one copy:** the pad's runtime packages, `/srv/ajar/pad/packages`,
1 GB — rebuildable, but two are our own builds: the Java one takes containers
and about ten minutes the first time, two after, and the C++ one (since 18 October) downloads about
230 MB to make. Today it exists only on the relay, the laptop and CI's
evictable cache.

### Why "as SQLite"

A SQLite database in WAL mode is two files that change together. Copying
`store.db` while the relay writes can catch it half way: a copy that will not
open, or one that opens and is subtly wrong. A copy has to come from SQLite
itself — `VACUUM INTO`, the backup API, or a tool that reads the WAL the way
SQLite does (Litestream).

### Why the blobs need care too

`store.db` names blobs; the blobs are files beside it. A copy of the database
from 12:00:00 needs every blob it names, so the blobs must be copied *no earlier*
than the database — a blob is on the disk before the row naming it commits, so
a blob copy taken after the database copy has every blob it names — and a blob the live store has since deleted must still be
in the copy. Two rules make that hold: copy blobs without ever deleting in the
copy at the same moment, and keep deleted ones for as long as the oldest
database copy you might restore.

## What can go wrong

| | Example | What protects against it |
|---|---|---|
| The machine loses power or crashes | a host fault, a kernel panic | the store syncing each save before it answers (since 18 October; audit B07) — on the same volume, so not a copy |
| The disk or the machine dies | EBS failure, instance retired | any copy off the volume |
| We break it | a migration bug, a bad deploy, a wrong `rm` | copies from *before* — point-in-time history, not just the latest |
| The account goes | AWS Free plan ends 25 February 2027, or credits run out; a future free host suspends us | a copy **with another provider** |
| The server is broken into | an attacker deletes the data and then the backups | a backup the server **cannot delete** |
| The backup quietly stops | an expired key, a full bucket, a changed free tier | **an alarm when it stops**, and a restore that is tested |
| One backup provider goes | free tier withdrawn, account closed | a second, independent copy |

The first row is the one already built. Since 18 October `store.db` runs with
`synchronous = FULL`, and a new blob's bytes are synced before it is renamed
into `blobs/ab/`, then its directory — and `blobs/` too when that directory is
new — before the row naming it commits (`settle` and `sync_dir` in
`crates/ajar-relay/src/pad.rs`). So a save that was answered survives a power
cut; it is no help against any other row.

The table's last two rows are what decide whether "unattended for years" is real. Every
backup works the day it is set up; the ones that fail are the ones nobody
noticed stopping.

## The ways to keep it

### A. Disk snapshots (EBS, with Data Lifecycle Manager)

AWS copies the whole volume on a schedule, at one instant — the databases and
the blobs consistent with each other for free.

- **Loses at most:** the interval; hourly at best in practice.
- **Good:** no code, no tools on the server; restore is "make a volume from the
  snapshot". Consistent by construction.
- **Bad:** inside the same AWS account — gone with it, and with an attacker
  who has the account. Hourly is the floor. Cents a month, from the credits.
  Meaningless after a move off AWS.
- **Verdict:** a fine *extra* layer while on AWS. Not the answer.

### B. Periodic copies (every few minutes)

A timer on the server: `VACUUM INTO` each database, then copy new blobs, then
upload the snapshot — to any storage, with rclone. In that order, for the
reason [above](#why-the-blobs-need-care-too).

- **Loses at most:** the interval, 5–15 minutes.
- **Good:** two well-known tools (sqlite3, rclone), easy to read, easy to
  restore by hand. Works with any destination, including your own machine.
- **Bad:** a full database snapshot each time (small now — MBs — but every
  time). The interval is the loss.
- **Verdict:** the simplest thing that works; good as the *second* copy.

### C. Continuous: Litestream for the databases, blobs as they are written

Litestream runs beside the relay, reads each database's WAL and ships every
change within a second; it keeps periodic full snapshots so a restore is
"latest snapshot + changes since", to any moment in its retention.
The blobs, immutable, are copied by rclone every minute (or faster).

- **Loses at most:** about a second of database, about a minute of blobs.
  A save in the last minute before total loss can come back as that one file
  missing its newest text — the restore check names any such file.
- **Good:** point-in-time restore ("the pads as they were at 14:32 yesterday"),
  so it also undoes our own mistakes. One static binary, no change to the
  relay. The restore is also the way to move to another host.
- **Bad:** one more daemon to keep running (systemd does). Litestream 0.5 is
  young (March 2026) — pin a later 0.5.x and test restores. In 0.5 it keeps
  one replica per database, so a second copy is a separate job.
- **Verdict:** the right core for "not a day, not even an hour".

### D. The relay copies blobs itself as it writes them

The same as C, with the minute closed: each new blob uploaded by the relay
before the save is answered.

- **Loses at most:** about a second of everything.
- **Bad:** code in the relay, an S3 client in it, and every save waiting on
  the network — a slow bucket becomes a slow pad.
- **Verdict:** only if C's minute ever matters in practice.

### E. Blobs inside SQLite

Put file contents back into `store.db` (SQLite handles blobs well), and
Litestream alone covers everything, consistently.

- **Bad:** undoes the October 11 redesign that made large files cheap to save;
  a big refactor for a minute's window. **Verdict:** no.

### F. A standby server

A second relay kept in step, ready to take over. Durability *and* uptime,
twice the machines, and "free" twice over. **Verdict:** out of scope.

| | Loses at most | Undo our own mistakes | Survives the account | Moving parts | Fits "free, unattended" |
|---|---|---|---|---|---|
| A. snapshots | 1 h | yes, hourly | **no** | none | only while on AWS |
| B. periodic | 5–15 min | yes, per copy | yes (other provider) | sqlite3, rclone, a timer | yes |
| C. Litestream + blobs | ~1 s / ~1 min | yes, any moment | yes | litestream, rclone, a timer | yes |
| D. write-through | ~1 s | with C | yes | relay code | needs care |
| E. blobs in SQLite | ~1 s | yes | yes | refactor | — |
| F. standby | ~0 | no | maybe | a second server | no |

## Where to keep the copies, for free, for years

Nothing free is promised for ten years. In 2026 alone Oracle halved its free
ARM machines; earlier, Heroku ended free dynos and Storj its free tier. So the
question is not which provider lasts, but how losing one stops being losing
the data: **two independent copies, and an alarm** that says when either
stops.

| | Free | Card | Over the limit | API | Can the server be kept from deleting? | Notes |
|---|---|---|---|---|---|---|
| **Backblaze B2** | 10 GB storage; uploads and listing free; downloads up to 3× storage | page silent; historically not needed for the free 10 GB — check at sign-up | without a card: refused (backups stop → alarm); with one: cents | S3 | **yes**: a key with `writeFiles` but not `deleteFiles` can only hide, and a lifecycle rule purges hidden files after N days | 10 GB free since 2015; the best fit |
| **Cloudflare R2** | 10 GB-month, 1 M writes, 10 M reads a month, no egress fees | **required** to enable R2 | billed ($0.015/GB) | S3 | partly: bucket lock rules | Litestream's per-second uploads can pass 1 M writes in a busy month unless slowed to 10 s |
| **Your NixOS machine** | your disk | no | your disk | SFTP / rsync | yes, if it pulls (the server never holds a key to it) | independent of every cloud; only as reliable as the machine, its power and its link; needs a path in (Tailscale, free for personal use) |
| **Oracle Object Storage** (Always Free) | 20 GB | at sign-up | refused | S3 | — | only 50,000 requests a month: a nightly copy, never continuous; same provider if pad moves to Oracle |
| **GitHub** (a private repo) | repo ~1–5 GB soft | no | — | git | yes, by branch protection | good for small database snapshots, not 4 GB of blobs; scheduled workflows in a public repo pause after 60 days without commits |
| **Google Drive** | 15 GB | no | — | rclone | — | sign-in tokens expire for unpublished apps; fragile unattended |
| **AWS S3, same account** | — | — | — | S3 | — | dies with the account: not a second copy |

## Making it run by itself

What turns "a backup" into "a backup that is still working in 2030":

1. **An alarm.** Each job, on success, pings a dead man's switch —
   [healthchecks.io](https://healthchecks.io) has a free plan of 20 checks,
   unchanged for years — which emails if a ping is late. A stopped backup, a
   full bucket, a revoked key or a changed free tier all end as an email
   within a day, not a discovery during a disaster.
2. **A restore test, by itself.** Weekly on the server: restore the latest
   copy into a scratch directory, `PRAGMA integrity_check` each database, and
   check that every blob `store.db` names is in the bucket. The alarm only
   hears from it when it passes. A backup never restored is a hope.
3. **Nothing that expires.** Keys that do not rotate on their own; no OAuth
   tokens; no scheduled CI that GitHub pauses for inactivity.
4. **Pinned, boring tools.** Litestream and rclone are single static binaries:
   pinned versions, installed by `deploy.sh`, upgraded only on purpose.
   SQLite files and plain blob files restore with standard tools — no format
   of our own to keep alive.
5. **Bounded size by itself.** Retention in the tools and lifecycle rules in
   the bucket: 30 days of history, then gone, so the free tier is never
   outgrown by accumulation.
6. **The secrets once, by hand.** `accounts.key` and `relay.env` in a
   password manager. They do not change, so they need no job.
7. **One page that says how to restore** — the runbook, in this repository,
   with the commands; and once a year, ten minutes reading the alarm's
   history.

## Recommendation

For a loss of seconds, two providers, nothing paid and nothing to tend:

1. **Litestream → Backblaze B2**, all three databases, retention 30 days, with
   a write-only key and a lifecycle rule that purges hidden files after 30
   days. Point-in-time restore; loses about a second.
2. **Blobs → the same bucket, every minute**, with rclone, copying only — the
   live store's deletions become hidden files, purged after the same 30 days.
3. **A nightly second copy elsewhere**: a consistent snapshot (B above) to
   your NixOS machine over Tailscale, which pulls it — or to Cloudflare R2 if
   a card is acceptable there. Different provider, different failure.
4. **The alarm and the weekly restore test** (healthchecks.io), for both.
5. **The key and `relay.env`** into a password manager, once.
6. **While on AWS**, daily EBS snapshots kept a week as a free extra — dropped
   on leaving.

When pad moves off AWS, the move *is* a restore: start the relay on the new
machine from the B2 copy, point DNS, and the old box can go. The backup is
then tested by the migration itself.

Still to decide: which second copy (NixOS or R2), and the sizes above, which
set how much room the free tiers have.

## If pad moves in February

The design above does not care where the relay runs; these are the free
places it could, as of October 2026.

- **AWS, extended.** If the Free plan is extended, nothing changes but the
  date. If it is upgraded to Paid, billing is on and has no hard cap.
- **Oracle Cloud, Always Free.** ARM, which the relay already builds for:
  now 2 OCPUs and 12 GB (halved in 2026), 200 GB of disk, 10 TB of outbound
  traffic a month — the last is what pad's 19 MB first visits need. The catch
  is reclaiming: a machine under 20% CPU, network and memory for a week can be
  stopped as idle, and pad is mostly idle. Keep the backups off Oracle.
- **Your NixOS machine, behind Cloudflare Tunnel** (free). Free for as long as
  the machine runs; the wisp egress then leaves from your home address, to
  PyPI and the few hosts it allows.
- **Not**: Google's free e2-micro (1 GB of free egress a month — fifty first
  visits), Fly.io (no free tier for new accounts), free web hosts that sleep
  and have no disk.

Whichever it is, the move is `litestream restore` on the new machine, the
blobs copied down, `deploy.sh` pointed at it, and DNS.

## Sources

- Backblaze B2 pricing: <https://www.backblaze.com/cloud-storage/pricing>
- Backblaze key capabilities: <https://www.backblaze.com/docs/cloud-storage-application-key-capabilities>
  and lifecycle rules: <https://www.backblaze.com/docs/cloud-storage-lifecycle-rules>
- Cloudflare R2 pricing: <https://developers.cloudflare.com/r2/pricing/>
- Oracle Always Free resources: <https://docs.oracle.com/en-us/iaas/Content/FreeTier/resourceref.htm>
- Litestream: <https://litestream.io/guides/s3-compatible/>, <https://litestream.io/reference/vfs/>,
  <https://fly.io/blog/litestream-v050-is-here/>
- healthchecks.io plans: <https://www.capterra.com/p/249957/Healthchecksio/pricing/>
- R2's card requirement (third-party guide): <https://tech-insider.org/au/how-to-set-up-cloudflare-r2-2026/>
- B2 and R2 free tiers compared: <https://agentdeals.dev/backblaze-b2-vs-cloudflare-r2>
- Oracle's 2026 cut to the Always Free ARM allowance: <https://braindetox.kr/en/posts/oracle_always_free_tier_reduced_2026.html>
- Litestream's `replicate` command (one replica per database in 0.5): <https://litestream.io/reference/replicate/>
