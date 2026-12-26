---
name: Python
category: Languages
icon: "ph:file-py"
order: 2
title: Learn Python — From Zero to Pro
description: A clear, beginner-friendly, pro-depth Python curriculum. 28 chapters covering CPython execution, data structures, OOP, decorators, async, typing, testing, packaging, performance, and security through short, punchy examples and real-world edge cases.
---

# 🐍 Learn Python — From Zero to Pro

Welcome to the Python track. Whether you are writing your first script or shipping production web services and data pipelines, this course takes you from first principles to CPython internals without burying you in giant walls of boilerplate code.

## What `python` Really Is

Python is a high-level, dynamically typed language built around a clean, consistent object model: **everything is a heap-allocated object, and variables are simply labels pointing to those objects**. When you run a `.py` file, CPython compiles your source into compact bytecode and executes it on a virtual machine backed by battle-tested C data structures. That design makes Python the universal glue language for backend APIs, AI/ML engineering, data infrastructure, automation, and security tooling.

## How Will I Learn This? (The Beginner-to-Pro Roadmap)

Every chapter teaches through **short, runnable 1–12 line snippets**, instant predictions, and side-by-side **Naive vs. Pro** comparisons:

1. **Phase 1 — Foundations (01–09)**: Build an unshakeable mental model of names vs. objects, mutability, truthiness, functions, strings, and Python's built-in collections (`list`, `tuple`, `dict`, `set`, and lazy generators).
2. **Phase 2 — Functions & Object Model (10–15)**: Master first-class functions, closures, decorators, classes, method resolution order (MRO), dunder protocols, and descriptors.
3. **Phase 3 — Errors, Modules & I/O (16–18)**: Structure multi-file packages cleanly, handle exceptions without hiding bugs, and cross text/binary boundaries safely.
4. **Phase 4 — Advanced Runtime & Concurrency (19–23)**: Understand the iterator/context-manager protocols, static typing (`mypy`/`Protocol`), the GIL, threads vs. processes, `asyncio`, and metaprogramming.
5. **Phase 5 — Production Engineering (24–28)**: Test with `pytest`, manage environments with `uv` and `pyproject.toml`, profile and optimize hot paths, harden code against security vulnerabilities, and build capstone projects.

**How to study**: Run every snippet in a terminal REPL (`python3` or `ipython`). Before opening any `<details>` answer block, force yourself to predict what Python will print—catching your own wrong assumptions is the fastest way to level up.

## What Separates a Beginner from a Pro in `python`

- **Object references over "variable boxes"**: Beginners get burned when mutating a list changes another variable; pros picture pointers to `PyObject` structs and know exactly when an operation mutates in place (`+=` on a `list`) versus rebinds a name (`+=` on a `tuple`).
- **Definition-time vs. call-time execution**: Beginners hit the mutable default argument trap (`def f(x=[])`) and late-binding closure bugs; pros know `def` is an executable statement that evaluates defaults once and captures closure cells by reference.
- **Pushing work into C**: Beginners write slow bytecode `for` loops to count, filter, or concatenate strings; pros delegate hot loops to C-backed built-ins (`sum`, `any`, `"".join`, `dict` lookups, `itertools`).
- **Explicit protocols & boundaries**: Pros decode `bytes` to `str` at I/O edges with explicit `encoding="utf-8"`, check `is None` instead of falsiness when `0` or `""` are valid values, and lean on duck-typed protocols and context managers (`with`).

## Prerequisites

- Basic comfort opening a terminal and editing text files (no prior Python knowledge required).
- Python **3.11+** installed (Python 3.12+ recommended via `uv` or `pyenv` — Chapter 01 walks you through setup step by step).
- Any modern editor (VS Code with the Python/Pylance extension or PyCharm).

## Quick Tooling Bootstrap

Install `uv` to manage Python versions, virtual environments, and developer tools in seconds:

::code-wrapper{language="bash"}
```bash
curl -LsSf https://astral.sh/uv/install.sh | sh
uv python install 3.12
uv venv .venv && source .venv/bin/activate
uv pip install ruff mypy pytest pytest-cov ipython
```
::

## Curriculum

### Part I — Foundations

| # | Topic | Why It Matters |
|---|---|---|
| 01 | [Introduction & Setup](/python/01-introduction-and-setup) | Bytecode & CPython VM, the GIL, `uv`/`pyenv` virtualenvs, REPL tricks, `.py` vs `.pyc`. |
| 02 | [Variables & Data Types](/python/02-variables-and-data-types) | Names as labels, mutability, `int`/`float`/`bool`/`None` quirks, `is` vs `==`, duck typing. |
| 03 | [Operators & Expressions](/python/03-operators-and-expressions) | Floor division & modulo math, short-circuit operands, in-place `+=` traps, walrus `:=`. |
| 04 | [Control Flow](/python/04-control-flow) | `if`/`elif`, `for`/`while`, loop `else` ("no-break"), structural `match`/`case` & capture traps. |
| 05 | [Functions](/python/05-functions) | First-class functions, `/` and `*` signatures, mutable default trap, late-binding closures. |
| 06 | [Strings & Text](/python/06-strings-and-text) | Unicode code points vs bytes, slicing, f-strings, `encode`/`decode`, safe regex validation. |
| 07 | [Lists & Tuples](/python/07-lists-and-tuples) | Mutability, slicing, shallow vs deep copies, tuple unpacking, reference-multiplication traps. |
| 08 | [Dictionaries & Sets](/python/08-dictionaries-and-sets) | Hash tables, insertion order, `defaultdict`, `Counter`, set algebra, hashability rules. |
| 09 | [Comprehensions & Generators](/python/09-comprehensions-and-generators) | List/dict/set comprehensions, lazy `yield` pipelines, `yield from`, memory-safe iteration. |

### Part II — Functions & OOP

| # | Topic | Why It Matters |
|---|---|---|
| 10 | [Functional Programming](/python/10-functional-programming) | `lambda`, `map`/`filter`, `functools` (`partial`, `lru_cache`, `singledispatch`), `operator`. |
| 11 | [Closures & Decorators](/python/11-closures-and-decorators) | `nonlocal` cells, `functools.wraps`, stateful & parameterized decorators, execution order. |
| 12 | [Classes & Objects](/python/12-classes-and-objects) | `__init__`, instance vs class attributes, `@dataclass`, `classmethod` vs `staticmethod`. |
| 13 | [Inheritance & Polymorphism](/python/13-inheritance-and-polymorphism) | MRO & C3 linearization, cooperative `super()`, composition over inheritance, ABCs. |
| 14 | [Magic Methods & Protocols](/python/14-magic-methods-and-protocols) | `__repr__`, `__eq__`/`__hash__` contract, container dunders, structural duck-typed protocols. |
| 15 | [Properties & Descriptors](/python/15-properties-and-descriptors) | `@property`, computed attributes, the descriptor protocol (`__get__`/`__set__`), `__slots__`. |

### Part III — Error Handling & Modules

| # | Topic | Why It Matters |
|---|---|---|
| 16 | [Error Handling](/python/16-error-handling) | `try`/`except`/`else`/`finally`, exception hierarchy, `raise ... from`, custom domain errors. |
| 17 | [Modules & Packages](/python/17-modules-and-packages) | `sys.path`, `sys.modules` caching, relative vs absolute imports, breaking circular imports. |
| 18 | [File I/O & Serialization](/python/18-file-io-and-serialization) | `with open()`, `pathlib.Path`, UTF-8 defaults, `json`, `csv`, and why `pickle` is unsafe. |

### Part IV — Advanced Language Features

| # | Topic | Why It Matters |
|---|---|---|
| 19 | [Iterators & Context Managers](/python/19-iterators-and-context-managers) | `__iter__`/`__next__`, exhaustion bugs, `__enter__`/`__exit__`, `@contextmanager`, `ExitStack`. |
| 20 | [Type Hints & Typing](/python/20-type-hints-and-typing) | Modern generics (`type`, `[T]`), `Union`/`\|`, `Protocol`, `TypedDict`, `Callable`, `mypy`. |
| 21 | [Concurrency: Threading & Multiprocessing](/python/21-concurrency-threading-and-multiprocessing) | The GIL, I/O threads vs CPU processes, `concurrent.futures`, locks, queues, shared memory. |
| 22 | [Async / Await](/python/22-async-await) | Event loop mechanics, coroutines vs `Task`s, `TaskGroup`/`gather`, blocking-call pitfalls. |
| 23 | [Metaprogramming](/python/23-metaprogramming) | `__new__`, `__init_subclass__`, class decorators, metaclasses, dynamic attribute hooks. |

### Part V — Production Engineering

| # | Topic | Why It Matters |
|---|---|---|
| 24 | [Testing](/python/24-testing) | `pytest` idioms, fixtures, parametrization, `monkeypatch`/`unittest.mock`, coverage traps. |
| 25 | [Packaging & Virtual Environments](/python/25-packaging-and-virtual-environments) | `venv`, `pyproject.toml`, `src/` layout, lockfiles with `uv`, building & publishing wheels. |
| 26 | [Performance & Optimization](/python/26-performance-and-optimization) | `cProfile`, algorithmic complexity, vectorization, `memoryview`, `__slots__`, C/Rust extensions. |
| 27 | [Security](/python/27-security) | Injection defenses, `secrets` vs `random`, safe deserialization, path traversal, SSRF & ReDoS. |
| 28 | [Exercises & Projects](/python/28-exercises-and-projects) | Progressive hands-on drills and end-to-end capstone builds from CLI tools to async services. |

## Tailored Study Advice

- **Brand new to programming**: Go sequentially from **01 → 09**, typing every snippet into your REPL. Pay special attention to **⚠️ Edge Cases & Gotchas**—knowing mutability and reference rules early saves months of confusion.
- **Coming from JavaScript / TypeScript**: Watch out for block-less scoping (`if`/`for` variables live in the enclosing function), mutable default arguments (**05**), strict truthiness (`[]` and `{}` are falsy!), and the GIL (**01**, **21–22**).
- **Coming from Java / C# / Go**: Lean into duck typing and EAFP (`try`/`except`) instead of defensive `isinstance` chains (**02**), then read **20 (Type Hints)** and **14 (Protocols)** to bring static type safety into your workflow.
- **Data scientists & ML engineers**: Skim **02–04**, then focus hard on **05**, **09–11** (generators & decorators), **16–19** (clean error handling, packaging, context managers), and **25–26** (`uv` environments & profiling).

## Companion References

- [Python 3 Official Documentation](https://docs.python.org/3/) — authoritative library and data-model reference.
- [Python Enhancement Proposals (PEPs)](https://peps.python.org/) — especially [PEP 8](https://peps.python.org/pep-0008/) (style), [PEP 20](https://peps.python.org/pep-0020/) (Zen of Python), and [PEP 484](https://peps.python.org/pep-0484/) (type hints).
- [CPython Source Repository](https://github.com/python/cpython) — readable C and Python standard-library implementations.
