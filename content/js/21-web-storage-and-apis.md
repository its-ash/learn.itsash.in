---
title: "21 — Storage Architecture: localStorage, IndexedDB & Fetch API Internals"
description: "localStorage, IndexedDB, Fetch streaming, Cache API — persist data and communicate with servers"
section: "Advanced"
tags: ["web", "storage", "apis"]
---

# 21 — Storage Architecture: localStorage, IndexedDB & Fetch API Internals

Browsers expose three distinct persistence and network engines—synchronous string key-values (`localStorage`), asynchronous transactional object stores (`IndexedDB`), and streaming HTTP primitives (`fetch` + `Cache`). Treating `localStorage` like a database freezes the UI thread on large payloads, while reading a `fetch` response stream twice or assuming a `404` rejects a Promise causes subtle production outages. A pro picks the right storage tier by payload size and thread cost, streams or aborts network bodies cleanly, and caches responses with `.clone()`.

**Practice goal** · Round-trip a literal plus sign and a space safely through URL query parameters.

## Quick prediction

What happens here, and why?

::code-wrapper{language="javascript"}
```javascript
console.log(new URLSearchParams("q=a+b").get("q"));
```
::

<details>
<summary>Check your reasoning</summary>

Prints `"a b"`. In `application/x-www-form-urlencoded` query strings, raw `+` decodes as a space (`U+0020`). Passing an object (`new URLSearchParams({ q: "a+b" })`) percent-encodes literal plus signs as `%2B`.

</details>

<details>
<summary>Compare your solution</summary>

::code-wrapper{language="javascript"}
```javascript
const params = new URLSearchParams({ q: "a+b c" });
console.log(params.toString()); // "q=a%2Bb+c"
console.log(new URLSearchParams(params.toString()).get("q")); // "a+b c"
```
::

Constructing `URLSearchParams` from a key-value record encodes `+` as `%2B` and space as `+`, preserving both characters across a round trip.

</details>

## Choosing the Right Browser Storage Tier

Every origin (`scheme + host + port`) gets isolated storage buckets with starkly different threading, capacity, and serialization rules:

| Storage API | Threading | Typical Quota | Data Types | Lifetime |
|---|---|---|---|---|
| `sessionStorage` | **Synchronous** (blocks UI) | ~5 MB | UTF-16 strings only | Current tab session |
| `localStorage` | **Synchronous** (blocks UI) | ~5–10 MB | UTF-16 strings only | Persistent across restarts |
| `IndexedDB` | **Asynchronous** (non-blocking) | Hundreds of MB+ (disk-% quota) | Structured-clone objects, Blobs | Persistent across restarts |
| `Cache` API | **Asynchronous** (non-blocking) | Shared origin disk quota | `Request` → `Response` pairs | Persistent (Service Worker / PWA) |

Because `localStorage` coerces every value to a string and throws synchronously when disk quota is full or Safari Private Mode restricts writes, always serialize JSON and guard `setItem`:

**❌ Naive — Unserialized Write Without Quota Protection**

::code-wrapper{language="javascript"}
```javascript
localStorage.setItem("prefs", { dark: true }); // coerces to "[object Object]"!
```
::

**✅ Pro Fix — JSON Serialization + Safe `QuotaExceededError` Guard**

::code-wrapper{language="javascript"}
```javascript
function savePrefs(key, value) {
  try {
    localStorage.setItem(key, JSON.stringify(value));
    return true;
  } catch {
    return false; // handles QuotaExceededError or disabled storage gracefully
  }
}
```
::

**Why**: `setItem` invokes `ToString()` on non-string values (`"[object Object]"`), and exceeding the ~5 MB UTF-16 quota throws a synchronous `DOMException` (`QuotaExceededError`) that crashes render code if uncaught.

To synchronize state (like theme switches or logouts) across **other** open tabs of the same origin, listen for the `storage` event on `window`:

::code-wrapper{language="javascript"}
```javascript
window.addEventListener("storage", (e) => {
  if (e.key === "auth_logout") location.reload(); // fires in OTHER tabs, not the writing tab
});
```
::

## `IndexedDB`: Asynchronous Transactional Storage

For datasets larger than a few kilobytes—offline queues, binary `Blob`s, or searchable catalogs—`IndexedDB` runs off the main UI thread using structured cloning (no `JSON.stringify` bottleneck) and indexed B-tree lookups.

Wrap the event-based `IDBOpenDBRequest` in a compact Promise helper and define stores/indexes inside `onupgradeneeded`:

::code-wrapper{language="javascript"}
```javascript
const openDB = (name, version, upgrade) =>
  new Promise((resolve, reject) => {
    const req = indexedDB.open(name, version);
    req.onupgradeneeded = () => upgrade(req.result);
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
```
::

Once opened, transactions automatically commit at the end of the microtask checkpoint once no requests remain pending:

::code-wrapper{language="javascript"}
```javascript
const db = await openDB("AppDB", 1, (d) => {
  d.createObjectStore("users", { keyPath: "id" }).createIndex("email", "email", { unique: true });
});

function putUser(user) {
  return new Promise((resolve, reject) => {
    const tx = db.transaction("users", "readwrite");
    tx.objectStore("users").put(user);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}
```
::

## `fetch()` Internals: Status Checks, Timeouts & Streaming

Two design rules of `fetch()` trip up developers migrating from high-level HTTP clients:
1. **`fetch()` only rejects on network/CORS/abort failures**—HTTP `404` and `500` resolve normally with `response.ok === false`.
2. **`response.body` is a single-use `ReadableStream`**—calling `.json()` or `.text()` locks and drains the byte stream permanently.

**❌ Naive — Assuming `fetch()` Throws on HTTP 500 + No Timeout**

::code-wrapper{language="javascript"}
```javascript
const res = await fetch("/api/orders"); // hangs forever if server stalls!
const data = await res.json(); // parses 500 HTML error page or treats error JSON as valid!
```
::

**✅ Pro Fix — Explicit `res.ok` Guard + `AbortSignal.timeout()`**

::code-wrapper{language="javascript"}
```javascript
const res = await fetch("/api/orders", { signal: AbortSignal.timeout(5000) });
if (!res.ok) throw new Error(`HTTP ${res.status}`);
const data = await res.json();
```
::

**Why**: `AbortSignal.timeout(5000)` natively aborts the underlying TCP/HTTP request after 5 seconds with a `TimeoutError` (no manual `setTimeout` + `clearTimeout` boilerplate), and `!res.ok` catches any status outside `200–299`.

For large NDJSON feeds or LLM token streams, iterate chunks incrementally via `ReadableStream` without buffering the whole payload in RAM:

::code-wrapper{language="javascript"}
```javascript
const res = await fetch("/api/chat-stream");
const decoder = new TextDecoder();
for await (const chunk of res.body) {
  processChunk(decoder.decode(chunk, { stream: true })); // { stream: true } preserves split UTF-8 bytes
}
```
::

## Offline-First Caching with the `Cache` API

When storing a `Response` in the browser's `Cache` API while also returning it to your app, you **must** `.clone()` the response first so both consumers get their own stream tee:

::code-wrapper{language="javascript"}
```javascript
async function staleWhileRevalidate(req) {
  const cache = await caches.open("app-v1");
  const cached = await cache.match(req);
  const network = fetch(req).then((res) => {
    if (res.ok) cache.put(req, res.clone()); // clone() tees the stream before returning res
    return res;
  });
  return cached ?? network;
}
```
::

## 💡 Tips & Tricks

- **Security**: Never store long-lived JWTs or session tokens in `localStorage`—any single XSS vulnerability can read `localStorage` in one line. Store session credentials in `HttpOnly; Secure; SameSite=Lax` cookies instead.
- **Idiom**: Combine user cancellation and a hard timeout into one signal using `AbortSignal.any([userController.signal, AbortSignal.timeout(5000)])`.
- **Performance**: Debounce `localStorage.setItem` calls on high-frequency `input` events; synchronous disk-backed storage writes on every keystroke cause noticeable typing lag on lower-end devices.
- **Streaming UTF-8**: Always pass `{ stream: true }` to `TextDecoder.prototype.decode(chunk, { stream: true })` when reading multi-chunk streams, or multi-byte emoji/CJK characters split across TCP packet boundaries will corrupt into `U+FFFD` replacement characters.

## ⚠️ Edge Cases & Gotchas

- **Gotcha**: An `IndexedDB` transaction **auto-commits** as soon as control returns to the event loop without an active IDB request—putting an unrelated `await fetch(...)` in the middle of a transaction kills it!

::code-wrapper{language="javascript"}
```javascript
const tx = db.transaction("users", "readwrite");
const user = await fetch("/api/me").then((r) => r.json()); // yields to network!
tx.objectStore("users").put(user); // TransactionInactiveError: tx already auto-committed!
```
::

- **Gotcha**: `localStorage.getItem("missing")` returns `null` (not `undefined`), and `JSON.parse(null)` returns `null`—which bypasses default parameter values (`const cfg = JSON.parse(localStorage.getItem("cfg")) ?? defaultCfg`, use `??`!).
- **Gotcha**: Distinguishing a user-cancelled `fetch` from a real network failure requires checking `err.name === "AbortError"` (or `"TimeoutError"` for `AbortSignal.timeout`).
- **Gotcha**: Cross-origin `fetch` omits cookies by default; pass `{ credentials: "include" }` (and ensure the server responds with an explicit `Access-Control-Allow-Origin` origin plus `Access-Control-Allow-Credentials: true`).

## 🔍 Spot the Bug

Why does the final line throw a `TypeError`, and how do you fix it cleanly?

::code-wrapper{language="javascript"}
```javascript
const res = await fetch("/api/report");
const rawText = await res.text();
const blob = await res.blob();
```
::

<details>
<summary>Answer</summary>

`res.body` is a one-shot `ReadableStream`. Calling `await res.text()` locks and consumes the stream to completion (`res.bodyUsed === true`), so calling `await res.blob()` afterward throws `TypeError: Body is unusable / body stream already read`.

Call `res.clone()` **before** reading the body so the browser tees the underlying byte stream into two independent readers:

::code-wrapper{language="javascript"}
```javascript
const res = await fetch("/api/report");
const copy = res.clone();
const [rawText, blob] = await Promise.all([res.text(), copy.blob()]);
```
::

</details>
