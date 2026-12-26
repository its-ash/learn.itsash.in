---
title: "10 — Functional Programming"
description: "`lambda`, `map`/`filter`/`reduce`, `functools` (`partial`, `lru_cache`, `wraps`)."
section: "Intermediate"
tags: ["functional", "programming"]
---

# 10 — Functional Programming

In CPython, functions are first-class heap objects (`PyFunctionObject`) just like integers or dictionaries — you can store them in dispatch tables, pass them as sort keys, pre-bind their arguments, or wrap them with memoization caches. Python blends functional tools (`lambda`, `functools`, `operator`) with comprehensions rather than forcing pure functional chains everywhere. A seasoned engineer knows where `partial` and `lru_cache` eliminate pages of boilerplate — and where caching an instance method silently pins thousands of dead objects in RAM.

**Practice goal** · Filter missing sensor readings without discarding valid `0` measurements, and memoize pure functions safely.

## Quick prediction

What happens here, and why?

::code-wrapper{language="python"}
```python
print(list(filter(None, [0, False, None, "", 2])))
```
::

<details>
<summary>Check your reasoning</summary>

Prints `[2]`. Passing `None` as the first argument to `filter(None, iterable)` does **not** mean "remove `None` values" — it means "keep only items whose `bool(item)` is `True`," silently stripping valid `0`, `0.0`, `False`, and `""` entries! Use `[x for x in items if x is not None]` to drop only `None`.

</details>

## Functions as First-Class Values

Referencing `shout` hands around the function object itself; adding `()` invokes it. Storing callables in a `dict` replaces brittle `if`/`elif` chains with an $O(1)$ dispatch table:

::code-wrapper{language="python"}
```python
def shout(text: str) -> str:
    return f"{text.upper()}!"

ops = {"loud": shout, "quiet": str.lower}
print(ops["loud"]("hi"), ops["quiet"]("HI"))  # HI! hi
print(sorted(["b", "A"], key=str.lower))      # ['A', 'b'] — pass callable, NOT str.lower()!
```
::

## `lambda` & Custom Sort Keys

`lambda` creates an anonymous single-expression function — ideal for inline `key=` arguments in `sorted()`, `min()`, and `max()`. Because Python's Timsort is **stable**, items with tied keys preserve their original relative order:

::code-wrapper{language="python"}
```python
rows = [(1, "b"), (2, "a"), (1, "a")]
print(sorted(rows, key=lambda r: r[1]))         # [(2, 'a'), (1, 'a'), (1, 'b')] — stable tie
print(sorted(rows, key=lambda r: (-r[0], r[1])))  # [(2, 'a'), (1, 'a'), (1, 'b')] — desc, asc
```
::

Never assign a `lambda` to a variable (`f = lambda x: x + 1` violates PEP 8 E731). Use `def` so tracebacks show a real function name instead of `<lambda>`.

## `map` & `filter` vs Comprehensions

Both `map` and `filter` return **lazy, single-use iterators** in Python 3. When you already have a named function (`int`, `str.strip`), `map(fn, data)` is crisp; the moment you need a `lambda`, a comprehension reads cleaner:

::code-wrapper{language="python"}
```python
raw = [" 10 ", " 20 ", " 30 "]
parsed = list(map(int, map(str.strip, raw)))     # clean with existing functions
# ❌ Clunky with lambda: list(filter(lambda n: n > 15, map(lambda n: n * 2, parsed)))
# ✅ Pro comprehension:
scaled = [n * 2 for n in parsed if n * 2 > 25]
print(parsed, scaled)                            # [10, 20, 30] [40, 60]
```
::

## `functools.reduce` & Built-in Alternatives

`reduce(fn, iterable, initial)` folds a sequence left-to-right into a single accumulated value. Always pass an explicit `initial` value so empty inputs return `initial` instead of crashing with `TypeError`!

::code-wrapper{language="python"}
```python
from functools import reduce
import operator

nums = [2, 3, 4]
print(reduce(operator.mul, nums, 1))   # 24 (or better: math.prod(nums))
print(reduce(operator.add, [], 0))     # 0 — safe on empty input thanks to initial=0
```
::

## `functools.partial` — Freezing Arguments Safely

`partial(fn, *args, **kwargs)` returns a new callable with pre-filled parameters. Unlike `lambda` inside a loop, `partial` evaluates and freezes its bound arguments immediately at call time:

::code-wrapper{language="python"}
```python
from functools import partial

def power(base: int, exp: int) -> int:
    return base ** exp

square = partial(power, exp=2)
cube = partial(power, exp=3)
print(square(5), cube(5))              # 25 125
```
::

## `@lru_cache` & `@cache` — Memoization & Its Memory Trap

`@functools.cache` (unbounded, Python 3.9+) and `@functools.lru_cache(maxsize=128)` memoize pure functions by mapping `(args, kwargs)` tuples to cached outputs — turning $O(2^n)$ recursion into $O(n)$:

::code-wrapper{language="python"}
```python
from functools import lru_cache

@lru_cache(maxsize=256)
def fib(n: int) -> int:
    return n if n < 2 else fib(n - 1) + fib(n - 2)

print(fib(30), fib.cache_info().hits)  # 832040 28
```
::

### The Instance-Method `@lru_cache` Memory Leak

Never slap `@lru_cache` onto a regular method of short-lived objects! Because `self` becomes part of the cache key dictionary, the cache holds a **strong reference** to every instance that calls the method, preventing garbage collection:

::code-wrapper{language="python"}
```python
from functools import cached_property, lru_cache

class Invoice:
    def __init__(self, amounts: tuple[int, ...]) -> None:
        self.amounts = amounts

    # ❌ Leak: pins Invoice instances inside the class-level method cache!
    # @lru_cache(maxsize=1024)
    # def total(self) -> int: return sum(self.amounts)

    # ✅ Pro: cached_property stores the result on self.__dict__ and dies with self
    @cached_property
    def total(self) -> int:
        return sum(self.amounts)
```
::

## `functools.wraps` — Preserving Function Identity

Wrapping a function in a decorator without `@wraps(fn)` overwrites `__name__`, `__doc__`, and type annotations with the inner wrapper's metadata, breaking Sphinx docs, FastAPI schemas, and `pytest` introspection:

::code-wrapper{language="python"}
```python
from functools import wraps

def trace(fn):
    @wraps(fn)                         # copies __name__, __doc__, __wrapped__
    def wrapper(*args, **kwargs):
        return fn(*args, **kwargs)
    return wrapper

@trace
def ping() -> str:
    """Health check."""
    return "ok"

print(ping.__name__, ping.__doc__)     # ping Health check.
```
::

## 💡 Tips & Tricks

- **Performance**: Replace trivial `lambda` accessors in tight sorts with C-speed helpers from `operator`: `itemgetter("score")`, `attrgetter("created_at")`, and `methodcaller("lower")`.

::code-wrapper{language="python"}
```python
from operator import itemgetter

users = [{"name": "Bo", "xp": 50}, {"name": "Cy", "xp": 90}]
print(sorted(users, key=itemgetter("xp"), reverse=True))
```
::

- **Idiom**: Reach for `math.prod(nums)` instead of `reduce(operator.mul, nums, 1)` for numeric products, and `any()` / `all()` instead of `reduce(operator.or_, ...)`.
- **Debug**: Call `my_fn.cache_info()` in staging to verify `@lru_cache` hit rates — near-zero hits mean unique arguments are thrashing memory with zero speedup.
- **Safety**: Remember `@lru_cache` returns the **exact cached object reference** — if a cached function returns a `list` or `dict` and a caller mutates it, every future cache hit receives the corrupted container! Return immutable `tuple` or `frozenset` outputs from cached functions.

## ⚠️ Edge Cases & Gotchas

- **Unhashable Cache Arguments**: Passing a `list`, `dict`, or `set` to an `@lru_cache` function raises `TypeError: unhashable type` immediately — convert inputs to `tuple` or `frozenset` at the boundary.
- **Positional vs Keyword Cache Keys**: `fn(1, b=2)` and `fn(1, 2)` hash as **two distinct cache entries** in `lru_cache`, and `typed=False` (the default) treats `fn(1)` and `fn(1.0)` as the **same** cache hit!

::code-wrapper{language="python"}
```python
from functools import lru_cache

@lru_cache(maxsize=32)                 # default typed=False: 1 == 1.0!
def describe(x: int | float) -> str:
    return f"{type(x).__name__}:{x}"

print(describe(1), describe(1.0))      # int:1 int:1 — 1.0 reused 1's cached result!
```
::

- **Truthy Function Reference Trap**: Writing `if user.is_active:` instead of `if user.is_active():` never fails loudly — bound method objects are always truthy, so the `if` branch runs unconditionally!
- **One-Shot `map`/`filter`**: Like generators, iterating a `map` or `filter` object a second time silently yields nothing.

## 🔍 Spot the Bug

A permissions helper caches default role lists for speed. Why does granting `"audit"` to Alice accidentally make Bob an auditor too?

::code-wrapper{language="python"}
```python
from functools import cache

@cache
def roles_for(tier: str) -> list[str]:
    return ["read", "write"] if tier == "pro" else ["read"]

alice_roles = roles_for("pro")
alice_roles.append("audit")

bob_roles = roles_for("pro")
print(bob_roles)
```
::

<details>
<summary>Answer</summary>

Prints `['read', 'write', 'audit']`. `@cache` stores and hands back the **exact same `list` pointer** on every `"pro"` cache hit. When `alice_roles.append("audit")` mutates that list in place, the cached entry itself is mutated for all future callers.

Return an immutable `tuple[str, ...]` from cached functions so callers must copy (`list(roles_for("pro"))`) before mutating:

::code-wrapper{language="python"}
```python
@cache
def roles_for(tier: str) -> tuple[str, ...]:
    return ("read", "write") if tier == "pro" else ("read",)
```
::

</details>
