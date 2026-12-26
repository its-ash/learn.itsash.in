---
title: "18 — Error Handling Architecture: Custom Errors, Async & Stack Traces"
description: "Error internals, custom hierarchy, async errors, global handlers — robust error strategies"
section: "Intermediate"
tags: ["error", "handling"]
---

# 18 — Error Handling Architecture: Custom Errors, Async & Stack Traces

When code fails in production, throwing raw strings or swallowing exceptions destroys the only trail engineers have to diagnose the outage. JavaScript errors carry structured metadata and V8 call-frame snapshots across synchronous stacks and asynchronous Promise boundaries. A pro designs a typed `Error` hierarchy chained via `{ cause }` so upper layers can map failures cleanly to HTTP responses while keeping the root stack trace intact.

**Practice goal** · Recover the original cause after wrapping an error twice.

## Quick prediction

What happens here, and why?

::code-wrapper{language="javascript"}
```javascript
const cause = new Error("disk");
console.log(new Error("save", { cause }).cause === cause);
```
::

<details>
<summary>Check your reasoning</summary>

Prints `true`. Passing `{ cause }` attaches the exact original `Error` reference as a non-enumerable property on the wrapper error, preserving its full stack trace for diagnostics.

</details>

<details>
<summary>Compare your solution</summary>

::code-wrapper{language="javascript"}
```javascript
const wrap = (cause) => new Error("context", { cause });
let cur = wrap(wrap(new Error("disk")));
while (cur.cause) cur = cur.cause;
console.log(cur.message); // "disk"
```
::

Walking `cur.cause` until `undefined` safely uncovers the deepest root failure (`"disk"`).

</details>

## `Error` Object Internals & Chaining

Every `Error` instance exposes `name`, `message`, and `stack` (plus an optional ES2022 `cause`). In V8, capturing call frames happens at `new Error()` instantiation time, while formatting `err.stack` into a string is deferred lazily via a property getter until someone actually reads `.stack`.

| Built-in Subclass | When V8 Throws It | Example Trigger |
|---|---|---|
| `TypeError` | Value is not of the expected type | `null.x` or calling a non-function |
| `RangeError` | Numeric value is outside allowed bounds | `[].length = -1` or deep recursion |
| `ReferenceError` | Reading an undeclared identifier or TDZ binding | `console.log(undeclaredVar)` |
| `SyntaxError` | Source or JSON fails grammar parsing | `JSON.parse("{bad}")` |
| `AggregateError` | Multiple failures wrapped together | `Promise.any([])` when all reject |

When catching low-level failures, re-throwing a brand-new message without `{ cause }` erases the original failure site:

**❌ Naive — Destroying the Original Stack Trace**

::code-wrapper{language="javascript"}
```javascript
try {
  JSON.parse(rawConfig);
} catch (err) {
  throw new Error(`Invalid config: ${err.message}`); // loses JSON.parse stack & SyntaxError type!
}
```
::

**✅ Pro Fix — Chaining with `{ cause }`**

::code-wrapper{language="javascript"}
```javascript
try {
  JSON.parse(rawConfig);
} catch (err) {
  throw new Error("Failed to load config", { cause: err });
}
```
::

**Why**: Attaching `{ cause: err }` retains the original `SyntaxError` object and its V8 stack frames, which Node.js, Chrome DevTools, and Sentry automatically print as a linked `[cause]:` trace.

## Custom Domain Error Hierarchy

Domain errors let HTTP routers or UI boundaries react to machine-readable codes (`statusCode`, `code`, `field`) via `instanceof` instead of brittle regexes on `err.message`.

::code-wrapper{language="javascript"}
```javascript
class AppError extends Error {
  constructor(message, { code = "INTERNAL", statusCode = 500, cause } = {}) {
    super(message, { cause });
    this.name = new.target.name;
    this.code = code;
    this.statusCode = statusCode;
    Error.captureStackTrace?.(this, new.target); // V8: omit constructor frame
  }
}
```
::

Subclasses specialize metadata for specific failure modes:

::code-wrapper{language="javascript"}
```javascript
class ValidationError extends AppError {
  constructor(message, { field, cause } = {}) {
    super(message, { code: "VALIDATION_ERROR", statusCode: 400, cause });
    this.field = field;
  }
}

class NotFoundError extends AppError {
  constructor(resource, id) {
    super(`${resource} ${id} not found`, { code: "NOT_FOUND", statusCode: 404 });
  }
}
```
::

At your API boundary, `instanceof` narrows each subclass cleanly while masking internal 500 details from external clients:

::code-wrapper{language="javascript"}
```javascript
function toHttpResponse(err) {
  if (err instanceof ValidationError) {
    return { status: 400, body: { code: err.code, field: err.field, message: err.message } };
  }
  if (err instanceof AppError && err.statusCode < 500) {
    return { status: err.statusCode, body: { code: err.code, message: err.message } };
  }
  console.error("Unhandled failure:", err);
  return { status: 500, body: { code: "INTERNAL_ERROR", message: "Unexpected error" } };
}
```
::

## Async Error Propagation & `return await`

Inside `async` functions, `try / catch` intercepts rejected Promises—**only if you `await` them**. Returning an un-awaited Promise skips the local `catch` block completely.

**❌ Naive — `return` Without `await` Inside `try`**

::code-wrapper{language="javascript"}
```javascript
async function loadUser(id) {
  try {
    return fetchUserFromDb(id); // returns pending Promise immediately!
  } catch (err) {
    throw new AppError("DB read failed", { cause: err }); // NEVER runs on rejection!
  }
}
```
::

**✅ Pro Fix — `return await` Inside `try / catch / finally`**

::code-wrapper{language="javascript"}
```javascript
async function loadUser(id) {
  try {
    return await fetchUserFromDb(id); // suspends frame so rejection enters catch
  } catch (err) {
    throw new AppError("DB read failed", { cause: err });
  }
}
```
::

**Why**: Without `await`, `loadUser` hands the unresolved Promise straight to its caller and pops its own `try` block off the execution stack before the rejection microtask ever fires. Also remember that `fetch()` only rejects on network failures (`TypeError`), so always guard `!res.ok` explicitly:

::code-wrapper{language="javascript"}
```javascript
async function fetchJson(url) {
  const res = await fetch(url);
  if (!res.ok) throw new AppError(`HTTP ${res.status}`, { statusCode: res.status });
  return res.json();
}
```
::

Use `finally` to guarantee resource cleanup (like releasing a pooled DB client) whether `try` resolves or rejects:

::code-wrapper{language="javascript"}
```javascript
async function queryWithClient(sql) {
  const client = await pool.connect();
  try {
    return await client.query(sql);
  } finally {
    client.release(); // always executes before promise settles
  }
}
```
::

## Anti-Pattern: Swallowing Errors

Empty `catch` blocks—or `catch` blocks that only `console.log` and let execution continue with `undefined`—turn loud crashes into silent data corruption downstream.

**❌ Naive — Log-and-Continue Corruption**

::code-wrapper{language="javascript"}
```javascript
let profile;
try {
  profile = JSON.parse(payload);
} catch (e) {
  console.log("bad json", e); // continues with profile === undefined!
}
saveUser(profile.id); // TypeError lines later, far from the real bug
```
::

**✅ Pro Fix — Fallback Explicitly or Re-Throw with Context**

::code-wrapper{language="javascript"}
```javascript
function parseProfile(payload) {
  try {
    return JSON.parse(payload);
  } catch (cause) {
    throw new ValidationError("Malformed JSON payload", { field: "body", cause });
  }
}
```
::

**Why**: Either recover to a valid typed fallback value right at the boundary, or wrap and re-throw immediately so invalid state never leaks deeper into business logic.

## Global Error Safety Nets

Global listeners act as last-resort telemetry hooks for crashes that escaped local handlers. In browsers, listen to both synchronous `error` and async `unhandledrejection`:

::code-wrapper{language="javascript"}
```javascript
window.addEventListener("error", (e) => reportTelemetry(e.error));
window.addEventListener("unhandledrejection", (e) => reportTelemetry(e.reason));
```
::

In Node.js, an `uncaughtException` means in-memory state may be half-mutated; flush logs, close server sockets, and terminate cleanly so your process supervisor restarts a fresh worker:

::code-wrapper{language="javascript"}
```javascript
process.on("uncaughtException", (err) => {
  console.error("Fatal uncaught exception:", err);
  process.exit(1);
});
```
::

## 💡 Tips & Tricks

- **Debug**: Always throw `Error` instances (never strings or plain objects like `throw "bad"`), because V8 only attaches call-stack frames to `Error` objects.
- **Idiom**: Use `AggregateError` when running parallel tasks where multiple operations can fail simultaneously and callers need every failure preserved:

::code-wrapper{language="javascript"}
```javascript
const err = new AggregateError([new Error("DB down"), new Error("Cache down")], "Boot failed");
console.log(err.errors.length); // 2
```
::

- **Clarity**: Omit the unused binding with optional catch syntax (`catch { ... }`) when implementing an intentional boolean probe or safe fallback:

::code-wrapper{language="javascript"}
```javascript
const canParseUrl = (str) => { try { new URL(str); return true; } catch { return false; } };
```
::

- **Safety**: Never leak `err.stack` or raw SQL error messages in production API payloads; gate debug traces behind `process.env.NODE_ENV === "development"`.
- **Performance**: Constructing `new Error()` walks the V8 call stack, which is relatively expensive on hot paths—never use `throw` for normal control flow like loop exits or expected cache misses.

## ⚠️ Edge Cases & Gotchas

- **Gotcha**: Returning a value inside `finally` silently overwrites both the `try` return value **and** any thrown exception!

::code-wrapper{language="javascript"}
```javascript
function trap() {
  try { throw new Error("boom"); }
  finally { return "all good"; } // swallows Error("boom") completely!
}
console.log(trap()); // "all good"
```
::

- **Gotcha**: Calling an `async` function without `await` inside a synchronous `try / catch` will **not** catch its rejection—it returns a rejected Promise that triggers `unhandledrejection`:

::code-wrapper{language="javascript"}
```javascript
async function fail() { throw new Error("async boom"); }
try { fail(); } catch { console.log("never reached"); }
```
::

- **Engine Compatibility**: `Error.captureStackTrace` is a V8 extension (Chrome, Node.js, Deno, Bun) and is absent in older SpiderMonkey/JavaScriptCore builds—always invoke it with optional chaining (`Error.captureStackTrace?.(this, new.target)`).
- **Cross-Realm `instanceof`**: Errors thrown across iframes or Node `vm` contexts have a different `Error.prototype`, making `err instanceof Error` evaluate to `false`. Use `Error.isError?.(err)` (ES2026) or duck-check `typeof err?.message === "string"`.

## 🧠 Quick Quiz

What does this snippet print, and in what exact order?

::code-wrapper{language="javascript"}
```javascript
async function run() {
  try {
    throw new Error("A");
  } catch (e) {
    console.log("B", e.message);
    throw new Error("C");
  } finally {
    console.log("D");
  }
}
run().catch((e) => console.log("E", e.message));
```
::

<details>
<summary>Answer</summary>

::code-wrapper{language="shell"}
```shell
B A
D
E C
```
::

1. `throw new Error("A")` jumps synchronously into `catch`, printing `B A`.
2. `throw new Error("C")` queues a pending abrupt completion, pausing so `finally` can execute first and print `D`.
3. Because `finally` does not `return` or `throw`, `Error("C")` rejects the Promise returned by `run()`, scheduling the `.catch()` microtask which prints `E C`.

</details>
