---
title: "11 — `this` Binding Rules: Call Site, Arrow Lexical & Explicit Binding"
description: "Four binding rules, arrow lexical, call/apply/bind internals — the most misunderstood keyword"
section: "Intermediate"
tags: ["this", "keyword"]
---

# 11 — `this` Binding Rules: Call Site, Arrow Lexical & Explicit Binding

In most languages, `this` (or `self`) is permanently tied to the class instance where a method was defined. In JavaScript, a regular `function` has **dynamic `this`** resolved fresh on every invocation by inspecting **how the call site looks**, while an arrow function `() => {}` has **no `this` slot at all** — it closes over `this` lexically from its surrounding scope just like a local variable. Once you replace guesswork with V8's strict 4-rule call-site precedence hierarchy, `this` bugs in event handlers, timers, and callbacks become trivial to spot on sight.

**Practice goal** · Pass a method to a timer without losing its receiver.

## Quick prediction

What happens here, and why?

::code-wrapper{language="javascript"}
```javascript
const user = { id: 7, read() { return this?.id } }; console.log((0, user.read)())
```
::

<details>
<summary>Check your reasoning</summary>

Prints `undefined` (in strict mode / ES modules). Evaluating `(0, user.read)` extracts the raw function value and strips the `user.` property reference type, so the call `(...)()` executes as a plain standalone function (`this === undefined`). Calling `user.read()` directly preserves `user` as the receiver.

</details>

<details>
<summary>Compare your solution</summary>

::code-wrapper{language="javascript"}
```javascript
const user = { id: 7, read() { return this.id; } };
setTimeout(() => console.log(user.read()), 0); // Wrapper call site keeps `user.` receiver
// Or: setTimeout(user.read.bind(user), 0);    // Hard-bound function keeps `this === user`
```
::

Either keep the `.read()` dot call site inside an arrow wrapper or lock `this` permanently with `.bind(user)`.

</details>

## The Four Call-Site Precedence Rules (Regular Functions)

For any regular `function` or class/object method (`fn() {}`), ignore where the function was written and inspect **the exact call site** from highest priority (`1`) to lowest (`4`):

| Priority | Rule | Call-Site Pattern | What `this` Becomes |
| :--- | :--- | :--- | :--- |
| **1 (Highest)** | **`new` Binding** | `new Fn()` | The newly allocated object instance (even overrides `.bind()`!) |
| **2** | **Explicit Binding** | `fn.call(ctx, a)` / `.apply(ctx, [a])` / `fn.bind(ctx)` | `ctx` (in sloppy mode, `null`/`undefined` boxes to `globalThis`; in strict mode, kept exact) |
| **3** | **Implicit Binding** | `obj.fn()` or `a.b.fn()` | The immediate object right before the final dot (`obj` or `a.b`) |
| **4 (Lowest)** | **Default Binding** | `fn()` (standalone / detached callback) | `undefined` in strict mode / ES modules (`globalThis` in legacy sloppy scripts) |

::code-wrapper{language="javascript"}
```javascript
"use strict";
function who() { return this?.name; }
const a = { name: "A", who }, b = { name: "B" };

console.log(who());              // undefined (Rule 4: Default)
console.log(a.who());            // "A"       (Rule 3: Implicit — `a` before dot)
console.log(a.who.call(b));      // "B"       (Rule 2 beats Rule 3: Explicit `.call`)
console.log(new (who.bind(b))());// {} -> undefined name (Rule 1 `new` beats Rule 2 `.bind`!)
```
::

## The #1 Bug: Detached Methods Lose Implicit `this`

Passing `obj.method` as a callback (`setTimeout(obj.method, 100)`, `arr.map(validator.check)`, `el.addEventListener("click", ctrl.onClick)`) is identical to `const fn = obj.method; fn()` — the dot receiver vanishes and Rule 4 (`this === undefined` or the DOM element) takes over!

**❌ Naive Callback Passing**: Passing `svc.save` detaches `svc`.

::code-wrapper{language="javascript"}
```javascript
class Saver {
  prefix = "db:";
  save(item) { return this.prefix + item; } // 💥 `this` is undefined when detached!
}
const svc = new Saver();
// ["a"].map(svc.save); // TypeError: Cannot read properties of undefined (reading 'prefix')
```
::

**✅ Pro Fix**: Wrap the call site in an arrow `x => svc.save(x)` or pass `.bind(svc)`.

::code-wrapper{language="javascript"}
```javascript
console.log(["a", "b"].map((x) => svc.save(x))); // ["db:a", "db:b"] (Rule 3 preserved!)
console.log(["a", "b"].map(svc.save.bind(svc))); // ["db:a", "db:b"] (Rule 2 hard-bound)
```
::

**Why**: `(x) => svc.save(x)` executes `svc.save(x)` with `svc` directly before the dot, keeping V8 on fast prototype method dispatch without allocating bound function wrappers unless needed.

## Arrow Functions: Lexical `this` (Immune to All 4 Rules)

Arrow functions (`() => {}`) do **not** create a `this` binding, `arguments`, `super`, or `new.target`. When `this` appears inside an arrow, V8 resolves it up the lexical scope chain to the nearest enclosing **non-arrow function** (or module top-level, where `this === undefined`).

**❌ Naive Object Literal Arrow Method**: Object `{ ... }` braces are **not** a scope!

::code-wrapper{language="javascript"}
```javascript
const counter = {
  n: 0,
  badInc: () => ++this.n, // ❌ Enclosing scope is the module (`this === undefined`), NOT `counter`!
  goodInc() {
    // ✅ Regular method gets `this === counter`, and inner arrow inherits THAT `this`!
    setTimeout(() => console.log(++this.n), 0);
  },
};
```
::

Because arrows have no `this` slot of their own, `.call()`, `.apply()`, and `.bind()` **silently ignore** the `thisArg` passed to an arrow function (only forwarding arguments):

::code-wrapper{language="javascript"}
```javascript
const arrow = () => this;
console.log(arrow.call({ fake: true }) === arrow()); // true (`thisArg` completely ignored!)
```
::

## `call`, `apply`, `bind` & `Reflect.apply`

- **`fn.call(thisArg, a, b)`**: Invokes `fn` immediately with positional arguments.
- **`fn.apply(thisArg, argsArray)`**: Invokes `fn` immediately spreading an array-like argument list.
- **`fn.bind(thisArg, ...presetArgs)`**: Returns a **new exotic bound function** with `this` permanently locked and optional partial arguments pre-filled.

::code-wrapper{language="javascript"}
```javascript
function log(level, msg) { return `[${this.app}:${level}] ${msg}`; }
const appWarn = log.bind({ app: "billing" }, "WARN"); // Locks `this` + pre-fills `level`

console.log(appWarn("Card declined")); // "[billing:WARN] Card declined"
console.log(appWarn.bind({ app: "other" })("Retry")); // "[billing:WARN] Retry" (re-bind cannot override first bind!)
```
::

## 💡 Tips & Tricks

- **Safety**: In DOM `el.addEventListener("click", handler)`, a regular `function` sets `this` to `el` (`event.currentTarget`), while an arrow `e => ...` keeps `this` as your surrounding class/component. Prefer arrow handlers + explicit `e.currentTarget` so `this` never changes meaning!
- **Clarity**: Array methods like `.map(fn, thisArg)` and `.filter(fn, thisArg)` accept an optional second `thisArg` parameter (`items.map(svc.save, svc)`), though `items.map(x => svc.save(x))` is clearer to readers and TypeScript.
- **Safety**: Detect or enforce `new` on regular functions using the meta-property `new.target` (returns the constructor invoked by `new`, or `undefined` on a normal call):

::code-wrapper{language="javascript"}
```javascript
function Store() {
  if (!new.target) throw new TypeError("Call with `new Store()`");
}
```
::

- **Performance**: Inside hot loops or 10,000+ object instances, avoid `method = () => {}` arrow class fields when detachment isn't required; bind once in the constructor or wrap at the single `addEventListener` registration site.
- **Idiom**: Use `Reflect.apply(fn, thisArg, args)` in library/meta-programming code when `fn` might be a user function whose `.call` or `.apply` property was shadowed.

## ⚠️ Edge Cases & Gotchas

- **Gotcha (Re-binding a Bound Function Is a No-Op on `this`)**: `fn.bind(a).bind(b)()` still runs with `this === a`! Each `.bind()` wraps the previous function, so the innermost wrapper always passes `a` to `fn` (though preset arguments from outer `.bind()` calls *do* accumulate!).
- **Gotcha (Array Callback Indexing Sets `this` to the Array!)**: Storing functions inside an array and calling `fns[0]()` is an **Implicit Binding** call site where `fns` is before the `[0]` property lookup — so `this` inside `fns[0]` becomes the **array `fns` itself**!

::code-wrapper{language="javascript"}
```javascript
const fns = [function() { return Array.isArray(this) ? this.length : 0; }, "x"];
console.log(fns[0]()); // 2 (`this` is `fns`!)
```
::

- **Gotcha (Sloppy Mode Auto-Boxing & `globalThis` Leak)**: Without `"use strict"` (or outside ES modules/classes), `fn.call(null)` replaces `null` with `globalThis`, and `fn.call(42)` boxes `42` into `new Number(42)` (`typeof this === "object"`!). Always run ES modules or `"use strict"`.
- **Gotcha (`static` Class Methods Bind `this` to the Class Constructor)**: Inside `static create() { return new this(); }`, `this` is the **class constructor** (e.g., `Admin` when called as `Admin.create()` on a subclass), unless detached (`const f = Admin.create; f()` → `this === undefined`).
- **Gotcha (Arrow Functions Cannot Be Constructors)**: Calling `new (() => {})()` throws `TypeError: ... is not a constructor` because arrows have no `[[Construct]]` internal method or `.prototype` property.

## 🧠 Quick Quiz

Assuming ES module strict mode, what do these four calls log?

::code-wrapper{language="javascript"}
```javascript
const team = {
  title: "Core",
  lead() { return () => this?.title; },
  member: () => this?.title,
  list: [function() { return this.length; }],
};
const other = { title: "Infra" };

console.log(team.lead().call(other));
console.log(team.member.call(other));
console.log(team.list[0]());
console.log((team.lead.bind(other))()());
```
::

<details>
<summary>Answer</summary>

::code-wrapper{language="javascript"}
```javascript
"Core"
undefined
1
"Infra"
```
::

1. **`team.lead().call(other)` → `"Core"`**: `team.lead()` is a regular method call (Implicit Rule 3 → `this === team`). It returns an arrow function that lexically captures `this === team`. Calling `.call(other)` on that returned arrow is ignored!
2. **`team.member.call(other)` → `undefined`**: `member` is an arrow defined inside an object literal (not a function scope), so it lexically captures module-level `this` (`undefined`), ignoring `.call(other)`.
3. **`team.list[0]()` → `1`**: `team.list[0]` is a property access on the array `team.list` (`obj[key]()` is identical to `obj.key()`), so `this` is `team.list`, whose `.length` is `1`.
4. **`(team.lead.bind(other))()()` → `"Infra"`**: `lead` (a regular function) is explicitly bound to `other` *before* it runs. When called, `lead` runs with `this === other` and returns a new arrow that lexically captures `other` (`"Infra"`).

</details>
