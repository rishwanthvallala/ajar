# The pad's runtime, its bash and its programs, built here

As of 25 December 2026. **Nothing the pad ships is built from this yet**: it
runs the registry's `@wasmer/sdk` 0.18.0 and `wasmer/bash` 1.0.25.

- `engine.sh` builds `@wasmer/sdk` 0.19.1's wasm, with `engine.patch` in the
  engine under it and `sdk.patch` in the SDK's own Rust.
- `bash.sh` builds bash 5.1.16 from wasix-org's source and `bash.patch`, with
  job control, and first the C library it is built with, wasix-libc and
  `libc.patch`.
- `programs.sh` builds `make`, `git`, `vim`, `less` and `perl`, with the same C
  library; `programs.env` is where their sources are and what they must hash to.
  `../build-programs.mjs` then packs them for the pad.
- `pins.env` is what the engine, bash and the C library are built from. The Rust toolchain is not pinned:
  this was made with 1.103.0-nightly (9431e4e32, 23 December 2026).

All need podman, and write to `target/runtime/`.

They go together. This bash asks the engine for things only `engine.patch`
has (`proc_group_get`, `proc_group_set`, `tty_group_get`, `tty_group_set`), so
it does not start in Wasmer's CLI, nor in the registry's SDK. The registry's
bash does start in this engine.

## What they change

Against wasmer `5bd2b7d3`, MIT:

- **Jobs.** The engine has process groups, sessions and a terminal's foreground
  group, and stops and continues a program: ctrl-z, `jobs`, `fg`, `bg`,
  `kill %1`. What a terminal's keys send goes to the group in front, and all in
  the terminal is hung up when it closes, where it used to run on unseen,
  holding its port.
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
- **A forked child hears signals.** Its instance had no callback.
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

## Known faults

- `signal.alarm` and `setitimer` do nothing in Python and what else has the
  older C library: it passes the interval as 0, which is also how one is
  cancelled.
- A handler that returns cuts Python's `time.sleep` short. That library calls
  any interruption "not supported", so the engine says the sleep is over.
- A program is not told of SIGCONT. The older library ends it for that.
- How long a program has *worked* is not known: `time` gives as `user` how long
  it took.
- A path relative to a folder a program has open as number 3 (`openat(3, …)`)
  starts from `/`: 3 is how the C library says the root. Nothing here does it.
- There are no file locks: `fcntl(F_SETLK)` is refused.
- Perl's exit code for a module it cannot find is 44, not 2: it is an error
  number, and WASI has its own.
- Files have no modes of their own: `chmod` and `umask` do nothing, and any file can be run.
- Once in some 250 starts, on 24 December, a pad's page said "Atomics.wait
  cannot be called in this context" as it opened. Not seen again, nor explained.

- Once, on 25 December, `vim` came back from `fg` in insert mode. Not seen again
  in 80 tries, on a busy machine too, nor explained.

## What it is held to

`pad/scripts/shell-check.mjs`, `terminal-check.mjs`, `user-check.mjs`,
`browser-check.mjs` and `programs-check.mjs`, all of which pass with it.

## Licences

The SDK is under Wasmer's modified MIT licence, the engine MIT. Bash is GPL-3:
shipping the binary means offering its source, which is the commit in
`pins.env`, `bash.patch`, and this folder. The C library is MIT and, in part,
Apache-2.0 with LLVM's exception. Of the programs, make and less are GPL-3 and
git GPL-2, so the same goes for them: their sources are the archives in
`programs.env`, and every change to them is in `programs-build.sh`. Perl is under
the Artistic licence or the GPL, vim under its own, ncurses MIT, zlib its own.
