---
title: "22 — Timer Internals: setTimeout Drift, requestAnimationFrame & Scheduling Patterns"
description: "setTimeout drift, rAF, debounce/throttle implementations — control when code runs"
section: "Advanced"
tags: ["timers", "scheduling"]
---

# 22 — Timer Internals: setTimeout Drift, requestAnimationFrame & Scheduling Patterns

`setTimeout(fn, 100)` does not promise your callback runs in 100ms—it only asks the host runtime to enqueue a macrotask *no earlier than* 100ms, after the current call stack and every queued microtask finish draining. Misusing `setInterval` for animations causes dropped frames and overlapping async stampedes, while forgotten timer handles pin entire component closures in V8's heap forever. A pro aligns visual work with `requestAnimationFrame`, tames input bursts with debounce and throttle, and cancels scheduled work deterministically on teardown.

**Practice goal** · Cancel queued intermediate edits so only the final edit triggers a save.

## Quick prediction

What happens here, and why?

::code-wrapper{language="javascript"}
```javascript
const id = setTimeout(() => console.log("saved"), 0);
clearTimeout(id);
```
::

<details>
<summary>Check your reasoning</summary>

Prints nothing. Even with a `0` ms delay, `setTimeout` enqueues a future macrotask rather than executing synchronously, so `clearTimeout(id)` cancels it on the very next line before the event loop ever reaches the timer queue.

</details>

<details>
<summary>Compare your solution</summary>

::code-wrapper{language="javascript"}
```javascript
let timer;
const scheduleSave = (text) => {
  clearTimeout(timer);
  timer = setTimeout(() => console.log("saving:", text), 250);
};
scheduleSave("a");
scheduleSave("ab");
scheduleSave("abc"); // only "saving: abc" runs 250ms later
```
::

Each call clears the previous macrotask handle before scheduling a fresh 250ms window—the core mechanism of debouncing.

</details>

## Scheduling Queues & `setTimeout` Drift

The browser and Node.js runtimes process deferred callbacks across distinct priority queues on every turn of the event loop:

| API | Queue / Phase | Minimum Delay / Cadence | Best Used For |
|---|---|---|---|
| `queueMicrotask(fn)` | Microtask queue | Immediately after current stack | State batching before yield (careful: can starve paint!) |
| `requestAnimationFrame(fn)` | Pre-paint render step | Synced to VSync (~16.6ms @ 60Hz, 8.3ms @ 120Hz) | DOM animations, batched layout writes |
| `scheduler.yield()` | Prioritized task continuation | Next turn ahead of generic timers | Splitting >50ms CPU tasks without losing input responsiveness |
| `setTimeout(fn, ms)` | Macrotask timer heap | `>= ms` (~4ms clamp after 5 nested calls) | Timeouts, debouncing, backoff retries |
| `requestIdleCallback(fn)` | Post-frame idle slack | Whenever frame has spare ms | Low-priority telemetry, prefetching |

Because `setTimeout` is a **macrotask**, synchronous code and **all** Promise/microtask callbacks execute ahead of `setTimeout(fn, 0)`:

::code-wrapper{language="javascript"}
```javascript
setTimeout(() => console.log("3. macrotask"), 0);
Promise.resolve().then(() => console.log("2. microtask"));
console.log("1. sync");
// Logs: "1. sync" → "2. microtask" → "3. macrotask"
```
::

When you need a steady wall-clock ticker (like a countdown clock), naive `setTimeout` chaining drifts forward every time the main thread is busy. Subtract measured drift from `performance.now()` on each tick to stay locked to real time:

::code-wrapper{language="javascript"}
```javascript
function startClock(onTick, interval = 1000) {
  let expected = performance.now() + interval;
  let id = setTimeout(function step() {
    const drift = performance.now() - expected;
    onTick(drift);
    expected += interval;
    id = setTimeout(step, Math.max(0, interval - drift)); // compensate for late wakeups
  }, interval);
  return () => clearTimeout(id);
}
```
::

## `requestAnimationFrame` vs `setInterval` for UI Motion

Driving visual motion with `setInterval(fn, 16)` runs out of phase with the display's VSync signal—sometimes firing twice inside one frame (wasted CPU) and sometimes missing a frame boundary entirely (visible micro-stutter).

**❌ Naive — Unsynced `setInterval` Animation**

::code-wrapper{language="javascript"}
```javascript
setInterval(() => {
  box.style.transform = `translateX(${x++}px)`; // drifts out of VSync & keeps firing in background!
}, 16);
```
::

**✅ Pro Fix — Time-Delta `requestAnimationFrame` Loop**

::code-wrapper{language="javascript"}
```javascript
const start = performance.now();
function frame(now) {
  const progress = Math.min((now - start) / 600, 1); // 0 -> 1 over 600ms on 60Hz OR 120Hz!
  box.style.transform = `translateX(${progress * 200}px)`;
  if (progress < 1) requestAnimationFrame(frame);
}
requestAnimationFrame(frame);
```
::

**Why**: `requestAnimationFrame` fires immediately before the browser's style/layout/paint pipeline, adapts automatically to 60Hz, 120Hz ProMotion, or 144Hz monitors via the `DOMHighResTimeStamp` (`now`), and pauses automatically in background tabs to save battery.

## Debounce & Throttle

Both rate-limit noisy event streams, but they answer different timing questions:
- **Debounce** (*"Wait until the burst stops"*): Resets the timer on every call—ideal for search-as-you-type or auto-saving drafts.
- **Throttle** (*"Run at most once every `N` ms"*): Enforces a steady maximum rate during continuous activity—ideal for scroll indicators or cursor tracking.

Compact production **debounce** (preserving `this` and latest arguments):

::code-wrapper{language="javascript"}
```javascript
function debounce(fn, ms) {
  let id;
  return function (...args) {
    clearTimeout(id);
    id = setTimeout(() => fn.apply(this, args), ms);
  };
}
```
::

Compact production **throttle** with leading execution and trailing catch-up:

::code-wrapper{language="javascript"}
```javascript
function throttle(fn, ms) {
  let last = 0, id = null;
  return function (...args) {
    const rem = ms - (performance.now() - last);
    clearTimeout(id);
    if (rem <= 0) { last = performance.now(); fn.apply(this, args); }
    else id = setTimeout(() => { last = performance.now(); fn.apply(this, args); }, rem);
  };
}
```
::

## Anti-Pattern: Overlapping `async` `setInterval` & Leaked Handles

Passing an `async` function to `setInterval` is one of the most dangerous backend/frontend bugs: `setInterval` **never awaits** the returned Promise! If an API poll takes 3 seconds on a 1-second interval, requests stack up in parallel and hammer a struggling server.

**❌ Naive — Overlapping `setInterval` Stampede + No Cleanup**

::code-wrapper{language="javascript"}
```javascript
setInterval(async () => {
  await syncMetrics(); // if server slows to 3s, 3 requests pile up concurrently!
}, 1000);
```
::

**✅ Pro Fix — Self-Scheduling `setTimeout` Tied to an `AbortSignal`**

::code-wrapper{language="javascript"}
```javascript
function startPoller(task, ms, signal) {
  let id;
  const loop = async () => {
    try { await task(signal); } finally {
      if (!signal.aborted) id = setTimeout(loop, ms); // waits for completion BEFORE scheduling next!
    }
  };
  id = setTimeout(loop, ms);
  signal.addEventListener("abort", () => clearTimeout(id), { once: true });
}
```
::

**Why**: Scheduling the next `setTimeout` inside `finally` guarantees a strict `ms` breathing room *after* each request settles, and wiring `signal` clears any pending timer so V8 can garbage-collect closed-over component references.

## 💡 Tips & Tricks

- **Idiom**: Use a one-line `sleep` helper for clean exponential backoff loops (`const sleep = (ms) => new Promise((r) => setTimeout(r, ms));`), or in Node.js import `setTimeout as sleep` directly from `"node:timers/promises"` (which natively accepts `{ signal }`!).
- **Performance**: Break up long synchronous loops (>50ms) on the main thread with `await scheduler?.yield?.()` (falling back to `setTimeout(r, 0)`) so pending user clicks and paints don't freeze.
- **Node.js Operations**: Call `timer.unref()` on background housekeeping intervals in Node.js (`setInterval(pruneCache, 60_000).unref()`) so an idle cleanup timer doesn't prevent the Node process from exiting cleanly.
- **Accuracy**: Always measure elapsed intervals with `performance.now()` (monotonic high-resolution clock) rather than `Date.now()`, which can jump backward or forward during OS NTP clock adjustments.

## ⚠️ Edge Cases & Gotchas

- **Gotcha**: Delays inside `setTimeout(fn, ms)` are stored as a **signed 32-bit integer** (`max = 2,147,483,647` ms ≈ 24.85 days). Passing `25 * 86_400_000` overflows 32 bits and fires **immediately** (~1ms)!

::code-wrapper{language="javascript"}
```javascript
setTimeout(() => console.log("fires immediately!"), 2_147_483_648); // 32-bit signed int overflow!
```
::

- **Gotcha**: After 5 levels of nested `setTimeout`, HTML5 spec mandates clamping the minimum delay to **>= 4ms**, and inactive background tabs throttle timers to **>= 1000ms** (or pause them completely after several minutes) to conserve battery.
- **Gotcha**: Passing a non-arrow method directly (`setTimeout(user.save, 100)`) detaches `this`, binding `this` to `window` (or `undefined` in strict mode / Node ESM). Wrap in an arrow (`setTimeout(() => user.save(), 100)`).
- **Gotcha**: `clearTimeout` and `clearInterval` share the same browser ID pool—passing the wrong clearer technically works in browsers, **never** rely on it (Node.js returns distinct `Timeout` objects and linters flag the bug).

## 🧠 Quick Quiz

What happens over the first 2.5 seconds when `poll()` takes 1,500ms to resolve?

::code-wrapper{language="javascript"}
```javascript
let inFlight = 0;
setInterval(async () => {
  inFlight++;
  console.log("start, inFlight =", inFlight);
  await new Promise((r) => setTimeout(r, 1500));
  inFlight--;
}, 1000);
```
::

<details>
<summary>Answer</summary>

- At **1,000ms**: Tick 1 starts → logs `start, inFlight = 1`.
- At **2,000ms**: Tick 1 has **not finished** yet (it finishes at 2,500ms), yet `setInterval` fires Tick 2 anyway → logs `start, inFlight = 2`!
- At **2,500ms**: Tick 1 finally finishes (`inFlight` drops back to `1`).

Because `setInterval` ignores returned Promises, slow async tasks overlap and run concurrently. Always schedule the next poll **after** `await` completes using recursive `setTimeout`!

</details>
