# Scaling: where it breaks first

A review of 30 October 2026: what gives way first as people, pads and rooms
grow, on the one server everything runs on today. Four reviews of the code
(the relay's store and HTTP path, its sockets and rooms, delivery and the
server, the pad in the browser), the server's own numbers from AWS, and a load
test of the relay. Each finding says how it is known:

- **measured** — run here, numbers below;
- **in code** — read and checked in the source, not run;
- **reported** — from a review's reading, with its file and line, not yet
  checked or run. Estimates are said to be estimates.

What was fixed the same day is marked **fixed** and is in the commit with this
document. The rest is ordered for doing.

## The server

One AWS EC2 **t4g.small** in `ap-south-1` (read from AWS on 30 October):

| | |
|---|---|
| CPU | 2 Graviton2 vCPUs, burstable: a baseline of 20% each. Credits are **unlimited**, so sustained load past the baseline is not throttled but billed, from the free plan's credits |
| Memory | 2 GiB; the relay is held to `MemoryMax=512M`, the egress endpoint to 384M |
| Disk | gp3, 20 GB, 3,000 IOPS, 125 MB/s |
| Network | "up to 5 Gbit/s" in bursts; the sustained baseline is far lower (about 128 Mbit/s for this size by AWS's tables — an estimate, not measured here) |
| Load today | CPU 0.5% on average, 40% at peak; the credit balance full (576) |
| Traffic out | **64.7 GB in 14 days** (16–29 October), about 140 GB a month, at today's light use — past the 100 GB a month that is free, so each further GB draws on the credits |

Everything below is against that box: the relay, Caddy, the egress endpoint,
the pad's static files and its package mirror all run and are served there.

## What breaks first, by who is using it

- **Many people, each in a pad of their own** — the money first: every first
  visit is 19–36 MB out of this box (item 6). Then, before the fixes today,
  about a thousand open tabs at once (items 3a and 3b).
- **A class or an office behind one address** — the per-address limits, in
  this order: pip's tunnels (8), live rooms for separate pads (8), page files
  (100 loads of each file an hour), pad reads in flight (32), sockets (96)
  (item 8).
- **Many people in one pad** — each save sends the whole pad to everyone
  else (item 1), and each arrival or departure makes everyone resend every open
  file to everyone (item 2). A big file in such a room can run the relay out of
  memory (item 4).

## Ranked

### 1. Every save sends the whole pad to everyone else in the room — in code, **fixed 14 November**

A save broadcasts `moved` (`pad/src/app.ts`, `saveEdits`, `this.peers?.moved(seq)`);
every other page's `onMoved` calls `refresh()`, which reads the pad with
`x-pad-seq` — and the relay answers "unchanged" only when nothing moved
(`Store::unchanged_since`), so after a save it sends every file
(`open_for_read`), though the typed file already reached them through the room.
`refresh` has no guard against running twice at once. Commands and moves send
the same nudge.

The cost is the people in the room, times the saves, times the pad: one person
typing in a 5 MB pad with nine others watching, saving at every pause, is 45
MB out per save; thirty people in a 78 MB pad (9 MB gzipped) is 261 MB a save
(estimates). It is the egress bill, the relay's 64 read slots, and Caddy's
compression CPU at once, and it grows as the square of the room.

**Fix**: a read since a sequence returns only the files whose `seq` is newer,
and the paths deleted since — each stored file already has its `seq`. The
nudge can carry the changed paths, and a page skips a file it has live. Make
`refresh` single-flight with a trailing run.

**Fixed, 14 November.** A page keeps the pad it opened as it last read it,
and says so with each read again — `x-pad-since: <seq>.<created_ms>`, the
pad named by when it was made, since one that lapsed and began again counts
from 1 again. The relay sends the files written since then and only the
names of the rest (`kept`); what the page has that `kept` and the files do
not name was removed (`Store::open_since`). `Store.read` puts the pad back
together from what it had, so nothing past it changed. In the browser check,
a page reading again after another saved one small file beside a 200 KB one
was sent 416 bytes. The cost per save is now the room's size times the
saved file, not the pad. The relay still reads every row's name, and sends
the names: 2,000 files is some 60 KB. `refresh` runs one at a time, and
whatever asks meanwhile gets one more run after it, begun after it asked.

### 2. Every arrival or departure makes everyone resend every open file — in code, **fixed 14 November**

`onPresence` runs on every `joined` and `left` as well as a page's own
welcome (`peers.ts`), and each time every page asks again for every document it
has open (`DOC_WANT`, `app.ts` `onPresence`) and re-reads the pad. Every holder
answers with its whole state, every other page with `DOC_NONE`, and every
answer is a broadcast. One arrival is about D·N·(N−1)² frames out of the
relay for N people with D files open (reported estimate): about 50,000 for
thirty people with two files. A socket is closed at 2,048 queued frames
(`outbox.rs`), which that reaches at N ≈ 32–45, and a reconnect is another
arrival — a loop. A lecture of a hundred viewers would be about a million
frames an arrival.

**Fix**: ask again only on this page's own welcome; one holder answers (the
lowest id, or a short random wait cancelled by another's answer); nothing when
the state vectors already match; viewers and pages without the file stay
quiet.

**Fixed in part, 14 November.** Only a page's own welcome — its first, or
back after its room was lost — asks again for every open document. Somebody
else arriving or leaving reads the pad again, cheaply now (item 1), at a
moment between 0.2 and 1 s of each page's own, once however many arrive
meanwhile. What the others' asking was for, a page back with what they lack,
the page's own asking now brings. A holder that sees more in the asker's
state than it has asks back, once. A deletion moves no clock on and shows in
no state, so the page sends its deletions as it arrives too: ranges, a few
bytes. One arrival is now about D·(N−1)² frames out of the relay, every
holder's answer still going to everyone: 1,700 for thirty people with two
files, against 50,000. The rest — one holder answering, and an answer to
the asker alone — needs a frame addressed to one page, which pad rooms do
not have: peers only broadcast (`ws.rs`).

It is bytes as well as frames. Three people with a 5 MB file open each send
all of it to a fourth, 15 MB against the 8 MB a socket may have waiting, so on
a line too slow to take the first while the others arrive the newcomer is cut
off, comes back and asks again. **Looked at on 23 December and left**: the
holders could take turns by id, each staying quiet if the answer it has just
heard covers what it holds, the next stepping in after a moment if there was
none. But "covers" cannot be read off a state vector. A deletion moves no
clock on, and two places can be holding documents that grew apart, which only
their both answering brings to light (`foreignRoot`, in `app.ts` `onDoc`). It
means decoding each other's whole answer, and a wrong "yes" is a page missing
part of a file and not knowing it, where a wrong "no" is what happens now.

### 3a. A thousand sockets — in code, **fixed**

The relay's unit set no `LimitNOFILE`, so it had systemd's soft limit of 1,024
descriptors — every pad tab, terminal, guest and pad read is one, and Caddy
holds one to the relay for each browser socket. Past it, `accept` fails and
axum sleeps a second each time, and blob and SQLite opens fail too. The unit
now allows 65,536, and the egress endpoint 8,192.

### 3b. 140 KB a socket — measured, **fixed**

An idle pad socket cost the relay about 140 KB: tungstenite's 128 KiB read
buffer and its write buffer. Measured in the container below, 1,000 → 2,000
idle sockets took the relay from 201 to 342 MB, and little came back when
they closed. At `MemoryMax=512M` that is some 3,500 tabs. With 16 KiB buffers
(`WS_BUFFER`, main.rs) it is **26 KB a socket** — 2,000 sockets in 64 MB —
with the same throughput (below).

### 4. A large live update is held once per person in the room — measured

One 20 MiB document update sent into a room of twelve took the relay from 10
to **262 MB**, and it stayed there until the sockets closed: each recipient's
writer copies the frame into a buffer of its own that keeps its size
(tungstenite), and the relay decodes and encodes each frame on the way
(reported). A room of about 24 doing that once reaches `MemoryMax`, and the
relay is killed — every session and room with it. A live document may be 24
MiB (`LIVE_MAX`), and the relay takes 32 MiB frames from any socket before its
hello.

**Fix**: hold live documents smaller — `MAX_DOC_MESSAGE` and a peer's frame
limit at a few MiB, with the existing "too large to share live" path past it;
forward a frame's bytes without decoding and encoding them; send large frames
in WebSocket fragments; keep the bytes in flight counted until written; a
global budget for them.

### 5. 40 ms on every pad read — measured, **fixed**

(Reads were measured again on 12 November, with wrk and a smaller pad, and
made faster again: "Requests a second, against HttpArena", below.)

The relay sent without `TCP_NODELAY`, and a pad read is many small writes —
the pad's fields, each file's few bytes of JSON around its text. With Nagle,
the second write waits for the first one's ACK, which Linux delays 40 ms: on
a connection used before, **every read took 40 ms however small** (4 ms on a
new one; `/healthz`, one write, under 1 ms). Caddy reuses its connections to
the relay, so production paid it on every read. Then, without Nagle, each tiny
write was a packet. Now accepted sockets set `TCP_NODELAY`, a read's pieces go
out in writes of at least 64 KiB (`coalesced`, `READ_CHUNK`), and blobs are
read 64 KiB at a time rather than 4 KiB.

| Pad reads, 2 CPUs and 512 MB | before | Nagle off | and batched |
|---|---:|---:|---:|
| 40 KB pad, one reader | 40/s, 22 ms | 317/s, 3 ms | **320/s, 3 ms** |
| 40 KB pad, best | 1,623/s (64 readers) | 1,185/s (8) | **1,845/s (8)** |
| 5 MB pad, one reader | 47 MB/s | 49 MB/s | **243 MB/s** |
| 5 MB pad, best | 282 MB/s | 219 MB/s | **388 MB/s** |
| peak memory | 75 MB | 67 MB | 113 MB |

On production, a pad of three small files read 40 times over one connection
from here: a median of **71 ms before the deploy and 31 ms after** (1ea0fec,
30 October) — the same as `/api/limits`, a single write, whose median was 30
ms both times: what is left is the round trip.

### 6. Every first visit is 19–36 MB from this box — measured sizes, estimated cost

Measured from the build and the mirror (reported by the delivery review):
the page, Monaco and xterm are 1.4 MB, the SDK 1.8 MB, the runtime's default
packages (Python 10.5, coreutils 2.8 and the rest) 15.8 MB — **19 MB for a
reader**, since the runtime warms for every visitor — and the suggestion model
17 MB more at the first key: **36 MB for someone who types**. Return visits
are nearly free: `/assets`, `/vendor` and `/packages` are immutable for a
year, the model is in Cache Storage. A pad's own contents are not cached
(`no-store`). At about $0.109 a GB out of Mumbai (assumed), 1,000 new typists
are about $4; the free plan's $95 of credits — which also pay for the instance,
its disk and its address — cover perhaps 160 first visits a day until it ends
in February 2027 (estimate). On demand: Java 14 MB, C++ 20, clang 24, Node 18,
PHP 19, Go 47.

**Fix**: a CDN in front of `/assets`, `/vendor` and `/packages` (CloudFront's
origin fetches from EC2 are free; or Cloudflare, proposed on 5 November in
[cloudflare.md](cloudflare.md)), or the packages on R2, which charges no
egress — keeping the CORP and CORS headers the page needs; warm the runtime for
a reader only once they act; brotli for the browsers that do not take zstd.

**Measured, 16 November**, one first visit to production from the
maintainer's office, nothing cached, pressing Run at once: the editor on
screen at **1.2 s**, the starter's output at **4.9 s**, **20.6 MB** in all
— the page's scripts 1.2 MB, the SDK's wasm 4.6 MB, the packages 14.1 MB
(Python 9.3 of them), awk's wasm 0.4 MB. The SDK's wasm, awk's and the
editor's font went out uncompressed: Caddy had compressed them on the fly,
and nginx compresses only what `gzip_types` names, which left out wasm and
fonts, from the switch on the 14th. The deploy now stores a brotli and a
gzip copy of every script, style, wasm and font in the build
(`pad/scripts/compress-static.mjs`, 22.4 MB → 5.0 MB), and nginx compresses
wasm and fonts on the fly besides: the SDK's wasm 4.6 MB → 1.2, awk's
0.4 → 0.1, the page's main script 0.65 → 0.53. About 16.5 MB for a first
visit, three quarters of it the runtime's packages and most of that Python.

**After the fix** (689d1c7, deployed): **16.5 MB** for the same first visit —
the SDK's wasm 1.17 MB, the page's scripts 0.98, awk's wasm 0.10, the font
0.05, the packages 14.1 as before. Its times say little: the office network
was three to four times slower than at the first measurement (the same,
unchanged Python package came at 1.9 MB/s, against 7 before), and the visit
took 9.3 s to the starter's output. The fair comparison is the same file
both ways at once: the SDK's wasm uncompressed, as it went out from the
14th, 4.8 MB in 2.40 s; as it goes out now, 1.2 MB in 1.19 s. On that link,
1.2 s less before anybody new can run anything. `scripts/perf/run.mjs --only
live` measures a first visit like this one.

**And the runtime waits to be asked for** (16 November; pad.md, "The runtime
waits to be asked for"). It started for every visitor as the page opened; now
its 15 MB come by themselves only once the page has settled, on a connection
that can spare them, and it starts only when somebody runs something. A first
visit that only edits is about 1.2 MB on a slow link or with data saver on —
the page, the editor and the terminal — and on a fast one the rest arrives in
the background, unstarted.

### 7. pip goes through one Node process on this box — in code, partly reported

The egress endpoint (`deploy/wisp-server.mjs`) allows **64 tunnels in all and
8 per address** (in code). The SDK keeps a tunnel open until the sandbox
closes, so the 65th open tab that had installed
anything, or the 9th behind one address, was refused and pip failed
(reported); since 23 December a tunnel with nothing in it is closed after a
minute, so it is the 65th installing at once, or the 9th. wisp-js buffered up
to 32 MiB a tunnel against the unit's 384 MiB; it is 1 MiB now, and the far
side waits (`scripts/check-egress.mjs`). Every install is downloaded again on
every reload, since `.deps` is not kept; every byte crosses the box twice; every deploy restarts it, which
ends installs under way.

**Fix**: fetch wheels through the browser, as the page's `curl` does
(files.pythonhosted.org sends CORS headers) — no egress here, and cached; or
higher caps, and a restart only when it changed.

### 8. A class behind one address — in code

What thirty people on one network meet, roughly in order:

1. pip: 8 tunnels an address (item 7).
2. `MAX_OPEN_PER_IP = 8` (`quota.rs`): the first person into a pad's room
   counted as opening it, so the 9th person with a pad of their own got no
   live room; the page retried quietly and said "not live". **Fixed 23
   December**: a pad's room is a join for everybody in it, since it costs the
   relay its sockets and nothing more, so 6 below is the limit. Eight is for
   ajar's sessions, which keep a copy of a folder.
3. `pad_dns`, 120 a minute: each name is two DNS-over-HTTPS queries, pip's
   three hosts six, about twenty installs starting a minute (reported).
4. `pad_files`, **100 fetches of each file at once an address, then two a
   minute** (`deploy/nginx/nginx.conf`; 100 an hour in Caddy's, before 14
   November): the 101st page load in a burst gets 429s on `/assets`, which nothing falls
   back from — a broken page. Since 23 December the package lists, fetched
   again whenever the service worker starts, have an allowance of their own
   (300, then ten a minute), and the seven biggest packages one between them
   (150, then one a minute), past which a language comes from Wasmer's CDN.
5. Pad reads: 32 in flight an address, which the re-reads of item 1 use up
   with a room of 33.
6. Sockets: 96 an address.

The relay counts addresses whole, so an IPv6 host can change its own and pass
its limits (reported); nginx's count a /64 as one. **Fix**: count opens per device rather than per address,
raise these per address.

### 9. The store's one connection — partly measured

Every read, write and lease renewal of the pad store takes one
`Mutex<Connection>`, and a write holds it across its fsyncs (WAL with
`synchronous = FULL`, and a directory fsync for each new blob), reading every
file of the pad and the newest version's whole manifest while it does
(reported, with lines: `write_within`, `newest_version`, `count_ref`).
**Measured** in the container: 400 people each saving 2 KB every 500 ms, 800
saves a second, a 99th percentile of 6 ms, one CPU — but the container's disk
does not sync as EBS does, so the box will be lower; the review estimated 4–8
ms a save under the lock, 125–250 a second (estimate). What holds it longer:

- a 500-file upload — some 500 directory fsyncs and 3,500 statements in one
  hold, 1–2.5 s with every pad waiting (estimate);
- keeping a version (every ten minutes of activity) — about 2,000
  statements for a 500-file pad; deleting a pad's history — up to 45,000
  (reported);
- letting go of what a save replaced, a commit and a sync for each blob —
  400 for 400 files, on top of the save's own — **fixed 23 December**, one for
  all of them (`release`);
- the hourly sweep of blobs, which takes the lock once per blob
  whether or not anything lapsed (reported);
- the accounts database: `/admin`'s statistics are O(users × sessions) with no
  index on `sessions.user_id` (ended ones are deleted hourly since 23
  December; they were kept for good), and New pad's name
  check holds the accounts lock while asking the store (reported) — a slow
  store stalls every access check, sockets included.

The write handler parsed a body of up to 33 MiB on an async worker, of which
there are two, **before** checking the caller may write (reported) — an
anonymous client could keep both busy against a private pad. **Fixed 23
December**: the access check first, then the parse, on a blocking thread
unless the body is under 64 KiB, and then the turn and the permit
(`write_place`).

**Fix**: read-only WAL connections for reads; blobs placed and their
directories synced before taking the lock, once per directory; the
version-due check reading `at_ms` alone; cached statements; history deleted in
batches in the background; the orphan scan at start only; an index on
`sessions(user_id)` and a purge; `synchronous = NORMAL` for the accounts and
usage databases.

### 10. Editing a large file rewrites all of it every save — reported

An edit is applied by streaming the whole stored blob through the splice,
SHA-256 and `sync_data` (`stage_edits`): for a 100 MiB file, each save reads
and writes 100 MiB — some 50 MB/s of writes at the 2 s save delay, 40% of the
disk, holding one of the two write slots a second at a time (estimate). Two
such typists take both slots; growth alone is charged against an address's
allowance, so rewrites are free. What one address could do with it was more:
sixty-six such edits at once, each a write permit and a copy of the file, held
up everybody's saves for 12 seconds and had 3.3 GB of copies on the disk.
**Bounded 23 December**: one edit at a time to a file, so all but the first are
refused as stale before they copy anything, and half the permits at most to an
address (relay.md); each edit still costs the whole file. **Fix**: files as
lists of chunks (a few MiB each), or a smaller size past which a file is not
edited live.

### 11. Hosted sessions hold their snapshots in memory — reported

Each ajar session's workspace snapshot, up to 25 MiB, is in the relay's
memory with no budget over all of them; a guest's fetch copies it twice more;
and after a relay restart every agent offers its snapshot again about 5 s
after it reconnects, all at once. About ten full-size workspaces reach
`MemoryMax`; a restart can then end in another kill, and five in a minute
(`StartLimitBurst=5`) leaves the relay stopped (estimate). **Fix**: a global
snapshot budget, or snapshots on disk and streamed like pads; the encoded frame
kept and shared; one fetch at a time a guest; jitter on the re-offer.

### 12. A deploy is a storm — in code

Every deploy restarts the relay with no notice to its sockets, and every
client — the pad, ajar's page and the agent — backed off the same way, `250 ms ·
2ⁿ` to 8 s with no jitter, so they came back in waves (about 0.75, 1.75 and
3.75 s), each room then replaying item 2 and item 1, each agent item 11. The
egress endpoint is restarted every deploy too, whether it changed or not.
**Fixed in part, 23 December**: each wait is between half of itself and all of
it, at random (`spread`, in `client.rs` and `workspace-ui/src/socket.ts`), so
the waves smear out from the second try. The first is still within a quarter of
a second, because one person's blip is far commoner than a deploy. **Left**: a
"restarting" word on SIGTERM; restart the egress endpoint only when it changed.

### 13. In the browser — reported

What a page does that grows with the pad, the room or the session (the browser
review; each with its lines there):

- **Opening** reads the pad as one JSON, buffered and parsed: a transient peak
  of 3–4× the pad, 600–800 MB at 200 MiB; after a re-read every file is held
  twice (`Texts` keeps the old strings while `known` takes the new) — a one-line
  fix: reuse the known string when equal.
- **Every remote keystroke** writes the whole file into the sandbox
  (`intoSandbox`), and while a command runs keeps up to 64 versions of it —
  1.5 GB for a 24 MB file under a running server (estimate). Coalesce to one
  write before a command, or every 250 ms.
- **After every command**, `ls` included, the diff reads every file on the
  main thread (measured before at 0.1 s for 100 MB), and re-encodes every
  binary as base64. A stamp file and `find -newer`, and binaries compared by
  length and hash.
- **Each save** hashes the stored text again, though the relay returns each
  file's hash — 20–30 ms at 24 MB; keep a map of hashes.
- **The journal** has no total budget, and a failed save retries every 0.5 s
  with no backoff — every page at once while the relay restarts.
- **Cursors**: every selection change is broadcast, and each remote one
  rewrites a `<style>` sheet — a page-wide restyle, about 45 a second with ten
  people. Documents are never closed when their file is, so a session's open
  documents only grow, and feed item 2.
- **Search** clears its results on every edit anyone makes, so with two
  typists they never appear; its worker holds a copy of every file and is
  never ended.
- Terminals and editor groups have no cap; models are not disposed while their
  file exists; a toolchain stays loaded (clang 106 MB, Go 273 MB).

### 14. One of everything — in code

One instance, one zone, one disk, **no backups** until the bucket is there
([operations.md](operations.md#the-backups)); a deploy that changes the relay
restarts it and drops every session and room; Caddy's reload
cuts every socket after 10 s. The disk (estimate): the package mirror twice
over, its staging copy kept beside it, about 2.5 GB; the pad store up to 4 GiB
with its WAL; journald's default 10%; logs small. Daily EBS snapshots are
cheap; journald `SystemMaxUse` and the mirror off the box free the rest.

## The load test

`scripts/relay-load.mjs`, against the relay's Linux build in podman held to
the box's 2 CPUs and 512 MB, each simulated person on an address of their own
(`--trust-forwarded-for` and `X-Forwarded-For`), on this Mac on 30 October.
The CPUs are the Mac's, faster than Graviton2's, and the container's disk
syncs more cheaply than EBS: read the numbers as relative, and the box as
lower.

```sh
podman run --rm -v "$PWD":/src -w /src docker.io/library/rust:1 \
  bash -c "CARGO_TARGET_DIR=/src/target/container cargo build --release -p ajar-relay"
podman run -d --name relay-load --cpus 2 --memory 512m -p 18787:8787 \
  -v "$PWD/target/container/release/ajar-relay:/relay:ro" -e MALLOC_MMAP_THRESHOLD_=1048576 \
  docker.io/library/rust:1 /relay --bind 0.0.0.0:8787 --trust-forwarded-for \
  --pad-dir /tmp/pads --accounts-db /tmp/a.db
RELAY=http://127.0.0.1:18787 node scripts/relay-load.mjs all   # reads, writes, rooms, re-reads after a save
podman rm -f relay-load
```

Never against production: it is a load test, and production's limits would
answer it with 429s.

Saves (each person saving a 2 KB file every 500 ms, after the fixes):

| People | Saves/s | p50 | p99 |
|---:|---:|---:|---:|
| 10 | 20 | 4 ms | 428 ms (the first) |
| 100 | 200 | 2 ms | 11 ms |
| 400 | 800 | 1 ms | 6 ms |

Rooms (each person sending five 60-byte updates a second, as a typist does):

| Rooms × people | Sockets | Delivered/s | p50 | p99 | Memory |
|---|---:|---:|---:|---:|---:|
| 25 × 4 | 100 | 1,470 | 4 ms | 18 ms | |
| 250 × 4 | 1,000 | 14,697 | 19 ms | 39 ms | 59 MB (188 before item 3b) |
| 1 × 50 | 50 | 12,001 | 7 ms | 18 ms | |

Keystrokes are not the bottleneck: a thousand people typing at once used
about two thirds of the two CPUs. Rooms break by their membership churn
(item 2) and their big frames (item 4) first.

## Requests a second, against HttpArena (12 November)

Asked on 12 November: going by [HttpArena](https://http-arena.com/)'s
numbers, is the relay missing out on big gains just by its choice of
framework, and can it answer 10,000 requests a second?

**The framework is not where requests were lost.** HttpArena's Alpha Round
(results of 11 November) runs every entry on a 64-core Threadripper, the
server on 32 of the cores. Its per-framework pages give, divided by the CPU
each run used:

| HttpArena, per core used | axum (ours) | actix | ntex | Caddy |
|---|---:|---:|---:|---:|
| Baseline, plain HTTP/1.1 | about 31,000 | 38,000 | 47,000 | 8,000 |
| JSON over TLS | about 15,800 | 17,200 | 21,400 | 6,100 |
| Compressed JSON | about 4,300 | 8,500 | 8,500 | — |

- axum is 1.2–1.5 times behind the fastest Rust frameworks per core, on
  requests that do nothing.
- Its compression is half theirs (tower-http's layer). The relay compresses
  nothing itself: Caddy does.
- HttpArena's "async delay" profile has axum seven times behind, from the
  way its entry is written rather than the framework; the relay has no
  such endpoint.
- Caddy is the expensive one: about 2.6 times axum's CPU per TLS request.

On the relay's own measure, `/healthz` — axum and hyper alone — answered
**175,000–250,000 a second on two CPUs**. A small pad's read answered 6,200.
The other 97% was the relay's own work.

### What it was doing

`scripts/relay-bench/run.sh relay`:
- the relay's Linux release build, in podman, held to two CPUs (by quota)
  and 512 MB, on this Mac;
- wrk in another container, every request from an address of its own;
- 64 and 256 connections, 10 s each.

A small pad is three files, 1.5 KB. The Mac's cores are faster than
Graviton2's, so read the numbers as relative.

| Two CPUs, relay alone, 64 connections | 12 Nov, before | after |
|---|---:|---:|
| `/healthz` | 174,000 | 185,000 |
| `/api/limits`, not signed in | 69,000 | 108,000 |
| `/api/limits`, signed in | 24,000 | 42,000 |
| `/api/me`, signed in | 10,600 | 35,000 |
| A small pad, read | 6,200 | **28,800** |
| A small pad, read by its signed-in owner | 5,700 | **28,200** |
| A pad unchanged since the page's sequence | 28,000 | 51,000 |
| A 2 KB save, 500 pads | 1,500 | 1,500–2,100 |

At 256 connections the reads were within 15% of these. Each figure is one
10 s run. A second run of "after" was within 15% for every endpoint but the
saves, which came out at 1,500 against 2,100: they are about as they were.

What a small pad's read cost was **trips to tokio's blocking pool**, not the
work done on them:
- one for the session;
- one for the pad's access;
- one to open it;
- three for each file, since `tokio::fs` sends the open, the read and the
  read that finds the end to the pool one at a time.

Three files made twelve hand-offs between threads, about 320 µs of two CPUs
for 1.5 KB. Now:

- **Small files are read into the read** (`pad::INLINE_BLOB`, 16 KiB, up to
  `INLINE_READ`, 256 KiB, a read). It happens on the blocking thread already
  putting the read together, with the store unlocked and the blobs held, and
  each is checked against its size in the store. A small pad goes out as one
  buffer, with no stream behind it. Larger files are sent from their blobs as
  before.
- **One trip for a request's questions** (`http_accounts::as_caller`):
  - the session and what is asked about it — a pad's access, the plan,
    whether this is the operator — in one blocking call;
  - a read's access check and the read itself, in one more;
  - a request with no session cookie makes no trip at all to learn it is
    nobody.
- **Prepared statements kept** (`prepare_cached`) for the queries every
  request makes: the session, a pad's access, the plan, a pad's head.

Saves are left as they were: each is a transaction synced to disk, two at a
time (`MAX_CONCURRENT_PAD_WRITES`). 1,500–2,000 a second is a few thousand
people typing at once at the page's save delay. More would need commits
grouped across saves.

### In front of the relay

Production puts Caddy in front, terminating TLS, on the same two CPUs.
`scripts/relay-bench/run.sh caddy` runs Caddy and the relay in one container
held to two CPUs, with wrk over HTTPS:

| Two CPUs shared, through Caddy with TLS | 64 connections | 256 |
|---|---:|---:|
| A small pad, read — Caddy as deployed | 10,300 | 7,100 |
| — and with 256 idle connections to the relay | **14,400** | **12,400** |
| A small pad, read by its owner | 10,300 | 10,700 |
| `/api/me` | 13,200 | 14,900 |
| A 2 KB save | 1,000 | 1,200 |

**Caddy kept 32 idle connections to the relay**, its default, so past 32
requests at once each further one opened a connection and closed it after.
`keepalive_idle_conns_per_host 256` on the relay's routes in
`deploy/Caddyfile` fixes it. With Caddy given one CPU on its own
(`run.sh proxies`), 256 reads at once went from 1,300 a second to 6,600.

Caddy is then most of the cost. The same comparison against nginx:

| One CPU for the proxy, TLS, a small pad's read | 64 connections | 256 |
|---|---:|---:|
| Caddy, as deployed | 6,000 | 1,300 |
| Caddy, 256 idle connections | 7,700 | 6,600 |
| nginx 1.27, one worker | **20,600** | **15,100** |

The pattern is the same as in HttpArena, about three times the requests per
CPU.

### What 10,000 a second takes on the box

(Estimated on 12 November from this Mac; measured on the box's own hardware
the next day, below, and lower: production answers about 3,000.)

- **The relay alone** does 28,000 small-pad reads a second on two of this
  Mac's cores, and nearly that signed in. On Graviton2 it should be about
  half (an estimate, not measured). 10,000 is within the relay's reach on
  the box.
- **Through Caddy**, the two together answer 12,000–14,000 here, about half
  that on the box (estimate): **not yet 10,000**. Caddy's TLS and proxying
  take most of the two CPUs.
- **And not for long.** The box is a burstable t4g.small. Its baseline is
  20% of each CPU, and past it the credits are unlimited and billed, at about
  $0.04 a vCPU-hour (AWS's price, from memory). Both CPUs flat out for a
  month would be about $47 of surplus, more than three times the box. 10,000
  a second is a peak this box can meet, not a rate it should hold.

To reach it end to end:
1. **Cloudflare Tunnel** ([cloudflare.md](cloudflare.md)). Visitors' TLS
   ends at Cloudflare. `cloudflared` could carry `/api`, `/auth` and `/ws`
   straight to the relay, leaving Caddy the static files, which Cloudflare's
   cache mostly answers. `cloudflared`'s own cost per request is unmeasured
   until the cutover.
2. **nginx instead of Caddy**: about three times the requests per CPU,
   measured. In exchange, Caddy's certificates (certbot, or Cloudflare), the
   rate-limit plugin (nginx's `limit_req`, keyed per address and file) and
   `deploy/caddy/check.sh` would all be redone.
3. **More cores** for the same software: Oracle's free four-core Ampere
   machines have no burst credits to spend ([cloudflare.md](cloudflare.md),
   "What each way would cost").

### On the box's own hardware (13 November)

The numbers above are this Mac's. On 13 November they were measured on AWS
(`scripts/relay-bench/staging/`):
- **staging**, a t4g.small set up as production is: the relay with its
  flags, memory cap and limits, and Caddy with production's Caddyfile, its
  access logs and rate limits, on internal certificates;
- **a load generator** beside it, a c7i-flex.large running wrk with two
  threads, every request from an address of its own in `CF-Connecting-IP`,
  as cloudflared will send it;
- 10–15 s a run.

Production was not touched.

| t4g.small, requests a second (64 connections / 256) | the relay alone | through Caddy, as deployed |
|---|---:|---:|
| `/healthz` | 96,100 / 92,900 | 5,600 / 5,300 |
| `/api/limits`, not signed in | 33,800 / 29,000 | 4,000 / 3,800 |
| `/api/me`, signed in | 27,400 / 24,800 | 3,300 / 3,100 |
| A small pad, read | 17,000 / 15,500 | 3,100 / 2,900 |
| A small pad, read by its owner | 15,900 / 14,500 | 3,000 / 2,700 |
| A pad unchanged since the page's sequence | 27,600 / 23,700 | 3,400 / 3,100 |
| A 2 KB save | **171 / 167** | **175 / 172** |

**Production answers about 3,000 requests a second**, whatever they are. The
estimate above, "about half" of this Mac's, was twice too high. Caddy is
four-fifths of it: the relay alone does five times as much. And **a save is
the disk's**: 170 a second, alone or behind anything, where this Mac had
1,500–2,100.

What the front costs, the same box, one front at a time:

| t4g.small, requests a second (64 / 256) | Caddy as deployed | Caddy without its access logs | nginx, with a JSON access log |
|---|---:|---:|---:|
| `/healthz` | 5,600 / 5,300 | 9,100 / 8,500 | **25,600 / 21,500** |
| A small pad, read | 3,100 / 2,900 | 3,900 / 3,600 | **8,100 / 7,900** |
| A small pad, read by its owner | 3,000 / 2,700 | 3,800 / 3,500 | **7,800 / 7,400** |
| A 2 KB save | 175 / 172 | 186 / 185 | 188 / 187 |

Caddy's access logs cost a fifth of a read, and Caddy is two to three times
nginx's CPU a request, as in HttpArena. nginx's p99 was 10–14 ms where
Caddy's was 40–50.

**Saves**: each new file is synced three times — the file, its directory,
the store's commit (`synchronous = FULL`) — the last two under the store's
one lock, so saves go one at a time. A throwaway build whose commit did not
wait for the disk (`synchronous = NORMAL`) saved 420 a second, so the
commit's sync is three-fifths of a save. That build was for measuring only.
It would lose the last moments of saves to a power cut, which is a decision,
not a fix.

**Saves grouped into one commit, 13 November** (`pad::Store::write_shared`).
A save still checks its writes and stages its blobs off the lock, each
synced as before, and then joins a queue. Whoever next takes the store's
lock commits everything queued in one transaction:
- each save in a savepoint of its own, so a refused one rolls back alone,
  and a blob it placed that a later save in the group names is kept;
- the new blobs' directories synced once each;
- then one commit and one sync for all of them.

A save committed by another thread finds its answer when it gets the lock.
No save is answered before the commit that holds it reaches the disk, so
durability is as it was.

The write permits had to change with it. They were two writes at a time,
which was also two saves a commit at most; now they are units of body,
`WRITE_UNIT`, 1 MiB:
- a 33 MiB upload takes half of them, as two did before;
- a 2 KB save takes one, so 66 can wait together;
- the memory bound is the same, `PAD_BODY_BUDGET`.

On staging, the same box and disk, the build before against this one, saves
to the relay alone:

| t4g.small, 2 KB saves | before | grouped |
|---|---:|---:|
| 64 at once | 171 a second, p99 421 ms | **486 a second, p99 162 ms** |
| 256 at once | 165 a second, p99 1.70 s | **463 a second, p99 705 ms** |

That is more than the throwaway `synchronous = NORMAL` build's 420, with
nothing given up. Reads on the same build were 14,900 a second for a small
pad. This instance did 75,500 a second of `/healthz` against the first one's
96,100, so it was a slower machine, not a slower read.

**nginx in Caddy's place, 14 November.** Through `deploy/nginx` as it ships
— TLS, its access log, the rate-limit maps — with the relay saving in groups,
on staging, the same way as the first table above:

| t4g.small, through the front (64 / 256) | Caddy, 13 November | nginx |
|---|---:|---:|
| `/healthz` | 5,600 / 5,300 | **33,700 / 30,000** |
| `/api/limits`, not signed in | 4,000 / 3,800 | **16,100 / 15,300** |
| `/api/me` | 3,300 / 3,100 | **10,700 / 9,800** |
| A pad unchanged since the page's sequence | 3,400 / 3,100 | **10,500 / 10,300** |
| A small pad, read | 3,100 / 2,900 | **8,100 / 7,400** |
| A small pad, read by its owner | 3,000 / 2,700 | **7,900 / 6,800** |
| A 2 KB save | 175 / 172 | **505 / 461** |

The 99th percentile came down with it, 40–50 ms to 16–26 for the reads.
**10,000 a second is met** for what a page asks most often — the unchanged
check a page makes on every welcome to its room, and `/api/me` — and a full
small-pad read is 8,000. What is left of the two CPUs is shared between
nginx's TLS and the relay; past this, TLS goes off the box (Cloudflare
Tunnel) or the box gets more cores.

**What 10,000 a second takes, measured**:
1. **TLS and the front off Caddy.** The front is done, above: nginx is 2.6
   times Caddy here, and still short of 10,000 for full reads, since it
   shares the two CPUs with the relay and does TLS. Cloudflare Tunnel takes visitors' TLS off the box
   altogether ([cloudflare.md](cloudflare.md)). cloudflared's own cost is
   to be measured; it needs the Cloudflare account.
2. **Saves grouped into one commit** — done, above: 170 a second to 480.
   Past that, a blob's own file and directory are what each save still
   costs. Small files kept in the database itself would take both away.
3. **Or more cores.** Every number here is two Graviton2 cores, shared.

## Measured again, 16 November

Everything above that ran on this Mac, run again on the relay as of a39a3dd
— group commit, delta re-reads, nginx in front — the same way, each against
its earlier numbers. Podman on the maintainer's Mac, the relay held to the
box's 2 CPUs and 512 MB: faster cores than Graviton2 and a cheaper disk sync
than EBS, so relative, and the box lower (for the box itself, "On the box's
own hardware" above). Never production.

**The load test** (`scripts/relay-load.mjs`, as on 30 October):

| | 30 October | 16 November |
|---|---:|---:|
| 40 KB pad, one reader | 320/s, 3 ms | **1,798/s, 1 ms** |
| 40 KB pad, best | 1,845/s (8 readers) | **7,810/s** (32) |
| 5 MB pad, one reader | 243 MB/s | **306 MB/s** |
| 5 MB pad, best | 388 MB/s | **418 MB/s** (8) |
| Saves, 10 people | 20/s, p99 428 ms (the first) | 20/s, p99 15 ms |
| Saves, 100 people | 200/s, p50 2 ms, p99 11 ms | 200/s, 2 ms, 9 ms |
| Saves, 400 people | 800/s, p50 1 ms, p99 6 ms | 801/s, 1 ms, 8 ms |
| Rooms, 25 × 4, delivered | 1,470/s, p99 18 ms | 1,475/s, p99 15 ms |
| Rooms, 250 × 4 (1,000 sockets) | 14,697/s, p99 39 ms | 14,749/s, p99 35 ms |
| Rooms, 1 × 50 | 12,001/s, p99 18 ms | 12,045/s, p99 20 ms |

Rooms were never the relay's limit and are where they were. The first full
run stopped at 200 people saving: the client could not open a connection
(`connect ETIMEDOUT`), right after the 5 MB reads had pushed 400 MB/s
through podman's port forwarding on the Mac. The relay had logged nothing
and was answering. Run again on its own, every level of saves went through,
to 400.

**Re-reads after a save** (`relay-load.mjs rereads`, new): a 5 MB pad of
200 files, one person saving a file every 500 ms, everybody else reading the
pad again after each save — whole, as before 14 November, or only what
changed (item 1):

| Room | Sent per save, whole | only what changed | Re-read p50 / p99, whole | only what changed |
|---|---:|---:|---:|---:|
| 10 | 45 MB | **246 KB** | 121 / 173 ms | **6 / 13 ms** |
| 30 | 146 MB | **792 KB** | 325 / 405 ms | **7 / 16 ms** |

The 45 MB is the estimate item 1 made for nine people watching a 5 MB pad.
A room of thirty went from 284 MB a second out of the relay to 1.5.

**Requests a second** (`scripts/relay-bench/run.sh`, as on 12 November), 64
connections:

| Two CPUs, the relay alone | 12 November | 16 November |
|---|---:|---:|
| `/healthz` | 185,000 | 250,000 |
| `/api/limits`, not signed in | 108,000 | 103,000 |
| `/api/limits`, signed in | 42,000 | 56,000 |
| `/api/me` | 35,000 | 50,000 |
| A small pad, read | 28,800 | **42,000** |
| A small pad, read by its owner | 28,200 | 37,700 |
| A pad unchanged since the page's sequence | 51,000 | 67,000 |
| A 2 KB save, 500 pads | 1,500–2,100 | **7,200** |

| Two CPUs shared with the front, TLS | Caddy | nginx (`run.sh nginx`) |
|---|---:|---:|
| `/healthz` | 32,100 | **116,100** |
| `/api/limits`, not signed in | 22,500 | 69,000 |
| `/api/me` | 21,400 | 36,800 |
| A small pad, read | 16,600 | **28,000** |
| A small pad, read by its owner | 15,600 | 23,900 |
| A pad unchanged since the page's sequence | 21,700 | 42,000 |
| A 2 KB save | 6,800 | 5,800 |

`run.sh nginx` is new: `deploy/nginx` as the box runs it, in Ubuntu 24.04's
nginx, the relay behind it, both on the two CPUs. It differs from the box
only in its certificate and ports, and in taking each request's address from
wrk's X-Forwarded-For as the box takes CF-Connecting-IP from the tunnel
(`nginx-front.sh`). Saves are the same through either: the disk sets their
pace, not the front.

## On production, 16 November

The same tests against the live site, at the maintainer's asking — the one
time they have been. A load generator in AWS beside the box (a c7i-flex.large
in ap-south-1, 2 vCPUs, made for the test and deleted after) to the public
names over TLS, through nginx and the relay as deployed (a39a3dd), with
`/healthz?deep=1` asked every 2 s throughout. Anonymous only: no account was
touched. Twice:

1. **With the limits as they are**, every request from the one machine.
2. **With the load generator counted as many visitors**: nginx believed its
   CF-Connecting-IP for the test, as it believes the tunnel's
   (`set_real_ip_from 3.110.30.144`, added by hand on the box and taken out
   after), so each request had an address of its own and the relay's
   per-address limits applied per visitor. Nobody else's limits changed.

Production answered every health check through both, all 200: the ones
polled every 2 s in no more than 88 ms, and the one asked after each wrk
level in 21 ms, or up to 283 ms straight after a level of saves. With wrk,
10 s a level:

| Through nginx, 64 / 256 connections | Staging, 13 Nov | Prod, limits on | Prod, one visitor each |
|---|---:|---:|---:|
| `/healthz` (the relay's site) | 33,700 / 30,000 | 20,300 / 18,900 | 20,300 / 18,000 |
| `/api/limits`, not signed in | 16,100 / 15,300 | 15,900 / 15,400 | 15,800 / 15,000 |
| A small pad, read | 8,100 / 7,400 | 7,700 / 7,000 † | 6,900 / 6,500 |
| A pad unchanged since the page's sequence | 10,500 / 10,300 | 10,200 / 10,200 † | 9,900 / 9,500 |
| A 2 KB save, 500 pads | 505 / 461 | 524 / 452 | 597 / 466 |

† Not all answered: 2.5% and 0.9% of the reads, 0.6% and 2.1% of the
unchanged checks, refused with 429 — the relay's 32 reads at once per
address (`MAX_READS_PER_IP`). Fewer than the connections would suggest: a
read spends little of its time in the relay. Counted as visitors of their
own, nothing was refused, and each new visitor's bookkeeping cost a little.

With `relay-load.mjs` (8 s a level, the 5 MB levels cut short for the box's
network allowance):

| | Prod, limits on | Prod, one visitor each |
|---|---:|---:|
| Saves, 400 people every 500 ms | 800/s, p99 18 ms | 795/s, p99 121 ms |
| Rooms, 25 × 4 | **23 of 100 sockets let in** | 100, 1,462 delivered/s, p99 6 ms |
| Rooms, 250 × 4 | refused | **1,000 sockets, 14,625/s, p99 43 ms** |
| Rooms, 1 × 50 | refused | 50, 11,942/s, p99 31 ms |
| 5 MB pad, 8 readers | 196 MB/s | 193 MB/s |
| Re-reads, room of 10, whole pad | 45 MB a save, p50 354 ms | 45 MB, 347 ms |
| Re-reads, room of 10, what changed | 246 KB, p50 8 ms | 246 KB, 7 ms |
| Re-reads, room of 30, what changed | 792 KB, p50 28 ms, p99 136 | 792 KB, 20 ms, 103 |

Rooms are what the limits stop first: one address may open 8 rooms and join
96, so from one machine 23 of the 100 sockets got in. Counted as visitors,
production carried a thousand typists at 14,625 updates a second. The small
pad reads through `relay-load.mjs` (1,550 a second at best) are its Node
client's, doing TLS on two vCPUs: wrk's are the box's.

Left behind on production: the test's pads, anonymous and named
`loadtest-1116-*` and `load-*`, about 50 MB, lapsing on their lease in 90
days.

## In what order

1. ~~Reads since a sequence, and a single-flight `refresh` (item 1).~~ Done.
2. ~~Re-ask only on one's own welcome~~ (done), one answer (item 2).
3. Live documents held to a few MiB, frames forwarded as they came (item 4).
4. A CDN or R2 for the static files and packages (item 6), and pip through the
   browser (item 7).
5. The per-address limits for a class (item 8), and jitter everywhere (item 12).
6. The store's lock (item 9), then large files (item 10) and snapshots (item 11).
7. The browser's own (item 13), starting with the one-line string reuse and
   coalesced sandbox writes.
8. Backups ([durability.md](durability.md)), before any of this matters.
