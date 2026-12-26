---
title: "04 — Control Flow Internals: Truthiness, Switch Fall-Through & Loop Optimizations"
description: "Truthiness, switch fall-through, finally trap, retry backoff — write correct conditionals and loops"
section: "Foundations"
tags: ["control", "flow"]
---

# 04 — Control Flow Internals: Truthiness, Switch Fall-Through & Loop Optimizations

Control flow decides which paths execute, how collections are traversed, and whether failures recover cleanly or leak half-finished state. In JavaScript, bugs in conditionals and loops rarely come from syntax—they come from truthiness discarding valid `0`s, `switch` cases falling through silently, `for...in` walking inherited prototype keys, or a `return` inside `finally` swallowing a critical exception. Pros picture control flow as **explicit state transitions**: narrow conditions cleanly at the top with guard clauses, pick the exact iteration protocol for the data structure, and keep `finally` strictly for side-effect cleanup.

**Practice goal** · Keep `0` and `false` while filtering out only `null` and `undefined`.

## Quick prediction

What happens here, and why?

::code-wrapper{language="javascript"}
```javascript
for (const id of [0, null, 2]) if (id != null) console.log(id)
```
::

<details>
<summary>Check your reasoning</summary>

Logs `0` and `2`. Checking `if (id)` would accidentally discard user/item ID `0` because `0` is falsy, whereas `id != null` rejects only `null` and `undefined`.

</details>

<details>
<summary>Compare your solution</summary>

::code-wrapper{language="javascript"}
```javascript
const clean = [0, null, false, undefined].filter((v) => v != null);
console.log(clean); // [0, false]
```
::

Both `0` and `false` survive intact—unlike `.filter(Boolean)`, which strips every falsy value (`0`, `false`, `""`, `NaN`, `null`, `undefined`).

</details>

## Truthiness & Guard Clauses

Every `if (...)`, `while (...)`, and ternary condition passes its expression through the internal `ToBoolean` operation. Only 8 values are falsy (`false`, `0`, `-0`, `0n`, `""`, `null`, `undefined`, `NaN`); **every object, including `[]`, `{}`, and `new Boolean(false)`, is truthy**:

::code-wrapper{language="javascript"}
```javascript
if ([]) console.log('empty array is truthy!');     // runs!
if ('false') console.log('non-empty string runs'); // runs!
```
::

Instead of nesting 4 levels of `if / else`, pros flatten functions with **early-return guard clauses** so the happy path stays unindented:

::code-wrapper{language="javascript"}
```javascript
function chargeOrder(order) {
  if (!order?.items?.length) return { ok: false, reason: 'empty_cart' };
  if (order.totalCents <= 0) return { ok: false, reason: 'invalid_total' };
  return processPayment(order);
}
```
::

## `switch` Fall-Through vs `O(1)` Dispatch Tables

`switch` compares its expression against each `case` using **strict equality (`===`)**, but its C heritage carries a sharp hazard: once a case matches, execution **falls straight through subsequent cases** until it hits `break`, `return`, or `throw`.

**❌ Naive Beginner Snippet — Missing `break` Causing Silent Fall-Through**

::code-wrapper{language="javascript"}
```javascript
function labelStatus(code) {
  let label = 'Unknown';
  switch (code) {
    case 200: label = 'OK';        // missing break! falls into case 500
    case 500: label = 'Server Error'; break;
  }
  return label;
}
console.log(labelStatus(200)); // "Server Error"
```
::

**✅ Pro Fix — Frozen Object / `Map` Lookup Table**

::code-wrapper{language="javascript"}
```javascript
const STATUS_LABELS = Object.freeze({
  200: 'OK',
  201: 'Created',
  404: 'Not Found',
  500: 'Server Error',
});
const labelStatus = (code) => STATUS_LABELS[code] ?? 'Unknown';
```
::

**Why it works**: Object and `Map` lookups give direct `O(1)` key dispatch, cannot fall through by mistake, and double as inspectable data structures. Reserve `switch` for intentionally stacked cases (e.g., `case 'Sat': case 'Sun': return 'weekend';`) and always return directly from each branch.

## Choosing the Right Loop: `for`, `for...of`, and `for...in`

JavaScript's loop constructs target fundamentally different protocols:

| Loop Construct | Iterates Over | Supports `break` / `await`? | Best Use Case |
|----------------|---------------|-----------------------------|---------------|
| `for (let i = 0; ...)` | Numeric indices | Yes | Hot numeric/array loops, backwards traversal, stride > 1. |
| `for (const v of iter)` | `[Symbol.iterator]` **values** | Yes | Arrays, strings (full Unicode code points!), `Map`, `Set`, generators. |
| `for (const k of Object.keys(o))` | Own enumerable string keys | Yes | Iterating plain objects safely without prototype leakage. |
| `for (const k in obj)` | **All** enumerable string keys + prototype chain | Yes | Legacy object inspection only (must guard with `Object.hasOwn`). |

**❌ Naive Beginner Snippet — `for...in` on an Array or Unfiltered Object**

::code-wrapper{language="javascript"}
```javascript
const scores = [10, 20];
for (const i in scores) {
  console.log(i + 1); // "01", "11"! i is a STRING key, plus prototype keys leak in
}
```
::

**✅ Pro Fix — `for...of` (with `.entries()` When Index Is Needed)**

::code-wrapper{language="javascript"}
```javascript
const scores = [10, 20];
for (const [i, score] of scores.entries()) {
  console.log(i + 1, score); // 1 10, then 2 20 — real numbers, zero prototype pollution
}
```
::

**Why it works**: `for...in` walks enumerable property names (always strings) up the entire prototype chain, whereas `for...of` invokes the Array iterator directly, which V8 optimizes heavily without touching inherited keys.

## `try` / `catch` / `finally` & the `finally` Override Trap

A `finally` block is guaranteed to execute before control leaves the `try`/`catch` region—even if `try` or `catch` executes a `return`, `break`, `continue`, or `throw`. That guarantee creates a critical rule: **never `return` or unguardedly `throw` inside `finally`**, because doing so silently discards the pending return value or exception!

**❌ Naive Beginner Snippet — `return` in `finally` Swallowing an Exception**

::code-wrapper{language="javascript"}
```javascript
function parseConfig(raw) {
  try {
    return JSON.parse(raw); // throws SyntaxError on bad JSON
  } finally {
    return {}; // BUG: cancels the SyntaxError and returns {}!
  }
}
```
::

**✅ Pro Fix — Keep `finally` Strictly for Cleanup Side Effects**

::code-wrapper{language="javascript"}
```javascript
async function fetchWithSpinner(url, ui) {
  ui.loading = true;
  try {
    const res = await fetch(url);
    return await res.json();
  } finally {
    ui.loading = false; // side-effect cleanup only; errors and returns propagate intact
  }
}
```
::

**Why it works**: In the ECMAScript completion-record model, a normal completion of `finally` restores the saved abrupt completion (`return` or `throw`) from `try`/`catch`, whereas an abrupt completion (`return`/`throw`) inside `finally` replaces it completely.

## Production Pattern: Retry Loop with Exponential Backoff & Jitter

Real network calls fail transiently. Combining a bounded `for` loop, `try`/`catch`, and exponential backoff with random jitter prevents retry storms ("thundering herds") from knocking over recovering servers:

::code-wrapper{language="javascript"}
```javascript
async function retry(fn, maxAttempts = 4, baseMs = 200) {
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      return await fn(attempt);
    } catch (err) {
      if (attempt === maxAttempts) throw err;
      const backoff = baseMs * 2 ** (attempt - 1);
      const jitter = backoff * (0.8 + Math.random() * 0.4); // +/- 20% spread
      await new Promise((r) => setTimeout(r, jitter));
    }
  }
}
```
::

## 💡 Tips & Tricks

- **Async Safety**: Never use `arr.forEach(async (x) => ...)` when order or completion matters—`forEach` fires every async callback without awaiting its returned Promise! Use `for (const x of arr) { await work(x); }` for sequential execution or `await Promise.all(arr.map(work))` for concurrency.
- **Clarity**: Exit nested search loops cleanly by extracting a small helper function and using `return`, or use a labeled `break outer;`:

::code-wrapper{language="javascript"}
```javascript
outer: for (const row of grid) {
  for (const cell of row) if (cell === target) break outer;
}
```
::

- **Idiom**: Omit the catch parameter (`catch { ... }`, ES2019+) when falling back cleanly and you genuinely do not inspect the error object, signaling intent to both readers and linters.
- **Security**: Use a `Map` (or `Object.hasOwn(handlers, action)`) before invoking a dynamic dispatch table from user input—otherwise an action string of `"toString"` or `"constructor"` resolves to `Object.prototype` methods!

::code-wrapper{language="javascript"}
```javascript
const run = (op, x) => (Object.hasOwn(OPS, op) ? OPS[op](x) : null);
```
::

## ⚠️ Edge Cases & Gotchas

- **Lexical Declarations Inside `switch` Share One Block**: All `case` clauses live inside a single `switch { ... }` block, so declaring `const x` in two cases throws a `SyntaxError: Identifier 'x' has already been declared`. Wrap case bodies that declare variables in `{ ... }` braces:

::code-wrapper{language="javascript"}
```javascript
switch (type) {
  case 'a': { const msg = 'alpha'; break; }
  case 'b': { const msg = 'beta'; break; } // safe: separate block scopes
}
```
::

- **`continue` Inside `while` Loops**: In a `for` loop, `continue` still runs the header increment (`i++`). In a `while (i < n)` loop, placing `continue` *before* `i++` creates an instant infinite loop!
- **Mutating an Array During `for...of`**: Calling `.splice()` or `.shift()` on the same array you are iterating over shifts upcoming elements backward, causing the iterator to skip the element immediately following the removed item. Filter into a new array or iterate backward from `arr.length - 1` down to `0`.
- **`for...of` Splits Astral Emoji Cleanly, Classic `for` Splits Surrogates**: Iterating `'🚀a'` with `for (let i = 0; i < s.length; i++)` yields two broken UTF-16 halves for `'🚀'`, whereas `for (const ch of '🚀a')` yields `'🚀'` then `'a'`.

## 🧠 Quick Quiz

What does `run()` log and return?

::code-wrapper{language="javascript"}
```javascript
function run() {
  const out = [];
  for (let i = 0; i < 3; i++) {
    try {
      if (i === 1) continue;
      out.push(`try:${i}`);
    } finally {
      out.push(`fin:${i}`);
    }
  }
  return out;
}
```
::

<details>
<summary>Answer</summary>

Returns `['try:0', 'fin:0', 'fin:1', 'try:2', 'fin:2']`.

Even when `i === 1` triggers `continue` (skipping `out.push('try:1')`), the `finally` block **always executes** before control jumps to the next loop iteration, pushing `'fin:1'`. `finally` intercepts every exit from `try`—including `return`, `throw`, `break`, and `continue`.

</details>
