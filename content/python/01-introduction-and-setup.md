---
title: "01 — Introduction & Setup"
description: "CPython vs PyPy, `pyenv`, the REPL, `.py` vs `.pyc`."
section: "Foundations"
tags: ["introduction", "setup"]
---

# 01 — Introduction & Setup

When you run a Python file, Python does not read your text line by line like a shell script. Under the hood, **CPython** first compiles your `.py` source into compact bytecode instructions and executes them inside a C-based virtual machine. Understanding this two-step pipeline—and isolating every project inside its own virtual environment—prevents 90% of "it works on my machine" dependency, import, and performance headaches in real software.

**Practice goal** · Verify which interpreter owns a package installation and see how CPython compiles and runs your code.

## Quick prediction

What happens here, and why does it protect your environment?

::code-wrapper{language="python"}
```python
import sys; print(sys.executable)
```
::

<details>
<summary>Check your reasoning</summary>

It prints the exact binary path of the active Python interpreter (for example, `/project/.venv/bin/python`). Running `python -m pip install ...` uses this exact interpreter rather than whichever stray `pip` happens to come first on your shell `PATH`.

</details>

## Execution Model: Source → Bytecode → VM

CPython runs your code in two distinct phases:

1. **Compile phase**: Parses the entire `.py` file (catching any `SyntaxError` upfront) and compiles it into **bytecode**.
2. **Evaluation phase**: The **CPython Virtual Machine** executes those bytecode instructions on a stack frame at runtime.

You can inspect the compiled bytecode of any function with the built-in `dis` module:

::code-wrapper{language="python"}
```python
import dis

def add(a, b):
    return a + b

dis.dis(add)
```
::

Notice that `a + b` compiles to a single `BINARY_OP (+)` bytecode instruction, regardless of what types you pass. CPython resolves the types dynamically **when the instruction executes**:

::code-wrapper{language="python"}
```python
def add(a, b):
    return a + b

print(add(1, 2), add("1", "2"), add([1], [2]))  # 3 '12' [1, 2]
print(add(1, "2"))  # TypeError: unsupported operand type(s) for +: 'int' and 'str'
```
::

Because type dispatch happens at runtime, a type bug inside an uncalled function won't crash startup—whereas a `SyntaxError` anywhere in the file aborts compilation before line 1 ever runs:

::code-wrapper{language="python"}
```python
def never_called():
    return 1 + "2"  # latent TypeError, but never executed

print("App started cleanly!")  # runs without issue
```
::

### Implementation Landscape

| Implementation | Engine | Best Use Case |
|---|---|---|
| **CPython** | C bytecode VM (3.13+ adds experimental JIT & free-threading) | Default reference runtime; fastest C/Rust extension ecosystem (`numpy`, `pydantic`). |
| **PyPy** | Tracing JIT compiler (often 4–10× faster on pure-Python loops) | Long-running, CPU-heavy pure-Python services without C-API bottlenecks. |
| **MicroPython** | Compact bytecode VM for microcontrollers | Embedded hardware (ESP32, RP2040) with kilobytes of RAM. |

### The GIL: One Thread Runs Python Bytecode at a Time

In standard CPython builds, the **Global Interpreter Lock (GIL)** ensures only one OS thread executes Python bytecode at a time. Threads still speed up **I/O-bound** work (HTTP calls, database queries) because CPython releases the GIL while waiting on OS sockets, but threads will **not** parallelize pure-Python CPU math:

::code-wrapper{language="python"}
```python
import threading, time

def burn(): sum(i * i for i in range(3_000_000))

t0 = time.perf_counter(); burn(); burn()
t1 = time.perf_counter()
ts = [threading.Thread(target=burn) for _ in range(2)]
for t in ts: t.start()
for t in ts: t.join()
print(f"seq={t1 - t0:.2f}s | 2-threads={time.perf_counter() - t1:.2f}s")
```
::

Both timings finish roughly equal. For CPU-bound parallelism, pros use `multiprocessing` (separate processes, separate GILs — Chapter 21), C/Rust extensions that release the GIL, or Python 3.13+'s experimental free-threaded build (`python3.13t`).

## Environment Setup

Never install project packages into your OS system Python—macOS and Linux system tools rely on it. Modern pros use `uv` (a fast all-in-one Python and virtualenv manager):

::code-wrapper{language="bash"}
```bash
curl -LsSf https://astral.sh/uv/install.sh | sh
uv python install 3.12
uv venv .venv
source .venv/bin/activate
```
::

If your team uses traditional `pyenv` + standard library `venv`, the workflow is:

::code-wrapper{language="bash"}
```bash
pyenv install 3.12 && pyenv local 3.12
python -m venv .venv
source .venv/bin/activate
```
::

Always verify your active interpreter before installing dependencies:

::code-wrapper{language="bash"}
```bash
python -c "import sys; print(sys.executable, sys.prefix != sys.base_prefix)"
python -m pip install ruff pytest
```
::

When `sys.prefix != sys.base_prefix` prints `True`, you are safely isolated inside a virtual environment.

## The REPL (Interactive Prompt)

Running `python` (or `ipython`) with no filename opens an interactive **Read-Eval-Print Loop**. At the prompt, bare expressions print their `repr()` (developer representation) and store the last non-`None` result in `_`:

::code-wrapper{language="python"}
```python
>>> 2 + 2
4
>>> _ * 10
40
>>> "hi"          # REPL displays repr() -> 'hi'
'hi'
>>> print("hi")   # print() writes str() -> hi (and returns None!)
hi
```
::

Watch out for a classic beginner surprise: `print()` writes text to stdout as a side effect, then **returns `None`**:

::code-wrapper{language="python"}
```python
result = print("hello")  # prints: hello
print(result)            # prints: None
```
::

## Running Scripts & the `__main__` Guard

You can execute code directly as a file, inline via `-c`, or interactively after a script finishes via `-i`:

::code-wrapper{language="bash"}
```bash
python hello.py arg1 arg2
python -c "import sys; print(sys.version_info[:2])"
python -i hello.py
```
::

Every Python module has a built-in `__name__` variable. When run directly (`python tools.py`), `__name__` is `"__main__"`. When imported (`import tools`), `__name__` is `"tools"`.

❌ **Naive** (top-level code runs as an unwanted side effect on every `import`):

::code-wrapper{language="python"}
```python
def greet(name):
    return f"Hi {name}"

print(greet("Ada"))  # fires even when a test file runs `import tools`!
```
::

✅ **Pro** (guard entry-point code with `if __name__ == "__main__":`):

::code-wrapper{language="python"}
```python
def greet(name):
    return f"Hi {name}"

if __name__ == "__main__":
    print(greet("Ada"))  # runs ONLY when executed directly
```
::

Note that Python executes an imported module's top-level statements **only once per process**, caching the module object in `sys.modules`. Subsequent `import tools` statements reuse the cached module instantly.

## `.py` vs `.pyc` Bytecode Cache

When you `import mymod`, CPython caches its compiled bytecode in `__pycache__/mymod.cpython-312.pyc` so future startups skip parsing and compiling if `mymod.py` hasn't changed:

::code-wrapper{language="bash"}
```bash
echo 'X = 1' > mymod.py
python -c "import mymod"
ls __pycache__/   # -> mymod.cpython-312.pyc
```
::

Two key nuances pros know:
- **Only imported modules are cached**: The top-level entry script (`python main.py`) is recompiled on every run, which is why entry scripts should stay thin.
- **Startup speed, not runtime speed**: `.pyc` files only skip compilation—the VM executes the exact same bytecode instructions at the exact same speed.

## Performance Mental Model: Bytecode Loop vs. C Built-in

Each iteration of a Python `for` loop pays VM dispatch and reference-counting overhead. Built-in functions like `sum()`, `min()`, `max()`, and `any()` run their loop directly in compiled C:

::code-wrapper{language="python"}
```python
import time
N = 3_000_000

t0 = time.perf_counter()
total = 0
for i in range(N): total += i
t1 = time.perf_counter()
fast = sum(range(N))
print(f"bytecode loop: {t1 - t0:.3f}s | C sum(): {time.perf_counter() - t1:.3f}s")
```
::

Delegating tight loops to C-backed built-ins routinely delivers a **5×–15× speedup** with cleaner code.

## Standard Project Layout

Modern Python projects separate package code inside `src/` and declare metadata in `pyproject.toml` (covered in depth in Chapter 25):

::code-wrapper{language="shell"}
```shell
my-project/
├── pyproject.toml
├── .python-version
├── src/my_project/
│   ├── __init__.py
│   └── main.py
└── tests/
    └── test_main.py
```
::

## 💡 Tips & Tricks

- **Debug**: Run `python -i script.py` to drop straight into an interactive REPL the moment your script finishes (or crashes), with every variable still alive to inspect.
- **Debug**: Drop `breakpoint()` on any line to pause execution in the interactive `pdb` debugger—no `import pdb` needed.
- **Safety**: Always invoke `python -m pip` (or `uv pip`) instead of bare `pip` so packages never land in the wrong interpreter.
- **Tooling**: Need to preview static files fast? Run `python -m http.server 8000` in any directory.
- **Cleanup**: `__pycache__/` folders are pure build artifacts—add `__pycache__/` and `*.py[cod]` to `.gitignore` and delete them anytime.

## ⚠️ Edge Cases & Gotchas

- **Shadowing stdlib modules**: Naming a scratch script `random.py`, `json.py`, or `http.py` shadows Python's standard library because the script's directory sits at `sys.path[0]`:

::code-wrapper{language="python"}
```python
# Inside a file mistakenly named random.py:
import random
print(random.randint(1, 6))  # AttributeError: module 'random' imported itself!
```
::

- **Script path vs. module path**: `python app/main.py` puts `app/` on `sys.path[0]`, whereas `python -m app.main` puts your current working directory on `sys.path[0]`. Always launch multi-file packages via `python -m`.
- **Version comparisons**: Never compare `sys.version` as a string (`"3.10" >= "3.9"` is `False` lexicographically!). Always compare tuples: `sys.version_info >= (3, 11)`.
- **REPL-only `_`**: The automatic `_` last-result variable only exists in the interactive REPL. Inside a `.py` file, `_` is just an ordinary variable name used by convention for throwaway values.
- **Portability**: On Linux/macOS outside an activated venv, `python` may not exist while `python3` does. Use `#!/usr/bin/env python3` in executable shebangs.

## 🔍 Spot the Bug

Given `src/app/__init__.py`, `src/app/utils.py`, and `src/app/main.py` (which contains `from app.utils import helper`), why does this command fail with `ModuleNotFoundError: No module named 'app'`?

::code-wrapper{language="bash"}
```bash
cd project/src/app
python main.py
```
::

<details>
<summary>Answer</summary>

Running `python main.py` places `main.py`'s own directory (`project/src/app`) at `sys.path[0]`. When Python executes `from app.utils import helper`, it searches for an `app/` folder *inside* `project/src/app/`—which doesn't exist.

Run the package as a module from `project/src` instead so `src/` is on `sys.path`:

::code-wrapper{language="bash"}
```bash
cd project/src
python -m app.main
```
::

</details>
