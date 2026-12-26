---
title: "14 — Magic Methods & Protocols"
description: "`__eq__`/`__hash__`, `__getitem__`/`__iter__`, context managers."
section: "Intermediate"
tags: ["magic", "methods", "protocols"]
---

# 14 — Magic Methods & Protocols

Python does not reserve operators like `+`, `==`, `len()`, or `with` for built-in types — every piece of core syntax dispatches through CPython's C-level type slots to double-underscore ("dunder") methods on your class. Mastering the Data Model lets your domain objects behave identically to native lists, numbers, and files while avoiding silent hash-table corruption and truthiness bugs.

**Practice goal** · Check a stream for emptiness without losing its first item.

## Quick prediction

What happens here, and why?

::code-wrapper{language="python"}
```python
print(bool(iter([])))
```
::

<details>
<summary>Check your reasoning</summary>

Prints `True`. Iterator objects define neither `__bool__` nor `__len__`, so Python falls back to default object truthiness (always `True`) without peeking at the stream. Use `next(it, sentinel)` to test emptiness safely.

</details>

## What "Magic" (Dunder) Methods Are

When you use built-in syntax or functions, CPython looks up special methods on the object's **type** (never on the instance `__dict__` directly) via fast C function-pointer slots:

| You write | Python calls | Fallback behavior |
|---|---|---|
| `repr(x)`, REPL echo, `[x]` | `x.__repr__()` | `<ClassName object at 0x...>` |
| `print(x)`, `str(x)`, `f"{x}"` | `x.__str__()` | Falls back to `x.__repr__()` |
| `len(x)` | `x.__len__()` | `TypeError` |
| `if x:` / `bool(x)` | `x.__bool__()` | `x.__len__() != 0`, else `True` |
| `a + b` | `a.__add__(b)` | If `NotImplemented`, tries `b.__radd__(a)` |
| `a == b` | `a.__eq__(b)` | If `NotImplemented`, tries `b.__eq__(a)`, else `a is b` |
| `x[i]` | `x.__getitem__(i)` | `TypeError` |
| `f(...)` | `f.__call__(...)` | `TypeError` |

## `__repr__` vs `__str__`

`__repr__` is unambiguous developer output (and what containers like `list` or `dict` always display for items); `__str__` is end-user formatting. If you only implement one, always implement `__repr__` because `str()` falls back to it, whereas `repr()` never falls back to `__str__`.

::code-wrapper{language="python"}
```python
class Money:
    def __init__(self, cents: int) -> None:
        self.cents = cents

    def __repr__(self) -> str:
        return f"Money({self.cents!r})"

    def __str__(self) -> str:
        return f"${self.cents / 100:.2f}"

m = Money(500)
print(m, [m], f"{m!r}")  # $5.00 [Money(500)] Money(500)
```
::

## Truthiness Trap: `if not obj` vs `if obj is None`

If a class defines `__len__` without `__bool__`, an empty container evaluates to `False` in boolean contexts.

**❌ Naive**: Testing optional parameters with `if not cart:` treats a caller's valid empty `Cart()` identically to `None` and silently discards their instance.

::code-wrapper{language="python"}
```python
class Cart:
    def __init__(self) -> None:
        self.items: list[str] = []
    def __len__(self) -> int:
        return len(self.items)

def bad_checkout(cart: Cart | None = None) -> Cart:
    if not cart:          # BUG: empty Cart() has len 0 -> falsy!
        cart = Cart()
    return cart
```
::

**✅ Pro**: Always test optional defaults explicitly with `is None` so custom `__bool__` or `__len__` logic never hijacks sentinel checks.

::code-wrapper{language="python"}
```python
def checkout(cart: Cart | None = None) -> Cart:
    return Cart() if cart is None else cart

c = Cart()
print(checkout(c) is c)  # True
```
::

## Equality and Hashing: `__eq__` and `__hash__`

When you define `__eq__`, CPython automatically sets `__hash__ = None` on your class. Why? Because hash tables (`dict` and `set`) require a strict invariant: **if `a == b`, then `hash(a) == hash(b)`**. Keeping the default memory-address hash would put two equal `Point(1, 2)` objects in different hash buckets.

Also notice `return NotImplemented` (never `return False`) for unknown types — that sentinel tells CPython to give the right-hand operand's `__eq__` a chance to answer.

::code-wrapper{language="python"}
```python
class Point:
    def __init__(self, x: int, y: int) -> None:
        self.x, self.y = x, y

    def __eq__(self, other: object) -> bool:
        if not isinstance(other, Point):
            return NotImplemented
        return (self.x, self.y) == (other.x, other.y)

    def __hash__(self) -> int:
        return hash((self.x, self.y))

print(Point(1, 2) in {Point(1, 2)})  # True
```
::

### Never hash mutable fields

If an object's hash changes while it sits inside a `set` or `dict`, it stays stranded in its old hash bucket — physically present in `len(s)` and iteration, yet invisible to `in` and `dict.get()`.

::code-wrapper{language="python"}
```python
class BadBag:
    def __init__(self, items: list[int]) -> None:
        self.items = items
    def __eq__(self, other: object) -> bool:
        return isinstance(other, BadBag) and self.items == other.items
    def __hash__(self) -> int:
        return hash(tuple(self.items))  # BUG: hashes mutable state!

bag = BadBag([1, 2])
seen = {bag}
bag.items.append(3)
print(bag in seen, len(seen))  # False 1 — stranded in wrong bucket!
```
::

## Container & Iteration Protocols

Implementing `__len__` and `__getitem__` delegates indexing and slicing directly to an underlying sequence. For iteration, prefer an explicit generator `__iter__` — every `for` loop calls `__iter__` fresh, making your object reusable across multiple passes (unlike a raw one-shot generator).

::code-wrapper{language="python"}
```python
class Countdown:
    def __init__(self, start: int) -> None:
        self.start = start

    def __iter__(self):
        n = self.start
        while n > 0:
            yield n
            n -= 1

c = Countdown(3)
print(list(c), list(c))  # [3, 2, 1] [3, 2, 1] — fresh generator per loop
```
::

## Operator Overloading and Reflected Methods

For `3 * v`, CPython first calls `(3).__mul__(v)`. Since `int` does not know what a `Vector` is, it returns `NotImplemented`, prompting CPython to try the reflected method `v.__rmul__(3)`.

::code-wrapper{language="python"}
```python
class Vector:
    def __init__(self, x: float, y: float) -> None:
        self.x, self.y = x, y
    def __repr__(self) -> str:
        return f"Vector({self.x}, {self.y})"
    def __add__(self, other: object) -> "Vector":
        if not isinstance(other, Vector):
            return NotImplemented
        return Vector(self.x + other.x, self.y + other.y)
    def __mul__(self, scalar: float) -> "Vector":
        return Vector(self.x * scalar, self.y * scalar)
    def __rmul__(self, scalar: float) -> "Vector":
        return self.__mul__(scalar)

print(3 * Vector(1, 2) + Vector(1, 0))  # Vector(4, 6)
```
::

## Context Managers (`__enter__` / `__exit__`) and Callables (`__call__`)

A `with` block calls `__enter__` on entry (binding its return value to `as`) and guarantees `__exit__(exc_type, exc_val, tb)` runs on exit. Returning `False` or `None` from `__exit__` lets any exception propagate normally; returning a truthy value **swallows** the exception!

::code-wrapper{language="python"}
```python
import time

class Timer:
    def __enter__(self) -> "Timer":
        self.t0 = time.perf_counter()
        return self
    def __exit__(self, exc_type, exc_val, tb) -> bool:
        self.elapsed = time.perf_counter() - self.t0
        return False  # never swallow exceptions accidentally

with Timer() as t:
    sum(range(100_000))
```
::

Defining `__call__` lets an instance act like a stateful function — ideal for configurable callbacks, policies, or class-based decorators:

::code-wrapper{language="python"}
```python
class Scale:
    def __init__(self, factor: float) -> None:
        self.factor = factor
    def __call__(self, x: float) -> float:
        return x * self.factor

double = Scale(2)
print(callable(double), double(7))  # True 14
```
::

## 💡 Tips & Tricks

- **Idiom**: Always return the singleton `NotImplemented` (not `False` and not `raise TypeError`) from binary dunders (`__eq__`, `__lt__`, `__add__`) on unknown types so Python can try the other operand's reflected method.
- **Idiom**: Decorate ordered classes with `@functools.total_ordering` — define `__eq__` plus `__lt__`, and Python synthesizes `__le__`, `__gt__`, and `__ge__` automatically.
- **Idiom**: For immutable value objects, `@dataclass(frozen=True)` generates a clean `__init__`, `__repr__`, `__eq__`, and safe tuple-based `__hash__` in two lines with zero boilerplate.
- **Debug**: Containers (`list`, `dict`, `set`) always call `__repr__` on their elements, even inside `print([...])` — if logs show `<Foo object at 0x...>`, implement `__repr__`, not `__str__`.
- **Performance**: Special methods are looked up on `type(obj)`, bypassing `obj.__dict__`. Attaching `obj.__len__ = lambda: 5` to an instance has zero effect on `len(obj)`.

## ⚠️ Edge Cases & Gotchas

- **Safety**: Returning a truthy value from `__exit__` suppresses *every* exception inside the `with` block (including `KeyError` or `TypeError` bugs) unless you explicitly check `exc_type` first.
- **Gotcha**: Defining `__eq__` without `__hash__` silently sets `__hash__ = None`, causing `TypeError: unhashable type` the first time an instance enters a `set` or `dict` key.
- **Safety**: Mutating any field used by `__hash__` after inserting an object into a `dict` or `set` strands the entry in the wrong bucket — lookups return misses while `len()` still counts it.
- **Gotcha**: Classes implementing only `__getitem__` (without `__iter__`) trigger a legacy sequence-iteration fallback calling `__getitem__(0)`, `(1)`, ... until `IndexError`. On dict-like keys, `0` raises `KeyError` instead of stopping cleanly!
- **Gotcha**: Raising `NotImplemented` (`raise NotImplemented`) raises `TypeError: exceptions must derive from BaseException`! `NotImplemented` is a return sentinel; `NotImplementedError` is the exception for abstract methods.

## 🔍 Spot the Bug

A caching layer keys entries by `CacheKey`. Lookups miss even when querying the exact mutated parameters, yet `len(cache)` stays `1`. Why?

::code-wrapper{language="python"}
```python
class CacheKey:
    def __init__(self, params: dict[str, int]) -> None:
        self.params = params
    def __eq__(self, other: object) -> bool:
        return isinstance(other, CacheKey) and self.params == other.params
    def __hash__(self) -> int:
        return hash(tuple(sorted(self.params.items())))

key = CacheKey({"page": 1})
cache = {key: "hit"}
key.params["page"] = 2
print(cache.get(CacheKey({"page": 2})), len(cache))
```
::

<details>
<summary>Answer</summary>

Prints `None 1`. `cache[key] = "hit"` stored `key` in the hash bucket for `{"page": 1}`. Mutating `key.params["page"] = 2` in place changed `hash(key)` without re-bucketing it inside `cache`. Looking up `{"page": 2}` probes the new bucket (empty), while looking up `{"page": 1}` probes the old bucket where `key.__eq__` now fails because `key.params` holds `2`!

Fix: freeze key data at construction time so `__hash__` can never drift:

::code-wrapper{language="python"}
```python
class CacheKey:
    def __init__(self, params: dict[str, int]) -> None:
        self._items = frozenset(params.items())
    def __eq__(self, other: object) -> bool:
        return isinstance(other, CacheKey) and self._items == other._items
    def __hash__(self) -> int:
        return hash(self._items)
```
::

</details>
