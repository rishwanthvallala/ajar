# The pad's runtime, its bash and its programs, built here

As of 25 December 2026. The pad runs what this builds: the engine, its bash,
and the programs the registry has none of. `built.json` says which files, by
what is in them, and is in git; the files are not, and the pad's build fetches
them (`built.mjs`) where they were not made. "Changing it", below, is how to.

- `engine.sh` builds `@wasmer/sdk` 0.19.1's wasm, with `engine.patch` in the
  engine under it, `sdk.patch` in the SDK's own Rust, and `std.patch` in Rust's
  own library.
- `bash.sh` builds bash 5.1.16 from wasix-org's source and `bash.patch`, with
  job control, and first the C library it is built with, wasix-libc and
  `libc.patch`.
- `programs.sh` builds `make`, `git`, `vim`, `less`, `perl`, `zsh`, `lua` and
  procps (`ps`, `top`, `free`, `uptime`, `pgrep`, `pkill`, `pidof`, `vmstat`),
  with the same C library; `programs.env` is where their sources are and what
  they must hash to. And `man`, which is mandoc, with the pages Debian 13 has
  for the commands here, C's functions and git: `programs/manpages.py` chooses.
- `pad/scripts/first/build.mjs` makes what a first Run starts from: the mirror's own
  python, started and saved ([first-result.md](../../../docs/dev/first-result.md)).
  `pack.mjs first` runs it. When `fetch-packages.mjs` brings another python the
  pad's build stops until it is made again, two minutes.
- `build.sh` runs those three, or the parts it is given, and `pack.mjs`, which
  puts what they made into the pad and names it in `built.json`.
- `pins.env` is what the engine, bash and the C library are built from. The Rust toolchain is not pinned:
  this was made with 1.103.0-nightly (9431e4e32, 23 December 2026).

All need podman, and write to `target/runtime/`.

## Changing it

1. **Change it.** A version is in `pins.env` or `programs.env`, a program's
   recipe in `programs-build.sh`. The engine, the C library and bash are changed
   in their checkouts, `target/runtime/{wasmer,sdk,libc,bash}`, and then
   `save.sh` writes the patches here from them. The recipes stop rather than
   throw away a change that was not saved.
2. **Build it:** `pad/scripts/runtime/build.sh`, or only a part, `build.sh
   engine` (4 minutes) or `build.sh zsh`. A change to the C library wants bash
   and every program built again, 8 minutes.
3. **Try it,** `npm run dev --workspace=ajar-pad`, and run the checks below.
4. **Commit** the change with `built.json`, which the build wrote.
5. **Send the files:** `./deploy/deploy.sh ajar-relay --runtime`. Nobody's pad
   changes by it: each file is named for what is in it, and no page asks for one
   yet. **Before the push**, or CI has nowhere to fetch them from, and fails.
6. **Push.** CI fetches them by their hashes, checks the pad with them, and
   deploys, as with any change.

A program new to the pad also wants a line in `pack.mjs`, and one in
`src/toolchains.ts`, or `src/runtime.ts` if every pad is to start with it.

They go together. This bash asks the engine for things only `engine.patch`
has (`proc_group_get`, `proc_job_signals` and the like, `wasix_groups.h`), so
it does not start in Wasmer's CLI, nor in the registry's SDK. The registry's
bash does start in this engine.

## What they change

Against wasmer `5bd2b7d3`, MIT:

- **Jobs.** The engine has process groups, sessions and a terminal's foreground
  group, and stops and continues a program: ctrl-z, `jobs`, `fg`, `bg`,
  `kill %1`. What a terminal's keys send goes to the group in front, and all in
  the terminal is hung up when it closes, where it used to run on unseen,
  holding its port.
- **A program that handles ctrl-z puts the terminal in order first.** The engine
  stops a program itself, and did so at once; `less` came back from `fg` with
  the terminal as the shell had it, waiting for Enter. This C library says which
  of these signals a program handles or ignores (`proc_job_signals`).
- **A program that is ended gives back what it had open.** A server waiting in
  `accept` heard no signal, was ended from outside a second later, and its port
  stayed taken: the next one said "Address in use". Waiting for a connection or
  for data now ends at a signal, and what `kill -9` ends is cleaned up after.
- **`less` leaves a signal handler with `longjmp`.** Ours unwinds the whole
  stack, which cannot be done from inside a handler, and ctrl-c ended `less`. It
  is built with the browser's own exceptions instead (`programs/longjmp.c`),
  which the engine lets through. A program built so cannot `fork`; `less` spawns.
- **Arguments and variables arrive whole**, line breaks and all. The older C
  library gives them to the engine as lines; the engine puts variables together
  again, and cannot arguments.
- **Exit codes over 78 arrive as they are.** A child's status was held as an
  error number, and those end at 78.
- **A program ended by a signal says so**: its parent's `waitpid` gives the
  signal, and a shell 128 and the signal. TERM and HUP end a program that has
  no handlers, as INT did; one that ignores a signal is not ended by it.
- **Ctrl-C ends a loop that makes no system call.** 0.19 stopped the image that
  `exec` replaced from taking the signal, and nothing else did. One still
  unheard after a second now ends the program.
- **A program's own handler runs while it waits**, and the wait ends with
  EINTR: a read, a poll, `waitpid`. The wait ended the program first.
- **Ctrl-C is a signal at Python's prompt.** GNU readline takes characters
  singly and leaves the signals on, which the older C library does not pass on.
- **`abort()` inside a handler ends the program.** The C library's default
  action is that call, and it came back to the same handler for ever.
- **A forked child hears signals**, from its first moment. Its instance had no
  callback, and then the signal a parent sent at once (`sleep 9 & kill %1`) was
  taken with the ones it must not inherit, and lost.
- **A signal's default action is a death by that signal** for a program with
  handlers of others, bash before its `exec` among them: the C library exits
  with a code of its own that the engine reads as one. It was exit 127.
- **`epoll` says what a pipe holds**, not only what arrives while it is asked:
  what was there already, what a short read left, and that the last writer has
  gone. asyncio waited for ever for the output of a program it had started.
- **A script whose `#!` names a program that is not there** is that error, and
  is not run by bash instead.
- **`set +o vi` gives the usual keys back**, and does not turn line editing off:
  the page edits the line, and without it bash read the rest of a typed line from
  the keyboard. bash's repository keeps the C made from its `.def` files, and
  that is what is compiled: a change goes in both.
- **Files by number**: `exec 3< file`, `/dev/fd/3`, `<( )` and `>( )`. The
  first three numbers after stderr were the sandbox's own folders'.
- **A pipe is a stream, not "unknown"**, to a WASIX program: `node … | sort`
  printed nothing. A plain WASI one is told unknown still, or Common Lisp
  prints nothing.
- **`/dev/tty` is the terminal**, for reading and writing, whatever the program's
  own input and output are. It was an empty file.
- **A file's time is when it last changed.** It was when it was made, for good:
  `make` rebuilt nothing.
- **`select()` takes a third set**, and says nothing is in it, where it refused;
  **`setsid()`** gives a group of its own; and **`stat`** gives a file modes
  (755), where it gave none and vim called every file read-only.
- **Timers** (`alarm`, `setitimer`) for programs built with this C library.
- **Threads.** The engine's own list of what to tell every thread of a program
  could wait on itself, and a module first loaded in a thread — numpy, by a
  worker — stopped the program for good (`linker/sync/bus.rs`).
- **`/proc`**: what is running, with its command, parent, state, memory and the
  time it has worked; the machine's load, memory and uptime. `ps` and `top` are
  Linux's own, reading it.
- **How long a program has worked** is counted, waiting left out: `time`,
  `times`, `getrusage`, and `clock_gettime` for a process and a thread.
- **SIGCHLD** is sent when a child ends, and is heard before `waitpid` returns.
  zsh waits for nothing else.
- **A signal never runs a handler while the stack is being put back** after a
  wait. What the handler ran was taken for part of that, and ended the program.
- **Ctrl-C at a program that reads single keys** is a signal if the program left
  `ISIG` on, as `top` does, and a key if not. This C library says which, in a
  byte the terminal's record does not use; for an older one it is as it was.
- **A pipe with several readers wakes them all.** It woke the last to ask, and
  four processes at one lock stopped.
- **The page's thread never sleeps at a lock.** A browser does not let it, and
  Rust's locks do: a key pressed as a program printed met one at the terminal's
  output, trapped ("Atomics.wait cannot be called in this context") with the lock
  held, and the shell was dead. Seven pads printing with keys held down lost six
  shells in half a minute. `std.patch` has Rust's own library ask first, and the
  page goes round until the lock is free (`page_wait.rs`). Cargo does not rebuild
  that library because it changed, so `engine.sh` makes it, and `waits.mjs` looks
  in what was built.
- **A folder is listed once for each reading of it.** It comes in parts of about a
  hundred names, and was listed and sorted again for every part: 2,000 names took 36
  ms and take 1. A program that deleted what it was given moved the rest along, and
  as many were never seen: 451 of 1,000 files left by a loop over `os.scandir`. And
  each name comes with its inode number, which was 0, so that the C library asked for
  the `stat` of every one.
- **A read copies what it read.** The program's whole buffer was copied to the engine
  and back for each: `cp`, which asks for a megabyte at a time, took a millisecond
  for a file of one byte. A pipe gives 64 KB at most to one read, as on Linux.
- **`/tmp` is one for all shells** (`sdk.patch`), and lasts as long as the page.
- **A signal that came just before a wait for a key ends it.** Its handler ran as the
  wait began, and the program then slept on what the handler had wanted it to see,
  until the next key. `read` had this right and `select` and `poll` not. A plain
  sleep still goes on: the older C library has no word for being woken.
- **A `select` of under a second waits.** The C library made any with no whole
  seconds into "do not wait", and what looked for a key ten times a second spun.
- **`perl`'s `select` waits for the files it is given.** Its sets are rows of bits and
  this C library's a list of numbers, so it waited for none: `IO::Select` never saw
  anything to read (`programs/perl-select.c`).
- **`vim` does not stop for a key nobody owes it.** Asked not to wait, it takes the
  time gone by from 0 and hands on what is left, where -1 is for ever: with one
  millisecond gone, ctrl-z or `:q!` stood until the next key, one time in some sixty.
  It is vim's own, still in its newest source on 29 December, and mended as it is
  built (`programs-build.sh`).
- **A tab does not run out of room for programs.** Chrome sets aside ten gigabytes
  of addresses for each program's memory and has them for 124 in a tab, and one
  that is over counts until every worker has collected its garbage, which idle ones
  hardly do. The first refused ended every program there was, after some hundreds of
  commands or with a few pads open. Now all collect when one is refused, and it is
  asked for again (`utils/room.rs`); with truly none to be had, `fork` says "try
  again", as on Linux, and a program that cannot be started is only that program's
  failure, exit 126.

## Known faults

- `signal.alarm` and `setitimer` do nothing in Python and what else has the
  older C library: it passes the interval as 0, which is also how one is
  cancelled.
- A handler that returns cuts Python's `time.sleep` short. That library calls
  any interruption "not supported", so the engine says the sleep is over.
- A program with the older C library is not told of SIGCONT, nor of ctrl-z: it
  is stopped and goes on. That library ends it for either.
- Processes share no memory (`MAP_SHARED`, `shm_open`). `multiprocessing`'s
  locks are made of pipes for that (`src/tools/_padlocks.py`); its `Value`,
  `Array` and `Barrier` say they cannot be sent.
- Python cannot `fork`: the registry's is not built for it. `subprocess` and
  `multiprocessing` start a python afresh.
- A path relative to a folder a program has open as number 3 (`openat(3, …)`)
  starts from `/`: 3 is how the C library says the root. Nothing here does it.
- A Python program waiting at a bare `Lock.acquire()` does not hear ctrl-c. An
  Event, a Condition and a Queue do (`src/tools/sitecustomize.py`).
- A socket does not say what kind it is (`SO_TYPE`), so Python's
  `socket.socket(fileno=n)` fails; `socket.fromfd`, which is told, works.
- There are no file locks: `fcntl(F_SETLK)` is refused.
- Perl's exit code for a module it cannot find is 44, not 2: it is an error
  number, and WASI has its own.
- Files have no modes of their own: `chmod` and `umask` do nothing, and any file can be run.
- Once, on 25 December, `vim` came back from `fg` in insert mode. Not seen again
  in 80 tries, on a busy machine too, nor explained.

## What it is held to

`pad/scripts/shell-check.mjs`, `terminal-check.mjs`, `user-check.mjs`,
`browser-check.mjs`, `programs-check.mjs` and `preview-check.mjs`, all of which
pass with it. The last needs a build of its own (its first lines say which) and
is easily left out: on 25 December it was, and only CI found that a server ended
with ctrl-c kept its port.

## Licences

The SDK is under Wasmer's modified MIT licence, the engine MIT. Bash is GPL-3:
shipping the binary means offering its source, which is the commit in
`pins.env`, `bash.patch`, and this folder. The C library is MIT and, in part,
Apache-2.0 with LLVM's exception. Of the programs, make and less are GPL-3, git
GPL-2 and procps GPL-2 or later with an LGPL library, so the same goes for them:
their sources are the archives in `programs.env`, and every change to them is in
`programs-build.sh` and `programs/`. Perl is under the Artistic licence or the
GPL, vim under its own, zsh under one like MIT's, lua and ncurses MIT, zlib its
own, mandoc ISC. A manual page is under its program's licence, or for C's
functions the one it states; their sources are the packages in `programs.env`.
