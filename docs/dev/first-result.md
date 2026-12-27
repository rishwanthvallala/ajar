# A newcomer's first result in half a second

As of 27 December 2026: what was asked before building anything, and what it
answered. Nothing here is in the pad yet.

A first Run takes 6.4 s from the button at 25 Mbit/s and fetches 15.5 MB after the
page ([performance.md](performance.md)). Half a second there is 1.5 MB, the engine's
1.2 MB included, so the usual way cannot reach it however well it is compressed.
Two things had to be true for another.

## Can a started Python be saved and restored? Yes

`scripts/experiments/saved-python.mjs` starts the pad's own `python.wasm` (3.13, as
the registry builds it), copies its memory, and puts that into a new instance that
never started. Nothing is on the stack when it is copied: the module exports
Python's C functions, so it is started by `Py_InitializeEx` and used by a second
call, and needs no `fork`, for which it is not built.

| On an M-series Mac, in Node | |
|---|---:|
| Python started the usual way, the first time | 70 ms, 23 files opened |
| Restored, to the first line printed | 8 to 14 ms, none |
| Memory that is not empty | 5.96 MB, 1.88 MB with brotli |
| …of that, what the module itself does not hold | 1.73 MB, 432 KB |
| With `re`, `json`, `collections`, `datetime` and more imported first | 3.65 MB, 927 KB |

Sixteen programs, with tracebacks, deep recursion, `decimal`, dataclasses and files
among them, printed the same in both. Besides memory it wants four numbers: the
stack pointer, and three globals of the module's own that it does not export.

## Is most of Python left alone? Yes

Each of its 31,451 functions was made to say when it is first entered.

| From the saved copy | Functions | Code | brotli |
|---|---:|---:|---:|
| `print("hi")` | 689 | 484 KB | 106 KB |
| `json`, `re`, `csv`, `dataclasses`, one at a time | 1,450 to 1,850 | 0.8 to 1.1 MB | 190 to 232 KB |
| All sixteen programs | 2,351 | 1.4 MB | 293 KB |
| The module | 31,451 | 11.8 MB | 2.8 MB |

## What that points to

A first Run that waits for neither the engine nor the package: a small host in a
worker, some tens of kilobytes, that answers the system calls Python makes; the
module with only the functions programs use; and the saved copy. The rest comes
behind it, and the pad goes on as it does today.

- **A function that is not there** stops its program, which can wait, being in a
  worker, while the rest of the code is fetched; then it goes on.
- **A system call the small host does not have** (a socket, a thread, a program
  started) cannot be answered half way by the engine. Either the host learns it, or
  a program that could make one is sent the usual way from the start.
- **Data that is not there cannot stop anything**: a read gives zeros. The module's
  own data is 1.45 MB of the 1.88, text encodings, OpenSSL and SQLite among them. A
  piece may be left out only where nothing but left-out functions refer to it, and
  is fetched with them. The linker's own tables say who refers to what.

## Not known

- The same in Chrome, Firefox and Safari, on a slow machine: Node on a fast one was
  asked.
- `numpy` and `pandas`, which bring libraries of their own at run time.
- What of the environment a saved copy freezes and has to be told again: `os.environ`,
  the arguments, the folder, the seed of string hashes, and the clock.
- What real programs use. These sixteen were written to find faults, and say
  nothing of how often a function is missing.
