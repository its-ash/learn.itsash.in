---
title: "08 — Array Internals: Sparse Holes, Iteration Methods & Mutation Semantics"
description: "Holes vs undefined, mutation methods, reduce, typed arrays — avoid array pitfalls"
section: "Intermediate"
tags: ["arrays", "array", "methods"]
---

# 08 — Array Internals: Sparse Holes, Iteration Methods & Mutation Semantics

In V8, a dense array like `[1, 2, 3]` is stored as a contiguous C++ backing buffer (`PACKED_SMI_ELEMENTS`) with near-native CPU cache speed, whereas introducing a single missing slot (`[1, , 3]`) or deleting an element permanently downgrades it to a slower `HOLEY` representation or hash-table dictionary. Add the fact that legacy methods like `.sort()`, `.reverse()`, and `.splice()` mutate your caller's array in place while `.sort()` defaults to ASCII string ordering, and arrays become a minefield of subtle state bugs. A pro tracks two things on every array operation: **element kind density** (packed vs holey) and **copy vs in-place mutation**.

**Practice goal** · Sort prices numerically without changing the input array.

## Quick prediction

What happens here, and why?

::code-wrapper{language="javascript"}
```javascript
console.log([10, 2, 1].toSorted())
```
::

<details>
<summary>Check your reasoning</summary>

Prints `[1, 10, 2]`. Even the modern non-mutating `.toSorted()` method inherits JavaScript's default comparator, which coerces elements to UTF-16 strings (`"10" < "2"` because `"1"` comes before `"2"`). Always pass `(a, b) => a - b` for numbers.

</details>

<details>
<summary>Compare your solution</summary>

::code-wrapper{language="javascript"}
```javascript
const prices = [10, 2, 1];
console.log(prices.toSorted((a, b) => a - b), prices); // [1, 2, 10] [10, 2, 1]
```
::

`.toSorted((a, b) => a - b)` returns a new numerically sorted array while leaving `prices` untouched.

</details>

## Sparse Array Holes vs Explicit `undefined`

A **hole** is not `undefined` — it is the complete absence of an index property (`!(i in arr)`). Reading `arr[i]` returns `undefined` because the prototype lookup misses, yet iteration methods treat holes and `undefined` very differently:

| Operation | On `[1, , 3]` (Sparse Hole) | On `[1, undefined, 3]` (Dense) |
| :--- | :--- | :--- |
| `1 in arr` | `false` (no property slot) | `true` (slot exists) |
| `.map(x => 0)` | `[0, <1 empty item>, 0]` (skips callback!) | `[0, 0, 0]` (runs callback 3 times) |
| `.forEach()` / `.filter(() => true)` | Visits `1, 3` only (`[1, 3]`) | Visits all 3 (`[1, undefined, 3]`) |
| `[...arr]` / `Array.from(arr)` / `for...of` | `[1, undefined, 3]` (fills hole with `undefined`) | `[1, undefined, 3]` |

**❌ Naive Range Generator**: `Array(n)` allocates an empty length with `n` holes, so `.map()` never executes!

::code-wrapper{language="javascript"}
```javascript
console.log(Array(3).map((_, i) => i)); // [ <3 empty items> ] — callback ran 0 times!
```
::

**✅ Pro Fix**: Use `Array.from({ length: n }, mapFn)` to allocate and populate a packed array in one step.

::code-wrapper{language="javascript"}
```javascript
const range = Array.from({ length: 4 }, (_, i) => i * 10);
console.log(range); // [0, 10, 20, 30]
```
::

**Why**: `Array.from` reads `.length` and invokes the mapping callback for every index `0..n-1` directly, avoiding intermediate holey array allocation.

## Mutation vs Non-Mutation Methods (ES2023+)

Mutating shared arrays causes React/Vue reactivity bugs and race conditions across callers. Pair every classic mutator with its modern copying counterpart:

| In-Place Mutator (Modifies Receiver) | Copying Alternative (Returns New Array) | Notes |
| :--- | :--- | :--- |
| `arr.sort(cmp)` | `arr.toSorted(cmp)` | `.toSorted()` also converts holes to `undefined` |
| `arr.reverse()` | `arr.toReversed()` | Zero mutation of original reference |
| `arr.splice(i, del, ...items)` | `arr.toSpliced(i, del, ...items)` | `.splice()` returns *removed* items; `.toSpliced()` returns *updated* array |
| `arr[i] = val` | `arr.with(i, val)` | Supports negative indices (`arr.with(-1, 99)`) |
| `arr.push(x)` / `arr.unshift(x)` | `[...arr, x]` / `[x, ...arr]` | Note: `.unshift()` / `.shift()` are `O(n)` index shifts |

### Comparator Traps in `.sort()` / `.toSorted()`

**❌ Naive Boolean Comparator**: Returning a boolean from `.sort()` corrupts ordering because `true`/`false` coerce to `1`/`0` (never negative!).

::code-wrapper{language="javascript"}
```javascript
// ❌ Broken: (a, b) => a > b returns false (0 = "equal") when a < b!
const bad = [3, 1, 2].toSorted((a, b) => a > b);
```
::

**✅ Pro Multi-Key Comparator**: Return `< 0` (`a` first), `> 0` (`b` first), or `0` (tie, chainable via `||`).

::code-wrapper{language="javascript"}
```javascript
const users = [{ role: "user", age: 30 }, { role: "admin", age: 30 }, { role: "admin", age: 22 }];
const sorted = users.toSorted((a, b) => a.role.localeCompare(b.role) || a.age - b.age);
console.log(sorted[0]); // { role: "admin", age: 22 }
```
::

**Why**: V8 uses **TimSort** (guaranteed stable since ES2019), which relies on negative, zero, and positive numeric return values to maintain strict weak ordering.

## `reduce`, Single-Pass Folds & Array Flattening

Chaining `.filter().map()` allocates an intermediate array per stage. For hot paths or complex aggregations, `.flatMap()` or `.reduce()` folds data in a single pass:

::code-wrapper{language="javascript"}
```javascript
// flatMap filters (return []) and maps (return [val]) in one pass!
const raw = ["42", "bad", "7"];
const validNums = raw.flatMap((s) => Number.isFinite(+s) ? [+s] : []);
console.log(validNums); // [42, 7]
```
::

**❌ Naive `reduce` Without Initial Value**: Calling `.reduce()` on an empty dynamic array without a seed crashes at runtime.

::code-wrapper{language="javascript"}
```javascript
// [].reduce((sum, x) => sum + x); // TypeError: Reduce of empty array with no initial value
const total = [].reduce((sum, x) => sum + x, 0); // ✅ Safe: returns 0
```
::

## Array-Likes & Typed Arrays

DOM `NodeList`s and legacy `arguments` are **array-like** (indexed keys + `.length`, no `Array.prototype`), while **TypedArrays** (`Uint8Array`, `Float64Array`) provide fixed-length views over raw contiguous binary `ArrayBuffer` memory with zero boxing overhead:

::code-wrapper{language="javascript"}
```javascript
const arrayLike = { 0: "a", 1: "b", length: 2 };
console.log(Array.from(arrayLike)); // ["a", "b"] (Note: [...arrayLike] throws — not iterable!)

const bytes = new Uint8Array([255, 256, -1]); // Modular 8-bit wrap-around
console.log(bytes); // Uint8Array(3) [255, 0, 255] (use Uint8ClampedArray to clamp 0..255)
```
::

## 💡 Tips & Tricks

- **Safety**: Use `.includes(val)` instead of `.indexOf(val) !== -1` — `.includes()` uses `SameValueZero`, which finds `NaN` (`[NaN].includes(NaN) === true`), whereas `[NaN].indexOf(NaN)` returns `-1`!
- **Clarity**: Read from the tail with `.at(-1)` and search backward from the end without reversing via `.findLast()` and `.findLastIndex()` (ES2023):

::code-wrapper{language="javascript"}
```javascript
const logs = [{ ok: true }, { ok: false, id: 9 }, { ok: true }];
console.log(logs.findLast((x) => !x.ok)); // { ok: false, id: 9 }
```
::

- **Performance**: Never use `delete arr[i]` to remove an element — it leaves `arr.length` unchanged and punches a permanent hole (`HOLEY_ELEMENTS`). Use `arr.splice(i, 1)` or `arr.toSpliced(i, 1)`.
- **Performance**: Avoid `[...acc, item]` *inside* `.reduce()` (`arr.reduce((acc, x) => [...acc, x * 2], [])`) — copying the accumulator on every step turns an `O(n)` loop into `O(n²)` allocations! Mutate the local accumulator (`acc.push(...)`) instead.
- **Idiom**: Deduplicate primitive arrays cleanly in `O(n)` time with `[...new Set(items)]`.

## ⚠️ Edge Cases & Gotchas

- **Gotcha (`parseInt` Inside `.map(parseInt)`)**: `.map` passes `(element, index, array)` to its callback, and `parseInt(str, radix)` treats `index` as the numeric base!

::code-wrapper{language="javascript"}
```javascript
console.log(["10", "10", "10"].map(parseInt)); // [10, NaN, 2] (radixes 0, 1, 2!)
console.log(["10", "10", "10"].map(Number));   // [10, 10, 10] (unary Number takes 1 arg)
```
::

- **Gotcha (`Array(3).fill({})` Shares One Object Reference)**: `.fill(obj)` copies the exact same pointer into every slot, so mutating row `0` mutates every row!

::code-wrapper{language="javascript"}
```javascript
const badGrid = Array(2).fill([]);
badGrid[0].push("X");
console.log(badGrid[1]); // ["X"] — both rows point to the same array!
const safeGrid = Array.from({ length: 2 }, () => []); // Distinct array per slot
```
::

- **Gotcha (`TypedArray.prototype.sort` Is Numeric by Default!)**: Unlike `Array.prototype.sort` (which stringifies), `new Int32Array([10, 2, 1]).sort()` sorts **numerically** (`[1, 2, 10]`) out of the box.
- **Gotcha (`arr.length = 0` Truncates In Place)**: Setting `arr.length = 0` deletes every element on the shared reference itself, wiping out data for any other variable pointing to `arr`.
- **Gotcha (`.with()` Throws `RangeError` Out of Bounds)**: Unlike `arr[10] = 'x'` (which silently creates holes), `arr.with(10, 'x')` throws a `RangeError` if the index is outside `-arr.length .. arr.length - 1`.

## 🧠 Quick Quiz

What do these four lines output?

::code-wrapper{language="javascript"}
```javascript
const sparse = [1, , 3];
console.log(sparse.map((x) => x ?? 99));
console.log(sparse.toSorted());
console.log([NaN].indexOf(NaN), [NaN].includes(NaN));
console.log(["1", "7", "11"].map(parseInt));
```
::

<details>
<summary>Answer</summary>

::code-wrapper{language="javascript"}
```javascript
[ 1, <1 empty item>, 3 ]
[ 1, 3, undefined ]
-1 true
[ 1, NaN, 3 ]
```
::

1. **`sparse.map(...)`**: `.map` skips missing hole indices completely without invoking the callback, preserving the hole in the output.
2. **`sparse.toSorted()`**: ES2023 copying methods (`.toSorted()`, `.toReversed()`, `.toSpliced()`) explicitly materialize holes as `undefined`, and `.sort()`/`.toSorted()` always place `undefined` at the end.
3. **`indexOf` vs `includes`**: `indexOf` uses `===` (`NaN === NaN` is `false` → `-1`), while `includes` uses `SameValueZero` (`true`).
4. **`.map(parseInt)`**: Evaluates `parseInt("1", 0)` → `1`, `parseInt("7", 1)` → `NaN` (radix 1 is invalid), and `parseInt("11", 2)` → `3` (`11` in binary).

</details>
