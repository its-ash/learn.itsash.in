---
title: "16 — Promise Internals: States, Chaining, Composition & Error Propagation"
description: "State machine, chaining, all/race/allSettled/any, error propagation — modern async foundation"
section: "Intermediate"
tags: ["promises"]
---

# 16 — Promise Internals: States, Chaining, Composition & Error Propagation

A `Promise` is a deterministic, write-once state machine representing a value that may arrive now, later, or never. Under the hood, V8 allocates a `JSPromise` object holding a status flag (`pending`, `fulfilled`, or `rejected`), a result slot, and a linked list of `PromiseReaction` records that fire asynchronously on the microtask queue when the state settles. Understanding how reactions unwrap nested "thenables" and route rejections down the chain is the bedrock for writing resilient concurrent code—and understanding `async/await` in the next chapter.

**Practice goal** · Handle an empty `Promise.any` input without an unhandled rejection.

## Quick prediction

What happens here, and why?

::code-wrapper{language="javascript"}
```javascript
console.log(await Promise.any([Promise.reject("late"), 0]))
```
::

<details>
<summary>Check your reasoning</summary>

Prints `0`. `Promise.any` wraps plain values with `Promise.resolve(0)` and resolves with the **first fulfilled** input, ignoring individual rejections unless *every* input rejects.

</details>

<details>
<summary>Compare your solution</summary>

::code-wrapper{language="javascript"}
```javascript
const causes = await Promise.any([]).catch(err => err.errors); // []
```
::

Passing an empty iterable to `Promise.any([])` immediately rejects with an `AggregateError` whose `.errors` array is `[]`, because zero inputs can ever fulfill.

</details>

## The Promise State Machine

Every `Promise` begins in **`pending`** and can transition **at most once** to either **`fulfilled`** (with a value) or **`rejected`** (with a reason). Once settled, its state and payload are permanently immutable—subsequent calls to `resolve()` or `reject()` are silently ignored.

| Observation | Runtime Rule |
| :--- | :--- |
| **`new Promise(executor)`** | `executor(resolve, reject)` runs **synchronously and immediately** before `new Promise` even returns! |
| **Reaction callbacks** | `.then()`, `.catch()`, and `.finally()` callbacks **always** run asynchronously as **microtasks**—even on an already-fulfilled Promise. |
| **`resolve(anotherPromise)`** | `resolve()` **adopts** the state of a passed Promise/thenable! Thus "resolved" means *locked-in to follow*, not necessarily fulfilled—resolving with a rejected Promise **rejects** the outer Promise. |

::code-wrapper{language="javascript"}
```javascript
const p = new Promise((resolve, reject) => {
  console.log("1: executor runs sync");
  resolve("first");
  resolve("second"); // ignored — already settled
  reject(new Error("ignored"));
});
p.then(v => console.log("3: microtask:", v));
console.log("2: after constructor"); // Order: 1 -> 2 -> 3
```
::

## Chaining & Automatic Unwrapping

Every call to `.then()`, `.catch()`, or `.finally()` allocates and returns a **brand-new Promise** whose settlement depends on what your handler returns or throws:

- **Return a plain value `x`** → next Promise **fulfills** with `x` (returning nothing fulfills with `undefined`!).
- **Return a Promise `p2`** → next Promise **waits for and adopts** `p2`'s settled state.
- **Throw an exception `err`** → next Promise **rejects** with `err`, skipping downstream `.then()` fulfilment handlers until the nearest `.catch()`.

**❌ Naive (nesting `.then()` without returning creates "Promise Hell" and swallows errors!):**

::code-wrapper{language="javascript"}
```javascript
fetch("/api/user").then(res => {
  res.json().then(user => { // ❌ unreturned inner Promise — outer .catch() misses errors!
    console.log(user);
  });
});
```
::

**✅ Pro Fix (return every inner Promise to keep a flat, error-propagating pipeline):**

::code-wrapper{language="javascript"}
```javascript
fetch("/api/user")
  .then(res => { if (!res.ok) throw new Error(`HTTP ${res.status}`); return res.json(); })
  .then(user => fetch(`/api/posts?uid=${user.id}`))
  .then(res => res.json())
  .catch(err => console.error("pipeline failed:", err.message));
```
::

**Why**: Returning `res.json()` wires the outer `.then()` reaction directly to the inner Promise's settlement, so a single trailing `.catch()` handles network errors, `throw` statements, and JSON parse failures across the entire chain.

## Promise Combinators: `all`, `allSettled`, `race`, `any`

Choose the right concurrency combinator based on how partial failures and stragglers should behave:

| Combinator | Settles When | Rejects When | Resolved Shape | Empty `[]` Input |
| :--- | :--- | :--- | :--- | :--- |
| **`Promise.all`** | **All** fulfill | **First** rejects (fail-fast) | `[v1, v2, ...]` (input order!) | Fulfills `[]` |
| **`Promise.allSettled`** | **All** settle | **Never** rejects | `[{ status, value \| reason }]` | Fulfills `[]` |
| **`Promise.race`** | **First** settles | First to settle rejects | First value or reason | Stays **pending forever**! |
| **`Promise.any`** | **First** fulfills | **All** reject | First fulfilled value (`AggregateError` if all fail) | Rejects `AggregateError([])` |

Use **`Promise.all`** when every dependency is required, and **`Promise.allSettled`** when optional widgets can degrade gracefully without crashing critical data:

::code-wrapper{language="javascript"}
```javascript
const [profile, recs] = await Promise.allSettled([fetchProfile(), fetchRecommendations()]);
if (profile.status === "rejected") throw profile.reason; // critical failed
const items = recs.status === "fulfilled" ? recs.value : []; // graceful fallback
```
::

Use **`Promise.race`** with `AbortController` to enforce hard request deadlines without leaking dangling timers or sockets:

::code-wrapper{language="javascript"}
```javascript
async function fetchWithTimeout(url, ms) {
  const res = await fetch(url, { signal: AbortSignal.timeout(ms) });
  return res.json();
}
```
::

## Production Pattern: Bounded Concurrency Pool

Firing `Promise.all( tenThousandUrls.map(fetch) )` blasts 10,000 sockets simultaneously, triggering OS `EMFILE` errors or HTTP `429 Too Many Requests`. Use a fixed worker pool to cap in-flight Promises while preserving input array order:

::code-wrapper{language="javascript"}
```javascript
async function mapLimit(items, limit, fn) {
  const out = new Array(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) { const i = next++; out[i] = await fn(items[i], i); }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}
```
::

## 💡 Tips & Tricks

- **Idiom (ES2024)**: Use **`Promise.withResolvers()`** instead of awkward `let resolveOuter; new Promise(r => { resolveOuter = r; })` boilerplate when bridging event emitters or streams:

::code-wrapper{language="javascript"}
```javascript
const { promise, resolve, reject } = Promise.withResolvers();
socket.once("ready", resolve);
socket.once("error", reject);
```
::

- **Safety (ES2025)**: Use **`Promise.try(fn, ...args)`** to start chains safely when `fn` might either throw synchronously *or* return a Promise—unifying sync throws and async rejections into one `.catch()`:

::code-wrapper{language="javascript"}
```javascript
Promise.try(() => JSON.parse(rawInput))
  .then(cfg => fetch(cfg.endpoint))
  .catch(err => console.error("handles BOTH sync SyntaxError and async network error:", err));
```
::

- **Performance**: `Promise.all` preserves **input index order**, not completion order—even if request #2 finishes in 5 ms and request #1 takes 400 ms, `[r1, r2]` always aligns with `[req1, req2]`.

## ⚠️ Edge Cases & Gotchas

- **`.then(onFulfilled, onRejected)` Misses Errors Thrown Inside `onFulfilled`**: The second argument to `.then(f, r)` only catches rejections from the **upstream** Promise, *never* exceptions thrown by `f` itself! Always prefer trailing `.catch(r)`.

::code-wrapper{language="javascript"}
```javascript
Promise.resolve("ok")
  .then(() => { throw new Error("boom"); }, err => console.log("missed!", err))
  .catch(err => console.log("caught downstream:", err.message)); // runs here!
```
::

- **`.finally()` Pass-Through vs Override**: `.finally(fn)` receives **zero arguments** and ignores `fn`'s return value—passing the original fulfillment or rejection straight through—**unless** `fn` throws or returns a **rejected Promise**, which overwrites the original settlement!
- **`Promise.all` Does NOT Cancel Siblings**: When one Promise rejects in `Promise.all([a, b, c])`, the combined Promise rejects immediately, *but `b` and `c` keep running in the background*! Pair concurrent requests with a shared `AbortController` if losers should abort.
- **Non-Function `.then(val)` Value Pass-Through**: Passing a non-function like `.then("hello")` is silently ignored by spec—the previous value falls straight through (`Promise.resolve(42).then("ignored")` fulfills with `42`)!
- **Unhandled Rejections Crash Node.js**: Since Node 15+, a rejected Promise without a rejection handler attached before the end of the microtask turn terminates the process (`ERR_UNHANDLED_REJECTION`).

## 🧠 Quick Quiz

What does this Promise chain log?

::code-wrapper{language="javascript"}
```javascript
Promise.resolve(1)
  .then(x => x + 1)
  .then(20)
  .catch(() => 99)
  .finally(() => 500)
  .then(v => console.log(v));
```
::

<details>
<summary>Answer</summary>

Logs `2`.

1. `Promise.resolve(1)` fulfills with `1`.
2. `.then(x => x + 1)` fulfills with `2`.
3. `.then(20)` passes a number instead of a function—per ECMAScript spec ("Promise pass-through"), non-callable handlers are replaced with an identity function `x => x`, preserving `2`!
4. `.catch(() => 99)` is skipped because the chain is fulfilled, preserving `2`.
5. `.finally(() => 500)` runs and **ignores non-throwing return values**, preserving `2`.
6. Final `.then` logs `2`.

</details>
