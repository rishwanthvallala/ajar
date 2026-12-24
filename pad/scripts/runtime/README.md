# The pad's runtime and its bash, built here

As of 25 December 2026. **Nothing the pad ships is built from this yet**: it
runs the registry's `@wasmer/sdk` 0.18.0 and `wasmer/bash` 1.0.25.

- `engine.sh` builds `@wasmer/sdk` 0.19.1's wasm with `engine.patch` in the
  engine under it.
- `bash.sh` builds bash 5.1.16 from wasix-org's source. No job control yet.
- `pins.env` is what they are built from. The Rust toolchain is not pinned:
  this was made with 1.103.0-nightly (9431e4e32, 23 December 2026).

Both need podman, and write to `target/runtime/`.

## What engine.patch changes

Against wasmer `5bd2b7d3`, MIT:

- **Exit codes over 78 arrive as they are.** A child's status was held as an
  error number, and those end at 78.
- **A program ended by a signal says so**: its parent's `waitpid` gives the
  signal, and a shell 128 and the signal. TERM and HUP end a program that has
  no handlers, as INT did.
- **Ctrl-C ends a loop that makes no system call.** 0.19 stopped the image that
  `exec` replaced from taking the signal, and nothing else did. One still
  unheard after a second now ends the program.
- **A program's own handler runs while it waits.** The wait ended the program
  first. Sleeps, polls and `waitpid` now end with EINTR.
- **`abort()` inside a handler ends the program.** The C library's default
  action is that call, and it came back to the same handler for ever.
- **A forked child hears signals.** Its instance had no callback.
- **A pipe is a stream, not "unknown".** `node … | sort` printed nothing.

## Known faults

- With `wasmer/bash` 1.0.25, `sleep 5 & kill $!; wait $!` hangs. It began with
  the change for forked children; why is not known.
- Ctrl-C on `while true; do sleep 1; done` ends the whole shell, as it does in
  the pad today.

## Licences

The SDK is under Wasmer's modified MIT licence, the engine MIT. Bash is GPL-3:
shipping the binary means offering its source, which is the commit in
`pins.env`, `bash.patch` when there is one, and this folder.
