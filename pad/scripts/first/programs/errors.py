import sys, traceback, warnings
def attempt(f):
    try: f()
    except Exception as e: print(type(e).__name__, "-", e)
    else: print("fine")
    finally: pass
class Oops(Exception):
    def __init__(self, code): super().__init__(f"code {code}"); self.code = code
def raiser(): raise Oops(3)
for f in [lambda: 1 / 0, lambda: int("x"), lambda: [][1], lambda: {}["k"], lambda: None.foo, lambda: "a" + 1, lambda: undefined, lambda: open("nope.txt"), lambda: __import__("nope"), raiser, lambda: next(iter([])), lambda: len(5), lambda: (1, 2).append(3), lambda: float("abc"), lambda: [1, 2].index(9), lambda: print(1, foo=2), lambda: eval("1 +"), lambda: "abc".foo(), lambda: b"\xff".decode(), lambda: "€".encode("ascii"), lambda: (lambda x: x)(), lambda: math.sqrt(1), lambda: exec("assert False, 'no'")]: attempt(f)
try:
    try: 1 / 0
    except ZeroDivisionError as e: raise ValueError("wrapped") from e
except ValueError: print(traceback.format_exc())
warnings.warn("careful")
print("to stderr", file=sys.stderr)
def deep(n): return deep(n + 1)
try: deep(0)
except RecursionError as e: print(e)
try: raise ExceptionGroup("many", [ValueError(1), TypeError(2)])
except* ValueError as g: print(g.exceptions)
except* TypeError as g: print("t")
def outer():
    values = [1, 2, 3]
    return values[10]
outer()
