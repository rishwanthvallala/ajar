from abc import ABC, abstractmethod
from dataclasses import asdict, dataclass, field, replace
from enum import Enum, IntEnum, auto
from typing import Dict, Generic, List, NamedTuple, Optional, Protocol, TypeVar, Union
import copy, contextlib
class Shape(ABC):
    count = 0
    def __init__(self, name): self.name = name; Shape.count += 1
    @abstractmethod
    def area(self) -> float: ...
    @property
    def label(self): return f"{self.name}:{self.area():.1f}"
    @classmethod
    def made(cls): return cls.count
    @staticmethod
    def help(): return "shapes"
    def __repr__(self): return f"<{type(self).__name__} {self.name}>"
class Square(Shape):
    def __init__(self, side): super().__init__("square"); self._side = side
    def area(self): return self._side ** 2
    @property
    def side(self): return self._side
    @side.setter
    def side(self, v):
        if v < 0: raise ValueError("negative")
        self._side = v
    def __eq__(self, o): return self._side == o._side
    def __lt__(self, o): return self._side < o._side
    def __hash__(self): return hash(self._side)
    def __add__(self, o): return Square(self._side + o._side)
    def __len__(self): return int(self._side)
    def __getitem__(self, i): return self._side * i
    def __iter__(self): return iter([self._side] * 4)
    def __contains__(self, x): return x == self._side
    def __call__(self): return "called"
    def __bool__(self): return True
    def __str__(self): return "sq"
    def __enter__(self): return self
    def __exit__(self, *e): print("left", e[0]); return False
s = Square(3); s.side = 4
print(s, repr(s), s.label, Shape.made(), s.help(), s == Square(4), sorted([Square(3), Square(1)]), s + s, len(s), s[2], list(s), 4 in s, s(), {s: 1}, hasattr(s, "x"), getattr(s, "name"), vars(s), isinstance(s, Shape), issubclass(Square, Shape), Square.__mro__)
with s as t: pass
try: Shape("x")
except TypeError as e: print(e)
@dataclass(order=True)
class Item:
    name: str
    price: float = 1.0
    tags: List[str] = field(default_factory=list)
    def total(self, n): return self.price * n
i = Item("pen", 2.5); i.tags.append("x"); print(i, asdict(i), replace(i, price=3), i == Item("pen", 2.5, ["x"]), sorted([Item("b"), Item("a")]), i.total(3))
@dataclass(frozen=True)
class Point: x: int; y: int
try: Point(1, 2).x = 3
except Exception as e: print(type(e).__name__, e)
class Color(Enum): RED = 1; GREEN = auto()
class Level(IntEnum): LOW = 1; HIGH = 2
print(Color.RED, Color["GREEN"], Color(1).name, list(Color), Level.HIGH > 1)
class Row(NamedTuple): a: int; b: str = "z"
T = TypeVar("T")
class Stack(Generic[T]):
    def __init__(self) -> None: self.items: List[T] = []
    def push(self, x: T) -> None: self.items.append(x)
    def pop(self) -> Optional[T]: return self.items.pop() if self.items else None
class Node:
    __slots__ = ("value", "next")
    def __init__(self, value, next=None): self.value, self.next = value, next
st = Stack[int](); st.push(1); print(Row(1), st.pop(), st.pop(), Node(1).value)
a = [1, [2, 3]]; b = copy.deepcopy(a); c = copy.copy(a); a[1].append(4); print(b, c)
@contextlib.contextmanager
def tag(n): print(f"<{n}>"); yield n; print(f"</{n}>")
with tag("b") as n: print(n)
class Account:
    def __init__(self, owner, balance=0): self.owner, self.__balance = owner, balance
    def withdraw(self, n):
        if n > self.__balance: raise InsufficientFunds(f"{self.owner} has only {self.__balance}")
        self.__balance -= n
class InsufficientFunds(Exception): pass
try: Account("ann", 5).withdraw(10)
except InsufficientFunds as e: print("sorry:", e)
finally: print("done")
class Meta(type):
    def __new__(m, n, b, d): d["made"] = True; return super().__new__(m, n, b, d)
class M(metaclass=Meta): pass
print(M.made, type("Dyn", (), {"x": 1})().x)
