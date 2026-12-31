# How fast the pad's Python is

As of 31 December 2026. Measured first because nothing had been: a compiler inside the
pad's CPython is proposed, at 3× the speed of today's over the whole of pyperformance, and
its first gate is `richards` and `deltablue` ahead of installed Python. None of that is
built. The pad's Python is the registry's 3.13.15, as before.

**It takes 1.59× as long as installed Python**, the geometric mean of 76 timings from 46
of pyperformance 1.14.0's 73 benchmarks. The guess had been 2.24×, which was Pyodide's 3.14
on another machine.

| Slower by | Which |
|---|---|
| about even (0.9–1.2×) | `pidigits`, `argparse`, `unpack_sequence`, base16, **`deltablue` 1.19×** |
| 1.2–1.6× | most of the interpreter's work: `nbody` 1.35×, **`richards` 1.38×**, `fannkuch` 1.46×, `generators`, `chaos`, `pyflate`, `raytrace`, `pickle`, the `asyncio` trees |
| 1.6–2.1× | `float`, `nqueens`, `regex_*`, `json_dumps`, `spectral_norm`, `scimark_fft`, `logging`, base32 |
| more | `mdp` 2.5×, **`pathlib` 7.3×** |

So the gate wants 1.2× on `deltablue` and 1.4× on `richards`, and 3× over all would be
1.9× ahead of installed Python. `pathlib` asks the file system for everything it does, so
a compiler would not mend it. [What did](#pathlib-was-a-folder-listed-over-and-over).

## What a better build gives: 13 to 15%, and no more

Asked for its own settings (`sysconfig`), the pad's Python says `-O3` and neither
`--enable-optimizations` nor `--with-lto`, both of which installed Python has. So the same
source, CPython 3.13.15, was built for WebAssembly here in three ways by the same compiler,
clang 21.1.8, and timed in Node on 24 of the timings:

| | Time, today's Python being 1 |
|---|---:|
| plain, as today's | 0.99 |
| with a profile (`-fprofile-instr-use`) | 0.96 |
| with a profile and link-time optimisation | **0.87–0.89**, timed twice |
| today's file put through `wasm-opt -O3`, 134a | no difference beyond noise, on 5 of them |
| CPython 3.14, its profile and link-time optimisation | 0.89 |
| the same with 3.14's `--with-tail-call-interp` | **1.38** |

`richards` came to 0.86 and `deltablue` to 0.93, which leaves them about 1.2× and 1.1× as
long as installed Python: nearer the gate and not through it. The plain build being today's
speed is what makes the others worth believing: it has no numpy, no threads and is not a
module others load into, and none of that costs anything here.

The profile was made by running CPython's own training list natively and used for
WebAssembly, which works because it is kept by the shape of the source. Nothing of this is
in the pad. The recipe of the registry's Python names a repository that is not public
(`wasix-org/wasinix`), so ours would start from their older public one, and would have to
load the same numpy, pandas and pip wheels.

**Tail calls are slower here**, by half: 3.14's other main loop, a function for each
instruction that ends by calling the next, wants a calling convention WebAssembly has not
got (`preserve_none`, taken out to build it), and V8 made 1.55× the time of the ordinary
loop of it.

## What a compiler could take away

Where today's Python spends its time, by V8's profile, in per cent:

| | The interpreter's loop | Attributes and names | Making and freeing objects | Numbers | The rest |
|---|---:|---:|---:|---:|---:|
| `richards` | 64 | 17 | 2 | 1 | 16 |
| `deltablue` | 55 | 5 | 7 | 1 | 31 |
| `go` | 66 | 8 | 5 | 4 | 16 |
| `nbody` | 66 | 0 | 11 | 14 | 8 |
| `chaos` | 51 | 2 | 10 | 12 | 25 |
| `raytrace` | 50 | 1 | 12 | 7 | 29 |
| `pyflate` | 49 | 0 | 16 | 8 | 27 |
| `hexiom` | 55 | 2 | 5 | 4 | 33 |
| `nqueens` | 40 | 3 | 15 | 2 | 40 |
| `float` | 35 | 0 | 16 | 10 | 38 |

The loop is 53% on average, and these ten are Python through and through. So a compiler
that made the loop cost nothing at all would make them 2.1× as fast, and only one that also
does away with objects, their counts and the frames of calls goes past that.

- **The gate can be met.** `richards` with the better build is at about 1.2× installed
  Python, and taking away half its loop would put it ahead.
- **3× over the whole suite looks out of reach.** `regex_*`, `pickle`, `json`, `decimal`,
  `sqlite`, `xml_etree` and their like, about a third of the timings, are C already and a
  compiler of Python leaves them where they are; the others would have to be nearly 5×
  as fast to carry them. This is arithmetic from the table and not a measurement of a
  compiler, of which there is none.

## How it was measured

```sh
npx vite build && PYTHON=/path/to/python3.13 node pad/scripts/python-perf.mjs   # 3 minutes
```

- An M3 Pro on battery, Chromium by Playwright, against Homebrew's 3.13.7, which is
  built with profile-guided and link-time optimisation. A second run of four of them gave
  the same to within 5%.
- The same files in both, each in one process that stays: `python-perf/pyperf.py` stands
  in for pyperf, which starts a process for each value. It throws the first pass away and
  keeps the median of the rest, a second's worth.
- Half the suite ran in one while the other half ran in the other, then changed over.
- The pad's clock counts in milliseconds; every pass timed is 50 of them or more.

## What it does not say

- **Firefox and Safari** are not measured, nor any slower computer.
- **27 of the suite's 73 benchmarks are left out**: most want a package from PyPI, and
  the rest start programs or listen on a socket. 3× "over the whole suite" needs those.
- Programs people write in pads are not these.

## `pathlib` was a folder listed over and over

31 December. Timed one at a time, `open`, `stat`, `mkdir` and `rename` take the pad as
long as they take this Mac, or less. Two things did not, and neither was Python's: the
engine under every program did them (`pad/scripts/runtime/README.md`, "What they change").

- **Listing a folder** of 2,000 names took 36 ms, against 0.7 on the Mac, and more by the
  square of the names: 374 ms for 8,000. It takes 1 ms, and 5.
- **Reading a small file by asking for a lot**, as `cp` and Python's `read(1 << 20)` do,
  took 0.7 ms whatever was in it. It takes 0.008.

| 3,000 small files | before | after |
|---|---|---|
| `ls` | 923 ms | 151 ms |
| `cp -r` | 3,045 ms | 541 ms |
| `grep -r` | 362 ms | 48 ms |
| `glob("**/*.py")` | 528 ms | 112 ms |
| Python, reading 64 MB from a pipe | 356 ms | 142 ms |

The same Mac, Chromium, the best of three (`cp -r` once). `pathlib` takes 1.41× what
installed Python takes, where it was 7.3; the table at the top is from before.
