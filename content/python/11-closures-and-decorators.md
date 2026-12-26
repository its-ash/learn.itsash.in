---
title: "11 — Closures & Decorators"
description: "`nonlocal`, writing decorators, parameterized decorators."
section: "Intermediate"
tags: ["closures", "decorators"]
---

# 11 — Closures & Decorators

Whenever a nested function references a variable from an enclosing function, CPython boxes that variable inside a heap-allocated `cell` object attached to the function's `__closure__` tuple so the state survives long after the outer stack frame pops. **Decorators** build directly on closures: `@decorator` is compile-time syntax that passes a newly defined function or class through a higher-order wrapper to inject logging, retries, auth checks, or registration cleanly without touching core business logic.

**Practice goal** · Freeze per-iteration loop bindings cleanly and author metadata-preserving decorators with optional arguments.

## Quick prediction

What happens here, and why?

::code-wrapper{language="python"}
```python
print([fn() for fn in [lambda: i for i in range(3)]])
```
::

<details>
<summary>Check your reasoning</summary>

Prints `[2, 2, 2]`. Closures capture **cell references to variable names**, not value snapshots! All three lambdas point to the single comprehension variable `i`, which equals `2` once the loop finishes. Bind `lambda i=i: i` (default arguments evaluate eagerly at definition time) to print `[0, 1, 2]`.

</details>

## How Closures Work Under the Hood

Each call to `make_multiplier` allocates a fresh `cell` holding its own `factor`, which you can inspect directly via `__closure__`:

::code-wrapper{language="python"}
```python
def make_multiplier(factor: int):
    def multiply(x: int) -> int:
        return x * factor              # factor lives in a heap cell
    return multiply

double, triple = make_multiplier(2), make_multiplier(3)
print(double(5), triple(5))            # 10 15
print(double.__closure__[0].cell_contents)  # 2
```
::

## `nonlocal` — Rebinding Enclosing Variables

Mutating a captured mutable object (`items.append(x)`) works without any keyword because the variable name itself isn't rebound. **Reassigning** (`count += 1`) tells CPython's compiler that `count` is a brand-new local variable, causing `UnboundLocalError` unless declared `nonlocal`:

::code-wrapper{language="python"}
```python
def make_counter():
    count = 0
    def step() -> int:
        nonlocal count                 # without this: UnboundLocalError!
        count += 1
        return count
    return step

tick = make_counter()
print(tick(), tick())                  # 1 2
```
::

## Fixing the Loop Late-Binding Trap

Whenever you create callbacks inside a `for` loop, force an eager per-iteration binding using either a default parameter (`i=i`) or `functools.partial`:

::code-wrapper{language="python"}
```python
from functools import partial

# ❌ Naive: all lambdas read the final cell value (2)
bad = [lambda: i for i in range(3)]

# ✅ Pro fix 1: default argument captures value at function creation
good_def = [lambda i=i: i for i in range(3)]

# ✅ Pro fix 2: functools.partial freezes arguments eagerly
good_part = [partial(int, i) for i in range(3)]
print([f() for f in bad], [f() for f in good_def], [f() for f in good_part])
```
::

## Writing Clean Decorators

`@timed` above `def work():` is pure syntactic sugar for `work = timed(work)`, executed **once at function-definition (import) time** — while the inner `wrapper` runs on every call. Always apply `@functools.wraps(fn)` and wrap post-call hooks in `try / finally` so failing calls still record telemetry:

::code-wrapper{language="python"}
```python
import time
from functools import wraps

def timed(fn):
    @wraps(fn)
    def wrapper(*args, **kwargs):
        t0 = time.perf_counter()
        try:
            return fn(*args, **kwargs)
        finally:
            print(f"{fn.__name__}: {time.perf_counter() - t0:.4f}s")
    return wrapper
```
::

Not every decorator needs a wrapper function — registration decorators record the function at import time and return `fn` untouched with zero runtime call overhead:

::code-wrapper{language="python"}
```python
ROUTES: dict[str, object] = {}

def get_route(path: str):
    def register(fn):
        ROUTES[path] = fn              # runs once when module loads
        return fn                      # no wrapper overhead at call time!
    return register

@get_route("/health")
def health() -> str: return "ok"
```
::

## Parameterized Decorators (3 Levels)

A decorator that accepts configuration (`@retry(times=3)`) is a **decorator factory**: calling `retry(times=3)` returns `decorator`, which receives `fn` and returns `wrapper`:

::code-wrapper{language="python"}
```python
from functools import wraps

def retry(times: int = 3):
    def decorator(fn):
        @wraps(fn)
        def wrapper(*args, **kwargs):
            for attempt in range(1, times + 1):
                try:
                    return fn(*args, **kwargs)
                except Exception:
                    if attempt == times: raise
        return wrapper
    return decorator
```
::

### Supporting Both `@deco` and `@deco(arg=...)`

Allowing optional parentheses requires a keyword-only config signature with `fn=None`:

::code-wrapper{language="python"}
```python
from functools import wraps

def audit(fn=None, *, tag: str = "INFO"):
    def decorator(f):
        @wraps(f)
        def wrapper(*args, **kwargs):
            print(f"[{tag}] {f.__name__}")
            return f(*args, **kwargs)
        return wrapper
    return decorator if fn is None else decorator(fn)
```
::

## Stacking Order & Stateful Class Decorators

Stacked decorators wrap **bottom-up** (`@a` above `@b` above `def f` compiles to `f = a(b(f))`), which means at call time the **top** decorator's wrapper executes **first**:

::code-wrapper{language="python"}
```python
def tag(name: str):
    return lambda fn: lambda: f"<{name}>{fn()}</{name}>"

@tag("b")
@tag("i")
def greet() -> str: return "hi"

print(greet())                         # <b><i>hi</i></b> — outer 'b' wraps inner 'i'
```
::

Any class implementing `__call__` can act as a stateful decorator — just call `functools.update_wrapper(self, fn)` inside `__init__` so function metadata survives:

::code-wrapper{language="python"}
```python
from functools import update_wrapper

class CountCalls:
    def __init__(self, fn) -> None:
        update_wrapper(self, fn)
        self.fn, self.calls = fn, 0

    def __call__(self, *args, **kwargs):
        self.calls += 1
        return self.fn(*args, **kwargs)
```
::

## 💡 Tips & Tricks

- **Performance**: Move expensive setup (compiling regexes, parsing schemas) into the outer decorator scope so it runs **once at import time**, not inside `wrapper` on every request.
- **Debug**: `@wraps(fn)` sets `wrapper.__wrapped__ = fn` — use `inspect.unwrap(decorated_fn)` in tests to bypass all decorator layers and unit-test the raw function directly!
- **Typing**: On Python 3.12+, type decorators cleanly with PEP 695 parameter specifications (`def logged[**P, R](fn: Callable[P, R]) -> Callable[P, R]:`) so IDEs preserve caller autocomplete.
- **Ordering**: When combining `@lru_cache` with `@timed` or `@get_route`, place `@lru_cache` **closest to `def`** (at the bottom) unless you want every cache hit to avoid firing the outer wrapper.

## ⚠️ Edge Cases & Gotchas

- **Forgetting `return` Inside a Decorator**: If `def broken_deco(fn):` forgets `return wrapper`, Python implicitly returns `None`, turning your decorated function into `None` and crashing at call time with `TypeError: 'NoneType' object is not callable`.
- **Missing Parentheses on Factory Decorators**: Writing `@retry` instead of `@retry()` passes your target function as the `times` integer parameter — often silently succeeding at import time and exploding with a cryptic `TypeError` on the first call!
- **Class-Based Decorators Break Method Binding**: Wrapping an instance method inside a class-based decorator (`CountCalls`) fails to bind `self` unless `CountCalls` also implements `__get__` (the descriptor protocol, covered in Chapter 15):

::code-wrapper{language="python"}
```python
# Without __get__, calling Svc().ping() passes NO `self` to CountCalls.__call__!
# Prefer function-based decorators on methods inside classes.
```
::

- **`nonlocal` Compile-Time Check**: Unlike `global` (which can create a new module attribute), `nonlocal x` raises a `SyntaxError` at compile time if `x` does not already exist in an enclosing function scope.
- **`async def` Needs an `async def` Wrapper**: Wrapping an `async def` coroutine inside a synchronous `def wrapper` returns an un-awaited coroutine object to `try/finally`, causing your `finally` timer or error handler to finish *before* the coroutine even runs!

::code-wrapper{language="python"}
```python
from functools import wraps

def async_logged(fn):
    @wraps(fn)
    async def wrapper(*args, **kwargs):
        return await fn(*args, **kwargs)  # awaits actual execution!
    return wrapper
```
::

## 🔍 Spot the Bug

An API developer writes an `@auth_required` decorator and stacks `@lru_cache` underneath or above it, then notices unauthorized callers receive cached responses from previous admins. Why?

::code-wrapper{language="python"}
```python
from functools import lru_cache, wraps
ROLE = "admin"
def admin_only(fn):
    @wraps(fn)
    def wrapper(*a):
        if ROLE != "admin": raise PermissionError
        return fn(*a)
    return wrapper

@lru_cache(maxsize=32)
@admin_only
def get_secret(doc_id: int) -> str: return f"secret-{doc_id}"
```
::

<details>
<summary>Answer</summary>

Prints `secret-7` twice without raising `PermissionError` for `"guest"`! Because `@lru_cache` sits **above** `@admin_only` (`get_secret = lru_cache(admin_only(get_secret))`), cache hits on `(7,)` return immediately inside `lru_cache` and **completely skip** calling `admin_only`'s wrapper.

Flip the decorator stack so `@admin_only` sits on **top** (outermost), checking permissions on every call *before* hitting `@lru_cache`:

::code-wrapper{language="python"}
```python
@admin_only
@lru_cache(maxsize=32)
def get_secret(doc_id: int) -> str:
    return f"secret-{doc_id}"
```
::

</details>
