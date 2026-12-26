---
title: "17 — async/await Internals: Generator Semantics, Error Handling & Concurrency"
description: "Desugaring to Promises, sequential vs concurrent, top-level await — write clean async code"
section: "Intermediate"
tags: ["async", "await"]
---

# 17 — async/await Internals: Generator Semantics, Error Handling & Concurrency

`async/await` lets you write non-blocking asynchronous logic that reads like ordinary top-to-bottom synchronous code, complete with `try/catch/finally` and loops. Under the hood, V8 compiles an `async function` as a resumable state machine (originally modeled on Generators + Promises): everything **before** the first `await` runs synchronously on the active call stack, and hitting `await` snapshots the function's local registers onto the heap, returns a pending `Promise` to the caller, and schedules the remainder as a microtask reaction. Knowing exactly where suspension boundaries sit prevents accidental latency waterfalls and silent `forEach` race conditions.

**Practice goal** · Preserve successful records when one async conversion fails.

## Quick prediction

What happens here, and why?

::code-wrapper{language="javascript"}
```javascript
console.log(await [1, 2].map(async n => n * 2))
```
::

<details>
<summary>Check your reasoning</summary>

Logs `[ Promise { 2 }, Promise { 4 } ]`. Every `async` callback wraps its return value in a `Promise`, so `.map()` produces a plain `Array` of Promises. `await` only unwraps a top-level Promise/thenable—for an array of Promises, wrap it in `await Promise.all(...)`.

</details>

<details>
<summary>Compare your solution</summary>

::code-wrapper{language="javascript"}
```javascript
const rows = await Promise.allSettled(["1", "bad"].map(async s => JSON.parse(s)));
```
::

Because `JSON.parse("bad")` throws inside an `async` arrow function, it cleanly converts into a rejected Promise instead of crashing `.map()` synchronously, letting `Promise.allSettled` capture `{ status: "fulfilled", value: 1 }` alongside `{ status: "rejected", reason: SyntaxError }`.

</details>

## How `async/await` Desugars & Suspends

Two hard invariants govern every `async` function:

1. **Return values always become a `Promise`**: Returning `42` returns a fulfilled Promise (`42`); throwing `err` returns a rejected Promise (`err`).
2. **Code before the first `await` is 100% synchronous**: Suspension only happens *at* an `await` expression—even `await 42` yields across **one microtask boundary**!

::code-wrapper{language="javascript"}
```javascript
async function demo() {
  console.log("2: sync inside async");
  const x = await 42; // suspends demo(), queues resumption on microtask queue
  console.log("4: resumed microtask with", x);
}
console.log("1: before call");
demo();
console.log("3: caller continues immediately"); // Order: 1 -> 2 -> 3 -> 4
```
::

## Sequential Waterfalls vs Concurrent Fan-Out

The single most expensive performance bug in modern JS codebases is awaiting **independent** I/O requests one after another.

**❌ Naive (sequential waterfall — waits 200 ms + 200 ms + 200 ms = 600 ms):**

::code-wrapper{language="javascript"}
```javascript
async function loadDashboardSlow(uid) {
  const profile = await fetchJson(`/users/${uid}`);   // 200 ms
  const orders = await fetchJson(`/orders/${uid}`);   // waits for profile first! (+200 ms)
  const alerts = await fetchJson(`/alerts/${uid}`);   // waits for orders first! (+200 ms)
  return { profile, orders, alerts };
}
```
::

**✅ Pro Fix (concurrent fan-out via `Promise.all` — finishes in `max(200, 200, 200)` = 200 ms):**

::code-wrapper{language="javascript"}
```javascript
async function loadDashboardFast(uid) {
  const [profile, orders, alerts] = await Promise.all([
    fetchJson(`/users/${uid}`),
    fetchJson(`/orders/${uid}`),
    fetchJson(`/alerts/${uid}`),
  ]);
  return { profile, orders, alerts };
}
```
::

**Why**: Calling `fetchJson(...)` starts the network socket immediately before `Promise.all` even awaits. Only sequence `await` when step B genuinely needs a value computed by step A (e.g., await `user`, *then* `Promise.all([fetchPosts(user.id), fetchBilling(user.planId)])`).

## Loops & `async/await`: Choosing the Right Construct

Standard higher-order array methods like `.forEach()` are **not async-aware**—they invoke your `async` callback, ignore the returned Promise, and move right on!

| Goal | Right Construct | Why |
| :--- | :--- | :--- |
| **Strict Sequential** (each step depends on previous) | `for (const x of list) { await step(x); }` | Suspends the outer function until each turn finishes. |
| **Full Parallel** (small independent list) | `await Promise.all(list.map(x => step(x)))` | Fires all Promises up front and awaits combined results. |
| **Batched / Rate-Limited** (large list) | Chunked `for` loop + `Promise.all(batch.map(...))` (or worker pool) | Bounds peak sockets/memory while keeping throughput high. |
| **Never Use for Async Waiting** | `list.forEach(async x => await step(x))` | **Bug!** `forEach` returns `undefined` immediately and swallows rejections! |

**❌ Naive (`forEach` fires unawaited Promises and logs `"done"` prematurely):**

::code-wrapper{language="javascript"}
```javascript
items.forEach(async item => { await saveToDb(item); });
console.log("done!"); // ❌ runs BEFORE a single DB write completes!
```
::

**✅ Pro Fix (sequential `for...of` or concurrent `Promise.all`):**

::code-wrapper{language="javascript"}
```javascript
// Concurrent:
await Promise.all(items.map(item => saveToDb(item)));
console.log("done!"); // ✅ guaranteed all DB writes succeeded
```
::

## Error Handling & The `return await` Trap

Inside `async` functions, standard `try / catch / finally` catches both synchronous throws and rejected `await` expressions. However, omitting `await` on a `return` inside a `try` block creates a subtle production bug!

**❌ Naive (`return somePromise` bypasses local `catch` and fires `finally` too early!):**

::code-wrapper{language="javascript"}
```javascript
async function queryUser(sql) {
  const conn = await pool.connect();
  try {
    return conn.query(sql); // ❌ returns pending Promise immediately!
  } catch (err) {
    logger.error(err);      // NEVER RUNS if conn.query rejects!
    throw err;
  } finally {
    conn.release();         // ❌ releases connection WHILE query is still running!
  }
}
```
::

**✅ Pro Fix (always `return await` inside `try / catch / finally`):**

::code-wrapper{language="javascript"}
```javascript
async function queryUserSafe(sql) {
  const conn = await pool.connect();
  try {
    return await conn.query(sql); // ✅ unwraps inside try before finally runs
  } finally {
    conn.release();               // runs ONLY after query settles
  }
}
```
::

**Why**: Without `await`, `try` successfully returns the *pending* `JSPromise` object, runs `finally` synchronously on the way out, and leaves any eventual rejection to explode strictly in the caller. Furthermore, V8's **zero-cost async stack traces** keep `queryUserSafe` in the error stack trace only when suspended at `await`!

## Async Generators & `for await...of`

When consuming paginated REST endpoints, database cursors, or SSE/LLM token streams, loading every record into memory at once with `Promise.all` risks Out-Of-Memory crashes. An **`async function*`** generator pairs `await` (wait for network) with `yield` (push item with automatic backpressure—the generator pauses until the consumer asks for the next item!):

::code-wrapper{language="javascript"}
```javascript
async function* fetchPages(baseUrl) {
  for (let page = 1; ; page++) {
    const res = await fetch(`${baseUrl}?page=${page}`);
    const items = await res.json();
    if (!items.length) break;
    yield* items; // streams item-by-item; fetches next page ONLY when exhausted
  }
}

for await (const item of fetchPages("/api/events")) {
  if (item.stop) break; // breaking early cleanly stops fetching further pages!
}
```
::

## 💡 Tips & Tricks

- **Latency**: Start independent Promises early into variables, run synchronous setup work, and `await` them only when their values are needed—just ensure you attach error handling if intervening code could throw!

::code-wrapper{language="javascript"}
```javascript
// Better yet, wrap independent branches in Promise.all so rejections never go unhandled:
const [config, session] = await Promise.all([loadConfig(), getSession()]);
```
::

- **Precedence**: `await` binds tighter than assignments (`=`), ternary (`?:`), and binary operators (`+`), but **looser** than member access/calls (`.`). Wrap `(await getItems()).filter(...)` in parentheses to filter the resolved array rather than calling `.filter` on the Promise!
- **Top-Level `await` (ESM)**: Great for CLI scripts and test harnesses (`const db = await connect()`), but avoid it in shared UI modules because it blocks evaluation of parent modules in the import graph.
- **Cancellation**: Thread an `AbortSignal` through your `async` functions (`async function syncData(opts = { signal })`) and check `opts.signal?.throwIfAborted()` before expensive steps so aborted tasks stop doing wasted work after an `await` resumes.

## ⚠️ Edge Cases & Gotchas

- **Start-Early Unhandled Rejection Hazard**: If you start two Promises (`const p1 = failSlow(); const p2 = failFast();`) and `await p1` first without `Promise.all`, if `p2` rejects *while* you are still awaiting `p1`, Node.js fires `UnhandledPromiseRejection` and crashes before your code ever reaches `await p2`! Always group concurrent Promises inside `Promise.all` or `Promise.allSettled` immediately.

::code-wrapper{language="javascript"}
```javascript
// ❌ DANGEROUS if fetchB rejects before fetchA finishes:
// const pA = fetchA(), pB = fetchB(); const a = await pA; const b = await pB;
// ✅ SAFE — Promise.all attaches rejection handlers to BOTH immediately:
const [a, b] = await Promise.all([fetchA(), fetchB()]);
```
::

- **Thenable Assimilation Trap**: `await obj` checks whether `obj` has a callable `.then` property! Returning a dynamic Proxy or an object that happens to define `{ then(fn) { ... } }` from an async pipeline causes `await` to invoke `obj.then(resolve, reject)` and potentially hang forever!
- **`Array.fromAsync()` (ES2024)**: Need to collect an `async` iterable into an array? Use `const all = await Array.fromAsync(fetchPages("/api/events"))`—note that unlike `Promise.all`, `Array.fromAsync` awaits elements **sequentially** one by one!
- **Stale State Across `await` (Read-Modify-Write Race)**: Because `await` yields to the event loop, outer variables may be mutated by another concurrent call while your function is paused!

## 🔍 Spot the Bug

Suppose `balance` starts at `100`, and two calls `deposit(50)` and `deposit(30)` fire concurrently at the same millisecond. What is `balance` afterward, and why?

::code-wrapper{language="javascript"}
```javascript
let balance = 100;

async function deposit(amount) {
  const current = balance;
  const fee = await fetchFee(amount); // takes 20 ms (fee = 0)
  balance = current + amount - fee;
}

await Promise.all([deposit(50), deposit(30)]);
console.log(balance);
```
::

<details>
<summary>Answer</summary>

Logs `130` (or `150` if the first call took longer)—**losing one of the deposits instead of `180`**!

Even though JavaScript is single-threaded, **concurrency bugs still happen across `await` boundaries**! Both calls run synchronously up to `await fetchFee(...)` and snapshot `current = 100`. Whoever finishes second overwrites `balance` using its stale `current` (`100 + 30 = 130`), wiping out the `+50` write!

Fix it by reading `balance` **after** the `await` (`balance += amount - fee` synchronously with no `await` inside the update expression), or serialize mutations through an async mutex/database transaction.

</details>
