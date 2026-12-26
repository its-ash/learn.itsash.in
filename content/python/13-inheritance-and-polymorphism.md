---
title: "13 — Inheritance & Polymorphism"
description: "MRO/C3 linearization, `super()`, abstract base classes."
section: "Intermediate"
tags: ["inheritance", "polymorphism"]
---

# 13 — Inheritance & Polymorphism

Every method call in Python is dynamically dispatched through a deterministic lookup list computed at class-creation time called the **Method Resolution Order (`__mro__`)**. Instead of naive depth-first searches that break on diamond hierarchies, CPython uses **C3 linearization** so every ancestor runs at most once and subclasses always take precedence over bases. Understanding how `super()` walks that MRO — and when composition, duck typing, or Abstract Base Classes (`abc.ABC`) beat deep inheritance trees — separates clean extensible frameworks from brittle mixin tangles.

**Practice goal** · Wire cooperative mixins cleanly with `super()`, enforce contracts with `ABC`, and guard numeric checks against `bool` subclasses.

## Quick prediction

What happens here, and why?

::code-wrapper{language="python"}
```python
print(isinstance(True, int), issubclass(bool, int), True + True)
```
::

<details>
<summary>Check your reasoning</summary>

Prints `True True 2`. For historical compatibility from before Python had a dedicated boolean type, `bool` is a direct subclass of `int` (`bool.__mro__` is `(bool, int, object)`). Any validator accepting `int` must explicitly reject `bool` (`isinstance(x, int) and not isinstance(x, bool)`).

</details>

## Polymorphism & Dynamic Dispatch

In Python, calling `self.speak()` inside a base class method always dispatches starting from `type(self).__mro__` — the runtime class of the actual instance — with no `virtual` keyword required:

::code-wrapper{language="python"}
```python
class Animal:
    def __init__(self, name: str) -> None:
        self.name = name
    def speak(self) -> str: raise NotImplementedError
    def greet(self) -> str: return f"{self.name}: {self.speak()}"

class Dog(Animal):
    def speak(self) -> str: return "Woof"

class Cat(Animal):
    def speak(self) -> str: return "Meow"

print([pet.greet() for pet in (Dog("Rex"), Cat("Nyx"))])
```
::

## `super()` & Initialization Order

`super()` delegates to the next implementation in the MRO so subclasses can extend parent setup and behavior instead of duplicating it:

::code-wrapper{language="python"}
```python
class Employee:
    def __init__(self, name: str, base_pay: int) -> None:
        self.name, self.base_pay = name, base_pay

class Manager(Employee):
    def __init__(self, name: str, base_pay: int, bonus: int) -> None:
        super().__init__(name, base_pay)  # initializes self.name & self.base_pay
        self.bonus = bonus
```
::

### The Overridden-Hook-in-`__init__` Trap

Because `self.setup()` inside `Base.__init__` dispatches to `Child.setup()`, any child attribute assigned *after* `super().__init__()` will not exist yet when `Child.setup()` fires!

::code-wrapper{language="python"}
```python
class Base:
    def __init__(self) -> None:
        self.setup()               # dispatches to Child.setup() immediately!
    def setup(self) -> None: pass

class Child(Base):
    def __init__(self) -> None:
        self.ready: list[int] = [] # ✅ MUST initialize before super().__init__()!
        super().__init__()
    def setup(self) -> None:
        self.ready.append(1)
```
::

## Multiple Inheritance, C3 MRO & Diamonds

When `D(B, C)` inherits from two classes sharing a common ancestor `A`, CPython's C3 linearization flattens the diamond so `B` and `C` both run before `A`, and `A` appears only once:

::code-wrapper{language="python"}
```python
class A:
    def tag(self) -> str: return "A"
class B(A):
    def tag(self) -> str: return f"B->{super().tag()}"
class C(A):
    def tag(self) -> str: return f"C->{super().tag()}"
class D(B, C):
    def tag(self) -> str: return f"D->{super().tag()}"

print([cls.__name__ for cls in D.__mro__])  # ['D', 'B', 'C', 'A', 'object']
print(D().tag())                            # D->B->C->A
```
::

Notice `super().tag()` inside `B` called **`C.tag()`**, not `A.tag()`! `super()` never means "my direct base class" — it means **"the next class after me in `type(self).__mro__`."**

If you specify contradictory base orderings (such as `class Bad(A, B)` when `B` already subclasses `A`), Python fails fast at class-definition time with `TypeError: Cannot create a consistent method resolution order (MRO)`.

## Cooperative Mixins

Mixins add focused orthogonal behavior (`AuditMixin`, `CacheMixin`) across unrelated classes. For cooperative `super()` chains to work, **every** class in the chain before `object` must forward `super()`:

::code-wrapper{language="python"}
```python
class LogMixin:
    def save(self) -> list[str]:
        return ["log", *super().save()]  # forwards along MRO

class ValidateMixin:
    def save(self) -> list[str]:
        return ["validate", *super().save()]

class BaseRecord:
    def save(self) -> list[str]:
        return ["db_write"]

class Order(LogMixin, ValidateMixin, BaseRecord): pass
print(Order().save())                    # ['log', 'validate', 'db_write']
```
::

## Abstract Base Classes (`abc.ABC`) vs Duck Typing

Raising `NotImplementedError` only catches missing methods when someone actually calls that code path in production. Inheriting from `abc.ABC` with `@abstractmethod` blocks instantiation of incomplete subclasses immediately at `ClassName()` call time:

::code-wrapper{language="python"}
```python
from abc import ABC, abstractmethod

class Storage(ABC):
    @abstractmethod
    def put(self, key: str, data: bytes) -> None: ...

class MemoryStorage(Storage):
    def put(self, key: str, data: bytes) -> None:
        self._last = (key, len(data))

# Storage()            # TypeError: Can't instantiate abstract class Storage
s = MemoryStorage()    # ✅ allowed because put() is implemented
```
::

| Approach | Enforcement Time | Inheritance Needed? | Best For |
|---|---|---|---|
| **Duck typing** | Call time (`AttributeError`) | No | Small internal functions & scripts |
| **`typing.Protocol`** | Static type-checker (`ty`/`mypy`) | No | Decoupled structural interfaces |
| **`abc.ABC`** | Runtime instantiation (`TypeError`) | Yes | Plugin systems & shared base logic |

## 💡 Tips & Tricks

- **Architecture**: Prefer **composition ("has-a")** over **inheritance ("is-a")** whenever you only want to reuse helper code — injecting a `Transport` object into an `ApiClient` avoids exposing 30 internal transport methods on your client API.
- **Typing**: Decorate overridden subclass methods with `@typing.override` (Python 3.12+, PEP 698) so your type checker catches misspelled base method names immediately!

::code-wrapper{language="python"}
```python
from typing import override

class CustomDog(Dog):
    @override
    def speak(self) -> str: return "Arf!"
```
::

- **Idiom**: Pass a tuple of types to `isinstance(val, (int, float))` instead of chaining `or` checks.
- **Debug**: Inspect `[c.__name__ for c in MyClass.mro()]` in a REPL whenever mixin execution order surprises you.

## ⚠️ Edge Cases & Gotchas

- **Broken Cooperative `__init__` Chain**: A mixin that defines `def __init__(self)` *without* calling `super().__init__(*args, **kwargs)` silently halts initialization for every sibling class placed to its right in the MRO!
- **Shared Instance Namespace**: All classes in an inheritance hierarchy share **one** `self.__dict__`. If both `Base` and `Sub` assign `self._state`, they overwrite each other unless mangled with double underscores (`self.__state`).
- **`ABC` Checks Method Names, Not Signatures**: Implementing `def put(self)` on a subclass of `Storage` satisfies `@abstractmethod` at instantiation time even though `key` and `data` parameters are missing — pair `ABC` with a static type checker to enforce signatures!
- **`bool` Passes `isinstance(x, int)`**: Guard integer-count validators explicitly so `True` and `False` don't sneak through as `1` and `0`:

::code-wrapper{language="python"}
```python
def is_strict_int(val: object) -> bool:
    return isinstance(val, int) and not isinstance(val, bool)

print(is_strict_int(5), is_strict_int(True))  # True False
```
::

## 🔍 Spot the Bug

A plugin framework combines `CacheMixin` and `MetricsMixin`. Why does `Plugin("auth")` crash with `AttributeError: 'Plugin' object has no attribute 'hits'`?

::code-wrapper{language="python"}
```python
class CacheMixin:
    def __init__(self, *a, **kw) -> None:
        self.cache: dict[str, str] = {}

class MetricsMixin:
    def __init__(self, *a, **kw) -> None:
        super().__init__(*a, **kw); self.hits = 0

class Plugin(CacheMixin, MetricsMixin):
    def __init__(self, name: str) -> None:
        super().__init__(); self.name = name
print(Plugin("auth").hits)
```
::

<details>
<summary>Answer</summary>

`Plugin.__mro__` is `[Plugin, CacheMixin, MetricsMixin, object]`. `Plugin.__init__` calls `super().__init__()`, entering `CacheMixin.__init__`. Because `CacheMixin.__init__` forgot to call `super().__init__(*args, **kwargs)`, the MRO chain stops dead — `MetricsMixin.__init__` never runs, so `self.hits` is never created!

Add `super().__init__(*args, **kwargs)` to `CacheMixin.__init__` so every mixin forwards control cleanly down the MRO:

::code-wrapper{language="python"}
```python
class CacheMixin:
    def __init__(self, *args, **kwargs) -> None:
        super().__init__(*args, **kwargs)
        self.cache: dict[str, str] = {}
```
::

</details>
