---
title: "18 — File I/O & Serialization"
description: "`open()` modes, `pathlib`, `json`/`pickle`/`csv`, encoding pitfalls."
section: "Advanced"
tags: ["file", "io", "serialization"]
---

# 18 — File I/O & Serialization

Every file on disk is strictly a sequence of raw **bytes**; text only exists in memory after Python's `io.TextIOWrapper` decodes those bytes through a specific character encoding. Treating encodings, buffered file descriptors, `pathlib.Path` objects, and serialization boundaries (`json` vs `pickle`) explicitly prevents silent mojibake, truncated writes, and arbitrary-code-execution vulnerabilities.

**Practice goal** · Round-trip numeric keys without changing their type.

## Quick prediction

What happens here, and why?

::code-wrapper{language="python"}
```python
import json; print(json.loads(json.dumps({1: "x"})))
```
::

<details>
<summary>Check your reasoning</summary>

Prints `{'1': 'x'}`. The JSON specification only permits string keys in objects, so `json.dumps` silently coerces `int`/`bool`/`float` dict keys to strings without reversing that conversion on `json.loads`.

</details>

## `with open(...)` Modes & Explicit `encoding="utf-8"`

| Mode | Behavior | Missing file | Existing file |
|---|---|---|---|
| `"r"` | Read text (default) | `FileNotFoundError` | Reads from byte 0 |
| `"w"` | Write text | Creates | **Truncates to 0 bytes immediately on `open()`!** |
| `"a"` | Append text | Creates | Appends at EOF |
| `"x"` | Exclusive create | Creates | `FileExistsError` (atomic guard!) |
| `"rb"` / `"wb"` | Binary `bytes` I/O | Same as `r`/`w` | No encoding or newline translation (`encoding=` forbidden) |

**❌ Naive**: Bare `open()` without `with` (leaks OS file descriptors and drops buffered writes on exceptions) and without `encoding=` (falls back to OS locale defaults like Windows `cp1252` in older configs):

::code-wrapper{language="python"}
```python
f = open("notes.txt", "w")  # BUG: locale-dependent encoding + leaked if write raises!
f.write("café\n")
f.close()
```
::

**✅ Pro**: Always wrap in `with` and pass `encoding="utf-8"` on every text file operation:

::code-wrapper{language="python"}
```python
with open("notes.txt", "w", encoding="utf-8") as f:
    f.write("café\n")  # flushed and closed deterministically on block exit
```
::

## Streaming Large Files vs Reading Eagerly

Calling `f.read()` or `f.readlines()` loads the entire file into RAM at once. For multi-gigabyte logs or binary blobs, iterate line-by-line or stream fixed-size byte chunks with `:=`:

::code-wrapper{language="python"}
```python
with open("app.log", encoding="utf-8") as f:
    errors = [line.rstrip("\n") for line in f if "ERROR" in line]

with open("archive.bin", "rb") as bf:
    while chunk := bf.read(65536):  # b"" at EOF ends the loop cleanly
        pass
```
::

Remember that file objects maintain a single OS cursor: calling `f.read()` twice in a row returns `""` on the second call unless you rewind with `f.seek(0)`.

## `pathlib.Path` — Cross-Platform Path Objects

Prefer `pathlib.Path` over `os.path` string manipulation. The `/` operator joins segments cleanly across POSIX (`/`) and Windows (`\`), and convenience helpers open, read/write, and close in one call:

::code-wrapper{language="python"}
```python
from pathlib import Path

cfg = Path.home() / ".config" / "myapp" / "settings.json"
cfg.parent.mkdir(parents=True, exist_ok=True)
cfg.write_text('{"debug": true}\n', encoding="utf-8")

print(cfg.stem, cfg.suffix, cfg.exists())  # settings .json True
py_files = list(Path("src").rglob("*.py"))
```
::

## `json` vs `pickle` — Type Fidelity and Security

`json` is a safe, language-agnostic data format, **but** it does not preserve Python-specific types:

- `tuple` `(1, 2)` round-trips back as `list` `[1, 2]`.
- `dict` keys `{1: "a"}` become strings `{"1": "a"}`; `{1: "a", True: "b"}` collapses beforehand because `1 == True` in Python!
- `set`, `bytes`, `Decimal`, and `datetime` raise `TypeError` unless converted via `default=`.
- Default `json.dumps(float("nan"))` emits non-standard `NaN` — pass `allow_nan=False` for strict RFC 8259 JSON.

::code-wrapper{language="python"}
```python
from datetime import datetime, timezone
import json

def to_jsonable(obj: object) -> str:
    if isinstance(obj, datetime):
        return obj.isoformat()
    raise TypeError(f"Not JSON serializable: {type(obj).__name__}")

raw = json.dumps({"ts": datetime.now(timezone.utc)}, default=to_jsonable, allow_nan=False)
```
::

`pickle` serializes arbitrary Python object graphs in binary (`"rb"`/`"wb"`), **but `pickle.loads` is a stack virtual machine capable of executing arbitrary OS commands during deserialization**:

::code-wrapper{language="python"}
```python
import pickle

# NEVER call pickle.load / pickle.loads on untrusted network, user, or shared-cache bytes!
blob = pickle.dumps({"coords": (3, 4)})
restored = pickle.loads(blob)  # tuple preserved, ONLY safe for trusted internal data
```
::

## `csv` (Why `newline=""` Matters) and `tempfile`

When reading or writing CSV files, always pass `newline=""` to `open()` so `TextIOWrapper` does not double-translate `\r\n` alongside the `csv` module's own RFC 4180 line-ending writer (which causes blank lines between every row on Windows):

::code-wrapper{language="python"}
```python
import csv

rows = [{"name": "Ada", "role": "Engineer"}]
with open("team.csv", "w", newline="", encoding="utf-8") as f:
    writer = csv.DictWriter(f, fieldnames=["name", "role"])
    writer.writeheader()
    writer.writerows(rows)
```
::

For scratch files or atomic replace workflows, use `tempfile` instead of hardcoded `/tmp/...` paths to avoid symlink attacks and multi-process collisions:

::code-wrapper{language="python"}
```python
from pathlib import Path
import os, tempfile

def atomic_write(target: Path, text: str) -> None:
    with tempfile.NamedTemporaryFile("w", dir=target.parent, delete=False, encoding="utf-8") as tmp:
        tmp.write(text)
    os.replace(tmp.name, target)  # atomic POSIX/Windows rename; readers never see partial file!
```
::

## 💡 Tips & Tricks

- **Safety**: Turn on `PYTHONWARNDEFAULTENCODING=1` (or Python 3.15's UTF-8 mode PEP 686) in CI so any forgotten `encoding=` argument emits an `EncodingWarning` immediately.
- **Safety**: To update critical config/state files without risking half-written corruption on crash, write to a `NamedTemporaryFile` in the **same directory** and atomically swap with `os.replace()`.
- **Performance**: For high-throughput JSON APIs or huge payloads, `orjson` or `msgspec` serialize 5–15x faster than stdlib `json` and handle `dataclass`/`datetime`/`UUID` natively.
- **Idiom**: Prefer `csv.DictReader` / `csv.DictWriter` over positional `csv.reader` so upstream column-order changes do not silently shift fields.
- **Debug**: Pass `indent=2, sort_keys=True` to `json.dumps()` when writing golden test fixtures or git-tracked JSON so diffs stay deterministic.

## ⚠️ Edge Cases & Gotchas

- **Safety**: Deserializing untrusted bytes with `pickle.loads()` (or `shelve`, `torch.load` without `weights_only=True`, `yaml.unsafe_load`) allows trivial Remote Code Execution via `__reduce__`.
- **Gotcha**: Decoding UTF-8 bytes as `"latin-1"` **never raises `UnicodeDecodeError`** — every byte `0x00–0xFF` maps 1:1 in Latin-1, silently corrupting `"café"` into `"cafÃ©"` (mojibake)!
- **Gotcha**: Opening an existing file with `"w"` truncates it to zero bytes **immediately** when `open()` runs — even if an exception occurs before `f.write()` is ever called!
- **Portability**: On Windows, an open `NamedTemporaryFile(delete=True)` holds an exclusive file lock and cannot be reopened by path from a second handle while still open (use `delete_on_close=False` on Python 3.12+).
- **Gotcha**: `f.readline()` and `for line in f:` preserve the trailing `"\n"` on every line except possibly the final line — use `line.rstrip("\r\n")` rather than `.strip()` if leading whitespace is significant.

## 🔍 Spot the Bug

A background worker updates `state.json` every second, while a web handler reads `state.json`. Under load or power loss, readers intermittently crash with `json.JSONDecodeError: Expecting value: line 1 column 1 (char 0)`. Why?

::code-wrapper{language="python"}
```python
from pathlib import Path
import json

STATE = Path("state.json")

def save_state(data: dict[str, int]) -> None:
    with STATE.open("w", encoding="utf-8") as f:
        json.dump(data, f)

def read_state() -> dict[str, int]:
    return json.loads(STATE.read_text(encoding="utf-8"))
```
::

<details>
<summary>Answer</summary>

`STATE.open("w")` **immediately truncates `state.json` to 0 bytes** before `json.dump()` serializes and flushes the new payload! Any concurrent reader opening `state.json` during that window (or after a crash mid-write) reads an empty or half-written file and crashes with `JSONDecodeError`.

Fix: write the complete JSON to a sibling temporary file and atomically swap it into place with `os.replace()`:

::code-wrapper{language="python"}
```python
import os, tempfile

def save_state(data: dict[str, int]) -> None:
    with tempfile.NamedTemporaryFile("w", dir=STATE.parent, delete=False, encoding="utf-8") as tmp:
        json.dump(data, tmp)
    os.replace(tmp.name, STATE)
```
::

</details>
