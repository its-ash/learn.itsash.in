---
title: "22 — Async / Await"
description: "The event loop, coroutines vs tasks, `asyncio.TaskGroup`, pitfalls."
section: "Advanced"
tags: ["async", "await"]
---

# 22 — Async / Await

When a web service handles 10,000 simultaneous requests, OS threads eat gigabytes of stack memory and thrash the kernel scheduler. `asyncio` flips concurrency on its head: one single thread runs an **event loop** that juggles thousands of lightweight **coroutines**, switching between them *only* when a coroutine explicitly yields control at an `await` point. A pro pictures the event loop as a grandmaster playing 50 simultaneous chess games—spending milliseconds at your board, moving instantly to the next board while you think, and freezing the entire room if any single board locks the grandmaster into a synchronous `time.sleep()`.

**Practice goal** · Compare completion order with input order.

## Quick prediction

What happens here, and why?

::code-wrapper{language="python"}
```python
import asyncio

res = asyncio.run(asyncio.gather(asyncio.sleep(0.02, "a"), asyncio.sleep(0, "b")))
print(res)
```
::

<details>
<summary>Check your reasoning</summary>

Prints `['a', 'b']`. Even though `"b"` finishes first (`0s` vs `0.02s`), `asyncio.gather` always preserves the **input argument order** in its returned list. Use `asyncio.as_completed(...)` when you want results streamed in arrival order.

</details>

## Coroutines & the Event Loop

Defining a function with `async def` turns it into a coroutine function. Calling it **does not execute its body**—it merely returns a suspended coroutine object waiting to be driven by an event loop:

::code-wrapper{language="python"}
```python
import asyncio

async def greet(name: str) -> str:
    await asyncio.sleep(0.1)  # yields control back to the event loop
    return f"hi {name}"

print(asyncio.run(greet("Ada")))  # hi Ada
```
::

If you forget `await`, nothing runs and Python emits a `RuntimeWarning`:

::code-wrapper{language="python"}
```python
# ❌ Naive: creates a coroutine object and drops it without running a single line
coro = greet("Ada")
print(type(coro))  # <class 'coroutine'>
coro.close()       # clean up demo object to suppress RuntimeWarning
```
::

## Coroutines vs Tasks: Sequential Trap vs True Overlap

The #1 beginner mistake in `asyncio` is writing two back-to-back `await` lines expecting concurrency. Awaiting a bare coroutine pauses right there until it finishes:

::code-wrapper{language="python"}
```python
import asyncio

async def fetch(name: str) -> str:
    await asyncio.sleep(1.0)
    return name

# ❌ Naive: runs A to completion (1s), THEN starts B (1s) → 2.0s total!
async def sequential() -> tuple[str, str]:
    a = await fetch("A")
    b = await fetch("B")
    return a, b
```
::

**✅ Pro**: Schedule coroutines onto the loop concurrently as `Task`s before awaiting their results. Modern Python (3.11+) provides `asyncio.TaskGroup` for **structured concurrency**—if one task raises an error, sibling tasks are automatically cancelled instead of leaking in the background:

::code-wrapper{language="python"}
```python
import asyncio

# ✅ Pro: both tasks schedule immediately and overlap → ~1.0s total
async def concurrent() -> tuple[str, str]:
    async with asyncio.TaskGroup() as tg:
        t_a = tg.create_task(fetch("A"))
        t_b = tg.create_task(fetch("B"))
    return t_a.result(), t_b.result()
```
::

### `TaskGroup` vs `asyncio.gather`

| Tool | On First Exception | Best When |
|---|---|---|
| `asyncio.TaskGroup()` | Cancels remaining sibling tasks, raises `ExceptionGroup` | Default choice for clean structured concurrency (3.11+) |
| `asyncio.gather(*coros)` | Raises immediately, leaving sibling tasks orphaned in background! | Legacy code or quick scripts |
| `gather(..., return_exceptions=True)` | Waits for all; returns exceptions as normal list items | Partial failures are acceptable (batch scraping/webhooks) |

Collecting partial failures with `return_exceptions=True`:

::code-wrapper{language="python"}
```python
import asyncio

async def job(n: int) -> int:
    if n == 2: raise ValueError("bad 2")
    return n * 10

async def main() -> None:
    out = await asyncio.gather(job(1), job(2), job(3), return_exceptions=True)
    print(out)  # [10, ValueError('bad 2'), 30]
```
::

## Bounding Concurrency & Timeouts

Launching 50,000 concurrent HTTP tasks at once will exhaust file descriptors or get you rate-limited. Pair `asyncio.Semaphore` with `asyncio.timeout` (3.11+):

::code-wrapper{language="python"}
```python
import asyncio

sem = asyncio.Semaphore(10)  # max 10 in-flight calls at once

async def safe_fetch(url: str) -> str:
    async with sem, asyncio.timeout(2.0):  # auto-cancels and raises TimeoutError after 2s
        await asyncio.sleep(0.05)
        return f"200:{url}"
```
::

## Blocking the Event Loop (The Cardinal Sin)

Because every coroutine shares **one single OS thread**, a synchronous blocking call (`time.sleep`, `requests.get`, heavy CPU math) freezes the entire event loop—stalling every other request in flight:

::code-wrapper{language="python"}
```python
import asyncio, time

# ❌ Naive: blocks the OS thread — two calls take 2.0s instead of 1.0s!
async def rude() -> None:
    time.sleep(1.0)

# ✅ Pro: offload unavoidable sync/blocking I/O to a worker thread
async def polite() -> None:
    await asyncio.to_thread(time.sleep, 1.0)
```
::

## `async with`, `async for`, and Async Generators

When acquiring/closing a resource or fetching the next item requires network I/O, Python provides async equivalents of context managers (`__aenter__` / `__aexit__`) and iterators (`__aiter__` / `__anext__`). An `async def` function containing `yield` becomes an **async generator**, ideal for streaming paginated APIs lazily:

::code-wrapper{language="python"}
```python
import asyncio
from collections.abc import AsyncIterator

async def stream_pages(limit: int) -> AsyncIterator[str]:
    for page in range(limit):
        await asyncio.sleep(0.02)
        yield f"page-{page}"

async def consume() -> list[str]:
    return [p async for p in stream_pages(3)]  # ['page-0', 'page-1', 'page-2']
```
::

## Yes, Async Code Still Has Race Conditions!

Single-threaded does not mean atomic across `await`. Any `await` between reading shared state and writing it back lets another task interleave and corrupt your invariant:

::code-wrapper{language="python"}
```python
import asyncio

balance = 100
lock = asyncio.Lock()

async def withdraw(amount: int) -> bool:
    global balance
    async with lock:  # without this lock, two concurrent withdraw(80) calls both succeed!
        if balance < amount:
            return False
        await asyncio.sleep(0.01)  # suspension point where other tasks run
        balance -= amount
        return True
```
::

## 💡 Tips & Tricks

- **Idiom**: Prefer `asyncio.TaskGroup` and `with asyncio.timeout(seconds):` (Python 3.11+) over raw `gather()` and `wait_for()`—cancellation semantics on errors are airtight and prevent leaked background tasks.
- **Safety**: Hold strong references to background tasks! `asyncio.create_task(coro())` alone only keeps a **weak reference** inside the event loop; the garbage collector can destroy and silently cancel your task mid-flight unless you store it in a `set` (`bg.add(t); t.add_done_callback(bg.discard)`).
- **Performance**: Always cap fan-out with `asyncio.Semaphore(N)` when hitting databases or external APIs—unbounded `gather` across 10,000 items causes connection pool exhaustion and `Too many open files`.
- **Debug**: Run `PYTHONASYNCIODEBUG=1 python app.py` (or `asyncio.run(main(), debug=True)`) during development—it logs every callback that blocks the event loop for longer than 100ms and pinpoints unawaited coroutines.
- **Idiom**: Name tasks via `tg.create_task(work(), name=f"sync-{user_id}")` so production tracebacks and task dumps tell you immediately *which* logical job hung.

## ⚠️ Edge Cases & Gotchas

- **Sync HTTP/DB clients freeze the loop**: Calling `requests.get()`, `psycopg2`, or `boto3` inside `async def` blocks all concurrent requests on that worker. Use `httpx.AsyncClient`, `asyncpg`, or wrap legacy calls in `asyncio.to_thread()`.
- **Calling `asyncio.run()` inside a running loop crashes**: Notebooks (Jupyter), FastAPI endpoints, and async tests already run an event loop; calling `asyncio.run(coro())` inside them raises `RuntimeError: asyncio.run() cannot be called from a running event loop`. Just `await coro()`.
- **Swallowing `asyncio.CancelledError` breaks timeouts and shutdown**: `CancelledError` inherits from `BaseException` (since Python 3.8) so `except Exception:` won't catch it by accident, *unless* you write bare `except:` or re-suppress it inside `finally`. If you catch `CancelledError` for cleanup, always `raise` it again.
- **`gather()` leaves sibling tasks running on error**: When task 1 raises an exception in `await asyncio.gather(t1, t2)`, `gather` aborts immediately, *without* cancelling `t2`. If `t2` later mutates DB state or raises its own error, nobody is awaiting it.
- **CPU-heavy loops starve heartbeats**: A 2-second JSON parse or Pandas transform inside a coroutine prevents health-check endpoints and WebSocket pings from responding, triggering load-balancer timeouts. Offload CPU spikes to a `ProcessPoolExecutor` via `loop.run_in_executor`.

## 🔍 Spot the Bug

This helper is supposed to fetch three endpoints concurrently in ~1 second, yet it takes ~3 seconds every single time. Why?

::code-wrapper{language="python"}
```python
import asyncio

async def fetch(name: str) -> str:
    await asyncio.sleep(1.0)
    return f"{name}-ok"

async def fetch_all(names: list[str]) -> list[str]:
    results = []
    for name in names:
        results.append(await fetch(name))
    return results
```
::

<details>
<summary>Answer</summary>

`await fetch(name)` inside the `for` loop pauses on item 1 until it completely finishes before even *starting* item 2—turning async code completely sequential.

Schedule all tasks first inside a `TaskGroup` (or `asyncio.gather`) so their network waits overlap:

::code-wrapper{language="python"}
```python
async def fetch_all(names: list[str]) -> list[str]:
    async with asyncio.TaskGroup() as tg:
        tasks = [tg.create_task(fetch(n)) for n in names]
    return [t.result() for t in tasks]  # finishes all 3 in ~1.0s!
```
::

</details>
