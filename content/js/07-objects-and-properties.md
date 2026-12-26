---
title: "07 — Object Internals: Property Descriptors, Prototypes & Immutability"
description: "Descriptors, prototype chain, freeze, Proxy immutability — master the object model"
section: "Intermediate"
tags: ["objects", "properties"]
---

# 07 — Object Internals: Property Descriptors, Prototypes & Immutability

Every JavaScript object looks like a simple key-value dictionary on the surface, yet V8 backs it with hidden classes (Shapes/Maps), four-bit property descriptors, and a live `[[Prototype]]` delegation link. Understanding how property lookup walks that chain — and why `Object.freeze()`, spread `{ ...obj }`, and `in` behave differently on own versus inherited or nested properties — prevents prototype pollution, accidental state mutation, and V8 deoptimizations. A pro pictures every property not as `key: value`, but as a **descriptor record** attached to a specific node in a prototype graph.

**Practice goal** · Compare a missing key with an inherited key.

## Quick prediction

What happens here, and why?

::code-wrapper{language="javascript"}
```javascript
console.log(Object.hasOwn({ id: undefined }, 'id'))
```
::

<details>
<summary>Check your reasoning</summary>

Prints `true`. Property *existence* and property *value* are independent: `{ id: undefined }` has an own property slot named `'id'` whose value happens to be `undefined`. Checking `obj.id !== undefined` cannot tell `{}` apart from `{ id: undefined }`.

</details>

<details>
<summary>Compare your solution</summary>

::code-wrapper{language="javascript"}
```javascript
const obj = Object.create({ id: 1 });
console.log('id' in obj, Object.hasOwn(obj, 'id')); // true false
```
::

The `in` operator walks the entire prototype chain (`true`), whereas `Object.hasOwn()` inspects only the object's own property table (`false`).

</details>

## Property Descriptors: The Full Control Surface

Every property in JavaScript is either a **Data Descriptor** (`value`, `writable`, `enumerable`, `configurable`) or an **Accessor Descriptor** (`get`, `set`, `enumerable`, `configurable`). How you create the property flips all boolean flags:

| Creation Method | `writable` | `enumerable` | `configurable` | Typical Use Case |
| :--- | :--- | :--- | :--- | :--- |
| `obj.x = 1` or `{ x: 1 }` | `true` | `true` | `true` | Normal mutable application data |
| `Object.defineProperty(obj, "x", { value: 1 })` | **`false`** | **`false`** | **`false`** | Hidden/locked library metadata & constants |

::code-wrapper{language="javascript"}
```javascript
"use strict";
const user = { name: "Ada" };
Object.defineProperty(user, "id", { value: 42 }); // writable/enumerable/configurable all FALSE!

console.log(Object.keys(user)); // ["name"] ('id' is non-enumerable)
console.log(Reflect.ownKeys(user)); // ["name", "id"] (reveals all own string + symbol keys)
// user.id = 99; // TypeError: Cannot assign to read only property 'id'
```
::

Accessor descriptors run getter/setter functions transparently on property read/write without parentheses:

::code-wrapper{language="javascript"}
```javascript
const account = {
  _cents: 0,
  get balance() { return this._cents / 100; },
  set balance(dollars) {
    if (dollars < 0) throw new RangeError("Negative balance");
    this._cents = Math.round(dollars * 100);
  },
};
account.balance = 19.99;
console.log(account.balance); // 19.99
```
::

## Shallow vs Deep Immutability

`Object.seal()` sets `configurable: false` on own properties and blocks adding keys. `Object.freeze()` goes one step further and sets `writable: false` on data properties — **at the top level only**.

**❌ Naive Freeze**: Freezing a config object leaves every nested object and array wide open to mutation.

::code-wrapper{language="javascript"}
```javascript
const cfg = Object.freeze({ db: { port: 5432 }, flags: ["tls"] });
cfg.db.port = 9999;
cfg.flags.push("debug");
console.log(cfg.db.port, cfg.flags); // 9999 ["tls", "debug"] — silently mutated!
```
::

**Why**: `Object.freeze()` marks `cfg.db` so it cannot be reassigned to a different object reference, but the nested object pointed to by `cfg.db` still has `writable: true` descriptors.

**✅ Pro Fix (Recursive Deep Freeze or Lazy Read-Only Proxy)**: Recursively freeze small static trees, or wrap large trees lazily in a `Proxy` so only accessed branches pay an allocation cost.

::code-wrapper{language="javascript"}
```javascript
function deepFreeze(obj) {
  if (obj && typeof obj === "object" && !Object.isFrozen(obj)) {
    Object.freeze(obj); // Freeze first to guard against circular references!
    for (const key of Reflect.ownKeys(obj)) deepFreeze(obj[key]);
  }
  return obj;
}
```
::

For dynamic runtime objects where eager recursion is too expensive, a lazy `Proxy` blocks writes at every depth on demand:

::code-wrapper{language="javascript"}
```javascript
const readonly = (target) => new Proxy(target, {
  get(obj, key, recv) {
    const val = Reflect.get(obj, key, recv);
    return val !== null && typeof val === "object" ? readonly(val) : val;
  },
  set() { throw new TypeError("Read-only view"); },
  deleteProperty() { throw new TypeError("Read-only view"); },
});
```
::

## The Prototype Chain & Pure Dictionaries

Every standard object `{}` links its internal `[[Prototype]]` to `Object.prototype`. When V8 evaluates `obj.key`, it checks `obj` first, then walks `Object.getPrototypeOf(cur)` until it finds `key` or hits `null`.

**❌ Naive Dictionary Lookup**: Using `{}` as a user-controlled lookup map leaks inherited `Object.prototype` keys.

::code-wrapper{language="javascript"}
```javascript
const counts = {};
console.log(Boolean(counts["toString"]));    // true! (function inherited from Object.prototype)
console.log("constructor" in counts);        // true!
```
::

**✅ Pro Fix**: Use `Object.create(null)` for prototype-free dictionaries (or `new Map()`), and check own keys with `Object.hasOwn()`.

::code-wrapper{language="javascript"}
```javascript
const dict = Object.create(null); // [[Prototype]] is null — zero inherited keys
console.log("toString" in dict);  // false
dict["__proto__"] = "safe string"; // Treated as a plain data property, never mutates prototype!
```
::

## Cloning Objects: Shallow vs Deep

| Method | Depth | Handles `Date` / `Map` / `Set` / Cycles | Copies Functions / Prototypes |
| :--- | :--- | :--- | :--- |
| `{ ...obj }` / `Object.assign({}, obj)` | Shallow | Shares nested references | Copies function refs; resets prototype to `Object.prototype` |
| `JSON.parse(JSON.stringify(obj))` | Deep | ❌ Stringifies `Date`, wipes `Map`/`Set`, throws on cycles | ❌ Drops functions, `undefined`, and `Symbol` keys |
| `structuredClone(obj)` | Deep | ✅ Preserves `Date`, `RegExp`, `Map`, `Set`, TypedArrays, cycles | ❌ Throws `DataCloneError` on functions or DOM nodes |

::code-wrapper{language="javascript"}
```javascript
const state = { created: new Date(), tags: new Set(["v1"]), meta: { retries: 0 } };
const copy = structuredClone(state);
copy.meta.retries = 3;
copy.tags.add("v2");
console.log(state.meta.retries, state.tags.size); // 0 1 (completely isolated)
```
::

## 💡 Tips & Tricks

- **Safety**: Prefer `Object.hasOwn(obj, key)` (ES2022) over `obj.hasOwnProperty(key)` — the latter throws a `TypeError` on `Object.create(null)` objects and can be shadowed if `obj` has an own `"hasOwnProperty"` key.
- **Idiom**: Group arrays into categorized lookup objects in one pass with `Object.groupBy()` (ES2024), which returns a null-prototype object automatically:

::code-wrapper{language="javascript"}
```javascript
const tasks = [{ status: "open", id: 1 }, { status: "done", id: 2 }];
const byStatus = Object.groupBy(tasks, (t) => t.status);
console.log(byStatus.open); // [{ status: "open", id: 1 }]
```
::

- **Performance**: Never call `Object.setPrototypeOf()` or mutate `__proto__` on live objects — it forces V8 to abandon inline caches and deoptimize every function touching that object hierarchy.
- **Performance**: Initialize all properties in the same order inside constructors or factory literals (`{ a, b }`) instead of adding ad-hoc keys later (`delete obj.a`), keeping V8 hidden classes monomorphic.
- **Clarity**: Transform object values cleanly by pairing `Object.entries()` with `Object.fromEntries()`:

::code-wrapper{language="javascript"}
```javascript
const prices = { pro: 20, team: 50 };
const discounted = Object.fromEntries(Object.entries(prices).map(([k, v]) => [k, v * 0.8]));
```
::

## ⚠️ Edge Cases & Gotchas

- **Gotcha (Integer Key Ordering)**: `Object.keys()`, `Object.entries()`, and `for...in` do **not** purely follow insertion order! Array-index string keys (`"0"`, `"1"`, `"42"`) are always sorted numerically *first*, followed by remaining string keys in insertion order:

::code-wrapper{language="javascript"}
```javascript
console.log(Object.keys({ b: 1, "10": 2, a: 3, "2": 4 })); // ["2", "10", "b", "a"]
```
::

- **Gotcha (`Object.assign` Triggers Setters & Strips Descriptors)**: `{ ...src }` and `Object.assign(dest, src)` invoke getters on `src` and setters on `dest`, converting getter properties into plain data values while ignoring non-enumerable properties. Use `Object.defineProperties(dest, Object.getOwnPropertyDescriptors(src))` to preserve getters/setters.
- **Gotcha (`JSON.stringify` Invokes Getters)**: Enumerable getters execute during `JSON.stringify(obj)`. Putting state mutations (like `++this._reads`) inside a getter causes serialization or logging to corrupt state.
- **Gotcha (Sloppy Mode Silent Write Failures)**: Assigning to a `writable: false` or frozen property fails **silently** without throwing unless `"use strict"` or ES modules are active.
- **Gotcha (`typeof null === "object"`)**: Always guard recursive object walkers with `val !== null && typeof val === "object"` before calling `Object.keys(val)` or `Reflect.ownKeys(val)`.

## 🔍 Spot the Bug

Why does `cloneCounter` lose its live increment behavior here, and how do you fix it in one expression?

::code-wrapper{language="javascript"}
```javascript
const counter = {
  _n: 0,
  get next() { return ++this._n; },
};
const clone = { ...counter };
console.log(clone.next, clone.next);
```
::

<details>
<summary>Answer</summary>

It logs **`1 1`** instead of `1 2`!

Object spread (`{ ...counter }`) reads the *evaluated value* of every own enumerable property during copying. Evaluating `counter.next` runs the getter once (mutating `counter._n` to `1`!) and writes a static data property `{ _n: 1, next: 1 }` onto `clone`.

**The Fix**: Copy full property descriptors so the `get next()` accessor itself is preserved without invoking it:

::code-wrapper{language="javascript"}
```javascript
const clone = Object.create(
  Object.getPrototypeOf(counter),
  Object.getOwnPropertyDescriptors(counter)
);
console.log(clone.next, clone.next); // 1 2 (and counter._n remains 0!)
```
::

</details>
