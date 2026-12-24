# Open points

*Gone through whole on 8 October 2026; what was added since says when. The
relay, both browser clients and the deploy config were deployed from `5b14947` on 24 September: four of the five hardening
steps, the sandbox and reconnect fixes that reach the browser, streamed pad
reads, freed pad names and the 90-day lease. The fifth step, per-address limits
in a Caddy built with the rate-limit plugin, followed on 25 September. The agent's halves — Landlock ABI
6, the withheld environment, process headroom, reconciling after its own blip —
shipped in v0.0.4 on 25 September. A host still on v0.0.3 has none of them
until it reinstalls. v0.0.5, the same day, lets a guest's shell source the
toolchain setup a host's rc files name — without it every guest terminal on
Linux opened with `Permission denied`.*

*On 2–3 October every item here that code could close was closed — see
[the list at the end](#closed-on-23-october). The agent's share of that shipped
in v0.0.6 on 3 October. Accounts were deployed on 4 October with sign-in
live; what closed then is in [its own list](#closed-on-4-october).*

*On 7 October four reviews of ajar — security, parity with the pad, the
guest's page, and end-to-end flows — closed what is in [that day's
list](#closed-on-7-october); every finding and its check is in
[ajar-review-2026-10-07.md](ajar-review-2026-10-07.md). The relay and the page
were deployed that day, and the agent's share shipped in v0.0.7. A host still
on v0.0.6 or older can have its place taken while it is away, and lets a guest
read by name what the tree hides, until it reinstalls. The same day a pad's
cap went to 60 MB, meant for now; on 11 October it went to 100 MB to stay,
once the store could carry it — [that day's list](#closed-on-11-october) —
and on 29 October to 200 MB, for now.*

*On 8 October a click on a file in the guest's tree stopped being lost to
the folder changing, and fresh containers of fifteen Linux distributions
found what a first install meets — [that day's list](#closed-on-8-october).
The installer's half is live with the relay; the static Linux build and the
agent's half shipped in v0.0.8 the same day.*

*On 11 October the pad store became a file per blob and a save the edit, and a
pad went to 100 MB; every case measured before was run again against the
release before, and two slowdowns found that way were fixed. On 12 October a
pad's runtime stopped needing registry.wasmer.io to start, and two typing
losses on the guest's page were closed — [those days' lists](#closed-on-12-october).
The relay and both pages are live; nothing of it needs an agent release.*

*On 17 October an audit of the pad ([audit-2026-10-17](audit-2026-10-17/README.md))
found faults in saving, isolation and recovery; by 18 October every finding
but two was closed — each, with its commit and what it leaves, is in
[STATUS.md](audit-2026-10-17/STATUS.md). The two are here: nothing is backed
up (B08), and a deploy has no release swap or rollback (the rest of B12). The
agent's share — waiting out a relay that cannot check its accounts — is in no
release yet; v0.0.8 ends the session on it.*

*On 22–23 December the whole repository was read, in nine parts: 240 findings,
each with what became of it, in [review-2026-12-23.md](review-2026-12-23.md).
What is left of them is below. The agent's share, the worst of it among them,
shipped in v0.0.10. A host still on v0.0.9 or older lets a guest who may type run
a program as the host, and on a Mac lets one who may only look read `.env`, until
it installs again.*

Things known to be unfinished, unfixed or undecided. Written down so they stay
visible rather than being rediscovered. Each one says what is actually true,
not what would be nice.

---

## Waiting on a decision

### What a session's numbers leave to be decided

From [ajar-performance.md](dev/ajar-performance.md), "What it does not
cover, and what is left" — each a change of design, not of a timer:

- **A key between two guests crosses four links**, by way of the host. The
  relay could pass a guest's edit straight to the other guests; each frame is
  sealed for the direction it travels, so it is a change to the protocol and
  to what the seal covers.
- **The first terminal waits a round trip for the page to ask for it.** The
  host could open it as the guest joins; every suite that counts terminals
  would have to be told.
- **A megabyte of file is a megabyte on the wire**, since what is sealed
  cannot be compressed after. Compressed before, a megabyte of text is a
  fifth of that.

### A preview host for each pad

Every pad's preview is on `preview.rishwanth.dev`, so what one pad's page keeps
in the browser — `localStorage`, IndexedDB, Cache Storage, a cookie set by its
script — any other pad's page can read, in the browser of whoever opens both
(review of 22 December; [networking.md](dev/networking.md#a-small-browser)).
Nothing of the pad's own origin is reachable that way, and people are told in
the guide.

The fix is an origin for each, `<hash of the pad>.preview.rishwanth.dev`. It
takes a wildcard DNS record and a wildcard certificate, which Let's Encrypt
gives only against a DNS challenge, so the zone at NS1 has to be editable by
certbot; `frame-src` and `connect-src` for the wildcard; and the origin worked
out in the page rather than compiled in. The first preview of each pad would
install the worker again. A domain of its own for previews, rather than a
name under `rishwanth.dev`, would at the same time stop a previewed page
setting cookies for the other two sites. Waiting on the maintainer: whether, and
which of the two.

### Cloudflare in front of the box

Proposed on 5 November ([cloudflare.md](dev/cloudflare.md)): DNS to
Cloudflare, Cloudflare Tunnel into the box and its ports closed, the runtime's
files from Cloudflare's cache, backups to R2. Caddy's side — visitors counted
by `CF-Connecting-IP`, believed from loopback only — is built and changes
nothing until a tunnel runs. Waiting on the maintainer: the Cloudflare
account and moving the domain's DNS; then the certificate route once the
ports close, and whether R2 or B2 holds the backups first.

### A ceiling on what the box can send, and so on the bill

The runtime's files are limited per address so that the worst one address can
draw is 20 GB in its first hour and 7 in each after
([security.md](dev/security.md), "At the edge"; it was 182 and 99). That is as
low as a class of sixty behind one address allows, and it is not a ceiling:
many addresses have many allowances, and neither reads of pads nor what the
egress tunnels bring from PyPI is limited in bytes. The account's credits are
what an attacker would be spending, and when they are gone it closes. What
would bound it is outside the box, and the maintainer's to choose:
- **A budget alarm** in AWS on the credits left, or a CloudWatch alarm on the
  instance's `NetworkOut`, which mails within minutes where billing data lags
  by hours. The second can stop the instance. Free, or nearly.
- **A CDN in front** ([Cloudflare](#cloudflare-in-front-of-the-box), above):
  the packages come from its cache and stop costing anything at all.
- **A daily count of bytes per address** in the relay and the egress server.
  Code, and a number to choose; not written.

### Previews on a domain of their own

`preview.rishwanth.dev` runs whatever somebody's program serves, and it
shares `rishwanth.dev` with the pad and the relay: a page there can set
cookies for all of them. It cannot read or set the sign-in's
([security.md](dev/security.md)), and since 23 December a site whose cookies
have grown too big to read clears them, up to about forty of the largest; a
page that sets the 180 a browser will keep still shuts all three sites to that
one visitor. A preview on another registrable domain ends the whole class. It
costs a domain, its DNS, a certificate, and `AJAR_PREVIEW_ORIGIN` at the
deploy.

### Paying: the Razorpay account, and the terms' promises

Built on 5 November ([billing.md](dev/billing.md)), and off until Razorpay's
keys are on the box: the maintainer's Razorpay account and its KYC, then test
keys and the webhook, one test payment, and live keys once Razorpay has
reviewed the site. `/terms` was drafted with the code, and makes promises that
are the maintainer's to make — a full refund on request within 7 days, the
unused days refunded if pad closes, a paid plan never made smaller during days
paid for, replies within two working days. Read it, and change it before the
keys go in if any of those should not stand. Not built: refunds from our side,
invoices or GST, subscriptions.

### The guest page: one fix without a check

Of 11 October's fixes to typing held for a host that is away, one still has no
check of its own: held typing being handed back when a second blip of the
guest's own lands *during* the hand-back — between the host's answer naming the
document and the document's state arriving. Those are two frames the host sends
back to back; a proxy cannot reliably come between them, so a check would need a
hook in the page. The other two, and the bug left that day, were closed on 12
October.

### Unexplained once, and now able to explain themselves

**`accounts-check` failed twice on CI's Ubuntu runner,** on 8 and 9 October,
at its last step: the owner's other tab, its pad deleted, was refused
`rate_limited` on its way back into the room, and was still backing off when
the 15 s wait ran out. Every browser in the suite is one address, and by then
it has spent much of the relay's joins for the minute. The wait now runs to
the window's length. If it fails past that, the limit is being hit for a
reason other than one suite's volume.

**The guest's editor would not load, twice on CI.** On 11 October `check-guest`
saw "Couldn't load the editor" opening `ro.txt` through a 250 ms lag, once on
Ubuntu and once on macOS; eight runs here did not. The second time no request
had failed, nothing was refused and nothing was thrown — the loader caught the
error and kept nothing of it. It now logs it (`90fc82d`) and the check reports
it, so a recurrence says what the editor's module threw.

**`smoke-editing` failed once.** *Terminal 1 never became ready*, on 24
September, and it has passed every run since. If it recurs, `ready()` now says
what the terminal showed, or that it was never opened; the shell's startup
under load is still the first suspect.

**A first pad visit waited 114 s once.** On 25 September one first visit in
seven took 114 s from Run to output, with the python download done in 2.3 s.
It has not been seen since. The suspect is below.

**A typed command's file never reached the tree, once, live.** On 5 October
`app-check.mjs` against production typed `echo seeded-by-the-room > notes.txt`;
the prompt came back, the status said "saved", and `notes.txt` was not in the
tree 30 s later. The run straight after passed, as has every local run. A
publish waits its turn in the page's write queue, so the likeliest reading is
a store request ahead of it that stalled on the network. Store requests have
had a deadline since 11 October, so a stall now fails and is retried rather
than holding the queue; if it recurs, it was something else.

**A browser whose packages were held back never listed its files, once, live.**
On 24 December, in the one `app-check.mjs` run after a deploy, "and its sandbox,
once that runtime arrives" failed, and the line after it, which reads the same
listing. The rest of the run passed. The step alone, straight after, passed
against production in 84.5 s, and against the build deployed and the one before
it here, three times each. The check holds each package 25 s, and they are asked
for in three rounds, one after another: 75 s of the 120 it waits are its own,
and the SDK has been seen to give up on a package held for 40. A slow download on top is
the likeliest reading, not a proven one: what that terminal showed is in the
check's `note:` lines, printed before the last forty, and only those were kept.
Keep all of its output.

**A runner's browser install hung, once.** On 18 November
`npx playwright install --with-deps webkit`, twenty seconds of a
ninety-second job, sat for over half an hour in run 44410512915 while every
other job passed — the runner's package mirror, as far as can be told from
outside. No job had a time limit, so the run and its deploy would have
waited GitHub's six hours. Each checking job has one now (`ci.yml`), many
times what the job takes: the first set, a few times, cancelled `first-run`
the next morning on a runner that was only slow — nineteen minutes over
twelve image pulls that take two — with every check in the run passing. If
a hang recurs the job fails at its limit and is run again from the Actions
tab.

**A pad page threw "Atomics.wait cannot be called in this context", once.**
On 7 October, on the macOS runner (CI run 37622394950), the second editor
`accounts-check` opens on a pad raised it as a page error; Linux passed the
same commit and the rerun failed elsewhere. `Atomics.wait` on the main thread
is the Wasmer SDK's, so the suspect is its start-up racing the page's first
use of the runtime. Not reproduced locally.

### Still unbounded or unexplained

From the 22-finding review merged as PR #3 — the findings are in
[code-review-2026-09-16.md](code-review-2026-09-16.md) and what was done about
each in [code-review-fixes-2026-09-16.md](code-review-fixes-2026-09-16.md).

**On a busy machine a pipe does not always end, in the runtime itself.**
`browser-check.mjs` hung on one three times on CI: twice on 16 October, on
`cat poem.txt | grep two`, and on 18 November (run 44415000832), on `awk
'{print $1}' poem.txt | head -1`. Reproduced on 22 December in Linux
containers, three with three processors each and three browsers in each: `cat
three | grep c` did not end in 1 of 4, and `sort three | tail -1` in 2 of 9,
with nothing in the console, where a python without a pipe ended 8 times of 8.
It is the same with python saving no modules (4 of 12) and in the version
before that day's changes (3 of 6), so it is not in the pad's code. On the
maintainer's Mac, not loaded like that, it was not seen.

One of them was, on 24 December, after it had stopped CI's `pad` job (run
51360231868): `awk '{print $1}' many.txt | head -1`, on the 100,000 lines of
`check.ts`. Run over and over in headless Chromium on that Mac, the version
then in production and the one about to replace it side by side, it did not end
6 times in about 840 and 5 in about 760, so a loop shows it in about a minute.
The line it prints was right each time, and Ctrl-C ended the shell with it.
`cat`, `grep`, `sed` and `sort` on the same file always ended, and so did `awk`
on a short one: so this one wants our own `awk`
(`pad/scripts/build-awk.mjs`) with much left to write when `head` has closed
the pipe. How it takes that is the first thing to look at, and is not known.

Two other causes that looked the same are closed, both in
[pad.md](dev/pad.md): two pythons saving the same module ("Two pythons at
once"), and bash's stderr, unread until it was full. Next for this one: a
reproduction outside the pad against the Wasmer SDK, to report upstream.

**A pad's shell exits after some 600 commands in a row.** Seen on 24 December
in the measurement above, in both versions: the terminal says "the shell has
exited". Not looked into.

**CI's `pad` job stopped for its whole hour on 02243d6 (22 December), and where
is not known**: a job that GitHub cancels leaves no annotation. Since then
`CI_LIMIT` stops the checks at 40 minutes, with their last lines as the
annotation, and `shell-check.mjs` ends itself after ten, saying at what.

**The guest-counting limits test lost its shell four times, unexplained.**
`a_guests_own_processes_do_not_raise_their_ceiling`, on 25 September, in WSL:
the stand-in guest's shell was missing from `/proc` for the whole five seconds
the test waits, and none of its children outlived it. Every run with
instrumentation added passed. The assertion now says whether the shell had
exited, was running, or could not be waited for — the first version folded the
last into "still running" — so a recurrence explains itself.

**The process cap cannot see tasks outside the agent's pid namespace.** The
kernel charges `RLIMIT_NPROC` to the uid across every pid namespace; `in_use`
reads `/proc`, which shows one. Under WSL about 35 tasks for the same uid are
invisible, and they come out of a guest's 512. Harmless at that size; an agent
run in a container whose uid is also busy outside it would be back to the
original bug.

**Readers that keep asking can still fill the pad's read slots.** A reader that
*stops* is closed by the kernel after a minute now (`TCP_USER_TIMEOUT`), which
frees its slots. Two addresses that open 32 large reads each and re-open them as
they are closed can still keep the 64 busy; that is a rate problem the per-address
limit bounds rather than a stall. A slow uploader no longer holds the two
write permits (four until 7 October): since 18 October a body is read first,
taking room in a 66 MiB budget as it arrives, and is let go after 20 s of
nothing or ten minutes in all (audit B04). One that sends nearly two whole
bodies at speed and then a byte every few seconds can still hold that budget,
and every save behind it, for the ten minutes.

### Guests can write `.git/config`, and the host runs git

A guest's shell can write anything in the shared folder, `.git` with it, and
git runs programs its config and its hooks name. The agent's own git no longer
obeys either (23 December; security.md, "What git is told"), and on the way out
the host is told when one of those files changed. The host's next `git status`,
or a prompt that shows the branch, still obeys them.

**To decide:** whether `.git/config`, `.git/hooks` and the like should be
refused to a guest's shell. Seatbelt can (`deny file-write*` on those names, as
the programs in the caches are refused now); Landlock cannot say "all of the
folder but that". What it would cost is what guests do with git: `git config
user.email`, a remote added, a branch that tracks one (`git push -u` and
`git switch` write there), a hook manager's install.

*Recommended:* refuse `.git/hooks` and `.git/info/attributes` on macOS, which
almost nobody pairing writes, and leave `.git/config` writable with the warning,
since refusing it breaks ordinary branches — and see that the warning is read,
by saying it in the panel as it happens and not only at the end.

### On Linux the sandbox still lets a guest reach key-holding sockets

The environment variables are withheld, but the sockets they named are still
reachable by path on Linux: an ssh agent in a temp directory a guest can list,
the gpg agent and the session bus under `/run/user`, Docker's socket — and a
tmux's or an editor's, which runs what it is told outside the sandbox. The agent
measures each through the real sandbox and warns about every one a guest can
reach, so the host is told. **macOS refuses them since 2 October** — Seatbelt
`network-outbound` denials, verified on a Mac against a real listener.

| | What would refuse them |
|---|---|
| Linux | Landlock ABI 9 (`ResolveUnix`, Linux 7.1). Not reached for until `linux-sandbox.sh` has run on a kernel that has it |

### On a macOS host, a guest can read the environment of other programs

A token exported in the shell that started a dev server is in that server's
environment, and any program of the same user can read it. No Seatbelt rule tried
on 23 December hides it (security.md, "The host's other programs"). The agent no
longer holds such values itself, and the panel says the rest before the link. What
would close it is a guest's shell run as another user, or in a virtual machine;
neither is planned.

### On Linux a guest can change programs the host runs from the caches

`~/.rustup/toolchains`, `~/.bun/bin` and `~/.deno/bin` are inside folders a build
has to write, and Landlock grants a folder whole. macOS refuses them since 23
December.

**To decide:** granting the parts of those folders a build writes, by name,
instead of the folders. A part that is not in the list, or not there yet, is then
a build that fails in a guest's terminal and not in the host's.

### On a macOS host, a guest cannot run `top`

`bash: /usr/bin/top: Operation not permitted`, from a guest's terminal on
GitHub's macOS runner, found by `scripts/check-terminal.mjs` on 25 September.
The Seatbelt profile allows every exec. It is macOS refusing to start, inside
a `sandbox-exec` sandbox, a binary that carries system entitlements — `top`
reads other processes. Other tools of that kind (`ps`, `lsof`) have not been
tried and may do the same. It is the price of the sandbox rather than a rule
of ajar's, and the check leaves `top` out on macOS rather than failing on it.

### Scoped signals refuse `kill` across terminals

Each terminal is its own Landlock domain, so from Linux 6.12 a guest cannot
signal the agent or anything else the host runs — and also cannot `kill` a
server started in a *different* tab. That was the trade taken, and it is one
line (`Scope::Signal`) if it turns out to be the wrong one. Sharing one domain
across terminals would need a single confined parent that spawns every shell.

### git in the pad

Asked for on 30 October, and left for a decision. The registry's
`kilyanni/git` — git 2.52, a minimal static build for WASI — runs in the
sandbox: probed that day in a real browser (`npm run probe --workspace=ajar-pad
-- --only kilyanni/git`), `init`, `add`, `status`, `commit` and `log` all work.
What shipping it would mean, and the two choices it needs:

- **The cost.** Loading it moved 166 MB over the wire in the probe — about 85
  MB of it git's own package, as first measured — so it would be fetched the
  first time a line names `git`, as C, Go and Node are (`toolchains.ts`), never
  on a visit.
- **What it needs set.** `GIT_PAGER=cat`: `git log` alone waits on a pager
  there is none of and exits 79 with nothing printed, which reads as a lost
  commit. An empty template directory (`GIT_TEMPLATE_DIR`), or every `init`
  says "templates not found". And an identity, or a first `commit` is refused
  for want of `user.name`.
- **Where its history lives — the first choice.** The pad never saves `.git`
  (`sync.ts`), and the sandbox is in memory, one per tab: as things stand,
  commits go when the tab does. Three ways: *in this browser*, per pad, so it
  survives a reload for that person and nobody else sees it; *in the pad*,
  shared, against the pad's files and size, and two people committing at once
  can break the repository, which wants a lock the pad does not have; or *not
  kept*, git for one sitting, said in the guide.
- **Remotes — the second.** This build has no HTTPS, and the sandbox reaches
  PyPI alone, so no `clone`, `pull` or `push`. They would be a project of
  their own: a proxy on the relay held to GitHub, a git that speaks HTTPS (or
  a JavaScript one in the page), and a way to give it a token for `push` — and
  a relay that forwards anyone's traffic to GitHub is an abuse question first.

Local git with history kept in this browser was the suggestion; remotes later,
if at all.

### Tools that do not fully work

From `npm run probe --workspace=ajar-pad`, which installs each package and
exercises its capabilities.

| | |
|---|---|
| `lua` | Does not start; even `lua -v` exits 45. The only published build |
| `go` (fetched on first use) | Single files only: Go cannot open a relative path or learn its working directory, so `go.py` hands it absolute ones, and a module (`go mod init`, `go run .`) fails with `getwd: File name too long`. A Go program opening a file by a relative path fails too, and a binary `go build` makes runs once — the second exec is `Exec format error` — so `go run` is the way |
| C++ (`clang++`, `g++`, `c++`, on first use) | Since 18 October clang 22 with wasi-sdk's libc++, a package of our own (`ajar/cxx`): the standard library and exceptions work. What it builds is a WASI program with no threads, and an exit status past a few dozen comes back as 79. Until then it was the registry's clang, on which `<iostream>` did not finish compiling in fifteen minutes and `<vector>` crashed it |
| `repl`, Common Lisp (on first use) | Expressions and the REPL; a file passed to it crashes, exit 11 |
| `java`, `javac` (on first use) | Storing an `Integer` in a `String[]` does not throw `ArrayStoreException`; two exception messages are less detailed than HotSpot's; `Thread.getAllStackTraces` and `jshell` do not exist. The fast javac has no annotation processing or doclint, takes `--release 25` only, and needs a browser with WebAssembly GC and exception references, falling back to the slow one elsewhere. `FilesIO` in the fidelity set hung once in about ten runs on 15 October, not seen since. The patches to Ristretto and teavm-javac are ours alone, not offered upstream |
| `ruby` | `-e` only; a script file exits 1, and `-e "$(cat f.rb)"` prints nothing. Not offered |
| `zig` | `zig version` only; `zig run` and `zig cc` fail with FileNotFound. Not offered |

On 15 September that was the whole list, one line long — `lua`'s; the rows
after it came with the languages tried since 12 October. `sort`, `tail`,
`split`, `stat`, `du`, `sha256sum` and `md5sum` were on it until they became
python shims, along with twenty more commands that had no port at all.

**`find` is a shim as of 15 September**, which closed the last entry above. The
shipped findutils binary had two faults it could not be talked out of: `-exec`
produced nothing because it cannot spawn, and every run exited 1 having done
the work and then failed to restore its working directory. Both were invisible
until something was chained onto a search, at which point a correct result
looked like a failed one. It supports `-name`, `-iname`, `-path`, `-type`,
`-size` (with GNU's round-up), `-empty`, `-maxdepth`, `-mindepth`, `-print`,
`-print0`, `-delete`, `-exec` with both `;` and `+`, and `!` / `-o` / `-a` with
parentheses.

It hides `.ajar/` from a walk — found by running it against live, where `find .
-name '*.py'` listed five files nobody wrote.

**Its `-exec` runs every command since 22 December**, and so do `xargs`, a
script and a program's `subprocess`: what the pad adds is on `PATH` now rather
than an alias ([pad.md](dev/pad.md#commands-that-come-from-python), which has
what else that day's look at the terminal mended). What is left cannot be mended
from the pad, and would be for the runtime: `isatty` true for everything,
arguments and environment passed as lines, no process substitution, `mkfifo` or
job control, `PIPESTATUS` holding only a pipeline's last status, and exit
statuses over 78 becoming 79. To report upstream, with the pipe that does not
end.

**`git` works and needs `--no-pager`.** `git log` alone spawns a pager that
does not exist and exits 79 with no output, which is indistinguishable from a
commit that never happened and was reported that way here before being
diagnosed. Shipping git means setting `GIT_PAGER=cat` in `shell.ts`.

**Fetched the first time they are used, since 12 October:** C (`clang`, with
`gcc` and `cc` as names for it), C++ (`clang++`, `g++` and `c++`, a package
of our own since 18 October), `node`, `npm`
and `pnpm`, `php`, `go`, Common Lisp as `repl`, and Java — `java` and `javac`,
a package of our own — none on a visit, each when a line names it or Run is
pressed on a file it runs. See
[dev/pad.md](dev/pad.md#languages-on-first-use). **Not offered at all:** `gcc`
itself, which does not exist for this sandbox; `git` (85 MB, and it needs
`GIT_PAGER=cat`), which is a tool rather than a language — asked for on 30
October, and waiting on a decision ([git in the pad](#git-in-the-pad)).

---

## How to reach the server

There is no inbound SSH. Port 22 was closed on 14 September; the security
group allows 80 and 443 only.

```sh
ssh ajar-relay                                        # ssh, scp and rsync, tunnelled
aws ssm start-session --target i-0ffebdae47c7b633d     # a shell as ssm-user
```

`~/.ssh/config` points `ajar-relay` at the instance id with an SSM
`ProxyCommand`, so `deploy/deploy.sh` runs unchanged — a full deploy was
verified through the tunnel before the port was closed. `SSH_CONNECTION` on the
far side reads `127.0.0.1`, because the connection is handed to sshd by the
agent rather than arriving from outside.

**If SSM ever fails**, this is reversible from the AWS API without any access to
the instance — which is what made closing the port a small decision rather than
a large one:

```sh
aws ec2 authorize-security-group-ingress --group-id sg-00195dc456fe6c099 \
  --ip-permissions 'IpProtocol=tcp,FromPort=22,ToPort=22,IpRanges=[{CidrIp=<your ip>/32}]' \
  --profile personal --region ap-south-1
```

The `ajar-relay-direct` host in `~/.ssh/config` still points at the address, so
it works again the moment a rule exists. The thing that must not be lost is the
AWS credential itself — `~/.aws/credentials`, profile `personal`.

A deeper break-glass exists and is not set up: `t4g` is Nitro, so EC2 Serial
Console works, but it needs a password on an OS user.

---

## Deliberate gaps in the pad's v0

These are scope, not defects. They are listed because "we chose this" and "we
missed this" look identical a month later.

**Anonymous pads have no owner and no locks.** Everything in one is open to
whoever has the link, and a folder nobody opens or edits for 90 days is deleted
(it was a week, counting only edits, until 25 September). Owned pads — roles,
three-word names, no expiry — came with accounts on 4 October
([dev/accounts.md](dev/accounts.md)), in place of the claim-a-name plan in
[`personal-tier.md`](history/personal-tier.md): an anonymous pad is copied into
an account, never claimed. A lapsed name is free again, so an old link opens an
empty folder or somebody else's newer one; until 24 September it was sealed for
good instead, which turned `/demo` into a permanent 410.

**A process that never exits never syncs.** The folder is published at command
exit, which is a real transaction boundary — it either ran or it did not, and a
half-written file is never shared. The cost is that a dev server's output is
invisible to everyone else. Fine for paste-run-look; wrong for anything
long-running.

**Nothing in a pad is encrypted.** ajar sessions are end-to-end encrypted and
the relay holds no plaintext; pads are stored in the clear, which is the trade
for a URL anyone can open. Decided deliberately —
"for agent it'll be encrypted, but for the personal type, we can let it be
clear and its fine."

**A socket reaches PyPI and nowhere else.** `pip install` works as of 15
September; everything else is refused by the endpoint's allowlist. HTTP goes
further since 15 October — `curl`, `wget`, `urllib` and `requests` are made
by the page's fetch, to sites that let web pages read them. Still open: other
HTTP clients (`httpx`, `aiohttp`, node's `fetch`) keep the socket, a response
is held whole rather than streamed, and full network for one person — a
helper on their own machine that the page reaches at `localhost` — is not
built. The pinned
binary set is still what keeps the network off the critical path — nothing in
the pad needs it to work.

**Ctrl-C does not reach a program whose child is still running.** The runtime
delivers it to the child. The pad ends the shell after a second and a half
and says so, but the program goes on, holding whatever port it had, until the
page is reloaded: nothing on the page can end a process the shell did not
start. Flask's debug mode was the common case, and no longer starts one.

---

## Built, with the parts that are still open

### Pads of up to 200 MB

200 MB since 29 October; what follows was measured at 100.

From the measurements of 11 October ([pad-store.md](dev/pad-store.md#old-against-new-11-october)):

- **A paste over 30 MiB into a file open live is not shared live.** A page
  sends no document message over the relay's limit, and says so; the paste is
  saved, but the other places' documents never get it, and the next save from
  one of them goes whole over it. Nobody pastes 30 MB into a browser editor
  often; refusing the paste, or closing the file's live document first, would
  end it.
- **One large file uploads more slowly than it did in one request** — about
  0.4 s at 58 MB — because each part after the first copies the file so far,
  and a write in parts that fails partway leaves the parts before it in the pad.
- **Switching back to a large file re-reads its line endings.** Binding a
  document scans the whole text for them (`eolOf`): about 30 ms each time at
  20 MB, the largest cost of the switch. Old, and not made worse.

And from the audit of 17 October (B09): **the store's ceiling counts blobs and,
since 18 October, last runs, but not the databases' own rows** — paths,
hashes, versions, SQLite's WAL — and a pad made with no files costs nothing but
the per-address limits. `--max-store-bytes` should stay well under the disk's
free space for that reason.

### Deploys

A deploy, from a laptop or from CI, waits for `/healthz?deep=1` since 18
October (`c060908`): the relay answering, and both its databases. The rest of
the audit's B12 is open: `deploy.sh` rsyncs straight into the live
directories — since 23 December in the order that keeps a page being loaded
whole: its scripts, then the page, then what is gone — it records the commit
as deployed before that check; and there is no release swap and no rollback.

**A deploy cuts whoever is opening a large pad, and the page does not try
again** (17 November). `deploy.sh` restarts the relay on every deploy — one
of scripts and documents alone too, as `796106b` was — and the restart drops
a pad read in flight. The page's open has no second try: `store.read` fails
with "can't reach the server right now — check your connection" (`request`,
`pad/src/store.ts`), `open()` in `app.ts` says it and stops, though the relay
is back in seconds; a save, by contrast, is tried again. Met on production
that day at about 16:27 IST, on a pad of one 47.7 MB file — 49.5 MB to read,
12 s from the office — which is how long an open can sit across a restart.
Two fixes, neither started: the open tried again after a dropped connection,
as saves are; and the relay finishing the reads it has begun before it goes
(axum's graceful shutdown; it has none), or `deploy.sh` leaving the relay
alone when its binary and unit have not changed.

Found the same week and not started either, each written where it belongs:
the suggestion model's 17 MB holding up a typist's other traffic
([performance.md](dev/performance.md), "What the scorecard found"); an office
behind one address meeting `MAX_OPEN_PER_IP = 8`
([scaling.md](dev/scaling.md)); and the Python package's 9.3 MB, the largest
part of a first Run.

### The box's own packages, which nothing here can see

The repository now says what every crate and npm package in production is
and whether one has a published flaw (`scripts/audit.mjs`). It cannot say
that of the box's own system — Node, nginx, OpenSSL, the kernel — and an
agent may not look. Three things are open, each the maintainer's
([dependencies.md](dev/dependencies.md#the-boxs-own-packages) has the one
command that answers the first two):

- **Which Node runs the egress server.** If it is the one the deploy
  installs, it is Ubuntu's 18.19.1 of February 2024, out of its own
  project's support since April 2025 and in a part of Ubuntu's archive that
  gets security fixes only through Ubuntu Pro. Node 24 from NodeSource,
  installed by `deploy.sh`, or `pro attach`, or both.
- **Whether updates are applied, and whether a reboot is owed** for a
  kernel that has been updated on disk and not in memory.
- **Nothing asks on a schedule.** `audit.mjs` is run by hand. A weekly
  workflow that runs it and fails is twenty lines, and would mail the
  maintainer when an advisory lands on something locked; not written,
  because a red run every time somebody publishes an advisory is a thing
  to want before having.

Smaller, and also open: Monaco is two
minors behind in both pages, with no advisory of its own; and Caddy's
`go.mod` has not been audited, because Caddy has not served since 14
November — before going back to it, it should be.

### Being told the sites are down, loudly and at once

Since 10 December a scheduled run on GitHub asks every five minutes and
opens an issue, which is a mail ([dev/operations.md](dev/operations.md),
"When the sites are down"). That is what could be built with what the
project already has. It is not what was asked for in full:

- **It does not phone.** A call or a text at three in the morning is an
  uptime service's business — Better Stack, UptimeRobot, Pingdom — and
  each wants an account in the maintainer's name and a number to ring.
  Pointed at `https://ajar.rishwanth.dev/healthz?deep=1`, expecting
  `ready`, every minute, any of them does it in five minutes of setting
  up. Or inside AWS: a Route 53 health check, a CloudWatch alarm and an
  SNS topic that texts — a few rupees a month, and resources in the
  account, which are not made without being asked for.
- **It is late and may miss.** GitHub runs schedules when it has room.
- **It watches from outside only.** A disk filling, the relay's memory at
  its limit, a certificate that will not renew for a reason the days do
  not show: none of these is seen until it is an outage. The box mails
  nobody.

### What a program still cannot do with a pad

A script or an agent can make a pad, fill it, read it and change it since
9 December ([use/pad-api.md](use/pad-api.md)). Three things it cannot, each
waiting on the maintainer's word rather than on work:

- **Act as an account.** A program is nobody: the pads it makes are
  nobody's — 500 files, 50 MB, 90 days, open to whoever has the name —
  and it reaches a pad somebody owns only with a link's code. A token an
  account makes on its dashboard and a program sends would give it that
  account's pads: 1,500 files, private ones, ones that do not lapse. It is
  a new credential, to be stored hashed, shown once, revoked, and kept out
  of every log; not built without being asked for.
- **Run anything.** A pad's programs run in the browser of whoever opens
  it; the relay has no interpreter and should not grow one. The nearest
  honest thing is the last run a person made (`GET /api/pad/<name>/run`).
- **Take or give a whole pad in one request as a zip.** Many files go in
  as one JSON request and come out as one; a zip either way is the relay
  learning to read and write zips, which today only the page does.

### Nothing builds the container image but a person

The Dockerfile had not made a relay that starts since accounts (mid
October), and nothing said so: the gate checks only that each `COPY` has
its source, and since 23 December that what the relay has built in is copied
([dev/operations.md](dev/operations.md), "Releasing"). It builds
and runs again as of 23 December, tried by hand in podman on an arm64 Mac.
A CI job that builds it and asks the container for `/healthz` is what would
have caught all three of what was wrong; it is a few minutes a run, mostly
the relay's release build, and not written.

### `playwright` is declared in the wrong workspace

`web/package.json` declares it and nothing in `web/` uses it; the root
`scripts/` use it while declaring nothing, and work only because npm workspaces
hoist. `pad/` declares and uses its own.

Left alone deliberately, while fixing it meant regenerating
`package-lock.json` by hand, which on a mac strips every platform binary out
of it. Since 28 November `scripts/relock.mjs` does that safely
([dev/dependencies.md](dev/dependencies.md#changing-what-the-lockfile-holds)),
so it is now only a thing nobody has needed.

### The pad's network

**Built and live as of 15 September.** `pip install` works from a pad, against
our own WISP endpoint at `wss://code.rishwanth.dev/wisp`. The decision about
whose machine carries the traffic was settled by making it an allowlist rather
than a proxy: PyPI on 443 and nothing else, with private and link-local
destinations refused in the software filter and again by the unit's
`IPAddressDeny=`. See [dev/networking.md](dev/networking.md).

What is still open about it:

~~**A multi-dependency install stops the sandbox.**~~ Solved on 28 September
(`2dede1f`): pip's progress bar starts a thread, which this runtime cannot, and
with `PIP_PROGRESS_BAR=off` `pip install requests` finishes in about 6 s —
`user-check.mjs` installs and imports it against the live site.

**AWS through the page, since 15 December** (`boto3`, `aws`;
[networking.md](dev/networking.md#http-through-the-page)). Open about it:
- **S3** needs a CORS rule on each bucket, which most do not have. Only a
  relay, or a helper on the visitor's own machine, would reach the rest.
- **A streamed reply arrives whole**, as every reply through the page does.
- **`pip install … | tail` did not finish** in ten minutes, twice, where the
  same install unpiped took seconds. Seen while building this; cause not
  looked for.


**Nothing limits the bytes.** Connections, open tunnels, new tunnels and what
one may have the box hold are all bounded — 32 per tunnel, 8 open per address,
30 opened a minute, 2 MiB — but not what flows through them. A tunnel carries no pad and no account, so there is
nothing to attribute a download to beyond its address.

**`bind()` under the wisp policy is unmeasured.** The preview works in
production, which is the ingress that matters, but that syscall has not been
run under this policy — the networking table says so rather than guessing.

**The preview, a small browser since 16 October, does not carry three
things** ([networking.md](dev/networking.md#a-small-browser)):
- **WebSockets**, which a service worker never sees, so a dev server's live
  reload never connects.
- **Streamed responses**, Server-Sent Events among them, because the SDK hands
  over each response whole.
- **CORS preflights**, which are not sent: the actual response's headers are
  checked instead.

The first two need the SDK to carry them. The third is a day's work if a
server that answers its preflight differently from its request ever turns up.

**A server killed at Ctrl-C holds its port for about 17 seconds.** That
happens when the interrupt lands mid-`accept()` and the process dies without
closing its socket. The SDK goes on listing the port, and starting the server
again in that time is "Address in use". Servers that poll, Flask and
`http.server` among them, close cleanly. Measured once, on 16 October.

Measured in full in [dev/networking.md](dev/networking.md), including the
undocumented COEP header the preview origin needs and the three wrong answers
it took to get there.

---

### Accounts

Built on 4 October — [dev/accounts.md](dev/accounts.md#as-built). What is
still open in it:

- **Nothing is backed up** (audit B08). Accounts, pads and blobs live on one
  volume.
  The options and the proposal — Litestream and the blobs to Backblaze B2, a
  second nightly copy elsewhere, an alarm and a weekly restore test, the key
  kept apart — are in [durability](dev/durability.md).
- **Google and GitHub are two accounts** for one person until linking is built.
- **No takedown tooling.** Taking a pad down for abuse, or banning an account,
  means editing the database by hand. `/admin` shows the biggest pads and the
  newest accounts but changes nothing.
- **Viewers are counted in the presence dots** like anybody else; whether
  editors should see them apart is undecided.
- **An anonymous pad moves into an account as a copy, from the dashboard.**
  Copy a pad takes its link and makes a pad of theirs with its files — a
  copy, not a claim. There is no button for it on the pad itself yet.
- **Left from the review of 4 October** (the rest was fixed — see
  [accounts](dev/accounts.md#as-built)):
  - An anonymous pad's name can still be held by a hosted session opened
    under it, keeping its live room shut while it lasts (owned pads refuse
    this now). The page says so — **Not live** — and goes live when the
    session ends, but nothing stops the session being opened.
  - Typing that reached the room but not the store when its typist lost
    editing is on everyone else's screen and in no one's save: only the
    typist saves a file, and theirs was refused. The typist keeps it as
    their own copy; the room's copy goes when the room empties, unless the
    owner types in that file. Closing or hiding the tab now saves what is
    waiting first (`6de80ed`); typing is still lost if the connection drops
    mid-typing and the typist was the only one to have typed.
  - Two sign-ins started at once in one browser share the cookie: the first
    to come back is refused as "started elsewhere", and lands where the
    second was going.
  - An owner signed out in another tab keeps their page and its unsaved work,
    but signing in again is a trip away from it; carrying the work across
    that trip (sessionStorage) would let it be saved to the pad itself.

## Designed, not started

**Further on accounts.** Deferred from its v1 on purpose:

- **Suggestions.** A viewer submits their local changes against the version
  they saw; the owner reviews a diff and accepts or rejects. Accepting is a
  three-way merge per file — the CRDT cannot help, because the change was made
  offline. Suggesting should need an account; anonymous suggestions are a spam
  channel.
- **Requesting edit access.** Lighter than suggestions, but it needs somewhere
  to tell the owner: a dashboard inbox, or email.
- **Encrypted private pads,** so that "only people with a view link" is
  something the server cannot read rather than something it enforces.

**Backgrounds for the pad — for review, not built.** Asked for on 15 October:
dark stays the default, and a person can set their own background, or
shuffle through a set of them. Written up here to decide whether it is worth
doing, and in what shape, before any of it is built.

*What there is now.* Three looks — System, Light, Dark — on the round button
at the end of the top bar, one press each. Every colour is a token in
`packages/workspace-ui/src/theme.css` (`--bg`, `--surface`, `--ink`, `--accent`
and the rest), and `theme.ts` gives Monaco and the terminal matching palettes.
Both products share it, so whatever this becomes, ajar's viewer gets too.

*Two ways to read "background", and which to build.*

1. **Palettes**: whole looks, each a set of the tokens plus an editor and a
   terminal palette — say Dark (today's), Light, Midnight, Solarized, Nord,
   Paper, a high-contrast one. "Shuffle" picks another at random; a custom one
   is a background colour and an accent, the rest worked out from them.
   Everything stays legible because every look is made the same way as the
   two that exist, and checked for contrast the same way (the muted grey is
   already chosen for 5:1).
2. **Wallpapers**: a picture or gradient behind the panes, the editor and the
   terminal made see-through. Pretty in a screenshot; worse to read code on,
   since contrast changes along every line. Monaco takes a transparent
   background but then draws its selections and current-line highlight over
   the picture. A custom picture cannot be a link — the pad's CSP allows
   images only from itself — so it would have to be uploaded into browser
   storage, a few MB at most, and would be lost when that is cleared.

The recommendation is **palettes**, with wallpapers left out, or limited to a
faint gradient behind the bars and never behind code.

*Where it would go, without clutter.* Not a new button. The theme button
becomes a small menu: the looks, each shown as a swatch, a Shuffle entry, and
Custom… which opens two colour pickers. Pressing the button itself could keep
stepping to the next look, as it does now.

*Decisions it needs.*

- **Whose it is.** Proposed: the browser's, like the theme, Colours and the
  indent are today. A pad-wide look, set by its owner for everyone who opens it, is a
  second feature — it would be stored with the pad and has to stay legible on
  every device.
- **What Shuffle means.** A new look on every visit is a surprise nobody asked
  for when they come back to work; a new look each time it is pressed is a
  toy. Proposed: only when pressed, and remembered after.
- **How many looks.** Each is about twenty colours for the page, a Monaco
  theme and a terminal palette, and a contrast check. Six is a day's work;
  every one after is an hour, and a promise to keep it looking right as the UI
  changes.

*What it costs.* `THEME_CHOICES` becomes a list of named palettes, `theme.css`
a block per palette (or the tokens set from `theme.ts`), `defineEditorThemes`
one Monaco theme per palette, and the terminal's colours per palette as well.
About two days with the checks: a screenshot of each look in the browser
checks, and a contrast assertion on the tokens. No new dependencies, no change
to the store.

**Code completion by a small model in the browser — for later, not built.**
Asked for on 16 October: grey text ahead of the cursor, as Copilot does,
from a model that runs in the visitor's browser. The code never leaves the
browser, and nothing runs on our server. Written up here to decide the shape
before any of it is built.

*How it would work.*
- **The editor's half.** Monaco has the hook already:
  `languages.registerInlineCompletionsProvider` shows a suggestion as ghost
  text, Tab takes it and Esc drops it, and it passes a cancellation token
  each time the text changes.
- **The ask.** The provider waits for typing to pause, about 300 ms. It then
  sends the text before the cursor and the text after it, a few KB of each,
  and the file's name and language. It cancels the ask if the visitor keeps
  typing.
- **The model's half.** A worker of its own, so the editor never waits on
  it, runs a *fill-in-the-middle* model: one trained to write what goes
  between a prefix and a suffix, not only to continue text. It stops at the
  end of the line, or at the end of a block for a multi-line suggestion.
- **Fit with the pad.** The pad is cross-origin isolated already, which is
  what threaded WebAssembly needs (SharedArrayBuffer), so the runtimes below
  can use every core.

*The model.* Small enough to download once and run on a laptop, and trained
for fill-in-the-middle:
- **Qwen2.5-Coder-0.5B** is the most likely floor for useful quality. It is
  trained with FIM tokens (`<|fim_prefix|>`, `<|fim_suffix|>`,
  `<|fim_middle|>`) and knows the languages the pad runs. Quantized to 4 bits
  it is roughly 300–500 MB, depending on the format.
- **Something smaller,** in the 100–200M range, such as
  `bigcode/tiny_starcoder_py` for Python alone. It would be a tenth of the
  download and noticeably worse.
- **General small models** like SmolLM2 were not trained for FIM, and would
  only continue the text.

The first task is to measure two or three of these on real pads, before
choosing.

*The runtime.* Three that run in a page:
- **transformers.js** (ONNX Runtime Web): WebAssembly with threads, or
  WebGPU where the browser has it. It loads ONNX models.
- **wllama:** llama.cpp compiled to WebAssembly, loading GGUF files, threaded
  with cross-origin isolation.
- **WebLLM** (MLC): WebGPU only, and fastest there, but nothing without it.

The proposal is transformers.js or wllama, using WebGPU when it is there and
WebAssembly when it is not, so every browser that runs the pad gets
completions, if slower.

*What a person would feel.* Not measured yet, and the numbers to measure
first:
- **Reading the context** costs most on the CPU: a second or more for a few
  hundred tokens before the first one comes, on a laptop.
- **Generating** costs little for one line: a few tenths of a second at tens
  of tokens a second.
- **WebGPU** should cut both by several times.

So one line at a time, shown after a pause, is the realistic first version.
Whole functions as you type are not.

*Download, and where from.*
- **Opt-in.** Nobody gets a 400 MB download for opening a pad. A setting
  says how big it is, fetches it with progress, and keeps it in the browser's
  cache storage, so the second visit costs nothing. A way to remove it is
  part of the same setting.
- **Hugging Face's CDN, or ours.** Fetched from Hugging Face's CDN, it costs
  this server nothing. The pad's CSP already allows `https:` for fetches, and
  the CDN sends CORS headers, which require-corp needs. Hugging Face then
  sees each visitor's address downloading it, but no code. Served by us, it
  would need the `pad_files` rate limit extended to it, and it is about
  0.4 GB of egress for each visitor who turns it on. The account runs on
  credits.

*What it costs.* About a week for a first version:
- the worker and the runtime
- the Monaco provider, with debounce and cancellation
- the setting and the download with progress
- caching
- a check that a pause yields a suggestion and Tab takes it, run with a tiny
  model so it is quick

Then measuring on a slow laptop and a phone, and deciding whether phones get
it at all.

*Decisions it needs.*
- **Which model:** measured, as above.
- **Where the weights come from:** Hugging Face's CDN or ours.
- **On or off by default:** proposed off, with the setting saying what it
  costs.
- **What it may read:** the open file alone, or other open files too.
  Context from other files makes it much better, and costs time on every ask.
- **Phones:** on or not.

*Measured on 16 October, in a completion lab built for it and then
abandoned* — the page, the CodeT5-small conversion and its check are in
52113b2, taken out the same day. The ask was a model of 30 MB or less. All runs were on
the CPU, in WebAssembly with 4 threads, on this Mac. Each model answered 24
cursors in mid-line, in Python, JavaScript, Java and C:

| | Download | Right | Right, spacing aside | Median, slowest tenth |
|---|---|---|---|---|
| CodeT5-small, 8-bit | 66 MB | 8 of 24 | 9 | 45 ms, 95 ms |
| CodeT5-small, 4-bit | 60 MB | 6 of 24 | 7 | 159 ms, 320 ms |
| tiny_starcoder_py, 4-bit (164M) | 321 MB | 8 of 24 | 9 | 636 ms, 1.4 s |

Plus the runtime: 4.5 MB on the wire, once for every model.

What that says:
- **Nothing that exists fits 30 MB.** The smallest CodeT5-small files are
  50 MB: 4-bit throughout, one scale per 128 weights. They do not load yet,
  because ONNX Runtime's WebAssembly build has no 4-bit vocabulary lookup.
  Even then, about 30 MB of the 50 is the same vocabulary table three times
  (the encoder, the decoder, and the decoder's output).
- **CodeT5's raw output is spaced oddly.** It writes `load ( f)` and
  `"name" ]`, and so does the original model in PyTorch, unconverted. A
  small tidying pass (`tidy` in the lab's `cases.ts`) turned 3 right
  answers into 8.
- **8-bit beats 4-bit.** It is faster in WebAssembly and slightly better, for
  6 MB more.
- **The yardstick buys little.** It is three times the size and fourteen
  times slower, and no more often right. It is better at Python, worse at
  everything else.

So the existing model to use, if one, is CodeT5-small at 8 bits. Getting
under 30 MB takes work on it: the vocabulary table kept once, or trimmed to
the tokens code uses. Or it takes the model of our own written up above.

**Preview URLs for ajar.** A guest runs `npm run dev` and cannot reach the
thing they started. This was named the most urgent hole in the retrospective,
and again at the end of
[`wasm-in-the-browser.md`](history/wasm-in-the-browser.md), and it is still open. It is
a hole in the loop that already works, it serves the users who are already
here, and it costs a fraction of a new tier.

---

## The one that settles more than the rest

Use it with a colleague, on a real bug, twice.

Everything above is a judgement made without that. Two sessions with somebody
who did not build it would reorder this entire document, and nothing in the
test suite can stand in for them.

---

## A note on how these were found

Almost none came from using the product. They came from reading it, measuring
it, or running it against the deployed site — which is a different thing again,
and the one that keeps paying: `find .` listing five files nobody wrote, a pad
opened from a link coming up empty, and the preview's own origin were all
invisible locally.

The recurring hazard is checks that pass for the wrong reason — forty so far,
plus two that *failed* for the wrong reason and cost more than any of them. The
pattern never changes: whenever the thing under test can produce the passing
evidence by accident, the check proves nothing. Reverting the fix and watching
the check fail is the only habit that has reliably caught them, and it has one
failure mode of its own worth knowing — a revert that does not compile leaves
the previous build in place, and the check then measures the fix it was meant
to be deprived of. See [dev/testing.md](dev/testing.md).

---

## Closed on 23 December

| | |
|---|---|
| The agent's share of 20 and 28 November was on main and in no release: what made a session quicker ([ajar-performance.md](dev/ajar-performance.md)), and a `rustls` past its five advisories ([dependencies.md](dev/dependencies.md#28-november-2026-what-was-found-and-changed)). With it, what the review of 22–23 December found in the agent | v0.0.10 |
| 229 of that review's 240 findings | each in [review-2026-12-23.md](review-2026-12-23.md) |

## Closed on 19 November

| | |
|---|---|
| What a guest's page asks the host to do to the folder — make, rename, delete, upload, search and replace inside files, open an image — was on main and in no release, so no host could be asked: the page offers it only to an `ajar` that says it can ([ajar-parity.md](dev/ajar-parity.md)). With it, the fix for `ajar <folder>` dying at start on a machine with a global gitignore (`4ef2aec`), a read-only guest no longer able to close a terminal, and a relay's `unavailable` waited out rather than ending the session (18 October) | v0.0.9, and checked against production from the release: 0.0.9 as `install.sh` installs it, and 0.0.8 pinned, each joined in a browser ([ajar-parity.md](dev/ajar-parity.md), "Live") |
| The container image did not build the guest's page once the page needed `packages/complete` and the guide: the Dockerfile copied neither | `25ffea7` |
| It did not build at all on arm64 — a Graviton box, an Apple Silicon Mac: `npm ci` stopped at `bufferutil`, an optional native part of `ws` with no prebuilt binary for arm64 and musl, wanting a compiler `node:24-alpine` has not got. Installed without scripts now; nothing the page's build needs is made by one | this commit |
| And built, it did not start: the accounts database's default is `./ajar-accounts.db`, which in the image is `/`, where its user can write nothing — every image since accounts landed. It is in the volume, beside the pads. Built on arm64, started, and joined: this tree's `ajar` sharing a folder through the container, a browser making a file, formatting, searching and previewing in it | this commit |

## Closed on 12 October

| | |
|---|---|
| A pad's runtime could not start without registry.wasmer.io: it asks where each of ten packages is, one after another, on every start, and when one failed — three runs of eight from one network on 2 October — Run never answered. The answers are recorded with the packages and the service worker gives them; `app-check` runs a browser that cannot resolve the registry and presses Run | `5fd244f` |
| The two lists beside the mirrored packages, `manifest.json` and now `registry.json`, were cached for a year as immutable with the packages: a returning browser kept a list naming files a later deploy had removed, and fell back to Wasmer. They revalidate each visit | `5fd244f` |
| A guest typing into a file while the host was away, leaving it and going back before they returned was dropped by the host as a reader of that file on their return: the page closed the document it had parked while the same file was being opened again, the host removed it, and every keystroke after was refused — with the file open and editable on screen. Found and left on 11 October | `d62b567` |
| Typing held back for a file, gone back to while the host was away, was dropped as they returned: on screen, it was handed back as a file being opened again, which sends only what differs from the text held, and kept typing is already in that text. Found writing the check for the guard that ignores a second answer for one file, which has a check now, as does the toast for typing held for a file the host refuses | `337893f` |
| A pipe into `head` could end with the runtime's own `Program recieved termination signal: Broken pipe` and a run of `fatal signal: Aborted` on the terminal, on a slow machine. The shell leaves them out — the abort only after a broken pipe, so a program's own abort is still told | `f68770a` |

## Closed on 11 October

| | |
|---|---|
| Measured against the release before: working out a large write's requests cost up to 385 ms of the page's main thread, now 88; switching back to a 20 MB file was 18 ms slower every time, from counting its bytes in one piece, now counted a line at a time and as fast as before | `f6e92ab` |
| A pad's 60 MB was a stopgap meant to go back to 25. It is 100 MB now, to stay: an address may add 512 MiB a day and an account holds 250 MB. What made a large pad dangerous is gone — see the next three rows — and a request carries at most 24 MiB, so a larger upload, copy or file goes in parts | `adfa6fa` |
| One large file and twenty one-character saves into it: a 60 MB file took the relay to 274 MB of its 512, a 25 MB one before it got it killed, and the saves left 1.3 GB of old copies on disk, outside the ceiling's count. An edit is now streamed from one stored copy to the next, and the one it replaced deleted then: a save adds no memory at 99 MB, and one copy stays | `adfa6fa` |
| A write's body could be 121 MiB, held whole with the text parsed out of it: 268 MB for one 60 MB file. A request is now 33 MiB at most, and glibc's mmap threshold is fixed so the relay gives back what uploads used — 59 MB held after files of 25, 60 and 99 MB, not 261 | `adfa6fa` |
| A text file over 32 MB open in two places stopped reaching the second, and took the first place's whole connection with it: the relay stops reading a socket that sends a frame over its limit rather than closing it, so nothing said so. Possible since pads went to 60 MB. A file over 24 MiB now opens read-only with no live document, and its changes go through the store; no page sends a document message over 30 MiB | `129a79a` |
| Every save rewrote the whole pad: a keystroke in a 60 MB pad cost the relay 130 ms and about four times the pad in memory, and a relay that had saved a few large pads was killed by its own memory limit on the next — every session with it. The store now keeps each file once under its hash, with SQLite listing them, and a save writes only what it changes: 1 ms and flat memory | `4a13fa6` |
| A keystroke in a large file sent the whole file: a 300 KB file's save was 310 KB. A save of a large file is now the edit, against the stored version's hash, and goes whole only if that version has moved on — 165 bytes | `4a13fa6` |
| A host gone in the moment after a guest's own connection came back took the guest's ask for their open file with it, and what they typed while it was out went too: not counted as unsent, so closing the tab asked nothing; replaced on screen by the saved copy; and thrown away when another file was opened. Typing kept for a host that was away went the same way if the guest's own connection blipped before the host was back. CI's Mac found the first on 8 October; `check-guest` now holds the agent's hop so the ask never arrives | `c8bb7b3` |
| Keystrokes handed to a guest's socket in the moments before it was found dead never reached the file, and the host's copy, put back on screen, took them away: the page replayed what was typed since it noticed, and its text then held them already. The replay is now measured from what the host has sent back — it passes every update on to its sender too — and typing that arrived with only its echo lost is not put in twice. `check-guest` stalls a hop one way, dropping bytes with the connection still up | `3352bef` |
| Typing from a guest's outage was replayed at the offset it was typed at: "brave " typed after "hello ", with someone else's "Oh, " put in front meanwhile, made "Oh, hebrave llo world", and a replayed delete could take someone else's text. It now goes where the text around it still is, as the pad's `carryOver` puts it | `ca0a939` |
| An owner signed out under a private pad and back in wrote every file the page had kept back into the pad — the ones not on screen as they were when last shown — over whatever collaborators had done meanwhile. Only files changed here go back now, each rebased onto the pad as it is | `648544c` |
| A command's change from one emoji to another of the same block — 👍 to 🔥 — began between the two halves of the character, and the document put a replacement character in each; the editor's own guard covered only the start | `648544c` |
| Typing in a file while it was being moved went with the old file's document when the move landed | `648544c` |
| A store request the server never answered held the page's write queue for good — every save and publish behind it | `648544c` |
| The pad's own `awk` — and `sort`, `tail` and `box.py` with it — printed `Exception ignored on flushing sys.stdout: BrokenPipeError` after its output when piped into `head` | `fa97ffb` |
| A command that changed a file with typing in it not yet saved — the half-second before a save — lost its change: the page wrote its unsaved files into the sandbox after the command, over what it had done, before reading anything back. Found running the checks for the rest, as a flaky `user-check` | `648544c` |

## Closed on 9 October

| | |
|---|---|
| A save in the moment a file's document was still waiting for the room stored the file as nothing: the waiting document is empty, and the save read it rather than the editor's text. Found by reading, not reproduced — the moment is too short to make happen on purpose | `2462282` |
| A place whose connection dropped while somebody else opened the file came back with a document sharing no history with theirs — the newcomer, unanswered, had seeded from the stored copy — and the merge kept both: the whole file doubled, for everyone. Each side now sees the other's history for what it is; one, by a fixed rule, rejoins with what it typed since they parted | `378f69d` |
| A command in one place that rewrote a file open only in another reached the store and nobody's editor: theirs kept the old text, and their next keystroke saved it back over the command's work, for everyone | `9262712` |
| A new file opened while empty, then written by a command, opened empty — its document had no state, so the command's output went to the store and the model and never into it — and typing in it saved only the typing | `9262712` |
| A guest on Windows typing the first line break into a one-line file put CRLF in the document while a Mac guest's editor held LF — Monaco's default line ending is the operating system's — and every edit after it would land a character off, on the host's disk. Found by reading, and fixed without a check: one needs a Windows browser. The page now gives the editor the document's line ending, and stops editing if the two ever differ in length; `check-guest` covers the host's own guard, which ends a document a tool gives mixed line endings | `9262712` |
| A terminal command finishing in one place took the sandbox's copy of each open file back as the command's work, and put that older text over whatever was typed meanwhile in any place — a character at a time, or a paste | `7b3ec09` |
| Every terminal command dropped the byte-order mark from a file that had one — Excel's "CSV UTF-8" — and published it so | `7b3ec09` |
| A pad file with mixed line endings — a CSV a script wrote part of — put every edit after the first converted line ending a character off between the editor and the shared document: a value pasted into a cell showed right where it was pasted, and with part of the old value beside it everywhere else, and in the saved file | `5f98110` |

## Closed on 8 October

| | |
|---|---|
| A click on a file in the guest's tree did nothing whenever anything in the folder changed between press and release — every change repainted every row — so in a folder a build was writing to, files could hardly be opened | `12b7381` |
| The Linux release ran on three distributions of fifteen tried — it needed glibc 2.39, so not Ubuntu 22.04, Debian 12, RHEL 8 or 9, Amazon Linux or Alpine — and `install.sh` said "installed" anyway. Linux builds are now static, and the installer runs what it installed | `2b584a3`, in v0.0.8 |
| The installer's PATH advice, `~/.profile`, is read by no zsh — every Mac's shell — no fish, and no bash a terminal opens on Linux; a new terminal still said "command not found". It now names the file for the shell in use | `2b584a3` |
| The one-liner pasted into a new terminal, which starts in the home folder, was refused, with advice in terms of `ajar` rather than of the command just pasted | `2b584a3` |
| Without curl the install could not start, where wget was there all along; a minimal image with tar but no gzip failed mid-extract | `2b584a3` |
| Run without a terminal — from a script, with its output in a file — the agent spun a whole core for as long as the session was open | `2b584a3`, in v0.0.8 |
| A relay that could not be reached was said above the banner, where nobody reads, and without why — no certificates, no such host and a refused port read the same | `2b584a3`, in v0.0.8 |

## Closed on 7 October

| | |
|---|---|
| A guest could take the host's place in the 45 s after the host's socket dropped — welcomed as the host coming back, able to send the others anything — and the real agent then quit | `58fbdbe` |
| A guest could read what the tree hides by naming it — `.git/config`, gitignored files — read-only guests included | `58fbdbe` |
| A guest could open every file in the folder as a document, a megabyte of the host's memory apiece | `58fbdbe` |
| The landing page and `install.sh` told people to pipe a script from `ajar.sh`, a domain nobody owns, to `sh` | `0574a0c` |
| A change on disk to an open file deleted whatever had been typed since the last write, for everyone | `e7d4c23` |
| A paste into a terminal whose program was not reading froze the whole agent, ctrl-c included | `e7d4c23` |
| Editing a file with a byte-order mark or mixed line endings wrote every edit a character early; a Latin-1 file lost its accents | `e7d4c23` |
| The guest's page: Back showed a dead page and a nameless roster entry; a reconnect or a file switch went back to line 1; a relay restart ejected guests for good; with the host away the status said "open", and its countdown never moved | `e7d4c23` |
| The agent quit, ending every terminal, when the relay still held its dead socket or rate-limited a flaky network | `e7d4c23` |
| An open file deleted, moved or turned binary stayed editable, every keystroke going nowhere and the host's log saying so four times a second | `e7d4c23` |
| Locking a session shut out everyone already in at their first blip, and everyone at a relay restart | `1093ca9` |
| At 80 columns the host's panel cut the end off the link's key, and never showed the credentials warning | `1093ca9` |
| A link with its key cut short, missing or wrong opened a session that never worked | `1093ca9` |
| A host whose laptop was asleep looked like an empty, working session | `1093ca9` |
| The terminal was a keyboard trap, and the file tree could not be reached by keyboard past its first screenful | `1093ca9` |
| A guest could take nothing away but by copying it out of an editor — a file, a folder or everything now downloads | `1093ca9` |

The whole review — every finding, its fix, and the check that holds it — is in
[ajar-review-2026-10-07.md](ajar-review-2026-10-07.md).

## Closed on 4 October

| | |
|---|---|
| Sign-in was off in production until the OAuth apps existed — both are live, and the Google app is published | — |
| No way to delete an account; the privacy page promised it by email, which meant editing the database by hand | `e2786ae` |
| A pad page refused from its room as the wrong shape retried four times a second and never said so; it backs off and shows **Not live** | `eadbd53` |
| Signing out left that session's room connections as owner until they dropped | `e2786ae` |
| Typing inside the save delay was lost when its tab closed, unless someone else saved the file | `6de80ed` |
| Every save of a multi-megabyte file stalled the typist's editor 80–165 ms | `6de80ed` |
| A file opened at its first line every time it was switched back to, and after any change made to it meanwhile | `ecf47f9` |
| A command's change to a file this page had open in the room but was not showing never reached the room — nor this page, which put the old text back on showing it | `ecf47f9` |
| Back from Your pads, or from any page the pad navigated to, showed an empty editor that answered nothing: the page tore itself down going into the back-forward cache | `344e0a0` |
| Empty files and empty folders were lost on reload — New file saved nothing until typed in, New folder lived in one tab, an empty `mkdir` was invisible — and New folder's `.keep` showed up as a file once a command ran | `a05476b` |
| A binary file a command made was published as garbled text — to the store, everyone's tree and sandbox, and every download. It is carried as base64 now, and zips keep their images | `e97ead6` |
| Typing in flight when editing was locked was neither saved nor kept as the editor's own copy — the demotion looked for unsaved work while the save held it | `aab1a48` |

## Closed on 2–3 October

Each with a check that fails without it, revert-tested.

| | Commit |
|---|---|
| Read-only covered terminals only; a guest's edit to a file was applied, broadcast and written to disk | `d52f69d` |
| A cursor's id went into a stylesheet unescaped — `1 {} body { display: none }` blanked the page | `8ffe031` |
| A socket that never sent hello had no deadline and no quota | `456e4a6` |
| A stored copy over 8 MB never reached a guest — header and blob were judged separately | `456e4a6` |
| The relay's refusal of guest control frames had no test | `456e4a6` |
| The panel's kick took one digit, so guests numbered 10 or more could not be removed | `ef117b8` |
| The checkpoint left out untracked files, and "files changed" counted the host's own earlier edits | `a8f138e` |
| The watcher read only the root's ignore files; nested ones, `info/exclude` and global excludes reached guests | `178ab36` |
| A macOS guest could read the host's shell and REPL history | `9bc7b84` |
| A macOS guest could use the host's ssh agent, gpg agent and Docker | `9bc7b84` |
| A pad newcomer whose room answered in over 600 ms seeded a second, diverging document | `d4198ad` |
| A few stalled readers could hold every pad read slot | `749f33e` |
| A pad file went blank while its document arrived, and typing then landed wherever the merge put it | `ab9a5cd` |
| Caddy's 30 first visits an hour per address turned away the thirty-first person on one network | `2de0243` |
