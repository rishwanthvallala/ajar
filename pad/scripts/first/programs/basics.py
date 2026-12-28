# Lists, dictionaries, sets, tuples, strings: what a first week's exercises do.
numbers = [5, 3, 8, 1, 9, 2]
print(sorted(numbers), sorted(numbers, reverse=True), max(numbers), min(numbers), sum(numbers) / len(numbers))
numbers.append(7); numbers.insert(0, 4); numbers.remove(8); numbers.pop(); numbers.extend([1, 1]); numbers.reverse(); numbers.sort(key=lambda n: -n)
print(numbers, numbers[1:3], numbers[::-1], numbers.index(9), numbers.count(1), 3 in numbers, [n ** 2 for n in numbers if n % 2])
ages = {"ann": 31, "bob": 25}
ages["cy"] = 40; ages.update(dan=19); ages.setdefault("eve", 1); del ages["bob"]
for who, age in sorted(ages.items(), key=lambda kv: kv[1]): print(f"{who:<6}|{age:>4}|{age:04d}|{age / 3:.2f}|{age:x}|{age:b}|{age * 1000:,}")
print(ages.get("zed", "nobody"), list(ages), list(ages.values()), {v: k for k, v in ages.items()}, ages.pop("ann"), "ann" in ages)
a, b = {1, 2, 3}, {3, 4}
print(a | b, a & b, a - b, a ^ b, a <= b, frozenset(a), len(a)); a.add(9); a.discard(1); print(a)
s = "  The quick brown fox, jumps over the lazy dog.  "
print(s.strip().split(), s.upper(), s.title(), s.replace("fox", "cat"), s.find("quick"), s.count("o"), "-".join("abc"), s.strip().startswith("The"), "abc".center(11, "*"), "x".zfill(4), "a,b,,c".split(","), "%s is %d years and %.1f" % ("Bo", 3, 2.55), "{0} {1!r} {0:>5}".format("a", "b"))
print(s[::-1].strip(), "".join(sorted("banana")), ord("a"), chr(8364), "é".encode(), b"\xc3\xa9".decode(), "abc" < "abd", "12".isdigit(), "ab".isalpha(), "a b".partition(" "), "x=1".rsplit("=", 1), "Ab".swapcase(), "ab".translate(str.maketrans("a", "z")))
x, *rest = (1, 2, 3); print(x, rest, (1, 2) + (3,), divmod(17, 5), 17 // 5, -17 // 5, 17 % 5, 2 ** 100, 7 / 2, round(2.675, 2), abs(-3), int("42"), float("3.5"), int("ff", 16), bin(10), hex(255), oct(8), 1e10, 1 / 3, 10 ** 20 // 7, True + 1, None is None, 3 + 4j, abs(3 + 4j))
i = 0
while True:
    i += 1
    if i == 3: continue
    if i > 5: break
    print(i, end=" ")
else: print("never")
print()
for i, (p, q) in enumerate(zip("abc", range(3, 0, -1)), 1): print(i, p, q, sep="-")
print(any([0, 1]), all([]), list(map(str, range(3))), list(filter(None, [0, 1, 2])), list(reversed([1, 2])), type(3).__name__, isinstance(3, int), id(3) == id(3), callable(print), hash("a") == hash("a"))
matrix = [[1, 2, 3], [4, 5, 6]]
print([list(r) for r in zip(*matrix)], [[sum(a * b for a, b in zip(r, c)) for c in zip(*[[1, 2], [3, 4], [5, 6]])] for r in matrix])
