---
title: "13 — Higher-Order Functions: Composition, Currying & Partial Application"
description: "map/filter/reduce, compose/pipe, curry, point-free, validators — the foundation of functional JS"
section: "Intermediate"
tags: ["higher", "order", "functions"]
---

# 13 — Higher-Order Functions: Composition, Currying & Partial Application

Because functions in JavaScript are first-class objects (`JSFunction` instances on the V8 heap), you can pass behavior into functions and return brand-new specialized functions on the fly. Any function that accepts a callback or returns a function is a **higher-order function (HOF)**—the engine behind `Array.prototype.map`, Express middleware, React hooks, and declarative validation pipelines. Mastering HOFs lets you snap small, single-purpose transformations together instead of tangling state inside deeply nested `for` loops.

**Practice goal** · Parse decimal strings while rejecting trailing junk.

## Quick prediction

What happens here, and why?

::code-wrapper{language="javascript"}
```javascript
console.log(["10", "10", "10"].map(parseInt))
```
::

<details>
<summary>Check your reasoning</summary>

Prints `[10, NaN, 2]`. `Array.prototype.map` passes three arguments `(element, index, array)` to its callback, and `parseInt(string, radix)` treats the array index (`0`, `1`, `2`) as the numeric base! Always pass an explicit unary wrapper: `.map(s => Number.parseInt(s, 10))`.

</details>

<details>
<summary>Compare your solution</summary>

::code-wrapper{language="javascript"}
```javascript
const parseId = s => /^[0-9]+$/.test(s) && Number.isSafeInteger(+s) ? +s : null;
```
::

`"12px"` fails the regex before coercion (unlike `parseInt("12px", 10)` which silently returns `12`). For IDs with meaningful leading zeros, keep the original string.

</details>

## Map, Filter, Reduce: The Functional Trinity

The three core array HOFs express data transformations cleanly without mutating the source array:

| Method | Shape | Guarantee |
| :--- | :--- | :--- |
| `arr.map(fn)` | `1 → 1` | Always returns a new array of the **exact same length**. |
| `arr.filter(pred)` | `1 → 0..1` | Keeps elements where `pred(item)` returns truthy; never mutates elements. |
| `arr.reduce(fn, init)` | `N → 1` | Folds `N` items into any single accumulator (number, object, `Map`, or array). |

::code-wrapper{language="javascript"}
```javascript
const nums = [1, 2, 3, 4];
const doubled = nums.map(x => x * 2);            // [2, 4, 6, 8]
const evens = nums.filter(x => x % 2 === 0);     // [2, 4]
const sum = nums.reduce((acc, x) => acc + x, 0); // 10
```
::

Chaining `.filter().map().reduce()` reads clearly, but every intermediate `.filter()` and `.map()` allocates a new heap array. On hot paths processing hundreds of thousands of records, fuse the pipeline into a single `reduce` (or ES2025 Iterator Helpers `nums.values().filter(...).map(...)` for zero-allocation lazy iteration):

::code-wrapper{language="javascript"}
```javascript
// Single-pass fold: zero intermediate arrays allocated
const sumEvenSquares = [1, 2, 3, 4, 5, 6].reduce(
  (acc, x) => (x % 2 === 0 ? acc + x * x : acc),
  0,
); // 56
```
::

## Function Composition: `compose` vs `pipe`

Composition wires unary functions head-to-tail so the output of one becomes the input of the next:

- **`compose(f, g, h)(x)`** evaluates **right-to-left**: `f(g(h(x)))` (mirrors mathematical notation $f \circ g \circ h$).
- **`pipe(f, g, h)(x)`** evaluates **left-to-right**: `h(g(f(x)))` (mirrors Unix pipes and reading order).

::code-wrapper{language="javascript"}
```javascript
const compose = (...fns) => x => fns.reduceRight((v, fn) => fn(v), x);
const pipe = (...fns) => x => fns.reduce((v, fn) => fn(v), x);

const square = x => x * x, inc = x => x + 1, double = x => x * 2;
console.log(compose(double, inc, square)(3)); // (3² + 1) * 2 = 20
console.log(pipe(square, inc, double)(3));    // (3² + 1) * 2 = 20
```
::

For async steps (API lookups, database transforms), reduce over a Promise chain so either sync or async functions compose seamlessly:

::code-wrapper{language="javascript"}
```javascript
const pipeAsync = (...fns) => x => fns.reduce(async (acc, fn) => fn(await acc), x);

await pipeAsync(async x => x + 1, x => x * 2)(5); // 12
```
::

## Currying and Partial Application

**Currying** converts an $n$-ary function `f(a, b, c)` into a chain of unary functions `f(a)(b)(c)`. **Partial application** pre-fills *some* arguments now and returns a function waiting for the rest.

::code-wrapper{language="javascript"}
```javascript
const curry = fn => function curried(...args) {
  return args.length >= fn.length
    ? fn.apply(this, args)
    : (...more) => curried.apply(this, [...args, ...more]);
};

const add = curry((a, b, c) => a + b + c);
console.log(add(1)(2)(3), add(1, 2)(3), add(1, 2, 3)); // 6 6 6
```
::

Currying shines when you put **configuration first and data last**, allowing effortless specialization:

::code-wrapper{language="javascript"}
```javascript
const log = curry((level, scope, msg) => `[${level}:${scope}] ${msg}`);
const authWarn = log("WARN", "auth");
console.log(authWarn("token expiring")); // "[WARN:auth] token expiring"
```
::

When you don't need multi-step currying, lightweight partial application needs just one line:

::code-wrapper{language="javascript"}
```javascript
const partial = (fn, ...preset) => (...rest) => fn(...preset, ...rest);
const addTax = partial((rate, price) => price * (1 + rate), 0.18);
console.log(addTax(100)); // 118
```
::

## Point-Free Style (Tacit Programming)

**Point-free** definitions compose functions without explicitly naming the data parameter (the "point"). Keep it simple—point-free improves clarity for clean pipelines, whereas over-abstracting binary combinators hurts readability and stack traces.

::code-wrapper{language="javascript"}
```javascript
const prop = key => obj => obj[key];
const filter = pred => arr => arr.filter(pred);
const map = fn => arr => arr.map(fn);

const getActiveNames = pipe(filter(prop("active")), map(prop("name")));
console.log(getActiveNames([{ name: "Ada", active: true }, { name: "Bob", active: false }])); // ["Ada"]
```
::

## Production Pattern: Composable Validator Pipeline

Small higher-order rules that return `string | null` compose cleanly into either **collect-all-errors** (`all`) for form UIs or **fail-fast** (`first`) for API guards:

::code-wrapper{language="javascript"}
```javascript
const required = v => (v == null || v === "" ? "required" : null);
const minLen = n => v => (v.length < n ? `min ${n} chars` : null);
const matches = re => v => (!re.test(v) ? "invalid format" : null);

const validateAll = (...rules) => v => rules.map(r => r(v)).filter(Boolean);
const validateFirst = (...rules) => v => rules.reduce((err, r) => err ?? r(v), null);
```
::

Snap rules together to create reusable domain validators with zero `if/else` spaghetti:

::code-wrapper{language="javascript"}
```javascript
const checkUsername = validateAll(required, minLen(3), matches(/^[a-z0-9_]+$/));
console.log(checkUsername("A!"));      // ["min 3 chars", "invalid format"]
console.log(checkUsername("ada_dev")); // []
```
::

## 💡 Tips & Tricks

- **Debug**: Insert a `tap` combinator into any `pipe` to log or inspect intermediate values without altering data flow.

::code-wrapper{language="javascript"}
```javascript
const tap = fn => x => (fn(x), x);
const result = pipe(x => x + 1, tap(v => console.debug("step1:", v)), x => x * 2)(4); // 10
```
::

- **Idiom**: Pass `Boolean` directly to `.filter(Boolean)` to strip all falsy values (`null`, `undefined`, `""`, `0`, `false`, `NaN`). If `0` or `""` are valid values, use `.filter(x => x != null)` instead!
- **Performance**: Prefer ES2025 lazy iterator helpers (`Iterator.from(bigList).filter(...).map(...).take(5).toArray()`) when you only need the first few matches—it stops evaluating immediately after 5 hits instead of scanning the entire array.
- **Safety**: Use ES2023 non-mutating counterparts (`toSorted`, `toReversed`, `toSpliced`, `with`) inside functional pipelines so shared input arrays are never mutated in place.

## ⚠️ Edge Cases & Gotchas

- **Empty `reduce` Crash**: Calling `[].reduce(fn)` *without* an initial value throws `TypeError: Reduce of empty array with no initial value`. Always supply the second argument!

::code-wrapper{language="javascript"}
```javascript
// [].reduce((a, b) => a + b);     // ❌ TypeError!
const safe = [].reduce((a, b) => a + b, 0); // ✅ 0
```
::

- **Currying Fails with Default & Rest Parameters**: `Function.prototype.length` only counts parameters **before** the first default value and completely ignores `...rest`. `curry` relying on `fn.length` will fire prematurely!

::code-wrapper{language="javascript"}
```javascript
console.log(((a, b = 1, c) => a + b + c).length); // 1 (not 3!)
console.log(((...nums) => nums).length);          // 0
```
::

- **Sparse Array Holes**: `.map()` and `.filter()` skip empty slots in sparse arrays (`[1, , 3].map(x => x * 2)` yields `[2, <1 empty item>, 6]`). Normalize unknown arrays with `Array.from(sparse)` first.
- **Extra Callback Arguments Leak**: Passing multi-argument functions like `parseInt`, `Math.max`, or `JSON.parse` raw to `.map(fn)` passes `(item, index, array)`, causing subtle bugs when `fn` interprets `index` as an optional parameter.

## 🧠 Quick Quiz

What does this code print, and why?

::code-wrapper{language="javascript"}
```javascript
const format = (str, prefix = "ID:") => `${prefix}${str}`;
console.log(["a", "b", "c"].map(format));
```
::

<details>
<summary>Answer</summary>

Prints `["0a", "1b", "2c"]` — **not** `["ID:a", "ID:b", "ID:c"]`!

`.map()` invokes `format(element, index, array)`. Because `index` (`0`, `1`, `2`) is not `undefined`, it overrides the default parameter `prefix = "ID:"` on every iteration! Wrap callbacks with an explicit unary arrow when the target function accepts optional arguments: `["a", "b", "c"].map(s => format(s))`.

</details>
