---
title: "26 — Performance: Memory Leaks, Hidden Classes & Benchmarking"
description: "V8 hidden classes, closure leaks, benchmarking, lazy evaluation — make JS fast and memory-efficient"
section: "Advanced"
tags: ["performance", "optimization"]
---

# 26 — Performance: Memory Leaks, Hidden Classes & Benchmarking

JavaScript looks dynamically typed on the surface, yet modern engines execute hot paths near native C++ speed—until an accidental shape mutation or holey array forces V8 to bail out of its optimizing JIT (TurboFan). Real-world performance comes from working *with* the engine: keeping object shapes monomorphic, avoiding accidental closure retention in the garbage collector, computing lazily, and measuring without falling for dead-code elimination traps.

**Practice goal** · Deduplicate records by ID in O(n) while keeping the latest entry.

## Quick prediction

What happens here, and why?

::code-wrapper{language="javascript"}
```javascript
console.log(new Set([{ id: 1 }, { id: 1 }]).size);
```
::

<details>
<summary>Check your reasoning</summary>

Prints `2`. `Set` compares object entries by heap reference (`SameValueZero`), not structural content, so two distinct `{ id: 1 }` literals both remain in the set.

</details>

<details>
<summary>Compare your solution</summary>

::code-wrapper{language="javascript"}
```javascript
const latestById = (rows) => [...new Map(rows.map((r) => [r.id, r])).values()];
```
::

Keying a `Map` by `r.id` deduplicates in O(n) time (vs O(n²) with `.findIndex()` inside `.filter()`), overwriting duplicate IDs with the latest object while keeping first-seen insertion order.

</details>

## V8 Hidden Classes (Shapes) & Inline Caches

V8 does not look up object properties in a slow string hash table on every read. Instead, it assigns every object a **Hidden Class** (called a `Map` inside V8) describing property names and exact memory offsets. When a function repeatedly sees the *same* Hidden Class (**monomorphic**), V8's Inline Cache (IC) reads the property via a single fixed pointer offset.

**❌ Naive — Inconsistent property order and `delete` fracture Hidden Classes**

::code-wrapper{language="javascript"}
```javascript
function makeUser(name, isAdmin) {
  const u = {};
  if (isAdmin) { u.role = "admin"; u.name = name; } // Shape A: { role, name }
  else { u.name = name; u.role = "member"; }        // Shape B: { name, role }
  return u;
}
```
::

**✅ Pro Fix — Initialize all properties in the exact same order; nullify instead of `delete`**

::code-wrapper{language="javascript"}
```javascript
function makeUser(name, isAdmin) {
  return {
    name,
    role: isAdmin ? "admin" : "member",
    tempToken: null, // reserve slot upfront; reset to null instead of `delete u.tempToken`
  };
}
```
::

**Why**: Different property insertion orders build diverging Hidden Class transition trees, turning call sites **polymorphic** or **megamorphic** (>4 shapes) and forcing slow dictionary lookups. Likewise, `delete obj.prop` switches an object into slow dictionary mode.

## Closure & DOM Memory Leaks

V8's garbage collector frees objects only when they become unreachable from GC roots. Importantly, V8 allocates a **single shared `Context` object** for all inner functions declared in the same lexical scope!

**❌ Naive — Shared lexical context retains an 8 MB buffer forever**

::code-wrapper{language="javascript"}
```javascript
function parsePayload(raw) {
  const hugeBuffer = new Uint8Array(8_000_000).fill(1);
  const debugOnly = () => hugeBuffer[0]; // forces hugeBuffer into shared closure Context!
  const summary = raw.slice(0, 16);
  return () => summary; // retains the shared Context -> hugeBuffer never GC'd!
}
```
::

**✅ Pro Fix — Null out or scope away heavy data; extract primitives early**

::code-wrapper{language="javascript"}
```javascript
function parsePayload(raw) {
  const firstByte = new Uint8Array(8_000_000).fill(1)[0]; // buffer unreferenced immediately
  const summary = raw.slice(0, 16);
  return () => ({ summary, firstByte }); // captures only tiny values
}
```
::

**Why**: Because `debugOnly` referenced `hugeBuffer`, V8 hoisted `hugeBuffer` into the shared lexical `Context` kept alive by the returned closure—even though `debugOnly` itself was never returned.

## Accurate Benchmarking (`performance.now`)

Microbenchmarks lie easily in JIT-compiled languages: cold runs measure interpreter overhead instead of optimized machine code, while unused loop results allow TurboFan to **eliminate your computation entirely** (0.0000 ms!).

::code-wrapper{language="javascript"}
```javascript
let sink; // module-scope sink prevents dead-code elimination (DCE)

function bench(fn, runs = 100_000) {
  for (let i = 0; i < 2_000; i++) sink = fn(i); // 1. Warm up V8 ICs + TurboFan
  const t0 = performance.now();                 // 2. Monotonic sub-ms clock
  for (let i = 0; i < runs; i++) sink = fn(i);
  return (performance.now() - t0) / runs;
}
```
::

## Deep Cloning: `structuredClone` vs JSON

| Method | Speed | Circular Refs | `Date` / `Map` / `Set` / `TypedArray` | Failure Cases |
|---|---|---|---|---|
| `structuredClone(val)` | Fast (native C++) | ✅ Preserved | ✅ Preserved | Throws `DataCloneError` on functions, `Symbol`, DOM nodes; strips class prototypes |
| `JSON.parse(JSON.stringify(val))` | Slower (UTF-16 string round-trip) | ❌ Throws `TypeError` | ❌ `Date` → string, `Map`/`Set` → `{}`, `NaN` → `null`, `undefined` → dropped | Throws on `BigInt` |
| Shallow `{ ...val }` | Fastest (O(keys)) | N/A | Nested references shared (not deep) | Mutating nested objects mutates original |

::code-wrapper{language="javascript"}
```javascript
const state = { at: new Date(), tags: new Set(["v8", "perf"]) };
const copy = structuredClone(state);
console.log(copy.tags instanceof Set, copy.tags !== state.tags); // true, true
```
::

## Lazy Evaluation & Bounded Memoization

Why allocate a 10-million-item array with `.map().filter().slice(0, 5)` when modern **Iterator Helpers** (`Iterator.from`) and generators pull one item at a time in O(1) memory?

::code-wrapper{language="javascript"}
```javascript
function* naturals() {
  for (let n = 1; ; n++) yield n; // infinite stream, zero upfront array allocation
}

const firstFiveSquares = naturals()
  .map((n) => n * n)
  .filter((sq) => sq % 2 === 0)
  .take(5)
  .toArray(); // [4, 16, 36, 64, 100] — stops computing after 5 matches!
```
::

When memoizing pure functions, always cap cache growth (FIFO/LRU) or key objects with `WeakMap` so cached entries don't become a slow-motion memory leak:

::code-wrapper{language="javascript"}
```javascript
function memoizeBounded(fn, max = 256) {
  const cache = new Map();
  return (key) => {
    if (cache.has(key)) return cache.get(key);
    const val = fn(key);
    if (cache.size >= max) cache.delete(cache.keys().next().value); // evict oldest
    cache.set(key, val);
    return val;
  };
}
```
::

## 💡 Tips & Tricks

- **Performance**: Prefer `Float64Array` or `Int32Array` for dense numeric workloads—TypedArrays store unboxed contiguous bytes in memory without pointer chasing or per-element boxing.
- **V8 Elements Kinds**: Keep arrays monomorphic and dense (`PACKED_SMI_ELEMENTS` or `PACKED_DOUBLE_ELEMENTS`). Pushing `undefined` or `"N/A"` into a number array permanently downgrades it to `PACKED_ELEMENTS` (boxed pointers)—V8 never upgrades an array's elements kind back!
- **DOM Batching**: Group all DOM layout reads (`el.getBoundingClientRect()`, `el.offsetHeight`) *before* any style writes (`el.style.transform = ...`) to avoid synchronous layout thrashing inside animation frames.
- **Memory**: Use `WeakMap` whenever attaching derived metadata or memoized results to object keys you don't own; entries vanish automatically on GC.

## ⚠️ Edge Cases & Gotchas

- **Holey Array Trap**: `new Array(10_000)` allocates a `HOLEY_SMI_ELEMENTS` array. Reading an unwritten slot forces V8 to check the array's prototype chain (`Array.prototype` and `Object.prototype`) unless V8's protector cell is intact—making sparse arrays dramatically slower than `Array.from({ length }, fn)` or `new Float64Array(n)`.
- **Leak**: Unbounded `memoize(fn)` functions keyed by request IDs or user timestamps grow indefinitely in long-running Node.js servers until the process hits V8's `--max-old-space-size` OOM crash.
- **Clock Trap**: Never benchmark with `Date.now()`—it has coarse 1 ms resolution and jumps forward or **backward** during OS NTP clock adjustments. Always use monotonic `performance.now()`.
- **Gotcha**: `JSON.stringify(args)` inside a generic memoizer treats `[undefined]`, `[null]`, and `[NaN]` identically (`"[null]"`), returning corrupted cache hits across distinct inputs!

## 🔍 Spot the Bug

Why does this array summation run significantly slower after a single diagnostic call?

::code-wrapper{language="javascript"}
```javascript
const scores = [10, 20, 30, 40];
scores[1000] = 50; // oops: sparse assignment!

function sum(arr) {
  let total = 0;
  for (let i = 0; i < arr.length; i++) total += arr[i] ?? 0;
  return total;
}
```
::

<details>
<summary>Answer</summary>

Assigning `scores[1000] = 50` creates 996 **holes** (`4..999`), permanently transitioning `scores` from `PACKED_SMI_ELEMENTS` to `HOLEY_SMI_ELEMENTS` (or dictionary elements mode `DICTIONARY_ELEMENTS` for huge gaps). Now `sum(scores)` iterates 1,001 times instead of 5, and every hole checks `undefined` rather than streaming contiguous unboxed integers.

**Fix**: Push elements sequentially (`scores.push(50)`) for dense lists, or use a `Map` when indexing sparse integer keys:

::code-wrapper{language="javascript"}
```javascript
const sparseScores = new Map([[0, 10], [1, 20], [1000, 50]]);
```
::

</details>
