---
title: "24 — Testing"
description: "`pytest` vs `unittest`, fixtures, parametrization, mocking (`autospec`), coverage."
section: "Advanced"
tags: ["testing", "pytest"]
---

# 24 — Testing

Untested Python is uniquely treacherous because dynamic typing lets broken code paths sit dormant in production until an edge-case payload triggers a `NameError` or `AttributeError` at 3 AM. Under the hood, `pytest` parses your test modules' Abstract Syntax Trees (AST) at import time and rewrites plain `assert` statements so failed comparisons automatically print rich structural diffs of lists, dicts, and sub-expressions. A pro writes fast, isolated, deterministic tests—parametrizing edge cases, injecting clean state via `yield` fixtures, and constraining mocks with `autospec=True` so tests actually fail when real function signatures change.

**Practice goal** · Choose an absolute tolerance for a near-zero measurement.

## Quick prediction

What happens here, and why?

::code-wrapper{language="python"}
```python
import math
print(math.isclose(1e-12, 0.0))
```
::

<details>
<summary>Check your reasoning</summary>

Prints `False`! `math.isclose` defaults to `rel_tol=1e-09, abs_tol=0.0`. Because any percentage of `0.0` is still `0.0`, relative tolerance alone **never** matches zero against a non-zero float. Always pass an explicit `abs_tol=1e-9` (or use `pytest.approx(0.0, abs=1e-9)`).

</details>

## `pytest` vs `unittest`

Standard-library `unittest` ships everywhere with zero dependencies, requiring `TestCase` subclasses and `self.assertEqual(...)` methods. In real-world Python, **`pytest` is the universal standard**—using plain functions, plain `assert`, dependency-injected fixtures, and zero boilerplate:

::code-wrapper{language="python"}
```python
import pytest

def divide(a: float, b: float) -> float:
    if b == 0:
        raise ZeroDivisionError("divisor cannot be zero")
    return a / b

def test_divide_happy_and_error() -> None:
    assert divide(1, 3) == pytest.approx(0.3333333)
    with pytest.raises(ZeroDivisionError, match="cannot be zero"):
        divide(10, 0)
```
::

### Three Assertions That Silently Lie

Watch out for three classic traps that pass green while testing nothing (or fail spuriously):

::code-wrapper{language="python"}
```python
from unittest.mock import Mock

# ❌ 1. Parenthesized tuple assert is ALWAYS truthy (emits SyntaxWarning)!
# assert (1 == 2, "math broke")     # ✅ Fix: assert 1 == 2, "math broke"

# ❌ 2. Bare float equality fails on IEEE-754 binary rounding
# assert 0.1 + 0.2 == 0.3           # ✅ Fix: assert 0.1 + 0.2 == pytest.approx(0.3)

# ❌ 3. Unspecced Mock invents unknown assertion methods as truthy Mock objects!
m = Mock()
assert m.has_been_called_once()     # PASSES even though m was NEVER called!
```
::

*(Note: Python 3.12+ blocks `Mock` typos starting with `assert_`/`assret_`, like `m.assert_called_once_wiht()`, but `has_been_called...` still invents a truthy child `Mock` unless you pass `autospec=True` or `spec=...`!)*

## Fixtures: Composable Setup, Teardown & Isolation

A `@pytest.fixture` function injects dependencies whenever a test lists its name as a parameter. Everything before `yield` is setup; everything after `yield` runs reliably as teardown—even when the test fails:

::code-wrapper{language="python"}
```python
from pathlib import Path
import pytest

@pytest.fixture
def config_file(tmp_path: Path) -> Path:  # tmp_path is a built-in pytest temp-dir fixture
    p = tmp_path / "app.toml"
    p.write_text("port = 8080\n", encoding="utf-8")
    yield p
    # any cleanup after yield runs automatically after each test

def test_reads_port(config_file: Path) -> None:
    assert "8080" in config_file.read_text(encoding="utf-8")
```
::

### Fixture Scopes & the Shared-Mutation Trap

| Scope | Lifetime | Danger |
|---|---|---|
| `"function"` (default) | Fresh per test function | Safest—zero state leaks between tests |
| `"module"` / `"class"` | Shared across one file/class | Mutating a yielded `list`/`dict` corrupts later tests! |
| `"session"` | Once per entire `pytest` run | Only use for read-only data or container boot + per-test DB rollback |

Put shared fixtures in `tests/conftest.py`—`pytest` auto-discovers them across the directory tree with zero imports needed.

## `@pytest.mark.parametrize`: One Test, Every Edge Case

Never write a `for` loop of assertions inside one test (the first failure hides whether the remaining cases also fail). `parametrize` turns every tuple into an independently reported test case:

::code-wrapper{language="python"}
```python
import pytest

def slugify(text: str) -> str:
    return "-".join(text.lower().split())

@pytest.mark.parametrize(
    ("raw", "expected"),
    [
        ("Hello World", "hello-world"),
        ("  spaced   out ", "spaced-out"),
        ("", ""),
    ],
)
def test_slugify(raw: str, expected: str) -> None:
    assert slugify(raw) == expected
```
::

## Mocking: Patch Where It Is *Looked Up*, Not Defined

Suppose `billing.py` imports `charge` directly (`from gateway import charge`). If your test patches `"gateway.charge"`, `billing.py` **still holds its own reference to the real function** and charges a real credit card!

::code-wrapper{language="python"}
```python
# billing.py:
# from gateway import charge
# def checkout(cents: int) -> str: return charge(cents)

from unittest.mock import patch
import billing

def test_checkout() -> None:
    # ❌ Wrong: patch("gateway.charge") misses billing.charge!
    # ✅ Right: patch the name inside the module under test, WITH autospec=True
    with patch("billing.charge", autospec=True, return_value="tx_123") as mock_charge:
        assert billing.checkout(500) == "tx_123"
        mock_charge.assert_called_once_with(500)
```
::

Why `autospec=True`? Without it, a `Mock` happily accepts `billing.charge(500, "extra_deleted_arg")` even after someone removes that parameter from `gateway.charge`, giving you a 100% green test suite and a `TypeError` crash in production.

### Testing Retries & Failures with `side_effect`

Pass a list to `side_effect` so consecutive calls raise exceptions or return values in sequence:

::code-wrapper{language="python"}
```python
from unittest.mock import Mock

flaky = Mock(side_effect=[TimeoutError("try 1"), "ok"])
# Call 1 raises TimeoutError("try 1"); Call 2 returns "ok"
```
::

## Coverage Measures *Execution*, Not *Verification*

Run coverage with `pytest --cov=myapp --cov-report=term-missing` to spot unexecuted branches (`Missing` line numbers). Just remember what coverage actually measures:

::code-wrapper{language="python"}
```python
def apply_discount(price: int) -> int:
    return price - 10

# ❌ 100% line coverage, 0% bug detection — would pass even if function returned 99999!
def test_useless_coverage() -> None:
    apply_discount(100)
```
::

Treat coverage below ~85–90% on core business logic as a map of dark corners, never as proof that covered lines are bug-free.

## 💡 Tips & Tricks

- **Safety**: Always pass `autospec=True` to `unittest.mock.patch(...)` and `create_autospec(RealClass)` for mocks—it enforces real function signatures and blocks invented method typos automatically.
- **Idiom**: Keep `with pytest.raises(Exc, match="regex"):` wrapped around **only the single line** expected to raise, and match the message so an accidental bug on an earlier setup line doesn't make the test falsely pass!
- **Debug**: Iterate fast with `pytest -x --lf -k "checkout"` (`-x` stops on first failure, `--lf` reruns only last failed tests, `-k` filters by name expression) and `--pdb` to drop into the debugger right at the crash frame.
- **Idiom**: Use built-in `pytest` fixtures before writing your own: `tmp_path` (isolated `pathlib.Path` temp directory), `monkeypatch` (`setenv`, `setattr`, `chdir` with automatic undo), and `capsys` (capture `stdout`/`stderr`).
- **Safety**: Enable strict mode in `pyproject.toml` (`addopts = ["--strict-markers", "--strict-config"]`) so a typo like `@pytest.mark.parametrize` vs `@pytest.mark.parametrise` fails immediately instead of silently registering an unknown marker.

## ⚠️ Edge Cases & Gotchas

- **Patching the defining module instead of the importing module**: If `service.py` does `from datetime import date`, patching `"datetime.date"` does nothing to `service.date`—patch `"service.date"` (or pass a `clock` callable via dependency injection).
- **`Mock` vs `MagicMock` dunder methods**: Calling `len(Mock())` or iterating `for x in Mock():` raises `TypeError` because plain `Mock` omits dunder protocols; `MagicMock` pre-populates `__len__` (returns `0`), `__iter__` (empty), and `__enter__`/`__exit__`.
- **Order-dependent tests via shared state**: Mutating module-level dicts, environment variables (without `monkeypatch.setenv`), or `lru_cache`-decorated functions causes tests to pass together and fail randomly under parallel `pytest -n auto` (`pytest-xdist`). Run `pytest-randomly` to flush out hidden coupling.
- **Late-binding time defaults in functions**: `def is_expired(ts, now=datetime.now()):` evaluates `datetime.now()` **once at import time**, making time-sensitive tests fail mysteriously across midnight or freeze on stale timestamps. Default to `None` and compute `now` inside the body.
- **`pytest-asyncio` unawaited async tests**: An `async def test_api():` function without `pytest-asyncio` (or `anyio`) installed and configured is skipped or fails without running your assertions—always verify async tests actually fail when you invert an assertion!

## 🔍 Spot the Bug

This test claims to verify that `charge_with_retry` retries once after a transient `PaymentError`, and it passes—yet `charge_with_retry` could delete its retry loop completely and the test would still pass! Why?

::code-wrapper{language="python"}
```python
from unittest.mock import patch

def charge_with_retry(amount: int) -> dict[str, str]:
    for _ in range(2):
        try:
            return gateway.charge(amount)
        except PaymentError:
            continue
    raise PaymentError("exhausted")

def test_retries_on_failure() -> None:
    with patch("billing.gateway.charge", return_value={"status": "ok"}):
        assert charge_with_retry(100) == {"status": "ok"}
```
::

<details>
<summary>Answer</summary>

Setting `return_value={"status": "ok"}` makes `gateway.charge` succeed on the **very first call**, so the `except PaymentError:` branch and retry iteration never execute!

Use `side_effect` to force a failure on attempt 1 followed by success on attempt 2, use `autospec=True`, and assert `call_count == 2`:

::code-wrapper{language="python"}
```python
def test_retries_on_failure() -> None:
    effects = [PaymentError("declined"), {"status": "ok"}]
    with patch("billing.gateway.charge", autospec=True, side_effect=effects) as m:
        assert charge_with_retry(100) == {"status": "ok"}
        assert m.call_count == 2
```
::

</details>
