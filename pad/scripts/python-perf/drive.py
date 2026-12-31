"""drive.py <benchmarks dir> <name[:args]>... — one line of JSON for each, in this one Python."""
import json, os, runpy, sys, time, io, contextlib
here = os.path.dirname(os.path.abspath(__file__)); root = sys.argv[1]; todo = sys.argv[2:]
import pyperf
for item in todo:
    name, *args = item.split(":"); d = f"{root}/bm_{name}"; pyperf.RESULTS.clear(); t = time.time()
    sys.argv = [f"{d}/run_benchmark.py", *args]; sys.path[:0] = [d]; before = set(sys.modules); err = None
    try:
        with contextlib.redirect_stdout(io.StringIO()): runpy.run_path(sys.argv[0], run_name="__main__")
    except BaseException as e: err = f"{type(e).__name__}: {e}"[:200]
    sys.path.remove(d)
    for m in set(sys.modules) - before:
        if getattr(sys.modules[m], "__file__", None) and root in str(sys.modules[m].__file__): del sys.modules[m]
    print("@" + json.dumps({"item": item, "secs": round(time.time() - t, 1), "err": err, "got": pyperf.RESULTS}), flush=True)
