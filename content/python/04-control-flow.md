---
title: "04 — Control Flow"
description: "`if`/`while`/`for`, loop `else`, structural pattern matching (`match`/`case`)."
section: "Foundations"
tags: ["control", "flow"]
---

# 04 — Control Flow

Control flow decides which instructions run next, and Python shapes it around **iteration protocols and structural patterns** rather than manual C-style index counters. Under the hood, every `for` loop drives an iterator object (`iter()` → `next()`), loops carry an optional `else` block that means *"no `break` occurred"*, and `match`/`case` destructures nested dicts, lists, and dataclasses in a single step. Mastering these constructs—and avoiding traps like mutating a list mid-loop or accidental `case` variable capture—makes your logic both compact and bug-free.

**Practice goal** · Write clean search, validation, and pattern-matching logic without off-by-one counters, flag variables, or empty-input bugs.

## Quick prediction

What does this print, and how could it bite an authorization check?

::code-wrapper{language="python"}
```python
print(all([]), any([]))
```
::

<details>
<summary>Check your reasoning</summary>

It prints `True False`. `all(iterable)` checks that *no element is falsy* (vacuous truth), so an empty list passes `all([]) == True`! Whenever business logic requires at least one approval, guard non-emptiness explicitly: `bool(approvals) and all(approvals)`.

</details>

## `if` / `elif` / `else` & Conditional Expressions

Python evaluates branches top-to-bottom and executes **only the first truthy branch**, so more specific conditions must always come before broader ones:

::code-wrapper{language="python"}
```python
def classify(score):
    if score >= 90: return "A"
    elif score >= 80: return "B"
    return "C"

print(classify(95), classify(82), classify(50))  # A B C
```
::

Python's inline conditional expression (`a if cond else b`) binds **looser** than arithmetic and string operators—parenthesize it whenever you embed it inside a larger expression:

::code-wrapper{language="python"}
```python
n = 0
print("count: " + ("none" if n == 0 else str(n)))  # 'count: none'
print("count: " + "none" if n == 0 else str(n))    # 'count: none' (by luck) vs '5' when n=5!
```
::

Without parentheses on line 3, `"count: " + "none"` is parsed together as the `True` branch, so when `n = 5` the `"count: "` prefix vanishes completely!

## `while` Loops

`while` re-checks its condition at the **top** of each pass, making `while True:` paired with an internal `break` (or a walrus expression) ideal when exit conditions appear mid-step:

::code-wrapper{language="python"}
```python
def collatz_steps(n):
    steps = 0
    while n > 1:
        n = n // 2 if n % 2 == 0 else 3 * n + 1
        steps += 1
    return steps

print(collatz_steps(27))  # 111
```
::

## `for` Loops: Iterating Objects, Not Indices

Python has no `for (int i = 0; i < n; i++)`. Instead, `for` iterates directly over any iterable, while `enumerate()` supplies indices and `range(start, stop, step)` yields numbers lazily in $O(1)$ memory:

::code-wrapper{language="python"}
```python
fruits = ["apple", "banana", "cherry"]
for idx, fruit in enumerate(fruits, start=1):
    print(f"{idx}. {fruit}")

print(list(range(10, 0, -3)))  # [10, 7, 4, 1] — negative step counts down
```
::

### Parallel Iteration with `zip(..., strict=True)`

`zip()` pairs elements across multiple iterables, but **by default it silently stops at the shortest input**! Pass `strict=True` (Python 3.10+) whenever unequal lengths indicate corrupted data:

❌ **Naive** (`"Linus"` is silently dropped with zero warning):

::code-wrapper{language="python"}
```python
names = ["Ada", "Grace", "Linus"]
scores = [98, 95]
print(list(zip(names, scores)))  # [('Ada', 98), ('Grace', 95)]
```
::

✅ **Pro** (`strict=True` catches length mismatches immediately):

::code-wrapper{language="python"}
```python
names = ["Ada", "Grace", "Linus"]
scores = [98, 95]
list(zip(names, scores, strict=True))  # ValueError: zip() argument 2 is shorter
```
::

If you actually want shorter iterables padded with defaults, use `itertools.zip_longest(names, scores, fillvalue=0)`.

## Loop `else`: Think "No-Break"

Both `for` and `while` accept an `else:` block that runs **if and only if the loop finished without hitting `break`**. It eliminates `found = False` boilerplate flags in search loops:

::code-wrapper{language="python"}
```python
def verify_prime(n):
    for d in range(2, int(n ** 0.5) + 1):
        if n % d == 0:
            return f"{n} = {d} * {n // d}"
            break
    else:
        return f"{n} has no factors in range"

print(verify_prime(15), "|", verify_prime(17))
```
::

Remember: if the iterable is **empty** (`for x in []:`), `break` never fires, so the `else:` block **still runs**!

## Mutating a List While Iterating Over It

Never add or remove items from a list while iterating over that exact list. Internally, Python's list iterator tracks a numeric position (`0, 1, 2...`); deleting index `1` shifts index `2` down into slot `1`, and the iterator steps right past it to `2`:

❌ **Naive** (the second `2` shifts left and escapes deletion!):

::code-wrapper{language="python"}
```python
nums = [1, 2, 2, 3]
for n in nums:
    if n == 2:
        nums.remove(n)
print(nums)  # [1, 2, 3] <- BUG!
```
::

✅ **Pro** (build a filtered list with a comprehension, or iterate over a slice copy `nums[:]`):

::code-wrapper{language="python"}
```python
nums = [1, 2, 2, 3]
nums = [n for n in nums if n != 2]
print(nums)  # [1, 3]
```
::

## Structural Pattern Matching: `match` / `case` (3.10+)

`match`/`case` goes far beyond a C `switch`—it matches data **shapes** (mappings, sequences, dataclasses, types) and binds inner fields in one declarative block:

::code-wrapper{language="python"}
```python
def handle_event(event):
    match event:
        case {"type": "click", "pos": [int(x), int(y)]}:
            return f"Clicked ({x}, {y})"
        case {"type": "resize", "w": w, "h": h} if w > 0 and h > 0:
            return f"Resized {w}x{h}"
        case {"type": "quit" | "exit"}:
            return "Shutting down"
        case _:
            return "Ignored"
```
::

Sequence patterns support `*rest` unpacking, and `@dataclass` instances match both positional and keyword fields automatically:

::code-wrapper{language="python"}
```python
from dataclasses import dataclass

@dataclass
class Point: x: int; y: int

def axis(pt):
    match pt:
        case Point(0, 0): return "origin"
        case Point(0, y): return f"y={y}"
        case Point(x, y) if x == y: return "diagonal"
        case _: return "other"
```
::

### The Infamous `match` Bare-Name Capture Trap

In a `case` pattern, **any bare variable name is a capture target (assignment), NEVER a value comparison**!

❌ **Naive** (`case OK:` does NOT compare against `200`—it matches *every* input and rebinds local `OK`!):

::code-wrapper{language="python"}
```python
OK = 200

def check(code):
    match code:
        case OK: return "success"  # matches 404 and sets OK = 404!

print(check(404))  # 'success' <- BUG!
```
::

✅ **Pro** (use **dotted names** like `Enum` or class constants, which `match` always compares by value):

::code-wrapper{language="python"}
```python
class Status:
    OK = 200

def check(code):
    match code:
        case Status.OK: return "success"  # dotted name -> compares == 200
        case _: return "error"

print(check(200), check(404))  # success error
```
::

## 💡 Tips & Tricks

- **Safety**: Pass `strict=True` to `zip(a, b, strict=True)` whenever paired sequences are supposed to have identical lengths.
- **Idiom**: Test container emptiness directly via truthiness (`if items:` / `if not items:`) rather than `if len(items) > 0:`.
- **Idiom**: Replace nested `if` statements inside loops or `match` arms with flat guard clauses (`if not valid: continue` or `case [x, y] if x < y:`).
- **Performance**: Prefer `any(x > 100 for x in data)` over manual `for` + `break` loops when checking predicates—`any()` and `all()` short-circuit immediately on the first decisive item.

## ⚠️ Edge Cases & Gotchas

- **Vacuous `all([])`**: `all([])` returns `True`! Never gate permissions or batch validations on `all(checks)` without ensuring `checks` is non-empty.
- **Empty descending `range`**: `range(5, 0)` yields **nothing** (`[]`) because the default step is `+1`. You must pass `range(5, 0, -1)` to count backward.
- **Bare names in `match`**: `case NOT_FOUND:` binds a variable named `NOT_FOUND` and makes every subsequent `case` a `SyntaxError` (unreachable). Always use `http.HTTPStatus.NOT_FOUND` (dotted attribute) or a guard (`case c if c == NOT_FOUND:`).
- **Dict `match` allows extra keys**: `case {"type": "click"}:` matches `{"type": "click", "extra": 99}`! Partial matching is intentional for JSON payloads; capture `**rest` and check `if not rest:` if you require exact keys.
- **Loop variable persistence**: Python has no block scope—after `for x in [10, 20]: pass`, `x` remains bound to `20` in the enclosing function (unless the iterable was empty, in which case reading `x` raises `UnboundLocalError`!).

## 🔍 Spot the Bug

A developer writes `find_negative` using `for ... else`. What does the first call print, and why?

::code-wrapper{language="python"}
```python
def find_negative(numbers):
    for n in numbers:
        if n < 0:
            return "found negative"
    else:
        return "verified positive"

print(find_negative([]))
print(find_negative([1, -2, 3]))
```
::

<details>
<summary>Answer</summary>

`find_negative([])` prints `"verified positive"` (and `find_negative([0])` would too, since `0` isn't negative!). An empty list executes zero iterations, so the loop exits normally without hitting `break` or `return`, running the `else` branch. Also note: because the loop body uses `return` instead of `break`, the `else:` wrapper is redundant—a plain `return` after the loop does the exact same thing, and an explicit `if not numbers:` guard should handle empty inputs upfront.

</details>
