---
title: "02 — Variable Binding, TDZ Internals & Type Coercion Engine"
description: "TDZ, type coercion, IEEE 754 floats, BigInt — avoid silent bugs from coercion and floating-point"
section: "Foundations"
tags: ["variables", "data", "types"]
---

# 02 — Variable Binding, TDZ Internals & Type Coercion Engine

Variables and types look deceptively simple in JavaScript until a valid `0` gets overwritten by a default value, a loop prints the wrong index three times, or two decimals fail to add up to `0.3`. Because JavaScript binds names lexically per block and represents numbers as 64-bit IEEE 754 floats, subtle bugs creep in whenever developers confuse **variable bindings** with **heap values** or rely on implicit type coercion. Pros picture every variable as a **scoped label in a Lexical Environment** (either uninitialized in the Temporal Dead Zone or pointing to an immutable primitive / mutable heap object) and enforce explicit conversion boundaries.

**Practice goal** · Preserve `false`, `0`, and `''` while replacing only `null` and `undefined`.

## Quick prediction

What happens here, and why?

::code-wrapper{language="javascript"}
```javascript
const quota = 0; console.log(quota || 10, quota ?? 10)
```
::

<details>
<summary>Check your reasoning</summary>

Logs `10 0`. Logical OR (`||`) discards *any* falsy value (including `0`, `false`, and `''`), whereas nullish coalescing (`??`) only falls back on `null` or `undefined`.

</details>

<details>
<summary>Compare your solution</summary>

::code-wrapper{language="javascript"}
```javascript
[false, 0, '', null, undefined].map((v) => v ?? 'missing')
// [false, 0, '', 'missing', 'missing']
```
::

Only the last two entries are replaced. Reaching for `??` by default prevents valid zero counts and empty strings from silently turning into fallback defaults.

</details>

## `let`, `const`, and `var`: Scope & the Temporal Dead Zone (TDZ)

All three declarations register their identifiers when a scope is entered, but they differ sharply in scope boundary, initialization timing, and reassignment rules:

| Keyword | Scope Boundary | Before Declaration Line | Reassignable? | Global Property (`globalThis.x`)? |
|---------|----------------|-------------------------|---------------|-----------------------------------|
| `var` | Enclosing function (ignores `{}` blocks) | Initialized to `undefined` | Yes (and redeclarable) | Yes (in non-module scripts) |
| `let` | Enclosing `{}` block | **TDZ** (`ReferenceError`) | Yes | No |
| `const` | Enclosing `{}` block | **TDZ** (`ReferenceError`) | No (binding is locked) | No |

The **Temporal Dead Zone (TDZ)** is the execution window from the opening `{` of a block until the `let` or `const` initializer finishes evaluating:

::code-wrapper{language="javascript"}
```javascript
{
  // TDZ for price starts at the opening brace
  // console.log(price); // ReferenceError: Cannot access 'price' before initialization
  let price = 25;        // TDZ ends here
  console.log(price);    // 25
}
```
::

Remember that `const` locks the **variable binding**, not the heap object it points to:

::code-wrapper{language="javascript"}
```javascript
const user = { role: 'viewer' };
user.role = 'admin'; // allowed: mutates the heap object
// user = {};        // TypeError: Assignment to constant variable
```
::

## The Classic Loop Capture Bug (`var` vs `let`)

Because `var` creates a single function-scoped slot, closures inside a `for (var ...)` loop all point to that one shared slot after it finishes incrementing.

**❌ Naive Beginner Snippet — Single Shared `var` Binding**

::code-wrapper{language="javascript"}
```javascript
for (var i = 0; i < 3; i++) {
  setTimeout(() => console.log(i), 0);
}
// Output: 3, 3, 3 — all three callbacks read the same final i
```
::

**✅ Pro Fix — Per-Iteration Lexical Binding with `let`**

::code-wrapper{language="javascript"}
```javascript
for (let i = 0; i < 3; i++) {
  setTimeout(() => console.log(i), 0);
}
// Output: 0, 1, 2 — the engine allocates a fresh lexical binding per iteration
```
::

**Why it works**: The ECMAScript specification instructs `for (let ...)` loops to clone a distinct Lexical Environment record before each iteration body runs, giving every closure its own private `i`.

## Primitives vs References & Function Arguments

JavaScript has **7 immutable primitive types** (`string`, `number`, `boolean`, `null`, `undefined`, `symbol`, `bigint`) and **reference types** (`Object`, `Array`, `Function`, `Map`, `Set`, `Date`, etc.). Arguments are *always* passed by value—for objects, the value copied into the parameter is the reference pointer itself:

::code-wrapper{language="javascript"}
```javascript
function mutateVsRebind(item) {
  item.saved = true;     // mutates caller's shared heap object
  item = { saved: false }; // only rebinds the local parameter variable!
}
const doc = { saved: false };
mutateVsRebind(doc);
console.log(doc.saved); // true
```
::

## Type Coercion & Equality (`===`, `==`, `Object.is`)

JavaScript recognizes **exactly 8 falsy values**: `false`, `0`, `-0`, `0n`, `""`, `null`, `undefined`, and `NaN`. Everything else—including `[]`, `{}`, `"0"`, and `"false"`—coerces to `true`.

Loose equality (`==`) runs the multi-step Abstract Equality Algorithm, converting booleans and strings to numbers and unboxing objects via `valueOf()` / `toString()`. That produces notorious traps:

::code-wrapper{language="javascript"}
```javascript
console.log('' == 0, false == '0', [1] == 1); // true true true!
console.log(null == undefined, null == 0);    // true false
```
::

**❌ Naive Beginner Snippet — Implicit Truthiness & Loose Comparisons**

::code-wrapper{language="javascript"}
```javascript
function hasItems(list) {
  if (list) return list == true; // [] is truthy, yet [] == true is false!
  return false;
}
```
::

**✅ Pro Fix — Explicit Contracts with `===` and `Object.is`**

::code-wrapper{language="javascript"}
```javascript
const hasItems = (list) => Array.isArray(list) && list.length > 0;

console.log(1 === '1');          // false — zero coercion
console.log(Object.is(NaN, NaN)); // true  (=== gives false)
console.log(Object.is(-0, +0));   // false (=== gives true)
```
::

**Why it works**: `===` short-circuits to `false` immediately when types differ, while `Object.is` provides exact same-value semantics for edge cases like `NaN` caching or signed zero math.

## Reliable Runtime Type Checking

`typeof` works cleanly for 6 of the 7 primitives plus functions, but trips on `null` and collapses all non-function objects (`[]`, `new Date()`, `new Map()`) into `"object"`:

::code-wrapper{language="javascript"}
```javascript
const getTag = (v) => Object.prototype.toString.call(v).slice(8, -1);

console.log(getTag(null));      // "Null"
console.log(getTag([1, 2]));    // "Array"
console.log(getTag(new Map())); // "Map"
```
::

For everyday checks, combine `v === null` for null, `Array.isArray(v)` for arrays, and `typeof v` for primitives.

## IEEE 754 Floats, Safe Integers & `BigInt`

Every JavaScript `number` is a 64-bit IEEE 754 binary float (1 sign bit, 11 exponent bits, 52 fraction bits). Two critical limits follow directly from hardware representation:

1. **Base-2 fractions cannot represent `0.1` or `0.2` exact decimals**, leaving tiny rounding residuals.
2. **Integers above `Number.MAX_SAFE_INTEGER` (`2^53 - 1`, or `9_007_199_254_740_991`) lose 1-unit resolution**, corrupting 64-bit database/Snowflake IDs.

**❌ Naive Beginner Snippet — Float Money Math & Unsafe 64-Bit IDs**

::code-wrapper{language="javascript"}
```javascript
console.log(0.1 + 0.2 === 0.3);                 // false (0.30000000000000004)
console.log(9007199254740992 === 9007199254740993); // true! silent ID collision
```
::

**✅ Pro Fix — Integer Minor Units for Money & `BigInt` for 64-Bit IDs**

::code-wrapper{language="javascript"}
```javascript
const totalCents = 10 + 20; // store & compute money as integer cents (30 -> $0.30)
const approxEq = (a, b) => Math.abs(a - b) < Number.EPSILON;

const tweetId = 9007199254740993n; // BigInt preserves arbitrary integer precision
console.log(tweetId + 1n);         // 9007199254740994n
```
::

**Why it works**: Integer cents stay inside exact 53-bit integer arithmetic, while `BigInt` (`n` suffix) allocates variable-length integer words so large IDs never round silently. Note that `BigInt` truncates division (`5n / 2n === 2n`) and throws a `TypeError` if mixed directly with `number` without explicit `BigInt(n)` or `Number(b)` conversion.

## 💡 Tips & Tricks

- **Readability**: Use numeric separators (`1_000_000`, `0xff_ff`, `0b1010_0001`) so large thresholds, timeouts, and bitmasks are scannable at a glance.
- **Idiom**: Default to `const` for 95% of bindings and switch to `let` only when reassignment is intentional—readers immediately know a `const` binding never points elsewhere later in the function.
- **Clarity**: Swap two `let` variables in one line without a temporary variable using array destructuring:

::code-wrapper{language="javascript"}
```javascript
let left = 'A', right = 'B';
[left, right] = [right, left];
```
::

- **Safety**: Validate parsed numbers with `Number.isFinite(n)`—it rejects `NaN`, `Infinity`, `-Infinity`, and non-number types in a single check without coercing strings.

## ⚠️ Edge Cases & Gotchas

- **`typeof` vs TDZ**: `typeof neverDeclared` safely returns `"undefined"`, *unless* a `let` or `const` with that name exists later in the same block—then `typeof` throws a `ReferenceError` inside the TDZ!

::code-wrapper{language="javascript"}
```javascript
console.log(typeof ghost); // "undefined"
// console.log(typeof later); // ReferenceError!
let later = 1;
```
::

- **`toFixed()` Binary Rounding & Return Type**: `(1.005).toFixed(2)` returns the **string** `"1.00"`, not `"1.01"`, because `1.005` in IEEE 754 binary is actually `1.0049999999999998934...`. Work in integer cents before formatting.
- **`JSON.stringify` Rejects `BigInt`**: Passing an object containing a `BigInt` to `JSON.stringify()` throws `TypeError: Do not know how to serialize a BigInt`. Serialize 64-bit IDs as strings over JSON APIs.
- **Shallow `Object.freeze()`**: `Object.freeze(obj)` makes top-level properties read-only, but nested objects inside it remain completely mutable unless recursively frozen.

## 🧠 Quick Quiz

What happens when `check()` runs?

::code-wrapper{language="javascript"}
```javascript
let status = 'ready';
function check() {
  console.log(status);
  if (true) {
    let status = 'busy';
  }
}
check();
```
::

<details>
<summary>Answer</summary>

Logs `'ready'` without error.

The inner `let status = 'busy'` is scoped strictly to the `if (true) { ... }` block, so its TDZ only exists inside those inner braces. At `console.log(status)`, JavaScript resolves `status` from the outer lexical scope (`'ready'`). However, if `let status = 'busy'` had been placed directly inside `check()` *below* `console.log(status)` (without the inner `{}` block), `console.log(status)` would throw a `ReferenceError` due to `check`'s block TDZ!

</details>
