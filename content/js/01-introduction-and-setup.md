---
title: "01 — Engine Architecture, Runtime Model & Execution Pipeline"
description: "Engine architecture, JIT compilation, event loop, memory model — the foundation for understanding all JS behavior"
section: "Foundations"
tags: ["introduction", "setup"]
---

# 01 — Engine Architecture, Runtime Model & Execution Pipeline

When you run a JavaScript file, it does not magically interpret text line by line in isolation—an engine like V8 parses your source into an Abstract Syntax Tree (AST), compiles it to bytecode, and optimizes hot paths into native machine code while a single-threaded event loop schedules asynchronous work. Understanding this pipeline explains why some functions suddenly slow down when passed mixed types, why heavy loops freeze browser tabs, and why a `Promise` resolves ahead of a `0ms` timer. Picture the runtime as **one fast chef (the call stack)** backed by **an urgent sticky-note rail (microtasks)** and **a ticket wheel of external orders (macrotasks)**.

**Practice goal** · Add a zero-delay timer alongside a microtask and predict all three log positions.

## Quick prediction

What happens here, and why?

::code-wrapper{language="javascript"}
```javascript
queueMicrotask(() => console.log('commit')); console.log('draft')
```
::

<details>
<summary>Check your reasoning</summary>

Logs `draft` first, then `commit`. Synchronous code on the current call stack always runs to completion before the engine drains queued microtasks.

</details>

<details>
<summary>Compare your solution</summary>

::code-wrapper{language="javascript"}
```javascript
setTimeout(() => console.log(3), 0); queueMicrotask(() => console.log(2)); console.log(1)
```
::

The output is `1`, `2`, `3`. Synchronous stack work finishes (`1`), all microtasks drain (`2`), and only then does the next macrotask tick run `setTimeout` (`3`).

</details>

## How a JS Engine Executes Your Code

Modern engines (V8 in Chrome/Node, SpiderMonkey in Firefox, JavaScriptCore in Safari) execute code through a three-stage pipeline:

| Stage | Component (V8) | What Happens Under the Hood |
|-------|----------------|-----------------------------|
| **1. Parse** | Scanner + Parser | Tokenizes characters and builds an AST. Syntax errors fail here before any line executes. |
| **2. Compile** | Ignition → TurboFan | Ignition turns the AST into compact bytecode immediately; TurboFan JIT-compiles hot functions into native machine code. |
| **3. Execute** | Call Stack + Orinoco GC | Pushes an Execution Context per function call onto a LIFO stack and allocates objects on a garbage-collected heap. |

Every function call pushes a fresh **Execution Context** containing a Variable Environment (`var` and `function` declarations), a Lexical Environment (`let`, `const`, and outer scope link), and a `this` binding. During the context creation phase, declarations are registered before line 1 runs:

::code-wrapper{language="javascript"}
```javascript
console.log(typeof greet); // "function" — declaration + body hoisted
console.log(typeof x);     // "undefined" — var slot created early
// console.log(y);         // ReferenceError — let sits in the TDZ

function greet() { return 'hello'; }
var x = 10;
let y = 20;
```
::

Because the call stack is **Last-In, First-Out (LIFO)** and V8 does not implement Tail-Call Optimization (only Safari's JavaScriptCore does in strict mode), unbounded recursion exhausts stack frames:

::code-wrapper{language="javascript"}
```javascript
function countdown(n) {
  if (n === 0) return 'done';
  return countdown(n - 1); // adds a new stack frame on every call
}
// countdown(100_000); // RangeError: Maximum call stack size exceeded
```
::

## Blocking the Main Thread vs Yielding

JavaScript has a single call stack per thread. While synchronous CPU work occupies that stack, the browser cannot paint frames, respond to clicks, or run timer callbacks.

**❌ Naive Beginner Snippet — Synchronous CPU Monopoly**

::code-wrapper{language="javascript"}
```javascript
const slowFib = (n) => (n <= 1 ? n : slowFib(n - 1) + slowFib(n - 2));
// slowFib(45); // freezes clicks, scrolling, and timers for ~5 seconds
```
::

**✅ Pro Fix — Chunked Iteration That Yields to the Event Loop**

::code-wrapper{language="javascript"}
```javascript
async function fibBig(n, step = 5000) {
  let a = 0n, b = 1n;
  for (let i = 0; i < n; i++) {
    [a, b] = [b, a + b];
    if (i % step === step - 1) await new Promise((r) => setTimeout(r, 0));
  }
  return a;
}
```
::

**Why it works**: Slicing a linear `BigInt` loop into chunks and awaiting a macrotask boundary lets the browser render frames and handle user input between batches—or move heavy CPU work entirely into a Web Worker / `worker_threads`.

## V8 JIT Type Speculation & Hidden Classes

TurboFan speeds up hot functions by speculating that future inputs match previously observed types and object layouts (**Hidden Classes / Maps**). Breaking those assumptions triggers a costly **deoptimization** bailout back to Ignition bytecode.

**❌ Naive Beginner Snippet — Polymorphic Types & Ad-Hoc Properties**

::code-wrapper{language="javascript"}
```javascript
const add = (a, b) => a + b;
for (let i = 0; i < 10_000; i++) add(i, 1); // compiled to fast int math
add('10', '20'); // type mismatch! TurboFan deoptimizes back to bytecode

const p1 = { x: 1, y: 2 };
const p2 = { y: 2, x: 1 }; // reversed key order = separate hidden class
p1.z = 3;                  // post-creation mutation = shape transition
```
::

**✅ Pro Fix — Monomorphic Signatures & Upfront Shapes**

::code-wrapper{language="javascript"}
```javascript
function createPoint(x, y, z = 0) {
  return { x, y, z }; // identical key order & count every time
}
const fastA = createPoint(1, 2);
const fastB = createPoint(3, 4, 5); // shares the exact hidden class
```
::

**Why it works**: When every instance initializes the same properties in the exact same order, V8 reuses a single hidden class and serves property reads (`point.x`) from a 1-instruction **Inline Cache (IC)** offset instead of a dictionary lookup.

## Browser vs Node.js & Event Loop Ordering

Both Chrome and Node.js embed V8, so pure ECMAScript (`Promise`, `Map`, closures, classes) behaves identically. What differs is the **host environment** around V8:

| Capability | Browser Host | Node.js Host |
|------------|--------------|--------------|
| **Global Object** | `window` (`globalThis`) | `global` (`globalThis`) |
| **Platform APIs** | DOM (`document`), `localStorage`, Canvas, Web Audio | `fs`, `http`, `process`, `Buffer`, `worker_threads` |
| **Event Loop Provider** | Browser-native multi-queue coordinator + 60/120Hz paint | `libuv` cross-platform async I/O loop |
| **Highest Microtask** | `Promise.then` / `queueMicrotask` / `MutationObserver` | `process.nextTick` (drains even before Promise microtasks) |

On every event-loop turn, the runtime executes **one macrotask**, then drains **the entire microtask queue** (including newly enqueued microtasks) before painting or picking up the next macrotask:

::code-wrapper{language="javascript"}
```javascript
console.log('1: sync start');
setTimeout(() => console.log('4: macrotask'), 0);
Promise.resolve().then(() => console.log('3: microtask'));
console.log('2: sync end');
// Output: 1: sync start -> 2: sync end -> 3: microtask -> 4: macrotask
```
::

Beware **microtask starvation**: if a microtask recursively calls `queueMicrotask`, the microtask queue never empties and timers, I/O, and screen repaints freeze indefinitely.

## Memory Model: Stack Values vs Heap References

Primitives (`number`, `string`, `boolean`, `null`, `undefined`, `symbol`, `bigint`) have value semantics—copying gives an independent value. Objects, arrays, and functions live on the **heap**, and variables hold references (pointers) to them:

::code-wrapper{language="javascript"}
```javascript
let a = 42, b = a;
a = 99; // b is still 42 (independent primitive copy)

const orig = { count: 1 };
const alias = orig; // copies the reference, NOT the object
orig.count = 99;
console.log(alias.count); // 99 — both point to the same heap object
```
::

V8's generational garbage collector (**Orinoco**) scavenges short-lived objects in a fast young nursery and sweeps long-lived survivors in the old generation. An object stays alive as long as any reachable root or closure references it:

::code-wrapper{language="javascript"}
```javascript
function makeCounter() {
  const huge = new Uint8Array(10_000_000);
  const len = huge.length; // extract the 8-byte number you actually need
  return () => len;        // huge is NOT captured and can be GC'd!
}
```
::

When building caches that must not block garbage collection, wrap the target in `new WeakRef(obj)` (reading via `ref.deref()`) or key metadata inside a `WeakMap`.

## 💡 Tips & Tricks

- **Portability**: Always prefer `globalThis` over `window`, `self`, or `global` so utility code runs seamlessly across browsers, Web Workers, and Node.js.
- **Operations**: Feature-detect capabilities directly (`typeof scheduler?.yield === 'function'`) rather than sniffing user-agent strings or runtime version numbers.
- **Performance**: Yield cleanly during long UI tasks with `await scheduler.yield()` (falling back to `setTimeout`), which lets the browser paint while keeping continuation priority ahead of unrelated timers:

::code-wrapper{language="javascript"}
```javascript
const yieldControl = () =>
  globalThis.scheduler?.yield?.() ?? new Promise((r) => setTimeout(r, 0));
```
::

- **Debug**: Measure execution intervals with `performance.now()` instead of `Date.now()`—it provides sub-millisecond monotonic timing that never jumps backward during NTP system clock syncs.

## ⚠️ Edge Cases & Gotchas

- **Cross-Realm `instanceof`**: Every `<iframe>` or Node `vm` context owns separate built-in constructors, so `iframeArr instanceof Array` evaluates to `false`. Always use `Array.isArray(val)`:

::code-wrapper{language="javascript"}
```javascript
console.log(Array.isArray([])); // true across iframes, workers, and vm realms
```
::

- **Historical `typeof null` Bug**: Since 1995, null's zeroed pointer tag caused `typeof null === 'object'`. Check for null explicitly (`val === null`) before inspecting object properties:

::code-wrapper{language="javascript"}
```javascript
const isPlainObj = (v) => typeof v === 'object' && v !== null && !Array.isArray(v);
```
::

- **Empty Containers Are Truthy**: Unlike Python, `Boolean([])` and `Boolean({})` are both `true` because every object reference is truthy in JavaScript. Check `arr.length > 0` or `Object.keys(obj).length > 0`.
- **Self-Inequality of `NaN`**: `NaN === NaN` is `false` per IEEE 754. Use `Number.isNaN(val)` (not global `isNaN()`, which coerces strings like `'foo'` to `NaN` first) or `Object.is(val, NaN)`.

## 🧠 Quick Quiz

What is the exact output order of this snippet?

::code-wrapper{language="javascript"}
```javascript
console.log('A');
setTimeout(() => console.log('B'), 0);
Promise.resolve().then(() => {
  console.log('C');
  queueMicrotask(() => console.log('D'));
});
console.log('E');
```
::

<details>
<summary>Answer</summary>

`A`, `E`, `C`, `D`, `B`.

1. `A` and `E` run synchronously on the call stack during the initial script turn.
2. The call stack empties, so the engine drains the microtask queue: `Promise.then` logs `C` and queues `D`.
3. Because microtasks added *during* a microtask drain run in the **same turn**, `D` logs immediately before yielding to the macrotask queue.
4. Finally, the next macrotask tick executes the `setTimeout` callback and logs `B`.

</details>
