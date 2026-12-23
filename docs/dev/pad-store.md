# The pad store

How the relay keeps pads on disk, since 11 October 2026. It replaced one JSON
document per pad, which every save read, parsed and wrote back whole.

## Why it changed

Measured on 11 October in a Linux container held to the unit's 512 MB, with a
release build, saving one small file into a pad of each size:

| Pad | One small save | Relay's peak memory |
|---|---|---|
| 5 MB | 7 ms | 29–49 MB |
| 25 MB | 35 ms | 150 MB, 275 MB after a few such pads |
| 60 MB | 130 ms | 262 MB fresh; killed after other large pads before it |

Every keystroke's save cost about four times the whole pad in memory and
rewrote all of it, and the allocator did not give the memory back quickly
enough: a relay that had already saved a few large pads was killed by its own
cgroup on the next. The 60 MB cap raised on 7 October could take the relay
down, with every session on it.

And after, measured the same way — three 60 MB pads in turn in one relay, the
sequence that killed it before:

| Pad | One small save | Relay's peak memory | Full read |
|---|---|---|---|
| 5 MB | 1 ms | 15–25 MB | 87 ms |
| 25 MB | 1 ms | 53 MB | 336 ms |
| 60 MB, three in turn | 1 ms | 58–82 MB, flat | ~780 ms |

A save costs the files it names; a read is streamed, as it was. A keystroke in a
300 KB file, sent as the edit, is a 165-byte request (`pair-check`).

### One large file

Those pads were many 2 MB files. Later the same day, one large file and twenty
one-character saves into it, the way the browser sends them, told a different
story:

| File | One save | Relay's peak memory | On disk after twenty saves |
|---|---|---|---|
| 25 MB | 188 ms | 170 MB | 535 MB |
| 60 MB | 307 ms | 274 MB; killed when it followed the 25 MB one | 1.3 GB |

An edit was applied by reading the stored file whole, decoding it, rebuilding
it and encoding it again: three copies of the file at once. And a blob is never
changed, so every save made a new one, while the one it replaced stayed ten
minutes or more, uncounted by the ceiling. So now ([below](#a-save)) an edit is
streamed from one blob to the next, a replaced blob goes at once, and a request
is at most 24 MiB. The same run after, in one relay, one file after another:

| File | One save | What a save adds to memory | On disk after ten saves |
|---|---|---|---|
| 25 MB | 92 ms | nothing | 26 MB, one copy |
| 60 MB | 220 ms | nothing | one copy |
| 99 MB | 370 ms | nothing | one copy |

What is left is the uploads: each part is a request the relay holds with the
text parsed out of it, and glibc kept what those used — 261 MB after files of
25, 60 and 99 MB, none of it in use. With its mmap threshold fixed at 1 MiB
(`MALLOC_MMAP_THRESHOLD_` in `deploy/ajar-relay.service`) the same run peaked at
122 MB and held 59 afterwards.

A save in a large file still copies it on disk, about 370 ms for 99 MB. Keeping
a file in pieces, so that a save copies only the piece it changes, would end
that; nothing has needed it yet.

## What is on disk

```
pads/
  store.db        SQLite: which pads exist, their files, their leases, their
                  history and their last runs
  blobs/ab/<hash> each file's text, stored once, as the JSON string it is sent as
  legacy/         the one-document-per-pad files, kept after they were imported
```

- **`pads`**: name, sequence, created, updated, last touched (the lease), the
  pad's size as the caps count it.
- **`files`**: pad, path, the blob it holds, its encoding, the sequence it last
  changed at, its size.
- **`blobs`**: hash, size on disk, how many files hold it, and since when none
  has.
- **`versions`** and **`version_files`**, a pad's [history](#history), and
  **`last_runs`**, [the last run](#the-last-run): below.

A blob is named by the SHA-256 of its encoding and contents, so the same text
is stored once however many pads hold it — a starter file, a copied pad, an
imported zip. It is written before the transaction that refers to it and never
changed after.

## A save

1. Each changed file's next blob is written beside the store, without the
   store's lock: a large one takes a while, and every pad's reads and saves
   wait on that lock. Text that is already stored is not written again. An
   edit is applied by streaming the blob it names into the new one.
2. Under the lock, the blobs are renamed into place, and one transaction moves
   the paths onto them, counts references, advances the sequence and checks the
   caps. It either happens whole or not; if not, the blobs it put in place are
   deleted.

   On the disk in that order, since 18 October (audit B07): a blob's bytes
   are synced before its rename and its directory after (and `blobs/` when
   that directory is new, `settle`), and the database
   is `synchronous = FULL`, so a save that was answered is there after a power
   cut, and never as a row naming a blob that is not.

   Since 13 November, saves that wait for the lock together are committed
   together (`write_shared`, `commit_saves`): each in a savepoint, so one
   refused is rolled back alone, and a blob it placed that a later save
   names is kept; the blobs' directories synced once each; then one commit
   for all of them. The order on the disk is the same.
3. A blob nothing refers to any more is deleted then, unless something is
   using it: a read still sending it, or an edit being applied to it. Those are
   marked while they run, and what they kept goes at the next write, or the
   hourly sweep. All of a save's in one commit, their files after it
   (`release`, 23 December): each had a commit of its own, synced with the
   store locked, and 400 files replaced was 609 `fsync`s where it is 210 now.

What a save costs is the files it changes. The rest of the pad is not read.

Before any of that, since 18 October, a request is counted (audit B10): at
most four changes for every file the pad may hold (`Limits::writes`; it was
2,000 for any pad until 29 October), `MAX_EDITS`, 1,000 edits to a file, and
10,000 edits in all, kept to one past the cap as the body is parsed and
refused with 413; and no more files kept by the request alone than a pad
holds, before any blob is staged. Which write of a path is its last is found
in one pass. A file is refused by name when its path has a backslash, a
control character or one that turns the text around it backwards, or is
`.ajar` or `.deps` or under either, or in a `.git` folder
(`check_storable`: the page's own machinery, installed packages and a
repository's, which the page never saves or shows), or when it is sent as
base64 and is not base64 in whole groups of four — an edit is held to what it
leaves. Base64 stopping part-way through a group was taken until 23 December,
from when a file sent in parts was cut anywhere; a character over a group is
what `atob` throws on, so nobody who opened that pad could run anything in it.
What is stored so is still read. Deleting at
such a path still works, the backslash apart, so a pad holding one from
before can be cleaned.

A write that would leave a name nobody has empty — no changes at all, or a
file deleted that was never there — makes no pad and answers sequence 0, since
23 December; it made one, for 90 days.

## Its limits

A pad's size and files, the store's ceiling, history, the lease, what an
address may add a day and what an account may hold are settings since 29
October — `deploy/limits.env`, overridden on the box by
`/etc/ajar/relay.env` ([operations.md](operations.md#the-storage-limits)) —
and `Store::open` is given them (`pad::Limits`), the paid plan's beside it
(`with_paid`): each write is held to its pad's plan, its owner's
(`write_within`'s `plan`), and a pad past its plan's limits takes writes
that do not take it further past. The constants in `pad.rs` are the defaults,
and what the tests run with. `GET /api/limits` says them, for the page.

**What counts against which** (23 December). A pad's size, and an account's,
is its files' and nothing else: the number people are told. What an address may
add a day, and the store's ceiling, count what the disk is asked for, so a
file is its text, its path and 256 bytes (`ROW`): its rows in `files` and
`blobs` take 200 to 270 besides the path, measured. A version kept because
somebody asked is charged its rows as well, 256 bytes and the path for each
file it names; one kept by itself is counted against the ceiling, but not
charged, and never refuses the save that was its occasion. Before, a pad of
500 empty files with long names was a kilobyte of the day's allowance and
nothing for each version of it: five such pads and 110 requests put 22 MB in
`store.db`.

## A read

The response is the same JSON as before. It is assembled as it is sent: the
pad's fields, then each file's fixed parts around its blob, read from disk a
chunk at a time. Its length is known before the first byte, from the blobs'
sizes. Memory is a chunk, whatever the pad's size.

A reader that has the pad already says at which sequence, `x-pad-seq`, and if
the pad is at it, and is the pad it was (below), it is answered with
`"unchanged": true`, the sequence, who it is to the pad, and no files — the lease renewed all the same, and access
checked first, as for any read (18 October, `Store::unchanged_since`). Pages
read again on every welcome to the room and whenever anybody joins or leaves
it; for a large pad each of those was the whole pad again. Opening a pad
(`x-pad-open`) is always read whole.

A pad that has moved on is sent as what changed (14 November,
`Store::open_since`). The page says the sequence it last read the pad whole
at and when the pad was made, `x-pad-since: <seq>.<created_ms>` — a pad that
lapsed and began again counts from 1 again. When that is this pad, at or
before its sequence, the read carries `"since"`, `"kept"` — the names of the
files not written since, which the reader has — and in `files` only the
rest. A file the reader has that neither names was removed. Each row's
`seq` is the sequence it was last written at, so this is the rows past
`since`, and no record of removals is needed. The page puts the pad back
together from what it had (`Store.read` in `pad/src/store.ts`); anything it
cannot is read again whole. It was the whole pad to everybody else in the
room after every save (scaling.md, item 1).

## A save that sends only what changed

A browser saving a file it already holds can send the edit rather than the file:
the stored file's hash, and what to remove and insert where, in UTF-16 code
units, as a browser counts. The relay applies it only to the version it names,
of the encoding it names; if the stored file has moved on, the whole write is
refused with 409 and the browser sends the full file instead. Reads and writes
return each file's hash so the browser knows what it has.

A file sent whole may carry `base` too, since 20 October: the hash of the
version it replaces, and the write is refused with 409 when that is not what is
stored — a file gone counts as moved on. The page sends it for every file it
knows the stored copy of, and merges on a 409 as it does for edits. Without
it a write is what it always was.

Since 28 October `base` holds a deletion to its version as well (a `null`
content with a hash: refused if the file changed since), and an empty `base`
means the file must not be there yet — what a page sends for a file it is
making (New file, a command's output, a rename's new name), so that a file of
that name a teammate saved meanwhile is merged rather than written over
(`Store` preconditions in `pad.rs`). A relay that holds writes to these says
so on every read, `x-pad-bases: 1`, and a page sends the empty base and a
deletion's only to one that does (`Store.basesWork`): an older relay would
have taken an empty base as a hash that never matches.

The edit is applied without loading the file (`pad/splice.rs`): the stored JSON
string is read in 64 KiB pieces and copied through, the edit put in where it
falls, and the result hashed on the way. Edits to one file go in order, and a
file is edited in a request of its own.

## A write bigger than one request

A browser sends at most 24 MiB of JSON a request (`REQUEST_BYTES` in
`pad/src/store.ts`) and the relay reads at most 33 MiB (`MAX_PAD_HTTP_BODY`).
Small changes go together while they fit. A file bigger than that goes as its
first part, then each next part as an edit adding it to the end, against the
hash the answer before gave for it; a paste bigger than that, the same way from
where it was made. An upload of a full 200 MB pad is ten requests or so.

A body is read before the write takes any of the relay's write permits, one a
MiB, since 18 October (audit B04): it takes room in a budget of two whole bodies,
66 MiB, as its bytes arrive, and one that sends nothing for 20 seconds, or is
not all in after ten minutes, is refused with 408 and lets go. The permit is
then held for storing only. Waiting more than 20 seconds for room
or for a permit is a 503, which the page tries again after.

The parts are separate writes. If one fails, the ones before it have landed,
and a file sent in parts holds only those until it is saved again.

Working out the requests is measured, not walked: `JSON.stringify` and a check
for anything that is not ASCII, and a piece's length guessed from the bytes per
character so far, then measured. Walking every character in script cost 175 ms
for 58 MB of files and 385 ms for one 58 MB file, on the page's main thread;
now 88 ms for either, about what serialising the request costs anyway. A write
that would fit in one request even at six bytes a character — every save, and
nearly every command — is not measured at all.

## Old against new, 11 October

Every case measured before, run again on the release before these changes
(`e2b7015`) and after them, on one machine in one session, so nothing is
compared with a number from another day. The relay in a Linux container held
to 512 MB, three runs of each case; the page in headless Chromium against a
local relay, in the order old, new, new, old. Where the ranges overlap, there
is no difference to report.

| Relay | Before | After, as deployed |
|---|---|---|
| 58 MB pad of 2 MB files: a small save | 1–2 ms | 1 ms |
| the same pad: read whole | 723–750 ms | 798–832 ms |
| the same pad: relay's peak memory | 66–83 MB | 45–50 MB |
| 12 reads of a 24 MiB pad at once | 1026–1152 ms, peak 56–66 MB | 1038–1359 ms, peak 30–42 MB |
| one 25 MB file: a one-character save | 175 ms, peak 193 MB, 301 MB on disk | 97 ms, peak 27 MB, 26 MB on disk |
| one 60 MB file | the relay was killed | 268 ms, peak 45 MB |
| upload 58 MB as 2 MB files, the page's own code | 961–1670 ms, peak 132–183 MB | 1034–1040 ms, peak 79–81 MB |
| upload one 58 MB file | 1026–1814 ms, peak 239–290 MB | 1374–1597 ms, peak 122–125 MB |
| upload one 98 MB file | over the cap | 3.6 s, peak 137 MB |

| Page, a pad of 2 MB files | Editor ready | Terminal answering | A 30 MB file a command made, stored |
|---|---|---|---|
| 5 MB | 0.3–0.5 s → 0.3–0.4 s | 3.0–4.0 s → 3.1–3.2 s | 1.2 s → 1.2–1.3 s |
| 60 MB | 0.8 s → 0.8 s | 3.6–4.7 s → 3.7 s | 1.5–1.6 s → 1.4–1.5 s |
| 100 MB | 1.2 s → 1.2–1.3 s | 4.1–4.3 s → 4.2–4.3 s | 1.7 s → 1.6–1.8 s |
| 200 MB | 2.2 s → 2.1 s | 5.8–5.9 s → 5.6–5.7 s | 2.3–2.5 s → 2.2–2.4 s |

A command's small change was stored 0.0–0.2 s after Enter in both, at every
size. In one large file: opening it, typing forty characters and the save after
were the same; switching back to it took a median of 102 ms before and 88 ms
after at 10 MB, 71 ms both at 20 MB; a 30 MB file, live before, now opens
read-only in 30–70 ms.

What it found, and what was done:

- **Working out the requests** was the slower path — above.
- **Switching back to a 20 MB file was 18 ms slower**, every time: counting
  its bytes, to decide whether it can be live, encoded the whole text once, and
  every later rebinding of that file's document was slower for it. The bytes
  are now counted a line at a time (`utf8Of` in `editing.ts`), and the gap is
  gone.
- **One large file uploads more slowly** than when it went in one request —
  about 0.4 s at 58 MB — because each part after the first is added by copying
  the file so far. That is what holds the relay to half the memory, and it is
  left as it is: a 32 MiB part would save a tenth of a second.

## Upgrading, and going back

On startup, every `<name>.json` in the pad directory is imported — files,
sequences, timestamps and lease — and moved into `legacy/`. A crash part-way
leaves pads already imported marked so; the next start finishes the rest.

`ajar-relay --export-pads <dir>` writes every pad back out in the old format,
which the relay before this change can read: the way back is that, and the old
binary.

## What it does not change

The HTTP API, the leases, owned pads, and the store's ceiling, which now counts
each blob once.

The caps went up after it, on 11 October, once the measurements above held: a
pad from 60 MB to 100 MB, what an address may add in a day from 256 MiB to 512,
and an account's room from 100 MB to 250. On 29 October a pad went to 200 MB,
asked for, for now, with the other two left where they were: an address adds
two and a half full pads a day, and an account holds one and a quarter. A
pad's history keeps its newest version always and older ones up to 200 MiB of
files between them, so a full pad keeps about one.

## History

Since 16 October a pad keeps earlier versions of itself. A version is the
pad's manifest, path to blob, at a moment:
- `versions` holds one row each, with when it was kept, the `seq` it was at,
  and how many files and bytes it named.
- `version_files` holds its files.

Each file holds its blob the way a current file does, by a count in `blobs`.
So a version costs nothing for the files it shares with the pad or with
other versions. What it does cost is counted by `used` and held to the
ceiling like any file.

**When.** In the save's own transaction, before the save changes anything,
the pad as it stood is kept if the newest version is at least
`VERSION_EVERY` old, ten minutes. That gives:
- the way it was left, for the first save after a pause
- one every ten minutes, through a long session

Making a pad is not a version of it. `POST /api/pad/<name>/history` keeps
the pad as it is now (`keep_now`), unless the newest version already names
the same blobs. The page asks for it before a restore, so a restore can be
undone the same way.

**How many.** At most `VERSIONS_KEPT`, 30, naming at most `HISTORY_BYTES`,
200 MB, between them, and nothing older than `VERSION_AGE`, 30 days. The
oldest go first, and the newest always stays. Deleting a pad, or its lease
lapsing, lets go of its history with it: a lapsed pad's history is not
listed, read or added to before the sweep, and a pad started at its name drops
it rather than inheriting it (audit B11, 18 October). The tests of how blobs
are let go run on a store with history off, because a version would hold the
very blob they watch go.

**Reading.**
- `GET /api/pad/<name>/history` lists the versions, for anyone who may read
  the pad.
- `GET …/history/<id>` gives one version's files, in the shape a read gives a
  pad's. Since 18 October (audit B03) it is let in as a read is, with the
  address's read slot and a global permit, and streamed from the blobs
  (`Store::open_version`); it was built whole in memory.
- Keeping one with `POST` needs edit.

**Restoring is the page's, not the store's.** Open documents hold the live
text, so a rewrite in the store would be saved over by the next keystroke.
The page writes the version's files into the sandbox behind its own back, as
a command copying them would. It then publishes them the way a command's
changes are published: open documents, everyone else on the pad and the store
all take them, and typing meanwhile is kept (`restoreVersion` in app.ts). What
the version does not have goes first, so that a folder can come back where a
file is now, and if the sandbox refuses part of it, what was there is put back.
`pair-check.mjs` restores from one place and checks that the other place's
open document, the store and the history all agree.

## The last run

What Run last printed in a pad, so the next person to open it sees the output
before running anything: `last_runs`, one row per pad — the file, the
command, its exit code, when, and the end of its output, at most
`LAST_RUN_MAX` (32 KiB). A row of the pad's, not a file in it, so it is not
in the tree, the zip or the history; it goes with the pad, deleted or lapsed,
and a lapsed pad's is not given to the next pad of that name.
`GET /api/pad/{name}/run` is for whoever may read the pad (204 when it has
none), `PUT` for whoever may edit it, charged to the writer's address the way
a save is — only what it adds to the one before, since it replaces it. A link
preview quotes its first lines after the main file's (`describe`, main.rs).

Since 18 October (audit B09) a run's output, command and path count in `used`
against the store's ceiling, as a blob does — kept up by one row's length as
runs are kept, replaced and dropped — and one that would take the store past
it is refused with 507. It is not charged to an owning account. Its body is
read as a write's is, within 256 KiB (`MAX_RUN_HTTP_BODY`), and a command or
path is at most 1 KiB.
