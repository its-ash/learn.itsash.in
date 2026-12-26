---
title: "02 — Variables & Data Types"
description: "Dynamic typing, `int`/`float`/`bool`/`str`/`None`, duck typing."
section: "Foundations"
tags: ["variables", "data", "types"]
---

# 02 — Variables & Data Types

In C or Rust, a variable is a fixed-size box in memory that holds a value. In Python, **variables are just sticky-note labels attached to heap-allocated objects**. Assignment (`=`) never copies data—it simply attaches a label to an existing object. Mastering this single mental model eliminates entire classes of aliasing bugs, float-rounding surprises, and accidental truthiness traps in production code.

**Practice goal** · Mutate one collection without accidentally corrupting another variable pointing to the same object.

## Quick prediction

What does this print, and why?

::code-wrapper{language="python"}
```python
a = b = []; a.append(1); print(b)
```
::

<details>
<summary>Check your reasoning</summary>

It prints `[1]`. `[]` creates **one** list object in memory, and chained assignment (`a = b = ...`) attaches both labels `a` and `b` to that exact same list. Use `a, b = [], []` when you want two independent lists.

</details>

## Names Are Labels, Not Boxes

Attaching a second name to a mutable object (`list`, `dict`, `set`) creates an **alias**—mutating through either name affects both:

::code-wrapper{language="python"}
```python
a = [1, 2, 3]
b = a            # b points to the SAME list object (no copy!)
b.append(4)
print(a, a is b) # [1, 2, 3, 4] True
```
::

With **immutable** types (`int`, `float`, `str`, `tuple`, `bool`), objects cannot be altered in place. Operations like `y += 1` allocate a brand-new `int` object and move the `y` label to it, leaving `x` untouched:

::code-wrapper{language="python"}
```python
x = 10
y = x
y += 1           # rebinds y to a new int(11); int(10) never changed
print(x, y)      # 10 11
```
::

Compare `+=` on a mutable `list` versus an immutable `tuple`—identical syntax, completely different aliasing behavior:

::code-wrapper{language="python"}
```python
lst = [1]; alias_l = lst; alias_l += [2]
tup = (1,); alias_t = tup; alias_t += (2,)
print(lst, tup)  # [1, 2] (mutated in place) vs (1,) (rebound to new tuple)
```
::

## Dynamic Yet Strong Typing

Types live on **objects**, not on variable names, so any name can be rebound to an object of a different type. At the same time, Python is **strongly typed**—unlike JavaScript, it refuses to silently coerce mismatched types on `+`:

::code-wrapper{language="python"}
```python
print(int("3") + 3, "3" + str(3))  # 6 '33' — explicit conversion works
print("3" * 3)                     # '333'  — sequence repetition is explicit
print("3" + 3)                     # TypeError: can only concatenate str to str
```
::

## Built-in Scalar Types & Their Quirks

### `int` — Arbitrary Precision (Zero Overflow)

CPython automatically expands integers from machine words into multi-word byte arrays, so integer math never silently wraps around or overflows:

::code-wrapper{language="python"}
```python
print(2 ** 100)       # 1267650600228229401496703205376 (exact!)
print(1_000_000 + 1)  # 1000001 (underscores improve readability)
```
::

### `float` — IEEE-754 Binary Approximation

Standard floats are 64-bit binary fractions (~15–17 significant decimal digits). Because `0.1` has no finite base-2 representation, naive `==` comparisons fail:

::code-wrapper{language="python"}
```python
import math
from decimal import Decimal

print(0.1 + 0.2, 0.1 + 0.2 == 0.3)          # 0.30000000000000004 False
print(math.isclose(0.1 + 0.2, 0.3))         # True — pro float comparison
print(Decimal("0.1") + Decimal("0.2"))      # 0.3  — exact base-10 math for money
```
::

Always pass a **string** (`Decimal("0.1")`), never a float (`Decimal(0.1)`), or you copy the float's binary rounding error straight into `Decimal`.

Two more float traps every pro memorizes—**banker's rounding** (halfway ties round to the nearest *even* digit) and **`NaN` reflexivity**:

::code-wrapper{language="python"}
```python
import math
print(round(0.5), round(1.5), round(2.5))  # 0 2 2 (ties round to even!)

nan = float("nan")
print(nan == nan, math.isnan(nan))         # False True (never test NaN with ==)
```
::

### `bool` — A Subclass of `int`

For historical reasons, `bool` inherits directly from `int` where `True == 1` and `False == 0`. That makes `sum(flags)` convenient for counting `True` items, but causes surprising dict collisions and validation leaks:

::code-wrapper{language="python"}
```python
print(isinstance(True, int), True + True)  # True 2
print({1: "one", True: "true"})            # {1: 'true'} — same hash & equality!
```
::

❌ **Naive** (`isinstance(n, int)` accidentally accepts `True` and `False`):

::code-wrapper{language="python"}
```python
def set_retries(n):
    if not isinstance(n, int): raise TypeError("int expected")
    return n  # set_retries(True) silently returns True!
```
::

✅ **Pro** (explicitly reject `bool` when validating integers):

::code-wrapper{language="python"}
```python
def set_retries(n):
    if isinstance(n, bool) or not isinstance(n, int):
        raise TypeError(f"int expected, got {type(n).__name__}")
    return n
```
::

### `None` — The Explicit Absence Singleton

There is exactly one `None` object per Python process. Always test for it with `is None` / `is not None`—never truthiness (`if not val:`), which falsely rejects valid `0`, `""`, or `False` configs:

::code-wrapper{language="python"}
```python
config = {"timeout": 0}
timeout = config.get("timeout")

print(not timeout)        # True  <- BUG: treats 0s timeout as missing!
print(timeout is None)    # False <- PRO: distinguishes 0 from missing None
```
::

## `is` vs `==` and `isinstance()` vs `type()`

- **`==`** compares **values** (calls `__eq__`).
- **`is`** compares **object memory identity** (`id(a) == id(b)`).

CPython interns small integers (`-5` through `256`) and some short identifier strings as a memory optimization, making `is` appear to work by sheer luck before breaking on `257`:

::code-wrapper{language="python"}
```python
a, b = int("256"), int("256")
c, d = int("257"), int("257")
print(a is b, c is d, c == d)  # True False True — ALWAYS use == for values!
```
::

For type checks, prefer `isinstance(x, A | B)` (which respects inheritance) over `type(x) is A`:

::code-wrapper{language="python"}
```python
class Animal: pass
class Dog(Animal): pass

print(type(Dog()) is Animal, isinstance(Dog(), Animal))  # False True
```
::

## Duck Typing & EAFP

Idiomatic Python cares about **what an object can do** (duck typing) rather than its class tree, and prefers **EAFP** (*Easier to Ask Forgiveness than Permission*) over race-prone pre-checks (*LBYL*):

::code-wrapper{language="python"}
```python
raw = {"port": "8080"}

try:
    port = int(raw["port"])
except (KeyError, ValueError):
    port = 80
```
::

## Truthiness & Type Conversion Rules

In boolean contexts (`if x:`, `while x:`), only **zeros, empty containers, `None`, and `False`** are falsy: `False`, `None`, `0`, `0.0`, `0j`, `""`, `()`, `[]`, `{}`, `set()`, `range(0)`. **Everything else is truthy**—including non-empty strings that *say* false or zero:

::code-wrapper{language="python"}
```python
print(bool("False"), bool("0"), bool(" "), bool([0]))  # True True True True
print(int("  42\n"), int(-3.9), int("ff", 16))         # 42 -3 255
```
::

## Naming Conventions & Built-in Shadowing

| Style | Used For | Notes |
|---|---|---|
| `snake_case` | Variables, functions, modules | Standard PEP 8 style (`user_count`). |
| `PascalCase` | Classes & type aliases | `HttpClient`, `UserId`. |
| `UPPER_SNAKE_CASE` | Module-level constants | Convention only—Python does not freeze reassignment. |
| `_single_leading` | Internal helper / private hint | Skipped by `from mod import *`. |
| `__double_leading` | Class attribute name-mangling | Rewritten to `_ClassName__attr` (Chapter 12). |

Never use built-in names (`list`, `dict`, `str`, `id`, `type`, `sum`) as variable names, or you shadow the built-in in that scope:

::code-wrapper{language="python"}
```python
list = [1, 2]       # shadows built-in list()!
# list("ab")        # TypeError: 'list' object is not callable
del list            # restores access to built-in list()
```
::

## 💡 Tips & Tricks

- **Debug**: Format clean type errors with `type(x).__name__` (yields `"str"`) instead of `str(type(x))` (`"<class 'str'>"`).
- **Idiom**: Swap variables in one line without a temporary variable: `a, b = b, a` (Python evaluates the right-hand tuple completely before rebinding).
- **Idiom**: Default nullable arguments safely with `val = default if x is None else x` instead of `x or default` whenever `0`, `""`, or `False` are valid inputs.
- **Precision**: Use `decimal.Decimal("19.99")` or integer minor units (cents: `1999`) for currency—never `float`.
- **Counting**: Because `True == 1` and `False == 0`, `sum(x > 0 for x in nums)` cleanly counts matching items in one pass.

## ⚠️ Edge Cases & Gotchas

- **Chained mutable assignment**: `grid = row = []` binds both names to the same list. Always write `grid, row = [], []`.
- **Value identity checks**: Never write `if status is "ok":` or `if count is 0:`. String/int interning is a CPython implementation detail that triggers `SyntaxWarning` on literals and fails unpredictably on dynamic values.
- **Dict key collision on `1`, `1.0`, `True`**: `{True: "a", 1: "b", 1.0: "c"}` collapses to `{True: "c"}` because all three compare equal (`==`) and share hash `1`.
- **Banker's rounding**: `round(2.5)` is `2` and `round(3.5)` is `4`. If business rules require classic round-half-up, use `Decimal.quantize(..., rounding=ROUND_HALF_UP)`.
- **`int()` truncation vs. `//` floor**: `int(-3.7)` truncates toward zero (`-3`), whereas `-7 // 2` floors toward $-\infty$ (`-4`).
- **`NaN` in containers**: `nan == nan` is `False`, yet `nan in [nan]` evaluates to `True` because list containment tests `item is target or item == target`!

## 🧠 Quick Quiz

Predict the four lines printed by this snippet:

::code-wrapper{language="python"}
```python
print(bool("False"))
print({True: "yes", 1: "no", 1.0: "maybe"})
print(round(3.5) + round(4.5))
print(int("08"))
```
::

<details>
<summary>Answer</summary>

::code-wrapper{language="shell"}
```shell
True
{True: 'maybe'}
8
8
```
::

1. `"False"` has length 5—every non-empty `str` is truthy.
2. `True == 1 == 1.0` with identical hashes, so all three hit the same dictionary slot: the first key object (`True`) is kept and the latest value (`'maybe'`) overwrites previous values.
3. Banker's rounding rounds ties to even: `round(3.5)` is `4` and `round(4.5)` is also `4`, summing to `8`.
4. `int("08")` parses base-10 strings with leading zeros cleanly (even though writing a bare literal `08` in Python source is a `SyntaxError` because leading-zero literals require `0o` octal syntax).

</details>
