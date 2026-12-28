import random, sys, time, os
random.seed(4)
class Board:
    WINS = [(0, 1, 2), (3, 4, 5), (6, 7, 8), (0, 3, 6), (1, 4, 7), (2, 5, 8), (0, 4, 8), (2, 4, 6)]
    def __init__(self): self.cells = [" "] * 9
    def show(self): print("\n-+-+-\n".join("|".join(self.cells[i:i + 3]) for i in (0, 3, 6)), "\n")
    def winner(self): return next((self.cells[a] for a, b, c in self.WINS if self.cells[a] != " " and self.cells[a] == self.cells[b] == self.cells[c]), None)
    def free(self): return [i for i, c in enumerate(self.cells) if c == " "]
b = Board(); turn = "X"
while b.free() and not b.winner(): b.cells[random.choice(b.free())] = turn; turn = "O" if turn == "X" else "X"
b.show(); print("winner:", b.winner() or "nobody")
def hanoi(n, a, b, c): return 0 if n == 0 else hanoi(n - 1, a, c, b) + 1 + hanoi(n - 1, c, b, a)
print(hanoi(10, "a", "b", "c"))
def quicksort(x): return x if len(x) < 2 else quicksort([y for y in x[1:] if y < x[0]]) + [x[0]] + quicksort([y for y in x[1:] if y >= x[0]])
print(quicksort([random.randint(0, 99) for _ in range(20)]))
grid = {(x, y): random.random() < 0.3 for x in range(12) for y in range(6)}
for step in range(3):
    grid = {(x, y): (n := sum(grid.get((x + i, y + j), False) for i in (-1, 0, 1) for j in (-1, 0, 1) if i or j)) == 3 or (n == 2 and grid[x, y]) for x, y in grid}
print("\n".join("".join("#" if grid[x, y] else "." for x in range(12)) for y in range(6)))
for i in range(5): sys.stdout.write(f"\r{'=' * i}> {i * 25}%"); sys.stdout.flush(); time.sleep(0.001)
print(); print("\033[1mbold\033[0m", "tab\there", 'quote "x"', r"raw\n", """multi
line""")
secret, tries = 42, 0
for guess in (50, 25, 42): tries += 1; print("higher" if guess < secret else "lower" if guess > secret else f"right in {tries}")
sieve = bytearray([1]) * 1000
for i in range(2, 32):
    if sieve[i]: sieve[i * i::i] = bytes(len(range(i * i, 1000, i)))
print(sum(sieve[2:])); print(sum(i * i for i in range(20000)), sorted((str(i) for i in range(30)), key=lambda s: (len(s), s))[-1])
