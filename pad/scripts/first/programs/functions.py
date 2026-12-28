import functools, itertools, math, operator
from collections import ChainMap, Counter, OrderedDict, defaultdict, deque, namedtuple
def fact(n): return 1 if n < 2 else n * fact(n - 1)
def fib(n):
    a, b = 0, 1
    for _ in range(n): yield a; a, b = b, a + b
def many(a, b=2, *args, c, d=4, **kw): return a, b, args, c, d, kw
@functools.lru_cache(maxsize=None)
def f(n): return n if n < 2 else f(n - 1) + f(n - 2)
def timed(fn):
    @functools.wraps(fn)
    def inner(*a, **k):
        r = fn(*a, **k); print("called", fn.__name__, a, k); return r
    return inner
@timed
def add(x: int, y: int = 1) -> int:
    """Adds."""
    return x + y
def counter():
    n = 0
    def up():
        nonlocal n
        n += 1
        return n
    return up
print(fact(20), list(fib(10)), many(1, 2, 3, c=5, e=6), f(80), f.cache_info(), add(1, y=4), add.__doc__, add.__annotations__)
c = counter(); c(); print(c(), (lambda *a: sum(a))(1, 2, 3))
print(list(itertools.permutations("abc", 2)), list(itertools.combinations(range(4), 2)), list(itertools.product("ab", [1, 2])), list(itertools.chain([1], [2])), list(itertools.islice(itertools.count(5, 2), 3)), [(k, list(g)) for k, g in itertools.groupby("aabbc")], list(itertools.accumulate([1, 2, 3])), list(itertools.zip_longest("ab", "c")), list(itertools.takewhile(lambda x: x < 3, range(9))), list(itertools.repeat(1, 2)))
print(functools.reduce(operator.mul, range(1, 6)), functools.partial(pow, 2)(5), sorted(["b", "A"], key=str.lower), operator.itemgetter(1)((1, 2)))
print(Counter("mississippi").most_common(2), Counter("aab") + Counter("b"), defaultdict(list, a=[1]), OrderedDict(a=1), deque([1, 2, 3], maxlen=2), dict(ChainMap({"a": 1}, {"b": 2})))
P = namedtuple("P", "x y"); p = P(1, 2); print(p, p.x, p._replace(x=5), p._asdict())
d = defaultdict(int)
for w in "a b a".split(): d[w] += 1
print(dict(d)); q = deque(); q.append(1); q.appendleft(0); q.rotate(1); print(q.popleft(), q)
print(math.sqrt(2), math.pi, math.floor(2.7), math.ceil(2.1), math.factorial(10), math.gcd(12, 18), math.lcm(4, 6), math.sin(1), math.log(10), math.log2(8), math.log10(1000), math.hypot(3, 4), math.isclose(0.1 + 0.2, 0.3), math.comb(5, 2), math.prod([1, 2, 3]), math.degrees(1), math.atan2(1, 1), math.exp(1), math.inf, math.nan, math.isqrt(17), math.trunc(2.5))
global_total = 0
def bump():
    global global_total
    global_total += 1
bump(); print(global_total, bump.__name__)
match [1, "a", {"k": 2}]:
    case [int(n), str(s), {"k": v}]: print("matched", n, s, v)
    case _: print("no")
if (n := 5) > 3: print("walrus", n)
primes = [n for n in range(2, 60) if all(n % i for i in range(2, int(n ** 0.5) + 1))]; print(primes)
