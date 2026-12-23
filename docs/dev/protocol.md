# The wire protocol

Every message is one binary WebSocket frame.

```
byte  0      channel    u8   CONTROL | PTY | FS | PRESENCE | DOC | STORE
bytes 1..5   stream_id  u32  LE   pty, document or download id (1 for a stored copy), or 0 for channel JSON
bytes 5..9   target     u32  LE   destination, or the authenticated sender
bytes 9..    payload    opaque to the relay
```

**The relay reads the header and nothing else.** This is the invariant the
whole design rests on. It was there from the first commit, and the payoff
arrived later: adding end-to-end encryption required no relay changes at all.

Two exceptions, both readable by design. The relay reads the `Store`
channel's envelope, to count an offered copy's bytes against a limit before
accepting it — the copy itself is sealed. And from a viewer in an account
pad's room it reads the first byte of a `Doc` payload, which a pad leaves
unsealed, to forward only a request for a document's state.

Keep it. Anything that makes the relay parse a payload — a "smarter" routing
rule, a server-side feature, a metric that needs to know what a frame contains
— trades this away, and it does not come back.

## Channels

| Channel | Carries | Sealed |
|---|---|---|
| `Control` 0x01 | Handshake, join/leave, lock, close, errors | No — the relay routes on it |
| `Pty` 0x02 | Terminal input and output | Yes |
| `Fs` 0x03 | The file tree, file contents, reads, downloads | Yes |
| `Presence` 0x04 | Names, who is watching which terminal | Yes |
| `Doc` 0x05 | Yjs document updates and awareness | Yes |
| `Store` 0x06 | The sealed offline copy | The copy, not its envelope |

The control channel is readable by design. The relay has to know who is
joining what, and pretending otherwise would mean the relay could not route.
In a hosted session everything with content in it is sealed; a pad's peer
frames are not, since a pad has no key — the server holds its files anyway.

A pad's `Doc` payload starts with its kind — update, awareness, a request for
a document's state (`DOC_WANT`, 0x03) or the answer that there is none
(`DOC_NONE`, 0x04) — and then the Yjs bytes. Its stream id is a 32-bit hash
of the file's path, and two paths can share one, so since 18 October the
message also names its file at the end: the path, its length in two bytes
little-endian, then `0xFF` (`docPayload` and `readDoc` in `pad/src/peers.ts`).
A page goes by that name, and drops a message whose name does not hash to the
stream it came on. A page from before reads from the front and stops where
the Yjs bytes end, so it never sees the name; the kind stays first, which is
the byte the relay reads.

## Routing

Hosted sessions are four cells and stay four cells:

| From | `target = 0` | `target = N` |
|---|---|---|
| guest | only on the unsealed `Store` channel — a `fetch`, which the relay answers itself | → host, and only when N is the guest's own id |
| host | → every guest | → that participant |

On a sealed channel a guest's `target` is the sender, not a destination: it
stamps its own id, the id is part of the authenticated header, and the relay
drops a frame carrying anyone else's — or 0 — rather than rewrite it, which
would break the tag. A guest's control frames are dropped outright: after the
handshake there is nothing a guest may tell the relay.

Peer sessions are one rule: a peer must stamp its own participant id on every
frame, and the relay broadcasts to everyone else. A frame that is not stamped
with the sender's own id is dropped — a peer cannot address anyone, so a
target that is not itself is either a bug or an attempt. A peer's control
frames are dropped too, and a viewer of a pad that belongs to an account may
send only a request for a document's state, or say it has none.

## Session shapes

`Shape::Hosted` and `Shape::Peer` are fixed when the session is created and
never change. Hosted sessions start numbering participants at 2 because 1 is
the host; peer sessions start at 1 because there is no host.

A join whose role does not match the session's shape is refused with
`wrong_shape`. This is enforced in both directions and tested against the
deployed relay, not just locally. A host or guest naming a pad that belongs
to an account, or one whose owner deleted it, is refused with `wrong_shape`
too, before any session exists — or with `unavailable` when the relay cannot
look the name up, which the agent waits out (since 18 October).

The first frame on a socket must be a `hello`, within 10 seconds, and at most
256 KiB (`MAX_HELLO_BYTES`): a bigger one is refused unread with
`hello_too_big`, since 18 October. A session's name in it is 1 to 128 letters,
digits and hyphens, or the answer is `bad_name` (23 December).

The relay sends each page `beat` with every ping, 20 s apart, because a browser
answers a ping itself and never says so: a page that has heard one and then
nothing for 50 s dials again (`Pulse` in `workspace-ui/src/socket.ts`). Pads'
since 28 October, a guest's since 23 December. A page from before ignores it,
and one talking to a relay that sends none never takes quiet for gone. An agent
is not sent it: it pings for itself, and an older one's `Control` has no such
message.

A host's `hello` carries `host_key`, a secret the agent made at startup: the
relay keeps its hash from the hello that opened the session and lets only that
key back into the host's place after a dropped socket (`not_the_host`
otherwise). Guests and older agents leave it off. See
[security.md](security.md#the-hosts-place-belongs-to-the-agent-that-opened-the-session).

A guest's `hello` may carry `resume`, a secret its page makes and keeps for
the tab. The relay remembers who it has let in by its hash, so a locked
session takes them back after a blip; a kick forgets it. The guest also puts
it in its sealed `iam`, and the agent sends the hashes of everyone it has met,
less anyone kicked, as `admitted` in every hello — so a restarted relay, which
knows nobody, still knows whom the lock is not for, and reads the list only
then. A guest's first `iam` is the one that counts: a second secret from the same
number is not vouched for. Both are left off the wire
when empty. Each side remembers at most 1,024, a bound only so a page minting
secrets cannot grow it for ever. See
[security.md](security.md#locking-and-who-it-lets-back-in).

A peer's `hello` may carry `code`, the part of a pad link after the `#`, left
off the wire when there is none. The relay refuses a peer with `private` when
the pad's settings and that code give it nothing, with `gone` when the
pad was deleted, with `unavailable` when who may open it could not be looked
up, and with `signed_out` when the sign-in that would make it the owner has
ended since the socket opened — knocking again, it is let in on what it holds
without it. `changed` is the same for anybody, when who may open the pad
changed while they were on their way in.

## What survives what

| Event | What happens |
|---|---|
| Guest's socket drops, or goes quiet for 50 s | Reconnects with backoff, reset only by a `welcome`; the host re-announces every terminal and replays its ring buffer, and the page closes any tab it did not name. The open file is reopened and what was typed meanwhile replayed onto it, the view where it was |
| Guest's page goes into the back/forward cache | Kept as it is. Coming back, it opens a fresh socket at once — the one it had died while it was frozen |
| Host's socket drops | Session held 45s. Terminals keep running — the agent process never noticed. Guests see "host away". The agent redials at 250 ms, 500 ms, then every second for half a minute before doubling to 8 s, each wait cut by up to half at random (`spread`) so that a restarted relay is not dialled by everyone at once, and starts again from 250 ms each time it is let in. Before 7 October the count only grew, so after a few blips in one long session every reconnect waited the full 8 s and "host away" lasted that much longer |
| Host returns in the grace | `host_back`. The agent reconciles its guest list with the relay's, then resends the tree, every terminal and its replay, every open document's state and the roster. Each guest resends its name and its document's state |
| A guest arrives while the host is away | The relay sends them `host_away` with the time left, after `welcome` |
| Host's socket is dead but nobody was told | Both ends ping: the agent every 15 s, dropping a connection silent for 45 s; the relay every 20 s, treating 60 s of silence as the socket gone. The agent's next hello carries the session's key, and the relay lets it replace its own stale socket rather than refusing it as `host_taken`. That socket's end, when it comes, is not the host leaving. The relay pings guests and peers on the same terms, so a guest whose tab died silently is dropped within a minute and the host told they `left`, rather than lingering on everyone's roster |
| The host's network takes packets and gives nothing back | An attempt that has no `welcome` in 30 s is given up and another begun; a frame the relay has not taken in 60 s ends the connection. Neither had a limit until 23 December, and an agent caught by either stayed "reconnecting", or connected to nothing, until it was restarted |
| Host kicks somebody while the relay cannot be reached | What that guest still sends is dropped by the agent from then on, and the relay is told as soon as it is back. The panel said they were kicked and nobody else was ever told (23 December) |
| Host never returns | The relay reaps the session, tells guests why and closes their sockets. A page with typing the host never had stays: it says so, offers a copy to save, and goes on asking, since the agent takes its link back however long it was gone |
| Host presses ctrl-c | `Control::Close` — immediate, no grace |
| Relay process dies | The agent dials back in and re-opens the same session id. Guests who get back first are refused `no_such_session`; a page that has been in the session waits that out, and `rate_limited` and `unavailable`, rather than giving up |
| The agent is refused `host_taken`, `rate_limited` or `unavailable` | It waits — at least two seconds, since a relay holding a stale socket takes that long to let it go — and tries again: all three are about the moment (`unavailable`, the relay unable to check its accounts, since 18 October). Every other refusal ends it. A host coming back to a session the relay still has is metered as joining, not as starting a session |
| Who may open a pad changes | Everyone in its room but its owners gets `Closed`, rejoins, and is let in on what they hold now; deleting the pad closes everyone. Signing out closes the room connections that sign-in made owner, and since 18 October so does that sign-in running out |

Frames the agent tries to send while disconnected are **dropped, not queued**.
The ring buffers already hold the terminal output a guest needs, and queueing
here would replay it twice.

That is only safe because everything else is *resent whole* afterwards, and
until September 2026 it was not. A host blip inside the grace period lost, for
good: patches for files made during it, document updates from the disk
changing, the introduction of anyone who joined, the departure of anyone who
left — and, worst, whatever a guest typed, which went to a host that was not
connected. Every later keystroke from that guest depended on the lost ones, so
Yjs parked them as pending on the host and the file never changed again while
the editor showed the text as typed. `smoke-hostdrop.mjs` cuts only the host's
socket, through a proxy, and checks each of those; `check-host-drop.mjs` does
the typing part in the real browser client.

None of the resends is incremental, and none needs to be: a tree already means
*replace everything*, and a Yjs state is idempotent to apply.

## Saying no on a sealed channel

A guest's page must never wait on something that is not coming, so two
answers exist only to end a wait.

`Pty::Refused { reason }` goes to whoever asked for a terminal the host will
not open: the session is at its terminal limit, or read-only — a shell nobody
may type into is a process for nothing — or the host's machine could not start
one, out of processes or open files, which until 23 December ended the agent
and every terminal in the session. The page shows the reason beside the
terminals and as a toast. Until 7 October the agent sent it and the page had
no branch for it, so the button silently did nothing.

`Doc::Closed { doc_id, reason }` goes to everyone when the agent ends a
document itself: its file was deleted or moved, stopped being shared, turned
binary, grew past 1 MB, or stopped being text the editor keeps byte for byte.
There is nothing left to save into. The page keeps the text on screen,
read-only, with the reason in its title. The message existed before 7 October
and nothing sent it; the document stayed open and every keystroke went nowhere.

`Pty::ReadOnly` doubles as the end of a list. The host sends it straight after
naming every live terminal — on arrival and after a gap, on the one ordered
stream — and the page closes any tab not named before it. A newcomer who finds
none opens one, unless the session is read-only.

## The folder's copy, to the relay

The agent offers the copy it keeps on the relay (`Store::Offer { bytes,
files }`), is told to send it (`Accepted`) or why not (`Rejected`), and
sends it: the folder's text files, sealed as one blob, on the Store
channel's stream.

Until 0.0.10 that was one frame, of up to 25 MB, five seconds after each
change to the folder — on the one socket that carries every key's echo and
every edit, where whatever is written goes out in order. For as long as the
host's uplink took to carry it, nothing else moved: a second and a half for
10 MB at 50 Mbit/s, eight at 10.

Since then an agent says it can send pieces (`Offer { parts: true }`), a
relay that takes them says so (`Accepted { parts: true }`), and the blob
goes 32 KB at a time, each piece answered with `Got { received }` and no
more than 128 KB sent past what has been: what else is sent meanwhile waits
behind an eighth of a megabyte at most. The relay keeps the copy when the
last piece is in; until then a guest who asks is given the one before. A new
offer overtakes one part way in. An older agent says nothing of pieces and
is told nothing of them, and an older relay does not read the word: either
way the blob goes whole, as before.

## Downloads

`Fs::Download { path }` asks for a file, a folder, or with `""` everything.
The host answers `Archive { id, path, name, bytes, files }` and sends the
bytes as stream frames on the Fs channel with `id` as their stream, sealed
like everything else on it. The guest acknowledges with
`Received { id, received }` and the host keeps no more than a megabyte
unacknowledged in flight — the relay's queue for a slow guest would otherwise
fill and the guest be cut off. The page acknowledges every 256 KB and at the
end. `DownloadError { path, message }` says why
not. An agent from before downloads ignores the request; the page says so
after a minute without an answer — a minute, because a large folder is read
whole before the host answers at all.

## What a guest asks the host to do to the folder

Since 0.0.9. A guest's page makes a file, renames one, deletes one, uploads
one, searches every file's text, replaces what it found and opens an image —
as the pad's page does — and for each it can only ask: the folder is the
host's. Every request is an `Fs` message with an `id`, and its answer carries
the same one.

| The page sends | The host answers |
|---|---|
| `Make { id, path, dir }` — a new file, empty, or a folder, with the folders on the way | `Done { id, ok, message }` |
| `Rename { id, from, to, replace }` — onto a file that is there only with `replace`; never onto a folder, and a folder never onto anything | `Done`, and to everyone `Moved { from, to }`, so tabs open on it follow |
| `Remove { id, path }` — a file, or a folder and everything in it | `Done` |
| `Put { id, path, bytes, replace }`, then the bytes as stream frames, `id` their stream | `Taking { id }` first, or `Done` saying why not; `Got { id, received }` every 256 KB, and `Done` when it is written |
| `Find { id, query, folder, match_case, whole_word }` | `Found { id, groups, truncated }` |
| `Replace { id, query, match_case, whole_word, replacement, files: [{ path, sum }] }` | `Done`, its message saying how many were made and what was left alone |
| `Bytes { id, path }` — a file to look at | `Sight { id, stream, path, bytes }` and the bytes on `stream`, or `Done` saying why not |

An upload is windowed the way a download is, the other way round: the page
sends no more than a megabyte past the last `Got`, because the relay cuts off
a host whose queue grows past its bound exactly as it does a guest. A file to
look at is at most 5 MB and sent in one go, which is under that bound; the
page asks for one at a time.

A search is literal text on one line, never a pattern of the guest's. A match
is `{ start, end, line, column, before, hit, after }`, the offsets and the
column in UTF-16 units — what the browser's editor counts in — and found by
the same rules as the page's own search (`search-match.ts`), so the two agree
on what a word is. It stops at 5,000 matches, and says so. A replace names
the files and, for each, the SHA-256 of the text the guest was shown a
preview of: the host changes a file only if that is still what it is.

**None of this changed what an older agent is sent.** An agent that does not
know a message drops it (`Channel::Fs`, `_ => {}`), as it always has; the page
would wait for an answer that never comes. So the host says what it can do,
in the roster it already sends: `Presence::Roster { can: ["write", "search",
"bytes"] }`, absent from every agent before 0.0.9. The page offers New file,
Rename, Delete, Upload, a search of contents and a picture only to a host
that has said so, and `PROTOCOL_VERSION` stays 1.

## Versions, because the agent is not ours to deploy

`PROTOCOL_VERSION` in `ajar-proto` is what a build speaks on the content
channels. It is bumped when a change makes an older peer's frames unreadable —
version 1 is the direction byte in the sealed frame's authenticated data.

This exists because of how the failure looks without it. Both ends drop what
they cannot decrypt. The agent says so only at `debug!`; the browser said
nothing at all until 7 October, and now, after three frames that will not open
with none opened before them, says the link's key does not fit — the right
explanation for a mangled link and the wrong one for a version mismatch.
Without the version, a guest joining an agent from the wrong side of that
change got a session that connected, drew a terminal, and silently discarded
every frame in both directions — and would now be told to ask for the link
again, which would not help.

The web client we deploy; **the agent lives on other people's machines** until
they choose to reinstall, so old ones are permanently in the field. That makes
this a normal condition rather than a migration window.

The host sends `protocol` in its `Hello` on every handshake — every reconnect,
for the same reason the lock bit is re-sent: after a relay restart the stored
value has to come from the agent connected now. The relay keeps it on the
session and returns it to each guest as `host_protocol` in `Welcome`. Both are
on the **cleartext control channel**, so the notice survives exactly the
mismatch it reports.

Absent and zero mean different things, and the client distinguishes them:

| `host_protocol` | means | the guest |
|---|---|---|
| missing | a relay from before this field — it cannot tell | joins normally |
| `0` | a current relay reporting an agent from before versioning | is told to ask the host to update, with the command |
| anything else ≠ ours | a genuine mismatch either way | is told which side is behind |

Treating a missing field as "old" would refuse working sessions whenever the
relay lagged a deploy, which is why it is not.

## Refusals have to arrive

`send_error` used to queue a frame on the writer task and then call
`writer.abort()`, killing the task before it could flush. Every refusal —
wrong session, host already taken, session locked — reached the client as a
connection that simply timed out.

The fix is to drop the sender and *await* the writer rather than aborting it,
so the channel drains first. A test joins a session that does not exist and
requires an explanation rather than silence.

This is worth remembering as a shape of bug, not just an incident: a queued
message and an immediate shutdown are a race, and the shutdown usually wins.
