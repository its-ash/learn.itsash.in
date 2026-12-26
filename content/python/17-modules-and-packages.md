---
title: "17 — Modules & Packages"
description: "Import system, `__init__.py`, circular imports, `__name__ == '__main__'`."
section: "Advanced"
tags: ["modules", "packages"]
---

# 17 — Modules & Packages

In CPython, `import` is not a compile-time preprocessor include like C's `#include` — it is regular runtime code that searches `sys.path`, creates a `ModuleType` singleton in the `sys.modules` cache, executes the `.py` file top-to-bottom **once**, and binds a variable in your current namespace. Picturing `sys.modules` as a live dictionary of half-built and finished module objects makes circular imports, stale `from x import y` bindings, and stdlib shadowing effortless to diagnose.

**Practice goal** · Compare module identity after two imports.

## Quick prediction

What happens here, and why?

::code-wrapper{language="python"}
```python
import sys; print(sys.modules["sys"] is sys)
```
::

<details>
<summary>Check your reasoning</summary>

Prints `True`. Before executing a module, CPython looks up its dotted name in `sys.modules`. Every subsequent `import` across the entire process receives that exact cached module object without re-running the file.

</details>

## `import x` vs `from x import y` (The Rebinding Trap)

`from config import DEBUG` does **not** create a live alias to `config.DEBUG` — it copies the reference that `config.DEBUG` pointed to at import time into your local module dictionary.

**❌ Naive**: Importing a mutable/rebound flag by value (`from config import DEBUG`) leaves callers reading the stale old reference after `config` reassigns `DEBUG = True`.

::code-wrapper{language="python"}
```python
# config.py
DEBUG = False
def enable_debug() -> None:
    global DEBUG
    DEBUG = True
```
::

::code-wrapper{language="python"}
```python
# app.py
from config import DEBUG, enable_debug
import config

enable_debug()
print(DEBUG, config.DEBUG)  # False True — local DEBUG still points to False!
```
::

**✅ Pro**: Import the module (`import config`) and read `config.DEBUG` whenever module-level attributes can be rebound (or patched in tests).

## Script vs Library: `if __name__ == "__main__":`

When CPython executes a file directly (`python cli.py` or `python -m myapp.cli`), it sets that module's `__name__` global to `"__main__"`. When another module imports it, `__name__` equals its dotted module name (`"myapp.cli"`). Guarding entrypoints prevents side effects from firing on `import`:

::code-wrapper{language="python"}
```python
def add(a: int, b: int) -> int:
    return a + b

if __name__ == "__main__":
    print(add(2, 3))  # runs ONLY on direct execution, never on import
```
::

## Packages, `src/` Layout & Imports

A package is a directory with `__init__.py` (executed once when the package or any submodule is first imported). Keep `__init__.py` thin — expose curated re-exports and `__all__`, never network calls or heavy setup.

Modern projects place packages under `src/` so running tests in the repo root cannot accidentally import un-packaged local folders instead of the installed distribution:

::code-wrapper{language="shell"}
```shell
pyproject.toml
src/
  myapp/
    __init__.py
    models.py
    utils/
      __init__.py
      validation.py
```
::

Prefer **absolute imports** (`from myapp.utils.validation import is_valid`) for clarity and refactor safety; relative imports (`from .validation import is_valid`, `from ..models import User`) work only inside imported package modules:

::code-wrapper{language="python"}
```python
# src/myapp/__init__.py
from myapp.models import User

__all__ = ["User"]  # defines public API surface for IDEs, type checkers, and `import *`
```
::

## Circular Imports — Why They Happen and How to Fix Them

Suppose `a.py` starts with `from b import fb` and `b.py` starts with `from a import fa`:

1. `import a` puts an **empty** `a` module object into `sys.modules["a"]` and runs line 1 (`from b import fb`).
2. `b.py` runs line 1 (`from a import fa`). CPython finds `"a"` already in `sys.modules` — so it does **not** re-enter `a.py` — and tries to read `a.fa`.
3. `a.py` paused on line 1 before `def fa` ever executed! Python raises `ImportError: cannot import name 'fa' from partially initialized module 'a'`.

::code-wrapper{language="python"}
```python
# ❌ Circular crash at top-level import time:
# a.py -> from b import fb
# b.py -> from a import fa  (ImportError: partially initialized module 'a')
```
::

**✅ Fix 1 (Best architecture)**: Extract shared types/helpers into a third leaf module `common.py` imported by both `a` and `b`.

**✅ Fix 2 (Module import / `TYPE_CHECKING`)**: Import the module object (`import a`) and access `a.fa()` inside functions at call time, or guard type-only imports behind `typing.TYPE_CHECKING`:

::code-wrapper{language="python"}
```python
# b.py
from typing import TYPE_CHECKING
import a  # succeeds! sys.modules["a"] already exists

if TYPE_CHECKING:
    from a import UserA  # zero runtime import, no circular crash!

def run() -> int:
    return a.fa() + 1    # looked up at CALL time after both modules finished loading
```
::

## Lazy Package Attributes (PEP 562)

If a top-level package exposes heavy submodules (`myapp.plotting`), defining module-level `__getattr__` in `__init__.py` defers importing heavy dependencies until a caller actually touches that attribute:

::code-wrapper{language="python"}
```python
# myapp/__init__.py
import importlib

def __getattr__(name: str):
    if name == "plotting":
        return importlib.import_module(".plotting", __name__)
    raise AttributeError(f"module {__name__!r} has no attribute {name!r}")
```
::

## 💡 Tips & Tricks

- **Idiom**: Always run package entrypoints with `python -m myapp.worker` rather than `python myapp/worker.py` — `-m` puts the project root on `sys.path[0]` and preserves package context for relative imports.
- **Debug**: Run `python -c "import foo; print(foo.__file__)"` whenever an import behaves unexpectedly to verify which exact file on disk won the `sys.path` search.
- **Performance**: Python 3.15 introduces `lazy import` syntax (PEP 810), and on Python 3.7+ module-level `__getattr__` (PEP 562) cuts CLI startup times dramatically by deferring heavy optional imports.
- **Idiom**: Avoid `from module import *` in production code — it obscures provenance for humans and linters. Still define `__all__` in library modules so static analyzers know your intended public surface.
- **Safety**: Use editable installs (`uv pip install -e .` or `uv run`) instead of mutating `sys.path.insert(0, ...)` inside scripts.

## ⚠️ Edge Cases & Gotchas

- **Gotcha**: Naming a local file after a standard-library module (`json.py`, `queue.py`, `random.py`, `email.py`, `types.py`) shadows the stdlib whenever that file's directory sits at `sys.path[0]`!
- **Gotcha**: Running a file directly (`python pkg/mod.py`) sets `__name__ = "__main__"` and `sys.modules["__main__"]`, while another file doing `import pkg.mod` loads a **second separate copy** under `sys.modules["pkg.mod"]` — duplicating singletons and breaking `isinstance` checks!
- **Gotcha**: `importlib.reload(mod)` re-executes `mod` in place, updating `mod.__dict__`, **but** existing objects or `from mod import OldClass` bindings in other modules keep pointing to the pre-reload definitions.
- **Gotcha**: Relative imports (`from . import sibling`) fail with `ImportError: attempted relative import with no known parent package` when executed as `python pkg/sub.py` instead of `python -m pkg.sub`.
- **Portability**: Omit `__init__.py` only when intentionally building multi-distribution PEP 420 namespace packages; ordinary packages should always include `__init__.py` so tooling resolves roots deterministically.

## 🔍 Spot the Bug

Running `python -m myapp.worker` succeeds, while running `python myapp/worker.py` crashes with an `ImportError` inside stdlib imports. Why?

::code-wrapper{language="python"}
```python
# Directory layout:
# myapp/
#   __init__.py
#   queue.py       <-- project helper file
#   worker.py

# myapp/worker.py
from queue import Queue
print(Queue)
```
::

<details>
<summary>Answer</summary>

Running `python myapp/worker.py` places the script's own directory (`myapp/`) at `sys.path[0]` — **ahead** of Python's standard library! `from queue import Queue` resolves `myapp/queue.py` instead of stdlib `queue`, and fails because `myapp/queue.py` defines no `Queue` (Python 3.11+ even adds a hint suggesting you rename your shadowing file).

Running `python -m myapp.worker` puts the current working directory (above `myapp/`) on `sys.path[0]`, so top-level `queue` resolves cleanly to the standard library while project code lives under `myapp.queue`.

Fix: never name project files after stdlib modules (`rename myapp/queue.py -> myapp/task_queue.py`), and invoke package modules via `python -m`.

</details>
