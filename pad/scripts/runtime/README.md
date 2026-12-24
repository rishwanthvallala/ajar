# The pad's runtime and its bash, built here

As of 25 December 2026. **Nothing the pad ships is built from this yet**: it
runs the registry's `@wasmer/sdk` 0.18.0 and `wasmer/bash` 1.0.25.

- `engine.sh` builds `@wasmer/sdk` 0.19.1's wasm, with `engine.patch` in the
  engine under it and `sdk.patch` in the SDK's own Rust.
- `bash.sh` builds bash 5.1.16 from wasix-org's source and `bash.patch`, with
  job control, and first the C library it is built with, wasix-libc and
  `libc.patch`.
- `pins.env` is what they are built from. The Rust toolchain is not pinned:
  this was made with 1.103.0-nightly (9431e4e32, 23 December 2026).

Both need podman, and write to `target/runtime/`.

The two go together. This bash asks the engine for things only `engine.patch`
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
- **Files by number**: `exec 3< file`, `/dev/fd/3`, `<( )` and `>( )`. The
  first three numbers after stderr were the sandbox's own folders'.
- **A pipe is a stream, not "unknown"**, to a WASIX program: `node … | sort`
  printed nothing. A plain WASI one is told unknown still, or Common Lisp
  prints nothing.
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
- Files have no modes: `chmod` and `umask` do nothing, and any file can be run.
- Once in some 250 starts, on 24 December, a pad's page said "Atomics.wait
  cannot be called in this context" as it opened. Not seen again, nor explained.

## What it is held to

`pad/scripts/shell-check.mjs`, `terminal-check.mjs`, `user-check.mjs` and
`browser-check.mjs`, all of which pass with it.

## Licences

The SDK is under Wasmer's modified MIT licence, the engine MIT. Bash is GPL-3:
shipping the binary means offering its source, which is the commit in
`pins.env`, `bash.patch`, and this folder. The C library is MIT and, in part,
Apache-2.0 with LLVM's exception.
