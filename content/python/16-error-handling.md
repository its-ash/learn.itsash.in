---
title: "16 — Error Handling"
description: "`try`/`except`/`else`/`finally`, exception hierarchy, `raise ... from`."
section: "Intermediate"
tags: ["error", "handling"]
---

# 16 — Error Handling

Python embraces **EAFP** (*Easier to Ask Forgiveness than Permission*): attempt the operation directly and handle precise failure modes when CPython unwinds the frame stack. Treating exceptions as structured domain signals — with surgical `try` scopes, strict subclass ordering, and `raise ... from` causal chains — separates resilient services from fragile codebases that swallow real bugs.

**Practice goal** · Handle a missing file separately from permission errors.

## Quick prediction

What happens here, and why?

::code-wrapper{language="python"}
```python
print(issubclass(FileNotFoundError, OSError))
```
::

<details>
<summary>Check your reasoning</summary>

Prints `True`. `FileNotFoundError` and `PermissionError` both inherit from `OSError`. Always list narrower subclasses before broader parent classes in `except` chains, or the parent handler swallows them first.

</details>

## Surgical `try` / `except` / `else` / `finally`

Keep `try` wrapped around **only** the single operation that can fail for the expected reason. Put the happy-path follow-up in `else` (so unexpected bugs in follow-up code aren't misclassified by your `except`), and put guaranteed cleanup in `finally`.

::code-wrapper{language="python"}
```python
def parse_port(raw: str) -> int | None:
    try:
        port = int(raw)          # ONLY the line that can raise ValueError
    except ValueError:
        return None
    else:
        return port              # runs ONLY when try succeeded (not guarded by except)
    finally:
        pass                     # runs ALWAYS — on return, break, or uncaught exception
```
::

### Never `return` inside `finally` — and watch `except as e` scope

A `return` inside `finally` hijacks control flow, overriding any `try` return value and **silently discarding in-flight exceptions** (Python 3.14+ emits `SyntaxWarning` for this):

::code-wrapper{language="python"}
```python
def swallowed() -> str:
    try:
        1 / 0
    finally:
        return "all good!"  # BUG: ZeroDivisionError vanishes completely!

print(swallowed())          # 'all good!'
```
::

Also note that CPython automatically deletes the `as e` variable at the end of the `except` block to break reference cycles between the exception's `__traceback__` and local stack frames:

::code-wrapper{language="python"}
```python
saved = None
try:
    1 / 0
except ZeroDivisionError as e:
    saved = e               # copy to outer variable if needed later
# print(e)                  # NameError: name 'e' is not defined
```
::

## Exception Hierarchy & Clause Ordering

CPython matches `except` clauses top-to-bottom via `isinstance()`. Note the critical split at the root of the tree:

| Base Class | Key Subclasses | Should application code catch it? |
|---|---|---|
| `BaseException` | `SystemExit`, `KeyboardInterrupt`, `GeneratorExit` | **No** — let Ctrl+C, `sys.exit()`, and generator cleanup terminate cleanly |
| `Exception` | All standard runtime errors below | Only at top-level boundaries (with logging) |
| `LookupError` | `KeyError`, `IndexError` | Yes, when key/index absence is expected |
| `OSError` | `FileNotFoundError`, `PermissionError`, `TimeoutError`, `ConnectionError` | Yes — catch specific subclasses first! |
| `ValueError` / `TypeError` | `UnicodeDecodeError` (subclass of `ValueError`) | Catch `ValueError` on untrusted input parsing |

**❌ Naive**: Bare `except:` (which catches `BaseException`, blocking Ctrl+C and hiding `NameError` typos!) or putting a parent exception above its child:

::code-wrapper{language="python"}
```python
try:
    open("/root/secret.txt")
except OSError:
    print("generic OS error")    # WINS FIRST for every OSError subclass!
except PermissionError:
    print("dead code")           # UNREACHABLE — PermissionError IS an OSError
```
::

**✅ Pro**: Order `except` clauses from narrowest subclass to broadest parent, and group equivalent transient errors in a tuple:

::code-wrapper{language="python"}
```python
try:
    open("/missing/file.txt")
except FileNotFoundError:
    print("create default config")
except PermissionError:
    print("check file ownership")
except (ConnectionError, TimeoutError) as e:
    print(f"transient I/O failure: {e}")
```
::

## Domain Exceptions, Structured Data & `raise ... from`

Define one base `AppError(Exception)` per service or library and attach structured fields (not just formatted strings) so HTTP/CLI boundaries can serialize machine-readable error responses without regex-parsing error messages.

When translating low-level errors into domain exceptions, always chain with `raise ... from e` so `__cause__` preserves the original root-cause traceback (or `from None` to deliberately hide noisy internal details).

::code-wrapper{language="python"}
```python
class AppError(Exception):
    """Base error for this service."""

class ConfigLoadError(AppError):
    def __init__(self, path: str) -> None:
        self.path = path
        super().__init__(f"Failed to load config: {path}")

def load_config(path: str) -> str:
    try:
        with open(path, encoding="utf-8") as f:
            return f.read()
    except FileNotFoundError as e:
        raise ConfigLoadError(path) from e  # sets __cause__ explicitly
```
::

## `ExceptionGroup` & `except*` (Python 3.11+) and `assert` Pitfalls

Concurrent tasks (such as `asyncio.TaskGroup`) can fail with multiple unrelated exceptions simultaneously. `except*` splits and handles matching sub-exceptions out of an `ExceptionGroup` while letting unhandled ones continue propagating:

::code-wrapper{language="python"}
```python
try:
    raise ExceptionGroup("batch", [ValueError("bad id"), TimeoutError("db slow")])
except* ValueError as eg:
    print("bad inputs:", eg.exceptions)
except* TimeoutError as eg:
    print("retryable:", eg.exceptions)
```
::

Finally, **never use `assert` for input validation or auth checks**. Running Python with `-O` (`PYTHONOPTIMIZE=1`) strips every `assert` statement from bytecode at compile time!

::code-wrapper{language="python"}
```python
def apply_discount(pct: float) -> float:
    # assert 0 <= pct <= 100   # BUG: completely deleted under `python -O`!
    if not (0 <= pct <= 100):
        raise ValueError(f"pct out of range: {pct}")
    return pct / 100
```
::

## 💡 Tips & Tricks

- **Debug**: In Python 3.11+, call `e.add_note(f"item_id={item_id}")` inside an `except` block before re-raising — attaches rich context to the traceback without wrapping or losing the original exception type!
- **Debug**: Use `logger.exception("Failed job")` inside `except` blocks instead of `logger.error(e)` — `str(e)` discards the entire stack trace, and `str(KeyError("id"))` literally prints just `'id'`.
- **Idiom**: Prefer `with resource:` (or `contextlib.suppress(FileNotFoundError)`) over manual `try`/`finally` lock releases and `try`/`except: pass` blocks.
- **Safety**: At HTTP/RPC worker boundaries where you must catch `except Exception:`, never leak raw internal tracebacks or SQL errors to external clients — log internally and return a sanitized error payload.
- **Performance**: `try` blocks with **no** raised exception have near-zero overhead in Python 3.11+ ("zero-cost exceptions" via side tables), making EAFP faster than pre-checking `if key in d:` on hit-heavy paths.

## ⚠️ Edge Cases & Gotchas

- **Safety**: Bare `except:` catches `KeyboardInterrupt`, `SystemExit`, and `MemoryError`, preventing operators from stopping runaway processes and disguising `NameError` typos as expected failures.
- **Gotcha**: `return`, `break`, or `continue` inside `finally` silently discards any active exception being unwound — never jump out of `finally`.
- **Gotcha**: Mutating a local primitive variable inside `finally` (`x = 2`) does **not** alter an already-evaluated `return x` expression from `try`, because the return object reference was pushed onto the value stack before `finally` ran.
- **Safety**: `python -O` removes all `assert` statements from compiled `.pyc` bytecode — any security check or side effect placed inside `assert` vanishes in optimized runs.
- **Gotcha**: `except*` handlers always bind an `ExceptionGroup` wrapper (`eg.exceptions`), never a single bare exception instance, even when only one sub-exception matched.

## 🔍 Spot the Bug

A retry helper is meant to retry flaky network calls 3 times. Why does a simple variable typo take 3 attempts and hide its own line number?

::code-wrapper{language="python"}
```python
def retry(fn, attempts: int = 3):
    for _ in range(attempts):
        try:
            return fn()
        except Exception:
            pass
    raise RuntimeError("All attempts exhausted")

def fetch_status() -> str:
    paylod = {"status": "ok"}
    return payload["status"]  # typo: paylod vs payload
```
::

<details>
<summary>Answer</summary>

`payload` raises `NameError` — a deterministic bug no retry can ever fix. Because `retry` catches `Exception` without chaining or filtering, it retries the broken function 3 times, discards the `NameError` and its traceback, and raises an opaque `RuntimeError("All attempts exhausted")`.

Fix: catch **only** transient transport exceptions and chain the final failure with `raise ... from last_err`:

::code-wrapper{language="python"}
```python
def retry(fn, attempts: int = 3):
    last_err: Exception | None = None
    for _ in range(attempts):
        try:
            return fn()
        except (ConnectionError, TimeoutError) as e:
            last_err = e
    raise RuntimeError("All attempts exhausted") from last_err
```
::

Now `NameError` crashes immediately on attempt 1 with the exact line number.

</details>
