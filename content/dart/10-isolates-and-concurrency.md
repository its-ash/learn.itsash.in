---
title: "Dart — Isolates, Actor Model & Zero-Copy Transfer"
description: "`Isolate.run`, worker pools, `TransferableTypedData`, when to use isolates."
section: "Intermediate"
tags: ["isolates", "concurrency"]
---

# Dart — Isolates, Actor Model & Zero-Copy Transfer

When you parse a 20MB JSON response or resize a photo on Dart's main thread, your UI freezes and drops frames because Dart runs a single-threaded event loop per isolate. Unlike Java or C++ threads that share memory and fight over locks, Dart uses the **Actor Model**: every **Isolate** gets its own private memory heap and OS thread, communicating strictly by passing messages over ports. A pro pictures an isolate boundary as a zero-shared-state firewall where closures are deep-copied by default and large byte buffers move in $O(1)$ time via ownership transfer.

**Practice goal** · Return the worker result without mutating captured state.

## Quick prediction

What happens here, and why?

::code-wrapper{language="dart"}
```dart
final ids = [1]; await Isolate.run(() => ids.add(2)); print(ids);
```
::

<details>
<summary>Check your reasoning</summary>

Prints `[1]`. `Isolate.run` deep-copies the captured `ids` list into the worker isolate's separate heap, so `ids.add(2)` mutates the worker's private copy and returns `void`. Return `[...ids, 2]` from the worker instead.

</details>

## The Actor Model — No Shared Memory

In Dart, isolates never share mutable objects, so data races, mutexes, and deadlocks over shared memory do not exist. Everything crossing an isolate boundary is either **deep-copied** (serialized into the target heap) or **transferred** (pointer ownership moved, invalidating the sender's reference).

| Feature | Shared-Memory Threads (Java / C++) | Dart Isolates (Actor Model) |
| :--- | :--- | :--- |
| **Memory Heap** | Single shared heap across all threads | Isolated private heap per isolate |
| **Synchronization** | Locks, mutexes, atomics (data race risk) | Lock-free message passing via `SendPort` |
| **Garbage Collection** | Stop-the-world pauses across threads | Independent GC per isolate (no UI pause from worker GC) |
| **Closure Captures** | Shared references to mutable state | Deep-copied at spawn/send time |

**❌ Naive — Mutating a captured variable inside an isolate**

::code-wrapper{language="dart"}
```dart
var total = 0;
await Isolate.run(() {
  for (var i = 0; i < 1000000; i++) total += i; // mutates worker's copy!
});
print(total); // 0
```
::

**✅ Pro Fix — Compute locally and return the immutable result**

::code-wrapper{language="dart"}
```dart
final total = await Isolate.run(() {
  var sum = 0;
  for (var i = 0; i < 1000000; i++) sum += i;
  return sum; // copied back across the port on exit
});
```
::

**Why:** The Dart VM clones captured variables onto the worker isolate's heap when spawning; mutations inside the closure never write back to the caller's heap, whereas the return value is sent back over an internal `SendPort` before the isolate terminates.

## `Isolate.run` vs `Isolate.spawn`

Choose `Isolate.run` for one-shot heavy tasks and `Isolate.spawn` when you need a long-lived background actor that processes a stream of messages without paying the ~20–50ms spawn cost per task.

**One-shot CPU work with `Isolate.run`**

::code-wrapper{language="dart"}
```dart
Future<Map<String, dynamic>> parseHugeJson(String raw) {
  return Isolate.run(() => jsonDecode(raw) as Map<String, dynamic>);
}
```
::

`Isolate.run` spawns a worker, executes the closure, forwards any uncaught error or return value to the returned `Future`, and kills the isolate immediately.

**Long-lived bidirectional actor with `Isolate.spawn`**

First, define a top-level or static entry point that sends its own `SendPort` back to the main isolate so two-way messaging can begin:

::code-wrapper{language="dart"}
```dart
void jsonWorker(SendPort mainPort) {
  final inbox = ReceivePort();
  mainPort.send(inbox.sendPort); // handshake: give main our address
  inbox.listen((msg) {
    final (int id, String raw) = msg as (int, String);
    mainPort.send((id, jsonDecode(raw)));
  });
}
```
::

Next, spawn the worker once on the main isolate, await the handshake `SendPort`, and multiplex requests by tagging each message with a correlation ID:

::code-wrapper{language="dart"}
```dart
final replies = ReceivePort();
final worker = await Isolate.spawn(jsonWorker, replies.sendPort, debugName: 'json-actor');
final stream = replies.asBroadcastStream();
final workerPort = await stream.first as SendPort;

workerPort.send((1, '{"ok":true}'));
final (_, decoded) = await stream.firstWhere((m) => (m as (int, dynamic)).$1 == 1) as (int, dynamic);
```
::

When shutting down a persistent worker, always close your `ReceivePort` and terminate the isolate so an open port does not keep the Dart process alive:

::code-wrapper{language="dart"}
```dart
replies.close();
worker.kill(priority: Isolate.immediate);
```
::

## `TransferableTypedData` — Zero-Copy Buffer Transfer

Sending a 50MB `Uint8List` directly to an isolate deep-copies all 50MB ($O(n)$ time and $2\times$ peak RAM). `TransferableTypedData` detaches the underlying C++ backing store and hands ownership to the receiving isolate in $O(1)$ time.

**❌ Naive — Deep-copying a large byte buffer across heaps**

::code-wrapper{language="dart"}
```dart
Future<int> hashBytesBad(Uint8List pixels) {
  return Isolate.run(() => pixels.fold(0, (h, b) => (h * 31 + b) & 0x7fffffff));
}
```
::

**✅ Pro Fix — Zero-copy transfer via `TransferableTypedData`**

::code-wrapper{language="dart"}
```dart
Future<Uint8List> invertPixels(Uint8List pixels) async {
  final payload = TransferableTypedData.fromList([pixels]);
  final reply = await Isolate.run(() {
    final buf = payload.materialize().asUint8List(); // O(1) ownership move
    for (var i = 0; i < buf.length; i++) buf[i] = 255 - buf[i];
    return TransferableTypedData.fromList([buf]); // O(1) move back
  });
  return reply.materialize().asUint8List();
}
```
::

**Why:** `TransferableTypedData` transfers pointer ownership of the external typed-data buffer inside the VM without copying bytes, and immediately marks it consumed so `materialize()` can only be called once.

## When to Use Isolates (and When Not To)

Async `Future`s and `Isolate`s solve completely different bottlenecks: `async`/`await` yields during **I/O waits** on a single thread, whereas isolates add **parallel CPU cores**.

| Workload | Example | Right Tool | Why |
| :--- | :--- | :--- | :--- |
| **Network / Disk I/O** | HTTP `get`, `File.readAsString`, DB query | `async` / `await` on main isolate | OS kernel handles I/O asynchronously; isolate spawn + copy only adds latency |
| **Single Heavy CPU Task (>16ms)** | 10MB JSON parse, crypto hash, image resize | `Isolate.run` | Prevents blocking the 60/120fps frame budget on the main event loop |
| **High-Frequency CPU Tasks** | Live camera frame filtering, audio chunks | Persistent `Isolate.spawn` pool | Amortizes the ~20–50ms isolate startup cost across thousands of messages |

**❌ Naive — Wrapping non-blocking async I/O in `Isolate.run`**

::code-wrapper{language="dart"}
```dart
final body = await Isolate.run(() => http.read(Uri.parse(url))); // pointless spawn + copy!
```
::

**✅ Pro Fix — Await I/O on main; isolate only the CPU-bound parse**

::code-wrapper{language="dart"}
```dart
final raw = await http.read(Uri.parse(url)); // non-blocking I/O on main loop
final data = await Isolate.run(() => jsonDecode(raw)); // CPU parse on worker core
```
::

**Why:** `http.read` suspends without occupying the CPU while the OS socket waits for packets, whereas `jsonDecode` burns pure CPU cycles that would otherwise stall UI rendering and timer callbacks.

## 💡 Tips & Tricks

- **Performance**: Wrap both outbound and inbound `Uint8List` payloads in `TransferableTypedData` when moving megabytes of image, audio, or file bytes so neither direction triggers an $O(n)$ heap copy.
- **Idiom**: Use Dart 3 records like `(taskId, payload)` as message envelopes over `SendPort` instead of writing boilerplate `_Request` and `_Response` wrapper classes.
- **Safety**: Keep closures passed to `Isolate.run` small and top-level or static where possible — accidentally referencing `this` inside an instance method forces the VM to copy the entire enclosing `this` object graph (or fail if `this` holds a socket/controller).

::code-wrapper{language="dart"}
```dart
// Extract primitive fields locally before Isolate.run so `this` isn't captured!
final raw = this.rawPayload;
final parsed = await Isolate.run(() => jsonDecode(raw));
```
::

- **Debug**: Always pass `debugName: 'audio-worker'` to `Isolate.spawn` and `Isolate.run(..., debugName: 'json-parse')` so CPU flame charts and memory heaps are labeled clearly in Dart DevTools.

## ⚠️ Edge Cases & Gotchas

- **Gotcha — Unsendable captured objects crash at runtime**: Native resources like open `Socket`, `HttpClient`, `ReceivePort`, or `StreamController` instances cannot cross heaps and throw `ArgumentError: Illegal argument in isolate message` when captured by an isolate closure.
- **Gotcha — Open `ReceivePort` leaks keep the CLI/app alive**: The Dart VM will not exit `main()` as long as any non-daemon `ReceivePort` remains open; always call `receivePort.close()` in a `finally` block.
- **Gotcha — Web targets have no Dart VM isolates**: Compiling to JS or Wasm runs on the browser's single-threaded main loop where `Isolate.spawn` throws `UnsupportedError`; guard cross-platform packages or offload browser parallelism to Web Workers via `dart:js_interop`.
- **Gotcha — Double-materializing `TransferableTypedData` throws**: Calling `.materialize()` a second time on the same `TransferableTypedData` throws an `ArgumentError` because buffer ownership has already been detached.
- **Gotcha — `Isolate.kill()` skips `finally` blocks**: Forcibly killing a worker halts execution without running pending async cleanups or Dart `finally` blocks; send a graceful `'shutdown'` message over the `SendPort` when the worker manages temp files or FFI pointers.

## 🔍 Spot the Bug

This method inside `AuthController` looks harmless, yet calling `hashPassword('s3cr3t')` crashes at runtime with `Illegal argument in isolate message: object is unsendable`. Why?

::code-wrapper{language="dart"}
```dart
class AuthController {
  final StreamController<String> _events = StreamController.broadcast();
  final int _rounds = 12;

  Future<int> hashPassword(String password) {
    return Isolate.run(() => password.hashCode ^ _rounds);
  }
}
```
::

<details>
<summary>Answer</summary>

Reading `_rounds` inside the closure implicitly captures `this` (`this._rounds`). When `Isolate.run` deep-copies the closure across the isolate boundary, it tries to copy the entire `AuthController` instance — including `_events` (`StreamController`), which is tied to the main isolate and **unsendable**.

Copy the primitive field into a local variable *before* `Isolate.run` so `this` is never captured:

::code-wrapper{language="dart"}
```dart
Future<int> hashPassword(String password) {
  final rounds = _rounds; // local int — `this` is no longer captured
  return Isolate.run(() => password.hashCode ^ rounds);
}
```
::

</details>
