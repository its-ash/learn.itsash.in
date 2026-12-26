---
title: "12 — Closure Internals: Lexical Environment, Capture & Memory Leaks"
description: "Lexical environment, loop bug, memory leaks, debounce — master closures for functional patterns"
section: "Intermediate"
tags: ["closures", "lexical", "scope"]
---

# 12 — Closure Internals: Lexical Environment, Capture & Memory Leaks

Every time you create an event handler, React hook, or debounced search box, JavaScript secretly bundles your function with a live backpack of surrounding variables. Under the hood, V8 allocates a heap-backed `Context` (Lexical Environment) linked to the function's internal `[[Environment]]` slot so inner functions can read and mutate outer bindings long after the parent stack frame pops. Understanding what enters that backpack separates clean stateful abstractions from invisible multi-megabyte memory leaks.

**Practice goal** · Build three callbacks that retain distinct IDs.

## Quick prediction

What happens here, and why?

::code-wrapper{language="javascript"}
```javascript
const readers = []; for (let i = 0; i < 2; i++) readers.push(() => i); console.log(readers[0]())
```
::

<details>
<summary>Check your reasoning</summary>

Prints `0`. In a `for (let i ...)` loop, V8 creates a fresh Lexical Environment binding per iteration. With `var`, a single shared binding would remain `2`.

</details>

<details>
<summary>Compare your solution</summary>

::code-wrapper{language="javascript"}
```javascript
const readers = Array.from({ length: 3 }, (_, id) => () => id);
```
::

Calling the three readers gives `0`, `1`, and `2`. Each callback invocation creates its own parameter binding `id`.

</details>

## Lexical Environment and the Scope Chain

A **closure** is a function paired with a reference to the **Lexical Environment** where it was defined. Normally, local variables disappear when a function returns; when an inner function references an outer variable, V8 promotes that binding from the call stack to a heap `Context` so it survives after `outer()` finishes.

::code-wrapper{language="javascript"}
```javascript
function outer() {
  const message = "hello from outer";
  return () => console.log(message); // [[Environment]] retains outer's Context
}

const greet = outer(); // outer() finishes, stack frame pops
greet();               // "hello from outer" — heap Context stays alive
```
::

When functions nest across multiple levels, each Lexical Environment holds an `outer` pointer forming a **scope chain**. Identifier resolution walks outward link by link (`c → b → a → global`) until it finds the first matching binding.

::code-wrapper{language="javascript"}
```javascript
const a = (x = 1) => {
  const b = (y = 2) => {
    const c = (z = 3) => console.log(x, y, z); // walks c -> b -> a
    c();
  };
  b();
};
a(); // 1 2 3
```
::

## The Classic Loop Closure Bug

Closures capture **live variable bindings**, not frozen snapshots of values at creation time.

**❌ Naive (`var` shares one function-scoped binding across every iteration):**

::code-wrapper{language="javascript"}
```javascript
for (var i = 0; i < 3; i++) {
  setTimeout(() => console.log(i), 0); // all 3 callbacks point to the same `i`
}
// Output: 3, 3, 3
```
::

**✅ Pro Fix (`let` allocates a fresh block binding per loop turn):**

::code-wrapper{language="javascript"}
```javascript
for (let i = 0; i < 3; i++) {
  setTimeout(() => console.log(i), 0); // each turn clones a distinct `i` binding
}
// Output: 0, 1, 2
```
::

**Why**: The ECMAScript `ForLoopEvaluation` step explicitly creates a new `DeclarativeEnvironmentRecord` before each `let` iteration and copies the incremented value into it, whereas `var` hoists one binding to the enclosing function scope.

## Closure for Encapsulation & Memoization

Before `#private` class fields existed, closures were JavaScript's primary mechanism for true data privacy. Outside code cannot inspect or tamper with `count` because no reference to the Lexical Environment record is exposed directly.

::code-wrapper{language="javascript"}
```javascript
function createCounter(initial = 0) {
  let count = initial; // private to this Lexical Environment
  return {
    inc: () => ++count,
    dec: () => --count,
    value: () => count,
  };
}
const c1 = createCounter(10), c2 = createCounter(0);
console.log(c1.inc(), c2.inc(), c1.count); // 11 1 undefined
```
::

You can apply the exact same private-state mechanism to build a generic `memoize` wrapper that caches expensive computations inside a hidden `Map`:

::code-wrapper{language="javascript"}
```javascript
function memoize(fn, keyOf = (...args) => JSON.stringify(args)) {
  const cache = new Map();
  return function (...args) {
    const k = keyOf(...args);
    if (!cache.has(k)) cache.set(k, fn.apply(this, args));
    return cache.get(k);
  };
}
```
::

## Closure-Induced Memory Leaks

Because V8 allocates a single shared `Context` object per scope for all closures created inside that scope, retaining a tiny callback can accidentally pin megabytes of sibling data in RAM.

**❌ Naive (capturing an entire megabyte buffer just to read `.length`):**

::code-wrapper{language="javascript"}
```javascript
function createLeak() {
  const hugeBuffer = new Array(1_000_000).fill("*"); // ~8 MB on heap
  return () => hugeBuffer.length; // pins hugeBuffer forever!
}
```
::

**✅ Pro Fix (extract primitive values before returning the closure):**

::code-wrapper{language="javascript"}
```javascript
function createSafe() {
  const hugeBuffer = new Array(1_000_000).fill("*");
  const len = hugeBuffer.length; // primitive number
  return () => len; // hugeBuffer is unreferenced and eligible for GC
}
```
::

**Why**: The garbage collector marks everything reachable from `[[Environment]]`. If `hugeBuffer` is referenced inside the returned arrow function, V8 stores it in the heap `Context` until the returned function itself becomes unreachable.

## Production Patterns: `once`, `debounce`, and `throttle`

Three workhorse UI utilities rely entirely on closure-captured state across calls:

- **`once`**: Caches the first return value and short-circuits every subsequent call.

::code-wrapper{language="javascript"}
```javascript
function once(fn) {
  let called = false, res;
  return function (...args) {
    return called ? res : ((called = true), (res = fn.apply(this, args)));
  };
}
```
::

- **`debounce`**: Resets a captured timer ID on every keystroke so `fn` fires only after `ms` of silence.

::code-wrapper{language="javascript"}
```javascript
function debounce(fn, ms) {
  let timer;
  return function (...args) {
    clearTimeout(timer);
    timer = setTimeout(() => fn.apply(this, args), ms);
  };
}
```
::

- **`throttle`**: Stores the `last` timestamp so scroll/resize handlers run at most once every `ms`.

::code-wrapper{language="javascript"}
```javascript
function throttle(fn, ms) {
  let last = 0;
  return function (...args) {
    const now = Date.now();
    if (now - last >= ms) { last = now; fn.apply(this, args); }
  };
}
```
::

## 💡 Tips & Tricks

- **Cleanup**: Return an unregister closure directly from event subscription helpers so callers never have to track listener references manually.

::code-wrapper{language="javascript"}
```javascript
const on = (el, ev, fn) => (el.addEventListener(ev, fn), () => el.removeEventListener(ev, fn));
```
::

- **Idiom**: Use small closures for finite state machines instead of verbose classes when you only need a transition method.

::code-wrapper{language="javascript"}
```javascript
const cycle = (list, i = -1) => () => list[(i = (i + 1) % list.length)];
const nextLight = cycle(["red", "green", "yellow"]);
```
::

- **Performance**: Prefer passing an explicit `keyOf` function to `memoize` (like `x => x` for single primitive arguments) instead of `JSON.stringify`, which allocates strings and fails on circular objects.
- **Debug**: In Chrome DevTools Memory tab, inspect a function's `[[Scopes]]` array in a Heap Snapshot to see every variable retained inside V8's `Context`.

## ⚠️ Edge Cases & Gotchas

- **Live Reference Trap**: Closures capture the **variable binding**, not the value at the moment the closure was created. Reassigning the variable mutates what existing closures read.

::code-wrapper{language="javascript"}
```javascript
let token = "v1";
const readToken = () => token;
token = "v2";
console.log(readToken()); // "v2" (not "v1"!)
```
::

- **Shared Context Pinning in V8**: If two functions are declared in the same scope, they share **one** V8 `Context`. Even if the surviving function never touches `bigData`, `bigData` stays pinned if a dead sibling function closed over it!

::code-wrapper{language="javascript"}
```javascript
function sharedScopeTrap() {
  const bigData = new Uint8Array(10_000_000);
  const unused = () => bigData[0]; // forces bigData into shared Context!
  return () => "tiny";             // retains shared Context -> leaks 10 MB!
}
```
::

- **`this` Is Not Lexically Captured by `function`**: Regular `function` expressions bind their own dynamic `this` on call; use arrow functions so `this` resolves lexically up the closure chain.
- **Unbounded Memoization Caches**: A closure-backed `new Map()` cache that never evicts entries becomes a memory leak on high-cardinality inputs (like user IDs or timestamps). Bound caches with an LRU limit or use `WeakMap` for object keys.

## 🔍 Spot the Bug

Why does clicking the button log stale `count = 0` forever even after `increment()` runs?

::code-wrapper{language="javascript"}
```javascript
function createWidget() {
  let state = { count: 0 };
  const { count } = state;
  return {
    increment: () => { state.count++; },
    logClick: () => console.log(count),
  };
}
```
::

<details>
<summary>Answer</summary>

`const { count } = state` destructures the primitive number `0` into a separate local constant `count` at setup time. `logClick` closes over `count` (`0`), while `increment` mutates `state.count`.

Read the property through the captured object binding (`() => console.log(state.count)`) or close directly over `let count = 0` and increment `count++`.

</details>
