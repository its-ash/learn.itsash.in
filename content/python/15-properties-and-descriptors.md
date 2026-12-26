---
title: "15 — Properties & Descriptors"
description: "`@property`, the descriptor protocol, `__slots__`."
section: "Intermediate"
tags: ["properties", "descriptors"]
---

# 15 — Properties & Descriptors

Every dot lookup (`obj.attr`) in Python runs through CPython's `object.__getattribute__` machinery, which checks whether the class attribute is a **descriptor** — an object hooking reads, writes, or deletes. Understanding `@property`, `cached_property`, custom descriptors, and `__slots__` lets you evolve plain attributes into validated or lazy fields with zero breaking changes to callers, and slash per-instance RAM on million-object workloads.

**Practice goal** · Inspect a property without executing its getter.

## Quick prediction

What happens here, and why?

::code-wrapper{language="python"}
```python
print(hasattr(type("A", (), {"x": property(lambda s: 1 / 0)})(), "x"))
```
::

<details>
<summary>Check your reasoning</summary>

In Python 3.2+, `hasattr(obj, "x")` calls `getattr(obj, "x")` — which executes the property getter! It only catches `AttributeError`, so `ZeroDivisionError` crashes right out of `hasattr`. Use `inspect.getattr_static(obj, "x")` to inspect attributes without triggering descriptors.

</details>

## `@property`: Start Simple, Upgrade Later

**❌ Naive**: Writing Java-style `get_celsius()` / `set_celsius()` boilerplate on day one forces verbose method calls on every consumer forever.

::code-wrapper{language="python"}
```python
class NaiveTemp:
    def __init__(self, c: float) -> None:
        self._c = c
    def get_c(self) -> float:
        return self._c
```
::

**✅ Pro**: Expose a plain public attribute (`t.celsius`) first. If validation or derived math is needed later, upgrade it to `@property` — every existing `t.celsius` read and `t.celsius = 30` assignment keeps working untouched.

::code-wrapper{language="python"}
```python
class Temperature:
    def __init__(self, celsius: float) -> None:
        self.celsius = celsius  # routes straight through the validating setter!

    @property
    def celsius(self) -> float:
        return self._celsius

    @celsius.setter
    def celsius(self, value: float) -> None:
        if value < -273.15:
            raise ValueError("Below absolute zero")
        self._celsius = value

    @property
    def fahrenheit(self) -> float:
        return self._celsius * 9 / 5 + 32
```
::

A property without `@x.setter` is automatically read-only (`t.fahrenheit = 100` raises `AttributeError`). You can also attach `@x.deleter` to intercept `del obj.x`.

### The infinite-recursion trap

Inside a `celsius` getter or setter, reading or assigning `self.celsius` invokes the property itself again until `RecursionError` hits. Always store backing state under a distinct name like `self._celsius`:

::code-wrapper{language="python"}
```python
class Broken:
    @property
    def age(self) -> int:
        return self.age  # BUG: calls the age getter recursively forever!
```
::

## `functools.cached_property` — Compute Once, Shadow in `__dict__`

`@cached_property` computes a value on first read and writes the result directly into `instance.__dict__["total"]`. Why is repeat access so fast? Because `cached_property` is a **non-data descriptor** (only defines `__get__`), so once `"total"` exists in `instance.__dict__`, CPython returns the dict entry immediately without calling the descriptor again!

::code-wrapper{language="python"}
```python
from functools import cached_property

class Report:
    def __init__(self, amounts: list[int]) -> None:
        self.amounts = amounts

    @cached_property
    def total(self) -> int:
        return sum(self.amounts)

r = Report([10, 20])
print(r.total)         # 30 (computed once, stored in r.__dict__["total"])
r.amounts.append(100)
print(r.total)         # 30 — STALE! __dict__ shadows the descriptor forever
```
::

Only use `cached_property` on immutable inputs, or explicitly invalidate with `r.__dict__.pop("total", None)` when source data mutates.

## The Descriptor Protocol (`__set_name__`, `__get__`, `__set__`)

When multiple attributes share identical validation rules, copy-pasting `@property` getters and setters gets noisy. A custom descriptor factors that rule into a single reusable class stored once on the owner class.

::code-wrapper{language="python"}
```python
class Positive:
    def __set_name__(self, owner: type, name: str) -> None:
        self.storage_name = f"_{name}"

    def __get__(self, instance: object, owner: type | None = None):
        if instance is None:
            return self
        return getattr(instance, self.storage_name)

    def __set__(self, instance: object, value: float) -> None:
        if value <= 0:
            raise ValueError(f"{self.storage_name[1:]} must be > 0")
        setattr(instance, self.storage_name, value)
```
::

Attach `Positive()` to as many fields or classes as you need:

::code-wrapper{language="python"}
```python
class LineItem:
    price = Positive()
    qty = Positive()

    def __init__(self, price: float, qty: float) -> None:
        self.price, self.qty = price, qty  # both validated via Positive.__set__
```
::

### Data vs Non-Data Descriptor Lookup Order

CPython resolves `obj.attr` in strict priority order:

| Priority | Category | Defines | Beats `obj.__dict__`? | Examples |
|---|---|---|---|---|
| 1 | **Data descriptor** on `type(obj)` | `__get__` + (`__set__` or `__delete__`) | **Yes** | `@property` (even read-only!), `Positive` |
| 2 | **Instance attribute** | Entry in `obj.__dict__` | — | `self.x = 1`, cached `cached_property` |
| 3 | **Non-data descriptor** / class attr | Only `__get__` (or plain value) | **No** | Regular methods (`def f`), `@cached_property` |

Because plain functions are non-data descriptors (their `__get__` creates bound methods), assigning `obj.method = custom_fn` overrides a method on one instance, whereas `@property` always wins over `obj.__dict__`.

## `__slots__` — Compact Fixed-Layout Instances

By default, every Python instance allocates a dynamic `__dict__` hash table (~100+ bytes overhead). Declaring `__slots__` replaces `__dict__` with a compact C array of pointer slots, cutting RAM by 40–60% when instantiating millions of rows or graph nodes.

::code-wrapper{language="python"}
```python
class Pixel:
    __slots__ = ("x", "y", "_color")  # list backing field, NOT property name!

    def __init__(self, x: int, y: int, color: int) -> None:
        self.x, self.y, self._color = x, y, color

    @property
    def color(self) -> int:
        return self._color
```
::

### The inheritance trap with `__slots__`

Every subclass in an inheritance hierarchy must declare its own `__slots__` (use `__slots__ = ()` if it adds no new fields). Omitting `__slots__` on a subclass silently re-attaches a per-instance `__dict__`!

::code-wrapper{language="python"}
```python
class Base:
    __slots__ = ("a",)

class LeakyChild(Base):
    pass                  # BUG: silently regains __dict__!

class TightChild(Base):
    __slots__ = ("b",)    # OK: only adds slot "b", still no __dict__
```
::

## 💡 Tips & Tricks

- **Idiom**: Assign `self.field = field` (not `self._field = field`) inside `__init__` whenever `@field.setter` enforces invariants so construction cannot bypass validation.
- **Debug**: Use `inspect.getattr_static(obj, "x")` when writing debuggers, serializers, or test helpers that must inspect attributes without firing `@property` or `@cached_property` side effects.
- **Idiom**: In custom `__get__(self, instance, owner)`, always guard `if instance is None: return self` so inspecting `MyClass.attr` returns the descriptor object instead of crashing on `None`.
- **Performance**: On Python 3.10+, `@dataclass(slots=True)` auto-generates `__slots__` alongside `__init__`, `__repr__`, and `__eq__` without manual slot lists.
- **Safety**: Never store per-instance state on `self` inside a descriptor (`self.value = x`) — one descriptor instance is shared across **every** instance of the owner class! Store data on `instance` instead.

## ⚠️ Edge Cases & Gotchas

- **Gotcha**: `cached_property` requires a writable `instance.__dict__`. On a `__slots__` class without `"__dict__"` in `__slots__`, first access raises `TypeError: No '__dict__' attribute on '...' instance to cache '...' property`.
- **Safety**: If a `@property` getter raises `AttributeError` internally (e.g., from a typo like `self.usr.name`), `getattr(obj, "prop", default)` and `hasattr(obj, "prop")` silently swallow that bug and pretend `"prop"` does not exist!
- **Gotcha**: Listing a `@property` name inside `__slots__` (e.g., `__slots__ = ("radius",)` alongside `@property def radius`) causes a class-creation `ValueError` conflict because both create class-level descriptors under `"radius"`.
- **Gotcha**: `cached_property` never auto-invalidates when underlying mutable attributes change — readers keep receiving the first cached snapshot from `__dict__`.
- **Portability**: Slotted classes without `"__weakref__"` in `__slots__` cannot be targets of `weakref.ref(obj)` (`TypeError: cannot create weak reference`).

## 🔍 Spot the Bug

Two `Order` instances exist at the same time, yet changing `o2.discount` silently overwrites `o1.discount`! Find the descriptor bug.

::code-wrapper{language="python"}
```python
class ClampedPercent:
    def __get__(self, instance: object, owner: type | None = None) -> float:
        return self._val
    def __set__(self, instance: object, value: float) -> None:
        self._val = max(0.0, min(100.0, value))

class Order:
    discount = ClampedPercent()

o1, o2 = Order(), Order()
o1.discount, o2.discount = 10.0, 50.0
print(o1.discount)
```
::

<details>
<summary>Answer</summary>

Prints `50.0` instead of `10.0`! `discount = ClampedPercent()` creates **one single descriptor instance** on the `Order` class. Storing `self._val` inside `__set__` saves the value on the shared descriptor object (`self`) rather than on the individual `Order` (`instance`).

Fix: capture the field name with `__set_name__` and store per-instance state on `instance`:

::code-wrapper{language="python"}
```python
class ClampedPercent:
    def __set_name__(self, owner: type, name: str) -> None:
        self._slot = f"_{name}"
    def __get__(self, instance: object, owner: type | None = None):
        return self if instance is None else getattr(instance, self._slot)
    def __set__(self, instance: object, value: float) -> None:
        setattr(instance, self._slot, max(0.0, min(100.0, value)))
```
::

</details>
