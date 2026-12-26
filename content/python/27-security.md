---
title: "27 — Security"
description: "`pickle` RCE, `eval` vs `literal_eval`, SQL & shell injection, `secrets`, `argon2`/`bcrypt`, path traversal."
section: "Advanced"
tags: ["security"]
---

# 27 — Security

Most catastrophic security breaches in Python services come from crossing a **trust boundary** without separating **code** from **data**—handing user strings to SQL engines, shells, `eval()`, `pickle.loads()`, or filesystem paths as if they were developer-authored instructions. Under the hood, interpreters and parsers cannot tell where your template ends and an attacker's payload begins once you concatenate strings together. A pro enforces hard structural boundaries: parameterized bind protocols, data-only formats like JSON, CSPRNG tokens via `secrets`, constant-time comparisons, slow password KDFs, and canonicalized path containment checks.

**Practice goal** · Pass a filename containing spaces or shell metacharacters safely as one argument.

## Quick prediction

What happens here, and why?

::code-wrapper{language="python"}
```python
import subprocess

name = "report.txt; echo PWNED"
subprocess.run(["ls", "--", name], check=False)  # shell=False is the default!
```
::

<details>
<summary>Check your reasoning</summary>

`echo PWNED` **never executes**! Passing an argument `list` with `shell=False` invokes `os.execvp` directly at the OS kernel level—no `/bin/sh` ever parses `;`, `|`, or `$(...)`. `ls` simply reports that no literal file named `"report.txt; echo PWNED"` exists (and `"--"` stops leading `-` characters from being parsed as flags!).

</details>

## `pickle` Is Executable Bytecode, Not a Data Format

`pickle` is a stack-based virtual machine whose `__reduce__` protocol tells `pickle.loads()` which arbitrary Python callable and arguments to invoke during deserialization—meaning **unpickling untrusted bytes equals instant Remote Code Execution (RCE)**:

::code-wrapper{language="python"}
```python
import pickle

class Exploit:
    def __reduce__(self):
        return (print, ("arbitrary code executed during pickle.loads!",))

payload = pickle.dumps(Exploit())
pickle.loads(payload)  # runs print(...) — or os.system(...) — BEFORE returning!
```
::

There is **no** safe flag or restricted unpickler that reliably sandboxes untrusted pickle streams (including `torch.load` without `weights_only=True`, `shelve`, or Redis pickle caches exposed to untrusted writers). Across any trust boundary, serialize with **`json`** (validated via Pydantic) or **`safetensors`** for ML weights.

## Never `eval()` / `exec()` Untrusted Input

Attempting to sandbox `eval(expr, {"__builtins__": {}})` fails against Python's object introspection (`().__class__.__base__.__subclasses__()`). Use data-only parsers instead:

::code-wrapper{language="python"}
```python
import ast

# ❌ Vulnerable: full Remote Code Execution on user input
# eval(user_input)

# ✅ Safe literal parsing: accepts ONLY strings, numbers, tuples, lists, dicts, sets, bools, None
data = ast.literal_eval("{'retries': 3, 'tags': ['api', 'prod']}")
```
::

## SQL Injection: Bind Values, Allowlist Identifiers

String-formatting user input into SQL lets quotes (`' OR '1'='1' --`) rewrite the query's AST. Parameterized queries send the SQL structure and bind values in **separate protocol fields** so data can never become SQL syntax:

::code-wrapper{language="python"}
```python
import sqlite3

# ❌ Vulnerable: f-string mixes untrusted data directly into SQL code!
# cur.execute(f"SELECT id FROM users WHERE email = '{email}'")

# ✅ Safe for VALUES: driver binds `(email,)` strictly as data, never syntax
def find_user(cur: sqlite3.Cursor, email: str) -> tuple[int] | None:
    return cur.execute("SELECT id FROM users WHERE email = ?", (email,)).fetchone()
```
::

**Crucial pro caveat**: Bind placeholders (`?`, `%s`, `:val`) only work for **values**, never SQL **identifiers** (table names, column names, `ASC`/`DESC`). Always validate dynamic identifiers against a hardcoded `frozenset` allowlist first:

::code-wrapper{language="python"}
```python
ALLOWED_SORTS = frozenset({"created_at", "price", "name"})

def list_products(cur: sqlite3.Cursor, sort_col: str, category: str) -> list[tuple]:
    if sort_col not in ALLOWED_SORTS:
        raise ValueError(f"disallowed sort column: {sort_col!r}")
    sql = f"SELECT id, name FROM products WHERE category = ? ORDER BY {sort_col} ASC"
    return cur.execute(sql, (category,)).fetchall()
```
::

*(Python 3.14+ also introduces PEP 750 template strings `t"SELECT ... WHERE email = {email}"`, letting libraries inspect interpolated expressions before building parameterized queries—never confuse `t"..."` with raw `f"..."`!)*

## Cryptographic Randomness, Timing Attacks & Password Hashing

Standard `random` uses a deterministic Mersenne Twister whose entire internal state can be mathematically cloned after observing 624 outputs. Security primitives follow three non-negotiable rules:

| Task | ❌ Broken | ✅ Production Standard | Why |
|---|---|---|---|
| Session/reset tokens, API keys | `random.choices(...)` / `uuid.uuid1()` | `secrets.token_urlsafe(32)` | OS CSPRNG (`os.urandom`) vs predictable PRNG |
| Secret/HMAC/token verification | `provided == expected` | `secrets.compare_digest(a, b)` | `==` short-circuits on first mismatch, leaking prefix timing |
| Password storage | `hashlib.sha256(pw)` | `argon2-cffi` (`PasswordHasher`) or `bcrypt` | Fast hashes allow billions of GPU guesses/sec offline |

Generating and verifying tokens in constant time:

::code-wrapper{language="python"}
```python
import secrets

api_token = secrets.token_urlsafe(32)  # 256 bits of cryptographic entropy

def verify_token(provided: str, expected: str) -> bool:
    return secrets.compare_digest(provided.encode(), expected.encode())
```
::

Hashing passwords with a memory-hard KDF (`argon2-cffi`, OWASP's top recommendation) or `bcrypt`:

::code-wrapper{language="python"}
```python
import bcrypt

# ❌ Broken: hashlib.sha256(pw.encode()).hexdigest() — unsalted & GPU-crackable at >10 GH/s!
# ✅ Safe: salted, adaptive slow KDF
pw_hash = bcrypt.hashpw(b"correct-horse-battery-staple", bcrypt.gensalt(rounds=12))
assert bcrypt.checkpw(b"correct-horse-battery-staple", pw_hash)
```
::

## Path Traversal & The Absolute-Path Surprise

Joining an untrusted filename onto a base directory fails in **two** ways—not just `../../etc/passwd`, because in Python `Path("/var/uploads") / "/etc/passwd"` silently discards `/var/uploads` and returns `Path("/etc/passwd")`!

::code-wrapper{language="python"}
```python
from pathlib import Path

BASE_DIR = Path("/var/app/uploads").resolve()

def safe_upload_path(untrusted_name: str) -> Path:
    target = (BASE_DIR / untrusted_name).resolve()
    if not target.is_relative_to(BASE_DIR) or target == BASE_DIR:
        raise ValueError("path traversal blocked")
    return target
```
::

## Supply-Chain & Automated Static Audits

Run `ruff` with Bandit security rules (`S`) plus `pip-audit` on every CI push so vulnerable CVEs and accidental `shell=True` calls never merge:

::code-wrapper{language="bash"}
```bash
uvx ruff check --select S src/     # static AST scan for eval, shell=True, hardcoded secrets, yaml.load
uvx pip-audit                      # checks installed lockfile versions against OSV / PyPA CVE advisories
```
::

## 💡 Tips & Tricks

- **Safety**: Always use `yaml.safe_load(raw)` instead of `yaml.load(raw)`—PyYAML's unsafe loader instantiates arbitrary Python objects (`!!python/object/apply:os.system`) just like `pickle`!
- **Safety**: Pass explicit `timeout=5.0` on **every** outbound HTTP (`httpx.get(..., timeout=5.0)`) and `subprocess.run(..., timeout=10)` call so a stalled upstream or maliciously slow response cannot exhaust all server workers.
- **Idiom**: Use `defusedxml` (or verify XML parser entity expansion defaults) whenever parsing untrusted XML/SVG uploads to block Billion Laughs / XXE attacks, and pass `filter="data"` to `tarfile.extractall(...)` (built-in since Python 3.12, default in 3.14) to prevent Zip-Slip / Tar-Slip symlink escapes.
- **Safety**: Validate untrusted outbound webhook URLs against SSRF: block private/loopback/link-local IP ranges (`ipaddress.ip_address(resolved_ip).is_global`) including cloud metadata `169.254.169.254` *after* DNS resolution.
- **Operations**: Load secrets from environment variables or a secret manager validated at startup via `pydantic-settings`, and never interpolate exception tracebacks or raw config objects into HTTP 500 JSON responses.

## ⚠️ Edge Cases & Gotchas

- **`Path("/base") / "/etc/passwd"` drops `/base` completely**: Both `pathlib.Path` `/` and `os.path.join` reset to root whenever any subsequent segment starts with `/`. Always `.resolve()` both paths and enforce `target.is_relative_to(base_resolved)`.
- **`bcrypt` silently truncates passwords at 72 UTF-8 bytes**: Passwords longer than 72 bytes compare equal on their first 72 bytes in classic `bcrypt` (or raise `ValueError` in `bcrypt >= 5.0`). Prefer `argon2-cffi` (`argon2id`) for new applications.
- **`ast.literal_eval` is not immune to DoS**: While `literal_eval` blocks code execution, feeding it a 10 MB string or 500 levels of nested brackets (`"[" * 500 + "]" * 500`) can trigger `MemoryError` or `RecursionError`—always enforce payload byte-length caps first!
- **Regex ReDoS freezes your worker thread**: Python's `re` engine uses backtracking; catastrophic patterns like `(a+)+$` matched against `"a" * 35 + "!"` lock up 100% CPU for minutes on a single request. Cap input lengths or use linear-time `google-re2` for untrusted patterns/inputs.
- **`assert` statements disappear under `python -O`**: Never enforce auth or permission checks with `assert user.is_admin`! Running Python with optimization flags (`-O` or `PYTHONOPTIMIZE=1`) strips every `assert` from bytecode completely. Always `if not user.is_admin: raise PermissionError(...)`.

## 🔍 Spot the Bug

This login function passes every happy-path unit test, yet an attacker can log in as an administrator without knowing any password—and a leaked database backup immediately compromises every user. Spot both flaws:

::code-wrapper{language="python"}
```python
import sqlite3

def login(conn: sqlite3.Connection, username: str, password: str) -> bool:
    sql = f"SELECT id FROM users WHERE username = '{username}' AND password = '{password}'"
    return conn.execute(sql).fetchone() is not None
```
::

<details>
<summary>Answer</summary>

1. **SQL Injection**: Passing `username = "admin' --"` turns the query into `SELECT id FROM users WHERE username = 'admin' --' AND password = '...'`, commenting out the password check completely and logging straight in as `admin`!
2. **Plaintext password storage**: Comparing `password = ...` directly in SQL means plaintext (or unsalted deterministic) passwords sit in the database.

Fix both with a parameterized query and a salted slow password hash (`bcrypt` or `argon2`):

::code-wrapper{language="python"}
```python
import bcrypt, sqlite3

def login(conn: sqlite3.Connection, username: str, password: str) -> bool:
    row = conn.execute("SELECT pw_hash FROM users WHERE username = ?", (username,)).fetchone()
    return bool(row and bcrypt.checkpw(password.encode(), row[0]))
```
::

</details>
