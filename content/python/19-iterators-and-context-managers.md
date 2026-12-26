---
title: "19 — Iterators & Context Managers Deep Dive"
description: "The iterator protocol, `contextlib`, `itertools` deep dive."
section: "Advanced"
tags: ["iterators", "context", "managers"]
---

# 19 — Iterators & Context Managers Deep Dive

Iterators and context managers are Python's twin control-flow abstractions: iterators decouple *how values are produced* from *how loops consume them* in O(1) memory, while context managers bind *resource acquisition* to *deterministic teardown* across arbitrary exit paths. Mastering iterable-vs-iterator separation, `@contextmanager` exception semantics, `ExitStack`, and `itertools` pipelines turns brittle stateful boilerplate into composable building blocks.

**Practice goal** · Distinguish exhaustion from a final `None`.

## Quick prediction

What happens here, and why?

::code-wrapper{language="python"}
```python
it = iter([None]); print(next(it, None), next(it, None))
```
::

<details>
<summary>Check your reasoning</summary>

Prints `None None`. When `None` is a valid element in the stream, passing `None` as the default to `next(it, default)` makes exhaustion indistinguishable from data. Allocate a private sentinel (`_END = object()`) and check `val is _END` instead.

</details>

## Iterable vs Iterator (Why One Loops Twice and One Dies)

CPython separates two roles so containers can be looped over repeatedly by independent consumers:

| Role | Required Methods | Reusable across `for` loops? | Examples |
|---|---|---|---|
| **Iterable** | `__iter__()` returning a *fresh* iterator | **Yes** | `list`, `dict`, `range`, custom container |
| **Iterator** | `__iter__()` returning `self`, plus `__next__()` | **No** — single-pass cursor! | `iter([...])`, generator `(x for x in ...)`, open file |

Every `for x in src:` loop compiles to calling `it = iter(src)` once, then looping `next(it)` until `StopIteration` breaks the loop. Implementing `__iter__` as a generator method on an **iterable** class gives you multi-pass reusability without writing a separate cursor class:

::code-wrapper{language="python"}
```python
class RangeSquares:
    def __init__(self, limit: int) -> None:
        self.limit = limit

    def __iter__(self):               # returns a brand-new generator iterator each call!
        for n in range(self.limit):
            yield n * n

sq = RangeSquares(3)
print(list(sq), list(sq))             # [0, 1, 4] [0, 1, 4]
```
::

### Subtle iterator mechanics pros exploit (and watch out for)

Passing the **same** iterator reference twice to `zip(it, it)` pulls alternating items from one shared cursor, chunking a stream into non-overlapping pairs in C speed (on Python 3.12+, prefer `itertools.batched(it, 2)` which also handles odd leftovers):

::code-wrapper{language="python"}
```python
import itertools

it = iter([1, 2, 3, 4, 5])
print(list(zip(it, it)))                    # [(1, 2), (3, 4)] — 5 silently dropped!
print(list(itertools.batched(range(5), 2))) # [(0, 1), (2, 3), (4,)]
```
::

Always pass `strict=True` to `zip(a, b, strict=True)` when parallel streams **must** have equal lengths so truncated data raises `ValueError` instead of silently dropping tail records.

## `@contextmanager`: The `try` / `finally` Rule

`contextlib.contextmanager` turns a single-`yield` generator into a context manager: code before `yield` is `__enter__`, the yielded value binds to `as`, and code after `yield` is `__exit__`.

**❌ Naive**: Putting cleanup after `yield` **without** `try` / `finally`. If the caller's `with` body raises an exception, CPython injects that exception *into* the generator at the `yield` point (`gen.throw(...)`) — skipping every line below `yield`!

::code-wrapper{language="python"}
```python
from contextlib import contextmanager

@contextmanager
def leaky_lock(lock):
    lock.acquire()
    yield            # BUG: if caller raises here, lock.release() NEVER RUNS!
    lock.release()
```
::

**✅ Pro**: Always wrap `yield` in `try` / `finally` so teardown executes whether the `with` body succeeds, returns early, or raises:

::code-wrapper{language="python"}
```python
from contextlib import contextmanager
import time

@contextmanager
def timed(label: str):
    t0 = time.perf_counter()
    try:
        yield
    finally:
        print(f"{label}: {time.perf_counter() - t0:.4f}s")
```
::

## `ExitStack` and `suppress`

When the number of resources is only known at runtime (e.g., opening `N` files or optional locks), `contextlib.ExitStack` registers each context manager dynamically and unwinds all of them in reverse (LIFO) order — even if opening the 3rd resource fails partway through setup!

::code-wrapper{language="python"}
```python
from contextlib import ExitStack, suppress
import os

def merge_files(paths: list[str], out_path: str) -> None:
    with ExitStack() as stack:
        sources = [stack.enter_context(open(p, encoding="utf-8")) for p in paths]
        out = stack.enter_context(open(out_path, "w", encoding="utf-8"))
        for src in sources:
            out.writelines(src)

with suppress(FileNotFoundError):  # declarative equivalent of try / except FileNotFoundError: pass
    os.remove("temp.lock")
```
::

## `itertools` Lazy Pipelines

`itertools` combinators run in C and yield one element at a time without materializing intermediate lists:

::code-wrapper{language="python"}
```python
import itertools as it

nested = [[10, 20], [30], [40, 50]]
flat = it.chain.from_iterable(nested)            # lazy 1-level flatten: 10, 20, 30, 40, 50
running = list(it.accumulate(flat))              # [10, 30, 60, 100, 150]
deltas = [b - a for a, b in it.pairwise(running)] # [20, 30, 40, 50]
top_two = list(it.islice(deltas, 2))             # [20, 30] — slices any iterator lazily
```
::

### The `itertools.tee` memory & mutation trap

`a, b = itertools.tee(src, 2)` splits one iterator into two independent cursors using an internal FIFO queue. Two caveats bite in production:
1. **Never touch `src` directly after calling `tee(src)`** — advancing `src` steals items out from under `a` and `b`.
2. If `a` advances 10 million items ahead of `b`, `tee` buffers all 10 million items in RAM (just materialize a `list` instead!).

::code-wrapper{language="python"}
```python
import itertools

src = iter([1, 2, 3])
a, b = itertools.tee(src, 2)
next(src)          # BUG: steals 1 behind tee's back!
print(list(a))     # [2, 3]
```
::

## Reusable Class-Based Context Managers

Note that a `@contextmanager` call returns a **one-shot** `_GeneratorContextManager` (`cm = timed("x")` cannot be used in two sequential `with cm:` blocks). When an object must be reused across many `with` blocks or branch on `exc_type` (like commit-vs-rollback transactions), write a class with `__enter__` / `__exit__`:

::code-wrapper{language="python"}
```python
class Transaction:
    def __init__(self, db) -> None:
        self.db = db
    def __enter__(self):
        self.db.begin()
        return self.db
    def __exit__(self, exc_type, exc_val, tb) -> bool:
        self.db.commit() if exc_type is None else self.db.rollback()
        return False  # propagate any exception after rolling back
```
::

## 💡 Tips & Tricks

- **Idiom**: Use a unique `MISSING = object()` sentinel with `next(it, MISSING)` whenever `None`, `0`, or `""` are legitimate items in an iterator.
- **Performance**: Slice generators and large file streams with `itertools.islice(stream, start, stop)` rather than `list(stream)[start:stop]` to avoid allocating the entire prefix/suffix in RAM.
- **Idiom**: On Python 3.12+, replace `zip(it, it)` and custom chunking helpers with stdlib `itertools.batched(iterable, n)`.
- **Safety**: Use `ExitStack.callback(fn, *args)` to register cleanup actions for C/SDK APIs that do not implement `__enter__`/`__exit__` natively.
- **Idiom**: Need an async version? `contextlib.asynccontextmanager` and `contextlib.AsyncExitStack` apply the exact same patterns to `async with` blocks.

## ⚠️ Edge Cases & Gotchas

- **Safety**: Omitting `try` / `finally` around `yield` in a `@contextmanager` generator skips teardown completely whenever an exception occurs inside the `with` block!
- **Gotcha**: A `@contextmanager` generator must execute `yield` **exactly once**. Yielding zero times or twice raises `RuntimeError: generator didn't yield` / `generator didn't stop`.
- **Gotcha**: Catching broad `except Exception:` around `yield` inside `@contextmanager` without re-raising **swallows** caller exceptions (including `GeneratorExit` if bare `except:` is used!).
- **Gotcha**: `itertools.groupby(data, key=...)` only groups **consecutive** runs of equal keys (like Unix `uniq`), not the whole stream — always `sorted(data, key=...)` first if equal keys are scattered!
- **Gotcha**: Accepting `items: Iterable[int]` in a function that loops over `items` **twice** silently processes zero items on the second pass when callers pass a generator! Guard with `if iter(items) is items:` or convert to a sequence if small.

## 🔍 Spot the Bug

A report function computes an average and then counts how many values beat that average. It works on `[10, 20, 30]` in unit tests, yet raises `ZeroDivisionError` or returns `0` in production when fed a generator expression. Why?

::code-wrapper{language="python"}
```python
from collections.abc import Iterable

def count_above_mean(values: Iterable[float]) -> int:
    vals = list(values) if False else values
    total = sum(vals)
    count = sum(1 for _ in vals)
    mean = total / count
    return sum(1 for v in vals if v > mean)

print(count_above_mean(x * 10 for x in [1, 2, 3]))
```
::

<details>
<summary>Answer</summary>

A generator expression `(x * 10 for x in ...)` is a **single-use iterator** (`iter(g) is g`). `total = sum(vals)` consumes every element to exhaustion! On the very next line, `count = sum(1 for _ in vals)` iterates over the already-empty generator and returns `0`, crashing `total / count` with `ZeroDivisionError`.

Fix: if a function needs multiple passes (or `len()`), either accept `Sequence[float]` / materialize `vals = tuple(values)` upfront, or compute `total` and `count` in one pass when streaming. For multi-pass in-memory calculation:

::code-wrapper{language="python"}
```python
from collections.abc import Iterable

def count_above_mean(values: Iterable[float]) -> int:
    vals = tuple(values)  # materialize once so generators survive multiple passes
    if not vals:
        return 0
    mean = sum(vals) / len(vals)
    return sum(1 for v in vals if v > mean)
```
::

</details>
