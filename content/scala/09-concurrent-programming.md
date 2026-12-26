---
title: "09 — Concurrency: Futures, ExecutionContext & Backpressure"
description: "ExecutionContext tuning, parallel vs sequential, retry with backoff, race conditions, `Promise`, `Try`, atomic operations."
section: "Advanced"
tags: ["concurrent", "programming"]
---

# 09 — Concurrency: Futures, ExecutionContext & Backpressure

Standard library concurrency in Scala centers on `Future[T]` (an **eager**, write-once handle to an asynchronous result) and `ExecutionContext` (the thread pool that schedules the work). Unlike lazy effect systems (`Cats Effect IO` or `ZIO`) where building a value only *describes* work, calling `Future { ... }` submits a runnable to a thread pool **that exact microsecond**. Pros think about every `Future` pipeline along three axes: *when does each task start* (parallel vs sequential), *which thread pool runs it* (CPU vs blocking I/O), and *how many tasks can run in flight before downstream connections collapse* (backpressure).

**Practice goal** · Run independent async work in parallel, isolate blocking I/O from CPU pools, and eliminate shared-state data races.

## Quick prediction

What happens here, and why?

::code-wrapper{language="scala"}
```scala
val f = scala.concurrent.Future.successful {
  println("computing!")
  1 + 2
}
```
::

<details>
<summary>Check your reasoning</summary>

`"computing!"` prints **synchronously on the calling thread** *before* `Future.successful` is even invoked! `Future.successful(x)` takes a strict by-value parameter for values you already have in hand. Use `Future { ... }` (which takes a by-name `=> T` and an `ExecutionContext`) to schedule computation asynchronously.

</details>

## `Future` Is Eager — Sequential `for` vs Parallel `zip`

Because `Future { ... }` starts running as soon as it is constructed, *where* you construct your futures decides whether your latency is `A + B` (sequential) or `max(A, B)` (parallel)!

**❌ Naive — constructing inside `for` runs sequentially (200 ms total)**

::code-wrapper{language="scala"}
```scala
def slow(v: Int)(using scala.concurrent.ExecutionContext) =
  scala.concurrent.Future { Thread.sleep(100); v }

// b doesn't even START until a finishes!
def seq(using scala.concurrent.ExecutionContext) =
  for
    a <- slow(10) // 100ms
    b <- slow(20) // +100ms = 200ms
  yield a + b
```
::

**✅ Pro — start independent futures first, or use `.zip` (~100 ms total)**

::code-wrapper{language="scala"}
```scala
def par(using scala.concurrent.ExecutionContext) =
  slow(10).zip(slow(20)).map(_ + _) // both start immediately in parallel!
```
::

### Backpressure — Why Raw `Future.sequence` Melts Servers

Mapping 10,000 IDs directly into `Future.sequence(ids.map(fetchUser))` fires **10,000 concurrent HTTP/DB requests at once**, exhausting connection pools. Batch or bound concurrency explicitly:

::code-wrapper{language="scala"}
```scala
import scala.concurrent.{ExecutionContext, Future}

def fetchBatched[A, B](items: List[A], width: Int)(fn: A => Future[B])(using ExecutionContext): Future[List[B]] =
  items.grouped(width).foldLeft(Future.successful(List.empty[B])) { (accF, batch) =>
    accF.flatMap(acc => Future.traverse(batch)(fn).map(acc ++ _))
  }
```
::

## `ExecutionContext` Tuning — CPU Pools vs Blocking I/O

`ExecutionContext.global` is backed by a `ForkJoinPool` sized to `Runtime.getRuntime.availableProcessors()` (e.g., 8 threads on an 8-core machine). Blocking those threads with JDBC, file I/O, or `Thread.sleep` starves the entire process!

| Workload Type | Right `ExecutionContext` | Why |
| :--- | :--- | :--- |
| Pure CPU (`map`, JSON parse, crypto) | `ExecutionContext.global` | Matches hardware cores; zero context-switch thrashing |
| Occasional stdlib block | `scala.concurrent.blocking { ... }` on `global` | Signals `ForkJoinPool` to spawn a temporary compensation thread |
| Dedicated Blocking I/O (JDBC, legacy SDKs) | Separate bounded pool or Java 21+ **Virtual Threads** | Keeps CPU pool 100% responsive under heavy I/O wait |

::code-wrapper{language="scala"}
```scala
import java.util.concurrent.Executors
import scala.concurrent.{ExecutionContext, Future}

// Java 21+ on JVM: lightweight virtual-thread executor for blocking I/O!
val blockingIoEc = ExecutionContext.fromExecutorService(Executors.newVirtualThreadPerTaskExecutor())

def queryDb(sql: String): Future[String] =
  Future { s"rows for $sql" }(using blockingIoEc) // explicit I/O pool, never starves global!
```
::

## `Promise[T]` — Bridging Callbacks & Non-Blocking Timeouts

A `Promise[T]` is a single-assignment write handle whose read side is `promise.future`. Never burn a thread with `Thread.sleep` just to implement a timeout—use a single `ScheduledExecutorService`:

::code-wrapper{language="scala"}
```scala
import java.util.concurrent.{Executors, TimeUnit, TimeoutException}
import scala.concurrent.{ExecutionContext, Future, Promise}

val timer = Executors.newSingleThreadScheduledExecutor()

def withTimeout[T](f: Future[T], ms: Long)(using ExecutionContext): Future[T] =
  val p = Promise[T]()
  val tick = timer.schedule(
    (() => p.tryFailure(new TimeoutException(s"${ms}ms"))): Runnable, ms, TimeUnit.MILLISECONDS
  )
  f.onComplete { res => tick.cancel(false); p.tryComplete(res) }
  p.future
```
::

## Composable Error Recovery (`recover`, `recoverWith`, `Try`)

Exceptions thrown inside `Future { ... }` are caught automatically (as long as they satisfy `scala.util.control.NonFatal` — fatal JVM errors like `OutOfMemoryError` are never swallowed) and stored as `Failure(ex)`.

::code-wrapper{language="scala"}
```scala
import scala.concurrent.{ExecutionContext, Future}
import scala.util.Try

def parsePort(raw: String): Try[Int] = Try(raw.toInt).filter(p => p > 0 && p <= 65535)

def resilientFetch(primary: => Future[String], backup: => Future[String])(using ExecutionContext): Future[String] =
  primary
    .recoverWith { case _: java.io.IOException => backup } // async fallback on IO failure
    .recover { case _: IllegalArgumentException => "{}" }  // pure fallback value
```
::

### Non-Blocking Exponential Backoff Retry

Using the non-blocking `timer` scheduler above, you can retry transient failures with jitter without pinning a single worker thread during the wait:

::code-wrapper{language="scala"}
```scala
def delay(ms: Long): Future[Unit] =
  val p = Promise[Unit]()
  timer.schedule((() => p.success(())): Runnable, ms, TimeUnit.MILLISECONDS)
  p.future

def retry[T](n: Int, waitMs: Long)(op: => Future[T])(using ExecutionContext): Future[T] =
  op.recoverWith { case _ if n > 1 => delay(waitMs).flatMap(_ => retry(n - 1, waitMs * 2)(op)) }
```
::

## Shared Mutable State — Atomics Over `var`

Incrementing a shared `var count += 1` across threads loses updates because read-add-store is three separate CPU instructions with no memory barrier. Reach for lock-free JVM atomics or `TrieMap`:

::code-wrapper{language="scala"}
```scala
import java.util.concurrent.atomic.AtomicLong
import scala.collection.concurrent.TrieMap

val hits  = AtomicLong(0L)
val cache = TrieMap.empty[String, String]

val current = hits.incrementAndGet()               // single atomic CPU instruction (LOCK XADD)
val token   = cache.getOrElseUpdate("u1", "jwt-a") // thread-safe concurrent TrieMap lookup
```
::

## 💡 Tips & Tricks

- **Performance**: Use `Future.unit` (a pre-allocated singleton `Future[Unit]`) and `Future.successful(v)` when no async work is needed — zero runnable allocation, zero thread-pool queue hops.
- **Performance**: Prefer `Future.traverse(xs)(fn)` over `Future.sequence(xs.map(fn))` to avoid allocating an intermediate `List[Future[B]]`.
- **Operations**: On JDK 21+, `Executors.newVirtualThreadPerTaskExecutor()` makes wrapping legacy blocking JDBC/HTTP clients in an isolated `ExecutionContext` cheap and scalable without tuning fixed pool sizes.
- **Clarity**: Reserve `Try[T]` for wrapping Java/stdlib calls that throw exceptions; return `Either[DomainError, T]` for expected business validation failures so callers don't pay stack-trace generation costs (`Throwable.fillInStackTrace`).

## ⚠️ Edge Cases & Gotchas

- **Operations — Deadlocking with `Await.result` inside a `Future`**: Calling `Await.result` inside tasks running on a fixed-size `ExecutionContext` can consume every worker thread while waiting for child tasks queued behind them — instant total deadlock! Reserve `Await.result` strictly for `main` entrypoints or synchronous test boundaries.
- **Safety — `Future.fallbackTo` hides the fallback's error**: In `primary.fallbackTo(secondary)`, if *both* fail, the returned `Future` fails with **`primary`'s exception**, silently discarding `secondary`'s failure reason.
- **Gotcha — `Promise.success` throws if already completed**: In race patterns (timeout vs response), calling `.success` or `.failure` twice throws `IllegalStateException`. Always use `.trySuccess`, `.tryFailure`, or `.tryComplete` in races!
- **Safety — `for`-comprehension `if` guards fail with `NoSuchElementException`**: Writing `if user.isActive` inside a `Future` `for`-comprehension fails the future with an uninformative `NoSuchElementException: Future.filter predicate is not satisfied`. Map to `Either` or fail explicitly with a domain exception instead.

## 🔍 Spot the Bug

Why does `loadDashboard` take **300 ms** instead of **150 ms**, even though `fetchProfile` and `fetchOrders` don't depend on each other?

::code-wrapper{language="scala"}
```scala
def fetchProfile(id: Long): Future[String] = Future { Thread.sleep(150); "Alice" }
def fetchOrders(id: Long): Future[Int]     = Future { Thread.sleep(150); 5 }

def loadDashboard(id: Long): Future[(String, Int)] =
  for
    name  <- fetchProfile(id)
    count <- fetchOrders(id)
  yield (name, count)
```
::

<details>
<summary>Answer</summary>

A `for`-comprehension desugars directly to nested `flatMap`:
`fetchProfile(id).flatMap(name => fetchOrders(id).map(count => (name, count)))`.
Because `fetchOrders(id)` is inside the `flatMap` callback, it isn't even *called* until `fetchProfile(id)` completes 150 ms later!

**Fix**: Start both futures *before* the `for`-comprehension, or combine them directly with `.zip`:
`fetchProfile(id).zip(fetchOrders(id))` — both start immediately and complete together in ~150 ms.

</details>
