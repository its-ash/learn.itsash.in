---
title: "03 — Operator Semantics, Coercion Traps & Short-Circuit Evaluation"
description: "Coercion algorithm, bitwise 32-bit, short-circuit evaluation — master the rules that govern every expression"
section: "Foundations"
tags: ["operators", "expressions"]
---

# 03 — Operator Semantics, Coercion Traps & Short-Circuit Evaluation

Every expression in JavaScript is governed by strict operator precedence, associativity, and type-conversion rules that run before a value is ever assigned or returned. When you know these mechanics cold, expressions like short-circuit guards, nullish fallbacks, and bitmasks become surgical tools—and when you do not, `+` unexpectedly concatenates strings, `%` returns negative array indices, and overzealous `?.` chains hide broken API contracts. Picture every operator as a **tiny typed state machine**: check precedence first, note which operand types trigger coercion, and remember whether the operator returns a boolean or one of the original operand values.

**Practice goal** · Group both possible exponentiation orders explicitly so precedence is unmistakable.

## Quick prediction

What happens here, and why?

::code-wrapper{language="javascript"}
```javascript
console.log(2 ** 3 ** 2)
```
::

<details>
<summary>Check your reasoning</summary>

Prints `512`, not `64`. Unlike `+`, `-`, `*`, and `/`, exponentiation (`**`) is **right-associative**, so JavaScript evaluates `2 ** (3 ** 2)` = `2 ** 9` = `512`.

</details>

<details>
<summary>Compare your solution</summary>

::code-wrapper{language="javascript"}
```javascript
console.log((2 ** 3) ** 2, 2 ** (3 ** 2)) // 64 512
```
::

Explicit parentheses document your mathematical intent and also prevent syntax errors with unary minus (`(-2) ** 2` is `4`, whereas bare `-2 ** 2` is a `SyntaxError`).

</details>

## The `+` Overload & Equality Coercion Rules

Binary `+` is dual-purpose: if either operand (after `ToPrimitive` unboxing) is a **string**, `+` concatenates strings; otherwise, it converts both sides to numbers (`ToNumber`) and adds them left-to-right:

::code-wrapper{language="javascript"}
```javascript
console.log(1 + 2 + '3'); // "33"  — (1 + 2) is 3, then 3 + "3" -> "33"
console.log('1' + 2 + 3); // "123" — "1" + 2 is "12", then "12" + 3 -> "123"
console.log(1 + null, 1 + undefined); // 1 NaN (null -> 0, undefined -> NaN)
```
::

With comparison operators, loose `==` coerces mixed types toward numbers (except `null == undefined`, which equals only each other), whereas strict `===` compares type and value without conversion.

**❌ Naive Beginner Snippet — Loose `==` Matching Unintended Falsy Values**

::code-wrapper{language="javascript"}
```javascript
function isBlankInput(val) {
  return val == ''; // BUG: returns true for 0, false, and [] too!
}
console.log(isBlankInput(0)); // true — wipes out a user's valid 0 input
```
::

**✅ Pro Fix — Strict `===` (and Scoped `== null` Only When Intentional)**

::code-wrapper{language="javascript"}
```javascript
const isBlankInput = (val) => val === '';
const isMissing = (val) => val == null; // idiomatic shorthand for val === null || val === undefined

console.log(isBlankInput(0), isMissing(0), isMissing(undefined)); // false false true
```
::

**Why it works**: `===` rejects cross-type comparisons immediately, while `val == null` leverages the specification's dedicated nullish rule without ever matching `0`, `false`, or `""`.

## Arithmetic: Remainder (`%`) vs Modulo & Integer Division

In JavaScript, `%` computes **remainder** (keeping the sign of the *dividend*), not mathematical **modulo** (which keeps the sign of the *divisor*). Indexing backwards into a circular array with `%` yields `-1` instead of wrapping to the end!

**❌ Naive Beginner Snippet — Negative Remainder Breaking Circular Indexing**

::code-wrapper{language="javascript"}
```javascript
const days = ['Sun', 'Mon', 'Tue'];
const prevIndex = (-1) % days.length; // -1! days[-1] is undefined
```
::

**✅ Pro Fix — True Positive Modulo Helper**

::code-wrapper{language="javascript"}
```javascript
const mod = (n, m) => ((n % m) + m) % m;
const days = ['Sun', 'Mon', 'Tue'];
console.log(days[mod(-1, days.length)]); // "Tue" (index 2)
```
::

**Why it works**: Adding `m` shifts negative remainders into positive range, and the outer `% m` keeps already-positive remainders inside `[0, m - 1]`.

For integer division (since JS has no `//` operator), choose rounding direction deliberately—they diverge on negative numbers:

::code-wrapper{language="javascript"}
```javascript
console.log(Math.trunc(-7 / 3)); // -2 (truncates toward zero, like C/Go/Rust)
console.log(Math.floor(-7 / 3)); // -3 (rounds toward -Infinity, like Python //)
```
::

## Bitwise Operators & the 32-Bit Truncation Trap

Bitwise operators (`&`, `|`, `^`, `~`, `<<`, `>>`, `>>>`) temporarily convert 64-bit IEEE 754 floats into **32-bit signed two's-complement integers** (`ToInt32`), discarding the upper 21 bits of safe integer precision! Only `>>>` produces an *unsigned* 32-bit integer (`ToUint32`).

| Pattern | Result | When Pros Use It (and When Not To) |
|---------|--------|------------------------------------|
| `flags \| WRITE` | Sets bit | Fast compact permission bitmasks (`READ = 1`, `WRITE = 2`, `EXEC = 4`). |
| `(flags & WRITE) !== 0` | Checks bit | Constant-time flag check. |
| `flags & ~WRITE` | Clears bit | Removes a single flag cleanly. |
| `-1 >>> 0` | `4294967295` | Converts signed 32-bit pattern to unsigned `uint32`. |
| `bigNum \| 0` | **Overflows above `2^31 - 1`** | **Avoid** for general float truncation—use `Math.trunc(bigNum)` instead! |

::code-wrapper{language="javascript"}
```javascript
console.log(3_000_000_000 | 0);     // -1294967296 (32-bit signed overflow!)
console.log(Math.trunc(3_000_000_000.9)); // 3000000000 (preserves 53-bit range)
```
::

## Short-Circuit Logical Operators (`&&`, `||`, `??`)

`&&`, `||`, and `??` do **not** coerce their result to a boolean—they evaluate left-to-right, stop as soon as the outcome is decided, and return **the deciding operand value itself**:

| Operator | Stops & Returns Left When... | Otherwise Evaluates & Returns Right |
|----------|------------------------------|-------------------------------------|
| `a && b` | `a` is **falsy** | `a` is truthy |
| `a \|\| b` | `a` is **truthy** | `a` is falsy (replaces `0`, `""`, `false`!) |
| `a ?? b` | `a` is **not** `null`/`undefined` | `a` is `null` or `undefined` |

::code-wrapper{language="javascript"}
```javascript
const retries = 0;
console.log(retries || 3); // 3 — BUG: overrides explicit 0 retries
console.log(retries ?? 3); // 0 — preserves 0, only defaults null/undefined
```
::

Logical assignment operators (`??=`, `||=`, `&&=`) also short-circuit—they skip the assignment (and any setter side effects) completely if the left side already satisfies the condition:

::code-wrapper{language="javascript"}
```javascript
const cache = { count: 0 };
cache.count ??= computeExpensiveDefault(); // skipped! 0 is non-nullish
```
::

Note that JavaScript forbids mixing `??` directly with `&&` or `||` without parentheses (`(a && b) ?? c`) to prevent ambiguous precedence bugs.

## Optional Chaining (`?.`): Genuinely Optional Data vs Bug Masking

Optional chaining (`obj?.prop`, `arr?.[i]`, `fn?.()`) short-circuits the entire chain to `undefined` if the reference before `?.` is `null` or `undefined`. Used on genuinely optional fields, it eliminates repetitive guards—but blanketing mandatory API responses in `?.` swallows broken contracts silently.

**❌ Naive Beginner Snippet — Blanket `?.` Swallowing Server Failures**

::code-wrapper{language="javascript"}
```javascript
async function getUserEmail(id) {
  const res = await fetch(`/api/users/${id}`);
  const body = await res.json();
  return body?.data?.user?.email; // returns undefined on 500 or schema drift!
}
```
::

**✅ Pro Fix — Fail Fast on Required Contracts, Use `?.` Only on Optional Fields**

::code-wrapper{language="javascript"}
```javascript
async function getUserEmail(id) {
  const res = await fetch(`/api/users/${id}`);
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const { user } = await res.json(); // required contract: let missing shape fail loudly
  return user.profile?.recoveryEmail ?? user.email; // profile is genuinely optional
}
```
::

**Why it works**: Validating required boundaries throws immediately at the source of failure instead of passing a silent `undefined` five layers deeper into your UI or database writer.

## 💡 Tips & Tricks

- **Clarity**: Prefer `Boolean(value)` (or `!!value`) when an API explicitly expects `true`/`false`—for example, avoid leaking `0` into JSX rendering (`count > 0 && <Badge />` instead of `count && <Badge />`).
- **Idiom**: Use `??=` to lazily initialize map or object buckets in one clean expression:

::code-wrapper{language="javascript"}
```javascript
const groups = {};
(groups[item.category] ??= []).push(item);
```
::

- **Safety**: Prefer `Number(str)` or `Number.parseInt(str, 10)` over unary `+str` when parsing user strings, and note that `Number("")` and `+"   "` evaluate to `0`—trim and check non-empty strings before converting!
- **Readability**: Limit nested ternaries (`a ? b : c ? d : e`) to clean, vertically aligned value mappings; use `if`/`else` statements whenever branches trigger side effects.

## ⚠️ Edge Cases & Gotchas

- **Relational `<` and `>` Coerce `null` to `0`**: Even though `null == 0` is `false`, relational operators invoke `ToNumber(null) -> 0`, creating a famous paradox:

::code-wrapper{language="javascript"}
```javascript
console.log(null > 0, null == 0, null >= 0); // false, false, TRUE!
```
::

- **Pre- vs Post-Increment Return Value**: `x++` increments `x` *after* returning the old value, whereas `++x` returns the incremented value. Avoid embedding `x++` inside complex expressions (`arr[i++] = i`).
- **`NaN` Poisons Every Arithmetic & Comparison Operation**: Any math with `NaN` returns `NaN` (even `NaN * 0` is `NaN`, though `NaN ** 0 === 1`), and `<`, `>`, `<=`, `>=` against `NaN` all evaluate to `false`.
- **Short-Circuit Scope of `?.`**: In `a?.b.c`, if `a` is `null`, the whole chain safely returns `undefined` without evaluating `.c`. However, if `a` is `{}` (non-nullish) and `a.b` is `undefined`, reading `.c` throws a `TypeError` because `?.` only guarded `a`!

::code-wrapper{language="javascript"}
```javascript
const a = {};
// console.log(a?.b.c); // TypeError: Cannot read properties of undefined (reading 'c')
console.log(a?.b?.c);   // undefined
```
::

## 🧠 Quick Quiz

What do these four lines log?

::code-wrapper{language="javascript"}
```javascript
console.log([] + []);
console.log(0 || '' || null);
console.log(0 ?? '' ?? 'fallback');
console.log(-5 % 3);
```
::

<details>
<summary>Answer</summary>

1. `""` (empty string) — `+` unboxes both arrays via `[].toString()` into `""` and concatenates `"" + ""`.
2. `null` — `||` returns the first truthy operand, or the **last** operand (`null`) when all operands are falsy.
3. `0` — `??` only skips `null` and `undefined`; `0` is non-nullish, so evaluation stops immediately at `0`.
4. `-2` — `%` is remainder in JavaScript, so the result takes the negative sign of the dividend (`-5`).

</details>
