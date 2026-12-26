---
title: "15 — Event Loop Internals: Call Stack, Microtasks, Macrotasks & Rendering"
description: "Microtask/macrotask, queueMicrotask, blocking, starvation — understand execution order"
section: "Intermediate"
tags: ["callbacks", "the", "event", "loop"]
---

# 15 — Event Loop Internals: Call Stack, Microtasks, Macrotasks & Rendering

JavaScript executes your code on a **single main thread** with one call stack—yet browsers smoothly animate at 60 FPS while awaiting network streams, and Node.js handles tens of thousands of concurrent sockets. The secret is the **Event Loop**, an orchestrator sitting between V8 and native C++/Rust host APIs (`libuv` in Node, Blink/WebKit task runners in browsers). Mastering the exact priority rules between the Call Stack, the Microtask Queue, Macrotasks, and the Render Pipeline eliminates mysterious race conditions, UI freezes, and timer drift.

**Practice goal** · Queue a second microtask inside the first callback.

## Quick prediction

What happens here, and why?

::code-wrapper{language="javascript"}
```javascript
setTimeout(() => console.log("timer"), 0); Promise.resolve().then(() => console.log("promise"))
```
::

<details>
<summary>Check your reasoning</summary>

Logs `"promise"` first, then `"timer"`. Even with a `0ms` delay, `setTimeout` enqueues a **macrotask**, whereas `Promise.then` enqueues a **microtask**. The engine drains the entire microtask queue right after the current synchronous script finishes, before picking the next macrotask.

</details>

<details>
<summary>Compare your solution</summary>

::code-wrapper{language="javascript"}
```javascript
queueMicrotask(() => queueMicrotask(() => console.log("inner")));
queueMicrotask(() => console.log("peer"));
```
::

Logs `"peer"`, then `"inner"`. Both run in the **same microtask drain** (before any timer or paint), because microtasks follows FIFO order and newly queued microtasks append to the active drain.

</details>

## One Event Loop Tick: Exact Execution Order

Every turn ("tick") of the browser event loop follows a strict four-stage cycle:

| Stage | Queue / Source | Drain Rule |
| :--- | :--- | :--- |
| **1. Macrotask (Task)** | Initial `<script>`, `setTimeout`, `setInterval`, `MessageChannel`, I/O, click events | Execute **exactly ONE** task until the Call Stack empties. |
| **2. Microtask Checkpoint** | `Promise.then/catch/finally`, `queueMicrotask`, `MutationObserver` | Drain **ALL** queued microtasks—**including new ones queued mid-drain**! |
| **3. Render Opportunity** | Browser display vsync (~16.6 ms @ 60 Hz): `requestAnimationFrame` → Style → Layout → Paint | Runs **only** when a frame is due; skipped on non-visual ticks or in Node.js. |
| **4. Next Tick** | Loop back to Stage 1 (or sleep until OS I/O wakes the thread) | Picks the next oldest ready macrotask. |

Trace all stages together in 8 lines:

::code-wrapper{language="javascript"}
```javascript
console.log("1: sync start");
setTimeout(() => console.log("6: macrotask"), 0);
Promise.resolve()
  .then(() => console.log("3: microtask 1"))
  .then(() => console.log("5: microtask 3 (chained)"));
queueMicrotask(() => console.log("4: microtask 2"));
console.log("2: sync end");
// Output: 1 -> 2 -> 3 -> 4 -> 5 -> 6
```
::

Watch why `"4: microtask 2"` runs **between** `"3"` and `"5"`:

1. Sync code logs `"1"`, schedules timer `"6"`, queues microtask `"3"`, queues microtask `"4"`, and logs `"2"`.
2. Microtask queue starts as `["3", "4"]`. Running `"3"` resolves its `.then()` Promise, appending `"5"` to the back of the queue (`["4", "5"]`).
3. `"4"` runs next, followed by `"5"`. Only once the microtask queue is completely empty does Stage 1 of the next tick run `"6: macrotask"`.

## Microtask Full-Drain Semantics & Starvation

Because Stage 2 keeps draining until the microtask queue reaches length zero, microtasks scheduled inside microtasks bypass rendering and macrotasks completely.

**❌ Naive (recursive microtasks starve UI paints and I/O forever):**

::code-wrapper{language="javascript"}
```javascript
function freezeTab() {
  queueMicrotask(freezeTab); // microtask queue NEVER hits 0 — tab hangs!
}
```
::

**✅ Pro Fix (yield via macrotask or `scheduler.yield()` so renders and I/O breathe):**

::code-wrapper{language="javascript"}
```javascript
async function yieldToMain() {
  if (globalThis.scheduler?.yield) return scheduler.yield();
  return new Promise(resolve => setTimeout(resolve, 0));
}
```
::

**Why**: `setTimeout` and `scheduler.yield()` push the continuation into a **future task**, letting the browser complete Stage 3 (paint user input!) before resuming work.

### Node.js Priority Twist: `process.nextTick` vs `Promise`

In Node.js, `process.nextTick()` has its own special queue that drains **even before Promise microtasks**, whereas `setImmediate()` runs in `libuv`'s `check` phase right after I/O polling:

::code-wrapper{language="javascript"}
```javascript
Promise.resolve().then(() => console.log("2: promise microtask"));
process.nextTick(() => console.log("1: nextTick (highest async priority)"));
// Output: 1 -> 2 (prefer queueMicrotask in modern Node to avoid nextTick starvation)
```
::

## Callbacks, Error-First Convention & Zalgo

Before Promises, Node APIs standardized on **error-first callbacks** `(err, data) => ...`. Beyond deep nesting ("callback hell"), raw callbacks harbor a classic reliability bug nicknamed **Releasing Zalgo**: invoking a callback **synchronously** on cache hits and **asynchronously** on cache misses.

**❌ Naive ("Zalgo" — unpredictably sync OR async):**

::code-wrapper{language="javascript"}
```javascript
function getData(key, cb) {
  if (cache.has(key)) return cb(null, cache.get(key)); // ❌ runs BEFORE caller's next line!
  fetchFromDisk(key, cb);                              // runs AFTER caller's next line
}
```
::

**✅ Pro Fix (guarantee consistent async timing with `queueMicrotask` or `async`):**

::code-wrapper{language="javascript"}
```javascript
function getDataSafe(key, cb) {
  if (cache.has(key)) return queueMicrotask(() => cb(null, cache.get(key)));
  fetchFromDisk(key, cb);
}
```
::

**Why**: Callers attaching listeners or initializing variables on the line after `getData(k, cb)` get deterministic execution order when `cb` always fires after the current synchronous stack frame unwinds.

## Keeping the Main Thread Unblocked

A single synchronous CPU loop running for 200 ms blocks **every** click, scroll frame, CSS JS-driven animation, and incoming socket handler on that thread.

- **For medium UI work (sorting/formatting 50k items)**: Slice work into ~5–10 ms chunks and `await yieldToMain()` between chunks so frames still paint at 60 FPS.
- **For heavy CPU compute (crypto, image parsing, ML)**: Offload to a **Web Worker** (browser) or **`node:worker_threads`** (Node.js), which spins up a separate V8 isolate with its own independent Event Loop:

::code-wrapper{language="javascript"}
```javascript
const worker = new Worker(new URL("./heavy-worker.js", import.meta.url));
worker.postMessage({ count: 50_000_000 });
worker.onmessage = ({ data }) => console.log("computed off-thread:", data);
```
::

## 💡 Tips & Tricks

- **Performance**: Batch synchronous mutations into a single microtask flush so multiple property changes trigger one calculation instead of three:

::code-wrapper{language="javascript"}
```javascript
let dirty = false;
function scheduleFlush(flushFn) {
  if (!dirty) { dirty = true; queueMicrotask(() => { dirty = false; flushFn(); }); }
}
```
::

- **Operations**: Measure Node.js event loop lag in production with `perf_hooks.monitorEventLoopDelay()`—p99 lag > 50 ms signals synchronous CPU blocking (like huge `JSON.parse` or catastrophic regex backtracking).

::code-wrapper{language="javascript"}
```javascript
import { monitorEventLoopDelay } from "node:perf_hooks";
const h = monitorEventLoopDelay({ resolution: 20 }); h.enable();
// Read h.percentile(99) / 1e6 for p99 lag in milliseconds
```
::

- **Idiom**: Use `requestAnimationFrame` (not `setTimeout(fn, 16)`) for visual updates so your callback aligns right before the browser's Style/Layout/Paint pass without tearing frames.
- **Safety**: Pass `{ signal: AbortController.signal }` into timers, `fetch`, and `addEventListener` to cleanly cancel pending callbacks on component unmount or request timeout.

## ⚠️ Edge Cases & Gotchas

- **HTML5 Nested Timer Clamping (4 ms Floor)**: In browsers, once `setTimeout` calls nest more than **5 levels deep**, the spec clamps the minimum delay to **>= 4 ms** even if you pass `0`! Need sub-millisecond macrotask yielding? Use `MessageChannel` or `scheduler.yield()`.
- **Background Tab Throttling**: Inactive browser tabs throttle `setTimeout`/`setInterval` to once per second (or once per minute!) and pause `requestAnimationFrame` completely. Never rely on `setInterval` ticks to count elapsed wall-clock time—always compute `Date.now() - startTime` or `performance.now()`.
- **`setInterval` Overlap & Drift**: `setInterval(fn, 100)` schedules ticks blindly without checking whether `fn` finished. For async polling, chain self-correcting `setTimeout` calls *after* each `await` finishes:

::code-wrapper{language="javascript"}
```javascript
async function poll(fn, ms) {
  await fn();
  setTimeout(() => poll(fn, ms), ms); // never overlaps slow requests!
}
```
::

- **Synchronous `DOM.click()` Bypass**: When a *user* clicks a button, the browser dispatches each listener in its own task (draining microtasks between two listeners). Calling `button.click()` in JS dispatches listeners **synchronously on the active call stack**, postponing microtasks until `click()` returns!

## 🧠 Quick Quiz

What is the exact output order of this snippet?

::code-wrapper{language="javascript"}
```javascript
console.log("A");
setTimeout(() => console.log("B"), 0);
Promise.resolve().then(() => {
  console.log("C");
  queueMicrotask(() => console.log("D"));
});
Promise.resolve().then(() => console.log("E"));
console.log("F");
```
::

<details>
<summary>Answer</summary>

`A`, `F`, `C`, `E`, `D`, `B`

1. **Synchronous script**: Logs `A`, schedules macrotask `B`, queues microtask 1 (`C`), queues microtask 2 (`E`), logs `F`.
2. **Microtask drain (FIFO)**:
   - Runs microtask 1: logs `C` and appends `D` behind `E` in the microtask queue (`[E, D]`).
   - Runs `E`, then runs `D`.
3. **Next macrotask**: Microtask queue is finally empty, so the `setTimeout` callback logs `B`.

</details>
