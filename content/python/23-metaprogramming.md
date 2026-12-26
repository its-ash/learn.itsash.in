---
title: "23 — Metaprogramming"
description: "Metaclasses, `__init_subclass__`, class decorators, `__getattr__`, `__set_name__`."
section: "Advanced"
tags: ["metaprogramming"]
---

# 23 — Metaprogramming

Metaprogramming is how frameworks like Pydantic, SQLAlchemy, Django ORM, and `dataclasses` make declarative class definitions feel effortless without repetitive boilerplate. Under the hood, a `class` statement in Python is executable runtime code that builds a namespace dictionary and hands it to `type`—because classes themselves are ordinary objects in memory! A pro treats metaprogramming as an escalation ladder: reach for **class decorators**, **`__init_subclass__`**, and **`__set_name__`** 95% of the time, reserving custom **metaclasses** and **`__getattribute__`** only when nothing simpler can intercept the exact moment you need.

**Practice goal** · Move a generated default from the class to an instance.

## Quick prediction

What happens here, and why?

::code-wrapper{language="python"}
```python
Row = type("Row", (), {"tags": []})
a, b = Row(), Row()
a.tags.append("urgent")
print(b.tags)
```
::

<details>
<summary>Check your reasoning</summary>

Prints `['urgent']`. Three-argument `type(name, bases, namespace)` builds a class dynamically—equivalent to `class Row: tags = []`. Because `tags` lives in the *class* dictionary rather than per-instance `self.tags` inside `__init__`, every instance shares the exact same list!

</details>

## Classes Are Objects Built by `type`

In Python, `42` is an instance of `int`, and `int` (along with every normal class you write) is an instance of `type`:

::code-wrapper{language="python"}
```python
class Dog:
    pass

print(type(Dog), isinstance(Dog, type))  # <class 'type'> True

# Dynamic class creation: type(name, bases_tuple, namespace_dict)
Cat = type("Cat", (), {"speak": lambda self: "Meow!"})
print(Cat().speak())                     # Meow!
```
::

## The Escalation Ladder: Pick the Lightest Hook

Beginners jump straight to metaclasses and hit `TypeError: metaclass conflict` as soon as two base classes combine. Pros climb this ladder from top to bottom:

| Mechanism | When It Runs | Best Use Case |
|---|---|---|
| `@class_decorator` | Once, right after `class` finishes | Adding/wrapping methods (`@dataclass`, `@total_ordering`) |
| `__init_subclass__` | Whenever a *subclass* is defined | Plugin auto-registration, enforcing subclass invariants |
| `__set_name__` | At class creation on each descriptor | ORM fields/validators learning their own attribute name |
| `metaclass=...` | During class object construction | Controlling namespace dict order/rewriting before class exists |

### 1. `__init_subclass__` (Replaces 80% of Metaclasses)

Auto-registering plugins or validating required class attributes takes five clean lines without touching `type`:

::code-wrapper{language="python"}
```python
class Plugin:
    registry: dict[str, type["Plugin"]] = {}

    def __init_subclass__(cls, *, kind: str, **kwargs: object) -> None:
        super().__init_subclass__(**kwargs)
        Plugin.registry[kind] = cls

class JSONPlugin(Plugin, kind="json"):
    pass

print(Plugin.registry)  # {'json': <class '...JSONPlugin'>}
```
::

### 2. `__set_name__` (Self-Aware Descriptors)

Descriptors (like ORM `Column()` or validated fields) automatically learn which attribute name they were assigned to when the owning class body finishes executing:

::code-wrapper{language="python"}
```python
class Positive:
    def __set_name__(self, owner: type, name: str) -> None:
        self.storage = f"_{name}"  # fires automatically at class creation!

    def __get__(self, obj: object, owner: type | None = None) -> object:
        return self if obj is None else getattr(obj, self.storage)

    def __set__(self, obj: object, value: int) -> None:
        if value <= 0: raise ValueError(f"{self.storage[1:]} must be > 0")
        setattr(obj, self.storage, value)

class Order:
    qty = Positive()               # __set_name__(Order, "qty") runs right here
```
::

### 3. Class Decorators (Composable & Explicit)

Class decorators take a finished class object, augment it, and return it—and unlike metaclasses, you can stack three of them cleanly without inheritance conflicts:

::code-wrapper{language="python"}
```python
def auto_repr[T: type](cls: T) -> T:
    def __repr__(self: object) -> str:
        kvs = ", ".join(f"{k}={v!r}" for k, v in vars(self).items())
        return f"{cls.__name__}({kvs})"
    cls.__repr__ = __repr__
    return cls

@auto_repr
class Point:
    def __init__(self, x: int, y: int) -> None:
        self.x, self.y = x, y

print(Point(3, 4))  # Point(x=3, y=4)
```
::

### 4. Metaclasses: Intercepting Class Construction Itself

A metaclass subclasses `type` and overrides `__new__` to inspect or rewrite `namespace` *before* the class object is born. Remember: this runs **once at import/definition time**, not when instances are created:

::code-wrapper{language="python"}
```python
class UpperConstMeta(type):
    def __new__(mcs, name: str, bases: tuple[type, ...], ns: dict[str, object]):
        rebuilt = {(k if k.startswith("__") else k.upper()): v for k, v in ns.items()}
        return super().__new__(mcs, name, bases, rebuilt)

class Env(metaclass=UpperConstMeta):
    port = 8080

print(Env.PORT, hasattr(Env, "port"))  # 8080 False
```
::

## Dynamic Attribute Hooks: `__getattr__` vs `__getattribute__` vs `__setattr__`

Confusing Python's attribute lookup hooks causes either silent typo-masking bugs or instant `RecursionError`:

- **`__getattr__(self, name)`**: Runs **only as a fallback** when normal lookup (`self.__dict__` → class → MRO) fails. Fast for normal attributes!
- **`__getattribute__(self, name)`**: Runs on **every single attribute read**, existing or not. Must delegate via `object.__getattribute__(self, name)`.
- **`__setattr__(self, name, value)`**: Runs on **every single assignment**, including inside `__init__`. Must store via `object.__setattr__(self, name, value)`.

### Caching lazy attributes with `__getattr__`

If your `__getattr__` computes a lazy attribute without storing it directly onto `self`, `__getattr__` will fire repeatedly on every read:

::code-wrapper{language="python"}
```python
class LazySettings:
    _DEFAULTS = {"host": "localhost", "port": 5432}

    def __getattr__(self, name: str) -> object:
        if name not in self._DEFAULTS:
            raise AttributeError(f"{type(self).__name__!r} has no attribute {name!r}")
        val = self._DEFAULTS[name]
        setattr(self, name, val)  # caches in self.__dict__ so next read skips __getattr__!
        return val
```
::

### Avoiding infinite recursion in `__setattr__`

Writing `self.x = val` inside `__setattr__` calls `__setattr__` again until the stack explodes:

::code-wrapper{language="python"}
```python
class Immutable:
    def __init__(self, x: int) -> None:
        object.__setattr__(self, "x", x)  # bypasses custom __setattr__

    def __setattr__(self, name: str, value: object) -> None:
        raise AttributeError(f"cannot mutate {name!r} on Immutable instance")
```
::

## 💡 Tips & Tricks

- **Idiom**: Reach for `@dataclass` (or `@dataclass(frozen=True, slots=True)`), `__init_subclass__`, and `functools.cached_property` before writing custom descriptors or metaclasses.
- **Safety**: In `__getattr__`, always raise `AttributeError(name)` for unrecognized names—never return `None` unconditionally, or internal typos (`self.itmes` instead of `self.items`) turn into baffling `NoneType` errors far away, and `hasattr(obj, "anything")` becomes permanently `True`!
- **Debug**: When a framework class behaves mysteriously, inspect `type(MyModel)` (reveals its metaclass), `MyModel.__mro__` (inheritance lookup chain), and `vars(MyModel)` (attributes owned directly by that class).
- **Performance**: Cache lazy properties directly in `instance.__dict__[name] = val` (which shadows non-data descriptors and bypasses `__getattr__` on future reads at C speed).
- **Portability**: If you *must* define a metaclass that mixes with `abc.ABC`, inherit from `abc.ABCMeta` instead of raw `type` so subclasses don't crash with `TypeError: metaclass conflict`.

## ⚠️ Edge Cases & Gotchas

- **Dunder methods bypass instance `__dict__` and `__getattr__`**: `len(obj)`, `str(obj)`, and `obj[k]` look up `__len__`, `__str__`, and `__getitem__` directly on `type(obj)` in C slots—attaching `obj.__len__ = ...` to an instance or delegating dunders via `__getattr__` silently fails!
- **Metaclass conflict in multiple inheritance**: `class C(A, B)` raises `TypeError: metaclass conflict` if `type(A)` and `type(B)` are unrelated metaclasses. Class decorators and `__init_subclass__` never suffer from this.
- **`__getattribute__` intercepts `self.__dict__` too**: Reading `self.__dict__` inside `__getattribute__` triggers `__getattribute__(self, "__dict__")` recursively! Always call `object.__getattribute__(self, name)`.
- **`__slots__` breaks `instance.__dict__` caching**: Patterns like `functools.cached_property` write into `instance.__dict__`; on a `__slots__` class without `"__dict__"` in its slots, accessing a `cached_property` raises `TypeError: No '__dict__' attribute`.
- **Never key descriptor caches by `id(instance)`**: Once an instance is garbage-collected, CPython immediately recycles its memory address (`id`) for brand-new objects, serving stale cached data to unrelated instances (or leaking memory if you store strong references to `instance` instead of `weakref.WeakKeyDictionary` or `instance.__dict__`).

## 🔍 Spot the Bug

This `@CachedProp` descriptor caches an expensive computation per instance, yet after `r1` is deleted, a brand-new `r2` occasionally returns `r1`'s old total without recomputing! Why?

::code-wrapper{language="python"}
```python
class CachedProp:
    def __init__(self, fn):
        self.fn, self.cache = fn, {}

    def __get__(self, obj, owner=None):
        if obj is None: return self
        if id(obj) not in self.cache:
            self.cache[id(obj)] = self.fn(obj)
        return self.cache[id(obj)]
```
::

<details>
<summary>Answer</summary>

`id(obj)` is only unique among objects alive **at the exact same moment**. As soon as `r1` is garbage-collected, CPython reuses its freed memory address for a newly allocated `Report` instance `r2`, causing `id(r2) == old_id(r1)` and returning `r1`'s stale cached value!

Store the computed value directly on `obj.__dict__` using `__set_name__` (just like stdlib `functools.cached_property`), so its lifetime matches `obj` and subsequent lookups hit `obj.__dict__` in O(1) without even invoking `__get__`:

::code-wrapper{language="python"}
```python
class CachedProp:
    def __init__(self, fn): self.fn = fn
    def __set_name__(self, owner, name): self.name = name

    def __get__(self, obj, owner=None):
        if obj is None: return self
        val = obj.__dict__[self.name] = self.fn(obj)
        return val
```
::

</details>
