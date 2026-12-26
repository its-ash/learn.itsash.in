---
title: "25 — Testing Architecture: Vitest, Mocking & TDD Patterns"
description: "Vitest, vi.mock/vi.fn, DI for testability, TDD, snapshot testing — ensure correctness and prevent regressions"
section: "Advanced"
tags: ["testing"]
---

# 25 — Testing Architecture: Vitest, Mocking & TDD Patterns

Automated tests are an executable specification that lets you refactor fearlessly at full speed, provided they verify **observable behavior** rather than brittle internal wiring. When tests couple to private fields or call counts, harmless refactors turn the suite red while real boundary bugs slip into production. A pro structures code around explicit dependency seams, picks the exact assertion semantics (`Object.is` vs deep structural equality), and mocks only at external I/O boundaries.

**Practice goal** · Distinguish `NaN`, `-0`, and `+0` accurately in test assertions.

## Quick prediction

What happens here, and why?

::code-wrapper{language="javascript"}
```javascript
console.log(Object.is(-0, 0), Object.is(NaN, NaN));
```
::

<details>
<summary>Check your reasoning</summary>

Prints `false` then `true`. Unlike `===` (where `-0 === 0` is `true` and `NaN === NaN` is `false`), `Object.is` implements the ECMAScript `SameValue` algorithm—which is what Vitest's `expect(x).toBe(y)` uses under the hood!

</details>

<details>
<summary>Compare your solution</summary>

::code-wrapper{language="javascript"}
```javascript
console.log(Number.isNaN(NaN), Object.is(-0, 0), -0 === 0); // true, false, true
```
::

In Vitest, `expect(-0).toBe(0)` **fails** because `toBe` uses `Object.is`. Use `toBeCloseTo(0)` if sign on zero does not matter in floating-point math.

</details>

## Test Layers & Choosing the Right Assertion

A healthy suite balances speed, isolation, and realism across three layers:

| Layer | Scope | Dependencies | Speed & Volume |
|---|---|---|---|
| **Unit** | Pure function, reducer, or isolated class | External I/O mocked or injected | Milliseconds · Many |
| **Integration** | Multiple modules wired together (router + service + DB) | Real local DB / in-memory server | Tens of ms · Moderate |
| **End-to-End (E2E)** | Critical user journeys in a real browser | Full stack (Playwright) | Seconds · Few high-value flows |

Choosing the wrong Vitest matcher produces confusing failures or false positives:

::code-wrapper{language="javascript"}
```javascript
import { describe, it, expect } from "vitest";

describe("cartTotal", () => {
  it("computes subtotal and item summary", () => {
    const res = { total: 30, items: ["pen", "book"] };
    expect(res.total).toBe(30); // Object.is primitive check
    expect(res).toEqual({ total: 30, items: ["pen", "book"] }); // deep value check
    expect(res).toMatchObject({ total: 30 }); // partial subset match
  });
});
```
::

## Mocking Boundaries: `vi.fn`, `vi.spyOn`, and `vi.mock`

Vitest provides three surgical tools depending on whether you own the function argument, an object method, or an imported module:

- **`vi.fn()`**: Creates a standalone fake function to pass as a callback or injected dependency.
- **`vi.spyOn(obj, "method")`**: Wraps an existing method to observe calls while still running the real implementation (unless overridden with `.mockReturnValue()`).
- **`vi.mock("./module.js")`**: Hoists above all `import` statements at transform time to replace an entire ES module at the bundler level.

::code-wrapper{language="javascript"}
```javascript
import { vi, it, expect, afterEach } from "vitest";

afterEach(() => vi.restoreAllMocks()); // unwraps spies back to real methods

it("tracks analytics without hitting the network", async () => {
  const send = vi.fn().mockResolvedValue({ ok: true });
  await send("/events", { type: "signup" });
  expect(send).toHaveBeenCalledOnce();
  expect(send).toHaveBeenCalledWith("/events", expect.objectContaining({ type: "signup" }));
});
```
::

## Anti-Pattern: Testing Implementation Details

Tests that reach into private structures or assert exact internal helper call counts break the moment you optimize code.

**❌ Naive — Asserting internal data structures and private helper calls**

::code-wrapper{language="javascript"}
```javascript
it("stores users in a Map and calls validate once", () => {
  const svc = new UserService();
  const spy = vi.spyOn(svc, "validate");
  svc.create({ name: "Ada" });
  expect(svc.cache).toBeInstanceOf(Map); // breaks if refactored to Object/LRU
  expect(spy).toHaveBeenCalledTimes(1);  // breaks if validation is memoized
});
```
::

**✅ Pro Fix — Assert public outputs and error contracts**

::code-wrapper{language="javascript"}
```javascript
it("persists valid users and rejects blank names", () => {
  const svc = new UserService();
  const created = svc.create({ name: "Ada" });
  expect(svc.getById(created.id)).toEqual({ id: expect.any(Number), name: "Ada" });
  expect(() => svc.create({ name: "" })).toThrow(/invalid name/i);
});
```
::

**Why**: Testing inputs → outputs treats the unit as a black box. You can swap `Map` for an LRU cache or inline `validate()` and the test remains green as long as the contract holds.

## Dependency Injection for Frictionless Testing

Hardcoding globals like `fetch` or `Date.now()` inside business logic forces heavy module-level `vi.mock` gymnastics. Default parameter injection gives production callers zero ergonomic overhead while letting tests pass plain fakes.

**❌ Naive — Hardcoded global `fetch` inside business logic**

::code-wrapper{language="javascript"}
```javascript
export async function loadProfile(id) {
  const res = await fetch(`/api/users/${id}`); // coupled to global network stack
  if (!res.ok) throw new Error("Not found");
  return res.json();
}
```
::

**✅ Pro Fix — Default-parameter dependency seam**

::code-wrapper{language="javascript"}
```javascript
export async function loadProfile(id, { fetchImpl = fetch } = {}) {
  const res = await fetchImpl(`/api/users/${id}`);
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}
```
::

Testing requires zero module-hoisting magic:

::code-wrapper{language="javascript"}
```javascript
it("parses profile JSON when HTTP succeeds", async () => {
  const fakeFetch = vi.fn().mockResolvedValue({
    ok: true,
    json: async () => ({ id: 7, name: "Linus" }),
  });
  await expect(loadProfile(7, { fetchImpl: fakeFetch })).resolves.toEqual({ id: 7, name: "Linus" });
});
```
::

## TDD & Deterministic Time

In **Red → Green → Refactor**, you write the failing behavioral expectation first (Red), implement the simplest passing code (Green), and clean up internals under test protection (Refactor). For time-dependent logic like debouncing or retry backoffs, never `await sleep(1000)` in tests—control the clock deterministically:

::code-wrapper{language="javascript"}
```javascript
import { vi, it, expect, beforeEach, afterEach } from "vitest";

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

it("fires debounced callback only after quiet window", () => {
  const fn = vi.fn();
  const save = debounce(fn, 300);
  save("a"); save("ab");
  vi.advanceTimersByTime(299);
  expect(fn).not.toHaveBeenCalled();
  vi.advanceTimersByTime(1);
  expect(fn).toHaveBeenCalledWith("ab");
});
```
::

## 💡 Tips & Tricks

- **Idiom**: Build small object factories (`const makeUser = (overrides = {}) => ({ id: 1, role: "member", ...overrides })`) so each test highlights only the 1 field relevant to that scenario.
- **Async Safety**: Always `await` `expect(promise).rejects.toThrow(...)`! Without `await`, the test function finishes synchronously before the rejection settles, causing false passes or unhandled rejection crashes.
- **Snapshots**: Prefer small `toMatchInlineSnapshot()` assertions for serialized ASTs, error messages, or compact HTML fragments over giant 500-line `.snap` files that reviewers rubber-stamp with `-u`.
- **Clean Slate**: Understand the three mock resets in Vitest:
  - `vi.clearAllMocks()` clears `.mock.calls` history only.
  - `vi.resetAllMocks()` clears history **and** resets mocked implementations to empty `undefined`-returning functions.
  - `vi.restoreAllMocks()` unwraps `vi.spyOn` back to the original object method.

## ⚠️ Edge Cases & Gotchas

- **Hoisting Trap**: `vi.mock("./api.js", () => ({ client: localVar }))` throws `ReferenceError: Cannot access 'localVar' before initialization` because Vitest hoists `vi.mock` above top-level `const` declarations. Use `vi.hoisted(() => ...)` when sharing references with a mock factory.
- **Gotcha**: `expect({ a: 1, b: undefined }).toEqual({ a: 1 })` **passes** in Vitest/Jest because `toEqual` ignores `undefined` properties! Use `toStrictEqual` when `{ a: 1, b: undefined }` must be distinguished from `{ a: 1 }`:

::code-wrapper{language="javascript"}
```javascript
expect({ a: 1, b: undefined }).toEqual({ a: 1 });       // passes!
expect({ a: 1, b: undefined }).toStrictEqual({ a: 1 }); // fails (catches stray undefined keys)
```
::

- **Floating-Point Trap**: `expect(0.1 + 0.2).toBe(0.3)` fails (`0.30000000000000004`). Always use `expect(0.1 + 0.2).toBeCloseTo(0.3, 5)` for IEEE-754 decimal arithmetic.
- **Fake Timer Deadlock**: Mixing `vi.useFakeTimers()` with code that awaits a timer (`await new Promise(r => setTimeout(r, 50))`) hangs forever if you `await` the function before advancing timers. Kick off the promise first, call `await vi.advanceTimersByTimeAsync(50)`, then `await` the result.

## 🔍 Spot the Bug

Why does this test pass even when `deleteAccount(-1)` resolves without throwing?

::code-wrapper{language="javascript"}
```javascript
it("rejects negative account IDs", () => {
  expect(deleteAccount(-1)).rejects.toThrow("Invalid ID");
});
```
::

<details>
<summary>Answer</summary>

`expect(...).rejects.toThrow(...)` returns a **Promise**, and the test neither marks the callback `async` nor `await`s (or `return`s) that assertion promise! The synchronous test body finishes immediately and reports green before the microtask queue evaluates whether `deleteAccount(-1)` resolved or rejected.

**Fix**: Make the test `async` and `await` the `expect(...).rejects` chain:

::code-wrapper{language="javascript"}
```javascript
it("rejects negative account IDs", async () => {
  await expect(deleteAccount(-1)).rejects.toThrow("Invalid ID");
});
```
::

</details>
