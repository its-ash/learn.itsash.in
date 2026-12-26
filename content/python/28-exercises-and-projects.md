---
title: "28 — Exercises & Projects"
description: "Capstone projects from beginner to advanced."
section: "Practice"
tags: ["exercises", "projects"]
---

# 28 — Exercises & Projects

Reading teaches you Python's syntax; building under constraints forces you to confront CPython's actual object model, memory layout, and failure modes. Every production incident starts as an untested assumption about references, concurrency, or input boundaries. Pros treat exercises and projects as controlled flight simulators — designing clean interfaces, verifying invariants with strict types and property tests, and measuring allocations before shipping.

**Practice goal** · Stop a row import when the last column is missing.

## Quick prediction

What happens here, and why?

::code-wrapper{language="python"}
```python
print(list(zip(["id", "email"], [101])))
```
::

<details>
<summary>Check your reasoning</summary>

`[('id', 101)]` — `zip()` stops as soon as the shortest iterable is exhausted, silently dropping `"email"`. In real data pipelines, pass `zip(headers, row, strict=True)` so truncated rows raise `ValueError` immediately instead of writing corrupt records.

</details>

## How to Use This Chapter

Treat every exercise like a tiny production component:
- **No peeking for 30 minutes**: Struggle with the data model and edge cases first; checking an answer early robs you of the mental wiring.
- **Verify with real tools**: Run `uv run ruff check`, `uv run mypy --strict`, and `uv run pytest` on every solution you write.
- **Break your own code**: Feed empty inputs, `None`, Unicode edge cases, and truncated streams into your solution before calling it done.

## Warm-Up: Predict the CPython Output

Predict every output **before** running a single line. Each snippet isolates a core object-model or evaluation rule from chapters 02–19.

### Part A: Truthiness, References & In-Place Mutation

::code-wrapper{language="python"}
```python
print([] == False, bool([]) == False)          # 1
a = [1, 2]; b = a; a = a + [3]; print(b)       # 2
a = [1, 2]; b = a; a += [3];    print(b)       # 3
print(sorted([3, 1, 2]).reverse())             # 4
```
::

<details>
<summary>Check Part A</summary>

1. `False True` — `[]` is falsy (`bool([])` is `False`), but list equality only compares equal to another `list`, never a `bool`.
2. `[1, 2]` — `a + [3]` allocates a brand-new list and rebinds `a`, leaving `b` pointing at the original object.
3. `[1, 2, 3]` — `list.__iadd__` (`+=`) mutates the shared underlying buffer in place, so `b` sees the change.
4. `None` — `list.reverse()` mutates the temporary sorted list in place and returns `None` (use `reversed(...)` or `sorted(..., reverse=True)`).

</details>

### Part B: Default Lifetimes, Chained Comparisons & Splitting

::code-wrapper{language="python"}
```python
def f(x=[]):
    x.append(1)
    return len(x)

print(f(), f(), f([]))                         # 5
print((3 > 2) > 1, 3 > 2 > 1)                  # 6
print(all([]), any([]))                        # 7
print(" ".split(" "), " ".split())             # 8
```
::

<details>
<summary>Check Part B</summary>

5. `1 2 1` — Default argument tuples (`f.__defaults__`) are evaluated once at `def` time; passing an explicit `[]` bypasses the shared default.
6. `False True` — `(3 > 2)` evaluates to `True`, and `bool` subclasses `int` (`True == 1`), so `1 > 1` is `False`; `3 > 2 > 1` expands to `(3 > 2) and (2 > 1)`.
7. `True False` — `all()` checks for *no falsy elements* (vacuously `True` on empty), while `any()` checks for *at least one truthy element* (`False` on empty).
8. `['', ''] []` — Explicit delimiter `" "` splits around the single space into two empty strings; `.split()` with no argument collapses runs of whitespace first.

</details>

## Beginner Exercises (Chapters 01–16)

### 1. FizzBuzz as a Single Expression

Write FizzBuzz for `1..100` as a single list comprehension returning `list[str]`. Avoid string concatenation traps by combining `"Fizz" * (i % 3 == 0) + "Buzz" * (i % 5 == 0) or str(i)` (chapters 03, 04, 09).

### 2. Memory-Compact Stack with `__slots__`

Back a LIFO stack with a `list` while eliminating per-instance `__dict__` allocation via `__slots__`, and iterate top-to-bottom **without** mutating the stack (chapters 12, 14, 15, 19):

::code-wrapper{language="python"}
```python
class Stack[T]:
    __slots__ = ("_items",)
    def __init__(self) -> None: self._items: list[T] = []
    def push(self, item: T) -> None: ...
    def pop(self) -> T: ...
    def __iter__(self): return reversed(self._items)
    def __len__(self) -> int: return len(self._items)
```
::

### 3. Chained Exception Hierarchy for CSV Parsing

Implement `parse_int_row(row: str, expected_cols: int) -> list[int]` that validates column counts and parses integers. Never leak raw `ValueError` to callers — wrap failures in a custom `RowParseError(line, col)` using `raise RowParseError(...) from err` so `__cause__` stays intact (chapter 16).

::code-wrapper{language="python"}
```python
# ❌ Naive — swallows original traceback context and column index
except ValueError:
    raise RowParseError("bad integer in row")
```
::

::code-wrapper{language="python"}
```python
# ✅ Pro — preserves __cause__ and attaches structured diagnostic fields
except ValueError as err:
    raise RowParseError(row=row, column=idx) from err
```
::

### 4. Typed Singly Linked List

Build a singly linked list using `@dataclass(slots=True)` nodes and Python 3.12+ generic syntax (`class Node[T]`). Implement `__iter__`, `__len__` (in `O(1)` via tracked size), and an unambiguous `__repr__` (chapters 12, 14, 20).

### 5. Safe CLI Calculator

Accept expressions like `calc add 2.5 4.1` via `argparse` subcommands or positional arguments. Use `decimal.Decimal` so `0.1 + 0.2` prints `0.3` instead of `0.30000000000000004`, and return non-zero exit codes on bad input without printing a raw traceback (chapters 02, 05, 16).

## Intermediate Exercises (Chapters 17–22)

### 6. Recursive-Descent JSON Subset Parser

Hand-write a tokenizer and recursive-descent parser for JSON (`dict`, `list`, `str`, `int`/`float`, `bool`, `None`) without importing `json` or `ast`. Handle escaped quotes (`\"`), Unicode escapes (`\u00e9`), and trailing-token rejection cleanly (chapters 06, 16).

### 7. Cancellation-Safe Async File Watcher

Poll a directory for created, modified, and deleted files using `asyncio` and `pathlib.Path.stat()`. Compare `(st_mtime_ns, st_size)` snapshots every 250 ms, and catch `asyncio.CancelledError` only to flush shutdown logs before re-raising it (chapters 18, 22).

### 8. Proving Thread Race Conditions

Spawn 10 threads incrementing a shared counter 1,000 times with a forced context switch (`tmp = count; time.sleep(0); count = tmp + 1`) to demonstrate lost updates, then fix it with `with lock:`:

::code-wrapper{language="python"}
```python
import threading, time

count, lock = 0, threading.Lock()
def worker() -> None:
    global count
    for _ in range(1_000):
        with lock:  # remove this lock + add time.sleep(0) to watch updates vanish
            count += 1
```
::

Explain why bare `count += 1` *appears* safe on CPython 3.12 due to bytecode eval-breaker timing, yet fails catastrophically on free-threaded Python (`python3.13t` / `3.14t` with `--disable-gil`) (chapter 21).

### 9. Composable Lazy Fibonacci Iterator

Implement a `Fibonacci` iterator class (`__iter__` returning `self`, `__next__` raising `StopIteration` past `limit`), then compare it against a 5-line generator function piped into `itertools.islice`. Verify why reusing a single exhausted iterator in two `for` loops yields nothing on the second pass (chapters 09, 19).

### 10. Compile-Time Type-State Builder with `Protocol`

Design a SQL `QueryBuilder` where `.build()` does not even exist on the type until `.select(...)` has been called, enforced purely via `typing.Protocol` return types (zero runtime state flags). Confirm `mypy --strict` rejects `QueryBuilder().where("x = 1").build()` before running code (chapter 20).

## Advanced Exercises (Chapters 23–27)

### 11. Validated ORM Descriptor Fields

Build a `BoundedInt` descriptor implementing `__set_name__`, `__get__`, and `__set__` that stores validated values in the instance dict (never on the descriptor instance itself!), paired with a `Model` base class using `__init_subclass__` to collect field metadata (chapters 15, 23):

::code-wrapper{language="python"}
```python
class BoundedInt:
    def __set_name__(self, owner: type, name: str) -> None:
        self.private_name = f"_{name}"
    def __set__(self, obj: object, val: int) -> None:
        if not isinstance(val, int) or isinstance(val, bool):
            raise TypeError("expected int, not bool")
        setattr(obj, self.private_name, val)
```
::

### 12. Plugin Registry: `__init_subclass__` vs Metaclass

Implement an auto-registering `PluginBase` twice: once with a custom `PluginMeta(type)` metaclass, and once with `__init_subclass__(cls, *, name: str, **kwargs)`. Test what breaks when a subclass also inherits from `abc.ABC` (`TypeError: metaclass conflict`), documenting why pros default to `__init_subclass__` (chapter 23).

### 13. Thread-Safe Bounded LRU Cache

Build a generic `LRUCache[K, V]` from scratch using `collections.OrderedDict.move_to_end()` and `threading.RLock`. Benchmark single-threaded hits against C-accelerated `functools.lru_cache` using `timeit` to quantify the Python-to-C dispatch gap (chapters 08, 21, 26).

### 14. Structured Async Rate-Limited Client

Wrap `httpx.AsyncClient` with `asyncio.Semaphore(10)`, `asyncio.timeout(5.0)`, and jittered exponential backoff on HTTP `429`/`503`. Fan out batches inside `asyncio.TaskGroup` so one unrecoverable failure cleanly cancels sibling in-flight requests, tested against `httpx.MockTransport` (chapters 22, 24).

### 15. Allocation Diffing with `tracemalloc`

Write a context manager around `tracemalloc.take_snapshot()` that prints the top 5 lines responsible for net heap growth during a block. Run it against a class with and without `__slots__` over 100,000 instances to measure exact MiB saved (chapters 19, 26):

::code-wrapper{language="python"}
```python
import tracemalloc

tracemalloc.start()
before = tracemalloc.take_snapshot()
records = [{"x": i, "y": i} for i in range(50_000)]
for stat in tracemalloc.take_snapshot().compare_to(before, "lineno")[:3]:
    print(stat)
```
::

### 16. Native Speedup via `ctypes` or Cython

Write a tight byte-checksum loop in pure Python, then write the exact equivalent in C (loaded via `ctypes` with explicit `argtypes`/`restype`) or Cython. Benchmark 10 MiB payloads and verify where FFI marshaling overhead outweighs the C loop speedup on tiny inputs (chapter 26).

## Capstone Project Roadmap

| Tier | Project | Key Stdlib & Ecosystem Pillars | Production Bar to Clear |
| :--- | :--- | :--- | :--- |
| **Beginner** | **1. Atomic CLI Todo App** | `argparse`, `pathlib`, `json`, `tempfile` | Atomic write-then-`os.replace()` so a crash mid-save never corrupts the JSON store. |
| **Beginner** | **2. Streaming Word Counter** | `collections.Counter`, `re`, file iterators | Constant `O(unique_words)` RAM while streaming a 5 GiB file line by line. |
| **Beginner** | **3. Minimal Markdown Renderer** | `re`, `html.escape`, `dataclasses` | Escapes raw `<script>` payloads in untrusted text so generated HTML cannot XSS. |
| **Beginner** | **4. Exact Unit & Currency CLI** | `decimal.Decimal`, `enum.StrEnum`, `cmd` | Zero float drift (`Decimal` from strings, never floats) and crisp exit codes. |
| **Intermediate** | **5. Async Bookmarks API** | `FastAPI`, `Pydantic v2`, `SQLAlchemy`, `pytest` | Dependency-injected test DB rollback fixtures + zero N+1 queries. |
| **Intermediate** | **6. Polite Async Web Crawler** | `asyncio.Semaphore`, `httpx`, `urllib.robotparser` | Respects `robots.txt`, caps concurrency, and backs off with jitter on `429`. |
| **Intermediate** | **7. Multi-Core Log Analyzer** | `ProcessPoolExecutor`, `mmap` or chunked streams | Saturates CPU cores on multi-GiB nginx logs without loading full files into RAM. |
| **Intermediate** | **8. Durable Worker Queue** | `sqlite3` WAL or `redis`, `signal` handlers | Graceful `SIGTERM` drain + dead-letter queue after max retry attempts. |
| **Intermediate** | **9. Idempotent Schema Migrator** | `sqlite3`, `hashlib`, transactions | Checksums applied SQL files and rolls back failed DDL atomically. |
| **Intermediate** | **10. Precedence Config Loader** | `tomllib`, `os.environ`, `dataclasses` | Strict precedence (`CLI > ENV > .env > config.toml`) with redacted secret `__repr__`. |
| **Advanced** | **11. Mini ASGI Web Framework** | Raw ASGI `(scope, receive, send)`, `uvicorn` | Path param routing, middleware chain, and streaming response bodies. |
| **Advanced** | **12. Crash-Safe Cron Scheduler** | `asyncio`, advisory DB locks, monotonic clock | Uses `time.monotonic()` (immune to NTP jumps) and prevents duplicate job runs. |
| **Advanced** | **13. Lazy Parameterized ORM** | Descriptors, `__init_subclass__`, `sqlite3` | Lazy query builder that **only** emits parameterized `?` placeholders (zero SQLi). |
| **Advanced** | **14. Incremental Static Site Builder** | `jinja2`, `tomllib` frontmatter, `hashlib` | Rebuilds only dirty dependency graphs in `<50 ms` + live-reload watch mode. |
| **Advanced** | **15. Supply-Chain Vuln Scanner** | `tomllib`, `packaging.specifiers`, OSV API | Parses `pyproject.toml` & `uv.lock`, querying OSV batch APIs for CVEs. |
| **Advanced** | **16. Pub/Sub WebSocket Chat** | `asyncio`, `websockets`, bounded queues | Uses bounded `asyncio.Queue(maxsize=64)` per client so slow readers never OOM the server. |
| **Advanced** | **17. Strict `.pyi` Stubs Package** | `typing.Protocol`, `@overload`, `mypy --strict` | Ships verified type stubs for an untyped library tested with `assert_type`. |
| **Advanced** | **18. Profiler Optimization Study** | `cProfile`, `py-spy`/`tracemalloc`, `pytest-benchmark` | 3 documented optimization passes with flamegraphs and statistical p95 deltas. |
| **Advanced** | **19. Redacting Secrets Vault SDK** | `secrets.compare_digest`, custom `SecretStr` | Unit-tested guarantee that tracebacks, logs, and JSON dumps never leak raw secrets. |
| **Advanced** | **20. Full Production Capstone** | `uv`, `ruff`, `mypy --strict`, `pytest`, `pip-audit` | Combines 4 projects in a locked `pyproject.toml` repo with CI and multi-stage Docker. |

## Reading Production Code to Mastery

Reading battle-tested Python teaches idioms no tutorial covers. Start small and trace how real maintainers use the exact features you learned:

- **CPython `Lib/` (`contextlib.py`, `dataclasses.py`, `collections/__init__.py`)**: Pure, dependency-free Python written by core developers — the cleanest masterclass in descriptors, decorators, and code generation.
- **`click` & `typer`**: Shows how decorators, context stacks, and `inspect.signature` combine into ergonomic CLI APIs.
- **`httpx` & `anyio`**: Modern structured concurrency, clean sync/async transport abstractions, and timeout propagation.
- **`pydantic` & `sqlalchemy`**: Industrial-strength `__init_subclass__`, type-annotation introspection, and descriptor-driven state machines.
- **`pytest`**: Hook-based plugin architecture and AST assertion rewriting (explaining how plain `assert a == b` prints rich diffs).

## Mastery Self-Check

You are ready for staff-level Python code reviews when you can answer every item below from memory:

| Concept | The Pro Mental Model |
| :--- | :--- |
| `def f(x, items=[])` | `f.__defaults__` is evaluated **once** at `def` execution time; every default call mutates the exact same list object. |
| `0.1 + 0.2 == 0.3` | `False` — IEEE-754 binary64 cannot represent base-10 tenths exactly; use `math.isclose()` for science or `Decimal("0.1")` for money. |
| `__getattr__` vs `__getattribute__` | `__getattr__` runs **only** after normal lookup fails; `__getattribute__` intercepts **every** dot access (and recurses infinitely if you skip `object.__getattribute__`). |
| `asyncio` vs `threading` vs `multiprocessing` | `asyncio`: high-concurrency cooperative I/O; `threading`: blocking I/O or C extensions releasing the GIL; `multiprocessing` (or free-threaded 3.13t+): CPU-bound Python bytecode. |
| `a is b` on integers | `is` compares memory addresses (`id(a) == id(b)`). CPython interns `-5..256`, making `256 is 256` accidentally `True` while `1000 is 1000` can be `False`. Always compare values with `==`. |
| `pickle.loads(untrusted)` | Arbitrary remote code execution — `__reduce__` instructs the unpickler to invoke any callable (`os.system`, `subprocess.Popen`) during deserialization. |
| `Generic[T]` vs `Protocol` | `Generic[T]` parameterizes a nominal class hierarchy; `Protocol` defines structural subtyping (static duck typing) with zero inheritance coupling. |
| `tottime` vs `cumtime` in `cProfile` | `tottime` is CPU time spent inside the function's own frame excluding callees; `cumtime` includes time spent waiting inside every function it called. |

## 💡 Tips & Tricks

- **Safety**: Pass `strict=True` to `zip()` whenever pairing column headers, parallel arrays, or batch results so silent truncation raises `ValueError` at the boundary.
- **Operations**: Write files atomically in CLI and backend projects — write to a sibling `tempfile.NamedTemporaryFile(delete=False)` in the same directory, `flush()` + `os.fsync()`, then `os.replace()` onto the target path.
- **Workflow**: Scaffold every project with `uv init`, lock dependencies in `uv.lock`, and wire `ruff check`, `mypy --strict`, and `pytest` before writing feature code.
- **Testing**: Pair example-based `pytest` unit tests with `hypothesis` property-based tests on parsers and serializers (`decode(encode(x)) == x`) to uncover edge cases you never thought to write by hand.
- **Performance**: Measure both wall time (`time.perf_counter_ns()`) and peak heap (`tracemalloc.get_traced_memory()`) before optimizing — speeding up a loop 2x while multiplying memory 20x will crash your worker in production.

## ⚠️ Edge Cases & Gotchas

- **Data Integrity**: `bool` is a subclass of `int` in Python (`isinstance(True, int)` is `True` and `True + True == 2`). Any custom validator or JSON parser checking `isinstance(val, int)` **must** reject `isinstance(val, bool)` first.
- **Concurrency**: Unbounded queues (`asyncio.Queue()` with default `maxsize=0`) shift backpressure straight into RAM — under a traffic spike, producers outrun consumers until the OS OOM-killer terminates your process.
- **Timekeeping**: Never measure timeouts, benchmarks, or scheduler intervals with `time.time()` or `datetime.now()` — NTP clock adjustments can jump backward and stall your loop; always use `time.monotonic()` or `time.perf_counter()`.
- **Exceptions**: Catching bare `except:` or `except Exception:` around async tasks without care swallows `KeyboardInterrupt` / `SystemExit` (for bare `except:`) and hides programming bugs; catch the narrowest domain exception and chain with `raise ... from err`.
- **Iterators**: Accepting `Iterable[T]` vs `Sequence[T]` changes whether you can loop twice — if a caller passes a generator to a function that iterates twice (e.g., once for count, once for sum), the second loop silently sees zero items.

## 🔍 Spot the Bug

A teammate wrote a helper to compute the percentage share of each metric in a streaming report. Why does this silently return `[]` when passed a generator expression, even though unit tests with `[10, 20, 30]` passed?

::code-wrapper{language="python"}
```python
from collections.abc import Iterable

def shares(values: Iterable[float]) -> list[float]:
    total = sum(values)
    if total == 0:
        return []
    return [round(v / total * 100, 1) for v in values]

print(shares(x * 10 for x in range(1, 4)))
```
::

<details>
<summary>Answer</summary>

`x * 10 for x in range(1, 4)` is a single-pass **generator iterator**, not a `list`. `sum(values)` consumes every element until `StopIteration`, leaving `values` permanently exhausted. When the list comprehension `[... for v in values]` runs next, it iterates zero times and returns `[]`!

**Fix**: Materialize single-pass iterables once at the top (`nums = list(values)`) if the algorithm requires two passes, or narrow the parameter type to `Sequence[float]` if callers must provide a reusable collection.

</details>
