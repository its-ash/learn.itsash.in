---
title: "09 — Destructuring Internals: Pattern Matching, Defaults & the `null` Trap"
description: "Pattern matching, null trap, safe defaults — write concise and safe data extraction"
section: "Intermediate"
tags: ["destructuring", "spread"]
---

# 09 — Destructuring Internals: Pattern Matching, Defaults & the `null` Trap

Destructuring looks like an inverted literal on the left side of `=`, yet under the hood V8 compiles array patterns `[a, b]` into **iterator protocol calls** (`Symbol.iterator`) and object patterns `{ a, b }` into direct property reads with strict `=== undefined` checks for defaults. That subtle distinction explains the #1 production crash in modern JavaScript APIs: JSON payloads frequently return `null` for empty fields, and `null` bypasses destructuring defaults (`= {}`) completely, crashing nested reads with a `TypeError`. A pro always distinguishes **missing/`undefined`** (triggers `=`) from **`null`** (requires `?? {}`) and knows that spread (`...`) only ever copies one level deep.

**Practice goal** · Update one nested tag without copying unrelated objects.

## Quick prediction

What happens here, and why?

::code-wrapper{language="javascript"}
```javascript
const a = { tags: [] }; const b = { ...a }; b.tags.push('new'); console.log(a.tags)
```
::

<details>
<summary>Check your reasoning</summary>

Prints `['new']`. Object spread `{ ...a }` performs a **shallow copy**: `b` gets a new outer object wrapper, but `b.tags` copies the exact same array reference as `a.tags`. Mutating `b.tags` mutates `a.tags`.

</details>

<details>
<summary>Compare your solution</summary>

::code-wrapper{language="javascript"}
```javascript
const setFirstTag = (rec, tag) => ({
  ...rec,
  tags: rec.tags.length ? rec.tags.with(0, tag) : [tag],
});
```
::

Structural sharing clones only the path being modified (`rec` and `rec.tags`), leaving sibling nested objects untouched.

</details>

## Array vs Object Destructuring Mechanics

Array destructuring works on **any iterable** (arrays, strings, `Set`, `Map`, generators) by pulling values positionally from its iterator. Object destructuring matches **property keys by name** (`{ sourceKey: targetVar = defaultVal }`).

::code-wrapper{language="javascript"}
```javascript
// Array pattern works on ANY iterable — here pulling first 2 chars from a Set!
const [first, , third = "fallback"] = new Set(["α", "β"]);
console.log(first, third); // "α" "fallback"

// Object pattern: { sourceProperty: localVariable = defaultValue }
const { port: listenPort = 3000, host = "0.0.0.0" } = { port: 8080 };
console.log(listenPort, host); // 8080 "0.0.0.0"
```
::

Nested patterns bind only the **leaf variables**, not the intermediate containers:

::code-wrapper{language="javascript"}
```javascript
const event = { meta: { traceId: "tr_9", user: { role: "admin" } } };
const { meta: { traceId, user: { role } } } = event;
console.log(traceId, role); // "tr_9" "admin" (Note: `meta` and `user` are NOT defined!)
```
::

## The `null` Trap: Why Defaults Fail on JSON Payloads

In JavaScript, default initializers (`= defaultValue`) fire **strictly when a value is `=== undefined`**. Because SQL databases and REST/GraphQL APIs routinely emit `null` for absent relations, `null` sails right past `= {}` and crashes!

| Input Value in `{ user = { name: "Guest" } }` | Is `val === undefined`? | Resulting `user` | Nested `{ user: { name } = {} }` |
| :--- | :--- | :--- | :--- |
| `{}` (missing key) | `true` | `{ name: "Guest" }` | `"Guest"` (if `name` has default) |
| `{ user: undefined }` | `true` | `{ name: "Guest" }` | Safe |
| `{ user: null }` | **`false`** (`null !== undefined`) | **`null`** | 💥 **`TypeError: Cannot destructure 'name' of null`** |

**❌ Naive Function Parameter Default**: `= {}` protects against `fn()` and `fn(undefined)`, **not** `fn(null)`.

::code-wrapper{language="javascript"}
```javascript
function getEmail({ profile: { email } = {} } = {}) {
  return email;
}
// getEmail(null);             // 💥 TypeError!
// getEmail({ profile: null }); // 💥 TypeError!
```
::

**✅ Pro Fix**: Guard nullable API boundaries with nullish coalescing (`??`) or optional chaining (`?.`), which catch **both** `null` and `undefined`.

::code-wrapper{language="javascript"}
```javascript
function getEmailSafe(user) {
  const { email = "none@example.com" } = user?.profile ?? {};
  return email;
}
console.log(getEmailSafe(null), getEmailSafe({ profile: null }));
// "none@example.com" "none@example.com"
```
::

**Why**: `user?.profile` short-circuits to `undefined` if `user` is `null` or `undefined`, and `?? {}` converts `null` or `undefined` on `profile` into a safe empty object `{}` before destructuring runs.

## Rest (`...`) vs Spread (`...`): Extraction & Immutable Updates

Rest (`...` on the **left** of `=`) collects remaining items; Spread (`...` on the **right** of `=`) expands properties or iterables into a new container.

::code-wrapper{language="javascript"}
```javascript
// Strip sensitive fields cleanly via Object Rest (copies own enumerable keys only)
const dbUser = { id: 7, name: "Ada", passwordHash: "sha256$...", role: "staff" };
const { passwordHash, ...publicUser } = dbUser;
console.log(publicUser); // { id: 7, name: "Ada", role: "staff" }
```
::

When merging defaults with user options using spread, **key order determines precedence** (later keys overwrite earlier keys) — and remember that explicit `undefined` *still* overwrites!

::code-wrapper{language="javascript"}
```javascript
const defaults = { retries: 3, timeout: 5000 };
const opts = { retries: undefined };
console.log({ ...defaults, ...opts }); // { retries: undefined, timeout: 5000 } — trap!

// ✅ Safe option normalizer with destructuring defaults:
const normalize = ({ retries = 3, timeout = 5000 } = {}) => ({ retries, timeout });
console.log(normalize(opts)); // { retries: 3, timeout: 5000 }
```
::

## 💡 Tips & Tricks

- **Performance**: Default expressions inside destructuring are **lazily evaluated** — `{ cache = createExpensiveCache() } = opts` only calls `createExpensiveCache()` when `opts.cache === undefined`.
- **Idiom**: Destructure `[key, value]` directly when iterating `Map`s, `Object.entries()`, or `[index, item]` from `arr.entries()`:

::code-wrapper{language="javascript"}
```javascript
for (const [idx, val] of ["a", "b"].entries()) {
  console.log(idx, val); // 0 "a", 1 "b"
}
```
::

- **Idiom**: Combine regex **named capture groups** with object destructuring instead of brittle positional match indices:

::code-wrapper{language="javascript"}
```javascript
const { groups: { year, month } = {} } = /^(?<year>\d{4})-(?<month>\d{2})/.exec("2026-12") ?? {};
console.log(year, month); // "2026" "12"
```
::

- **Clarity**: Swap two variables in place (`[a, b] = [b, a]`) or destructure concurrent `Promise.all` results (`const [user, posts] = await Promise.all([fetchUser(), fetchPosts()])`).
- **Safety**: Conditional spread works cleanly for objects (`{ ...base, ...(isAdmin && { admin: true }) }`) because spreading `false`, `null`, `undefined`, or `0` into an object literal `{ ...false }` is a safe no-op!

## ⚠️ Edge Cases & Gotchas

- **Gotcha (Array Spread vs Object Spread on `null`/`false`)**: `{ ...null }` and `{ ...undefined }` safely evaluate to `{}`, whereas `[...null]` or `[...undefined]` **throws a `TypeError`** (`null is not iterable`)!

::code-wrapper{language="javascript"}
```javascript
console.log({ ...null, a: 1 }); // { a: 1 } (safe in object literal)
// console.log([...null]);      // 💥 TypeError: null is not iterable (use [...(items ?? [])])
```
::

- **Gotcha (Reassigning Existing Variables Without `const`/`let`)**: Starting a statement with `{ a, b } = obj` fails with a `SyntaxError` because the parser sees `{ ... }` as a code block, not an object pattern! Wrap the whole assignment in parentheses:

::code-wrapper{language="javascript"}
```javascript
let a, b;
({ a, b } = { a: 10, b: 20 }); // Parentheses required when omitting const/let!
```
::

- **Gotcha (Array Destructuring Consumes Lazy Iterators Partially)**: `const [first] = generator()` pulls *only* 1 item and calls `iterator.return()` (triggering `finally` blocks in the generator), whereas `[...generator()][0]` exhausts the entire stream into memory!
- **Gotcha (Spread Loses Prototypes & Getters)**: `{ ...instance }` returns a plain `{}` inheriting from `Object.prototype`, discarding class methods on `instance`'s prototype chain and flattening own getters into static data snapshots.
- **Gotcha (Rest Element Must Be Last)**: Both `[head, ...mid, tail]` and `{ a, ...rest, z }` are compile-time `SyntaxError`s — the rest binding (`...`) must always be the final element in its pattern.

## 🔍 Spot the Bug

An API returns `{ retries: 0, host: null, port: undefined }`. What does `connect` actually log?

::code-wrapper{language="javascript"}
```javascript
function connect(raw) {
  const {
    retries = 3,
    host = "localhost",
    port = 5432,
  } = raw ?? {};
  console.log({ retries: retries || 3, host, port });
}
connect({ retries: 0, host: null, port: undefined });
```
::

<details>
<summary>Answer</summary>

It logs **`{ retries: 3, host: null, port: 5432 }`** — **two subtle bugs**!

1. **`retries` bug (`0` overwritten by `||`)**: Destructuring correctly kept `retries = 0` (since `0 !== undefined`), but `retries || 3` treated `0` as falsy and overwrote valid `0` retries with `3`!
2. **`host` bug (`null` bypassed destructuring default)**: Because `raw.host` is `null` (not `undefined`), `host = "localhost"` never triggered, leaving `host` as `null` instead of `"localhost"`.

**The Pro Fix**: Use `??` on nullable fields so `0` and `false` are preserved while both `null` and `undefined` fall back cleanly:

::code-wrapper{language="javascript"}
```javascript
function connect(raw) {
  const cfg = raw ?? {};
  console.log({
    retries: cfg.retries ?? 3,       // 0 (preserved!)
    host: cfg.host ?? "localhost",   // "localhost" (null handled!)
    port: cfg.port ?? 5432,          // 5432
  });
}
```
::

</details>
