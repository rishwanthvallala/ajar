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
a compiler would not mend it; why it is 7× has not been looked into.

**Part of the difference may be only how it was built.** Asked for its own settings
(`sysconfig`), the pad's Python says `-O3` and neither `--enable-optimizations` nor
`--with-lto`, both of which installed Python has. Building ours with them comes before any
compiler: it is a build and not a new part, and what it gives is not known yet.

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
