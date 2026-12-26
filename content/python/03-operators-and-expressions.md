---
title: "03 — Operators & Expressions"
description: "Arithmetic, `is` vs `==`, chained comparisons, the walrus operator."
section: "Foundations"
tags: ["operators", "expressions"]
---

# 03 — Operators & Expressions

Operators look nearly identical across C, JavaScript, and Python, which lulls newcomers into dangerous assumptions. Under the hood, Python translates operators into dunder method calls (`a + b` invokes `a.__add__(b)`), floors integer division toward $-\infty$ so modular wrap-around never breaks on negative numbers, and returns raw operands—not booleans—from `and`/`or`. Knowing these mechanics keeps subtle off-by-one, precedence, and falsy-default bugs out of production.

**Practice goal** · Reconstruct negative dividends, guard falsy defaults properly, and understand in-place `+=` desugaring.

## Quick prediction

What does this print, and how does it differ from C or JavaScript?

::code-wrapper{language="python"}
```python
print(-7 // 3, -7 % 3)
```
::

<details>
<summary>Check your reasoning</summary>

It prints `-3 2` (whereas C and JavaScript produce `-2` and `-1`). Python's `//` floors toward $-\infty$ (`-2.333...` → `-3`) so that `(a // b) * b + (a % b) == a` (`-3 * 3 + 2 == -7`) holds with a non-negative remainder whenever the divisor is positive.

</details>

## Arithmetic: Floor Division & Modulo Invariants

In Python 3, `/` **always** performs true float division (`6 / 2` is `3.0`), while `//` performs floor division:

::code-wrapper{language="python"}
```python
print(7 / 2, 6 / 2)            # 3.5 3.0 — / always yields float
print(-7 // 2, int(-7 / 2))    # -4 (floor) vs -3 (truncate toward zero)
print(-7 % 2, 7 % -2)          # 1 -1 — % always takes the sign of the DIVISOR
```
::

Because `a % n` always lands in `0 .. n-1` for positive `n`, negative wrap-around indexing (clocks, ring buffers, calendar math) works cleanly without `((x % n) + n) % n` hacks:

::code-wrapper{language="python"}
```python
days = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"]
print(days[(0 - 1) % 7])       # 'Sun' — 1 day before Monday wraps cleanly
print(divmod(-17, 5))          # (-4, 3) — quotient & remainder in one call
```
::

Note also that `1.0 / 0.0` raises `ZeroDivisionError` (unlike IEEE-754 in C/JS returning `Infinity`), and `0 ** 0` evaluates to `1`.

## Identity (`is`) vs. Value Equality (`==`) & Sentinels

`==` checks value equality via `__eq__`, whereas `is` checks whether two expressions point to the **exact same memory address** (`id()`):

::code-wrapper{language="python"}
```python
a = [1, 2]
b = [1, 2]
print(a == b, a is b)  # True False
```
::

Pros use a private `object()` instance with `is` to build **unforgeable sentinels**—essential when `None` itself is a valid value a caller might store or pass:

::code-wrapper{language="python"}
```python
_MISSING = object()

def pop_or_default(d, key, default=_MISSING):
    val = d.get(key, _MISSING)
    if val is not _MISSING: return val
    if default is _MISSING: raise KeyError(key)
    return default
```
::

## Chained Comparisons & the `or` Precedence Trap

Python chains comparisons mathematically (`a < b < c` means `(a < b) and (b < c)`), evaluating the middle expression **only once**:

::code-wrapper{language="python"}
```python
def fetch():
    print("fetched!")
    return 5

print(0 < fetch() < 10)  # prints "fetched!" ONCE, then True
```
::

Watch out for a classic beginner trap when testing multiple values with `or`:

❌ **Naive** (`x == 1 or 2` parses as `(x == 1) or 2`, which is **always truthy**!):

::code-wrapper{language="python"}
```python
role = "guest"
if role == "admin" or "owner":   # ("guest" == "admin") or "owner" -> "owner"!
    print("Granted!")            # BUG: grants access to EVERY user!
```
::

✅ **Pro** (use `in` with a tuple or set):

::code-wrapper{language="python"}
```python
role = "guest"
if role in ("admin", "owner"):
    print("Granted!")            # safely skipped
```
::

## `and` / `or` Return Operands, Not Booleans

`and` and `or` short-circuit and return the **actual operand** that decided the result:

::code-wrapper{language="python"}
```python
print(3 and 5, 0 and 5)          # 5 0
print(3 or 5, "" or "fallback")  # 3 'fallback'
```
::

Using `or` for defaults is fine when empty strings should fall back, **but breaks silently whenever `0`, `False`, or `[]` is a valid input**:

❌ **Naive**:

::code-wrapper{language="python"}
```python
def set_volume(level=None):
    return level or 50           # BUG: set_volume(0) returns 50 instead of muting!
```
::

✅ **Pro**:

::code-wrapper{language="python"}
```python
def set_volume(level=None):
    return 50 if level is None else level  # set_volume(0) -> 0
```
::

## Bitwise Operators & Precedence Traps

Python integers support bitwise `&` (AND), `|` (OR), `^` (XOR), `~` (two's-complement NOT, where `~x == -x - 1`), `<<`, and `>>` (sets also overload `&`, `|`, `^`, `-` for set algebra):

::code-wrapper{language="python"}
```python
READ, WRITE = 0b01, 0b10
perm = READ | WRITE
print(bool(perm & WRITE), ~5)    # True -6
```
::

**Precedence trap**: Bitwise `&`, `|`, `^` bind *tighter* than `and`/`or`, **but looser than `==`**! Always parenthesize bitwise masks:

::code-wrapper{language="python"}
```python
x = 4
print(x & 1 == 0)    # False! Parsed as 4 & (1 == 0) -> 4 & False -> 0
print((x & 1) == 0)  # True
```
::

## Augmented Assignment (`+=`) & the Tuple-List Paradox

`a += b` tries `a.__iadd__(b)` (in-place mutation) first, falling back to `a = a + b` (new object) for immutable types:

::code-wrapper{language="python"}
```python
def rebind(lst): lst = lst + [4]   # allocates new list; caller unchanged
def mutate(lst): lst += [4]        # list.__iadd__ mutates caller's list!

a, b = [1, 2], [1, 2]
rebind(a); mutate(b)
print(a, b)                        # [1, 2] [1, 2, 4]
```
::

Now look at one of Python's most famous brainteasers—running `+=` on a list stored *inside* a tuple both **raises `TypeError` and mutates the list anyway**:

::code-wrapper{language="python"}
```python
t = ([1, 2], 3)
try:
    t[0] += [4]
except TypeError as e:
    print(e)     # 'tuple' object does not support item assignment
print(t)         # ([1, 2, 4], 3) <- list mutated BEFORE tuple slot assignment failed!
```
::

Why? `t[0] += [4]` compiles into two steps: first `res = t[0].__iadd__([4])` mutates the list in place, and second `t[0] = res` tries to write back into the immutable tuple, raising `TypeError`. Use `t[0].extend([4])` instead.

## The Walrus Operator `:=` (Assignment Expressions)

`:=` assigns to a variable *inside* an expression and returns that value—eliminating redundant regex calls, duplicate stream reads, or double work in comprehensions:

::code-wrapper{language="python"}
```python
import re
PAT = re.compile(r"order (\d+)")
lines = ["order 42 shipped", "ping", "order 108 shipped"]

ids = [m.group(1) for line in lines if (m := PAT.search(line))]
print(ids)  # ['42', '108'] — regex runs once per line, not twice
```
::

**Scope nuance**: Unlike a comprehension's loop variable (`line`), a walrus target (`m`) **leaks into the enclosing scope**!

## Operator Precedence Highlights

| Priority | Operators | Tricky Rule to Remember |
|---|---|---|
| Highest | `**` | **Right-associative**: `2 ** 3 ** 2` is `2 ** 9 == 512`, not `64`! |
| | `+x`, `-x`, `~x` | Binds **looser** than `**` on the left: `-2 ** 2` is `-(2 ** 2) == -4`! |
| | `*`, `/`, `//`, `%`, `@` | Standard multiplicative + matrix multiply (`@`). |
| | `+`, `-` | Addition / subtraction. |
| | `<<`, `>>`, `&`, `^`, `\|` | Bitwise ops bind **tighter** than `<`/`==`! |
| | `<`, `<=`, `>`, `>=`, `==`, `!=`, `is`, `in` | All comparisons chain left-to-right! |
| Lowest | `not`, then `and`, then `or` | Boolean logic (`not` > `and` > `or`). |

::code-wrapper{language="python"}
```python
print(2 ** 3 ** 2)        # 512 (2 ** (3 ** 2))
print(-2 ** 2, (-2) ** 2) # -4 vs 4
```
::

## 💡 Tips & Tricks

- **Performance**: Use `divmod(total_seconds, 60)` when converting units (timestamps, pagination, byte sizes) to compute quotient and remainder in a single VM operation.
- **Idiom**: Stream chunked files cleanly with the walrus operator: `while (chunk := f.read(8192)): process(chunk)`.
- **Idiom**: Pass operators as fast C functions using the `operator` module (`from operator import itemgetter, attrgetter`) instead of slower `lambda x: x[1]` wrappers in `sorted()`.
- **Clarity**: Replace `x >= lo and x < hi` with `lo <= x < hi`—it reads like math and evaluates `x` once.

## ⚠️ Edge Cases & Gotchas

- **Falsy `or` corruption**: `val = data.get("count") or 10` overwrites a valid `0` with `10`. Use `data.get("count", 10)` (if missing key) or `10 if val is None else val` (if `None`).
- **Exponent unary minus**: `-3 ** 2` evaluates to `-9`, not `9`. Always write `(-3) ** 2` when squaring a negative literal.
- **Accidental comparison chaining**: `a == b is None` chains as `(a == b) and (b is None)`! Parenthesize `(a == b) is False` if you ever compare a comparison's result.
- **Walrus comprehension leakage**: `[last := x for x in range(3)]` binds `last = 2` in the surrounding function scope, potentially overwriting an outer local variable `last`.
- **Negative C-port bugs**: Porting binary-search or hash-math code from C/Java? Remember `-7 // 2` is `-4` in Python; use `int(a / b)` (or `math.trunc`) if an algorithm strictly requires truncation toward zero.

## 🔍 Spot the Bug

Why does this cache helper report a cache miss for `"count"`?

::code-wrapper{language="python"}
```python
def get_cached(cache, key):
    return cache.get(key) or "MISS"

cache = {"count": 0, "name": "widget"}
print(get_cached(cache, "count"), get_cached(cache, "name"))
```
::

<details>
<summary>Answer</summary>

It prints `MISS widget`. `cache.get("count")` finds `0`, which is falsy, so `0 or "MISS"` evaluates to `"MISS"`.

Use `dict.get`'s default parameter (or a private `_MISSING = object()` sentinel if `None` itself can be cached):

::code-wrapper{language="python"}
```python
_MISSING = object()

def get_cached(cache, key):
    val = cache.get(key, _MISSING)
    return "MISS" if val is _MISSING else val
```
::

</details>
