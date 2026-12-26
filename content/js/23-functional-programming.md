---
title: "23 — Functional Programming: Immutability, Pure Functions & Monads"
description: "Pure functions, immutability, Either monad, Redux reducer — write predictable, testable code"
section: "Advanced"
tags: ["functional", "programming"]
---

# 23 — Functional Programming: Immutability, Pure Functions & Monads

Shared mutable objects are the silent root cause behind stale UI renders, race conditions, and flaky unit tests that require twenty mocks just to run. Functional programming in JavaScript replaces hidden in-place mutation with pure transformations over immutable values—reusing unchanged subtrees in V8's heap via structural sharing so reference checks (`prevState !== nextState`) finish in `O(1)`. A pro pushes I/O and time to the edges of the app, keeps business logic deterministic, and models expected failures explicitly as values (`Result` / `Either`).

**Practice goal** · Pick the mathematical identity element for an empty product reduction.

## Quick prediction

What happens here, and why?

::code-wrapper{language="javascript"}
```javascript
console.log([].reduce((sum, n) => sum + n, 0));
```
::

<details>
<summary>Check your reasoning</summary>

Prints `0`. Passing `0` (the additive identity) gives `.reduce()` a safe starting accumulator when the input array is empty; omitting the initial value on `[]` throws `TypeError: Reduce of empty array with no initial value`.

</details>

<details>
<summary>Compare your solution</summary>

::code-wrapper{language="javascript"}
```javascript
const product = (nums) => nums.reduce((acc, n) => acc * n, 1);
console.log(product([]), product([2, 3, 4])); // 1 24
```
::

`1` is the multiplicative identity: an empty product evaluates to `1`, whereas starting at `0` would wipe out every non-empty product to `0`.

</details>

## Pure Functions & Referential Transparency

A function is **pure** when two guarantees hold simultaneously:
1. **Deterministic**: Identical arguments always produce an identical return value (no reading `Date.now()`, `Math.random()`, globals, or network state).
2. **No Side Effects**: It never mutates caller arguments, external bindings, DOM nodes, or I/O streams.

When both hold, an expression is **referentially transparent**—you can memoize it safely, run it in parallel workers, or test it with zero mocks.

**❌ Naive — Mutating Input Arguments & Reading Hidden Time**

::code-wrapper{language="javascript"}
```javascript
function appendStamped(items, label) {
  items.push({ label, at: Date.now() }); // mutates caller's array + non-deterministic clock!
  return items;
}
```
::

**✅ Pro Fix — Inject Time Explicitly & Return a Fresh Array**

::code-wrapper{language="javascript"}
```javascript
const appendStamped = (items, label, now) => [...items, { label, at: now }];
```
::

**Why**: Passing `now` as data makes every test 100% reproducible (`appendStamped([], "boot", 1700000000)`), and `[...items, newEntry]` leaves the caller's original array reference untouched.

## Immutability & ES2023 Copying Array Methods

Historically, JavaScript's `Array.prototype` mixed non-mutating methods (`map`, `filter`, `slice`) with in-place mutators (`sort`, `reverse`, `splice`). Calling `.sort()` directly on state arrays is one of the classic React/Vue/Redux bugs—ES2023 introduced non-mutating counterparts you should reach for by default:

| In-Place Mutator (Avoid on Shared State) | Immutable ES2023+ Equivalent | What It Returns |
|---|---|---|
| `arr.sort(cmp)` | `arr.toSorted(cmp)` | Sorted shallow copy |
| `arr.reverse()` | `arr.toReversed()` | Reversed shallow copy |
| `arr.splice(i, del, ...add)` | `arr.toSpliced(i, del, ...add)` | Spliced shallow copy |
| `arr[i] = val` | `arr.with(i, val)` | Shallow copy with index `i` replaced |

**❌ Naive — `.sort()` Silently Mutates Original State Array**

::code-wrapper{language="javascript"}
```javascript
const scores = [40, 10, 90];
const topFirst = scores.sort((a, b) => b - a);
console.log(scores === topFirst, scores); // true [90, 40, 10] — original mutated!
```
::

**✅ Pro Fix — `.toSorted()` Preserves Structural Immutability**

::code-wrapper{language="javascript"}
```javascript
const scores = [40, 10, 90];
const topFirst = scores.toSorted((a, b) => b - a);
console.log(scores, topFirst); // [40, 10, 90] [90, 40, 10]
```
::

**Why**: `.toSorted()` allocates a new backing array before sorting, keeping `scores` unchanged while sharing object references inside the array.

For nested object updates, shallow-spread only the spine of ancestors leading to the changed property (**structural sharing**) so untouched sibling branches reuse the exact same memory pointers:

::code-wrapper{language="javascript"}
```javascript
const nextState = {
  ...state,
  user: { ...state.user, role: "staff" }, // state.posts & state.theme stay reference-equal!
};
```
::

## Composition, Piping & Currying

Small unary functions snap together cleanly through `pipe` (left-to-right data flow), avoiding deeply nested `f(g(h(x)))` parentheses:

::code-wrapper{language="javascript"}
```javascript
const pipe = (...fns) => (x) => fns.reduce((v, fn) => fn(v), x);

const normalizeSlug = pipe(
  (s) => s.trim().toLowerCase(),
  (s) => s.replace(/[^a-z0-9]+/g, "-"),
  (s) => s.replace(/^-|-$/g, "")
);
console.log(normalizeSlug("  Hello, V8 Engine! ")); // "hello-v8-engine"
```
::

Currying turns a multi-argument helper into specialized, reusable unary stages ready to drop straight into `pipe` or `.map()`:

::code-wrapper{language="javascript"}
```javascript
const prop = (key) => (obj) => obj[key];
const multiply = (factor) => (n) => n * factor;

console.log([{ price: 10 }, { price: 25 }].map(prop("price")).map(multiply(1.2))); // [12, 30]
```
::

## Errors as Values: The `Either` / `Result` Pattern

Exceptions jump non-locally up the call stack like `goto`, invisible in function signatures. Wrapping fallible pipelines in `Right(val)` (success) or `Left(err)` (short-circuited failure) lets transformations chain cleanly without nested `try / catch` blocks:

::code-wrapper{language="javascript"}
```javascript
const Left = (err) => ({ map: () => Left(err), chain: () => Left(err), fold: (f) => f(err) });
const Right = (val) => ({ map: (fn) => Right(fn(val)), chain: (fn) => fn(val), fold: (_, g) => g(val) });

const safeParse = (raw) => {
  try { return Right(JSON.parse(raw)); } catch (e) { return Left(e.message); }
};
```
::

Downstream `.map()` and `.chain()` steps automatically run on `Right` and short-circuit as no-ops on `Left`:

::code-wrapper{language="javascript"}
```javascript
const requireEmail = (obj) => (obj?.email ? Right(obj.email.trim()) : Left("Missing email"));

const parseUserEmail = (raw) =>
  safeParse(raw)
    .chain(requireEmail)
    .map((e) => e.toLowerCase())
    .fold((err) => ({ ok: false, err }), (email) => ({ ok: true, email }));

console.log(parseUserEmail('{"email":" ALICE@Dev.io "}')); // { ok: true, email: "alice@dev.io" }
console.log(parseUserEmail("{bad"));                       // { ok: false, err: ... }
```
::

## Pure Reducers for Predictable State Machines

A reducer `(state, action) => nextState` models complex UI or workflow transitions as a pure state machine—trivial to unit-test and replay:

::code-wrapper{language="javascript"}
```javascript
function todosReducer(state, action) {
  switch (action.type) {
    case "ADD":
      return [...state, { id: action.id, text: action.text, done: false }];
    case "TOGGLE":
      return state.map((t) => (t.id === action.id ? { ...t, done: !t.done } : t));
    case "REMOVE":
      return state.filter((t) => t.id !== action.id);
    default:
      return state;
  }
}
```
::

## 💡 Tips & Tricks

- **Performance**: Prefer **structural sharing** (`{ ...state, count: state.count + 1 }`) over `structuredClone(state)` inside hot state reducers—`structuredClone` deep-copies every untouched sub-object in `O(N)` and breaks `===` memoization checks in UI frameworks!
- **Performance**: Avoid chaining `.map(...).filter(...).map(...)` across million-element arrays when allocation churn matters; fuse passes with a single `.reduce()` or lazy Iterator Helpers (`Iterator.from(arr).map(f).filter(p).take(10).toArray()`).
- **Safety**: Use `Object.freeze()` in development/test builds to catch accidental state mutations immediately (`TypeError` in strict mode).
- **Architecture**: Follow the **Functional Core, Imperative Shell** pattern—keep 90% of domain rules in pure data-in/data-out functions, and isolate `fetch`, DB writes, `Date.now()`, and DOM mutations in a thin outer controller.

## ⚠️ Edge Cases & Gotchas

- **Gotcha**: Passing unary functions directly to `.map()` when those functions accept optional second/third arguments causes classic bugs because `.map(fn)` passes `(element, index, array)`!

::code-wrapper{language="javascript"}
```javascript
console.log(["10", "10", "10"].map(parseInt)); // [10, NaN, 2] — index passed as radix!
console.log(["10", "10", "10"].map((s) => Number.parseInt(s, 10))); // [10, 10, 10]
```
::

- **Gotcha**: `const` only freezes the **variable binding**, never the object's properties, and `Object.freeze(obj)` is **shallow**—nested objects inside a frozen parent remain completely mutable!

::code-wrapper{language="javascript"}
```javascript
const cfg = Object.freeze({ db: { port: 5432 } });
cfg.db.port = 9999; // succeeds silently even in strict mode!
console.log(cfg.db.port); // 9999
```
::

- **Gotcha**: Recursive functional algorithms in V8 do **not** get Tail-Call Optimization (TCO—only Safari's JavaScriptCore implements PTC). Recursing over 15,000 items throws `RangeError: Maximum call stack size exceeded`; use `.reduce()` or an iterative loop under a pure function boundary instead.
- **Gotcha**: Accumulating objects inside `.reduce((acc, x) => ({ ...acc, [x.id]: x }), {})` is `O(N²)` because it copies the growing object `N` times! Mutating a **fresh local** accumulator inside a pure function (`acc[x.id] = x; return acc;`) stays `O(N)` while remaining 100% pure to external callers.

## 🧠 Quick Quiz

Is `memoize` below completely pure and safe for any pure unary function `fn`? Spot the subtle bug when `fn` accepts object keys or returns `undefined`:

::code-wrapper{language="javascript"}
```javascript
const memoize = (fn) => {
  const cache = {};
  return (x) => cache[x] || (cache[x] = fn(x));
};
```
::

<details>
<summary>Answer</summary>

There are **three** classic bugs hidden in those 4 lines:

1. **Key coercion collision**: Plain `{}` coerces object keys via `ToString()`, so `{ a: 1 }` and `{ b: 2 }` both become `"[object Object]"` and collide!
2. **Falsy value cache miss**: `cache[x] || ...` re-computes `fn(x)` every single time `fn(x)` legitimately returns `0`, `""`, `false`, or `NaN`!
3. **`__proto__` / prototype pollution**: Passing `"toString"` or `"constructor"` returns `Object.prototype.toString` from `cache[x]` instead of calling `fn`!

Fix all three at once using a `Map` and `.has()`:

::code-wrapper{language="javascript"}
```javascript
const memoize = (fn) => {
  const cache = new Map();
  return (x) => {
    if (!cache.has(x)) cache.set(x, fn(x));
    return cache.get(x);
  };
};
```
::

</details>
