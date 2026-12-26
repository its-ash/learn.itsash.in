---
title: "30 — Exercises & Projects: Building Production Systems"
description: "State store, API client, virtual DOM, WebSocket chat, utilities — build production systems from scratch"
section: "Practice"
tags: ["exercises", "projects"]
---

# 30 — Exercises & Projects: Building Production Systems

Reading syntax teaches rules, while building systems from scratch reveals where V8, the event loop, and the browser actually push back. Every production library—Redux, Axios, React, Socket.IO, Lodash—reduces to a handful of tight invariants around closures, promise cancellation, DOM identity, and memory lifetimes. Master those core 10-line mechanisms and no framework feels like magic again.

**Practice goal** · Group orders by status, fill missing buckets cleanly, and wire five production primitives without subtle race conditions or memory leaks.

## Quick prediction

What does this log, and what subtly breaks if a record actually has status `"toString"`?

::code-wrapper{language="javascript"}
```javascript
const groups = Object.groupBy([{ paid: false }], order => String(order.paid));
console.log(groups.true ?? [], Object.getPrototypeOf(groups));
```
::

<details>
<summary>Check your reasoning</summary>

It logs `[] null`. `Object.groupBy` returns a **null-prototype object** (`Object.create(null)`), so missing keys like `groups.true` evaluate to `undefined` (rescued by `?? []`) and status keys like `"toString"` or `"__proto__"` never collide with `Object.prototype` methods!

</details>

<details>
<summary>Compare your solution</summary>

::code-wrapper{language="javascript"}
```javascript
const summarize = (orders, keys = ["open", "paid"]) => {
  const groups = Object.groupBy(orders, o => o.status);
  return Object.fromEntries(keys.map(k => [k, groups[k]?.length ?? 0]));
};
```
::

Pre-declaring expected buckets guarantees a stable report shape (`{ open: 0, paid: 0 }`) even when input is empty.

</details>

## Project 1: Reactive State Store (Redux-like)

A predictable state container needs three guarantees: state lives in a private closure, re-entrant dispatches inside a reducer are forbidden, and subscribers snapshot cleanly so unsubscribing mid-notification never skips a listener.

### Core Store & Re-Entrancy Guard

❌ **Naive Store**: Mutating or allowing `store.dispatch()` inside a reducer triggers infinite recursion and interleaved subscriber notifications.

::code-wrapper{language="javascript"}
```javascript
const badStore = (reducer, state) => ({
  dispatch: action => { state = reducer(state, action); } // no guard, no unsubscribe
});
```
::

✅ **Pro Store**: Lock `busy` around the pure reducer call and return an idempotent `Set.delete` cleanup closure.

::code-wrapper{language="javascript"}
```javascript
function createStore(reducer, state, enhancer) {
  if (enhancer) return enhancer(createStore)(reducer, state);
  const subs = new Set();
  let busy = false;
  const getState = () => state;
  const subscribe = fn => (subs.add(fn), () => subs.delete(fn));
  const dispatch = action => {
    if (!action?.type || busy) throw new Error("Invalid or re-entrant dispatch");
    try { busy = true; state = reducer(state, action); } finally { busy = false; }
    [...subs].forEach(fn => fn());
    return action;
  };
  dispatch({ type: "@@INIT" });
  return { getState, dispatch, subscribe };
}
```
::

**Why**: Wrapping `reducer(state, action)` in `try / finally` resets `busy` even if a reducer throws, while `[...subs]` snapshots active listeners so a subscriber that unsubscribes during notification cannot mutate the live iteration cursor.

### Middleware Pipeline (`reduceRight` Composition)

Middleware wraps `dispatch` in concentric onion layers using curried closures `store => next => action`.

::code-wrapper{language="javascript"}
```javascript
const applyMiddleware = (...mws) => createStore => (reducer, init) => {
  const store = createStore(reducer, init);
  let dispatch = () => { throw new Error("Dispatching during middleware setup"); };
  const api = { getState: store.getState, dispatch: a => dispatch(a) };
  dispatch = mws.map(mw => mw(api)).reduceRight((next, mw) => mw(next), store.dispatch);
  return { ...store, dispatch };
};
```
::

With the pipeline in place, async thunks and loggers are one-liners:

::code-wrapper{language="javascript"}
```javascript
const thunk = ({ dispatch, getState }) => next => action =>
  typeof action === "function" ? action(dispatch, getState) : next(action);

const logger = ({ getState }) => next => action =>
  (console.log("->", action.type), next(action), console.log("<-", getState()));
```
::

A pure reducer always returns a new object reference on change and falls back to `state` for unknown actions:

::code-wrapper{language="javascript"}
```javascript
function counter(state = { count: 0 }, action) {
  if (action.type === "INC") return { ...state, count: state.count + (action.by ?? 1) };
  if (action.type === "RESET") return { count: 0 };
  return state;
}
const store = createStore(counter, undefined, applyMiddleware(thunk, logger));
store.dispatch(dispatch => setTimeout(() => dispatch({ type: "INC", by: 5 }), 50));
```
::

## Project 2: Resilient API Client with Retry, Timeout & Cancellation

`fetch` only rejects on network failures—HTTP `500` and `404` both resolve normally! A production client must separate **retryable transient faults** (`5xx`, `429`, network drops) from **fatal client errors** (`4xx`, caller cancellation) and combine user abort signals with per-attempt timeouts.

| Condition | Retry? | Mechanism |
|---|---|---|
| Network drop / DNS error | Yes | `fetch` rejects with `TypeError` |
| `500`–`599` or `429` | Yes | Throw transient error, wait exponential backoff + jitter |
| `400`–`499` (except `429`) | No | Throw typed `ApiError` immediately |
| Caller `AbortController` | No | Rethrow `AbortError` without backoff |

❌ **Naive Signal Handling**: `signal: userSignal ?? timeoutController.signal` silently **disables your timeout** whenever the caller passes their own `AbortController`!

::code-wrapper{language="javascript"}
```javascript
// BUG: passing opts.signal ignores controller.signal (timeout never aborts fetch!)
fetch(url, { signal: opts.signal ?? timeoutController.signal });
```
::

✅ **Pro Fix**: Merge caller cancellation and per-attempt timeout with `AbortSignal.any()` and `AbortSignal.timeout()`.

::code-wrapper{language="javascript"}
```javascript
class ApiError extends Error {
  constructor(status, message, body) {
    super(message);
    Object.assign(this, { name: "ApiError", status, body });
  }
}
```
::

::code-wrapper{language="javascript"}
```javascript
async function request(url, { retries = 3, timeout = 5000, signal, ...init } = {}) {
  for (let i = 0; i <= retries; i++) {
    const attemptSignal = AbortSignal.timeout(timeout);
    const merged = signal ? AbortSignal.any([signal, attemptSignal]) : attemptSignal;
    try {
      const res = await fetch(url, { ...init, signal: merged });
      if (res.ok) return res.status === 204 ? null : await res.json();
      if (res.status < 500 && res.status !== 429) {
        throw new ApiError(res.status, res.statusText, await res.json().catch(() => null));
      }
      throw new Error(`Transient HTTP ${res.status}`);
    } catch (err) {
      if (signal?.aborted || err instanceof ApiError || i === retries) throw err;
      const jitter = Math.random() * 100;
      await new Promise(r => setTimeout(r, 100 * 2 ** i + jitter));
    }
  }
}
```
::

**Why**: `AbortSignal.timeout(ms)` is managed directly by the browser/Node timer C++ layer without manual `clearTimeout` leaks, and adding random **jitter** prevents thousands of clients from retrying a recovering server on the exact same millisecond (thundering herd).

## Project 3: Virtual DOM Diffing Engine

Virtual DOM libraries construct lightweight plain-object trees (`vnodes`) so V8 allocates fast monomorphic hidden classes instead of touching slow C++ Blink DOM wrappers until a minimal patch is computed.

### Step 1: Hyperscript Factory (`h`) & Mount (`render`)

::code-wrapper{language="javascript"}
```javascript
const h = (tag, props = {}, ...kids) => ({
  tag,
  props: props ?? {},
  kids: kids.flat().map(c => (typeof c === "object" ? c : { tag: "TEXT", text: String(c) })),
});
```
::

::code-wrapper{language="javascript"}
```javascript
function render(vnode) {
  if (vnode.tag === "TEXT") return document.createTextNode(vnode.text);
  const el = document.createElement(vnode.tag);
  patchProps(el, {}, vnode.props);
  vnode.kids.forEach(child => el.appendChild(render(child)));
  return el;
}
```
::

### Step 2: Property Diffing & Backwards Child Patching

❌ **Naive Forward Child Loop**: Removing multiple trailing children forward (`i = 0 .. max`) shifts `parent.childNodes` indices left on each removal, deleting the wrong DOM nodes!

::code-wrapper{language="javascript"}
```javascript
// BUG: parent.childNodes shrinks on removeChild, so childNodes[i] skips elements!
for (let i = 0; i < oldKids.length; i++) if (!newKids[i]) parent.removeChild(parent.childNodes[i]);
```
::

✅ **Pro Fix**: Remove surplus trailing DOM nodes **from back to front**, and distinguish DOM properties (`value`, `checked`) from HTML attributes.

::code-wrapper{language="javascript"}
```javascript
function patchProps(el, oldP, newP) {
  for (const k of Object.keys(oldP)) {
    if (!(k in newP)) {
      k.startsWith("on") ? el.removeEventListener(k.slice(2).toLowerCase(), oldP[k]) : el.removeAttribute(k);
    }
  }
  for (const [k, v] of Object.entries(newP)) {
    if (oldP[k] === v) continue;
    if (k.startsWith("on")) {
      if (oldP[k]) el.removeEventListener(k.slice(2).toLowerCase(), oldP[k]);
      el.addEventListener(k.slice(2).toLowerCase(), v);
    } else if (k in el && k !== "list") el[k] = v;
    else el.setAttribute(k, v);
  }
}
```
::

::code-wrapper{language="javascript"}
```javascript
function patch(parent, oldV, newV, idx = 0) {
  const el = parent.childNodes[idx];
  if (!oldV) return parent.appendChild(render(newV));
  if (!newV) return parent.removeChild(el);
  if (oldV.tag !== newV.tag || oldV.text !== newV.text) return parent.replaceChild(render(newV), el);
  if (newV.tag === "TEXT") return;
  patchProps(el, oldV.props, newV.props);
  for (let i = oldV.kids.length - 1; i >= newV.kids.length; i--) el.removeChild(el.childNodes[i]);
  for (let i = 0; i < Math.min(oldV.kids.length, newV.kids.length); i++) patch(el, oldV.kids[i], newV.kids[i], i);
  for (let i = oldV.kids.length; i < newV.kids.length; i++) el.appendChild(render(newV.kids[i]));
}
```
::

**Why**: Setting `el.value = v` updates the live `<input>` state in Blink, whereas `el.setAttribute("value", v)` only updates the initial HTML default attribute and leaves typed user text out of sync.

## Project 4: Resilient WebSocket Client

TCP half-open sockets do not always fire `onclose` immediately when Wi-Fi drops. A production real-time client separates **bounded outbound queuing** while offline from **capped exponential reconnect** and **inbound JSON guards**.

❌ **Naive Send**: Calling `ws.send(msg)` while reconnecting throws `InvalidStateError`, and an unbounded offline array leaks RAM during long outages.

✅ **Pro Fix**: Buffer up to `maxQueue` frames while disconnected and flush automatically on `open`, guarding `JSON.parse` against malformed frames.

::code-wrapper{language="javascript"}
```javascript
class SocketClient {
  #ws = null; #tries = 0; #queue = []; #alive = true;
  constructor(url, onEvent, maxQueue = 100) { Object.assign(this, { url, onEvent, maxQueue }); }
  send(type, data) {
    const frame = JSON.stringify({ type, data });
    if (this.#ws?.readyState === WebSocket.OPEN) return this.#ws.send(frame);
    if (this.#queue.length < this.maxQueue) this.#queue.push(frame);
  }
  connect() {
    this.#ws = new WebSocket(this.url);
    this.#ws.onopen = () => { this.#tries = 0; while (this.#queue.length) this.#ws.send(this.#queue.shift()); };
    this.#ws.onmessage = e => { try { this.onEvent(JSON.parse(e.data)); } catch {} };
    this.#ws.onclose = () => this.#alive && setTimeout(() => this.connect(), Math.min(1000 * 2 ** this.#tries++, 30_000));
  }
  close() { this.#alive = false; this.#ws?.close(1000); }
}
```
::

**Why**: Bounding `#queue` with `maxQueue` prevents unbounded heap growth during prolonged offline periods, and wrapping `JSON.parse` inside `onmessage` ensures a single malformed frame cannot crash the socket handler.

## Project 5: Debounce, Throttle & Hybrid Memoize

### Debounce & Throttle

`debounce` resets the timer on every keystroke until silence lasts `wait` ms; `throttle` guarantees execution at steady intervals (ideal for scroll/pointer streams).

::code-wrapper{language="javascript"}
```javascript
function debounce(fn, wait) {
  let id = null;
  const wrapped = function (...args) {
    clearTimeout(id);
    id = setTimeout(() => { id = null; fn.apply(this, args); }, wait);
  };
  wrapped.cancel = () => { clearTimeout(id); id = null; };
  return wrapped;
}
```
::

❌ **Naive Throttle**: Comparing `Date.now() - lastCall` breaks if the system clock jumps backward (NTP sync), locking out calls until the clock catches up.

✅ **Pro Fix**: Measure monotonic elapsed time via `performance.now()`, which never jumps backward.

::code-wrapper{language="javascript"}
```javascript
function throttle(fn, wait) {
  let last = -Infinity, id = null;
  return function (...args) {
    const rem = wait - (performance.now() - last);
    if (rem <= 0) { clearTimeout(id); id = null; last = performance.now(); fn.apply(this, args); }
    else if (!id) id = setTimeout(() => { id = null; last = performance.now(); fn.apply(this, args); }, rem);
  };
}
```
::

### Garbage-Collector-Friendly Memoize

❌ **Naive Memoize**: `JSON.stringify(args)` throws on `BigInt` or circular objects, collapses `{ a: 1, b: 2 }` vs `{ b: 2, a: 1 }`, and retains cached results forever.

✅ **Pro Fix**: Route object keys through a `WeakMap` so V8's garbage collector automatically frees cached entries once the caller drops the object reference.

::code-wrapper{language="javascript"}
```javascript
function memoizeOneArg(fn) {
  const prims = new Map(), objs = new WeakMap();
  return function (arg) {
    const cache = (typeof arg === "object" && arg !== null) || typeof arg === "function" ? objs : prims;
    if (cache.has(arg)) return cache.get(arg);
    const res = fn.call(this, arg);
    cache.set(arg, res);
    return res;
  };
}
```
::

## 💡 Tips & Tricks

- **Testing**: Inject `sleep` and `now` defaults (`{ sleep = ms => new Promise(r => setTimeout(r, ms)) }`) into retry and throttle helpers so unit tests run in `<1ms` deterministically without real timers.
- **Safety**: Pass an `Idempotency-Key` header (e.g., `crypto.randomUUID()`) generated **before** the retry loop on `POST` requests so a retried timeout never bills or creates a record twice.
- **Cleanup**: Pass `{ signal: controller.signal }` directly to `addEventListener("click", fn, { signal })` to tear down ten DOM listeners in one `controller.abort()` call without storing function references.
- **Performance**: Cap primitive `Map` caches using FIFO eviction (`if (prims.size >= max) prims.delete(prims.keys().next().value)`) since JS `Map` preserves insertion order in $O(1)$ time.

## ⚠️ Edge Cases & Gotchas

- **Gotcha (`leading` + `trailing` Duplicate Fire)**: In a custom `debounce(fn, wait, { leading: true, trailing: true })`, firing on the leading edge *and* leaving `lastArgs` set causes a **single click** to execute `fn` twice! Clear `lastArgs = null` on the leading call so trailing only fires if a second call arrived during `wait`.
- **Gotcha (Async Memoization Cache Stampede)**: Caching the resolved value *after* `await fn(key)` lets 50 concurrent callers trigger 50 duplicate network requests. Cache the **in-flight Promise immediately**, and `cache.delete(key)` inside `.catch()` so transient errors are not poisoned forever:

::code-wrapper{language="javascript"}
```javascript
const memoAsync = (fn, cache = new Map()) => key => {
  if (!cache.has(key)) cache.set(key, Promise.resolve().then(() => fn(key)).catch(e => { cache.delete(key); throw e; }));
  return cache.get(key);
};
```
::

- **Gotcha (WebSocket Close Code `1006`)**: Calling `ws.close()` with custom application codes outside `1000` or `3000–4999` throws an `InvalidAccessError` synchronously in the browser. Always use `1000` (Normal Closure) or `4000+` for app-specific codes.

## 🔍 Spot the Bug

This widget returns a `cleanup()` function to free its 8 MB buffer when unmounted, yet calling `cleanup()` crashes and leaks `heavyData` forever. Why?

::code-wrapper{language="javascript"}
```javascript
function setupWidget(button) {
  const heavyData = new Float64Array(1_000_000);
  button.addEventListener("click", function onClick() {
    console.log(heavyData[0]);
  });
  return () => button.removeEventListener("click", onClick);
}
```
::

<details>
<summary>Answer</summary>

`function onClick() {}` passed inline to `addEventListener` is a **Named Function Expression (NFE)**, not a function declaration. Per the ECMAScript spec, an NFE's name binding exists **only inside its own body** (for recursion/stack traces), never in the enclosing `setupWidget` scope!

Calling `cleanup()` throws `ReferenceError: onClick is not defined`, leaving the listener attached to `button` and pinning the 8 MB `Float64Array` in V8's old-generation heap.

**Pro Fix**: Bind the handler in the outer scope—or use an `AbortController` signal so you never have to match listener references manually:

::code-wrapper{language="javascript"}
```javascript
function setupWidget(button) {
  const heavyData = new Float64Array(1_000_000);
  const ctrl = new AbortController();
  button.addEventListener("click", () => console.log(heavyData[0]), { signal: ctrl.signal });
  return () => ctrl.abort();
}
```
::

</details>
