# Security

What is actually enforced, what merely warns, and the difference between them.
The governing rule: **a claim in an interface must be true.** Saying a cap is
on when it is not is worse than admitting there is none, because the host
makes decisions on what they were told.

## The sandbox

A guest keeps the host's real toolchain — that is the whole point of lending a
machine, and a container would hand them a different one. So the *account* is
restricted rather than the environment replaced.

| | |
|---|---|
| Writes | Confined to the shared folder, temp, and build caches — truncation included, from Linux 6.2. On macOS not to the programs kept among those caches (`~/.rustup/toolchains`, `~/.bun/bin`, `~/.deno/bin`) nor to what tells Gradle and Maven what to run; on Linux those are writable, below |
| Credentials | On macOS a list: ssh, the cloud tools, `~/.gnupg`, `~/.kube`, keychains, browser profiles, the files other tools sign in with, and shell and REPL history (`SECRET_DIRS` and `SECRET_FILES`, `sandbox.rs`), by the name and by where a link of that name leads. On Linux the whole home folder but what is named |
| Environment | Variables that look like credentials, and the ones that lead to key agents and to the host's other programs, are withheld from a guest's shell. The host is told which, by name. What other programs were started with: macOS shows it, Linux does not — below |
| Terminals | A guest's shell has its own, and none of the host's other windows |
| Sockets | On macOS **refused**, but for the guest's own, a database's, and the few the system needs. On Linux **measured**, and the host warned about each one known to be a way out that a guest can reach — see below |
| Other processes | A guest cannot signal anything outside its own terminal, the agent included — on macOS since 23 December, on Linux from 6.12. On macOS nor have one do something for it: `open`, Apple events and the clipboard are refused |
| Everything else | Readable, so compilers and language servers still work |
| Network | Allowed by default. `--no-network` cuts it — Seatbelt on macOS, Landlock `ConnectTcp` on Linux. On a kernel older than 6.7 it **refuses to start** rather than pretend |

Confining writes to the project *alone* was the obvious first design and it is
wrong: it breaks `cargo`, `npm` and everything else that keeps a per-user
cache. A sandbox people switch off protects nobody, so the caches stay
writable and the summary says so rather than leaving it to be discovered.

What that costs is worth being plain about. **A cache is what the host's next
build reads.** A guest who means to can leave something in one — a changed
dependency in `~/.npm`, a compiled object — that the host's own build then
uses, outside any sandbox. On macOS the programs in those folders are out of
reach since 23 December: another `rustc` in `~/.rustup/toolchains` was run by
the host at their next `cargo build`. On Linux they are not, since Landlock
cannot say "all of this folder but that one". Somebody you would not let near
your caches needs a virtual machine, not this.

**It is a sandbox, not a virtual machine.** It stops the ordinary case. It
does not stop someone determined with a kernel bug, and the wording everywhere
reflects that.

### Two mechanisms, and Linux is the stricter one

**The difference has consequences beyond credentials.** Linux withholds the
whole home directory and names what to allow; macOS allows it and names what to
deny. So anything nobody thought to list is hidden from a Linux guest and
visible to a macOS one. Two have surfaced, both now denied: `~/.viminfo`, whose
absence from the list made `vi` fail to quit for guests on any Mac that had used
vim; and shell and REPL history, which holds tokens passed as arguments. Each
was checked on a real Mac before being added, because a tool that cannot read
its own file may complain about it — and both times the tool was *quieter* for
it: vim and zsh read the file, fail to write or lock it in a home they cannot
write, and say so; with no file to read they say nothing.

| | macOS — Seatbelt | Linux — Landlock |
|---|---|---|
| Model | allow everything, then deny | grant nothing, then allow |
| Credentials | a named list is denied | the whole home directory is invisible apart from shell config, what it sources to set up toolchains (`.cargo/env`, `.nvm`, `.pyenv` and the like), and build caches |
| Applied by | wrapping the shell in `sandbox-exec` | re-execing the agent as a launcher that restricts itself, then becomes the shell |

The difference follows from the mechanism. Landlock has no deny rules, so
"everything except `~/.ssh`" is not expressible — which forces granting each
top-level directory *except* the one home lives under, then handing back only
what a shell and a toolchain need.

"What a shell needs" includes what its rc files source. Until 25 September it
did not: every guest shell on an ordinary Rust-and-Node machine opened with
three `Permission denied` lines, for `~/.cargo/env` and nvm, and a host who
installed Node with nvm had no `node` for guests at all. Version managers'
install roots and PATH scripts are handed back read-only; the credentials
beside them — `~/.npmrc` and the rest — are not, and `linux-sandbox.sh` checks
both halves.

Landlock restricts the *calling* process and is inherited across `exec`, so
there is no way to confine a pty's shell from outside it. Hence the launcher:
`ajar __confine <project> net -- /bin/zsh`.

### Which Landlock, and asking the kernel honestly

The launcher targets **ABI 6** (`linux::TARGET`), best effort: an older kernel
gets what it can enforce, and `gaps()` names the rest in the warning list
before the link is printed.

It was ABI 1 until September 2026, and that was a hole rather than a cautious
floor. ABI 1 has no idea truncation exists, so `truncate(2)` — which takes a
path and needs no writable file descriptor — emptied any file the host owned
from a shell that could not write a byte outside the folder. ABI 1 also refused
every cross-directory `rename(2)`, even inside the project, with
`Invalid cross-device link`; `mv` hides that by copying, and tools that rename
atomically do not. And it could not stop a guest `kill`ing the agent, which
ends the session for everyone, or anything else the host runs.

| ABI | Kernel | What it adds here |
|---|---|---|
| 2 | 5.19 | cross-directory renames inside what is writable |
| 3 | 6.2 | truncation refused outside what is writable |
| 4 | 6.7 | `--no-network` |
| 6 | 6.12 | signals and abstract sockets scoped to the guest's own terminal |
| 9 | 7.1 | pathname sockets — **not used yet**, see below |

Scoping has a cost worth knowing: each terminal is its own domain, so `kill` of
a server started in a *different* tab is refused. Stop it from the tab that
started it.

**Probes have to ask with a hard requirement.** The `landlock` crate's default
is best effort, under which an unsupported right is dropped without an error
and `create()` still succeeds. Every capability probe was written that way, so
each one answered "yes" on every kernel: a host on Linux 6.1 who passed
`--no-network` was told "no outbound network" and given a shell that could
reach anything, and a kernel with Landlock switched off reported a sandbox and
then failed to start every terminal. The probes now set
`CompatLevel::HardRequirement`; the launcher itself stays best effort.

### The host's other programs, on macOS (23 December)

Seatbelt's profile begins by allowing everything, and until 23 December it
then denied writes, credentials and two kinds of socket. Everything else a Mac
has for one program to reach another was left as it was, and each was a way
out of the folder for a guest with a shell:

| What a guest could do | What refuses it now |
|---|---|
| Read what the host types in another window, and print what looks like it came from there | Every `/dev/tty…` is refused but the shell's own, whose name is passed to the profile as each terminal starts (`Sandbox::for_tty`) |
| Have a tmux, a kitty, an editor or a podman machine of the host's run a command, outside the sandbox, through its socket | Sockets are refused but for those in the shared folder and in temp; in temp, the ones known by their names, and every one that was there when the session began, a database's aside |
| Stop any program of the host's, the agent included | `signal`, but within the sandbox |
| `open` a file, send an Apple event, read and set the clipboard | `lsopen`, `appleevent-send`, and the pasteboard's name |
| Move the shared folder away and leave a link in its place, which the agent, in no sandbox, then followed | The folder itself, and each cache's, cannot be moved or replaced; what is in it can |
| Read the environment of the host's other programs, where a token exported in a shell is | **Nothing does.** See below |

**On macOS any program can read the environment another was started with, and no
profile found stops it.** `KERN_PROCARGS2` gives any process of the same user the arguments and the
environment of another. Tried on 23 December, against macOS 26: `(deny
sysctl-read)`, whole and by name, `(deny process-info*)`, and a profile that
begins by denying everything and allows files and processes back. Each time the
environment came. The system does keep its own programs from it — a `/bin/zsh`
shows nothing — so what is exposed is what the host started from a shell with
a secret exported: a dev server, an editor. The panel says so before the link.

What ajar can do is not to be one of those programs. Withheld from the shells, the secrets
were still in the agent's own environment; it now starts itself over without
them before anything else (`secrets::leave_behind`), on both systems.

**What this costs a guest.** A program that makes terminals of its own — tmux,
`script`, `expect` — cannot open the one it makes, on either system: the
sandbox is built before that terminal has a name. On macOS it could not before
either, for want of `/dev/ptmx`. And a socket the host's own program opens in
temp after the session began, under a name not in the list, is not refused.

**Linux** had two of these and not the rest. `/dev/pts` was granted whole, and
`/dev` readable: a shell now has its own terminal and seven devices. `/run/user`,
where a desktop keeps podman's sign-in and the X server's cookie, was readable
and is not. Landlock already refuses to show a process outside the sandbox,
its environment among it. Sockets with a path it cannot refuse; next.

Checked by the tests in `sandbox.rs` on a Mac, but for `open`, Apple events and
the clipboard, where the system was asked whether it would allow them and none
was done; and by `linux-sandbox.sh`.

### The environment, and the sockets it points at

The agent runs in the host's own shell, and every pty used to inherit all of
it. `env` was the whole attack: cloud keys, tokens, a database URL with the
password in it, and `SSH_AUTH_SOCK`, which signs as the host without anyone
reading `~/.ssh`. `secrets::withheld_env` now removes anything whose name looks
like a credential, anything in a cloud provider's family, anything naming a key
agent, and any URL carrying a password. It errs wide, because over-matching
costs a guest a variable they can ask for and under-matching hands over a key.

Withholding the *variable* does not hide the *socket*. An ssh agent listens in
a temp directory the guest can list; Docker, gpg and the session bus sit at
well-known paths. On macOS they are refused, since 2 October: the profile denies
`network-outbound` to each by path — launchd's ssh agents by pattern, so a
withheld `SSH_AUTH_SOCK` cannot hide one, and the Docker and gpg sockets by
name — with the network on as well. Verified on a Mac with a real listener at
a launchd-shaped path, against a control socket that must still connect.
Since 23 December the rest are too, as above, and on Linux the agent looks for
the multiplexers', terminals' and editors' as well, and the X server's.
Refusing them on Linux needs Landlock ABI 9 (Linux 7.1). So the agent
**measures** as well as refusing: for each socket that exists it runs
itself through the real sandbox (`__reach`) and tries to connect, and warns
about exactly the ones that answered. `smoke-environment.mjs` checks the
warning against what a guest can actually do, in both directions.

The Landlock launcher answers the probe in its own process after restricting
itself. The first version exec'd the agent binary inside the sandbox instead —
and the binary lives under the home directory, which the sandbox hides, so the
exec failed and every socket read as unreachable. A reassurance produced by the
probe breaking.

### A trap when narrowing grants

Landlock grants for paths that do not exist are **silently dropped**. An
attempt to narrow the sandbox by granting specific cache directories broke
`npx`, because the path did not exist yet at grant time and the rule vanished
without error. Grants are filtered with `|p| p.exists()` and the roots stay
broad for exactly this reason.

### `sandbox-exec` is deprecated

Apple marks it deprecated with no announced replacement. It is still the only
documented way to apply a Seatbelt profile to an arbitrary process, and it is
on the critical path for every macOS host. Linux has no equivalent worry:
Landlock is a stable kernel ABI.

## Resource limits

The sandbox decides which *paths* a guest can touch and has nothing to say
about processes — and a shell is a process factory. Until this existed a guest
could fork-bomb the machine they were lent.

| | |
|---|---|
| Terminals | 12 per session, `--max-terminals` |
| Processes | 512 for guests together, above what the host already runs, enforced at `fork`, `--max-processes` |
| CPU, memory, disk | **Not capped** — and the panel says so |

**512 is headroom, not a total.** `RLIMIT_NPROC` is charged to the user, and
the host's browser and editor are that same user — on Linux every thread
counts. A desktop is past 512 before anyone joins, so a bare `ulimit -u 512`
left guests unable to start a single command, while every test passed on CI
machines running almost nothing. The cap is now set at each terminal's open to
what the host is running (`limits::in_use`, which leaves out the guests' own
process trees so they cannot raise their own ceiling) plus 512. Above the
user's hard limit it falls back to the hard limit, never to no limit — which
was true of the 512 and not of `--max-processes`: a number past the hard limit
was taken, until 23 December, for a shell that can set none.

That last row is deliberate. `RLIMIT_CPU` kills a long build, `RLIMIT_AS`
breaks anything that maps aggressively including `rustc`, and disk is hard to
bound portably. Those are recoverable; a machine that cannot fork is not.

Applied with `ulimit` in a wrapper shell rather than a syscall — no `unsafe`,
and rlimits are inherited across `exec`, so the sandbox wrappers compose with
it rather than fighting it.

### The shell has to be probed, not assumed

`ulimit -u` is not POSIX. bash and zsh have it; **dash does not**, and dash is
`/bin/sh` on Debian and Ubuntu. The wrapper sent its complaint to `/dev/null`
and dash exits 0 anyway, so on every Linux host the cap was silently never
applied — while the panel reported "512 processes". It shipped that way in
v0.0.1.

The shell is now chosen by asking: set the limit, read it back, believe only
the number. A zero exit status proves nothing here, because the failure writes
to stderr and exits 0. When no candidate works the wrapper is dropped and both
the summary and the warning list say processes are uncapped.

The tests missed it for the same reason the code did: they set the limit with
one shell and read it back with `/bin/sh`, which made a real bug look like a
platform quirk.

## End-to-end encryption

The key is generated by the agent, printed in the link's fragment (`#k=…`),
and never sent to a server — browsers do not transmit fragments. Content
channels are sealed with AES-256-GCM and a fresh random nonce per frame.

| Sealed | In the clear |
|---|---|
| Terminal input and output | Session id |
| The file tree, file contents and downloads | Participant ids and roles |
| Document edits and cursors | Joins, leaves, locks, the host going and coming back |
| Who is watching which terminal | Frame sizes and timing |
| **Everyone's name** | The stored copy's size and file count |
| | The host's key and each guest's resume secret, on the way in — kept only as hashes |

Neither secret is the session key. The host's key proves which agent opened a
session and a resume secret which guest was let in; the relay can read nothing
with either.

Names were the last thing the relay could see. They used to ride in the
handshake, because that was where the relay assembled the participant list.
Now the handshake carries no name: a session id, a role, the lock and the
protocol version, and the secrets the relay checks — never reads — to say who
may take the host's place and who may come back into a locked room. A guest
introduces itself on the encrypted channel afterwards. Assembling the roster moved to the
host, which is the only party that can.

A relay operator can see that a session is busy. They cannot see what is in
it — stated that precisely, rather than as "the server sees nothing".

The page will not join on a link without the whole key — 43 characters after
`#k=` — and says the link is incomplete: a narrow terminal used to cut it
short, and the page joined anyway, read nothing and sat on "Loading…" for
good. A key that is whole but not this session's is caught once three frames
have failed to open and none has opened: the page stops and says the key does
not fit. The agent sees the same mistake as a guest who never introduces
themselves, and after five seconds the panel calls them "someone with an
incomplete link".

### The header is authenticated, not just the payload

Sealing the payload alone leaves the nine-byte header in the clear *and
unauthenticated*. A hostile relay could not read a keystroke, but it could
take a sealed frame bound for one terminal and deliver it to another, or
replay it. The plaintext never changes, so nothing detects it.

The header is passed as AES-GCM associated data: still readable, because the
relay has to route on it, but no longer editable without the tag failing.
Routing metadata became something the relay reports rather than chooses.

### The replay window is bounded on purpose

Replay is refused by remembering recent nonces — a **window of 4,096**, not
every nonce ever seen. One `ls -R` is a couple of thousand frames, so
remembering all of them costs tens of megabytes an hour on the host and in
every guest's tab. The trade is explicit: a frame replayed after another 4,096
have arrived is accepted, the same bargain DTLS and IPsec make.

**What the relay could still do, if it meant to**, since it carries every
frame and chooses which arrive:

- **Replay to a page just opened.** The window is each receiver's own and
  starts empty, so a page that has just loaded, or an agent just started, takes
  anything sealed earlier in the session for everyone, or for the number it has
  now been given. The key is made with the agent, so nothing from another
  session opens.
- **Drop.** Nothing counts frames, so one that never comes is not missed: a
  terminal with a line gone looks like one without it.
- **Keep an old copy.** The folder's copy, read while the host is away, is
  whichever the relay chooses to give of those the agent sent. The page says it
  is a saved copy, and not when from.

None of it lets the relay read or write anything of its own, and the edits of
a document converge again when the host's state is next sent whole. Noticing it
would take a count inside what is sealed, for each sender, which every agent and
page would have to know: the wire's version would change. Written down rather
than built.

Counter nonces would remove the window and are the **wrong answer here**: the
session key is shared by the host and every guest, so independent counters
would collide, and a repeated nonce under GCM gives up the authentication key.
Random 96-bit nonces are correct precisely because the key is shared.

### Ordering

WebCrypto is asynchronous and terminal bytes must keep their order, so both
directions run through their own promise chain rather than being awaited
independently. Sealing concurrently would let a later keystroke overtake an
earlier one — a bug that would surface once a week and never reproduce.

## The host's place belongs to the agent that opened the session

The relay authenticates nobody, and until 7 October that included the host.
The only test for the host's place was whether a host socket was connected,
so in the 45 s a dropped host is waited for, anyone who knew the session's
name — every guest, from the link — could claim it with `role: "host"`. The
relay welcomed them as the host coming back; the other guests saw `host_back`;
the impostor held the same key as everyone, so it could send them anything,
sealed and accepted as the host's; and the real agent, reconnecting a moment
later, was told the place was taken and quit. A laptop lid closing was enough
of a window.

Now the agent makes a secret at startup — 256 bits, never shown, never in a
link — and sends it in every `hello` (`host_key`). The relay keeps its hash
from the hello that opened the session and lets only that key back into an
away host's place; anything else is refused with `not_the_host`. A session
opened by an agent from before the key keeps the old behaviour, so older
hosts keep working. What remains: the relay keeps nothing across a restart,
so in the moment after one, whoever claims a session's name first opens it —
the agent, normally, which reconnects at once. Checked by `smoke-hostdrop.mjs`,
which tries the takeover during a real agent's gap.

The key also lets the agent take its place back while the relay still holds
its previous socket open — dead, but not yet noticed. Anyone else asking for a
connected host's place is still refused `host_taken`; a session opened without
a key keeps the old rule, which is that nobody may. The relay also notices on
its own now: it pings every socket every 20 s and treats 60 s of silence as
gone. When a replaced socket finally closes, the relay checks it is still the
host's before marking the host away, so the old socket's end does not undo the
new one.

## Locking, and who it lets back in

Locking promises that nobody new joins and that people already in stay. Until
7 October the second half held only while nobody's connection dropped: every
reconnect was turned away like a stranger's. Now each tab makes a secret —
128 random bits, kept in `sessionStorage`, so a reload keeps it and a new tab
does not — and sends it with every hello. The relay keeps the SHA-256 of each
it has let in, and a locked session admits only those. A kick removes that
guest's. The agent learns each secret inside the sealed introduction and sends
the hashes in every hello, so a relay that has restarted — and knows nobody —
still takes a locked session's own guests back, and a deploy does not empty a
locked session. Leaving is not being kicked: someone whose connection drops,
or who reloads, keeps their place. Someone who has the link but was never let
in is refused, as before.

**A kick is of one connection and the one secret it came with.** A guest in two
tabs is two guests to the relay and on the host's panel, each with a number and
a secret of its own: kick both, or the second stays, in a locked session too.
Until 23 December a guest could give one tab a spare, by telling the agent a
second secret in another `iam`: the agent vouched for both and a kick took back
only the last, so the next time the agent reconnected they were let into the
locked session with the other. The first secret a number says is now its only
one, and a number the relay gives again, after a restart or a session let go, is
known for somebody else from the moment they arrive. Somebody determined can
still open tabs before they are kicked. What puts everyone out is starting
`ajar` again, which makes a new link.

## What a guest can read

Only what the tree shows. The tree leaves out `.git`, dependencies and
anything the ignore files name, but a read asked for by path — `Fs::Read`, and
opening a document — used to check only that the path stayed inside the
folder. So `.git/config`, with a remote's token in its URL, or a gitignored
`.env`, came back to any guest who named them: read-only guests too, who have
no terminal and for whom "a guest can `cat` it anyway" is not true. Reads now
go through `Filter::resolve_shared`, which also refuses a path the tree hides
— as written and where a symlink leads. A guest with a terminal can still
read what the sandbox lets the shell read; that is the terminal's boundary,
not the tree's.

**A path is checked, and then what was checked is opened** (`workspace/open.rs`,
since 23 December). Checked and then opened by name, there is a moment between
the two in which a guest's shell can put a link to anywhere where the file was;
swapped as fast as a shell can, one read in seven was of the file outside. The
file is opened beneath the folder a component at a time, no link followed on
the way, and read from what was opened. It has to be a file: a named pipe,
opened as a file is, waits for someone to write to it, and one read of one — by
a guest, or by the scan before the link — stopped the agent for good.

**A name is what the disk calls it.** On a Mac `.ENV` is `.env` and `.GIT` is
`.git`, and until 23 December a check of the name as typed let a guest read,
write and remove what the tree hides by typing it otherwise. Now the name is
looked up as the disk spells it before it is held to the rules, for the path
and for each folder above it; and a name that is not there yet is refused when
it would become one that is hidden, `.git` in any spelling git itself takes.

Downloads go through the same door. What goes in is the tree's own list, each
file read as any other read is, so a download cannot
reach what a read cannot. A read-only guest may download — it is reading — up
to 100 MB or 20,000 files at a time, which is the whole workspace for most
projects: read-only stops changes, not copies.

A guest may also hold only 16 documents open at once, and the host 256 in
all: each is a file of up to 1 MB in the agent's memory, and nothing stopped
a client opening every file in the folder.

## What a guest's page can change

Until 0.0.9, nothing but the files it had open: the review of 7 October left
making, renaming, deleting and uploading out on purpose — "the shell does all
of it, and a second way to change the host's disk is a second thing to
secure." They are in since 19 November, because the pad's page has them and
the guest's is to have what the pad's has. This is the second thing, and how
it is secured.

**It is the agent acting, not the sandbox.** A guest's shell is confined by
Seatbelt or Landlock; whatever it does, it does inside that. The agent is not
confined at all. So a file made from the page is the agent making a file, on
a guest's word, with the host's whole filesystem in reach. Everything rests
on what `fileops.rs` will and will not do with a path.

- **Nowhere but the folder.** The folder is opened once as a `cap-std`
  directory, and every operation is on a path resolved beneath it — a
  component at a time, by descriptor. A `..`, an absolute path, or a symlink
  that leads out is an error. That holds against the case a check cannot: a
  guest with a shell who swaps a folder for a symlink in the moment between a
  path being checked and being used. Checking with the standard library and
  then using the path would leave that moment open — and the prize is
  writing, or moving a file over, anything the host can write.
- **Nothing the tree hides.** A path is refused when the ignore rules hide
  it — `.git/hooks/pre-commit`, a gitignored `.env`, `node_modules` — as
  written, and when it goes through a link at all, since a link inside the
  folder may lead to what is hidden. This is a check, and a guest with a shell
  can race it; but what they would reach is inside the folder, which their
  shell could reach anyway.
- **Read-only refuses every change**, at the agent, whatever a page sends —
  and, since the same release, a guest's `Pty::Close`, which ended a terminal
  for a guest who could not type in it.
- **Nothing is lost quietly.** A make or an upload never replaces what is
  there unless told to, and the page asks first; a rename never replaces a
  folder, and a folder never replaces anything. A delete has no bin: in a git
  repository the checkpoint taken when the session opened restores what was
  there.
- **Every one is said.** The activity pane has a line for each, with who.

Searching and looking are reading, and go where reading goes: the tree's own
list, each file through the same two gates. A search is literal — the query
is escaped, never compiled as a guest's pattern — over files of up to 1 MB,
and stops at 5,000 matches. A file to look at is at most 5 MB.

What it does not bound: how much a guest writes. An upload is at most 50 MB
and one at a time from each guest, but nothing counts the uploads; a guest
with a shell could always fill the disk with `dd`.

**And a folder goes whole.** What is hidden cannot be named — `app/.env`
is refused — but deleting `app` deletes it, and its `node_modules`, and a
repository's `.git` if `app` is one; moving `app` moves them, and a file
hidden by a rule that names its path (`/app/secrets.yml`) is no longer
hidden under the new name. Both are what `rm -r` and `mv` do in the guest's
shell, which every guest who may change anything has; the other choices —
refusing a folder with anything hidden in it, which on a Mac is any folder
Finder has opened, or leaving a folder standing with only its hidden files
— were worse. The page's dialog says so, and a unit test holds it as
decided. What it costs that a shell's `rm` does not: a click and a
confirmation are easier to do by mistake, and the checkpoint has none of
what git ignores.

Checked by `fileops`' unit tests (each gate taken out fails them),
`scripts/smoke-files.mjs` against a real agent — seven spellings of a path
out of the folder or into what is hidden, for each operation, and read-only
— and `scripts/check-guest-tools.mjs` in a browser.

## What git is told

The agent runs git: once to make the checkpoint, and once on the way out to say
what changed. A repository's `.git/config` can name programs for git to run —
a filesystem monitor, a filter, a hook's folder — and a guest's shell can write
it. So until 23 December a guest who set `core.fsmonitor` had the *agent* run a
program of theirs, outside the sandbox, as the host closed the session.

Git is now run on a folder of the agent's own (`checkpoint.rs`): its objects are
the repository's, and its config, index and attributes are not. No system or
global file is read, no hook, no monitor, no filter, and nothing that looks into
a submodule, which has a config of its own. What the host's config says that
matters here — `core.excludesFile` — is read once, before a guest exists. The
folder is under `~/.local/state/ajar`, or `$XDG_STATE_HOME`, and not in temp,
where it was: a guest's shell is the same user, so in temp no permission keeps
it out, and a link planted at the index's name had the agent write over any file
of the host's. Every run has a limit of a minute.

**Guests can still write `.git/config`, and the host still runs git.** That is
not closed. On the way out the agent names what changed of the files git takes
orders from, before it prints a git command to run, and the command itself turns
off the two that a restore would obey. It cannot do that for the next `git
status`, or for a prompt that shows the branch. Whether a guest should be able
to write there at all is in [open-points.md](../open-points.md).

## The credential scan is a warning, not a boundary

Filenames by convention (`.env`, `*.pem`, `id_rsa`, `.npmrc`) and a
deliberately narrow set of content patterns — private key headers, AWS key
ids, GitHub and Slack tokens. `.env.example` and friends are left alone; they
are the template, not the secret.

Keeping a file out of the tree would stop it being opened by accident, not
read on purpose — a guest has a shell. Claiming otherwise would be worse than
saying nothing, so the warning tracks the posture: with no sandbox available
the line ends "A guest with a terminal can read them; there is no sandbox".

A scanner that cries wolf gets ignored, and being ignored is the only real
failure mode.

## Rate limits

Opening a session needs no account, which is the point and also means a public
relay would accept sessions from anyone until it ran out of memory.

| | |
|---|---|
| Open at once | 8 per address |
| Started per minute | 20 per address |
| Joining a session | 96 at once, 240 per minute — see [below](#what-bounds-an-anonymous-caller) |

Opening is metered tightly and joining generously. Rationing the people a host
invited would be limiting the wrong side, but leaving joins unmetered let one
address hold unlimited sockets, which is why they have their own, much larger
budget.

A host coming back to a session the relay still holds is charged as a join,
not an open: it is not a new session, and counted as one, an agent on a flaky
network hit the open limit in about forty seconds and quit. The agent now
waits out `rate_limited` rather than quitting on it.

The slot is a `Drop` guard rather than a matching `release()` call, because the
handshake has several ways to fail after a slot is taken and every one is a
path where a manual release is easy to forget.

Behind a proxy, every connection is the proxy. `--trust-forwarded-for` reads
`X-Forwarded-For` instead, and should only be on when something you control
sets that header — otherwise any caller can claim any address.

## What the pad does not have

An **anonymous** pad is plaintext on the server, has no locks, and anyone with
the link can change anything. That was decided deliberately as the trade for a
URL anyone can open, and accounts left it alone. Do not read pad code
expecting ajar's guarantees.

## Pads that belong to an account

Built 4 October 2026; the design is [accounts](accounts.md). What holds:

- **Roles are the server's, in both places a pad can change.** The store API
  resolves a role from the session cookie and the `X-Pad-Code` header on every
  read and write. The relay resolves one at the peer room's door from the
  WebSocket upgrade's cookie and the `code` in the hello, refuses `none`, and
  from a viewer forwards only `DOC_WANT` and `DOC_NONE` — no edit, no cursor,
  no `moved`. The client's viewer mode is courtesy; the relay is the rule.
- **A change to who may do what applies to people already inside.** Changing a
  setting or revoking a link closes everyone in the room but the owner, and
  they rejoin as what they now are. Deleting a pad, or the account that owns
  it, closes everyone. Signing out closes every room connection that sign-in
  made owner — the room keeps each by its session's hash — so a signed-out tab
  does not go on editing as owner; until 4 October it did, until its socket
  dropped. Since 18 October a sign-in that runs out lets its owners go the
  same way (B06, below).
- **Codes travel after the `#`**, which browsers never send: no server log,
  `Referer` or link-unfurler sees one. The page moves the code into local
  storage and out of the address bar, so copying the address bar shares the
  bare name.
- **Nothing reusable is stored in the clear.** Session tokens and link codes
  are kept as SHA-256 hashes — right for 128-bit random secrets. Codes are
  also sealed (AES-256-GCM) with `accounts.key`, a file beside the database
  and outside its backups, so the dashboard can show a link again. The
  database and the key together are every edit link. `smoke-accounts.mjs`
  greps the database files for a live token and code.
- **Sign-in is OAuth with PKCE**, full-page redirects, and a return address
  that must be a path on this site, in printable ASCII (`//elsewhere`, full
  URLs, and anything with whitespace or a control character become
  `/dashboard`). The printable rule came from review on 4 October: browsers
  drop tabs and newlines while parsing a URL, so `/<tab>/evil.example` passed
  a check for `//` here and reached the browser as `//evil.example` — an open
  redirect, fixed before anyone used it. The `state` and the PKCE verifier ride in a ten-minute
  `HttpOnly` cookie on the browser that started the sign-in, not in the
  relay's memory, and the callback must match it. That stops login CSRF — a
  callback somebody else started, sent to you, would otherwise sign you into
  their account, and what you made there would be theirs — and leaves nothing
  for strangers to fill by starting sign-ins they never finish. The first
  build kept `state` in a map on the server, which stops neither; found in
  review before it shipped. `smoke-accounts.mjs` plants a callback with a
  stand-in provider that skips PKCE, so the `state` has to stop it alone.
  Calls to the provider time out after 15 s.
- **Cross-site requests carry no session.** The cookie is `__Host-`,
  `HttpOnly`, `Secure`, `SameSite=Lax`: no cross-site fetch or WebSocket
  sends it, and every state-changing account request must also carry
  `X-Ajar: 1`, which a form cannot set. Store writes are `PUT` with JSON,
  which another origin cannot send without a preflight this server never
  answers. A page on the same *site* that is not ours — the preview's — sends
  the cookie too, and since 18 October it speaks for nobody there (B02,
  below).
- **A deleted pad's name is never reused**, and stays closed to everyone —
  including anonymous writers, who would otherwise take it over. It answers
  410, not 403, so a page can say *deleted* rather than *private*.
- **An owned pad's name cannot be taken by a hosted session.** The relay
  refuses a host or guest hello for any name with an accounts row; before,
  anyone who knew the name could open an ajar session under it and keep the
  pad's room shut (its people refused as the wrong shape). Nor the other way
  round, since 23 December: a name a session is open under cannot be taken
  for a pad until it closes.
- **A setting changes alone.** The dashboard sends only the setting that
  changed, and the relay leaves the other as stored. Sending both let a
  dialog holding an old copy re-open editing an owner had just locked.
- **What a viewer can pass on is what their link grants.** The store reports
  the role of the link presented (`Access::link_role`), so an edit link opened while
  editing is locked — a viewer for now — is never offered as the viewer's
  "link" to share.
- **Quotas bound an account**, not just an address: so many pads and so much
  across them, by its plan ([the table](operations.md#the-storage-limits)),
  charged to the owner whoever writes. An edit link cannot be used to
  fill the owner's disk past that. Writes to one account's pads take turns,
  so the room left is read and spent as one step — parallel writes each saw
  the same room and together went past it, until review found it.
- **What was already on its way is asked about again** (23 December). A save
  asked who may write, waited for its account's turn, and wrote: one that
  waited while the pad was deleted went in after it, and its files — of a
  deleted account too — stayed in the store under a name nobody could open.
  It asks again once it has the turn, and deleting a pad, changing its access
  and ending a link hold at once and are answered when no save can follow
  them. In the same way a socket is asked about again once its room knows it;
  somebody in a room by a link revoked at that
  moment used to stay an editor. And whoever is at an address when an account
  takes it for a pad comes in again as what they are there.
- **Names cannot be used up.** A name is never reused, so an account may
  choose only five times its plan's named pads in 30 days, deleted ones
  counted (`NAMINGS_PER_PLACE`).

- **The admin figures are the operator's alone.** `/api/admin/stats` answers
  404 to anyone not in `AJAR_ADMINS` — signed out, or signed in as anyone
  else — in the words a path that names nothing gets. That the route is there
  is no secret, the code being public; what it says is. An admin is matched by
  `provider:id`, or by an email the provider gives: Google's is dropped when
  Google says the address is unverified, since that one could be anyone's.
  An answer that does not say either way keeps it — Google's userinfo always
  says.

What does not hold, yet:

- **Anonymous pads can still be squatted** the same way owned ones could: a
  hosted session opened under an anonymous pad's name holds the name while
  it lasts. Nobody's access is at stake there, only the live room.

- **The server can read every pad**, private ones included. Encrypting
  private pads with the view code is in [open points](../open-points.md).
- **Names are addresses, not secrets.** Three words is about 39 bits —
  enough that nobody stumbles on a pad, not enough against guessing at scale.
  "Only people with a view link" is what makes a pad private.
- **A view link can be passed on** like any link. Reset makes a new one and
  closes the old for everyone using it.

## What bounds an anonymous caller

Added 24 September 2026, after a survey found that the relay had exactly one
limiter and both halves of it were broken. The posture is **cap what kills the
box, not what looks impolite** — every number below is set so ordinary use never
meets it.

| | Limit | Where |
|---|---|---|
| Sessions opened per address | 8 at once, 20/min | `quota.rs` `MAX_OPEN_PER_IP` |
| Sessions **joined** per address | 96 at once, 240/min | `quota.rs` `MAX_JOINS_PER_IP` |
| Every pad together | 4 GB, `--max-store-bytes` | `pad.rs` `MAX_STORE_BYTES` |
| What one address may add to the store | 256 MiB a day on the free plan, 1 GiB on the paid one, growth only ([the table](operations.md#the-storage-limits)) | `quota.rs` `Growth` |
| One pad write, off the wire | 33 MiB; a browser sends a larger write in parts of 24 | `main.rs` `MAX_PAD_HTTP_BODY` |
| Memory one pad save costs | Its request; the files it changes are streamed to disk, an edit from one blob to the next | `pad.rs` `write_within`, `pad/splice.rs` |
| Request bodies being read at once | 66 MiB between them, taken as bytes arrive; 408 after 20 s with nothing, or 10 minutes in all; a 20 s wait for room, then 503 | `main.rs` `PAD_BODY_BUDGET`, `BODY_IDLE`, `BODY_LONGEST` |
| Pad writes parsed and stored at once | 66 MiB of bodies in 1 MiB units — two of the largest, or 66 small — taken once the body is in; a 20 s wait, then 503 | `main.rs` `WRITE_PERMITS`, `PAD_WRITE_WAIT` |
| Changes in one write | 2,000, 1,000 edits in one change and 10,000 in all; 413 | `pad.rs` `MAX_WRITES`, `MAX_EDITS`, `MAX_EDITS_PER_REQUEST` |
| One address's part of those permits | Half, 33: whatever comes from one address, the rest of the box can still save | `main.rs` `ADDRESS_WRITE_PERMITS` |
| Names of pads that do not exist, asked after | 240 different ones a minute per address | `quota.rs` `MAX_ABSENT_PER_WINDOW` |
| A kept run's body | 256 KiB | `main.rs` `MAX_RUN_HTTP_BODY` |
| Memory one pad read costs | A chunk buffer — streamed from the file | `pad.rs` `open_for_read` |
| Pad reads in flight, a version's included | 64 total, 32 per address, no rate limit; a 10 s wait, then 503 | `main.rs` `MAX_CONCURRENT_PAD_READS`, `quota.rs` `MAX_READS_PER_IP` |
| A socket's first frame | 256 KiB, refused unread; no hello in 10 s and it is closed | `ws.rs` `MAX_HELLO_BYTES`, `HELLO_TIMEOUT` |
| A peer that stops reading | Closed by the kernel after 60 s of sent data going unacknowledged (`TCP_USER_TIMEOUT`, Linux), which ends the stream and frees its read slots | `main.rs` `STALLED_PEER` |
| Egress tunnels | 64 total, 8 per address, 32 connections in each; closed after a minute with none | `wisp-server.mjs` `MAX_TUNNELS`, `MAX_STREAMS`, `IDLE_MS` |
| What an egress tunnel may have the box hold | A 1 MiB message; 2 MiB not yet passed on, past which it is closed | `wisp-server.mjs` `maxPayload`, `MAX_UNSENT` |
| Egress tunnels opened | 30 at once per address, then one every two seconds | `deploy/nginx/nginx.conf` `pad_wisp` |
| `/dns-query` | GET/POST only, 4 KB body, 120 at once per address, then two a second | `deploy/nginx/nginx.conf` `pad_dns` |
| Each package of the runtime | 100 fetches at once per address, then one a minute | `deploy/nginx/nginx.conf` `pad_packages` |
| The seven biggest packages, together | 150 at once per address, then one a minute | `deploy/nginx/nginx.conf` `pad_big` |
| Each other file of the page | 100 at once per address, then two a minute; the lists of packages, 300 and ten | `deploy/nginx/nginx.conf` `pad_files`, `pad_lists` |
| Signing in (`/auth/`) | 300 requests at once per address, then one a second | `deploy/nginx/nginx.conf` `pad_auth` |

Three of these need their reasoning kept, because the obvious version is wrong:

**Joins are metered separately and generously.** They used to be exempt
entirely — guests always, and peers whenever the name already existed, which is
every pad after the first visit. One address could hold unlimited sockets, each
with an 8 MiB outbox allowance, uncounted. But a whole office behind one NAT is
an ordinary shape, so the join ceiling is twelve times the open ceiling and the
two budgets cannot spend each other. A `const` assertion in `quota.rs` fails the
build if that relationship is ever lost.

**The address is the rightmost `X-Forwarded-For`, not the leftmost.** A proxy
*appends* the peer it saw, so the last element is the only one it vouched for.
Reading the leftmost made every per-address limit decorative: a caller sending
its own header got that value back, and rotating it bought a fresh bucket per
request. Caddy also replaces the header now rather than appending, so either
half holds alone.

**The body limit and the concurrency limit are one number, not two.** A write
holds its body and the text parsed from it, so 33 MiB × 2 × 2 is 132 MiB against
the unit's `MemoryMax=512M`. It was 51 MiB × 4 while a pad held 25 MiB, and
121 MiB × 2 at 60 — when one request could carry a whole pad, and a 60 MB file
took the relay to 268 MB. Since 11 October a request carries part of a large
write rather than all of it, so the limit no longer follows the pad cap.
Raising either past that bound fails to compile — there is a `const` assertion
on the product (`PAD_BODY_BUDGET`, the two multiplied), because the ceiling
that applied before was the OOM killer.

Until 18 October the permit for a pad write was taken in an extractor, before
the body was pulled off the wire, and held while it arrived — so two uploads
that stopped part-way held up every save (B04, below). Now the body is read
first (`receive` in `main.rs`), taking room in `PAD_BODY_BUDGET` as its bytes
arrive, and the permit is taken once it is in, for storing only.
What bounds the bodies' memory is the budget, not the permits.

**The store allowance counts bytes added, not pads created.** A cap on
creations does not protect a disk: sixty pads an hour at 100 MiB each fills the
ceiling before breakfast. So each address may add 256 MiB a day — five full
pads of the free plan, or tens of thousands of ordinary ones; 1 GiB for an
account that pays — and only growth is charged, so an edit in
place is always free and an address at its limit can still make room. It is
what made a 90-day lease affordable: without it, one address could fill the
store in minutes and keep it full for a season.

**A pad read is streamed, and that is the bound — not the count.** Reads used to
hold the file, the parsed pad and the serialised response at once, and nothing
limited how many ran together: twelve concurrent reads of one 24 MiB pad grew
the relay by 647 MiB, past its own `MemoryMax`, and five OOM kills inside a
minute is systemd giving up on the relay and every session in it. Now the lease
is a row in the store's table, and the response is sent as it is assembled —
the pad's fields, then each file's blob from disk a chunk at a time — so the
same twelve reads grow it by about 1 MiB. A save, since 11 October, reads and
writes only the files it names, where it used to read, parse and rewrite the
whole pad: at 60 MB that was about four times the pad in memory per save, and
enough of them in a row killed the relay ([pad-store.md](pad-store.md)). An
edit to one large file is streamed from its blob to the next rather than
loaded, and the blob it replaces is deleted then rather than ten minutes on:
before, twenty one-character saves in a 60 MB file took the relay to 274 MB
and left 1.3 GB on disk, outside the ceiling's count.

The counts that remain bound descriptors and slow readers, not memory. The
per-address slot and the global permit ride *inside the body stream*, so they are
held until the last byte goes or the client leaves — held by the handler, they
would be released before a byte of the body had moved. Reads are deliberately
not metered by rate: every save in a busy pad sends every other browser to
re-read it, and a classroom behind one address does that thousands of times a
minute.

**A run counted is 60 a minute per address** (`usage.rs`, 17 October).
`POST /api/usage/run` takes anybody's word that a program ran, which it has to:
the run happens in the browser. What it can do is little — add one to a count
named by one of eight languages and two ways, the only words the table can
hold — and the limit keeps one address from drawing the chart. The addresses
are held only for the minute they are counted in, then the whole map is
dropped, so it is never more than the last minute's callers; the quota's
budgets are not used because nothing sweeps them. Opens need no limit of their
own: one is counted per pad read that a page marks as its first, behind the
read's own slot and permit.

### At the edge

The pad's runtime is served by nginx off disk, so the relay never sees the
requests and nothing in it can limit them. Until 25 September nothing did, and
one address could pull files as fast as the instance's network allowed. The
limits are nginx's (`deploy/nginx/nginx.conf`), buckets that refill: so many at
once, then a trickle. The Caddyfile kept for going back has the first three as
they were in November.

**What is limited is bytes, and a count of requests is only a stand-in for
them.** The limit was one until 23 December: 100 fetches of each file at once,
two a minute after. It was right for the 161 files and 80 MB of 25 September.
Then the languages were mirrored, and the same count was of 826 MB of
packages, one of them 286 MB; a client that did not ask for compression got
them raw; and each package's `.br`, `.gz` and `.zst` copy was a file of its
own with an allowance of its own. One address could draw 182 GB in its first
hour, 310 with the copies, and 99 (170) in every hour after — as much as the
box's network carries, and the account's credits in about fourteen hours.
The session page's own files, which the relay sends, had no limit at all.
Four things, each of which alone left it far too high:

- **A package goes out compressed to everybody** (`gzip_static always`), as
  brotli to who asks for it and as gzip to who asks for nothing: 243 MB in
  place of 826. A browser always asks. A script that does not say so gets
  bytes it has to unpack.
- **The copies are not addresses.** `.br`, `.gz` and `.zst` answer 404.
- **The seven biggest are counted together** (`pad_big`): Go, clang, C++, PHP,
  Node, Java and the suggestion model are 216 MB of the 243, and one visitor
  uses one or two of them. `deploy.sh` stops if a package over 15 MB is not
  named there.
- **The session page's files are limited in front of the relay**, as the pad's
  page's are, and the relay is asked for a compressed copy whoever asks.

**What an address needs.** Sixty people behind one, opening a pad in the same
minute and each going on to one more language: 60 of each of the runtime's own
packages and of the page's files, where 100 are allowed, and 120 of the big
ones, where 150 are — the model is one, fetched once somebody types code, and
the language the other. A browser that has been before asks for nothing of
these but the lists of packages, which it checks each time and which have an
allowance of their own (300, then ten a minute). `deploy/nginx/check.sh` has
those sixty, and three hundred returning. A second class in the same hour,
from the same address, finds 60 to 90 of the big ones left; past that a
package comes from Wasmer's CDN instead, slower, except the three that are
only here (Java, C++, the model), which wait.

**What the worst caller gets**, from the files as built on 23 December, all of
it the gzip copy:

| | The first hour | Each hour after |
|---|---:|---:|
| The big seven: 100 of Go (67.9 MB) and 50 of clang (33.8), then 58 of Go | 12.4 GB | 3.9 GB |
| The other packages, 26.3 MB: 100 of each, then 58 | 4.1 GB | 1.5 GB |
| The page's own files, 8.2 MB: 100 of each, then 115 | 1.8 GB | 0.9 GB |
| The lists, 0.15 MB: 300 of each, then 600 | 0.1 GB | 0.1 GB |
| The session site's page, 5.8 MB: 100 of each, then 115 | 1.3 GB | 0.7 GB |
| **Together** | **19.7 GB** | **7.1 GB** |

(A rate of one a minute is 58 an hour to nginx, which counts in thousandths of
a request a second.) So a ninth of what it was at first, and a fourteenth
after; a day of it is 184 GB, about $20 past the free 100 GB. The first hour
is the class of sixty and cannot go lower without turning somebody in it away.
Every allowance is for one address.

**It is not a ceiling on what the box can send.** Many addresses have many
allowances. And two things an address may ask for are not metered in bytes at
all: reads of pads, on purpose (above), and what the egress tunnels carry from
PyPI. What would bound the bill is outside the box — a budget alarm, or a CDN
in front — and is the maintainer's to decide
([open-points.md](../open-points.md), "Waiting on a decision").

**Files are limited per address *and per file*.** A first visit fetches each
file once — measured in the front's own log, service worker included — and a
returning visit fetches none, because they are immutable and cached for a year.
Keyed on the address alone, the same allowance could all be spent on the
largest file. A key needs a file that exists, so a made-up path cannot mint
one, and it is the file's cleaned path, so `//` or `/./` in a URL is the same
file. An IPv6 address counts by its /64 everywhere.

**A refusal is `no-store`.** The runtime's files carry `immutable` and a
year's `max-age`, and a refusal left with those headers would tell the browser
to keep the refusal for a year.

**Cookies too big to read are cleared, not refused** (23 December). A page
somebody runs in a preview is on `preview.rishwanth.dev` and can set cookies
for the whole of `rishwanth.dev`, for a year; past nginx's 32 KB of headers
every site then answered nothing, over HTTP/2 not even an error, until the
visitor found out how to clear them. nginx reads 192 KB now, and past 32 KB of
cookies answers with `Clear-Site-Data: "cookies"` and a line that says to
reload, on all three sites. That heals about forty of the largest cookies; a
browser keeps up to 180 a domain, and a page that sets those still shuts the
sites to that one visitor. What ends it is a preview on a registrable domain
of its own.

**The DNS proxy checks who it is talking to.** nginx does not verify an
upstream's certificate unless it is told to, and was not: `/dns-query` spoke
TLS to whatever answered at the address. It is told since 23 December.

`deploy/nginx/check.sh` drives all of this against a real nginx and the config
that ships, and CI runs it on every push.

### Still unbounded

- **Many addresses.** Every limit here is per address. A caller with a
  thousand addresses has a thousand allowances, and nothing at this layer can
  tell them apart from a thousand visitors.
- **Bytes of a pad read, and of an egress tunnel.** Each is bounded in how
  many run at once and in the memory it costs, and neither in what it sends
  over a day.

## Closed on 18 October, from the audit and the review of 17 October

Each has a test that drives the real router, in `serving_tests.rs` or beside
the code.

- **A lookup that fails grants nothing** (audit B01). The accounts database
  could not be read, and the relay read that as "no row" — an anonymous pad,
  editable by anyone — so a database fault opened every private pad. Every
  such path now refuses: a 503 the page retries, `unavailable` on a socket
  (which the agent waits out, as it does `host_taken`), and a name the store
  cannot vouch for counts as taken.
- **A cookie speaks only from our own pages** (B02). preview.rishwanth.dev is
  the same *site* as the pad, so `SameSite=Lax` let a page somebody ran there
  open a socket to the pad with the owner's cookie and take the owner's place
  in a private room. A cookie now counts only with no `Origin`, our `Origin`
  (`AJAR_PUBLIC_ORIGIN`, `AJAR_TRUSTED_ORIGINS`), or `Sec-Fetch-Site:
  same-origin`, which a page cannot forge; anything else is answered as
  nobody, which is still whatever the pad lets anyone do. An image or a script
  tag sends no `Origin`, wherever it is, and was believed until 23 December;
  the browser's `Sec-Fetch-Site: same-site` or `cross-site` now says no.
- **No CORS at all.** `CorsLayer::permissive` told every origin it could call
  the API; nothing of ours calls it from another origin, so the layer is gone.
- **An `/api/` path that names nothing is a 404**, not the ajar app's page with
  a 200; and **a missing file under `/assets`, `/vendor` or `/packages` is a
  `no-store` 404**, not `index.html` with the year-long `immutable` header a
  browser would keep as that script. **HSTS** on all three sites.
- **A version is read as a pad is** (B03): within the per-address read slot and
  the global read permits, and streamed from its blobs, where it was loaded
  whole outside both.
- **A lapsed pad's history and last run are nobody's** (B11): not readable
  before the sweep, and dropped, not inherited, when a new pad takes the name.
- **A first frame too big to be a hello is refused unread** — 256 KiB, above
  three times the admitted-guest hashes a host's hello can carry.
- **A broadcast is one frame, not one per person** (review M10). Each
  recipient's queue was handed its own copy of every frame, so a room of
  twenty held twenty copies of a megabyte update. Queues now share one
  (`Bytes`); each still counts it against its own 8 MB of falling behind.
- **A link is a view link or an edit link**: asking for `owner` or `none`
  is a 400, where it minted a view link.
- **What a pad stores, it can show.** Names with control characters or
  backslashes, base64 that is not base64, and anything under `.ajar/` or
  `.deps/` or in a `.git` folder are refused by name (review M7: code put
  where nobody sees it and the page runs its own); deleting there still works,
  so old pads can be cleaned. The page checks the same rules before it saves
  (`unstorable` in sync.ts) and never seeds those folders into a sandbox.
- **An upload that stops holds up nobody** (B04). A write took one of the
  two write permits before reading its body, and held it while the body
  arrived, with no deadline, so two uploads that sent their headers and part
  of a body stopped every save. A body is now read first, taking room in a
  66 MiB budget (two whole bodies, the memory bound the permits stood for) as
  its bytes arrive: one that has stopped holds what it sent and no more, and
  is refused with 408 after 20 seconds of nothing or ten minutes in all. The
  permit is taken once the body is in, for parsing and storing; waiting for
  either is bounded at 20 seconds, then 503. A kept run's body is read the
  same way, within 256 KiB. *Still open:* room is taken as bytes arrive, not
  for the declared length — two requests declaring 33 MiB and sending none
  would otherwise hold it all — so someone who uploads nearly two whole
  bodies at speed and then trickles a byte every few seconds can hold the
  budget, and every save behind it, for up to ten minutes at a time, at the
  cost of 66 MiB sent each time. Per-address shares of the budget would raise
  that cost; they are not built, and would not stop many addresses.
- **The access logs keep no codes** (B05). A link's code travels in
  `X-Pad-Code`, which Caddy does not blank as it does `Cookie` and
  `Authorization`, so both sites that answer the pad API logged every coded
  request's code. The logs now delete it, those two, `Set-Cookie`, and on
  those two sites an OAuth callback's `code`. A test that reads the Caddyfile
  that ships checks that every site's log deletes the three request headers;
  all of it was checked once by hand against Caddy 2.11.4, whose logs then
  held none of them. Logs written before the change may still hold codes: see
  [operations](operations.md#what-is-on-disk).
- **An owner is one for as long as the sign-in** (B06). The cookie is read
  at the socket's upgrade only, so an owner's socket kept its place in a
  private room after the sign-in expired, and a socket that signed out
  between its upgrade and its hello came in as owner after signing out had
  closed the rest. The room now asks whether the sign-in is live as it takes
  an owner in, under the lock signing out closes owners under, and signing
  out ends the sign-in before it closes them, so no interleaving leaves one
  in. When the sign-in runs out, the room lets the owner go as signing out
  does. *Still open:* only the owner's role comes from a sign-in, so only it
  is watched; a viewer or editor by link keeps its place until the link is
  revoked, which evicts as it always has.
- **A last run counts against the store's ceiling** (B09). The ceiling
  counted blobs only, so a full store still kept 32 KiB of output for each of
  as many empty pads as anyone made. A run's output, command and path now
  count, kept up by one row's length as runs change, and one past the ceiling
  is refused with 507. Not charged to the owning account, whose quota is its
  files: under 700 KiB for every pad an account may own. *Still open:* the
  databases' own rows — each file's and version's path and hashes, a pad with
  no files at all, SQLite's WAL — are still outside the ceiling, and a pad
  can still be made with `writes: []` at no charge but the per-address
  limits. `--max-store-bytes` should stay well under the disk's free space
  for that reason.
- **A request's changes are counted** (B10). Nothing bounded how many
  changes one request made but its 33 MiB body, and each was compared with
  every one after it while holding a write permit — 8,000 deletions of
  nothing took a second and a half. Now at most 2,000 changes, 1,000 edits to
  a file and 10,000 to a request, kept to one past the cap as they are
  parsed, so a body of millions costs what one at the cap does, and refused
  with 413. Which write of a path is its last is one pass; an edit's splice
  was already linear in its edits.
- **Up is not the same as ready** (B12). `/healthz` answered `ok` from a
  relay whose every pad request was failing. It still does — it is
  liveness — and `/healthz?deep=1` asks both databases for a row of the
  tables every request reads, `ready` or 503 with why. The deploy waits for
  that one. The deploy rsyncs into the live asset directories rather than
  swapping a release in; since 27 December the release before is kept beside it, and
  `deploy.sh ajar-relay --back` serves it again (operations.md, "Going back").
  Since 23 December it does so in an order that a page being loaded survives:
  the scripts first, then the pages that name them, then what is gone.
- **A save that was answered outlasts a power cut** (B07). The store's
  database was `synchronous = NORMAL`, which in WAL mode can lose the last
  commits to a crash of the machine, and nothing synced a blob, or the
  directory it was renamed into, so a commit could name a file whose bytes
  never reached the disk. Now each blob's bytes are synced before its
  rename, its directory after (and the store's, when the directory is new),
  and only then does the row naming it commit, under `synchronous = FULL`.
  A test holds the setting and that nothing is left half-placed; a real
  power cut is not something CI can make, and none was made. The accounts
  and usage databases were already FULL, SQLite's default.
- **A preview page stays its own pad's** (audit DC-10). A navigation in the
  preview with nothing in it to say which pad it was for went to whichever
  pad last loaded a page. So with two previews open, or a page popped out of
  one, a link or a form in one reached the other's server, on the same port,
  and the page could read what came back. A navigation now goes where the page
  it replaces came from, or the step before it. A frame or window a page makes
  is served only when everything of the preview's origin open in the browser
  is one pad's, and otherwise refused. See [networking.md](networking.md#a-small-browser).
- **Only a pad's control page instructs the preview's worker** (DC-11). Every
  preview page is on the worker's origin and knows its session's id, and could
  send `pad-preview:front` for it. That made the page the session's control,
  so it got the session's requests and answers instead of the pad. The worker
  now takes messages only from a framed `/.wasmer/host.html` it did not serve.
  It binds a session to the first such page and attaches a route only for the
  control page that made it. The pad hears `pad-preview:` messages only from
  that page's window, which also stops the page writing rows into its request
  log.

  These two are checked in `preview-check.mjs` rather than `serving_tests.rs`.
  What they do not cover is the browser's own storage: every pad's preview is
  on one origin, so a page in one can read the `localStorage` another left
  there ([networking.md](networking.md#a-small-browser), "What it does not
  do"). `docs/use/pad.md` tells people so, and the fix is a
  [decision](../open-points.md#a-preview-host-for-each-pad).
  A second pad's control page and server stand beside the first, and a page
  in the preview tries the instructions itself.

## Markdown, shown formatted

A Markdown file's Preview (`packages/workspace-ui/src/markdown.ts`, the
pad's until 19 November and a session's page's too since) puts HTML that came from a
pad's text into the pad's own page — the page that holds the viewer's session
cookie, and for an owner, the right to delete. The text is anyone's who can
edit the pad, and an open pad's is anyone's at all. So marked's HTML goes
through DOMPurify (3.4.8, the pad's own dependency, not the copy inside
Monaco) before any of it is a node in the page:

- **Nothing runs.** No `<script>`, no `on*` handlers, no `javascript:` links;
  the CSP (`script-src 'self'`) would stop the first two anyway, and this does
  not lean on it.
- **Nothing submits.** No forms or their controls — the CSP has no
  `form-action`, so a form could post to anywhere. A task list's checkboxes
  stay, disabled.
- **Nothing poses as the pad.** No `style` attribute and no `<style>`, since
  `style-src` allows inline styles; no `class` but a code block's
  `language-…` and the editor's `mtk…` token colours, since the pad's own
  classes (a dialog's backdrop, say) would let a file draw what looks like
  the pad over it; ids and names prefixed `user-content-`, as GitHub does, so
  none can stand in for one of the page's. No SVG or MathML.
- **Nothing reaches out.** The CSP lets no image in from another origin — a
  file could otherwise learn who opened it and when — so those are links, and
  a relative image is the pad's own file as a `data:` URL. Links to other
  sites open in a new tab with `noopener noreferrer`; links to pad files are
  followed by the page, never the browser, which would open a pad of that
  name. No `<map>`, `<area>` or `usemap`, since 23 December: every rule here
  about links looks at `<a>`, and a picture with a map on it took the tab to
  whatever site it named.

user-check's Markdown section keeps all of this: a file with a script, an
`onerror`, a styled `.modal-backdrop` `id="run"`, a `javascript:` link and a
form, and the page left with none of them working.

## HTTP through the browser

Since 15 October a program in a pad can make HTTP requests from the browser
it runs in: `curl`, `wget`, `urllib` and `requests` hand them to the page,
which makes them with fetch ([networking.md](networking.md#http-through-the-page)).
That is new reach, and it lands on whoever runs the program — so on whoever
opens a link somebody else shared and presses Run.

What it can do is what any web page they visit can already do with its own
script, and no more:

- **No credentials.** `credentials: "omit"`, so no cookie, no HTTP auth the
  browser remembers, no client certificate goes with a request. A program can
  send a token it was given; it cannot spend one the visitor holds.
- **Never this site, or the preview's.** Nor `ajar.rishwanth.dev`, which is the
  same relay, nor any of them written with a dot at the end, both of which got
  through until 23 December. Without the cookie a request to our
  API would be anonymous anyway, but there is no reason to let a shared
  program ask it anything from inside somebody's tab. Refused before fetch is
  called (`vet` in `fetch-bridge.ts`), and checked in `check.ts`.
- **CORS stands.** A site that does not let web pages read it is not read, so
  nothing behind somebody's login, and nothing on their network that does not
  answer pages, comes back. No referrer is sent.
- **https only** from the deployed page; plain http is mixed content there
  and refused.
- **localhost is the sandbox.** Since 16 October `localhost`, `127.0.0.1`,
  `0.0.0.0` and `[::1]`, and every other name for the machine the browser is
  on (`isLocal`), are never fetched at all. They go through the preview's
  worker to the folder's own servers, in the same visitor's sandbox
  ([networking.md](networking.md#localhost-is-the-folders-servers)). So a
  program cannot reach the visitor's machine through its loopback, which on a
  page served over plain http, as in development, it could have.

The cost is in the CSP. `connect-src` named the hosts the page itself talks
to; now it is `https:`, because the hosts are whatever a program asks for. A
script injected into the page could therefore send what it found to any https
host, where before it could not reach anywhere unlisted. Nothing renders
untrusted HTML into the pad's origin — what a folder serves is on the preview's
origin for exactly that reason — so this widens what an injection would do, not
whether one is possible.

And it costs this server nothing: the requests leave from each visitor's own
address, so they are not a proxy run by us, and need no allowlist of ours.

## The egress endpoint is the one thing that acts on the internet for a stranger

`wss://code.rishwanth.dev/wisp` takes a request from an anonymous browser and
makes a TCP connection from our address. That is a different shape of risk from
everything else here: the relay only ever talks to its own clients and, for a
sign-in, the provider's fixed endpoints, and the sandbox only ever talks to the
tab, but this reaches outward on somebody else's say-so, and whatever it does
is attributed to our IP.

**It is an allowlist, not a proxy.** `pypi.org` and `files.pythonhosted.org`,
and since 16 October `python-registry.wasmer.app` — Wasmer's index of numpy,
pandas, matplotlib and the like, built for this runtime — port 443, TCP only.
That is the whole internet a pad reaches with a socket; HTTP made by the page
is [above](#http-through-the-browser). The third is a package index
like the first two: it serves wheels to pip, and holds nothing a program could
use to reach anywhere else. The
alternative — an open WISP endpoint — is an open TCP proxy, and the first thing
anyone would know about it is an abuse report or a terminated instance.

Four properties are doing the work, and each is worth keeping:

| | |
|---|---|
| Anchored patterns | `/^pypi\.org$/`, not `/pypi\.org/`. The loose form also matches `pypi.org.example.com`, a host somebody else controls |
| No direct IPs | `allow_direct_ip: false`, so a raw address cannot step around the hostname list |
| No private or link-local | Refused in the filter, and denied again by the unit's `IPAddressDeny=`. **169.254.169.254** hands out this instance's IAM credentials to anything that can make an HTTP request from it, and a server-side proxy talked into fetching it is the worst outcome available here |
| No UDP | pip does not need it, and open UDP is how a proxy becomes an amplification source |

The hostname is checked, then resolved, then the **resolved address** is checked
against the same ranges — so a name that points into private space is refused
rather than followed.

TLS is end to end between the sandbox and PyPI. python does the handshake and
the endpoint relays ciphertext, so it sees hostnames and byte counts and never
content. That is a privacy property and also a limit: it cannot inspect what is
being downloaded, so the allowlist is the only control.

**What bounds it** (`wisp-server.mjs`, and `scripts/check-egress.mjs` holds
each). 32 connections in a tunnel, 8 tunnels open per address and 64 in all; 30
tunnels opened a minute per address, in nginx's config. A message is at most
1 MiB, a tunnel that has sent 2 MiB more than its far side has taken is
closed, and a far side is not read from while the browser is not reading.
Every connection is closed with its tunnel, and a tunnel with none in it is
closed after a minute: the SDK keeps its one open for as long as the page is,
which was 8 idle tabs to an address and 64 to the world, and it opens another
when a program next connects.

Those are this server's own since 23 December. wisp-js counted the streams it
had a record of, and a stream opened under an id already in use, or closed at
once, left the record and kept its socket: 500 of them on one tunnel stayed
open after the tunnel had gone, and it took messages of any size into memory.
It ran as the relay's user besides, and was stopped for good by five crashes
in a minute. It has a user of its own now, made when it starts, that cannot
see the pads, the accounts or the relay's environment, and it is started again
however often it dies (`deploy/ajar-wisp.service`).

What it does not have is a limit on bytes: a tunnel carries no pad and no
account, so there is nothing to attribute a download to beyond its address.

**The DNS proxy is a smaller version of the same thing.** `/dns-query` forwards
to Cloudflare so the sandbox's DoH lookups are same-origin, which keeps them
inside `connect-src 'self'`. It will resolve any name for anyone who asks. It
was accepted because a public resolver is already public, and because it tells
us nothing `/wisp` does not show a moment later — but it is an open forwarder
and should be counted as one.
