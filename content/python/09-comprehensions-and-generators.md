---
title: "09 — Comprehensions & Generators"
description: "All four comprehension forms, `yield`, `yield from`, `itertools`."
section: "Intermediate"
tags: ["comprehensions", "generators"]
---

# 09 — Comprehensions & Generators

Comprehensions and generators embody Python's core split between **eager containers** and **lazy streams**. While a list, set, or dict comprehension allocates every result upfront in RAM, a generator holds a suspended CPython execution frame on the heap — advancing one bytecode slice per `next()` call so you can stream a 100 GB log file using a few kilobytes of memory. The pro shift is knowing when lazy streaming saves gigabytes and when single-pass exhaustion will silently zero out your second calculation.

**Practice goal** · Compute multiple aggregates cleanly without falling into the exhausted-generator trap.

## Quick prediction

What happens here, and why?

::code-wrapper{language="python"}
```python
g = (x for x in range(4)); print(sum(g), sum(g))
```
::

<details>
<summary>Check your reasoning</summary>

Prints `6 0`. A generator expression is a **one-shot iterator**. The first `sum(g)` pulls every item until `StopIteration` is raised; the second `sum(g)` sees an already-exhausted generator, iterates zero items without error, and returns `0`.

</details>

## The Four Comprehension Forms

Brackets choose the eager container (`[]` list, `{}` set, `{k: v}` dict), while parentheses `()` create a **lazy generator object** — there is no "tuple comprehension" unless you pass a generator expression to `tuple(...)`.

::code-wrapper{language="python"}
```python
nums = [1, 2, 2, 3]
print([n * 2 for n in nums])       # list → [2, 4, 4, 6]
print({n * 2 for n in nums})       # set  → {2, 4, 6}
print({n: n * 2 for n in nums})    # dict → {1: 2, 2: 4, 3: 6}
print(tuple(n * 2 for n in nums))  # tuple via lazy genexpr → (2, 4, 4, 6)
```
::

### Filter `if` vs Value `if ... else`

Trailing `if cond` filters elements out (changing length); leading `a if cond else b` transforms every kept element (preserving length). Comprehension loop variables stay scoped inside the comprehension and never leak outward:

::code-wrapper{language="python"}
```python
x = "outer"
kept = [x for x in range(5) if x % 2]            # [1, 3] — filter at END
mapped = [x if x % 2 else -1 for x in range(5)]  # [-1, 1, -1, 3, -1] — value at START
print(kept, mapped, x)                           # x is still 'outer'!
```
::

### Multi-Clause Comprehensions (Read Left-to-Right)

Multiple `for` clauses nest in the exact top-to-bottom order you would write regular `for` loops. Stop at two clauses — anything deeper belongs in a clean helper function or generator!

::code-wrapper{language="python"}
```python
matrix = [[1, 2, 3], [4, 5, 6]]
flat = [val for row in matrix for val in row]
transposed = [[row[c] for row in matrix] for c in range(3)]
print(flat, transposed)            # [1, 2, 3, 4, 5, 6] [[1, 4], [2, 5], [3, 6]]
```
::

## Generator Functions & `yield`

Any function with `yield` in its body compiles into a **generator factory**. Calling it runs zero lines of body code — instead, it returns a paused generator whose stack frame resumes at each `next()` and freezes at each `yield`:

::code-wrapper{language="python"}
```python
def countdown(n: int):
    while n > 0:
        yield n                    # freezes local frame and hands n to caller
        n -= 1

gen = countdown(2)                 # body hasn't started yet!
print(next(gen), next(gen))        # 2 1 (a third next(gen) raises StopIteration)
```
::

Because only one item lives in memory at a time, generator pipelines stream arbitrarily huge files safely:

::code-wrapper{language="python"}
```python
from pathlib import Path

def iter_errors(path: Path):
    with path.open(encoding="utf-8") as f:
        for line in f:             # file object itself streams 1 line at a time
            if "ERROR" in line:
                yield line.strip()
```
::

## `yield from` — Sub-Generator Delegation

`yield from sub_iter` delegates iteration directly to `sub_iter` (including forwarding `.send()`, `.throw()`, and `.close()` signals), making recursive tree traversal crisp and concise:

::code-wrapper{language="python"}
```python
def flatten(items):
    for item in items:
        if isinstance(item, list):
            yield from flatten(item)
        else:
            yield item

print(list(flatten([1, [2, [3, 4]], 5])))  # [1, 2, 3, 4, 5]
```
::

## The Single-Use Exhaustion Trap

Iterating an exhausted generator never raises an exception — it silently produces zero items. Even a membership check like `3 in gen` consumes items up to and including `3`!

::code-wrapper{language="python"}
```python
gen = (x for x in [1, 2, 3, 4])
print(2 in gen)                    # True — consumed 1 and 2!
print(list(gen))                   # [3, 4] — 1 and 2 are gone forever
```
::

When a function needs two passes over filtered records, either materialize a `list` once or compute both metrics in a single loop:

::code-wrapper{language="python"}
```python
# ❌ Naive: second pass reads an empty generator → count is always 0
def stats_bad(data: list[int]) -> tuple[int, int]:
    pos = (x for x in data if x > 0)
    return sum(pos), sum(1 for _ in pos)

# ✅ Pro: materialize to list when data fits in RAM and needs 2+ passes
def stats_good(data: list[int]) -> tuple[int, int]:
    pos = [x for x in data if x > 0]
    return sum(pos), len(pos)
```
::

## `itertools` — Zero-Copy Stream Combinators

Generators do not support `len()` or `gen[:5]` slicing. Reach for `itertools` to slice, chain, and group lazy streams in $O(1)$ memory:

::code-wrapper{language="python"}
```python
import itertools

stream = itertools.chain([10, 20], (x * 10 for x in range(3, 6)))
top_four = list(itertools.islice(stream, 4))
pairs = list(itertools.batched(top_four, 2))   # Python 3.12+ chunking!
print(top_four, pairs)             # [10, 20, 30, 40] [(10, 20), (30, 40)]
```
::

### The `itertools.groupby` Adjacency Trap

Unlike SQL `GROUP BY`, `itertools.groupby` only groups **consecutive** runs of identical keys. Always sort by the exact same key function first!

::code-wrapper{language="python"}
```python
import itertools

words = ["ant", "bee", "ape"]
# ❌ Unsorted: produces 'a', 'b', and a duplicate 'a' group!
# ✅ Sorted by key first: merges all matching keys cleanly
by_first = sorted(words, key=lambda w: w[0])
groups = {k: list(g) for k, g in itertools.groupby(by_first, key=lambda w: w[0])}
print(groups)                      # {'a': ['ant', 'ape'], 'b': ['bee']}
```
::

## Two-Way Generators with `.send()`

A `yield` expression can also *receive* a value sent via `gen.send(val)`, provided you first advance ("prime") the generator to its initial `yield` using `next(gen)`:

::code-wrapper{language="python"}
```python
def running_total():
    total = 0
    while True:
        val = yield total          # yields current total, receives next val
        total += val

acc = running_total()
next(acc)                          # prime to first yield (returns 0)
print(acc.send(10), acc.send(25))  # 10 35
```
::

## 💡 Tips & Tricks

- **Performance**: Pair `any()` and `all()` with generator expressions (`any(u.is_admin for u in users)`) — they short-circuit on the very first match without building an unused boolean list.
- **Clarity**: Drop redundant inner parentheses when a generator expression is a function's sole argument: write `sum(x * x for x in nums)`, not `sum((x * x for x in nums))`.
- **Idiom**: Use `itertools.batched(iterable, n)` (Python 3.12+) to chunk database inserts or API payloads cleanly without fragile slice-index loops.
- **Memory**: Implement `__iter__` on custom container classes as a tiny generator (`def __iter__(self): yield from self._rows`) instead of writing a separate stateful iterator class.

## ⚠️ Edge Cases & Gotchas

- **Early vs Late Evaluation in Genexprs**: In `(x * scale for x in items)`, CPython evaluates the outermost `items` iterable **immediately** at creation time, while `x * scale` (and inner `for`/`if` clauses) bind `scale` **lazily** when iterated!

::code-wrapper{language="python"}
```python
scale, items = 2, [1, 2]
g = (x * scale for x in items)
scale, items = 100, [9, 9]         # scale change is seen; items rebind is NOT!
print(list(g))                     # [100, 200]
```
::

- **Dangling Open Resources**: A generator paused mid-stream holds its local frame (and any `with open(...)` handle) open until exhausted, garbage-collected, or explicitly closed with `gen.close()` (or `contextlib.closing(gen)`).
- **Infinite Iterator Hang**: `itertools.count()`, `cycle()`, and `repeat(x)` never stop on their own — always bound them with `islice`, `zip` against a finite iterable, or an explicit `break`.
- **Unprimed `.send()` Crash**: Calling `gen.send(42)` before an initial `next(gen)` raises `TypeError: can't send non-None value to a just-started generator`.

## 🔍 Spot the Bug

A telemetry report filters valid latency spikes and checks whether any spike breached the SLA before returning the mean. Why does `breached` report `True`, yet `avg` crashes or returns `0.0`?

::code-wrapper{language="python"}
```python
def summarize_spikes(latencies: list[int]) -> dict[str, float | bool]:
    spikes = (ms for ms in latencies if ms >= 100)
    breached = any(ms >= 500 for ms in spikes)
    items = list(spikes)
    avg = sum(items) / len(items) if items else 0.0
    return {"breached": breached, "avg": avg}

print(summarize_spikes([120, 600, 200]))
```
::

<details>
<summary>Answer</summary>

Prints `{'breached': True, 'avg': 200.0}` — silently dropping `120` and `600` from the average (and returning `0.0` if `600` were last)! `any(ms >= 500 for ms in spikes)` consumes `120` and `600` from the `spikes` generator before short-circuiting on `600`, leaving only `[200]` for `list(spikes)`.

Materialize `spikes` as a list `[...]` upfront when you need both an `any()` check and a full average:

::code-wrapper{language="python"}
```python
def summarize_spikes(latencies: list[int]) -> dict[str, float | bool]:
    spikes = [ms for ms in latencies if ms >= 100]
    avg = sum(spikes) / len(spikes) if spikes else 0.0
    return {"breached": any(ms >= 500 for ms in spikes), "avg": avg}
```
::

</details>
