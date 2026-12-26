---
title: "25 — Packaging & Virtual Environments"
description: "`venv`, `pyproject.toml`, PEP 735 dependency groups, `uv`, lockfiles, PyPI publishing."
section: "Advanced"
tags: ["packaging", "virtual-environments", "uv", "pyproject"]
---

# 25 — Packaging & Virtual Environments

Python's `import` system searches one `site-packages` directory per interpreter—so without environment isolation, upgrading `pydantic` for Project B silently breaks Project A on the exact same machine. Under the hood, a virtual environment is simply a lightweight directory containing a `pyvenv.cfg` file, a symlinked `python` binary, and its own private `site-packages` folder. Today, pros declare all metadata and tooling inside a single **`pyproject.toml`**, separate dev tools via **PEP 735 `[dependency-groups]`**, and manage interpreters, virtualenvs, and cryptographic lockfiles (`uv.lock`) in milliseconds with **`uv`**.

**Practice goal** · Verify a virtual environment from inside a running script.

## Quick prediction

What happens here, and why?

::code-wrapper{language="python"}
```python
import sys
print(sys.prefix != sys.base_prefix)
```
::

<details>
<summary>Check your reasoning</summary>

Prints `True` whenever Python is running inside a virtual environment (`venv` or `uv`), and `False` on the base/system interpreter. `sys.base_prefix` always points to the underlying global Python installation, while `sys.prefix` points to `.venv`—making this the definitive runtime check regardless of shell prompt decorations.

</details>

## Virtual Environments (`venv`) & Classic Shell Traps

Modern Linux distros and macOS Homebrew enforce **PEP 668** (`error: externally-managed-environment`), outright blocking global `pip install` so you never corrupt OS tools. Always isolate per project in `.venv/`:

::code-wrapper{language="bash"}
```bash
python3 -m venv .venv
source .venv/bin/activate          # Windows PowerShell: .venv\Scripts\Activate.ps1
python -m pip install httpx        # always prefer `python -m pip` over bare `pip`!
deactivate
```
::

Why `python -m pip` instead of bare `pip`? And what else catches newcomers off guard?

- **PATH mismatch**: Bare `pip` can resolve to a stale global `pip` binary if `PATH` is misconfigured in CI or a subshell; `python -m pip` guarantees installation into the exact interpreter `python` runs.
- **Unquoted `[dev]` in `zsh`**: `pip install -e .[dev]` fails in macOS `zsh` (`no matches found`) because `[...]` is a shell glob. Always quote extras: `python -m pip install -e ".[dev]"`.
- **Moving or renaming a venv breaks it**: `.venv/bin/pip` hardcodes absolute shebang paths at creation time. Never `mv` or commit `.venv/` to Git—delete and recreate it from your lockfile.
- **No `activate` needed in scripts/cron**: Executing `.venv/bin/python app.py` directly automatically binds to `.venv`'s `site-packages` without running `source activate`.

## Why `pyproject.toml` + Lockfiles Replaced `requirements.txt`

Historically, teams ran `pip freeze > requirements.txt`, dumping direct dependencies (`httpx`) alongside every transitive sub-dependency (`idna`, `certifi`, `anyio`) in one flat list with no separation between production and dev packages—or worse, wrote unpinned package names that resolved differently every week!

Modern Python separates **human intent** (`pyproject.toml` with version ranges and PEP 735 `[dependency-groups]`) from **exact machine reproducibility** (`uv.lock`, committed to Git):

::code-wrapper{language="toml"}
```toml
[project]
name = "orders-service"
version = "1.4.0"
requires-python = ">=3.12"
dependencies = ["httpx>=0.28,<1.0", "pydantic>=2.10,<3.0"]

[project.scripts]
orders-cli = "orders_service.cli:main"

[dependency-groups]
dev = ["pytest>=8.3", "ruff>=0.9"]

[build-system]
requires = ["uv_build>=0.6,<0.7"]
build-backend = "uv_build"
```
::

### `src/` Layout vs Flat Layout

Place importable package code under `src/<package_name>/__init__.py` rather than at the repository root. A root-level `orders_service/` folder gets picked up implicitly via `sys.path[0] == ""` when you run `pytest` locally—hiding broken packaging metadata (`missing files in wheel`) until deployment fails in CI!

## `uv`: The Unified Modern Workflow

`uv` replaces `pyenv`, `venv`, `pip`, `pip-tools`, `pipx`, and `twine` with a single Rust binary that resolves and installs cached environments 10–100x faster:

::code-wrapper{language="bash"}
```bash
uv init --package orders-service && cd orders-service
uv python pin 3.13                 # downloads & pins Python 3.13 automatically if missing
uv add httpx pydantic              # updates pyproject.toml, uv.lock, and .venv
uv add --dev pytest ruff           # adds to [dependency-groups] dev
uv run pytest                      # runs inside .venv automatically (no manual activate!)
uv sync --frozen --no-dev          # deterministic production install in CI / Docker
```
::

| Legacy Command Stack | Modern `uv` Equivalent | Why It Wins |
|---|---|---|
| `pyenv` + `python -m venv .venv` | `uv venv --python 3.13` (or auto via `uv sync`) | Downloads Python builds automatically in seconds |
| `pip install` + `pip freeze` | `uv add <pkg>` + `uv.lock` | Cross-platform hash-pinned lockfile, global dedup cache |
| `source activate && pytest` | `uv run pytest` | Zero forgotten-venv mistakes across terminals |
| `pipx run ruff check` | `uvx ruff check` | Ephemeral isolated CLI execution without polluting project |

*(Working on an existing `poetry` repo? The mental model is identical: `poetry add`, `poetry.lock`, `poetry install --only main`, and `poetry run pytest`.)*

## Version Specifiers & Library vs Application Policy

Know exact PEP 440 version operator behavior—especially `~=`, whose meaning shifts based on how many segments you write:

| Specifier | Equivalent Range | Who Should Use It |
|---|---|---|
| `>=2.7,<3.0` | Any `2.x` from `2.7.0` upward | **Libraries** published to PyPI (avoid over-constraining users) |
| `~=2.7.0` | `>=2.7.0, ==2.7.*` (patch updates only!) | Conservative minor-locked consumers |
| `~=2.7` | `>=2.7, ==2.*` (minor + patch updates!) | Same as `>=2.7,<3.0` — notice the 2-segment vs 3-segment trap! |
| `==2.7.1` (via lockfile) | Exact version + SHA-256 wheel hashes | **Deployed applications** (`uv.lock` / `poetry.lock`) |

## Building & Publishing to PyPI Safely

Building produces two artifacts in `dist/`: an **sdist** (`.tar.gz` source archive) and a **wheel** (`.whl` prebuilt zip ready to unpack directly into `site-packages` with zero build-time compilation):

::code-wrapper{language="bash"}
```bash
uv build                                     # outputs dist/*.whl and dist/*.tar.gz
uv publish --publish-url https://test.pypi.org/legacy/   # rehearse on TestPyPI FIRST!
uv publish                                   # publish to real PyPI (prefer OIDC Trusted Publishing)
```
::

**PyPI versions are immutable forever**: even if you delete a broken `1.4.0` release thirty seconds after uploading, PyPI permanently blocks re-uploading any filename with version `1.4.0`. Always test-install your built wheel from TestPyPI (`uv run --with orders-service --index-url https://test.pypi.org/simple/ python -c "import orders_service"`) before publishing, and use GitHub Actions **Trusted Publishing (OIDC)** instead of long-lived API tokens whenever possible.

## 💡 Tips & Tricks

- **Idiom**: Commit `pyproject.toml` and `uv.lock` (or `poetry.lock`) to Git for every application, and always add `.venv/`, `dist/`, and `__pycache__/` to `.gitignore`.
- **Safety**: Use `uv sync --frozen --no-dev` in production Docker builds and CI—`--frozen` fails the build immediately if someone edited `pyproject.toml` without updating `uv.lock`.
- **Performance**: Set `ENV UV_COMPILE_BYTECODE=1` in production Dockerfiles so `.pyc` files are precompiled during image build rather than slowing down every container cold start.
- **Debug**: When `import foo` loads an unexpected version or missing attribute, run `python -c "import foo; print(foo.__file__)"`—90% of the time you are accidentally running a global interpreter or importing a local `foo.py` file shadowing the library!
- **Idiom**: Use PEP 723 inline script metadata (`# /// script` with `dependencies = ["httpx"]`) at the top of standalone single-file scripts so `uv run script.py` executes them reproducibly anywhere without creating a full project folder.

## ⚠️ Edge Cases & Gotchas

- **Local filenames shadowing stdlib or PyPI packages**: Naming a scratch script `email.py`, `random.py`, `http.py`, or `httpx.py` causes `import httpx` (and internal stdlib imports!) to import *your script* circularly instead of the installed package (`AttributeError: partially initialized module`).
- **`~=2.7` vs `~=2.7.0` segment trap**: Dropping the `.0` widens `~=` from patch-only updates (`2.7.*`) to all minor releases (`2.*`), pulling in minor upgrades you thought you blocked.
- **`[project.optional-dependencies]` vs PEP 735 `[dependency-groups]`**: Extras under `[project.optional-dependencies]` (like `mypkg[postgres]`) are published to PyPI for end users; `[dependency-groups]` (like `dev = ["pytest", "ruff"]`) stay private to your repository and are never exposed as public PyPI extras.
- **Editable install stale entry points**: Adding or renaming `[project.scripts]` CLI commands in `pyproject.toml` does not create new binaries in `.venv/bin/` until you re-run `uv sync` (or `python -m pip install -e .`).
- **Missing non-code data files in wheels**: JSON schemas, SQL migrations, or HTML templates outside `src/<pkg>/` are often excluded from built `.whl` files while passing local editable tests. Always run your test suite against the *built wheel* in CI, not just the editable working tree!

## 🔍 Spot the Bug

A team commits `requirements.txt` so every developer and production container runs the exact same dependencies, yet a fresh deploy on Friday crashes with a breaking transitive change even though zero lines of repo code changed! Why?

::code-wrapper{language="ini"}
```ini
# requirements.txt
fastapi>=0.115
httpx
```
::

::code-wrapper{language="dockerfile"}
```dockerfile
FROM python:3.13-slim
COPY requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt
```
::

<details>
<summary>Answer</summary>

Neither `fastapi>=0.115`, `httpx` (completely unpinned!), nor any of their **transitive dependencies** (`starlette`, `pydantic`, `anyio`, `httpcore`) are pinned to exact versions or hashes. Every `docker build` resolves whatever latest versions were uploaded to PyPI five minutes ago!

Declare human ranges in `pyproject.toml`, commit the fully resolved `uv.lock` (which pins every direct and transitive package version + cryptographic hash), and install with `--frozen`:

::code-wrapper{language="dockerfile"}
```dockerfile
FROM ghcr.io/astral-sh/uv:python3.13-bookworm-slim
WORKDIR /app
COPY pyproject.toml uv.lock ./
RUN uv sync --frozen --no-dev --no-install-project
```
::

</details>
