---
title: "05 — Function Internals: Hoisting, Arrow Lexical `this` & Arguments Object"
description: "Hoisting, arrow `this`, arguments, IIFE, default param TDZ — the building blocks of all JS code"
section: "Foundations"
tags: ["functions", "scope"]
---

# 05 — Function Internals: Hoisting, Arrow Lexical `this` & Arguments Object

Functions in JavaScript are first-class heap objects—you can pass them as values, return them from other functions, and attach closures to them—yet *how* you declare a function radically alters its runtime capabilities. A `function` declaration hoists completely and rebinds `this` on every call, whereas an arrow function (`=>`) strips away its own `this`, `arguments`, and `prototype` so it never hijacks context inside callbacks. Pros picture regular functions as **dynamic methods/constructors** whose receiver depends on the call site, and arrow functions as **lightweight lexical lambdas** locked permanently to their surrounding scope.

**Practice goal** · Distinguish an omitted argument (`undefined`) from an explicit `null` when applying parameter defaults.

## Quick prediction

What happens here, and why?

::code-wrapper{language="javascript"}
```javascript
const fee = (rate = 5) => rate; console.log(fee(), fee(undefined), fee(null))
```
::

<details>
<summary>Check your reasoning</summary>

Logs `5 5 null`. Default parameter initializers trigger **only** when the passed argument is strictly `undefined` (including omitted arguments). Passing `null` counts as an explicit value and bypasses the default!

</details>

<details>
<summary>Compare your solution</summary>

::code-wrapper{language="javascript"}
```javascript
const feeWithNullFallback = (rate) => rate ?? 5;
console.log(feeWithNullFallback(null), feeWithNullFallback(0)); // 5 0
```
::

When callers might pass `null` (common with database rows or JSON payloads) and you still want the fallback while preserving `0`, apply `??` inside the body instead of relying solely on `(rate = 5)`.

</details>

## Declarations vs Expressions: Hoisting & Named Recursion

JavaScript offers three primary ways to define callable functions, each with distinct hoisting and naming rules:

| Syntax | Hoisted Before Line 1? | Own `this` & `prototype`? | Best Use Case |
|--------|------------------------|---------------------------|---------------|
| `function fn() {}` | **Yes** (name + body) | Yes | Top-level module helpers & hoisted mutually recursive functions. |
| `const fn = function named() {}` | **No** (`const` sits in TDZ) | Yes | Conditional assignment or self-referencing recursion (`named` is scoped inside). |
| `const fn = () => {}` | **No** (`const` sits in TDZ) | **No** (lexical `this`) | Callbacks, functional pipelines (`.map`, `.filter`), closures preserving outer `this`. |

::code-wrapper{language="javascript"}
```javascript
console.log(double(4)); // 8 — declaration is ready before line 1
// console.log(triple(4)); // ReferenceError: Cannot access 'triple' before initialization

function double(n) { return n * 2; }
const triple = (n) => n * 3;
```
::

Avoid placing `function f() {}` declarations directly inside `if / else` blocks—non-strict legacy engines hoisted block-level function declarations inconsistently ("Annex B" semantics). Assign to a `const` via ternary or a `let` variable instead:

::code-wrapper{language="javascript"}
```javascript
const normalize = isStrict ? (s) => s.trim() : (s) => s;
```
::

## Arrow Functions vs Regular Functions: `this` Binding

A regular function determines `this` **dynamically at call time** (`obj.fn()` sets `this = obj`, while bare `fn()` sets `this = undefined` in strict mode). An arrow function has **no `this` slot of its own**—it resolves `this` lexically from the enclosing scope, just like any ordinary variable.

That difference causes two mirror-image beginner bugs: losing `this` inside a regular callback, and losing `this` by writing an object method as an arrow function!

**❌ Naive Beginner Snippet — Arrow as Object Method & Regular Function as Callback**

::code-wrapper{language="javascript"}
```javascript
const team = {
  lead: 'Alice',
  members: ['Bob'],
  summary: () => `Lead: ${this?.lead}`, // BUG: lexical this is module/global, NOT team!
  printAll() {
    this.members.forEach(function (m) {
      console.log(this?.lead, m); // BUG: bare callback call sets this = undefined!
    });
  },
};
```
::

**✅ Pro Fix — Shorthand Method Outside, Arrow Callback Inside**

::code-wrapper{language="javascript"}
```javascript
const team = {
  lead: 'Alice',
  members: ['Bob'],
  summary() { return `Lead: ${this.lead}`; }, // dynamic method binds this = team
  printAll() {
    this.members.forEach((m) => console.log(this.lead, m)); // arrow inherits printAll's this
  },
};
console.log(team.summary()); // "Lead: Alice"
```
::

**Why it works**: `team.printAll()` binds `this` to `team` inside `printAll`'s Execution Context, and the inner arrow callback closes directly over that lexical `this` without creating a competing binding.

Because arrows lack `[[Construct]]` and `.prototype`, calling `new (() => {})()` throws `TypeError: ... is not a constructor`.

## Rest Parameters (`...args`) vs Legacy `arguments`

Regular functions expose an array-like `arguments` object, whereas arrow functions do not bind `arguments` at all. Modern JavaScript replaces `arguments` everywhere with **rest parameters (`...args`)**:

**❌ Naive Beginner Snippet — Array-Like `arguments` Without Array Methods**

::code-wrapper{language="javascript"}
```javascript
function sumAll() {
  // return arguments.reduce((a, b) => a + b, 0); // TypeError: arguments.reduce is not a function
  return Array.from(arguments).reduce((a, b) => a + b, 0);
}
```
::

**✅ Pro Fix — Rest Parameters Yield a Real `Array` Immediately**

::code-wrapper{language="javascript"}
```javascript
const sumAll = (...nums) => nums.reduce((a, b) => a + b, 0);
console.log(sumAll(10, 20, 30)); // 60
```
::

**Why it works**: `...nums` allocates a genuine `Array` instance directly from the call stack arguments, works identically in arrow and regular functions, and avoids V8's sloppy-mode `arguments` aliasing overhead (where mutating `arguments[0]` silently mutated named parameters!).

## Default Parameters: Call-Time Evaluation & Parameter TDZ

Default parameter expressions are evaluated **fresh on every call** (never shared across invocations like Python's mutable default lists!), and they execute left-to-right inside their own intermediate scope:

::code-wrapper{language="javascript"}
```javascript
const append = (item, list = []) => (list.push(item), list);
console.log(append('a'), append('b')); // ['a'] ['b'] — fresh [] created per call!
```
::

Because parameter defaults evaluate left-to-right, an earlier parameter cannot reference a later parameter before it is initialized—doing so hits the **Parameter TDZ**:

::code-wrapper{language="javascript"}
```javascript
const range = (start, end = start + 5) => [start, end]; // OK: start already initialized
const broken = (a = b, b = 1) => [a, b];
// broken(undefined, 2); // ReferenceError: Cannot access 'b' before initialization
```
::

When accepting an options object with destructured defaults, always add `= {}` at the end so calling the function with zero arguments does not crash trying to destructure `undefined`:

::code-wrapper{language="javascript"}
```javascript
function connect({ host = 'localhost', port = 5432 } = {}) {
  return `${host}:${port}`;
}
console.log(connect()); // "localhost:5432"
```
::

## IIFEs (Immediately Invoked Function Expressions) Today

Before ES6 `let`/`const` and ES Modules, wrapping code in `(function () { ... })()` was the only way to keep `var` bindings from leaking onto `window`. Today, ES modules isolate top-level scope automatically, and `{ ... }` blocks isolate `const`/`let`—yet IIFEs remain handy when computing a complex multi-branch `const` expression inline:

::code-wrapper{language="javascript"}
```javascript
const envTier = (() => {
  if (port === 443) return 'prod';
  if (port === 8443) return 'staging';
  return 'local';
})();
```
::

## 💡 Tips & Tricks

- **Debug**: Assign functions to descriptive `const` variables (`const parseToken = (raw) => ...`)—modern engines infer `parseToken.name === 'parseToken'`, giving you clear stack traces instead of `(anonymous)`.
- **Idiom**: Enforce required parameters cleanly without boilerplate `if` checks by throwing from a default parameter helper:

::code-wrapper{language="javascript"}
```javascript
const req = (name) => { throw new TypeError(`Missing required argument: ${name}`); };
const fetchUser = (id = req('id')) => `/users/${id}`;
```
::

- **Clarity**: `fn.length` reports the number of parameters *before* the first default or rest parameter (`((a, b = 1, c) => {}).length === 1`). Keep that in mind when passing functions to arity-inspecting currying utilities!
- **Performance**: Avoid `.bind(this)` inside hot render loops when a class field or outer method already holds a stable function reference—each `.bind()` allocates a brand-new exotic bound function object on the heap.

## ⚠️ Edge Cases & Gotchas

- **Arrow Returning an Object Literal Needs Parentheses**: After `=>`, a bare `{` starts a **function body block**, not an object literal! `{ id: 1 }` parses `id:` as a statement label and returns `undefined` silently:

::code-wrapper{language="javascript"}
```javascript
const brokenUser = (id) => { id: id };   // returns undefined! (label + expression)
const validUser  = (id) => ({ id: id }); // returns { id }
```
::

- **`.call` / `.apply` / `.bind` Cannot Override an Arrow's `this`**: Because an arrow function has no internal `this` binding, `arrowFn.call({ x: 1 }, arg)` silently ignores `{ x: 1 }` and only forwards `arg`.
- **Passing Callback Directly to `.map(parseInt)`**: `[ '10', '10', '10' ].map(parseInt)` returns `[10, NaN, 2]` because `.map` passes `(value, index, array)` and `parseInt(str, radix)` interprets the array index (`0`, `1`, `2`) as the numeric base! Wrap unary callbacks explicitly: `.map((s) => Number.parseInt(s, 10))`.

::code-wrapper{language="javascript"}
```javascript
console.log(['10', '10', '10'].map(parseInt));                  // [10, NaN, 2]
console.log(['10', '10', '10'].map((s) => Number.parseInt(s, 10))); // [10, 10, 10]
```
::

- **Parameter Scope Shadowing Trap**: When a function uses default parameters, its parameter list gets an intermediate scope between the outer scope and body. A default expression like `(x, fn = () => x)` closes over the *parameter* `x`, unaffected by any `var x` inside the body.

## 🧠 Quick Quiz

What do these three lines output?

::code-wrapper{language="javascript"}
```javascript
const makeItem = (name) => { label: name };
const countArgs = (a, b = 2, ...rest) => [countArgs.length, rest.length];

console.log(makeItem('book'));
console.log(countArgs(10, undefined, 30, 40));
```
::

<details>
<summary>Answer</summary>

1. `undefined` — `{ label: name }` has no wrapping parentheses, so JavaScript parses `{ ... }` as a block body containing a labeled statement `label: name` with no `return`. Wrap it as `({ label: name })`.
2. `[1, 2]` — `Function.prototype.length` counts only declared parameters **before** the first parameter with a default value (`a` -> `1`), while `...rest` collects the two extra trailing arguments (`[30, 40]` -> `2`).

</details>
