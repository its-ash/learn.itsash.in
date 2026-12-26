---
title: "06 — Strings & Text"
description: "`str` methods, f-strings, encodings, `bytes` vs `str`, `re`."
section: "Foundations"
tags: ["strings", "text"]
---

# 06 — Strings & Text

Human text is far trickier than ASCII arrays of 1-byte characters. In Python 3, **`str` is an immutable sequence of Unicode code points**, strictly separated from **`bytes` (raw binary octets)**. Under the hood, CPython stores each `str` compactly (1, 2, or 4 bytes per code point depending on the highest character present, per PEP 393) and requires an explicit codec like UTF-8 whenever text crosses a network, file, or database boundary. Thinking clearly about **code points vs. visual graphemes vs. encoded bytes** prevents corrupted text, broken string stripping, and regex security bypasses.

**Practice goal** · Manipulate, format, normalize, encode, and validate Unicode strings safely without off-by-one byte assumptions or regex traps.

## Quick prediction

What does this print, and why is `.casefold()` stronger than `.lower()`?

::code-wrapper{language="python"}
```python
print("Straße".lower() == "STRASSE".lower(), "Straße".casefold() == "STRASSE".casefold())
```
::

<details>
<summary>Check your reasoning</summary>

It prints `False True`. `"Straße".lower()` keeps `'ß'`, whereas `.casefold()` performs full Unicode case-insensitive folding (`'ß'` → `'ss'`), making `.casefold()` the right tool for case-insensitive identifier or search matching (while keeping the original string for UI display).

</details>

## Code Points, Bytes & Unicode Normalization

`str` objects are **immutable**—every transformation returns a new `str`. Crucially, `len(s)` counts **Unicode code points**, which is neither the byte length nor always the number of visual characters (grapheme clusters) on screen:

::code-wrapper{language="python"}
```python
print(len("café"), len("café".encode("utf-8")))  # 4 code points vs 5 UTF-8 bytes
print(len("🇺🇸"), "🇺🇸"[::-1])                     # 2 code points (U+S); reversed -> '🇸🇺'!
```
::

Even worse, two strings can render identically on screen yet compare `False` with `==` if one uses a single precomposed code point (`é` = `U+00E9`) and the other uses `e` + a combining acute accent (`U+0065 U+0301`, standard on macOS filenames!):

::code-wrapper{language="python"}
```python
import unicodedata

a, b = "caf\u00e9", "cafe\u0301"
print(a == b, len(a), len(b))  # False 4 5 — visually identical!
print(unicodedata.normalize("NFC", a) == unicodedata.normalize("NFC", b))  # True
```
::

Always `unicodedata.normalize("NFC", text)` user-supplied strings before hashing, deduplicating, or comparing them in auth and search layers.

## Indexing & Slicing

Direct indexing (`s[i]`) returns a 1-character `str` and raises `IndexError` out of bounds, whereas **slicing (`s[start:stop:step]`) clamps silently and never raises `IndexError`**:

::code-wrapper{language="python"}
```python
s = "Hello, Python!"
print(s[0], s[-1], s[7:13])    # 'H' '!' 'Python'
print(s[::-1], s[999:1005])    # '!nohtyP ,olleH' '' (clamped safely)
```
::

## Essential String Methods & Classic Traps

### Prefix / Suffix Stripping Trap

`strip(chars)`, `lstrip(chars)`, and `rstrip(chars)` treat their argument as a **bag of individual characters to strip in any order**—NOT an exact prefix or suffix!

❌ **Naive** (`.rstrip(".txt")` eats the trailing `'t'` off `"report"`!):

::code-wrapper{language="python"}
```python
print("report.txt".rstrip(".txt"))        # 'repor' <- BUG!
```
::

✅ **Pro** (use `removeprefix()` and `removesuffix()`, added in Python 3.9):

::code-wrapper{language="python"}
```python
print("report.txt".removesuffix(".txt"))  # 'report'
print("unhappy".removeprefix("un"))       # 'happy'
```
::

### `split()` vs. `split(" ")` and `.find()` vs. `.index()`

Calling `.split()` with **no argument** collapses runs of any whitespace and drops leading/trailing empties, whereas `.split(" ")` splits on every single space literally:

::code-wrapper{language="python"}
```python
print("  a   b \n".split())     # ['a', 'b']
print("a,,b".split(","))        # ['a', '', 'b']
print("".split(), "".split(",")) # [] vs [''] <- watch empty CSV lines!
```
::

For substring lookup, `"abc".find("z")` returns `-1` when missing (careful: `-1` is truthy in Python, and `s[-1]` is a valid slice index!), whereas `"abc".index("z")` raises `ValueError` cleanly. Prefer `'z' in s` when you only need a boolean check.

## f-strings vs. `.format()`

f-strings evaluate inline expressions at runtime and support format specifiers, `!r` (`repr()`), and `=` self-debugging output:

::code-wrapper{language="python"}
```python
user, total, ratio = "Ada", 1234567, 0.8765
print(f"{user!r} | ${total:,} | {ratio:.1%}")  # 'Ada' | $1,234,567 | 87.6%
print(f"{user=} {total // 1000=}")             # user='Ada' total // 1000=1234
```
::

Use f-strings for every literal template in source code (Python 3.12+ even allows nested quotes and multiline expressions inside `{...}`). Reach for `template.format(**data)` (or Python 3.14 t-strings) only when the template string comes from external config/i18n data—**and never call `.format()` on untrusted user templates**, which can leak object attributes (`"{user.__class__.__init__.__globals__}"`).

## The Unicode Sandwich: `bytes` ↔ `str`

Follow the **Unicode Sandwich** architecture: decode `bytes` → `str` immediately at your input boundary, process pure `str` everywhere inside your application, and encode `str` → `bytes` right at the output boundary:

::code-wrapper{language="python"}
```python
raw: bytes = "café".encode("utf-8")   # b'caf\xc3\xa9'
print(raw[0], raw[:3])                # 99 (int!) vs b'caf' (bytes!)
text: str = raw.decode("utf-8")       # 'café'
```
::

Notice a sharp `bytes` quirk above: **indexing a `bytes` object (`raw[0]`) returns an `int` (`0..255`), not a 1-byte `bytes` object!** Use a 1-byte slice (`raw[0:1] == b"c"`) if you need `bytes`. And always pass `encoding="utf-8"` explicitly to `open()` and `Path.read_text()` so Windows locale defaults (`cp1252`) never corrupt your files.

## Building Strings: `"".join()` Over Loop `+=`

Because strings are immutable, repeated `+=` inside a loop allocates growing intermediate buffers ($O(n^2)$ in the general case; CPython's refcount-1 resize optimization is fragile and absent on PyPy). Always collect chunks in a list or generator and join once in $O(n)$:

::code-wrapper{language="python"}
```python
parts = [f"item-{i}" for i in range(5)]
csv_line = ",".join(parts)
print(csv_line)  # item-0,item-1,item-2,item-3,item-4
```
::

## Regular Expressions (`re`) & the `$` Newline Security Trap

Pre-compile patterns used in hot paths with `re.compile()`, and use raw strings (`r"..."`) so backslashes aren't eaten by Python string escapes:

::code-wrapper{language="python"}
```python
import re
TAG_RE = re.compile(r"(?P<key>[a-z]+)=(?P<val>\d+)")

if (m := TAG_RE.search("timeout=30 retries=3")):
    print(m.groupdict())  # {'key': 'timeout', 'val': '30'}
```
::

**Critical validation trap**: In Python regexes, `$` matches the end of the string **OR right before a trailing `\n`**! Using `re.match(r"^[a-z]+$", user_input)` lets `"admin\n<injected>"` slip right past validation:

❌ **Naive** (`^...$` passes strings containing a trailing newline!):

::code-wrapper{language="python"}
```python
import re
print(bool(re.match(r"^[a-z]+$", "alice\nDROP TABLE")))  # False, BUT:
print(bool(re.match(r"^[a-z]+$", "alice\n")))            # True! Trailing \n sneaks in!
```
::

✅ **Pro** (use `re.fullmatch()`, or `\A` and `\Z` anchors which strictly match string boundaries):

::code-wrapper{language="python"}
```python
import re
print(bool(re.fullmatch(r"[a-z]+", "alice\n")))          # False — strictly whole string!
print(bool(re.fullmatch(r"[a-z]+", "alice")))            # True
```
::

## 💡 Tips & Tricks

- **Debug**: Print `f"{expr=}"` during debugging to log both the expression text and its `repr()` value in one keystroke.
- **Readability**: Wrap multiline indented doc/SQL templates with `textwrap.dedent("""...""").strip()` so source indentation doesn't leak into your string.
- **Performance**: Bulk-strip or swap characters using `s.translate(str.maketrans({"-": "", "_": ""}))`—it runs in a single C pass and beats chained `.replace()` calls by wide margins.
- **Clarity**: `startswith()` and `endswith()` accept a **tuple** of prefixes/suffixes: `filename.endswith((".png", ".jpg", ".webp"))`.
- **Logging**: Inside `logger.debug("User %s failed: %s", uid, err)`, stick to `%s` lazy arguments so Python skips string formatting entirely when `DEBUG` logging is disabled.

## ⚠️ Edge Cases & Gotchas

- **Implicit string literal concatenation**: Adjacent string literals with no comma between them merge silently at compile time! Forgetting a comma in a list (`["host1" "host2", "host3"]`) silently creates a 2-item list `['host1host2', 'host3']` instead of 3 items.
- **`.isdigit()` vs. Unicode numerals**: `"²".isdigit()` and `"٤".isdigit()` (Arabic-Indic 4) are `True`, yet `int("²")` raises `ValueError`! Use `s.isascii() and s.isdigit()` (or `try: int(s)`) when validating ASCII digits.
- **Truthy `.find()` failure**: `if text.find("admin"):` is **`True` when `"admin"` is missing** (because `-1` is truthy!) AND **`False` when `"admin"` sits at index `0`**! Always write `if "admin" in text:`.
- **Lexicographical string ordering**: `"10" < "9"` is `True` (code point `'1'` < `'9'`), and `"Zebra" < "apple"` is `True` (`'Z'` is 90, `'a'` is 97). Sort case-insensitively with `key=str.casefold`.
- **`bytes` indexing returns `int`**: `b"ABC"[0] == b"A"` is **`False`** (`65 == b"A"` is `False`)! Compare against `65` (`ord("A")`) or slice `b"ABC"[0:1] == b"A"`.

## 🔍 Spot the Bug

Why does this access check **block** `"admin_root"` and **allow** `"guest"`?

::code-wrapper{language="python"}
```python
def is_admin_handle(handle: str) -> bool:
    if handle.find("admin_"):
        return True
    return False

print(is_admin_handle("admin_root"), is_admin_handle("guest"))
```
::

<details>
<summary>Answer</summary>

It prints `False True`—completely inverted!
1. `"admin_root".find("admin_")` matches at the very start and returns index `0`, which is **falsy**, returning `False`!
2. `"guest".find("admin_")` fails to match and returns `-1`, which is **truthy** (only `0` is falsy for ints), returning `True`!

For prefix checks, always use `handle.startswith("admin_")` (or `"admin_" in handle` for containment).

</details>
