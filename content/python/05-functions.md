---
title: "05 — Functions"
description: "`def`, `*args`/`**kwargs`, the mutable default argument trap."
section: "Foundations"
tags: ["functions"]
---

# 05 — Functions

In Python, `def` is not a compile-time declaration—it is a **runtime statement that builds a first-class function object on the heap**. At the exact moment `def` executes, Python evaluates any default argument expressions once and attaches them to the function object (`func.__defaults__`), while compiling local variable slots and closure references into the function's code object. Seeing functions as live objects explains Python's three biggest function traps: **mutable default leakage**, **`UnboundLocalError` scope clashes**, and **late-binding loop closures**.

**Practice goal** · Design clean function signatures while avoiding shared mutable defaults and closure-capture bugs.

## Quick prediction

What happens if you call `collect("a")` and then `collect("b")`?

::code-wrapper{language="python"}
```python
def collect(x, items=[]): items.append(x); return items
```
::

<details>
<summary>Check your reasoning</summary>

The first call returns `['a']`, and the second call returns `['a', 'b']`! Default arguments are evaluated **once when `def` runs**, not on each call, so every call without an explicit `items` list mutates the exact same list stored in `collect.__defaults__`.

</details>

## First-Class Functions & Implicit `None`

Functions are ordinary objects: you can store them in dicts, pass them to other functions, and inspect their attributes. Every function without an explicit `return value` (including in-place mutators like `list.sort()`) returns `None`:

::code-wrapper{language="python"}
```python
def greet(name):
    return f"Hi {name}"

say = greet                     # bind another label to the function object
nums = [3, 1, 2].sort()         # TRAP: .sort() mutates in place and returns None!
print(say("Ada"), nums)         # Hi Ada None
```
::

## Scope & the `UnboundLocalError` Compile-Time Rule

Python determines variable scope **when compiling the function body**. Any name assigned anywhere inside a function (`=`, `+=`, `for x in ...`) becomes a **local slot** for the entire function—even on lines *above* the assignment:

::code-wrapper{language="python"}
```python
count = 10

def broken():
    print(count)   # UnboundLocalError! Compiler marked `count` local because of line 5
    count = 20
```
::

Reading a global without assigning works fine, and `global count` (or `nonlocal count` for an enclosing function—Chapter 11) opts into rebinding outer state, though pros strongly prefer passing inputs and returning outputs explicitly.

## Signatures: Positional-Only (`/`), Keyword-Only (`*`), `*args`, `**kwargs`

Python gives API authors surgical control over how callers pass arguments:
- Parameters **before `/`** are **positional-only** (callers cannot depend on your internal parameter names).
- Parameters **after `*`** (or `*args`) are **keyword-only** (forcing self-documenting call sites like `timeout=5`).
- `*args` packs extra positional arguments into a **tuple**; `**kwargs` packs extra keyword arguments into a **dict**.

::code-wrapper{language="python"}
```python
def request(method, url, /, *middlewares, timeout=5.0, **headers):
    return method, url, middlewares, timeout, headers

print(request("GET", "/users", "auth", timeout=2.0, accept="json"))
# ('GET', '/users', ('auth',), 2.0, {'accept': 'json'})
```
::

At call sites, `*iterable` and `**mapping` unpack sequences and dictionaries into positional and keyword arguments—powering transparent decorator wrappers:

::code-wrapper{language="python"}
```python
def trace(fn):
    def wrapper(*args, **kwargs):
        print(f"calling {fn.__name__}")
        return fn(*args, **kwargs)
    return wrapper
```
::

## The Mutable Default Argument Trap

Because `def` evaluates defaults **once at definition time**, putting `[]`, `{}`, `set()`, or `time.time()` in a signature shares that single object (or frozen timestamp) across every call for the life of the process:

❌ **Naive** (`cart=[]` leaks items across unrelated users/requests!):

::code-wrapper{language="python"}
```python
def add_item(item, cart=[]):
    cart.append(item)
    return cart

print(add_item("apple"), add_item("banana"))  # ['apple', 'banana'] ['apple', 'banana']!
```
::

✅ **Pro** (default to `None` and allocate a fresh object inside the body):

::code-wrapper{language="python"}
```python
def add_item(item, cart=None):
    if cart is None:
        cart = []
    cart.append(item)
    return cart

print(add_item("apple"), add_item("banana"))  # ['apple'] ['banana']
```
::

The same rule applies to dynamic defaults: `def log(msg, ts=time.time()):` freezes `ts` to the moment the module was imported! Default `ts=None` and call `time.time()` inside the body.

## Closures in Loops: The Late-Binding Trap

Closures capture enclosing **variables by reference (cell)**, looking up the variable's value **when the inner function is called**, not when it was created:

❌ **Naive** (all three lambdas look up the same `i` cell after the loop ends at `2`):

::code-wrapper{language="python"}
```python
funcs = [lambda: i for i in range(3)]
print([f() for f in funcs])  # [2, 2, 2] <- NOT [0, 1, 2]!
```
::

✅ **Pro** (bind the current iteration's value eagerly via a default argument or `functools.partial`):

::code-wrapper{language="python"}
```python
funcs = [lambda i=i: i for i in range(3)]
print([f() for f in funcs])  # [0, 1, 2] — default `i=i` evaluates eagerly per pass!
```
::

Notice the symmetry: default arguments evaluate **early** (at `def`/`lambda` creation time), which makes them a bug for mutable lists, yet the exact right fix for capturing loop values!

## Type Annotations & Docstrings

Type hints (`x: int -> float`) and docstrings (`"""..."""`) attach rich metadata to `fn.__annotations__` and `fn.__doc__` for IDEs, `help()`, and static type checkers (`mypy`, `pyright`), **but CPython does NOT enforce type hints at runtime**:

::code-wrapper{language="python"}
```python
def discount(price: float, pct: float = 10.0) -> float:
    """Return price reduced by pct percent."""
    return price * (1 - pct / 100)

def add(a: int, b: int) -> int: return a + b
print(add("no ", "runtime check"))  # 'no runtime check' — runs without error!
```
::

## Recursion & Stack Limits

CPython does **not** perform tail-call optimization (to preserve full stack traces for debugging). Every recursive call pushes a frame until hitting `sys.getrecursionlimit()` (default `1000`):

::code-wrapper{language="python"}
```python
import sys

def walk_iteratively(root):
    stack, out = [root], []
    while stack:
        node = stack.pop()
        out.append(node["val"])
        stack.extend(node.get("children", ()))
    return out
```
::

For trees, graphs, or untrusted user JSON of arbitrary depth, always use an explicit `stack` list loop instead of cranking up `sys.setrecursionlimit()` (which risks overflowing the underlying C stack and crashing with a segfault).

## 💡 Tips & Tricks

- **Clarity**: Force boolean flags in public functions to be keyword-only (`def connect(host, *, ssl=True, retry=3):`) so call sites never look like mysterious `connect("db", True, 3)`.
- **Performance**: Decorate pure recursive functions (DP, tree math) with `@functools.lru_cache(maxsize=256)` to memoize repeated subproblems automatically.
- **Introspection**: Use `inspect.signature(fn)` when writing decorators, routers, or CLI frameworks that inspect parameter names and defaults at runtime.
- **Idiom**: Use a bare `return` for early guard-clause exits rather than deeply nesting `if`/`else` blocks.

## ⚠️ Edge Cases & Gotchas

- **Mutable defaults in memory**: In long-running web servers (FastAPI/Django), a `history=[]` default argument isn't just a logic bug—it's a **cross-request data leak and unbounded memory leak** anchored to the module's function object forever.
- **Unpacking key collisions**: Calling `fn(a=1, **{"a": 2})` raises `TypeError: got multiple values for keyword argument 'a'`, whereas `{**{"a": 1}, **{"a": 2}}` merges dicts cleanly (`{'a': 2}`).
- **Annotations evaluate at `def` time**: On Python < 3.14, referencing a class not yet defined in an annotation (`def clone(self) -> Node:`) raises `NameError` unless you add `from __future__ import annotations` (or quote `"Node"`).
- **Generator expression vs. comprehension closure**: `(lambda: i for i in range(3))` pauses lazily, whereas `[lambda: i for i in range(3)]` finishes the loop immediately—both exhibit late binding on `i` if you don't snapshot `i=i`!

## 🔍 Spot the Bug

A backend engineer writes a retry helper with a timestamped audit trail. Find **both** bugs in this function signature:

::code-wrapper{language="python"}
```python
from datetime import datetime, timezone

def record_audit(action, actor="system", log=[], at=datetime.now(timezone.utc)):
    log.append((at.isoformat(), actor, action))
    return log
```
::

<details>
<summary>Answer</summary>

Both `log=[]` and `at=datetime.now(timezone.utc)` are evaluated **once when the module is imported**:
1. `log=[]` shares one growing audit list across every call in the entire server process (leaking audit trails across callers and leaking RAM).
2. `at=datetime.now(...)` stamps every future audit event with the **server boot timestamp** instead of the current time!

Fix both with `None` sentinels evaluated inside the body:

::code-wrapper{language="python"}
```python
def record_audit(action, actor="system", log=None, at=None):
    if log is None: log = []
    if at is None: at = datetime.now(timezone.utc)
    log.append((at.isoformat(), actor, action))
    return log
```
::

</details>
