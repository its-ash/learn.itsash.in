---
title: "24 — Design Patterns: Module, Observer, Strategy & State Machine"
description: "Module, Observer/Pub-Sub, Strategy, State Machine, Builder — proven solutions to common problems"
section: "Advanced"
tags: ["design", "patterns"]
---

# 24 — Design Patterns: Module, Observer, Strategy & State Machine

As codebases grow, ad-hoc conditionals and tangled event listeners turn simple feature updates into fragile surgery. Design patterns give you reusable structural blueprints for encapsulating state, decoupling broadcasters from listeners, swapping algorithms cleanly, and making impossible UI states unrepresentable. Under the hood, a V8 pro views patterns in JavaScript not through heavy Java-style class hierarchies, but through first-class functions, lexical closures, `Set`-backed reference tables, and `AbortSignal` lifecycles.

**Practice goal** · Remove a subscriber using the same function identity or an `AbortSignal`.

## Quick prediction

What happens here, and why?

::code-wrapper{language="javascript"}
```javascript
const bus = new EventTarget();
const save = () => console.log(1);
for (const n of [1, 2]) bus.addEventListener("save", save);
bus.dispatchEvent(new Event("save"));
```
::

<details>
<summary>Check your reasoning</summary>

Logs `1` **once**. `EventTarget` deduplicates listeners that share the same `(type, callback, capture)` identity. Passing inline arrow wrappers (`() => save()`) creates two distinct function objects in heap memory and logs twice.

</details>

<details>
<summary>Compare your solution</summary>

::code-wrapper{language="javascript"}
```javascript
const controller = new AbortController();
bus.addEventListener("save", save, { signal: controller.signal });
controller.abort(); // removes listener without needing the callback reference again
```
::

Aborting tears down every listener bound to that signal in one call, preventing detached listener leaks.

</details>

## Module Pattern (Encapsulation via Closures & ESM)

Before ES Modules (`import`/`export`), the **Revealing Module** pattern used an IIFE closure to hide private state and return only a public object. Today, every ESM file already has private module scope by default, while closures and `#private` fields encapsulate per-instance state.

**❌ Naive — Exposing mutable internal state on an object**

::code-wrapper{language="javascript"}
```javascript
const userStore = {
  users: new Map(),
  add(u) { this.users.set(u.id, u); },
};
userStore.users.clear(); // external caller silently wipes internal state!
```
::

**✅ Pro Fix — Closure-scoped state with a minimal public surface**

::code-wrapper{language="javascript"}
```javascript
function createUserStore() {
  const users = new Map(); // private to closure lexical environment
  let nextId = 1;
  return {
    create: (name) => {
      if (!name?.trim()) throw new TypeError("Name required");
      const user = { id: nextId++, name };
      users.set(user.id, user);
      return user;
    },
    getById: (id) => users.get(id),
  };
}
```
::

**Why**: Variables declared inside `createUserStore` live in its V8 `Context` slot and cannot be reached or mutated from outside except through the returned methods.

## Observer / Pub-Sub Pattern

The Observer pattern decouples **what happened** (the emitter) from **who cares** (the subscribers). Using a `Set` per event name guarantees O(1) unsubscribe and automatic duplicate-listener protection.

::code-wrapper{language="javascript"}
```javascript
class Emitter {
  #events = new Map();

  on(event, fn) {
    let subs = this.#events.get(event);
    if (!subs) this.#events.set(event, (subs = new Set()));
    subs.add(fn);
    return () => subs.delete(fn); // return one-call disposer
  }

  emit(event, payload) {
    for (const fn of [...(this.#events.get(event) ?? [])]) fn(payload);
  }
}
```
::

Notice `[...(this.#events.get(event) ?? [])]` in `emit`: snapshotting the `Set` prevents skipping or double-firing handlers when a `once` listener unsubscribes itself mid-iteration:

::code-wrapper{language="javascript"}
```javascript
const bus = new Emitter();
const off = bus.on("order", (item) => {
  off(); // safe even while emit() is iterating
  console.log("First order:", item);
});
bus.emit("order", "coffee"); // "First order: coffee"
bus.emit("order", "tea");    // nothing logged
```
::

## Strategy Pattern

Instead of sprawling `if/else` or `switch` blocks that grow every time you add a pricing rule or sort mode, the Strategy pattern maps keys directly to interchangeable functions.

**❌ Naive — Rigid branching that violates open/closed design**

::code-wrapper{language="javascript"}
```javascript
function shippingCost(tier, weight) {
  if (tier === "standard") return weight * 1.5;
  if (tier === "express") return weight * 3.0 + 10;
  if (tier === "free") return 0;
  throw new Error(`Unknown tier: ${tier}`);
}
```
::

**✅ Pro Fix — Lookup table of pure strategy functions**

::code-wrapper{language="javascript"}
```javascript
const shippingStrategies = {
  standard: (w) => w * 1.5,
  express: (w) => w * 3.0 + 10,
  free: () => 0,
};

function calcShipping(tier, weight) {
  const fn = Object.hasOwn(shippingStrategies, tier) && shippingStrategies[tier];
  if (!fn) throw new RangeError(`Unknown tier: ${tier}`);
  return fn(weight);
}
```
::

**Why**: First-class functions make JavaScript strategy classes unnecessary boilerplate. Checking `Object.hasOwn` also blocks prototype keys like `"toString"` or `"constructor"` from executing by accident.

## Finite State Machine (FSM) Pattern

Boolean flags (`isLoading`, `isError`, `isSuccess`) multiply into `2^n` combinations—most of them illegal states like `isLoading && isSuccess`. A Finite State Machine enforces one explicit state at a time and rejects invalid transitions loudly.

| Approach | 4 Booleans (`loading`, `error`, `done`, `retrying`) | Explicit FSM (`idle` / `pending` / `resolved` / `rejected`) |
|---|---|---|
| Possible states | 16 combinations (12 invalid) | 4 valid states only |
| Illegal transition (e.g., `resolve` while `idle`) | Silently corrupts flags | Throws immediately or returns `false` |
| Side-effect trigger | Scattered flag checks | Deterministic `transition(event)` boundary |

::code-wrapper{language="javascript"}
```javascript
const requestChart = {
  idle:    { SEND: "pending" },
  pending: { RESOLVE: "success", REJECT: "error" },
  success: { RESET: "idle" },
  error:   { RETRY: "pending", RESET: "idle" },
};

function createMachine(chart, state = "idle") {
  return {
    get state() { return state; },
    send(action) {
      const next = chart[state]?.[action];
      if (!next) throw new Error(`Invalid transition: ${state} -> ${action}`);
      return (state = next);
    },
  };
}
```
::

Trying `machine.send("RESOLVE")` from `"idle"` throws immediately instead of rendering half-loaded UI.

## Builder Pattern for Fluent APIs

When constructing complex queries or requests with optional clauses, positional arguments (`query("users", ["id"], "age > 18", null, 10)`) are unreadable. Builders accumulate configuration step-by-step and return `this` (or a new immutable copy) for chaining.

::code-wrapper{language="javascript"}
```javascript
class UrlBuilder {
  #url;
  constructor(base) { this.#url = new URL(base); }
  path(segment) { this.#url.pathname = segment; return this; }
  param(k, v) { if (v != null) this.#url.searchParams.set(k, v); return this; }
  build() { return this.#url.toString(); }
}

const endpoint = new UrlBuilder("https://api.example.com")
  .path("/v1/items")
  .param("limit", 20)
  .param("cursor", undefined) // cleanly skipped
  .build();
```
::

## 💡 Tips & Tricks

- **Idiom**: Prefer ES Modules over Singleton classes. Module evaluation runs once per realm and caches exports in the runtime module map, giving you a natural singleton without global variables—though dependency injection remains cleaner for unit tests.
- **Memory**: Return an unsubscribe function from `.on()` or accept `{ signal }` from an `AbortController` so callers never have to store separate handler references just to clean up.
- **Composition**: Wrap functions with higher-order decorators (logging, retries, timing) using `Reflect.apply(fn, this, args)` so `this` context and arguments forward intact:

::code-wrapper{language="javascript"}
```javascript
const withTiming = (fn) => function (...args) {
  const t0 = performance.now();
  try { return Reflect.apply(fn, this, args); }
  finally { console.log(`${fn.name}: ${(performance.now() - t0).toFixed(2)}ms`); }
};
```
::

- **Immutability**: If a Builder instance might be shared and branched (e.g., a base query reused with two different `.limit()` calls), return a cloned `new Builder({ ...state })` from each step instead of mutating `this`.

## ⚠️ Edge Cases & Gotchas

- **Memory Leak**: Strong references inside long-lived global event buses keep every closed over component and DOM subtree alive in V8's old generation heap until `off()` or `controller.abort()` runs.
- **Gotcha**: Passing an object method directly as a Strategy or Observer callback detaches its `this` binding (`bus.on("tick", clock.update)` invokes `update` with `this === undefined` in strict mode). Wrap with `() => clock.update()` or `.bind(clock)`.
- **Safety**: Looking up strategies on a plain object (`strategies[userInput]`) without `Object.hasOwn(strategies, userInput)` allows inputs like `"valueOf"` or `"toString"` to resolve inherited `Object.prototype` methods!
- **Trap**: Mutating the `Set` of subscribers during `emit()` without snapshotting (`for (const fn of subs)`) causes newly added listeners in the same tick to fire immediately in the current loop.
- **Gotcha**: Forgetting `return this` on a single Builder method silently breaks chaining with `TypeError: Cannot read properties of undefined`.

## 🔍 Spot the Bug

What pattern is used below, and why does `bus.emit("save")` throw in strict mode?

::code-wrapper{language="javascript"}
```javascript
class Editor {
  #content = "draft";
  save() { console.log("Saving:", this.#content); }
}

const editor = new Editor();
const bus = new Emitter();
bus.on("save", editor.save);
bus.emit("save");
```
::

<details>
<summary>Answer</summary>

This is the **Observer (Event Emitter) pattern**, and it throws `TypeError: Cannot read private member #content from an object whose class did not declare it` (or `Cannot read properties of undefined`).

Passing `editor.save` extracts the raw function reference without its receiver. When `Emitter.emit` invokes `fn(payload)`, `this` inside `save()` is `undefined` (ES classes always execute in strict mode).

**Fix**: Preserve lexical `this` with an arrow function or `.bind()`:

::code-wrapper{language="javascript"}
```javascript
bus.on("save", () => editor.save());
```
::

</details>
