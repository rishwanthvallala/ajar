# The gate, and how checks lie

```sh
./scripts/check.sh              # everything, in order
./scripts/check.sh rust         # or a part: rust, web, ajar, pad, pad-more — the last three after `web`
```

`AJAR_SKIP_UI=1` skips the browser suite. It is the only skip, it is opt-in,
and it changes the summary: the script never prints `all green` unless every
check ran. A missing browser is otherwise **fatal everywhere** — a gate that
quietly downgrades itself on the machine where someone is about to commit is
worse than no gate, because it still reports success.

CI runs the same script on every push to `main` and every pull request that
touches more than documents — `docs/use/`, which the relay and the pages have
built into them, is not only that — (`.github/workflows/ci.yml`), in parts
side by side since 16 October, so a run is as long as its longest part rather
than all of them end to end — about half the thirteen minutes it was:

| Job | Runs | On |
|---|---|---|
| `rust` | `check.sh rust` | Ubuntu and macOS |
| `ajar` | `check.sh web ajar` (the backups on Ubuntu alone), then on Ubuntu `scripts/linux-sandbox.sh`, Caddy's rate limits, nginx's config and the egress server on the box's Node | Ubuntu and macOS |
| `pad` | `check.sh web pad`: browser, terminal and user checks | Ubuntu |
| `pad-more` | a build, then `check.sh pad-more`: accounts, two places, the preview — apart from `pad` since 16 October, when one job of them in a row was the longest | Ubuntu |
| `search` | a build, then `search-check.mjs`, whose keys and drags differ by browser | Chromium on Ubuntu, macOS and Windows; Firefox and WebKit on Ubuntu |
| `first-run` | below | Ubuntu and macOS |
| `deploy` | after all of them, on `main`, once `deploy-ready` finds the two files `deploy/ci-aws-setup.sh` writes — see [operations.md](operations.md#deploying-from-ci) | arm64 Ubuntu |

The pad's checks run on Linux alone: the pad runs in a browser and its server
on Linux, and on the Mac they were a third of that job. Each job with a
browser suite — `ajar`, `pad`, `pad-more` — installs Playwright's Chromium
first, cached, so the UI suites cannot skip there, and
the Mac gets a `~/.viminfo`, as a real Mac has — without one, vim failing to
quit inside the sandbox stayed hidden. On a failure the end of the output
becomes an annotation (`scripts/ci-annotate.sh`), which anyone can read on the
run's page or through the API, where the log needs a sign-in.

A second job, `first-run`, is someone else's first install, on both
runners: the agent built as it is released, then `scripts/check-first-run.sh`
— on Ubuntu, the static binary in twelve distributions' containers and the
installer as a new user meets it; on both, the installer into a throwaway
home, its PATH advice followed. Every other check runs on the machine that
built the binary, with a PATH somebody already set up, which is how the
release ran on three distributions of fifteen and nobody's tests noticed.

## What each suite proves

| | |
|---|---|
| `cargo test` | Frame codec, guardrails, ring buffer, ids, backoff, session lifecycle, ignore rules, scanning, patches, panel keys, process accounting, the reconciler, secret detection, checkpoints, sandbox escapes, sealing, the store, quotas, guest limits, durable pads, peer sessions, accounts — roles, links, quotas, sealing, deletion — and sign-in's PKCE and cookie state; and a disk change merged with typing not yet written, which files the editor may edit, a terminal's input never blocking the agent, a folder renamed or moved in, the host's key and its stale socket, a locked session taking back its own guests and nobody kicked, download zips, and the panel drawn at 80×24 |
| `npm run typecheck` / `build` | Both browser builds |
| `scripts/check-deps.mjs` | After the builds, what the dependency files must keep true and no page or other check would show: every platform's packages in `package-lock.json` (npm on one machine drops the others'), `deploy/wisp/package-lock.json` naming the versions the root one does, and one DOMPurify in each built page, the one `packages/workspace-ui` pins — Monaco ships a copy of its own that the builds swap out. Each was proved by breaking it. Whether a version locked has a published advisory is `scripts/audit.mjs`, which needs the network and is not in the gate ([dependencies.md](dependencies.md)) |
| `pad/scripts/browser-check.mjs` | Drives `pad/src/check.ts` in headless Chromium — the runtime, the shell, every python shim against its real tool, the sandbox seed, the CSV tokenizer, the zip reader and writer and what an imported zip becomes, what a pasted pad link names, a zip's empty directories kept by markers, the diff sending a command's binary file as its exact bytes and a file that changes kind as one change, typing carried over while a document arrives, undo with somebody else in the file and a command's change that is only its line endings, the sync diff, the store over real HTTP, and that the WISP transport loads. It cannot be a node test: the python package fails wasm validation there, and `SharedArrayBuffer` needs cross-origin isolation. Packages come through the mirror's service worker, as for a visitor; fetched from Wasmer's CDN instead, python's 62 MB stalled for minutes from one network and the check hung at the runtime's start |
| `pad/scripts/terminal-check.mjs` | The pad's terminal by real key presses, judged by what is on screen: history, Tab completion, Ctrl-R, the editing keys, clearing, a multi-line paste, a line longer than the terminal, Ctrl-C, and that errors reach the screen at all; since 23 December a line and a Run stopped before the runtime is there, what is typed under a running command, and 70 MB of output; since 27 December keys pressed as fast as a program prints, and a tab with no room for another program. The line editor is the page's own, so nothing else tests it. `PAD_ORIGIN` runs it against a deployment; the old editor failed 33 of its checks. In the gate |
| `pad/scripts/tools-check.py` | The commands the pad adds to its shell (`pad/src/tools/`), held to the real ones: some 1,200 shell lines as a person types them (`tools-check.txt`), each run in a folder of its own, its status, what it prints and what it leaves there compared with what the tool in Debian 13 did (`tools-check.json`, recorded; `--record` asks again, in podman). `nano` on a pty, by its keys; `curl` and `wget` against a server here; `lines.sh` with programs that take their arguments as lines, as the sandbox's do; `--help` for each; and what a program that lacks a package is told. No browser, container or network: about 20 seconds of plain Python, 3.12 or later. Before the fixes of 23 December, 478 of its first 1,047 lines failed. In the gate |
| `pad/scripts/shell-check.mjs` | The pad's shell against what a person knows of bash: the pad's commands in a script, `xargs`, `find -exec` and a subprocess; `ls`, `gzip`, `jq` and `python` in a pipe; an argument with a line break in it, given whole or refused; `gunzip` of what is not gzip, `bash -` and a device without an end; `tail -f`, and `bc` a line at a time; here-documents, loops and quoted programs typed and pasted; `$?`, `!!` and `history`; exports with a line break; a shell that Ctrl-C or Ctrl-D ended coming back as it was; `/dev/tty` behind a pipe, and the time a file changed; and, where there is a package mirror, a script that names Node.js or gcc. Since 22 December. In the gate |
| `pad/scripts/programs-check.mjs` | The programs the pad builds for itself, as they are used anywhere: `make` building again what changed, in parallel and by recursion, and fetching the compiler a recipe names; `git` from `init` through a merge, a conflict, a rebase, `gc`, a clone and a push between folders, a hook, a paged log, `commit --amend` in nano and `add -p`; `less` reading a pipe and its keys from the terminal; `vim` editing, running a command, its help, and ctrl-z; `perl`'s one-liners, modules, a fork and an alarm; `lua`; `man`'s pages, one paged and one searched for; `zsh` typed at and running a script that names it; `ps`, `pgrep`, `pkill`, `free` and `top`, and a trap on SIGCHLD; python's threads, `multiprocessing` and `asyncio`'s subprocesses; and an environment of its own from `venv`. Since 25 December. In the gate; the programs are fetched by the names in `pad/scripts/runtime/built.json`, on CI too |
| `pad/scripts/user-check.mjs` | The pad as a person uses it: mistakes and their tracebacks, `input()`, Ctrl-C on a loop and on `input()`, Ctrl-D, the Stop button, `nano`, output without a final newline, Run after a `cd`, New file, threads, Ctrl-S, colours by language and Ctrl-F, a long file opening where it was left — after a switch, after a command changed it meanwhile or while on screen, and after a move — deleting from the tree, and zips in and out — upload, a zip dropped on the file list, asking before replacing a changed file, junk and binaries left out, a pad's own zip round-tripping — empty folders too — and downloads read back by Python's `zipfile`; a binary file a command makes — listed as one, sent as its bytes, downloaded byte for byte, a zip made in the terminal that opens, and moved like any file; a traceback's file and line a link that opens it there, the run's error a squiggle on that line until the next run, and Run's output kept and shown to the next page to open the pad; a Markdown file formatted — a table, task boxes, coloured code, the pad's own picture, following typing and a link to another file's heading — with the HTML in it that would run, submit or pose as the pad left out; and moving in the tree — a file dragged into a folder in one store write, beside a file, a folder with the open file following it, never into itself, F2's typed path, asking before replacing, and unsaved typing going along; and, locally, a pad of 500 files opening with one editor model, its files nobody opened in the sandbox byte for byte. `PAD_ORIGIN` adds a real `pip install requests`. `PAD_LANGUAGES=1` adds every language through Run and each one's starter, Java from the terminal, and C++'s standard library — `<vector>`, `<map>`, `<iostream>` reading stdin, a caught `std::out_of_range` and an uncaught `std::runtime_error` said as a native program says it — which needs our own packages (`build-java.mjs`, `build-cxx.mjs`) in the mirror, so not CI. Against the code before 28 September it failed at the first check. In the gate |
| `pad/scripts/upload-check.mjs` | Files from a person's own computer into a pad, against a real relay with production's free limits. Picked with **Upload files**: the dialog filters nothing and takes many; seven kinds at once — a CSV, a PDF, a PNG, an archive, a `.docx` with spaces and an accent in its name, a file with no extension, an empty one — each in the tree, text as text and the rest as it is, stored byte for byte; the starter kept beside them and saved. Dragged from a folder on disk, through the browser's own drag (`Input.dispatchDragEvent` with paths — a `DataTransfer` built in the page cannot hold a folder): onto a folder, into it, the folder marked while it is over it; onto a file, beside it; onto the editor, still an upload and the page still the pad. A folder whole, under its name, an empty folder in it too, without `.DS_Store`, and with `node_modules` and `__pycache__` left behind and named. A name that is taken asked about; the same file again not. A zip on its own: Cancel, **Keep the zip**, **Unpack**. A 60 MB file, a 40 MB one that is not text — 53 as the pad keeps it — and a folder of 520 refused with the numbers before a request is made. 26 MB that is not text — two requests — the same bytes. A second browser sees all of it, and one added while it watches; and the sandbox has each at its size, a program reading the PDF's own bytes. And, since 9 December, a program at the relay's routes for one (`http_files.rs`) while the page sits untouched: a PDF `PUT` as its bytes appears in the tree, a text file open in the editor takes the program's change, many changes in one request arrive together, a removed file leaves — which fail with the relay's notice to the room switched off. `node pad/scripts/upload-check.mjs limits` runs one part |
| dockerfile check | Every `COPY` source exists, and every file the relay has built into it from outside `crates/` is copied — the cheap half of `docker build` |
| `scripts/image-check.sh` | The container image, built and started: ready with both databases, the page and its script, compressed, the installer, the API's own account of itself, a file kept in a pad. Not in the gate, for its minutes: `.github/workflows/image.yml` runs it when something the image is made of changes, and nothing waits for it |
| `scripts/test-ui.cjs` | Runs both layout checks below, then boots each app and requires no page errors, then opens the built pad's editor: languages, the CSV tokenizer fetched only once a CSV opens, Colours, and the theme reaching Monaco and surviving a reload |
| `scripts/check-workspace-layout.cjs` | The session client: editor lifecycle, pointer and keyboard resize, four viewport sizes, drawer focus, preferences, the theme toggle, preview isolation, lazy loading, disposal, read-only refusing typing and reopening the file from the host's copy when it flips, a cursor id that cannot write the stylesheet — and that a guest meeting a host on another protocol is told so instead of getting a dead session. Its stand-in host seals every content frame with a key it puts in the link, as an agent does: since 7 October a page with no key stops at "This link is incomplete" |
| `scripts/check-pad-layout.cjs` | The pad against the same shared shell: resize, four viewports, drawer focus, status fixtures, the theme toggle, Colours hidden over a server preview, a phone on its side with its files in a drawer and the editor and terminal side by side, and that pad preferences and network state stay isolated from the session client's |
| `scripts/smoke.mjs` | relay + agent + a guest that runs a real command, sees replay, round-trips presence; the sandbox posture printed before the link; a paste into a terminal whose program is not reading holds up only that terminal; a session that does not exist is refused in words; and ctrl-c still ends the agent with the paste stuck |
| `scripts/smoke-workspace.mjs` | Ignore rules, reads, path-traversal refusal, what the tree hides refused when asked for by name — a gitignored file, a dependency's, `.git/config` — patches, a folder renamed or moved in arriving with its contents and the old name gone, and an install-sized burst |
| `deploy/release/check.sh` | Going back a deploy, in a folder that stands for the box: the release before comes back whole, one that was not found well is never kept, what did not change is not restarted, settings nginx refuses are not left there |
| `deploy/backup/check.sh` | The backups, brought back: the real relay and the pinned Litestream with the box's own settings, against a stand-in for R2 that checks signatures and keeps its locks. Restored after a loss, and as at a moment, and opened by a second relay; a file whose last words were not copied; the copies going on after a restore, into the same locked bucket; nothing deletable with the box's key; a month passing; and each thing that is a mail. On Linux, or a Mac with podman and the relay a deploy built |
| `scripts/smoke-files.mjs` | What a guest's page asks the host to do to the folder, as frames to a real agent: make, rename and move, upload — 3 MB against the host's acknowledgements, one that sends more than it announced, one over the limit — search, replace only in files still what was shown, a picture's bytes; that every page is told where a moved file went; that nothing is made, written, moved, removed or read outside the folder, through a link or where the tree hides, by seven spellings each; that the host's read-only refuses every change and a guest's close of a terminal; and that each is in the host's activity pane. With the read-only gates taken out of the agent, its read-only checks fail |
| `scripts/smoke-editing.mjs` | Two people editing one file while the terminal rewrites it; an open file following the disk through a change to thousands, as a branch checked out is; typing not yet written surviving appends made on disk meanwhile, each once; an open file deleted underneath closing for its readers with the reason, said once in the host's log; Latin-1 and mixed line endings refused for editing, as a binary file is |
| `scripts/smoke-control.mjs` | The host's controls as the agent and relay enforce them: a read-only session refuses a guest a terminal, saying why, and drops their file edits at the host; a locked session refuses newcomers and keeps those already in — through a blip too, by the secret each tab sends — refuses a stranger with a secret of their own and a kicked guest with their old one, and opens again on unlock; a guest's control frames never reach the host; a stored copy over 8 MB arrives whole; SIGTERM, and a window closed, end a session as ctrl-c does; a socket that never says hello is closed |
| `scripts/smoke-environment.mjs` | Credentials in the host's environment do not reach a guest's shell and are not left in the agent's own, and the warnings about an ssh agent's socket and a tmux's match what a guest can actually reach |
| `scripts/smoke-encryption.mjs` | Wiretaps the wire and requires nothing readable crosses it |
| `scripts/smoke-sync.mjs` | Kills the host mid-session; the guest can still read the folder |
| `scripts/smoke-reconnect.mjs` | Kills the relay mid-session; the agent returns to the same link |
| `scripts/smoke-hostdrop.mjs` | Cuts only the host's socket, through a proxy, and requires everything from the gap back: typing, disk changes, new files, joins and leaves; a guest claiming the away host's place refused; the agent taking its place back from its own stale socket with its key, without guests being told the host left, and anyone else still refused; twenty-five resumes not counted as twenty-five new sessions. Then, with the agent in its panel, a guest kicked while the relay cannot hear it: out as soon as it can, and no secret she told the host lets her back into the locked session. And an agent held to 40 open files: the terminal it cannot start refused, the ones it has going on |
| `crates/ajar-relay/src/wire_tests.rs`, in `cargo test` | The relay's half of a session over real sockets: a kicked guest's and a revoked editor's old socket, with the session made again and their number given to somebody else, sending and then ending; a client that never answers a Close; the reason for being put out arriving behind twelve megabytes; everyone told once; the lock told on arrival and when the host is back; what may name a session; a copy abandoned part way; thirty people behind one address, each with a pad of their own |
| `scripts/check-terminal.mjs` | A guest's terminal by real key presses, through the relay to a real bash on the host: history, the editing keys, Tab, Ctrl-R, clearing, Ctrl-C, a paste, the python REPL, unicode, and less, vi, nano and top drawing and quitting. The host's shell is pinned — prompt, inputrc, locale — so what is tested is the path, not the machine's bash. `AJAR_RELAY` and `AGENT` run it against a deployment. With the client dropping one byte, ESC, twelve of its thirty fail — needs `npm run build:ajar` |
| `scripts/check-host-drop.mjs` | The same blip in the real browser client, typing into Monaco; and that a guest arriving to no terminals is given exactly one — needs `npm run build:ajar` |
| `scripts/check-guest.mjs` | The guest's page through what goes wrong around it — `web/dist`, served by a real relay, with a real agent; each item was found broken by a browser in the review of 7 October while the wire-level suites passed. Links with the key cut short, missing or someone else's, each saying so; the people here as a list, "(you)" and "(host)" in words and a dot in each cursor's colour; an empty folder marked; the file tree by keyboard and F6 out of a terminal; a click on a file surviving a file arriving between press and release; Download all on a fresh page and from the tree, a zip over a megabyte that passes `unzip -t` and leaves out what the ignore rules hide, and the open file as itself; binary, mixed-ending and BOM files opening read-only; the place in a file kept across a switch and across the guest's own connection cut, the next keystroke landing there; an undo taking back this guest's typing alone, with another guest and a program changing the file above it (23 December); another guest's cursor and smaller terminal, both gone when they leave; the terminal limit said in words; a terminal that ended while the guest was cut off gone from their tabs too; the host away — the status, the countdown, the leave prompt only while typing is unsent, someone arriving told, a file opened meanwhile labelled, the typing reaching disk once the host is back; a host whose machine is asleep (the agent stopped with `SIGSTOP`) waited for; the relay restarted before the agent is back; an open file deleted on the host; Back out of the back/forward cache, in a second Chromium launched with the cache on, which Playwright turns off. Then the agent as a person runs it, in a pseudo-terminal (`scripts/lib/ptyrun.py`), its keys pressed: `l` on and off while a guest 250 ms away is typing, and that guest's keystrokes dropped at the host; `x`, the locked session taking its guests back through a relay restart and still turning away someone new; `k` and a guest's number, the guest told and not let back in by reloading; `q`. Nothing else presses the panel's keys. Needs `npm run build:ajar` and `cargo build` |
| `scripts/check-guest-tools.mjs` | What a guest's page has that the pad's has, in a browser against a real agent, with the folder read off the host's disk after each step: the bar and each row's buttons; a file named into the tree, made, opened and given a starter; a folder from a row's menu; F2 renaming a file whose tab follows it with what was typed; a drag into a folder, and one onto a taken name asking first; Delete asking and deleting; an upload byte for byte, and one that replaces asking; a search of contents on the host, a result opening at its line, Replace's preview and what it changed; a search by name from its key; Format, the indent, the editor's own find and menu; a Markdown file formatted with its picture and a link followed; an image; a traceback's line as a link; Screen reader; the cross on a terminal's tab; the host's read-only greying all of it and its return; suggestions offered in grey and taken with Tab, where the pad's mirror has the model; a phone's key row; and `/help`. Every page is opened through a stand-in for production's front that sends the site's Content-Security-Policy, read out of `deploy/nginx/ajar-headers.conf` — not the relay's own, which is wider — and anything the policy refuses fails the run: with `'wasm-unsafe-eval'` and `data:` images taken out of it, five checks fail |
| `scripts/check-guest-page.mjs` | What the guest's page does to the person at it, from the review of 23 December; opened from the relay itself, with no front. The policy the relay sends with its page, and that nothing there runs into it; a browser that refuses storage joining; names with quotes, a line break and a text direction in them; Split with one terminal opening a second; a terminal somebody else opens leaving the screen, the keyboard and a half-typed command where they were, marked new in the tabs; the keyboard kept on a terminal's tab, a search's result, a row after its menu and the row after a deleted one; Ctrl-Shift-V in a terminal being paste; the key for Save; a picture in a Markdown file that cannot be a link, and wide code and tables scrolled by keyboard; a binary file's placeholder and its Download; results kept while the folder changes; an upload not written over a file made meanwhile, and saying on screen which file it is at; a phone's header and key row; the guide opened at a section; a download the host left in the middle of; nothing said on the page that ends a session. Against the page and the relay of `d27443d`, all but three of its thirty-three fail |
| `pad/scripts/page-check.mjs` | The same for the pad's pages, with no program run: every page fitting 320 and 390 pixels; a save that fails said whole on a phone; the key row, and Monaco's button for an iPhone's keyboard, named; Help in the header, and under the files on a phone; the guide opened at a section; Your pads in the account menu and the footer; the first pad's button busy while it is made; the name dialog — typing at the start of a name, a check that could not be made, the one name used up; Cancel while a copy is being read; a payment being confirmed not read out again every two seconds, and thanked for once; Share with the clipboard refused; a drag out of a dialog not closing it; deleting a file asked about by the page; Ctrl-Shift-V in the terminal; the editor's tab list holding only tabs. Against the pages of `d27443d`, each part of it fails |
| `scripts/smoke-peer.mjs` | Peer sessions — the only suite that starts a relay and no agent |
| `scripts/smoke-accounts.mjs` | Accounts at the relay, against a stand-in OAuth provider that checks PKCE: sign-in, the cookie's flags, a replayed callback, an off-site return address; then the store and the peer room as a stranger, a viewer, an editor and the owner — a viewer's edit dropped and its `DOC_NONE` passed, every setting, revoking, eviction of people already inside, both quotas, deletion, a restart, and no token or code in the database in the clear; the admin figures for the operator and a 404 for anyone else; signing out ending that sign-in's owner connections in the room and only those; deleting an account; and a relay with no provider set up. Each enforcement point was reverted and the suite failed |
| `scripts/check-egress.mjs` | What one tunnel can do to the egress server (`deploy/wisp-server.mjs`), as wisp frames to the file that ships, with a far side of its own: where it goes; how many connections it can hold, by one id again and again, opened and closed at once, and as the tunnel closes; how much it can make the server keep, both ways, and that a download still arrives whole; a tunnel with nothing in it closed after a minute, and the SDK's own client opening another. In the gate, and in CI on Node 18 besides, which is the box's. Against the server before 23 December thirteen of its lines fail: 500 connections open after their tunnel had gone |
| `pad/scripts/pair-check.mjs` | Two places in one pad, one file open in both, compared — what each editor shows and what each document holds — after each thing a person does: a value pasted over in a sheet with mixed line endings, and typing in the other place; typing in one place while the other runs quick commands, and a command that takes a moment; a command that changes the open file while the other place types in it, both changes kept; a command run beside a file with a byte-order mark. Written on 9 October for two bugs every one-place check missed. Against the code before, four fail. Since then also: typing in a 300 KB file saved as edits, a place back from a dropout beside one that opened the file meanwhile, a file too large to edit together live, a version restored from one place, a rename in one place while the other types, a write that lands just before the page's own — and a read again told the page has the pad — and two files whose paths share a stream. Since 28 October, the re-review's cases, each failing against ef6138f: a save refused as stale in a live room while the other place runs a program and types; a page with no room re-reading and saving; command output, a rename and New file over a teammate's save not yet read; two tabs' journals and an undo after Replace; a place back from a dropout that merged a save meanwhile; a page whose socket is blocked (Offline) and one whose socket goes quiet (dialled again); a rename while the other place types. In the gate |
| `pad/scripts/keep-check.mjs` | What is typed or made in a pad is kept, and nothing else goes with it, with a proxy between the page and the relay that holds a request back or fails it: an undo with somebody else in the file, and after a command changed it; a file made a folder in one place and the reverse, followed in the other; Run beside another terminal's growing log; a command's files made while the relay is away, saved once it is back; a tab closed on a save; a file made offline whose name somebody else took; one file the pad refuses among others that save; deletes with no runtime, and of a folder somebody is adding to; the version restored being the one picked; a command that changes line endings; how often a failing save is sent; access gone mid-save; the editor's code not arriving; a pad opened while the relay is away; what the header says. Written on 23 December from a review of `pad/src/app.ts`; parts by name, `keep-check.mjs undo,history` |
| `pad/scripts/accounts-check.mjs` | Accounts in three browsers — owner, edit link, bare name: signing in, New pad, the share dialog's links, the code taken out of the address bar, live typing both ways, a viewer's copy-on-write, a command's file kept local, Discard rejoining the live document, Save as my copy, settings reaching people already inside, the private screen, the dashboard; a long file opening where the owner left it after the editor typed in it meanwhile; a file the owner drags into a folder reaching the editor's tree and the store, and a viewer unable to drag; a viewer's document outliving its editors; a tab closed inside its save delay, Run in one file while another is typed in, a Run's output kept as the pad's last run — read with viewing, refused to a viewer's write and a stranger's read, and in the terminal of the next page to open it — `/admin` and its usage counts and requests a second — opens and different pads, runs by language with unknown words dropped, people online, and no pad's name in `usage.db` — a pad made from a zip, names of one's own — three to an account, a taken or too-short name refused in the dialog, a fourth refused saying why, a deleted pad's name not given out again — Copy a pad — the refusals in words, a failed write leaving no pad, a pasted code sent with the read and not kept, the original untouched — **Not live** on a name an ajar session holds and its backoff, signing out with the pad open as owner in another tab, Back out of the back-forward cache — to a pad, to the dashboard after New pad and after Copy a pad, and after a viewer's Save as my copy — and deleting the account behind its typed confirmation. In the gate |
| `pad/scripts/billing-check.mjs` | Paying for the paid plan, against stand-ins for GitHub and Razorpay: `/pricing` signed out — both plans' cards from the relay's limits, the price, test mode said, no button to pay but a way to sign in, fitting a phone with the paid plan first — `/terms`; signing in from it and coming back; the dashboard's way to the paid plan and the account menu's; Pay making one ₹99 UPI-only link that comes back to this site, Back from Razorpay's page offering to carry on with that same link, paying and arriving on the paid plan with the days left counted, a second payment whose way back never came found when the page looks and adding its days, the dashboard on the paid plan's room and saying until when, the delete dialog saying paid days go, a payment Razorpay has not said the end of called unconfirmed and not unpaid, a sign-out that fails saying so, and a payment of another account's. The signatures, the webhook and the refusals are the relay's tests' (`serving_tests.rs`, `account_tests.rs`). In the gate |
| `scripts/check-first-run.sh` | A first install somewhere else. Given `dist`: the static Linux binary's `--version` in fresh containers of Ubuntu 20.04, 22.04 and 24.04, Debian 11 and 12, Rocky 8 and 9, Fedora 41, Amazon Linux 2 and 2023, openSUSE Leap 15.6 and Alpine; then, in Ubuntu, `install.sh` as a new bash, zsh and fish user, its PATH line run as printed and a new terminal finding `ajar`, `run.sh` pasted into a terminal still in the home folder, and a binary that cannot run said so at install. `--here` does the installer part on this machine, in a throwaway home — on a Mac, zsh as a login shell — and what goes wrong on the way: a download cut short, no checksum, an older `ajar` found first. Docker or podman; on a Mac, podman runs the containers as arm64. Against the 0.0.7 release binary ten of the twelve distributions fail, and against the installer before 8 October five of its checks |
| `scripts/linux-sandbox.sh` | Fifteen attempts to escape Landlock on a real kernel, and nine controls — that ordinary work still works, and that each probe can see a success when there is one |
| `scripts/acceptance.mjs` | The v0 acceptance list — 11 automated, 3 that need a human |
| `scripts/perf/` | Not a check: every number for how fast and how big the pad is ([performance.md](performance.md)) and a session of ajar is ([ajar-performance.md](ajar-performance.md)), against a baseline — see [below](#measuring-what-a-person-feels) |

Two habits of `scripts/lib/wire.mjs`, which every ajar suite uses. A
relay that dies at start — its port already taken, by a relay a killed run
left behind — no longer passes for a working one: the health check answers
from whatever holds the port, so after it does, the suite looks for a relay it
started that has exited, and stops with "is something else on its port?". And
`finish()` says every failure again at the end, because CI's annotation shows
only a log's last few kilobytes.

The relay sends a Content-Security-Policy with the session client's page
(since 23 December); production's front takes it off and sends its own, which
is a little narrower. So a suite that opens the page from the relay cannot
quite tell whether the site would let a formatter's WebAssembly run or a
picture load. `check-guest-tools.mjs` puts a few lines
of Node before the relay that add the header, as the front does. Adding it
in the browser instead (Playwright's `route.fulfill`) does not work, and
fails in a way that looks like the page's fault: Chromium no longer takes a
document answered that way to be local, and refuses it its own loopback
socket (`ERR_BLOCKED_BY_LOCAL_NETWORK_ACCESS_CHECKS`), so the page sits at
"reconnecting".

It also runs the agent as a person does: `startAgentInPanel` starts it inside
a pseudo-terminal through `scripts/lib/ptyrun.py` (220×50 unless `COLS` and
`ROWS` say otherwise), so the panel draws and `press()` sends it keys, and
`linkOf` reads the link through the panel's escape sequences. And a `Guest`
can carry `hostKey`, to speak as the agent that opened a session, and
`resume`, the secret a tab sends so a locked session takes it back.

The browser tier is checked separately, because each run downloads the wasm
packages and drives a real Chromium:

```sh
npm run check --workspace=ajar-pad                              # the pieces, then the product
PAD_ORIGIN=https://code.rishwanth.dev node pad/scripts/app-check.mjs
npm run probe --workspace=ajar-pad                              # what a package can actually do
```

`app-check.mjs` drives the product the way a person would, including the
terminal editor: it opens a file in `nano`, types, writes with ctrl-o, leaves
with ctrl-x and reads the file back. The three assertions that matter are the
exit conditions — the edit reached disk, the terminal was restored rather than
left in the alternate buffer, and the same shell still runs commands. It is
also where a binary file made in one browser is required to reach another
browser's sandbox and the server byte for byte, and to be in the sandbox of a
browser that arrives after it; and where empty files and folders are — stored
as they are made, by the buttons and by `mkdir`, seen by another browser as
folders with no `.keep` in sight, not published back after somebody else moves
one away, deleted from a folder's row for everyone and from the sandbox, and
still there after a reload; and a command's change to a file open in another browser reaching it live, without moving that browser from where it was in the file.

That last one was wrong first time. "The shell survived" was a *negative*
assertion on screen text, and an earlier check in the same run interrupts `cat`
on purpose — so the previous test's deliberate restart was reported as this
one's failure. Proving the shell works by running a command in it is the only
version that means anything.

`probe-packages.mjs` is documented in [pad.md](pad.md#probing-a-package-before-shipping-it):
it installs each candidate package in a real browser and exercises it, which is
the only way to know whether something in the registry is worth its megabytes.

Both drive headless Chromium and have to: the python package fails wasm
validation under Node, and cross-origin isolation — which the runtime needs
for `SharedArrayBuffer` — does not exist outside a browser. Pointing
`app-check.mjs` at a deployment is how a service worker that worked locally
and broke over https was caught.

`first-check.mjs` is of a first Run that waits for none of the runtime
([first-result.md](first-result.md)), eleven pads each just opened, with the
runtime's own files held back until the program has ended or is known to want
them. What it is there to hold: that the runtime was not up when the first line
was shown; that a program begun again on the runtime is shown once, and shown
whole when it says something else the second time; that what the program wrote is
in the pad, in the sandbox and in /tmp, also when somebody typed in the same file
meanwhile; and that a program is told of its terminal, arguments, folder and
environment what the runtime would tell it, by running one in both. Firefox and
WebKit are in Playwright's own container on a Mac that has neither, with the relay
outside it: `PAD_BROWSER=firefox PAD_RELAY=host.containers.internal:<port>`.
What Python itself prints there is held to the whole module by the build of the
files (`pad/scripts/first/build.mjs`), and that both are the same Python by
`runtime/built.mjs`.

## The workspace preview

Both workspace UIs can be opened without Rust, a relay, or a session at all:

```sh
npm run dev:ajar
# then http://127.0.0.1:5173/?preview=workspace

npm run dev:pad
# then http://127.0.0.1:5175/?preview=workspace
```

The Ajar fixture has **Populated**, **Empty**, and **Disconnected** examples.
The Pad fixture adds **Saving**, **Save failure**, **Runtime loading**, and
**Running**. Both use the production presentation adapter and simulated data;
neither opens a relay socket or starts a runtime. Pad's simulated Run and Share
controls make the resulting status and terminal presentation reviewable.

It exists because the alternative is standing up an agent and a relay to look
at a padding change, and because `check-workspace-layout.cjs` needs a
deterministic UI to assert against. It is **development-only**: the route has
no special behaviour in a production build, so it cannot ship by accident.

Layout preferences in each preview use injected in-memory storage. Real Ajar
preferences remain under `ajar.*`, real Pad preferences remain under `pad.*`,
and experimenting in either fixture writes neither set.

## The pad's own harnesses

Each drives a real browser and moves real bytes, and the gate is already the
slowest thing in the repository. Of
`npm run check`'s, `browser-check.mjs`, `terminal-check.mjs`, `shell-check.mjs` and
`user-check.mjs` are in the gate, `upload-check.mjs` with them since 3
December, and `app-check.mjs` since 28 December, for having been left out: a service
worker that took a slow download for a dead one passed the gate on 27 December, and
two lines of `app-check`, run against the live site after the deploy, were the first to
say that a slow line had no terminal. `browser-check.mjs`
joined on 9 October, when the line-ending checks in `check.ts` turned out to
have run nowhere but on the machine they were written on. `accounts-check.mjs`,
`pair-check.mjs` and `keep-check.mjs`, which `npm run check` does not run, are in the gate too,
and since 16 October `preview-check.mjs`, last, with a build of its own. Of the
rest below, only `smoke-abuse.mjs` is.

```sh
npm run check --workspace=ajar-pad          # the pieces, then the product
npm run probe --workspace=ajar-pad          # what a package can actually do
node pad/scripts/ingress-check.mjs          # a process in the sandbox serving HTTP
node scripts/smoke-abuse.mjs                # refusing abuse — also runs in check.sh

# the preview, a small browser, end to end — in the gate; from pad/, with a build of its own
(cd pad && VITE_PREVIEW_ORIGIN=http://127.0.0.1:5251 npx vite build && node scripts/preview-check.mjs)

node deploy/wisp-server.mjs &               # or point at the deployed one
node pad/scripts/wisp-check.mjs             # egress, and the limits on it
WISP_URL=wss://code.rishwanth.dev/wisp/ node pad/scripts/wisp-check.mjs
```

`preview-check.mjs` is the one worth reading if you touch the preview: it
writes a server, runs it, waits for the button, presses it, reads the iframe
and presses it again. Three of its steps only exist because earlier versions
lied — see below. Since 16 October it goes on to two servers in two terminals,
an app on 8080 and an API on 8081, both in the standard library because pip
cannot be reached locally, and uses the preview as a person would:
- the page calls the API by its localhost address, once with CORS and once
  without
- a sign-in sets a cookie through a redirect, and survives a reload
- links, Back and Forward, a path and another server's address typed into the
  bar, and a link to the other server
- the request log and one request opened up, and the console
- a page whose server says it may not be framed, with a picture from another
  site on it
- the page in a tab of its own
- Ctrl-C and a rerun bring the page back by itself
- since 18 October, a second pad beside the first: a stand-in tab at the pad's
  origin that speaks the pad's side of the protocol, with its own server on
  8080 in the page. Links in either preview, and in a page popped out of the
  first, stay on their own pad's server. A frame a page adds is refused while
  two pads are open and served once one is. A page in the preview that sends
  the worker a pad's instructions, or writes the pad a request-log row, is
  ignored, and both pads keep their reports (audit DC-10 and DC-11)

It takes `PAD_ORIGIN` to drive the deployed site, which it silently ignored
until 15 September. It runs from `pad/`, because it starts the relay at
`../target/debug/`.

`wisp-check.mjs` asserts two things that are only worth anything together:
`pip install` reaches PyPI, **and** everything that is not PyPI is refused. The
second is what separates a package installer from an open proxy running on our
address, so it is measured rather than read off the configuration — and it is
gated on the first, because with the endpoint down every destination is refused
and the allowlist assertions pass while proving nothing.

It drives `src/wisp-probe.ts` through `rt.run()` rather than typing into the
terminal. That is deliberate: every flaky result in this area came from a
driver racing its own keystrokes, and this one has never been flaky.

### The abuse suite, and why it is not unit tests

`scripts/smoke-abuse.mjs` asserts the relay **refuses and survives**, which is a
different property from working and was covered nowhere: `ws.rs` and
`outbox.rs` had no tests at all.

It exists because unit tests could not do the job. `quota.rs` has sixty-odd
tests proving the arithmetic, and **every one of them passes with the claim in
`ws.rs` deleted** — they prove the limit computes, not that it is reached. So
this suite opens real sockets until it is refused, fills a store over HTTP until
it answers 507, watches how many bytes the server was willing to read, and reads
the relay's own resident memory while a dozen reads of a 24 MiB pad run at once —
every one of those reads succeeds with or without the fix, so a status code
could never have shown the 647 MiB they used to cost.

It is also why the suite is heavier than it looks: roughly 120 connections per
run, which on a monitored laptop is close enough to a port scan to be worth
knowing about. It belongs on a server or in CI.

## Measuring what a person feels

`scripts/perf/` measures the product the way people meet it: against the
deployed site by default, from a key press or a click to pixels on screen. These
are measurements, not checks — nothing fails, and they are not in the gate.

```sh
scripts/perf/network.sh                        # the floor: DNS, TCP, TLS, first byte
node scripts/perf/run.mjs --only ajar          # a session of ajar, every number, on links of set lengths (ajar-performance.md)
node scripts/perf/ajar-lab.mjs near disk 1     # one scenario of it, once; SAMPLES=1 prints every sample
node pad/scripts/typing-perf.mjs 125000 bursts                 # two people in one long file, locally
node pad/scripts/open-perf.mjs big slow                        # a pad of 500 files opening, locally
node pad/scripts/open-perf.mjs paste slow                      # an empty pad opening to paste into, first and return visits
```

`typing-perf.mjs` and `open-perf.mjs` run locally rather than against the
site, through a real relay. The first has two pages on one pad, one typing
into a long file, both watched for long tasks and timer lag; its numbers are
in [pad.md](pad.md#two-people-in-one-long-file). The second opens a pad of
500 files and times the editor, the page and the terminal, counting the
editor models it made; its numbers are in
[pad.md](pad.md#opening-a-pad-of-500-files). With `paste` it opens an empty
pad instead, on a first visit and a return one, and times the editor taking
keys before the terminal and the shell; those are in
[pad.md](pad.md#opening-a-pad-to-paste-into). Both need `cargo build` and the
pad built first.

Run them one at a time — two browsers on one machine slow each other down.
`ajar-lab.mjs` prints a JSON line per result and appends it to `$OUT` when
that is set; the pad's two print one JSON line at the end and ignore `$OUT`.
A first pad visit fetches every runtime file once, and production's allowance
for each is an address's, shared with anyone using the pad from it
([security.md](security.md), "At the edge"); return visits cost nothing.
`app-check.mjs` against the live site is about five first visits a run. A
visit to the pad, first and return, is timed by the scorecard:
`node scripts/perf/run.mjs`, and `--only live` for production's.

Taken on production on 25 September, before and after the changes they drove:

| What the person feels | Before | After |
|---|---|---|
| Pad, first visit, Run after 5 s of reading → output | 7.7–10.1 s | 1.0 s |
| Pad, return visit, Run → output | 1.5 s | 0.5 s |
| Pad shell, a line starting with `#` | hung until ctrl-c | finishes |
| ajar guest, join → a shell prompt | a click on "New terminal" first | 0.35–0.55 s, no click |
| ajar guest's first shell | three `Permission denied` lines | clean (v0.0.5) |

Already fine, and left alone: ajar echo 63–94 ms at the 50th percentile against
a floor of two ~30 ms round trips to Mumbai; host start 0.2–0.4 s; 100 000 lines
of output 0.4–0.9 s; the guest page 0.11 MB; pad shell echo 13 ms; autosave
0.6 s; `pip install six` 5 s.

Three ways these measured the wrong thing before they were fixed:

- **An echo that arrived before it was sent.** Typed lines started with a
  letter, and the prompt already contained that letter, so the first key of
  every line "echoed" in 5 ms. Lines now start with `#`.
- **A hang that was not there.** The comment-line check typed its next command
  straight after Enter, racing the line it was testing. It now asks the shell
  whether it is idle.
- **Results lost to a crash.** Node flushes a piped stdout asynchronously, so a
  run that failed late took everything it had printed with it — the first
  cold-visit numbers went that way. Results are now written synchronously.

## Checks that passed for the wrong reason

Forty so far, and they are the most transferable lesson in this repository.
The pattern is always the same: **the thing under test could produce the
passing evidence by accident.**

| The check | Why it proved nothing |
|---|---|
| macOS sandbox escape | The fixture wrote to the system temp directory, which is deliberately writable |
| Linux sandbox escape | The fake home was under `/tmp`, which is granted writable so toolchains work — six checks leaked |
| Encryption wiretap | It searched the client→server stream, which WebSocket **masks** per frame. A substring search cannot find plaintext there whether or not it is encrypted |
| Fork bomb | It read an exit status from a shell that exits 0 on the failure being tested |
| Peer sessions | It watched for a file the browser had already created itself |
| Reconnect | It built a fresh client, where a browser reuses one |
| ctrl-d | It matched `cat`'s own echo |
| Package mirroring | A service worker response keeps the original URL, so the network log blamed the CDN while the mirror worked |
| CSS injection | It counted stylesheet rules, which cannot see a trailing backslash eating the next rule |
| Concurrent editing | It asserted contiguity a CRDT never promises |
| The link race | It measured a *delay* before joining, so it passed with and without the fix |
| "22 commands work on live" | Every marker appeared in the echoed command line too, so a command that never ran still "passed" — the tell was `44 of 19` |
| "the shell survived the editor" | A *negative* assertion on shared scrollback, and an earlier check interrupts `cat` on purpose — it reported the previous test's work as this one's failure |
| The preview's server | Seeded through the store, where a pad's files are present but empty in the sandbox, so the server exited instantly and the button never appeared |
| Three revert tests of the seeding fix | The revert failed the typecheck, so `vite` never ran and `dist/` still held the build made from the *fixed* source — the check measured the fix it was meant to be deprived of |
| "the egress allowlist is refusing hosts" | With the endpoint down, every destination is refused and the allowlist assertions pass without an allowlist doing anything. They now require `pypi.org` to work in the same run |
| `--no-network` refuses outbound tcp | The probe used `/dev/tcp` under `/bin/sh`, which is dash on Debian and Ubuntu, where `/dev/tcp` is just a missing path. It "failed to connect" with the network wide open. It now uses bash and requires the same probe to *succeed* with the network allowed first |
| "a read-only notice reached the guest" | `control.length >= 0` — true of every array |
| A busy host still lets a guest fork | First draft: `sh -c 'echo …'` as the shell's last command is exec'd rather than forked, and `echo` is a builtin, so nothing forked and it passed against the bug |
| Someone who joined during a host's blip got a tree | "The mirrored tree is non-empty" — satisfied by a *patch* for a file somebody else saved meanwhile, with no tree ever sent |
| Capability probes under Landlock | Built at the crate's default best-effort level, where an unsupported right is silently dropped and `create()` succeeds anyway. Every probe said yes on every kernel |
| A pad newcomer seeding beside a slow room | It checked each side had the other's line; two documents ignoring each other's history still both take a line typed at the end. Then it compared whole texts, but read the stored copy before the room's save had landed — the one case where seeding is safe |
| A cursor id writing the stylesheet | It looked for any `display: none` in a style element, and the page's own stylesheets have those |
| A pad Run's status | It read the status once, straight after Run; a save landing a moment later overwrote it only on a fast machine, so the check passed locally and failed on CI |
| A viewer converging after its editors left | With every seed under one client id, the new editor's typing is put against the viewer's characters of the same ids — but typed at the end of the file it lands at the end anyway. The fix was to type *inside* the seed, after its first character, with Cmd+Home and an arrow; Cmd+Home is not a Monaco binding on a Mac, the cursor never left the end, and it passed twice more. The cursor is now placed through Monaco's API, and the check asserts the editor's own text first |
| Discard rejoining the live file | It waited for the room's next line to appear, which the stored copy also delivers, a save later. It now requires the live document itself |
| A hosted session squatting an owned pad's name | It tried to squat a pad whose room had people in it, and the relay refuses a host there for its own reasons. With the fix removed it still passed. It now squats a pad whose room is empty — the attack — and then requires the owner to get in |
| Back from Your pads | Every pad check passed while a real browser's Back showed an empty, dead page: Playwright launches Chromium with `--disable-back-forward-cache`, so Back was always a fresh load and never the frozen page people get. `accounts-check.mjs` now runs those flows in a second Chromium with the cache on. The first Back must come out of the cache, or the section proves nothing; the browser may decline to keep a page under load — CI's did, now and then, failing the check where the product was fine — so a later miss is tried again and, still missed, noted with the browser's reasons. The guest's page in ajar had the same blind spot until 7 October; `check-guest.mjs` launches its second Chromium the same way |
| Acceptance #7, "nothing re-ran" | It was recorded true without looking. It now counts the command's output in the replay against what a guest watching live saw |
| check-host-drop's "open for editing" | It waited for Monaco to drop a `read-only` class Monaco never sets, and swallowed the timeout, so it waited for nothing. It now waits for `#viewer[data-editing]`, which the page sets only once the document is bound |
| Typing kept when editing is locked mid-save | It passed whenever the lock reached the editor before its save left, which is every local run. The other order — the save in flight when the demotion lands, so the demotion finds nothing unsaved — lost the typing, and only CI's macOS runner was slow enough to hit it, on 5 October. The editor's save is now held until the lock has landed, so that order is the one tested |
| A rename to a path outside the folder is refused (`fileops`, 19 November) | The file to be renamed did not exist, so every rename was refused — for that, not for where it was going. It names a file that is there now, and requires it to be there after |
| A terminal closes once the session takes changes again (`smoke-files`, 19 November) | It waited for the host to say "not read-only" before asking to close — and a guest is told exactly that as it joins, so the wait was over before the host's key was pressed, and the close raced it. It waits for one said after the press. That was a real race and not the one CI kept losing: the next row |
| A terminal a guest still holds is one the host has not closed (`smoke-files`, and `wire.mjs`'s guest, 19 November) | The stand-in guest kept a terminal's bytes under its number and made the entry if there was none — so a shell's last bytes, which on Linux follow the host's `closed` now and then (bash's parting newline and prompt), made a closed terminal one the guest had again. "It closes" then failed, one run in a handful, on CI's Ubuntu and never on a Mac; and "read-only does not close it" could have passed with the terminal closed. Caught in a Linux container on the fourth run, with the host's two `closed` messages and the bytes after them printed side by side. The stand-in drops bytes for a terminal said closed, as the page does, and both checks go by the host's `closed`; with the agent's read-only gate taken out, the second fails |
| Replace changed what it said it would (`check-guest-tools`, 19 November) | It waited for the dialog to say "replacement", which "Applying replacements…" says while it is still working: the wait was over at once, and the disk was read before anything had been written. It waits for the count |
| A page keeps no copy of a file somebody else typed in and removed (`pair-check`, 3 December) | The other place pressed Delete and the check waited three seconds for it to have happened. Deleting waited for that page's runtime (`App.deleteFile`; until 23 December), which in CI comes from a CDN: when it was slow, nothing had been removed yet, and "keeps no copy" was true of a file that was still there. Nobody saw until the two lines after it — a page that *does* keep its typing — failed on a slow day, for a deletion that came after they had looked. Reproduced here by holding the second place's runtime back fifteen seconds; the check now waits until the store has let go of the file |
| Two people typing at once, each at their own end of a file, end with one document and both lines whole (`app-check`, 4 December) | It pressed `ControlOrMeta+Home` and `…+End` for the two ends. On a Mac those are not the editor's keys — Monaco binds the top and the bottom to Cmd+Up and Cmd+Down there — so the caret stayed where the click before it had landed, the end of the text, for both people: they typed at the same spot, which is what the check had been changed on 11 October not to do. It passed whenever the first line had arrived whole before the second was begun, and against production from a Mac that is most days. On the day it was not, the document had converged, to one line inside the other, and the check failed. It presses the platform's own keys and looks at where each caret is before anybody types; with the old key that line reads "bottom, bottom" |
| The whole abuse suite | A crash in it was handed to `finish` with no failure recorded, and `finish` prints the headline and exits 0 when there is none: a relay killed by the flood, the one thing the suite is for, was a pass. Found on 23 December; a suite that ends with no headline fails now And one had been: from 29 October, when a relay began refusing a pad limit larger than its whole store, the second relay here did not start, and nothing after the first check ran until 23 December |
| No upstream in nginx's config is a name | It searched `/deploy/nginx` for one, where the config under test was somewhere else in every run but CI's, and read an empty search as none found. It had been written for the outage of 10 December. It counts the lines it has read now |
| The performance scorecard | It compared what had been measured, so a page that never reached a prompt had no number to be worse, and one run of three that never did counted as 0 ms and made the median better |

**Wait for what you check; never look once.** Three more on 7 October, all on
the macOS runner: the pad's Ctrl-R check read the screen between the echo and
the command's output; `check-guest` read a refused file's title between the
host's reason and the read-only copy's; and after a Back that came back as a
fresh load, it compared with a place from before the retry. The product was
right each time.

And once it was not the test. On 7 October `check-guest`'s guest 250 ms away
clicked a file on CI and nothing opened, where locally it opened in 1.6 s
every time. The tree replaced every row whenever the folder changed, and a
click whose press and release land on different elements is no click. The
check that came of it presses a row, writes a file, waits for the file to
appear, and only then releases.

A fourth habit, from the same week: **read the failure, not the status.** A
502 from the sandbox's HTTP route carries the error in its body — the service
worker answers with `new Response(error.message, { status: 502 })`. Reporting
"502" and stopping cost a session.

**The habit that catches them: revert the fix, watch the check fail, restore
it.** Do this every time. It has caught worthless checks repeatedly, including
several written specifically to prove a fix worked.

The habit has a failure mode of its own, and it cost a session. `npm run
build` is `tsc --noEmit && vite build`, so a revert that leaves a parameter
unused fails the typecheck, **never reaches vite, and leaves `dist/` holding
the build made from the fixed source**. The check then runs against the fix it
was supposed to be deprived of and passes. Three consecutive revert tests were
read as "the check does not discriminate" when part of what they measured was
a stale bundle, and each was answered by rewriting the check — reasoning at
length from evidence that was partly an artefact of the build. Discarding the
build output to `/dev/null` is what hid it. **Never discard the build output
in a revert test; assert the build exited 0 before believing anything the
check says.**

The dev server has the same trap in a different place. Vite caches transformed
modules in `web/node_modules/.vite`, and a revert tested through `npm run
dev:ajar` can be served the cached transform of the fixed file. Delete that
directory before any revert test that goes through the dev server.

The same shape once more, one layer down: a revert that fails to *compile*
leaves the previous binary under `target/`, and a smoke suite spawning
`target/debug/ajar` runs the fix. Revert, build, see the build succeed, then
run the check. A stub that lets the revert compile is fair; the point is only
that the thing under test is the thing you think it is.

A fourth, from the egress work, and the most alarming: **a check that
reported a security hole that was not there.** The probe connected to
`example.com` through the allowlisted endpoint, got no error, and called it
`REACHED IT` — an open proxy. The server log showed it refusing every attempt.
`socket.create_connection` returns successfully for a destination WISP refused:
the stream is opened optimistically and the refusal only lands on first I/O. A
connect that "works" proves nothing, so the check now sends a byte and reads
one. **When a check says something alarming, read the other side's log before
believing it** — the server knew the answer the whole time.

And a fifth, which wasted more wall-clock than the rest put together: **a
driver that types into a terminal races the thing it typed.** `waitForFunction`
returns when a marker appears, which can be before the command finishes, and
the next keystrokes then go into the running command rather than the shell. It
does not fail — it mangles the next line, so a working feature reports as
broken. Twice this looked like `pip install` failing in production when it was
fine. Wait for the prompt to come back, or better, drive the runtime directly:
`wisp-check.mjs` goes through `wisp-probe.ts` and `rt.run()` for exactly this
reason, and has never once been flaky.

A third way to be misled, from verifying `find` on live: **a check that failed
because of its own quoting.** The driver types a shell command as a JS string,
and `"\\;"` written as `"\;"` is not an escape — JS silently drops the
backslash, so bash received a bare `;` and read it as a command separator. Two
rounds of live verification reported `-exec` broken when it was not, and the
tell was there each time in the echoed command line: `-exec cat {} ;`. The fix
is to build the argument as `String.fromCharCode(92, 59)` rather than trusting
a literal, and the habit is to **read the echoed command before believing the
result** — the terminal shows exactly what it was asked to run.

That round was not wasted: running against live is what turned up `find .`
listing five shim files nobody wrote, which no local check could see because
the fixtures never looked.

The same day, the inverse: a check that *failed* for the wrong reason.
`preview-check.mjs` drives `dist/`, and the preview origin is compiled into the
build — so running it straight after a deploy drove a production bundle, which
refuses to be framed by `127.0.0.1` exactly as it should. The console said
`frame-ancestors`, which reads as a broken preview rather than the wrong
bundle. It also ignored `PAD_ORIGIN` and always served locally, so asking it to check
live silently checked the local build instead. Both are fixed: it verifies the
bundle it is about to drive knows the origin it is about to serve and says to
rebuild if not, and `PAD_ORIGIN=https://code.rishwanth.dev` now drives the
deployed site — no relay spawned, no `dist/` served, both origins real. That is
the only way the preview is checked against the build users actually get.

A race is also the wrong thing to hang a regression check on. The sandbox seed
is taken synchronously inside the first content change a model reports, which
is the editor binding — so whether the bug lands depends on timing a driver
does not reproduce. The answer was to lift the decision into `pad/src/seed.ts`,
a pure function over the three sources, and assert it directly in `check.ts`.
It now fails on exactly three of its five cases when reverted. Prefer moving
the logic somewhere deterministic over trying to recreate the race.

A second habit worth keeping: when a check and a screenshot disagree, believe
the screenshot. A grid overflow left the sidebar 936px tall at y=−215 —
invisible on screen, perfectly correct in the DOM. Two separate bugs were
found this way and neither was visible to `textContent` assertions.

And a third: verify a fix in *isolation*. An injected error meant to prove the
ajar boot check worked was caught by a different suite running first, which
said nothing about the check under test.

Two more about where a check can run at all. `vite preview` serves the pad
*without* the cross-origin isolation headers — `pad/vite.config.ts` sets them
in `configureServer`, which only the dev server runs — so the runtime never
starts there: a Run that never finishes, which is not the code. Anything that
needs Run goes through a harness that sets them (`app-check.mjs`,
`browser-check.mjs`). And `deploy/caddy/check.sh` is Linux-only, but on a Mac
it runs in a container against the arm64 build:
`podman run --rm -v "$PWD":/src -w /src -e CADDY=dist/caddy-linux-arm64
docker.io/library/rust:slim bash -c 'apt-get update -qq && apt-get install -y
-qq curl && deploy/caddy/check.sh'`.

And a fourth, about Playwright: `waitForFunction(fn, arg, options)` takes the
function's argument *second*. Twenty-four waits in the pad's harnesses passed
`{ timeout: 180_000 }` there, so it became the argument and every one waited
the default 30 s. Locally that was enough. Against the live site a fresh
browser's first Run sometimes is not, which read as a flaky check, and the
browser check's whole-page wait was 30 s rather than three minutes — part of
why it "hung" when the CDN was slow. Pass `null` as the argument.

## Dogfooding

`scripts/dogfood.mjs` shares this repository through ajar and works in it —
builds, tests, reads files — then reports what that cost. **It asserts
nothing on purpose**: the acceptance list checks that things work, this checks
what it is *like*.

```
  cargo build through the terminal               0.6s, 1256 bytes
  fs messages caused by the build                none — target/ never left the machine
  tree matches git ls-files                      44 (git would list 44)
```

The build line is the one that matters: a full Rust build inside a shared
session produces zero filesystem traffic to guests. The tree matching
`git ls-files` means the file list is also a review of what you are about to
hand someone — the first run caught a build artifact staged by accident.

### What dogfooding found that testing hadn't

- A shell whose startup prints or prompts can swallow the first keystrokes.
- Raw bytes are not a screen: zsh redraws its input line for syntax
  highlighting, so a naive scan of the byte stream sees text a rendered
  terminal never shows.

Both were in the harness, not the product — but they are the kind of thing
only real use surfaces.

## The test that has not been run

Use it with a colleague, on a real bug, twice. Everything above is a judgement
made without that, and nothing in the suite substitutes for it.
