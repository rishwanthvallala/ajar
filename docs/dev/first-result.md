# A newcomer's first result in half a second

As of 28 December 2026. A first Run no longer waits for the runtime: Python, started
beforehand and saved, runs it on a small host in a worker, and the runtime comes behind
it. From the button to the first output, in the perf lab, nothing cached:

| | before | now |
|---|---:|---:|
| 25 Mbit/s, 20 ms (`cable`) | 6.6 s | **0.83 s** |
| 1.6 Mbit/s, 150 ms (`slow`) | 83.9 s | **9.5 s** |
| `cable`, once the page has settled | 1.35 s | **0.26 s** |
| `cable`, a returning visitor | 0.97 s | **0.27 s** |
| Fetched by then, the page included | 17.7 MB | 3.0 MB |

Medians of three on 28 December, on battery, the build before and this one in turn; but
for `slow`, one run, and the settled page, whose "before" is November's baseline.
Half a second was the aim, and is not met on `cable`: 1.6 MB is half a second there by
itself. The second Run is the one that now starts Python in the runtime, and is 56 ms
slower than it was, once. A visitor who never presses Run fetches 1.6 MB more than
before, after the page has settled and at a low priority.

What follows is what was asked before building anything, what was built, and what it
does not do.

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

## What was built

| | |
|---|---|
| `pad/scripts/first/build.mjs` | makes the files from the mirror's own python, and holds them to it |
| `pad/src/first/host.ts`, `image.ts` | the small host; the saved copy put back and a program run in it |
| `pad/src/first/worker.ts`, `first-run.ts` | the worker's side and the page's |
| `App.runFirst`, `leave`, `saveFirst` | what a Run does with it (`pad/src/app.ts`) |

| Fetched | brotli |
|---|---:|
| `first.wasm`: 8,509 of Python's 31,451 functions | 716 KB |
| `first.mem`: its memory, started | 862 KB |
| `rest.wasm`, `rest.mem`: only for a program that wants more | 3.4 MB |
| `lib/`: the modules a program imports, a file each | some KB |

They go to the live site as the engine does, an archive `built.json` names, and
`runtime/built.mjs` refuses one that was not made from the python the mirror has.

- **A function left out is a stand-in** that asks for the rest and then calls it through
  a second table. The rest is Python's code untouched, over the same memory. That
  is right only because its three changeable globals are set as it starts and never
  after; the build stops if that stops being so.
- **Ctrl-c is three bits** in Python's memory, which is shared, so the page can set them
  in a program that never asks for anything.
- **What the small host cannot do it does not refuse**, which a program would take for an
  answer: it stops, and the runtime runs the program again from its start. What was on
  the screen is not shown twice if it comes again the same; if it does not, a grey line
  says so and all of it is shown.
- **It runs on a copy of the pad's files.** What it changed is put into the sandbox as a
  command's doing, and published from there as any command's is, so an edit typed
  meanwhile is merged. The program's `/tmp` goes to that terminal's shell, which is the
  only one that has it.
- **What it imports comes at once with Python**, not a file at a time as it gets there:
  the build writes down which files each module opens (`ahead.json`).
- **Not every Run.** One with a `requirements.txt`, one that imports what is not in
  Python's own library or is known to want the runtime (`subprocess`, sockets), and one
  in a browser without WebAssembly's newer exceptions, Chrome before 137 among them,
  goes the way it always did.

**The memory was 1,690 KB, and half of it was nothing a program needs:**

- *What only left-out functions read*. A function that is not there says so, and
  bytes that are not there do not, so this has to be right. Everything the kept code
  names, or Python has an address of, is followed; the rest is left out. The first
  tries were wrong and mostly looked right. So `CHECK=1` watches every read the small
  module makes; it found three mistakes the programs' output did not show.
- *What had been freed*, 121 KB: a block keeps its old bytes. They are cleared.
- *The frozen modules*, but for three often wanted. Their one reader looks whether what it
  is to read is there, and asks for the rest if not.

## Is it the same Python?

288 programs print the same as on the whole module to the letter, with the same clock
and the same random numbers, and nothing left out was read. 200 of them were written on
28 December by somebody told nothing of how this works, as people would write them in a
pad: first weeks, interviews, tutorials, 34 that end in an error, 28 that ask for input.

**How often a program wants the rest** they answered too, and it was too often: 87 of the
200, most for want of three small functions. So every other one of them is now part of
what chooses the functions (`ordinary.txt`), with the short functions linked beside those
that are used, and the other hundred (`unseen.txt`) only counts. It was 44 of the hundred
and is 18, for 100 KB. What is left is threads, SQLite, `hashlib`, and single functions of
a wide library. **Nothing is to be added for the sake of a program in `unseen.txt`**, or
it says nothing any more.

`first-check.mjs` is the same question of the pad ([testing.md](testing.md)), and was
passed in Chromium, Firefox and WebKit.

## Not known, and not done

- What people's programs are. These were made up, if by somebody else.
- `numpy` and `pandas`, which are the runtime's still; so is every language but Python.
- How it is on a slow machine and a phone.
- The 330 ms between what the line takes and what is seen on `cable`: the page's own last
  files, two journeys of 40 ms, and 60 ms to start.
