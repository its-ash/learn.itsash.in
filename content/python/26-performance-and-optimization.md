---
title: "26 — Performance & Optimization"
description: "Profiling (`cProfile`, `py-spy`), complexity traps, vectorization, `memoryview`, `__slots__`, caching."
section: "Advanced"
tags: ["performance", "optimization"]
---

# 26 — Performance & Optimization

Every line inside a pure-Python `for` loop pays an interpreter tax: CPython fetches bytecode instructions, checks reference counts, unboxes `PyObject` pointers, and dynamically resolves methods like `__add__` on every single iteration. Yet Python powers high-throughput APIs and terabyte data pipelines because pros know **where** time goes before touching a line of code—measuring first, fixing $O(n^2)$ data-structure mistakes, streaming lazily with generators, and pushing tight inner loops down into C builtins, Polars, or NumPy.

**Practice goal** · Measure membership without constructing a huge list.

## Quick prediction

What happens here, and why?

::code-wrapper{language="python"}
```python
r = range(10**12)
print(10**12 - 1 in r)
```
::

<details>
<summary>Check your reasoning</summary>

Prints `True` instantaneously in $O(1)$ time and $O(1)$ memory! `range` stores only `(start, stop, step)` and checks `int` membership using pure arithmetic bounds + modulo math. **Watch the trap**: `10**12 - 1.0 in r` (a `float`!) cannot use fast integer math and falls back to scanning one trillion items one by one!

</details>

## Rule 0: Profile Before You Guess

Human intuition about bottlenecks is wrong more often than right. Measure micro-snippets with `timeit`, CPU hotspots with `cProfile` (or zero-overhead sampling profilers like `py-spy` / Python 3.15's Tachyon `profiling.sampling`), and memory allocations with `tracemalloc` or `memray`:

::code-wrapper{language="bash"}
```bash
# Micro-benchmark (disables GC noise, runs thousands of iterations automatically)
python -m timeit -s "s = set(range(10_000))" "9_999 in s"

# Whole-script function hotspots sorted by cumulative time
python -m cProfile -s cumulative app.py | head -n 20

# Diagnose slow CLI cold-start imports
python -X importtime app.py 2>&1 | tail -n 15
```
::

## Data-Structure & Algorithmic Multipliers (100x–10,000x Wins)

Before micro-optimizing syntax, eliminate hidden $O(n^2)$ loops caused by picking the wrong container operation:

| Task | ❌ Slow ($O(n)$ per op / $O(n^2)$ in loop) | ✅ Fast ($O(1)$ amortized / $O(n)$ total) | Why |
|---|---|---|---|
| Membership lookup | `x in my_list` (or `x in d.values()`) | `x in my_set` (or `x in d`) | Hash table lookup vs full linear scan |
| Queue pop/push at front | `lst.pop(0)` / `lst.insert(0, x)` | `collections.deque` `.popleft()` / `.appendleft()` | `list` shifts every pointer in memory on index `0` |
| Building strings in loop | `out += chunk` repeated $N$ times | `"".join(chunks)` | `str` is immutable; repeated `+=` reallocates & copies |
| Top-$K$ smallest/largest | `sorted(million_items)[:10]` | `heapq.nsmallest(10, million_items)` | $O(n \log k)$ heap pass vs $O(n \log n)$ full sort |

See how dramatic `deque` vs `list.pop(0)` is on just 100,000 items:

::code-wrapper{language="python"}
```python
from collections import deque

# ❌ Naive: shifts up to 100,000 C pointers on EVERY pop → O(n²) total!
# while items: items.pop(0)

# ✅ Pro: doubly-linked block ring buffer → O(1) popleft, ~200x faster
q = deque(range(100_000))
while q:
    q.popleft()
```
::

## Push Loops into C: Builtins, Generators & Vectorization

Inspecting `dis.dis(lambda x: x + 1)` reveals multiple bytecode dispatches per addition. Built-in functions (`sum`, `min`, `max`, `any`, `all`, `math.prod`, `itertools`) run their loop in compiled C instead of the Python bytecode eval loop—typically **5–10x faster**:

::code-wrapper{language="python"}
```python
# ❌ Naive: pure-Python loop + eager intermediate list allocating 80 MB
# total = sum([x * x for x in range(10_000_000)])

# ✅ Pro: generator expression streams lazily in O(1) RAM into C-level sum()
total = sum(x * x for x in range(10_000_000))
```
::

For numerical arrays or tabular data beyond a few thousand elements, move out of Python `PyObject`s entirely into contiguous C/Rust memory via **NumPy** or **Polars** (often **20–100x faster** using SIMD vectorization):

::code-wrapper{language="python"}
```python
import numpy as np

prices = np.arange(1_000_000, dtype=np.float64)
qty = np.ones(1_000_000, dtype=np.float64)

# ❌ Naive: `sum(prices[i] * qty[i] for i in ...)` unboxes Python floats 1M times!
# ✅ Pro: single SIMD-vectorized C dot product over contiguous float64 buffers
revenue = float(np.dot(prices, qty))
```
::

*(When an algorithm has tight sequential state dependencies that cannot be vectorized—like custom dynamic programming or byte-stream codecs—compile that single hot function with **Cython**, **Numba** `@njit`, or **PyO3/Rust**.)*

## Zero-Copy Binary Slicing with `memoryview`

Slicing `bytes` or `bytearray` (`packet[8:]`) allocates and copies a brand-new byte buffer every time. Wrapping the buffer in `memoryview` makes every slice an $O(1)$ zero-copy window over the exact same RAM:

::code-wrapper{language="python"}
```python
def split_frame(packet: bytes) -> tuple[memoryview, memoryview]:
    view = memoryview(packet)
    return view[:4], view[4:]  # zero byte copies, even for a 50 MB payload!
```
::

## Cutting Per-Object RAM with `__slots__`

Every normal class instance carries a per-instance `__dict__` hash table (~100–296 bytes of overhead even for two fields). Adding `__slots__` (or `@dataclass(slots=True)`) replaces `__dict__` with a compact C struct array—slashing RAM by **40–60%** and speeding up attribute access when you instantiate millions of nodes or records:

::code-wrapper{language="python"}
```python
from dataclasses import dataclass

@dataclass(slots=True, frozen=True)
class Tick:
    symbol: str
    price: float
    volume: int
```
::

## Memoization with `functools.lru_cache`

Turn repeated deterministic calls into $O(1)$ dictionary hits—and **always bound `maxsize`** in long-running web servers so distinct request arguments never grow RAM without limit:

::code-wrapper{language="python"}
```python
from functools import lru_cache

@lru_cache(maxsize=1024)  # bounded LRU prevents unbounded memory leaks in servers!
def parse_currency_rate(pair: str) -> float:
    return 1.08 if pair == "EUR/USD" else 1.0
```
::

## 💡 Tips & Tricks

- **Performance**: Pass `@dataclass(slots=True)` on domain value objects created in high volume (rows, AST nodes, events) for automatic `__slots__` memory savings with zero manual boilerplate.
- **Performance**: Use `any(pred(x) for x in stream)` and `all(...)` instead of list comprehensions—they short-circuit on the very first decisive item without scanning the rest of the dataset.
- **Idiom**: Deduplicate millions of repeated runtime strings (like JSON keys, status codes, or ticker symbols read from CSVs) with `sys.intern(s)` to slash heap memory and speed up equality checks to pointer comparison.
- **Debug**: Snapshot memory leaks in standard Python without external binaries using `tracemalloc.start()` and `snapshot2.compare_to(snapshot1, "lineno")[:10]` to print the exact lines leaking objects.
- **Performance**: Defer heavy optional imports (like `pandas` or `matplotlib` inside a CLI subcommand that rarely uses them, or use Python 3.15 lazy imports) so `--help` responds in 20ms instead of 900ms.

## ⚠️ Edge Cases & Gotchas

- **`@lru_cache` on instance methods leaks `self` forever**: Decorating `def compute(self, x):` stores `self` inside the class-level cache dictionary key, keeping dead instances (and huge attributes attached to them) pinned in RAM! Cache pure module-level helpers instead.
- **`__slots__` silently fails if a base class lacks `__slots__`**: Inheriting from any normal Python class that omits `__slots__` still attaches a `__dict__` to every subclass instance, wiping out all memory savings while giving a false sense of optimization.
- **NumPy `dtype=object` gets zero vectorization**: Building `np.array([Decimal("1.2"), "bad"])` creates an array of pointers to boxed Python objects—arithmetic falls right back to slow Python dispatch! Check `arr.dtype` whenever NumPy seems slow.
- **NumPy slices are mutable views, unlike Python `list` slices**: `sub = arr[0:5]; sub[0] = 99` mutates the original `arr` in place (just like `memoryview`). Call `.copy()` explicitly when you need an independent snapshot.
- **`cProfile` distorts tiny functions called millions of times**: Deterministic hook instrumentation adds measurable overhead per Python function call, making trivial helpers look artificially hot compared to C calls. Verify with a sampling profiler (`py-spy`) before inlining readable helpers.

## 🔍 Spot the Bug

This log analyzer processes a 12 GB production log file just to count `"ERROR"` lines, yet it OOM-crashes containers with 16 GB of RAM! Why?

::code-wrapper{language="python"}
```python
def count_errors(path: str) -> int:
    with open(path, encoding="utf-8") as f:
        lines = f.readlines()
    errors = [line for line in lines if "ERROR" in line]
    return len(errors)
```
::

<details>
<summary>Answer</summary>

`f.readlines()` slurps the **entire 12 GB file into RAM** as millions of boxed `str` objects (easily >20 GB with Python object overhead!), and `[line for line in lines ...]` allocates a *second* in-memory list just to call `len()` and throw both away.

Stream the file handle directly (which yields one buffered line at a time in $O(1)$ memory) into a generator expression consumed by `sum()`:

::code-wrapper{language="python"}
```python
def count_errors(path: str) -> int:
    with open(path, encoding="utf-8") as f:
        return sum(1 for line in f if "ERROR" in line)  # O(1) peak memory!
```
::

</details>
