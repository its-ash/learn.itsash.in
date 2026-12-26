---
title: "21 — Concurrency: Threading & Multiprocessing"
description: "The GIL, `threading`, `multiprocessing`, race conditions."
section: "Advanced"
tags: ["concurrency", "threading", "multiprocessing"]
---

# 21 — Concurrency: Threading & Multiprocessing

Concurrency lets your program wait on ten network calls at once or burn through heavy math across every CPU core instead of idling on a single line. Under the hood, standard CPython guards its memory with a Global Interpreter Lock (GIL): only one thread executes Python bytecode at a time, though threads happily release that lock while waiting on I/O (or run GIL-free altogether in Python 3.13+ free-threaded builds). A pro pictures **threads** as lightweight workers sharing one desk and needing explicit locks around shared notes, and **processes** as isolated rooms with separate Python interpreters that communicate by pickling messages through a slot in the wall.

**Practice goal** · Submit two tasks before waiting for either result.

## Quick prediction

What happens here, and why?

::code-wrapper{language="python"}
```python
from concurrent.futures import ThreadPoolExecutor

with ThreadPoolExecutor(max_workers=2) as pool:
    f1, f2 = pool.submit(pow, 2, 3), pool.submit(pow, 3, 2)
    print(f1.result(), f2.result())
```
::

<details>
<summary>Check your reasoning</summary>

Prints `8 9`. Both `submit()` calls schedule work immediately and return `Future` objects without blocking. Calling `.result()` right inside `pool.submit(...).result()` would wait before submitting the second job, destroying concurrency.

</details>

## Starting Threads & Three Classic Traps

Sleeping and network/disk I/O release the GIL, so two threads sleeping for 1 second finish together in ~1 second:

::code-wrapper{language="python"}
```python
import threading, time

def work(name: str, delay: float) -> None:
    time.sleep(delay)  # releases the GIL while waiting
    print(f"{name} done")

t1 = threading.Thread(target=work, args=("A", 1.0))
t2 = threading.Thread(target=work, args=("B", 1.0))
t1.start(); t2.start()
t1.join(); t2.join()   # total elapsed ≈ 1.0s, not 2.0s
```
::

Newcomers consistently trip over three `Thread` API traps:

- **Calling instead of passing**: `Thread(target=work("A", 1))` runs `work()` synchronously on the main thread right now and passes `None` as `target`.
- **Missing the tuple comma**: `args=(5)` evaluates to the integer `5` (`TypeError: argument after * must be an iterable`). Always write `args=(5,)`.
- **`run()` vs `start()`**: `t.run()` executes synchronously in the *current* thread; only `t.start()` spawns a new OS thread.

::code-wrapper{language="python"}
```python
def show(n: int) -> None:
    print(n)

# ❌ Naive: runs synchronously in main thread, or crashes on non-tuple args
# threading.Thread(target=show(5)).start()
# threading.Thread(target=show, args=(5)).start()

# ✅ Pro: pass the callable object and a 1-tuple
t = threading.Thread(target=show, args=(5,))
t.start()
t.join()
```
::

### Exceptions in raw threads vanish from the main thread

If a raw `threading.Thread` crashes, Python prints a traceback to `stderr`, yet your main thread continues running completely unaware:

::code-wrapper{language="python"}
```python
results: list[int] = []

def fetch(i: int) -> int:
    if i == 3:
        raise ValueError("bad item")
    results.append(i)
    return i

threads = [threading.Thread(target=fetch, args=(i,)) for i in range(5)]
for t in threads: t.start()
for t in threads: t.join()
print(len(results))  # 4 — main thread never saw ValueError!
```
::

**✅ Pro fix**: `ThreadPoolExecutor` captures worker exceptions and **re-raises** them cleanly on the caller thread when you iterate `map()` or call `future.result()`:

::code-wrapper{language="python"}
```python
from concurrent.futures import ThreadPoolExecutor

with ThreadPoolExecutor() as pool:
    list(pool.map(fetch, range(5)))  # raises ValueError: bad item right here
```
::

## Shared Memory, Race Conditions & Locks

`counter += 1` looks like one step, but CPython compiles it into separate load, add, and store instructions. If a thread switch occurs between reading and writing, one thread overwrites another's update:

::code-wrapper{language="python"}
```python
import threading, time

counter = 0

def increment_unsafe() -> None:
    global counter
    for _ in range(500):
        val = counter
        time.sleep(0)        # forces a context switch mid-update
        counter = val + 1    # overwrites concurrent updates!

ts = [threading.Thread(target=increment_unsafe) for _ in range(4)]
for t in ts: t.start()
for t in ts: t.join()
print(counter)  # expected 2000 — prints ~500–700 (lost updates!)
```
::

Wrap every read-modify-write critical section in `with lock:`. The context manager guarantees release even if an exception occurs inside the block:

::code-wrapper{language="python"}
```python
import threading

counter = 0
lock = threading.Lock()

def increment_safe() -> None:
    global counter
    for _ in range(100_000):
        with lock:           # atomic critical section
            counter += 1
```
::

### Synchronization Primitives at a Glance

| Primitive | Purpose | Classic Trap |
|---|---|---|
| `Lock` | Mutual exclusion (1 holder at a time) | Deadlocks if the *same* thread acquires it twice |
| `RLock` | Reentrant lock (same thread can re-acquire) | Hides tangled recursive locking designs if overused |
| `Event` | One-to-many boolean signal (`.wait()` / `.set()`) | Forgetting `.clear()` when reusing the signal |
| `queue.Queue` | Thread-safe FIFO pipe between producers/consumers | Calling `.join()` on the queue without `.task_done()` |

Here is `RLock` allowing nested acquisition by the same thread, where a plain `Lock` would freeze forever:

::code-wrapper{language="python"}
```python
import threading

rlock = threading.RLock()

def inner() -> str:
    with rlock:
        return "ok"

def outer() -> str:
    with rlock:        # plain Lock() would deadlock inside inner()!
        return inner()
```
::

Prefer passing messages via `queue.Queue` over mutating shared globals under manual locks:

::code-wrapper{language="python"}
```python
import queue, threading

q: queue.Queue[int | None] = queue.Queue()

def consumer() -> None:
    while (item := q.get()) is not None:
        print(f"got {item}")
        q.task_done()
    q.task_done()

threading.Thread(target=consumer).start()
for n in (1, 2, None): q.put(n)  # None sentinel stops consumer cleanly
q.join()
```
::

## `concurrent.futures` — The High-Level Pool API

For real I/O concurrency, manage a bounded worker pool and process completions as they arrive with `as_completed`:

::code-wrapper{language="python"}
```python
from concurrent.futures import ThreadPoolExecutor, as_completed
import urllib.request

urls = ["https://example.com", "https://python.org"]

with ThreadPoolExecutor(max_workers=4) as pool:
    futs = {pool.submit(urllib.request.urlopen, u, timeout=5): u for u in urls}
    for fut in as_completed(futs):
        with fut.result() as resp:
            print(futs[fut], resp.status)
```
::

## `multiprocessing` — Bypassing the GIL Across CPU Cores

Threads in standard GIL-enabled CPython cannot run pure-Python CPU loops in parallel. `ProcessPoolExecutor` spawns separate OS processes—each with its own Python interpreter and GIL—so CPU-heavy math scales across cores:

::code-wrapper{language="python"}
```python
from concurrent.futures import ProcessPoolExecutor

def sum_squares(limit: int) -> int:
    return sum(i * i for i in range(limit))

if __name__ == "__main__":  # MANDATORY on macOS & Windows ('spawn' start method)
    with ProcessPoolExecutor(max_workers=4) as pool:
        totals = list(pool.map(sum_squares, [5_000_000] * 4))
    print(totals)
```
::

### Why `if __name__ == "__main__":` is mandatory

On macOS and Windows, `multiprocessing` uses the `spawn` start method (and Python 3.14 makes `forkserver` the default on Linux too, moving away from unsafe `fork`). Each worker boots a fresh Python interpreter and **re-imports your script**. Without the `__name__ == "__main__"` guard, importing the script spawns child processes, which import the script and spawn child processes recursively until Python aborts with `RuntimeError`.

### Sharing state across processes

Processes do not share global memory—arguments and return values are serialized with `pickle`. When you genuinely need shared primitive memory across processes, use `multiprocessing.Value`, `Array`, or `shared_memory`:

::code-wrapper{language="python"}
```python
from multiprocessing import Lock, Process, Value

def bump(shared: Value, lock: Lock) -> None:
    with lock:
        shared.value += 1

if __name__ == "__main__":
    count, lock = Value("i", 0), Lock()  # 'i' = shared C signed int
    ps = [Process(target=bump, args=(count, lock)) for _ in range(4)]
    for p in ps: p.start()
    for p in ps: p.join()
    print(count.value)  # 4
```
::

## Choosing the Right Model

| Workload | Best Tool | Why |
|---|---|---|
| Dozens of blocking I/O calls (HTTP, sync DB, disk) | `ThreadPoolExecutor` | GIL releases during OS I/O waits; works with any sync library |
| Thousands of high-concurrency network sockets | `asyncio` (Ch. 22) | Coroutines cost ~2 KB vs MBs of OS thread stack + context switches |
| CPU-bound crunching (parsing, crypto, pure Python math) | `ProcessPoolExecutor` | Separate interpreters bypass the GIL completely (or Python 3.13+ free-threading) |

## 💡 Tips & Tricks

- **Idiom**: Reach for `ThreadPoolExecutor` and `ProcessPoolExecutor` before raw `Thread` or `Process` classes—they bound concurrency (`max_workers`), shut down cleanly via `with`, and propagate worker exceptions automatically.
- **Performance**: Batch tiny CPU tasks with `pool.map(fn, items, chunksize=500)` on `ProcessPoolExecutor`. Sending 100,000 tiny integers one by one spends 10x more time pickling across IPC pipes than computing.
- **Safety**: Never call `lock.acquire()` / `lock.release()` manually. Always use `with lock:` so an unexpected exception inside the critical section never leaves your process deadlocked.
- **Debug**: When a Python process refuses to exit after `main()` finishes, print `threading.enumerate()`—a forgotten non-daemon thread or an unclosed executor pool is keeping the interpreter alive.
- **Portability**: Pass top-level module functions (never `lambda` or nested closures) to `ProcessPoolExecutor`, because `pickle` resolves callables by their module-level qualified name.

## ⚠️ Edge Cases & Gotchas

- **CPU threads run slower than single-threaded code under the GIL**: Spawning 8 threads to run pure-Python arithmetic causes constant GIL thrashing and OS context-switch overhead without adding a single core of parallelism.
- **"It passed 1,000 test runs" does not mean thread-safe**: CPython's default `sys.getswitchinterval()` is 5ms, so short unsynchronized loops often finish before a switch happens locally—then corrupt data under production load or free-threaded Python (`python3.13t` / `3.14t`).
- **Forking a multithreaded process deadlocks on Linux**: If thread A holds a C-level lock (like logging or `malloc`) while thread B `fork()`s a child process, the child inherits the locked mutex without the thread that would ever unlock it. Always prefer `spawn` or `forkserver`.
- **Unpicklable objects crash across processes**: Passing open files, sockets, database sessions, or generators into `ProcessPoolExecutor` raises `PicklingError` (or `TypeError`). Pass paths/DSNs and open connections inside each worker instead.
- **Lock ordering deadlocks**: If Thread 1 acquires `lock_a` then `lock_b`, while Thread 2 acquires `lock_b` then `lock_a`, both freeze forever when their timings collide. Always acquire multiple locks in one global deterministic order.

## 🔍 Spot the Bug

Ten items are processed concurrently. Item `7` fails, and two threads update `count`, yet the script exits cleanly and prints an erratic number below `9`. Find both bugs:

::code-wrapper{language="python"}
```python
import threading, time

count = 0

def record(item_id: int) -> None:
    global count
    if item_id == 7:
        raise ConnectionError("timeout")
    cur = count
    time.sleep(0.001)
    count = cur + 1

ts = [threading.Thread(target=record, args=(i,)) for i in range(10)]
for t in ts: t.start()
for t in ts: t.join()
print(count)
```
::

<details>
<summary>Answer</summary>

1. **Data race**: `cur = count` followed by `count = cur + 1` across a context switch lets multiple threads read the same stale value and overwrite one another's increments.
2. **Silent thread failure**: `threading.Thread` prints `ConnectionError` to `stderr` for item `7` but never propagates it to the main thread.

Fix both with a `Lock` (or better, return values instead of mutating a global) and `ThreadPoolExecutor`:

::code-wrapper{language="python"}
```python
from concurrent.futures import ThreadPoolExecutor

def record(item_id: int) -> int:
    if item_id == 7:
        raise ConnectionError("timeout")
    return 1

with ThreadPoolExecutor() as pool:
    total = sum(pool.map(record, range(10)))  # raises ConnectionError cleanly!
```
::

</details>
