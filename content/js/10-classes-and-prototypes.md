---
title: "10 — Class Internals: Prototypal Inheritance, Private Fields & Mixins"
description: "Prototypal inheritance, `#private`, static blocks, mixins — OOP in JS done right"
section: "Intermediate"
tags: ["classes", "prototypes"]
---

# 10 — Class Internals: Prototypal Inheritance, Private Fields & Mixins

JavaScript classes do not compile into classical C++ or Java vtables — they wire together live prototype objects while enforcing engine-level invariants like strict mode, mandatory `new`, and hard-private `#field` slots that not even `Reflect.ownKeys` or `Proxy` can spy on. Knowing exactly where every declaration lands in memory — **on each instance** (public/private fields), **on `Class.prototype`** (shared methods), or **on the constructor function itself** (`static` members) — lets you design zero-leak domain models and composable mixins without fighting prototype quirks.

**Practice goal** · Compare instance fields with one shared static field.

## Quick prediction

What happens here, and why?

::code-wrapper{language="javascript"}
```javascript
class Cart { items = [] }; console.log(new Cart().items === new Cart().items)
```
::

<details>
<summary>Check your reasoning</summary>

Prints `false`. Class field initializers (`items = []`) re-run fresh on every `new Cart()` invocation right inside the constructor phase, giving each instance its own isolated array (unlike accidentally putting `Cart.prototype.items = []`, which shares one array across all instances!).

</details>

<details>
<summary>Compare your solution</summary>

::code-wrapper{language="javascript"}
```javascript
class Cart {
  static taxRate = 0.1; // Allocated ONCE on the Cart constructor function
  items = [];           // Allocated PER INSTANCE on every `new Cart()`
}
```
::

Read shared constants or counters via `Cart.taxRate`; keep mutable per-object state in instance fields.

</details>

## Where Every Class Member Lives in Memory

ES6+ `class` syntax is **more** than pure ES5 sugar: class bodies always execute in `"use strict"` mode, methods are non-enumerable (`enumerable: false`), invoking a class without `new` throws a `TypeError`, and private `#fields` use internal engine brand checks.

| Syntax Inside `class User extends Base` | Stored On | Shared Across Instances? | Enumerable? |
| :--- | :--- | :--- | :--- |
| `role = "member"` / `this.name = n` | Each `instance` (`user`) | ❌ No (own data property) | ✅ Yes |
| `#token = "sec"` / `#verify() {}` | Internal WeakMap-like private slot on `instance` | ❌ No (hard-encapsulated) | ❌ Invisible |
| `speak() {}` / `get info() {}` | `User.prototype` | ✅ Yes (1 function in RAM) | ❌ No |
| `static count = 0` / `static create() {}` | `User` constructor function | ✅ Yes (`User.__proto__ === Base`) | Methods: ❌, Fields: ✅ |

::code-wrapper{language="javascript"}
```javascript
class Service {
  name = "auth";           // Own property on each instance
  ping() { return "ok"; }  // Shared on Service.prototype
  static version = 2;      // Own property on Service itself
}
const svc = new Service();
console.log(Object.keys(svc)); // ["name"] ('ping' lives on prototype & is non-enumerable)
console.log(Object.getPrototypeOf(svc) === Service.prototype); // true
```
::

## `extends`, Dual Prototype Chains & the `super()` Rule

`class Dog extends Animal` wires **two** prototype links simultaneously:
1. **Instance link**: `Dog.prototype.__proto__ === Animal.prototype` (inherits instance methods).
2. **Static link**: `Dog.__proto__ === Animal` (inherits `static` methods and fields!).

In a derived constructor, `this` is uninitialized (in a Temporal Dead Zone) until `super()` allocates the base instance:

::code-wrapper{language="javascript"}
```javascript
class Animal {
  constructor(name) { this.name = name; }
  speak() { return `${this.name} makes a noise`; }
}
class Dog extends Animal {
  constructor(name, breed) {
    // this.breed = breed; // 💥 ReferenceError: Must call super constructor before accessing 'this'
    super(name);
    this.breed = breed;
  }
  speak() { return `${super.speak()} (woof!)`; }
}
```
::

## Hard Privacy (`#`) & Ergonomic Brand Checks (`#field in obj`)

TypeScript's `private` keyword disappears completely at runtime, and `_underscore` conventions remain visible in `JSON.stringify` and `Object.keys()`. Native `#` fields and methods enforce **hard runtime privacy** via V8 private symbols/slots — accessing them outside the lexical class body is a compile-time `SyntaxError`.

::code-wrapper{language="javascript"}
```javascript
class Vault {
  #secret;
  constructor(secret) { this.#secret = secret; }
  reveal(other) {
    // Ergonomic brand check (ES2022): safely test if arbitrary `other` is a real Vault!
    return #secret in other ? other.#secret === this.#secret : false;
  }
}
const v = new Vault("xyz");
console.log(Reflect.ownKeys(v), JSON.stringify(v)); // [] "{}" (zero leakage!)
console.log(v.reveal(new Vault("xyz")), v.reveal({})); // true false
```
::

## `static` Initialization Blocks & Mixin Composition

When static setup requires `try/catch` logic or privileged access to private `#` slots, use a **`static { ... }` block** (runs once when the class evaluates):

::code-wrapper{language="javascript"}
```javascript
let parseInternalToken; // External friend helper granted controlled access to #raw
class Token {
  #raw;
  constructor(raw) { this.#raw = raw; }
  static {
    parseInternalToken = (tok) => (#raw in tok ? tok.#raw : null);
  }
}
console.log(parseInternalToken(new Token("jwt_123"))); // "jwt_123"
```
::

When deep inheritance hierarchies get rigid, JavaScript's first-class class expressions make **functional mixins** clean (`Base => class extends Base`):

::code-wrapper{language="javascript"}
```javascript
const Timestamped = (Base) => class extends Base {
  createdAt = Date.now();
};
const Activatable = (Base) => class extends Base {
  #active = false;
  activate() { this.#active = true; return this; }
  get isActive() { return this.#active; }
};

class Account extends Activatable(Timestamped(Object)) {
  constructor(email) { super(); this.email = email; }
}
console.log(new Account("a@b.io").activate().isActive); // true
```
::

## 💡 Tips & Tricks

- **Performance**: Prefer prototype methods (`onClick() {}`) over arrow-function class fields (`onClick = () => {}`) unless passing detached callbacks — arrow fields allocate a brand-new closure function **per instance** instead of sharing one function on `.prototype`!
- **Idiom**: Use `[Symbol.species]` or `this.constructor` carefully when writing collection subclasses (`class MyArray extends Array`) so `.map()` returns the expected type.
- **Clarity**: Implement `[Symbol.toPrimitive](hint)` on value objects (like `Money` or `Decimal`) to control string formatting while throwing or returning exact primitives on math coercion:

::code-wrapper{language="javascript"}
```javascript
class Cents {
  constructor(n) { this.n = n; }
  [Symbol.toPrimitive](hint) { return hint === "string" ? `$${(this.n / 100).toFixed(2)}` : this.n; }
}
console.log(`${new Cents(1050)}`, +new Cents(1050)); // "$10.50" 1050
```
::

- **Safety**: Unlike `function Foo() {}`, `class Foo {}` declarations are **not hoisted as initialized values** — referencing a class above its declaration line throws a Temporal Dead Zone `ReferenceError`.

## ⚠️ Edge Cases & Gotchas

- **Gotcha (Public Field Initializer Overwrites Polymorphic Setup in `super()`!)**: Public fields on a subclass run *immediately after* `super()` finishes — using `[[DefineOwnProperty]]` semantics! If `Base`'s constructor calls an overridden method or sets `this.role`, the subclass field `role = "default"` **wipes it out**:

::code-wrapper{language="javascript"}
```javascript
class Base { constructor() { this.init(); } init() {} }
class Sub extends Base {
  label = "default"; // Runs AFTER super() — overwrites "ready" back to "default"!
  init() { this.label = "ready"; }
}
console.log(new Sub().label); // "default" (Trap! Initialize inside constructor instead)
```
::

- **Gotcha (Private `#fields` Break Inside Proxies Without Method Forwarding)**: V8 checks `#secret` directly on the `this` receiver. Wrapping an instance in `new Proxy(vault, {})` causes `proxy.readSecret()` to pass `this === proxy`, throwing `TypeError: Cannot read private member #secret from an object whose class did not declare it` unless the `get` trap binds functions to `target`!
- **Gotcha (`instanceof` Fails Across Realms / `vm` / iframes)**: `arr instanceof Array` checks whether `Array.prototype` from *your* realm sits in `arr`'s prototype chain, returning `false` for arrays created in an `<iframe>` or Node `vm` context. Use `Array.isArray(arr)` or brand checks (`#field in obj`).
- **Gotcha (Public Fields Use `Define`, Not `Set`)**: Declaring `x = 1` in a subclass defines a new own data property on the instance rather than invoking a `set x(v)` setter defined on `Parent.prototype`!

## 🧠 Quick Quiz

What does this snippet print, and in what exact execution order does state change?

::code-wrapper{language="javascript"}
```javascript
class Parent {
  tag = "parent";
  constructor() { console.log("1:", this.tag); }
  identify() { return this.tag; }
}
class Child extends Parent {
  tag = "child";
  constructor() {
    super();
    console.log("2:", super.identify());
  }
}
new Child();
```
::

<details>
<summary>Answer</summary>

::code-wrapper{language="javascript"}
```javascript
1: parent
2: child
```
::

1. **`super()` executes `Parent`'s field initializers first**, setting `this.tag = "parent"`, then runs `Parent`'s constructor body (`1: parent`). `Child`'s field initializer (`tag = "child"`) has **not** run yet!
2. **Immediately after `super()` returns**, `Child`'s field initializers execute, overwriting `this.tag = "child"`.
3. **`super.identify()`** looks up the method on `Parent.prototype`, but executes it with **`this` bound to the `Child` instance**, so `this.tag` reads `"child"` (`2: child`).

</details>
