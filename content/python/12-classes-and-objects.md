---
title: "12 — Classes & Objects"
description: "`__init__`, instance vs class attributes, `self`, dunder overview."
section: "Intermediate"
tags: ["classes", "objects"]
---

# 12 — Classes & Objects

In CPython, a `class` block is not a passive compiler blueprint — it is executable code that runs top-to-bottom **once at import time** to populate a class dictionary, while each instance normally carries its own per-object `__dict__`. Whenever you read `obj.attr`, Python checks `obj.__dict__` first and falls back to `type(obj).__dict__`. Picturing those two separate dictionaries instantly demystifies `self`, attribute shadowing, `@dataclass` code generation, and why a mutable list defined in a class body leaks state across every instance in your process.

**Practice goal** · Isolate per-instance mutable state cleanly and eliminate boilerplate with modern `@dataclass` patterns.

## Quick prediction

What happens here, and why?

::code-wrapper{language="python"}
```python
class Cart: items = []
a, b = Cart(), Cart(); a.items.append("book"); print(b.items)
```
::

<details>
<summary>Check your reasoning</summary>

Prints `['book']`. `items = []` runs once when `class Cart:` executes, storing a single list inside `Cart.__dict__`. Neither `a` nor `b` has `items` in its own instance `__dict__`, so `a.items.append("book")` looks up and mutates the shared class-level list! Always assign `self.items = []` inside `__init__` (or use `field(default_factory=list)` in a `@dataclass`).

</details>

## Defining Classes, `__init__` & `self`

`object.__new__` allocates the blank instance; `__init__` receives that already-created instance as `self`, populates its attributes, and **must return `None`**. Calling `rex.bark()` is simply syntactic sugar for `Dog.bark(rex)`:

::code-wrapper{language="python"}
```python
class Dog:
    def __init__(self, name: str, age: int = 1) -> None:
        self.name = name
        self.age = age

    def bark(self) -> str:
        return f"{self.name} says woof"

rex = Dog("Rex", 3)
print(rex.bark(), Dog.bark(rex))  # 'Rex says woof' 'Rex says woof'
```
::

## `@dataclass` — Zero-Boilerplate Data Models

For classes that primarily hold state, `@dataclass` auto-generates `__init__`, `__repr__`, and value-based `__eq__`. Adding `slots=True` (Python 3.10+) drops per-instance `__dict__` memory overhead, and `frozen=True` prevents mutation while generating `__hash__` so instances can act as `dict` keys:

::code-wrapper{language="python"}
```python
from dataclasses import dataclass, field

@dataclass(slots=True)
class Team:
    name: str
    members: list[str] = field(default_factory=list)  # fresh list per Team!

@dataclass(slots=True, frozen=True)
class Point:
    x: int
    y: int = 0

print(Point(3) == Point(3, 0), {Point(1, 2): "ok"})   # True {Point(x=1, y=2): 'ok'}
```
::

Note that `@dataclass` type annotations are **not enforced at runtime** (`Point("a", "b")` succeeds unless validated in `__post_init__` or via Pydantic).

## Class Attributes vs Instance Attributes

Reading `emp.company` checks `emp.__dict__` first, then `Employee.__dict__`. Rebinding `alice.company = "Solo"` writes a new key into `alice.__dict__` that **shadows** `Employee.company` without modifying it for other instances:

::code-wrapper{language="python"}
```python
class Employee:
    company = "Acme"               # shared class attribute

    def __init__(self, name: str) -> None:
        self.name = name           # per-instance attribute

alice, bob = Employee("Alice"), Employee("Bob")
alice.company = "Solo"             # shadows on alice.__dict__ only!
print(alice.company, bob.company, Employee.company)  # Solo Acme Acme
```
::

### The Mutable Class-Attribute Trap

Shadowing (`self.x = ...`) is harmless on immutable defaults, whereas **in-place mutation** (`self.items.append(...)`) mutates the shared class object directly:

::code-wrapper{language="python"}
```python
# ❌ Naive: class-level list shared across ALL carts
class BadCart:
    items: list[str] = []

# ✅ Pro: per-instance list allocated fresh inside __init__
class Cart:
    def __init__(self) -> None:
        self.items: list[str] = []
```
::

## Instance, `@classmethod` & `@staticmethod`

| Method Kind | First Arg | Typical Use Case |
|---|---|---|
| Regular method | `self` (instance) | Reads or mutates instance state |
| `@classmethod` | `cls` (class) | Alternate constructors (`from_json`, `from_env`) that respect subclasses |
| `@staticmethod` | *(none)* | Pure helper namespaced under the class |

Using `cls(...)` inside a `@classmethod` guarantees subclasses construct instances of **their own** subclass rather than hardcoding the base class:

::code-wrapper{language="python"}
```python
class User:
    def __init__(self, handle: str) -> None:
        self.handle = handle

    @classmethod
    def from_email(cls, email: str):
        return cls(email.split("@")[0])  # uses cls, NOT User!

class AdminUser(User):
    pass

print(type(AdminUser.from_email("ada@x.com")).__name__)  # 'AdminUser'
```
::

## First Look at Dunder Methods (`__repr__` & `__eq__`)

Without `__repr__` and `__eq__`, custom classes print memory addresses (`<Obj at 0x...>`) and compare equal only to themselves (`is`). Implementing them integrates your type cleanly with `print()`, REPL logs, `==`, and pytest diffs:

::code-wrapper{language="python"}
```python
class Vector:
    def __init__(self, x: float, y: float) -> None:
        self.x, self.y = x, y

    def __repr__(self) -> str:
        return f"Vector({self.x!r}, {self.y!r})"

    def __eq__(self, other: object) -> bool:
        return isinstance(other, Vector) and (self.x, self.y) == (other.x, other.y)

print(Vector(1, 2), Vector(1, 2) == Vector(1, 2))  # Vector(1, 2) True
```
::

## 💡 Tips & Tricks

- **Idiom**: Default to `@dataclass(slots=True, kw_only=True)` for domain value objects with 4+ fields — it cuts memory ~40–60%, blocks positional-arg mixups, and prevents accidental attribute typos.
- **Debug**: Inspect `vars(obj)` (alias for `obj.__dict__`) in a debugger to see strictly what lives on the instance itself without class-level attributes mixed in.
- **Safety**: Validate domain invariants inside `__post_init__(self)` on dataclasses (`if self.price < 0: raise ValueError(...)`) so invalid objects can never finish construction.
- **Clarity**: Prefer `isinstance(obj, Base)` over `type(obj) is Base` so subclasses work polymorphically — except when guarding against `bool` pretending to be `int`!

## ⚠️ Edge Cases & Gotchas

- **Forgetting `self` in Method Signatures**: Defining `def ping():` inside a class and calling `Svc().ping()` raises `TypeError: Svc.ping() takes 0 positional arguments but 1 was given` — that "1" is the automatically injected `self` instance!
- **`__init__` Must Return `None`**: Returning any non-`None` value (even `self`) from `__init__` raises `TypeError: __init__() should return None` immediately.
- **Defining `__eq__` Implicitly Disables `__hash__`**: Whenever you define custom `__eq__` on a normal class without defining `__hash__`, Python sets `__hash__ = None` so mutable equal objects cannot corrupt `set`/`dict` buckets!
- **Double-Underscore `__attr` Is Name Mangling, Not Security**: Python rewrites `self.__secret` inside `class Vault` to `self._Vault__secret` purely to prevent accidental subclass name collisions — anyone can still read `v._Vault__secret`.

::code-wrapper{language="python"}
```python
class Vault:
    def __init__(self) -> None:
        self.__pin = 1234

print(Vault()._Vault__pin)         # 1234 — mangled, never truly private!
```
::

- **Class Body Scope Skip**: Methods inside a class cannot see bare class-body variable names directly without `self.` or `ClassName.` — function scopes skip enclosing `class` blocks during LEGB name lookup!

::code-wrapper{language="python"}
```python
class Tax:
    RATE = 0.2
    # def calc(self, n: float) -> float: return n * RATE  # NameError: 'RATE' is not defined!
    def calc(self, n: float) -> float:
        return n * self.RATE       # ✅ lookup via self or Tax.RATE
```
::

## 🔍 Spot the Bug

A session tracker counts total created sessions using `self.total += 1`. Why does `Session.total` stay stuck at `0` forever while every instance reports `1`?

::code-wrapper{language="python"}
```python
class Session:
    total = 0

    def __init__(self) -> None:
        self.total += 1

s1, s2 = Session(), Session()
print(s1.total, s2.total, Session.total)
```
::

<details>
<summary>Answer</summary>

Prints `1 1 0`. `self.total += 1` expands to `self.total = self.total + 1`. The right-hand read (`self.total`) misses on `self.__dict__` and reads `0` from `Session.total`, adds `1`, and then the left-hand assignment writes `total = 1` onto **`self.__dict__`**, shadowing the class variable without ever incrementing `Session.total`!

Mutate class-wide counters explicitly via `Session.total += 1` (or `type(self).total += 1` if each subclass should keep its own counter):

::code-wrapper{language="python"}
```python
class Session:
    total = 0

    def __init__(self) -> None:
        Session.total += 1
```
::

</details>
