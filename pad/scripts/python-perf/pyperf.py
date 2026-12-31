"""Stands in for pyperf: runs what a pyperformance benchmark hands it, in this process, and keeps the times."""
import argparse, sys, time, os
perf_counter = time.perf_counter
RESULTS = {}
BUDGET = float(os.environ.get("BENCH_SECS", "1.0"))
def python_implementation(): return "cpython"
def python_has_jit(): return False
class Runner:
    def __init__(self, *a, add_cmdline_args=None, **k):
        self.metadata = {}; self.argparser = argparse.ArgumentParser(); self.args = None; self.timeout = None
    def parse_args(self, args=None):
        if self.args is None:
            self.args = self.argparser.parse_args(sys.argv[1:] if args is None else args)
            for k, v in dict(worker=True, quiet=False, inherit_environ=None, loops=1).items():
                if not hasattr(self.args, k): setattr(self.args, k, v)
        return self.args
    def _run(self, name, timed, inner=1):
        self.parse_args()
        loops, t = 1, timed(1)                       # the first is thrown away, as pyperf's warm-up is
        while (t := timed(loops)) < 0.05: loops = loops * 2 if t <= 0.0125 else max(loops + 1, int(loops * 0.06 / t))
        times, end = [t / loops], perf_counter() + BUDGET
        while len(times) < 3 or (perf_counter() < end and len(times) < 25): times.append(timed(loops) / loops)
        times.sort(); RESULTS[name] = times[len(times) // 2] / inner
    def bench_time_func(self, name, func, *args, inner_loops=None, **k):
        self._run(name, lambda n: func(n, *args), inner_loops or 1)
    def bench_func(self, name, func, *args, inner_loops=None, **k):
        def timed(n):
            r = range(n); t = perf_counter()
            for _ in r: func(*args)
            return perf_counter() - t
        self._run(name, timed, inner_loops or 1)
    def bench_async_func(self, name, func, *args, inner_loops=None, loop_factory=None, **k):
        import asyncio
        async def main(n):
            t = perf_counter()
            for _ in range(n): await func(*args)
            return perf_counter() - t
        self._run(name, lambda n: asyncio.run(main(n)), inner_loops or 1)
    def bench_command(self, *a, **k): raise RuntimeError("starts a program")
    def timeit(self, *a, **k): raise RuntimeError("timeit")
