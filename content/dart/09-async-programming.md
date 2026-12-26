---
title: "Dart — Async Internals, Futures & Stream Pipelines"
description: "Event loop, `Future.wait` composition, stream backpressure, zones."
section: "Intermediate"
tags: ["async", "programming"]
---

# Dart — Async Internals, Futures & Stream Pipelines

Every Dart isolate runs a single-threaded event loop powered by two prioritized queues: a high-priority **microtask queue** and an external **event queue** (timers, I/O, gestures, isolate messages). Mastering how `async`/`await` schedules continuations, how `Future.wait` composes concurrent I/O without exhausting sockets, and how `Stream` subscriptions propagate backpressure keeps Flutter UIs locked at 120fps and backend services leak-free. Under the hood, a pro remembers one golden rule: **`async` is concurrency on one thread, not CPU parallelism**—an `async` function executes synchronously right up to its first `await`, and heavy CPU work still blocks the isolate unless offloaded via `Isolate.run()`.

**Practice goal** · Schedule a timer alongside a microtask and trace the order.

## Quick prediction

What happens here, and why?

::code-wrapper{language="dart"}
```dart
Future<void> work() async {
  print('A');
  await Future.value();
  print('C');
}

void main() { work(); print('B'); }
```
::

<details>
<summary>Check your reasoning</summary>

Prints `A`, then `B`, then `C`! In modern Dart, the body of an `async` function executes **synchronously** until it hits the first `await` expression (`print('A')` runs immediately inside `work()`). `await` then suspends `work()`, returns an incomplete `Future` to `main()` (which prints `'B'`), and resumes `'C'` on the microtask queue once the synchronous call stack unwinds.

</details>

## The Two-Queue Event Loop — Sync → Microtasks → Events

After synchronous `main()` finishes, the Dart isolate loop repeats a strict cycle:
1. **Drain ALL microtasks** (`scheduleMicrotask`, `Future.microtask`, resolved `await` continuations)—including new microtasks enqueued while draining!
2. **Pop ONE event** from the event queue (`Future(...)`, `Timer`, socket/file I/O, UI pointer events), then immediately return to step 1.

::code-wrapper{language="dart"}
```dart
void main() {
  Future(() => print('4: event queue'));
  Future.microtask(() => print('3: microtask queue'));
  print('1: sync start');
  print('2: sync end');
} // Output: 1 -> 2 -> 3 -> 4
```
::

Starving the microtask queue (for example, recursive `scheduleMicrotask` loops) freezes timers, I/O, and Flutter frame rendering completely because the event queue is never visited until the microtask queue hits empty.

## Future Composition — Sequential vs Parallel & Record `.wait`

Awaiting independent network calls inside a loop serializes latency (`N × RTT`), whereas firing `10,000` unbounded requests in `Future.wait` can exhaust OS file descriptors.

**❌ Naive Beginner Snippet — Accidental Sequential Waterfall**

::code-wrapper{language="dart"}
```dart
Future<(User, List<Order>)> loadDashboard(String id) async {
  final user = await fetchUser(id); // 200ms
  final orders = await fetchOrders(id); // +200ms (waited needlessly!)
  return (user, orders); // total: 400ms
}
```
::

**✅ Pro Fix — Heterogeneous Record `.wait` (Dart 3) & `Future.wait`**

::code-wrapper{language="dart"}
```dart
Future<(User, List<Order>)> loadDashboard(String id) =>
    // Dart 3 tuple/record .wait: type-safe heterogeneous parallel await!
    (fetchUser(id), fetchOrders(id)).wait; // total: ~200ms
```
::

**Why**: Dart 3 adds `.wait` extensions directly on Records of `Future`s (`(Future<A>, Future<B>).wait` returns `Future<(A, B)>`), preserving exact static types without fragile `List<Object?>` casts! For homogeneous lists (`Iterable<Future<T>>`), use `Future.wait(tasks)`—and when `tasks` can reach hundreds or thousands of items, bound concurrency in chunks or with `Pool(10).withResource(...)` (`package:pool`).

## Stream Pipelines — Single-Subscription vs Broadcast & Backpressure

Dart streams come in two flavors with fundamentally different delivery guarantees:

| Property | Single-Subscription (Default, `async*`, file I/O) | Broadcast (`StreamController.broadcast()`) |
|---|---|---|
| Max active listeners | **1** (2nd `.listen()` throws `StateError`) | **Many** |
| Pause / Backpressure | **Yes** — producer suspends while consumer awaits | **No** — drops events for paused/late listeners |
| Best used for | HTTP bodies, DB cursors, chunked file pipelines | UI event buses, auth/theme state notifications |

Notice how `asyncMap` enforces **natural sequential backpressure** on a single-subscription stream—it pauses upstream delivery until each `Future` completes:

::code-wrapper{language="dart"}
```dart
Stream<Report> processIds(Stream<String> ids) => ids
    .distinct() // drop consecutive duplicates
    .asyncMap(fetchReport) // pauses upstream until fetchReport completes!
    .handleError((Object e) => logError(e)); // intercept errors mid-stream
```
::

## `StreamController` Lifecycle & Cancellation Leaks

Whenever you own a `StreamController` or hold a `StreamSubscription`, failing to `.close()` or `.cancel()` leaks closures, timers, and surrounding widget/state graphs in memory.

**❌ Naive Beginner Snippet — Dangling Listener & Unclosed Controller**

::code-wrapper{language="dart"}
```dart
class TickerView {
  void start(Stream<int> ticks) {
    ticks.listen((n) => render(n)); // leaked subscription! Runs after view dies
  }
}
```
::

**✅ Pro Fix — Capture `StreamSubscription` and Cancel on `dispose()`**

::code-wrapper{language="dart"}
```dart
class TickerView {
  StreamSubscription<int>? _sub;

  void start(Stream<int> ticks) {
    _sub?.cancel(); // guard against duplicate start() calls!
    _sub = ticks.listen(render);
  }

  Future<void> dispose() async => _sub?.cancel();
}
```
::

**Why**: A stream retains strong references to every active `StreamSubscription` callback; cancelling detaches the closure from the producer and triggers the upstream `StreamController.onCancel` hook to release sockets or timers.

## Unawaited Futures, Zones & CPU Offloading (`Isolate.run`)

An unawaited `Future` that rejects escapes any surrounding `try / catch` block! Always `await` inside `try / catch`, attach `.ignore()` / `.catchError(...)` with `unawaited(...)` (`dart:async`) for fire-and-forget tasks, and use `PlatformDispatcher.instance.onError` / `runZonedGuarded` at process entrypoints for telemetry.

**❌ Naive Beginner Snippet — `try/catch` Around an Unreturned `Future`**

::code-wrapper{language="dart"}
```dart
Future<void> save() async {
  try {
    return uploadData(); // MISSING `await`! Rejection bypasses catch block!
  } catch (e) {
    log(e); // never reached on async failure!
  }
}
```
::

**✅ Pro Fix — `await` Inside `try`, and Offload Heavy CPU via `Isolate.run`**

::code-wrapper{language="dart"}
```dart
import 'dart:isolate';

Future<Map<String, Object?>> loadAndParse(File file) async {
  final raw = await file.readAsString(); // non-blocking async I/O on main isolate
  return Isolate.run(() => parseHugeJson(raw)); // parallel CPU thread, 1 line!
}
```
::

**Why**: Returning a `Future` without `await` unwinds the `try` frame immediately before the `Future` settles, so rejections propagate to the caller unhandled. And because `async` runs on a single thread, parsing multi-megabyte JSON on the main isolate drops Flutter frames—`Isolate.run` spawns a worker isolate, runs the closure on another CPU core, transfers the result back, and tears down cleanly.

## 💡 Tips & Tricks

- **Idiom**: Use Dart 3's `(futureA, futureB).wait` for fixed heterogeneous concurrent calls; inspect `ParallelWaitError` when partial successes and per-slot errors need structured recovery.
- **Safety**: Enable the `unawaited_futures` and `discarded_futures` analyzer lints in `analysis_options.yaml`, and wrap deliberate fire-and-forget calls in `unawaited(task.catchError(...))`.
- **Performance**: Always bound network requests with `.timeout(const Duration(seconds: 10))` so hung TCP sockets fail fast with `TimeoutException` rather than leaking suspended frames indefinitely.
- **Performance**: Reach for `Isolate.run(() => heavyWork())` whenever synchronous computation exceeds ~4–8ms in a Flutter app (half a 120Hz frame budget of 8.33ms).

## ⚠️ Edge Cases & Gotchas

- **Gotcha — `return future;` Inside `try` Skips `catch`**: Inside an `async` function, `try { return fetch(); } catch (e) { ... }` does **not** catch async errors from `fetch()`—you must write `return await fetch();` so suspension happens inside the `try` scope!
- **Gotcha — `Future.wait` Default `eagerError` & Non-Cancellable Siblings**: By default, `Future.wait(..., eagerError: false)` waits for **all** futures to settle before throwing the first error (pass `eagerError: true` to fail immediately)—and either way, sibling `Future`s keep running in the background because Dart `Future`s have no built-in cancellation!
- **Gotcha — `await for` Hangs Forever on Unclosed Broadcast Streams**: `await for (final e in bus.stream)` suspends until `bus.close()` is called. Never use `await for` on an app-wide event bus unless you explicitly `break` out of the loop.
- **Gotcha — `.forEach(async (x) { ... })` Does NOT Await!**: Passing an `async` callback to `Iterable.forEach` fires every iteration concurrently and returns `void` immediately without waiting! Always use `for (final x in items) { await step(x); }` for sequential async loops or `await Future.wait(items.map(step))` for concurrent ones.

## 🔍 Spot the Bug

A developer writes a sequential database migration runner, yet migrations execute out of order and `runMigrations` finishes before a single table is created. Why?

::code-wrapper{language="dart"}
```dart
Future<void> runMigrations(List<String> sqlScripts) async {
  sqlScripts.forEach((sql) async {
    await db.execute(sql);
  });
  print('All migrations complete!');
}
```
::

<details>
<summary>Answer</summary>

`Iterable.forEach` expects a synchronous `void Function(T)` callback and ignores the `Future<void>` returned by the `async` lambda! Every `db.execute(sql)` starts concurrently without waiting for the previous migration, `runMigrations` prints `'All migrations complete!'` immediately before any SQL finishes, and any database error becomes an uncaught async exception.

Use a standard `for-in` loop so `await` suspends `runMigrations` itself on every step:

::code-wrapper{language="dart"}
```dart
Future<void> runMigrations(List<String> sqlScripts) async {
  for (final sql in sqlScripts) {
    await db.execute(sql);
  }
  print('All migrations complete!');
}
```
::

</details>
