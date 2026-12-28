import beside, sys
from pack import inner, NAME
from pack.inner import Thing as Other
import pack.inner as again
print(beside.add(2, 3), NAME, inner.Thing("a"), Other is again.Thing)
print(sorted(n for n in sys.modules if n.startswith(("beside", "pack"))))
print(beside.__file__, beside.__name__, __name__)
try: import nowhere
except ModuleNotFoundError as e: print(e)
try: from beside import missing
except ImportError as e: print(e)
try: import broken
except SyntaxError as e: print(e)
