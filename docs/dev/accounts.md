# Accounts and pad links

*Designed 3–4 October 2026 and built on 4 October, all four steps. Decisions
marked "decided" were made by the owner. [As built](#as-built) says where the
build went further than the design, or stopped short of it.*

## What it is

Signing in gives you pads you own. Each has a three-word name — or, for a few,
a name of the owner's own — a dashboard entry, and two kinds of link:
one to view and one to edit. You decide who gets which.

Anonymous pads do not change, and neither does the north star: open the site
and you are typing.

| | Anonymous pad | Account pad |
|---|---|---|
| Made by | Anyone, no sign-in | A signed-in user, from the dashboard or the page |
| Name | Two words and six characters: `rustic-notch-x7k2vm` | Three words: `amber-falcon-river` |
| Who edits | Anyone with the link — **decided**: open, not meant to be safe | You choose |
| Who views | Anyone with the link | You choose |
| Lifetime | 90 days unopened, as now | As long as the account |

## Names

Three words from the EFF large wordlist (7,750 words as vendored in
`words.txt`, which says what was left out): about 39 bits,
against about 22 for the `adjective-noun-1234` a pad nobody owns was given
until 23 December — 24 adjectives, 24 nouns and 9,000 numbers, which whoever
wanted one could go through. The page mints those itself, so that a new pad
waits for nothing, and they are about 39 bits now too, the number having become
six characters of thirty (`mintName` in `pad/src/store.ts`); a pad with an old
name keeps it. The three words are what an account's pad and `POST /api/pads`
get. Minted server-side, checked against every account pad ever
made — deleted ones included, since their names stay retired — and against
every pad in the store now, and immutable once minted. A store that cannot
say whether a name is taken counts it as taken, and minting gives up after 64
tries rather than looping (18 October).

**Or a name of the owner's own, for a few pads** (16 October). New pad,
Start from a zip, Copy a pad and Make a copy ask for one first, and blank is
three words as before. A chosen name:

- follows the pad name rules
- has at least three characters, and a letter
- is free in the account store, deleted pads included, so a name once used
  stays retired
- is free in the pad store, so an open pad's name is never taken from it —
  a save already on its way there included, since 23 December
  (`AppState::claims`)
- has no ajar session open under it, whose room the pad could not have

Whoever is at the address when it is taken came in as an editor, the pad being
nobody's; the relay closes them, and they come back as what they are now.

`pads.chosen` marks them, and `Limits::named` caps the live ones per account:
1 on the free plan, 10 on the paid one. Deleting one frees a place, not its
name — so an account may choose five times that many in 30 days
(`NAMINGS_PER_PLACE`, since 23 December), deleted ones counted: with only the
live ones counted, one account making and deleting could retire the dictionary,
300 words a second, for everyone and for good. The refusal says in how many
days there is room again. `GET /api/my/names/<name>`
answers whether a name could be had, with the same rules and the same words,
so the dialog says so as it is typed (`nameDialog` in ui.ts). Few, because a
short memorable name is worth more to everyone than to the first account to
think of it.

**A name is an address, not a secret.** 39 bits is enough that nobody stumbles
onto a pad, and not enough to keep a pad private against someone guessing at
scale. Privacy comes from codes, below, and the interface says which a link
is.

## Who can do what

**Decided:** each account pad has two settings, set from the dashboard or the
page's share dialog.

| Who can view | Who can edit |
|---|---|
| **Anyone with the link** (default) | **Anyone with an edit link** (default) |
| Only people with a view link | Only you |
| Only you | |

Editing implies viewing, so an edit link always opens the pad. "Only you"
switches every link of that kind off at once, without forgetting them — so
locking a pad and unlocking it later brings the same links back.

The roles, from most to least:

| Role | How you get it | Can |
|---|---|---|
| Owner | Signed in as the owner | Everything, including settings, links and delete |
| Editor | An edit link | Edit, run, add and delete files — live with everyone else |
| Viewer | A view link, or the bare name when viewing is open | Watch live, run, change things locally — see below |
| None | Anything else | Told the pad is private, nothing more |

### Links carry a code after the `#`

```
code.rishwanth.dev/amber-falcon-river                 the bare name
code.rishwanth.dev/amber-falcon-river#Kq3x…           a view or edit link
```

The code is 128 random bits, base64url — 22 characters. The server keeps which
role each code grants; the URL does not say.

**After the `#` because browsers never send it.** It reaches no server log, no
`Referer`, and no link unfurler: Slack and iMessage fetch the URL without it,
so a preview bot only ever gets what the bare name gets.

**The page sends it.** It reads the code from the address bar, then presents
it with every store request (`X-Pad-Code`) and in its relay `hello`. The server
compares SHA-256 hashes — a fast hash is right for a 128-bit random secret.

**The address bar drops it after loading.** People share by copying the
address bar, and an edit link copied that way hands out edit access. The page
keeps the code for that pad in local storage and replaces the URL with the bare
name, so a casual copy gives what the bare name gives. Sharing is explicit
instead: the share dialog has **Copy view link** and **Copy edit link**, and
says what each grants.

**One code per link, many links per pad.** v1 shows one view link and one edit
link, but the data model holds any number, each with a label — "for Priya" — so
revoking one person's access later needs no migration.

### Enforcement is the server's, in two places

The lesson of the read-only fix on 2 October: a rule the client keeps is a
suggestion. Both places a pad can change must check the role.

1. **The store API** (`pad.rs`, behind `/api/pad/{name}`). Reads need viewer
   or better; writes need editor or owner. The owner is recognised by the
   session cookie, everyone else by `X-Pad-Code`. A lookup that fails is
   refused with 503, which the page tries again after; until 18 October it
   read as no row, which is the anonymous pad anyone may edit, so a broken
   database opened every private pad (audit B01).
2. **The relay's peer room** (`ws.rs`, `session.rs`). Before accounts every
   peer was equal, and a browser applied whatever another sent. The `hello` carries the
   code, and the WebSocket upgrade carries the cookie; the relay resolves a role
   and stamps it on the connection. Pad frames are plaintext, so it can read
   the first byte of a doc payload. From a **viewer** it forwards requests for
   state (`DOC_WANT`) and nothing that changes anything: no `DOC_UPDATE`, no
   `moved`. Viewers answer `DOC_NONE` to requests, so a newcomer never takes a
   document from someone who could not have written it. When the lookup
   fails the door refuses with `unavailable`, and an owner's sign-in is asked
   about again as the room takes it in (see [as built](#as-built)).

**Revoking a link or rotating a code** closes everyone in the room but the
owner, as changing a setting does; they rejoin with what they hold now. (The
design had the relay record which link each connection used and close only
those; as built, it does not, and the wider close costs a reconnect.)

## Viewers watch live, and can still run

**Decided:** viewers see edits as they happen.

Running is the whole point of a pad, and it is already harmless: code runs in
the viewer's own tab, in its own sandbox. What a viewer must not do is change
the pad. So a viewer gets **local scratch**:

- They can type, run, and make files. Nothing is saved or sent.
- A banner that does not go away: *Viewing — your changes stay in this tab*.
- **Copy-on-write per file.** Touching a file detaches it from live updates —
  *You're editing your own copy of main.py · Discard my changes* — so their
  edits never fight the owner's. Files they have not touched keep updating.
- Files their commands write are marked as local in the tree.
- Leaving with local changes asks: *3 local changes — save them as your own
  copy?*

### Save as my copy

**Decided** as the only way back for v1. The viewer's current files — the pad
plus their local changes — become a new pad: an account pad if they are signed
in, an anonymous open pad if not. They send that link to whoever they like.
Suggestions and edit requests are later — see
[open points](../open-points.md#designed-not-started).

## Link previews

A chat app that unfurls a link reads the page's tags and runs none of its
script, so the pad's page told it nothing but "pad". Since 16 October, Caddy
sends those fetchers to the relay instead (`@unfurl` in the Caddyfile, picked
by user agent: Slackbot, WhatsApp, Twitterbot, facebookexternalhit, which is
also iMessage's, Discordbot, TelegramBot and others). The relay answers with
Open Graph tags (`unfurl` in main.rs). People get the page as before.

What the card says is decided as if by nobody. No cookie and no link code go
into the access check, so it shows what anyone with the bare link may see,
whoever fetches it:

- **An open pad:** its name, its file count, the first six paths, and the
  first lines of its main file. That is `main.py`, `app.py`, `index.html`
  and so on, or the first small text file, read only if it is 64 KB or less
  (`Store::summary`). Previewing does not touch the pad, so a bot looking at
  a link does not keep it alive.
- **A pad only links may view, or only its owner:** "A private pad", and
  nothing of it. The code that would open it is after the `#`, which a
  browser never sends, so the server could not use it if it wanted to.
- **A deleted pad says so. A free name** is "An empty pad".

The image is a static card, `pad/public/og.png`. Any other fetcher still gets
generic tags from `index.html` itself.

## Signing in

**Decided:** Google and GitHub. No passwords stored, no email sent.

- **Full-page redirects, never popups.** The pad's origin is cross-origin
  isolated, and `Cross-Origin-Opener-Policy: same-origin` severs a popup's
  `window.opener`, so a popup flow cannot report back.
- OAuth with `state` and PKCE, both kept in a short-lived cookie on the
  browser that started the sign-in, so a callback only signs in the browser
  that asked. Google through OIDC; GitHub through an OAuth app. A user is the pair (provider, provider's user id); the email is stored
  for display and to match an operator named in `AJAR_ADMINS`, and two
  providers are two users until linking is built.
- The session is a `__Host-` cookie: `HttpOnly`, `Secure`, `SameSite=Lax`,
  30 days, stored hashed. State-changing requests also need a custom header,
  which a cross-site form cannot send.
- **The cookie counts only from a page of ours** (18 October, audit B02): a
  request with no `Origin` — unless its `Sec-Fetch-Site` names another site,
  as an image's does (23 December) — an `Origin` that is `AJAR_PUBLIC_ORIGIN`
  or one of `AJAR_TRUSTED_ORIGINS`, or `Sec-Fetch-Site: same-origin`
  (`Auth::trusts_cookie_from`). Anything else — `preview.rishwanth.dev` is
  the same site — is answered as nobody, on every HTTP route and at the
  socket's upgrade. With no public origin set, nothing is compared.
- `Cross-Origin-Embedder-Policy: require-corp` blocks cross-origin images, so
  avatars from Google or GitHub need to be served from our origin, or left out.

## Storage

**Recommended: SQLite on the box, WAL mode, replicated continuously to S3 with
Litestream.**

The constraints decide it: one 1.8 GB instance, an AWS account on credits that
close it when spent, and a relay that had no database. SQLite is a file and a
library — no process, little memory, transactions and indexes for the
dashboard — and Litestream turns it into a backup costing cents. Postgres on the
box costs hundreds of megabytes for nothing at this scale; a managed database
spends the credits or adds a dependency; JSON files per account have neither
transactions nor indexes.

Pad contents stay in the file store. The database holds only metadata:

```sql
users     (id, provider, provider_id, email, name, created)
sessions  (token_hash, user_id, created, expires)
pads      (name, owner_id, view, edit, created, opened, bytes, files)
links     (id, pad, role, code_hash, code_sealed, label, created, revoked)
```

`view` is `link | code | owner`, `edit` is `code | owner`.

**Codes are stored twice.** As a hash, for checking. And sealed with a server
key kept outside the database and its backups, so the dashboard can always copy
a link again. Hash-only would mean the only way to share an edit link a second
time is to mint a new one — revoking the first. The cost is that the database
plus that key is every edit link; the key never goes to S3.

## The dashboard

`code.rishwanth.dev/dashboard`, signed in. One row per pad: name, file count,
size, when it was made, chips for the two settings, and Share, Open and Delete;
links and settings are in the share dialog, the same one the pad opens. New pad
is the first button on the page, and Import a zip beside it (Start from a zip on an
empty dashboard) makes the pad and writes the zip's files into it before
opening it — removing the pad again if that write fails, so a failed import
does not leave an empty pad counting against the account's. **Copy a pad** beside
them does the same from a pasted pad link (`parsePadLink` in `access.ts`): it
reads the source through the store with the link's code, or one this browser
already holds, so it copies exactly what this person may view; writes every
file with its encoding into a new pad; and never stores the pasted code. It
is all in the page — no relay change, and the original is only read.

## Limits and lifecycle

- **Per account, by plan** (since 3 November; [operations.md](operations.md#the-storage-limits)):
  free, 10 pads, 100 MiB in all, 1 named, each pad 50 MiB as an anonymous pad is, and 1,500 files
  where an anonymous pad holds 500 (since 9 December); paid, 50 pads, 1 GiB, 10 named, each pad 200 MiB / 2,000
  files. A pad went from 25 MB to 60 MB on 7 October, to 100 MB on 11 October,
  with the account total from 100 MB to 250, and to 200 MB on 29 October; on 3
  November the limits split into a free plan, lower, and a paid one, higher.
  An account is paid when it has paid ([billing.md](billing.md)), or when
  `AJAR_PAID_ACCOUNTS` on the box names it. Every pad together is held to
  4 GB by default, whatever the accounts add up to. The disk has 15 GB free;
  these are the numbers to revisit, not a promise — each is a setting, in
  `deploy/limits.env` ([operations.md](operations.md#the-storage-limits)).
- **No expiry** while the account exists. Deleting a pad deletes its files and
  retires its name for good — unlike anonymous expiry, which frees it.
- **Deleting an account** deletes its pads. A read-only archive is the
  alternative, and costs storage for people who have left.
- **Abuse.** Accounts make it attributable, which means a way to take a pad
  down and to ban an account. Files are still never served as HTML — the rule
  that keeps a pad from becoming a page on this domain.

## What changes in the code

| Where | Change |
|---|---|
| `crates/ajar-relay` | SQLite and its migrations; OAuth routes and sessions; roles in the store API and the peer room; dashboard API |
| `pad/src` | Code handling and URL stripping; the share dialog; the viewer's banner, local scratch and copy-on-write; Save as my copy |
| New page | The dashboard, on the pad's origin |
| `deploy/` | `/auth/*` to the relay; the database and `/etc/ajar/relay.env` in the unit. Litestream not yet |

## Build order

Each step ships on its own.

1. **Accounts.** SQLite, sign-in, sessions, the dashboard listing your pads,
   New pad with a three-word name. Every account pad starts as view-by-link,
   edit-by-link.
2. **Links and roles.** Codes, the share dialog, URL stripping, enforcement in
   the store API and the relay, revoke and rotate.
3. **Viewers.** Live view, local scratch, copy-on-write, Save as my copy.
4. **Settings.** Private viewing, only-me editing, quotas.

## As built

**The relay.** `accounts.rs` (the database), `auth.rs` (sign-in),
`http_accounts.rs` (routes); roles are checked in `read_pad` and `write_pad`
in `main.rs` and at the peer room's door in `ws.rs`. See
[relay.md](relay.md#accounts) and
[security.md](security.md#pads-that-belong-to-an-account).

**The page.** `pad/src/access.ts` holds the code and the account API;
`share.ts` the dialog; `dashboard.ts` the sign-in page, the dashboard and the
private-pad screen; `admin.ts` the operator's page; `zip.ts` zips in and out;
the viewer's behaviour is in `app.ts`. They are built from
one small kit — `ui.ts` (buttons, the provider buttons, modals, a confirm
dialog, toasts, the theme switch), `icons.ts` (inline SVG, since the CSP allows
images only from this origin) and `accounts.css`, which uses only the theme's
tokens, so both themes come for free. (Since 19 November the parts of it a
session's page uses too — buttons, modals, the confirm dialog, toasts, the
icons and their styles — are `packages/workspace-ui`'s `kit.ts`, `icons.ts`
and `kit.css`; `ui.ts` passes them on and keeps the rest.) The dashboard lists pads with chips for
who can view and edit; settings and links live in the share dialog, the same
one the pad opens. **Your pads** sits in the header beside Share, and is hidden
on a phone, where the header has no room.

What the design left open, settled in the build:

- **The schema** is as designed but for `pads.opened`, which is not kept: the
  dashboard shows when a pad was made, its size and file count. A deleted pad
  keeps its row, marked `deleted`, so its name stays retired.
- **Rotating** is *Reset* — a new link, the old ones of that kind revoked, in
  one press. The data model holds any number of links per kind, up to 50 a pad
  (`MAX_LINKS_PER_PAD`); the interface shows one.
- **A link is a view link or an edit link.** Asked for any other role,
  `POST /api/my/pads/<name>/links` is refused with 400 (18 October); it made
  a view link and answered 201, and with `replace` revoked every view link.
- **The plain address is the view link** while anyone with the link can view,
  which is what people expect a bare URL to be. Once viewing needs a view
  link, the dialog hands out the coded one.
- **Changing who may do what reaches people already inside** — and those on
  their way in: a socket is asked about again once the room knows it, and a
  save asks again once its turn to write has come, so nothing lands after a pad
  is deleted or closed to whoever was saving (both since 23 December). The
  relay closes everyone in the room but the owner; they rejoin, the page
  re-reads the pad, and an editor turned viewer gets the banner without a
  reload. A viewer made editor switches in place too — unless they have local changes,
  which would start saving into the pad behind their back: they keep viewing,
  and the banner offers a reload.
- **Copy-on-write starts at the first keystroke.** The document's first local
  update detaches the file: no live document, no more updates for it. A file
  a viewer's command writes, makes or deletes is the same. Discard puts the
  stored copy back and rejoins the live document.
- **Leaving with local changes** gets the browser's own prompt — browsers no
  longer show a page's words there — so the count lives in the banner.
- **Viewers answer `DOC_NONE`** to every request for a document, holding one or
  not: the relay drops anything else they send, and an editor arriving must not
  wait out the deadline for an answer that cannot come.
- **A viewer's document can outlive its editors**, and the next editor starts
  the document again from the stored copy. Two changes make that safe: seeds
  take their client id from their text, and a viewer whose document holds
  updates it cannot place for 1.5 s throws it away and asks again. See
  [pad.md](pad.md#seeding-a-document-is-the-subtle-part).
- **Save as my copy** writes the pad as it stands — live documents ahead of the
  stored copy — with the viewer's files on top, to a new pad of theirs if they
  are signed in and an open pad if not (one at the limit is asked first).
- **Limits** are settings, one a plan, in `deploy/limits.env`
  ([operations.md](operations.md#the-storage-limits)); the quota is charged to
  the owner whoever writes, and `/api/me` reports it for the dashboard.
- **Sign-in stays off until configured.** With no client ids the relay offers
  nothing and the dashboard says so; see
  [operations](operations.md#signing-in) for the apps and the secrets.

**Reviewed on 4 October** by four agents at once — every flow, the visual
design, accessibility, and edge cases — and changed as a result:

- **Work is never dropped when access changes.** An editor whose editing is
  locked before their typing is saved keeps that typing as their own copy —
  whether the lock lands before the save leaves or while it is in flight, the
  order that lost it until 5 October; a command that finishes after the lock
  keeps its files the same way. Anyone
  who loses access entirely — viewing closed, the pad deleted, their session
  ended — with work on the page that exists nowhere else keeps the page, with
  a "No access" banner and Save as my copy. With nothing unsaved, the page
  becomes the private (or deleted) screen as before.
- **Deleted is not private.** The store answers 410 and the room refuses with
  `gone`; the page says the pad was deleted.
- **A link pasted into an open tab takes effect** (the page reopens with it),
  and a link that stopped working — reset, or turned off — is said so once
  and forgotten. Only a code-shaped hash (22 characters) replaces a stored code.
- **A sign-in that does not finish goes back where it started** with a reason
  the page puts into words: cancelled, took too long, started in another tab,
  the provider failed. It used to end on a plain-text 400.
- **Viewers** get "Discard all my changes", which also brings back files a
  command deleted; a promotion held back by local changes takes effect once
  the last one is discarded.
- **Save as my copy** removes the pad it made if the write fails, offers an
  open pad when the account is full (pads or bytes), ignores a second press,
  and the new pad says it is your copy. **It never makes an open copy of an
  account pad without asking**, and a failure to ask who is signed in is an
  error, not a reason to make an open pad — the second review found a
  signed-out owner's private pad could otherwise be copied into one anyone
  could open.
- **An owner signed out under their page** — in another tab, or by expiry —
  is told so, keeps the page and its work, and gets "Sign in again" (a new
  tab). Back on this page and signed in as the owner, what it kept is saved
  into the pad and the page reloads.
- **A new code is on trial** until the server accepts it: if it opens
  nothing and replaced a code that worked, the old one comes back. An anchor
  like `#installation-and-setup` is 22 characters, a code's shape.
- **The dashboard** keeps up with other tabs: a share dialog always reloads its
  pad (it could offer a link reset elsewhere), coming back to the tab checks
  who is signed in and refreshes the list, and a pad deleted elsewhere just
  leaves it.
- **Names** that cannot be pads get a "That isn't a pad address" screen;
  `/login`, `/signup`, `/account` and `/settings` go to the dashboard.
- **Accessibility**: icon-only buttons keep their names on a phone, focus
  returns to the control that was used after every change, the account menu
  is a disclosure rather than a broken menu, toasts are written into live
  regions that exist before they speak, the banner is no longer a live region
  re-read on every file switch, dialogs are labelled by their headings, and
  the light theme's muted text is 5:1.

The server-side findings are in
[security.md](security.md#pads-that-belong-to-an-account): an open redirect
through a tab in the return address, a hosted session squatting an owned
pad's name, parallel writes past the quota, and a stale dialog re-opening
editing.

**The operator's view**, `/admin` (added 4 October): totals of how the pad is
used, built from what the relay already keeps — accounts and sign-ups per day
from the database, pads and when each was last opened or written from the
store (each pad's lease, `touched_ms`), who is in a room right now from the
registry, and
the relay's uptime and memory. Only `AJAR_ADMINS` may open it
(`http_admin.rs` serves the figures, `pad/src/admin.ts` draws them), and to
anyone else it is what it was — not a pad address.

**Usage, counted as it happens** (17 October), for the same page's Use
section: pads opened per day and how many different pads, programs run per day
by language and by Run or typed, and the most people in pads and sessions at
once — per five minutes for the last day, and each day's peak. Until then
nothing was collected for `/admin`; this is the first thing that is, so the
privacy page changed with it (its "Usage counts"). `crates/ajar-relay/src/usage.rs`,
in its own `usage.db` beside `accounts.db` (`--usage-db` to put it elsewhere):

- **Opens** are counted by the relay, from the read a page makes when it
  opens a pad — marked `x-pad-open` (`Store.read`'s `opening`) — once it is
  served. Not every read: a page re-reads after saves elsewhere, reconnects
  and access changes, and those would have been most of the count.
- **Different pads** need to know a pad was seen already today. Today's are
  kept as SHA-256 of the name under a random key made for the day; the
  hashes and the key go at the turn of the hour after the day ends, leaving
  only the count. Nothing names a pad past its day.
- **Runs** come from the page (`pad/src/usage.ts`): `POST /api/usage/run`
  with `{language, via}` from Run and from each typed line whose command is a
  language's (`python`, `node`, `go`, `clang`, `java`…). The relay counts only
  the eight languages and two ways it knows, 60 a minute per address at most,
  and answers 204 either way. It cannot tell a real run from a posted one;
  the limit is what keeps one address from being the chart.
- **People online** is the registry's census every 30 seconds, and again
  whenever `/admin` asks, kept as the most in each five minutes. A five minutes the relay was down has no row,
  and the chart leaves it out rather than drawing nobody.

Kept: the daily counts about thirteen months, the five-minute figures 30
days. The page says when counting began, so an empty chart before it reads
as no counting, not no use.

**Our own checks are not counted** (16 November). The live checks —
`app-check.mjs` and the others run with `PAD_ORIGIN` against production —
open pads, run programs and sit in rooms as people do, every browser a
first visit, and `scripts/usage-history.py` showed them to be much of what
these counts held. Their browsers carry the cookie `ajar_check=1`
(`pad/scripts/check-mark.mjs`), which a browser sends with the page's
requests and its room's socket alike; a script can send `x-ajar-check`
instead (`relay-load.mjs` does). The relay counts no open and no run that
carries either, and its census leaves out a socket that joined with one
(`usage::is_check`, `Registry::uncount`). The check's pads and saves are
real as anyone's: only the counting skips it. Anybody may send the mark,
and all it does is leave them out. Counts from before the 16th still
include the checks.

**Signing out ends what the sign-in gave, in the room too** (4 October).
Owner is the one role a room hands out from a sign-in, and it was decided at
the door: a page that signed out — or another tab of it — went on editing the
room as owner until its socket happened to drop. The room now remembers each
owner connection by its session (the token's hash, as the database keys it),
and `/auth/logout` closes those connections with `closed: signed out`. They
rejoin, the page re-reads the pad, and drops to whatever the bare name or its
link gives. The same person's other sign-ins — another browser, another device
— are left alone.

**An owner's place lasts as long as the sign-in** (18 October, audit B06). The
cookie is read at the socket's upgrade only, so an owner's socket kept its
place after its sign-in expired, and one that signed out between its upgrade
and its hello came in as owner. The room now asks whether the sign-in is live
as it takes an owner in (`Accounts::session_left`), under the lock signing out
closes owners under, and signing out ends the sign-in before it closes them:
a socket on its way in is refused `signed_out`, and knocks again as what it is
without it. When the sign-in runs out the room lets the owner go with
`closed: your sign-in has expired`. A lookup that fails lets nobody in as
owner.

**A sign-in ends when it is replaced or runs out** (23 December). Signing in
again in the same browser writes over its cookie, and the sign-in before it
went on working for the rest of its 30 days with nobody able to end it; now it
ends there. Ones that have run out are deleted hourly (`http_accounts::tidy`).
Signing out that fails answers 500 and leaves the cookie, and the page says
so, where it cleared the cookie and left the sign-in good. No more than eight
sign-ins are finished at once (`FINISHING_AT_ONCE` in `auth.rs`), since each
waits on Google or GitHub on a thread pads are read on: past that, five
seconds' wait and then `?signin=busy`.

**Deleting an account** (4 October), at the foot of the dashboard, behind a
dialog and a typed `delete`: `DELETE /api/me`. In one transaction the person's
row, sessions, and every link of their pads go; their pads are marked deleted
and owned by nobody, so their names stay retired and an old link says the pad
was deleted rather than opening something else. Then the pads' files are
removed and their rooms emptied, as deleting one pad does, in the account's
write turn so no write lands between the rows and the files. What is deleted is written over in the database's file and its log (`secure_delete`,
since 23 December; the bytes stayed until something else needed the room).
Files that could not be removed, of a pad or an account, are tried again
hourly. Signing in again with the same Google or GitHub account starts a new,
empty account. The privacy page points at it, and keeps the email address for
a copy of what is stored, or for someone who can no longer sign in. Since 5 November an
account's payments stay behind it, naming nobody — amount, date and
Razorpay's reference ([billing.md](billing.md)) — and the dialog says paid
days left go with the account.

Not built: Litestream backups (the database is on the box alone), linking a
Google and a GitHub account into one, and any way to take a pad down for
abuse short of the database. All in [open points](../open-points.md).

The checks: `scripts/smoke-accounts.mjs` (the relay, against a stand-in OAuth
provider that checks PKCE) and `pad/scripts/accounts-check.mjs` (three
browsers: owner, editor, viewer), both in `scripts/check.sh`.

## Still open

- **Private pads could be encrypted.** As designed, "only people with a view
  link" is enforced by the server, which can still read the pad. A view code
  that also encrypts would make the server blind, the way ajar's sessions are —
  and needs edit links to carry the key too, and sealed traffic in the room.
- Whether editors see viewers in the presence count.
- **An anonymous pad its maker wants to keep** is copied in, not claimed —
  claiming would take editing away from everyone else: **Copy a pad** on the
  dashboard, with its link. A button for it on the pad itself is still open.
