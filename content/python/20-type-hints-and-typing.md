---
title: "20 — Type Hints & Typing"
description: "`typing`, generics, `Protocol`, `TypedDict`, `mypy`."
section: "Advanced"
tags: ["type", "hints", "typing"]
---

# 20 — Type Hints & Typing

Python remains dynamically typed at runtime — CPython attaches annotations as metadata (lazily evaluated via `__annotate__` in Python 3.14+ PEP 649) and **never** enforces them during function calls. Static type checkers (`mypy`, `basedpyright`, `ty`, `pyrefly`) analyze your control-flow graph ahead of time to prove `None` dereferences, wrong key types, and broken contracts impossible before code ever deploys, while runtime libraries like Pydantic read those same annotations to validate external data boundaries.

**Practice goal** · Detect a wrong return type before deployment.

## Quick prediction

What happens here, and why?

::code-wrapper{language="python"}
```python
def count() -> int: return "3"
print(count())
```
::

<details>
<summary>Check your reasoning</summary>

Prints `"3"` with zero runtime error! CPython ignores parameter and return annotations during execution. Only running a static type checker in CI (or wrapping boundary data in a runtime validator like Pydantic) catches the `str` vs `int` mismatch.

</details>

## Runtime Reality: Three Traps Every Newcomer Hits

1. **Hints don't coerce or check**: `x: int = "hi"` runs without complaint.
2. **Bare annotations don't create variables**: `y: int` records `"y"` in `__annotations__`, but reading `y` still raises `NameError` until assigned.
3. **Parameterized generics fail `isinstance()`**: You cannot test `isinstance([1, 2], list[int])` at runtime (`TypeError`) because checking element types would cost O(N) on every check.

::code-wrapper{language="python"}
```python
def add(a: int, b: int) -> int:
    return a + b

print(add("py", "thon"))  # 'python' at runtime; static checker flags incompatible "str"!
```
::

## Modern Built-in Generics & `X | None` Traps

Since Python 3.9/3.10, use native `list[int]`, `dict[str, float]`, and `str | None` directly — no `from typing import List, Dict, Optional, Union` needed.

**❌ Naive**: Confusing `str | None` (or `Optional[str]`) with an optional *argument default*. `name: str | None` still **requires** callers to pass an argument!

::code-wrapper{language="python"}
```python
def bad_greet(name: str | None) -> str:
    return f"Hi, {name or 'guest'}"

# bad_greet()  # TypeError: missing 1 required positional argument: 'name'
```
::

**✅ Pro**: Pair `str | None` with an explicit `= None` default, and watch **variance** on input parameters — accept read-only `collections.abc.Sequence[float]` or `Mapping[str, int]` instead of mutable `list[float]` (`list` is invariant, so `list[int]` is rejected where `list[float]` is expected!):

::code-wrapper{language="python"}
```python
from collections.abc import Sequence

def mean(values: Sequence[float], label: str | None = None) -> float:
    return sum(values) / len(values)

print(mean([1, 2, 3]))  # list[int] accepted cleanly because Sequence is covariant!
```
::

## Native PEP 695 Generics & Type Aliases (Python 3.12+)

Python 3.12+ replaces manual `T = TypeVar("T")` and `Generic[T]` imports with clean `[T]` bracket syntax on functions, classes, and `type` aliases (including upper bounds like `[T: float]`):

::code-wrapper{language="python"}
```python
type JSONPrimitive = str | int | float | bool | None

def first[T](items: Sequence[T]) -> T:
    return items[0]

class Stack[T]:
    def __init__(self) -> None:
        self._items: list[T] = []
    def push(self, item: T) -> None:
        self._items.append(item)
    def pop(self) -> T:
        return self._items.pop()
```
::

## `Protocol` — Statically Checked Duck Typing

Unlike `abc.ABC` (which forces third-party classes to inherit from your base class), `typing.Protocol` checks **structural** compatibility: any object possessing matching method names and signatures satisfies the `Protocol` automatically.

::code-wrapper{language="python"}
```python
from typing import Protocol

class SupportsClose(Protocol):
    def close(self) -> None: ...

class CustomSocket:           # NO inheritance from SupportsClose!
    def close(self) -> None:
        print("closed")

def shutdown(res: SupportsClose) -> None:
    res.close()

shutdown(CustomSocket())      # passes static type check + runs cleanly
```
::

Adding `@runtime_checkable` allows `isinstance(obj, SupportsClose)` at runtime, **caveat**: runtime `isinstance` only checks that an attribute named `"close"` exists — it does **not** verify argument or return types!

## `TypedDict`, `Literal`, `Final` & `Any` Contagion

Use `TypedDict` to type fixed-key JSON/dict shapes (zero runtime overhead — it is still a plain `dict` at runtime, with **zero** runtime validation!), `Literal` to constrain discrete string/int modes, and `Final` to forbid reassignment:

::code-wrapper{language="python"}
```python
from typing import Final, Literal, NotRequired, TypedDict

MAX_RETRIES: Final = 3
type Mode = Literal["r", "w", "a"]

class UserPayload(TypedDict):
    id: int
    email: str
    bio: NotRequired[str]  # key may be omitted
```
::

Beware **`Any` contagion**: `Any` disables type checking in *both* directions. If you want a type meaning *"accept anything, but force callers to narrow it with `isinstance` before calling methods"*, use **`object`**, never `Any`:

::code-wrapper{language="python"}
```python
from typing import Any

def unsafe(x: Any) -> int:
    return x.nonexistent_method()  # SILENTLY PASSES mypy! Crashes at runtime.

def safe(x: object) -> int:
    return len(x) if isinstance(x, str) else 0  # type checker enforces narrowing first!
```
::

## Enforcing Strict Checking in `pyproject.toml`

By default, `mypy` ignores the bodies of completely unannotated functions (`def f(x):` treats `x` as implicit `Any`, creating massive blind spots!). Always configure strict checking in `pyproject.toml` and wire your checker (`mypy`, `ty`, or `basedpyright`) into CI:

::code-wrapper{language="toml"}
```toml
[tool.mypy]
python_version = "3.12"
strict = true
warn_unreachable = true
```
::

## 💡 Tips & Tricks

- **Debug**: Drop `reveal_type(expr)` (or `typing.assert_type(expr, ExpectedType)` in 3.11+) into tricky functions to inspect what your type checker inferred; `assert_type` is a safe runtime no-op you can even keep in tests!
- **Idiom**: Annotate parameters with abstract interfaces (`Iterable`, `Sequence`, `Mapping`, `Callable[[int], str]`) and return concrete types (`list[str]`, `dict[str, int]`) so callers get maximum flexibility in and full methods out.
- **Safety**: Use `object` instead of `Any` for unknown payloads (like raw `json.loads(...) -> object`) so static checkers require explicit `isinstance` narrowing before attribute/key access.
- **Performance**: Guard heavy annotation-only imports behind `if TYPE_CHECKING:` so importing your module never pulls unused heavy libraries into memory at startup.
- **Safety**: Pair static hints (`Protocol`, internal functions) with runtime schema validation (`pydantic.BaseModel` or `TypeAdapter`) at untrusted I/O boundaries (HTTP JSON, env vars, queues).

## ⚠️ Edge Cases & Gotchas

- **Gotcha**: Unannotated `def helper(x):` parameters default to `Any` under non-strict `mypy`, silently letting broken calls pass without errors — enable `strict = true` (or `disallow_untyped_defs = true`).
- **Gotcha**: `list[T]` is **invariant**: `list[Dog]` is **not** a subtype of `list[Animal]` (because a function taking `list[Animal]` could `.append(Cat())` into the caller's `list[Dog]`!). Use `Sequence[Animal]` for read-only lists.
- **Safety**: `TypedDict` performs **zero** runtime key or type checking — `u: UserPayload = {"id": "wrong"}` runs unchallenged at runtime until downstream math crashes or corrupts data.
- **Gotcha**: `@runtime_checkable` on a `Protocol` only checks `hasattr` on method names during `isinstance()`, completely ignoring parameter counts and types — and slows `isinstance()` on protocols with many members.
- **Gotcha**: Writing `tags: list[str] = []` in a function signature adds a type hint **without** fixing Python's shared mutable default bug — still default to `tags: list[str] | None = None`!

## 🔍 Spot the Bug

This helper passes code review because it looks fully annotated, and developers expect `users.get(uid)` to be safe — yet production crashes with `AttributeError`. What two things went wrong?

::code-wrapper{language="python"}
```python
def format_handle(uid: int, users: dict[int, str]) -> str:
    handle: str | None = users.get(uid)
    return "@" + handle.lower()

print(format_handle(1, {1: "Ada"}))
print(format_handle(99, {1: "Ada"}))
```
::

<details>
<summary>Answer</summary>

Two failures combined:
1. **In code**: `users.get(99)` returns `None`, and `None.lower()` raises `AttributeError: 'NoneType' object has no attribute 'lower'`. Annotating `handle: str | None` only *documents* nullability — it does not guard it at runtime.
2. **In workflow**: Nobody ran the type checker in CI! `mypy` / `ty` / `basedpyright` immediately flags `Item "None" of "str | None" has no attribute "lower" [union-attr]`.

Fix: narrow `None` explicitly (type checkers narrow `handle` from `str | None` to `str` automatically after the guard) and enforce the type checker in CI:

::code-wrapper{language="python"}
```python
def format_handle(uid: int, users: dict[int, str]) -> str:
    handle = users.get(uid)
    return "@unknown" if handle is None else f"@{handle.lower()}"
```
::

</details>
