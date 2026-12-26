---
title: "10 — I/O, Files, Streams & Binary Protocols"
description: "File handle lifecycle, streaming with `:lines()`, `seek`/`tell`, binary I/O, `io.popen` subprocess, atomic writes, CSV/INI parsers."
section: "Advanced"
tags: ["io", "files"]
---

# 10 — I/O, Files, Streams & Binary Protocols

Lua's `io` library wraps ANSI C `FILE*` streams with almost zero abstraction overhead: `io.open` hands you a userdata handle backed directly by OS buffered I/O, while Lua's 8-bit clean strings act as raw byte slices. Because garbage collection runs lazily on memory pressure — not on open file-descriptor pressure — pros manage handle lifetimes deterministically, stream multi-gigabyte files in fixed chunks, and persist data atomically via write-flush-rename.

**Practice goal** · Stream text and binary files safely without descriptor leaks, avoid newline corruption across platforms, and write crash-safe files.

## Quick prediction

What happens here, and why?

::code-wrapper{language="lua"}
```lua
local f = assert(io.tmpfile())
print(io.type(f))
f:close()
print(io.type(f))
```
::

<details>
<summary>Check your reasoning</summary>

Prints `file` then `closed file` (returns `nil` for any non-file value). Always check `io.type(h) == "file"` before reusing an external handle — calling `:read()` or `:close()` twice on a `"closed file"` throws `"attempt to use a closed file"`.

</details>

## Opening Handles, Modes & `<close>` Lifecycle

`io.open(path, mode)` returns `handle` on success or `nil, err_msg, errno` on failure (never throws by itself). Combine `assert` and Lua 5.4's `<close>` attribute so handles close deterministically the instant scope exits:

::code-wrapper{language="lua"}
```lua
local function read_file(path)
  local f <close> = assert(io.open(path, "rb"))
  return f:read("a")
end
```
::

| Mode | Behavior | Binary Variant (`"b"`) |
|---|---|---|
| `"r"` | Read existing file from byte `0` (fails if missing) | `"rb"` disables Windows `\r\n` ↔ `\n` translation |
| `"w"` | Truncate existing file to `0` bytes or create new | `"wb"` writes exact bytes (required for images, archives, hashes) |
| `"a"` | Append all writes to EOF; create if missing | `"ab"` appends exact raw bytes |
| `"r+"` / `"w+"` | Read + write (`"r+"` preserves content; `"w+"` truncates) | `"r+b"` / `"w+b"` for binary random-access files |

**❌ Naive**: Chaining `io.open(path):read("a")` without storing and closing the handle leaks OS file descriptors until a future GC cycle happens to run — crashing under load once `ulimit -n` (`1024`) is hit, and crashing immediately with `attempt to index a nil value` if `path` is missing!

## Read Formats & Constant-Memory Streaming

`f:read(...)` accepts one or more format specifiers (`"a"`/`"*a"` in 5.1+):

| Specifier | Returns | EOF Return |
|---|---|---|
| `"l"` (default) | Next line **without** trailing newline | `nil` |
| `"L"` (Lua 5.3+) | Next line **keeping** trailing newline | `nil` |
| `"a"` | Entire remaining file as one string | `""` (empty string, **not** `nil`!) |
| `"n"` | Parses next number (skips leading whitespace) | `nil` (also `nil` on non-numeric text!) |
| `N` (integer) | Up to `N` raw bytes (`0` tests EOF without consuming) | `nil` |

Never call `f:read("a")` on unbounded logs or uploads. Stream line-by-line with `f:lines()` or in fixed `64 KB` binary blocks with `f:lines(65536)` for constant `O(1)` memory usage:

::code-wrapper{language="lua"}
```lua
local function count_errors(path)
  local f <close> = assert(io.open(path, "r"))
  local n = 0
  for line in f:lines() do
    if line:find("ERROR", 1, true) then n = n + 1 end
  end
  return n
end
```
::

Need `64 KB` chunked streaming for binary checksums or file copies? Pass a byte size directly to `:lines(bytes)` (Lua 5.2+):

::code-wrapper{language="lua"}
```lua
local function copy_stream(src_path, dst_path)
  local src <close> = assert(io.open(src_path, "rb"))
  local dst <close> = assert(io.open(dst_path, "wb"))
  for chunk in src:lines(65536) do assert(dst:write(chunk)) end
end
```
::

## Buffering, `setvbuf` & Crash-Safe Atomic Writes

`f:write(a, b, c)` accepts multiple strings in a single call — pass pieces directly (`f:write(k, "=", v, "\n")`) instead of allocating `k .. "=" .. v .. "\n"` first! Control C stream buffering via `f:setvbuf(mode, size?)` (`"no"`, `"full"`, or `"line"` for real-time log tailing).

Overwriting `config.json` directly with `"w"` truncates the file immediately; if power fails mid-write, the file is left half-written (`0` bytes). Write to a sibling temp file, flush, close, and atomically `os.rename`:

::code-wrapper{language="lua"}
```lua
local function atomic_write(path, data)
  local tmp = string.format("%s.tmp.%d", path, math.random(1e9))
  local f, err = io.open(tmp, "wb")
  if not f then return nil, err end
  local ok, werr = f:write(data)
  if ok then ok, werr = f:flush() end
  f:close()
  if not ok then os.remove(tmp); return nil, werr end
  return os.rename(tmp, path)  -- atomic replace on POSIX
end
```
::

## Random Access (`seek`) & Binary Framing

`f:seek(whence?, offset?)` moves and returns the `0`-based byte cursor (`"set"` = start, `"cur"` = current, `"end"` = EOF). Calling `f:seek("end")` returns exact file size in bytes without reading a single byte:

::code-wrapper{language="lua"}
```lua
local function check_png(path)
  local f <close> = assert(io.open(path, "rb"))
  local size = assert(f:seek("end"))
  assert(f:seek("set", 0))
  return f:read(8) == "\x89PNG\r\n\x1a\n", size
end
```
::

Combine fixed header reads with `string.unpack` (Lua 5.3+) to decode length-prefixed binary frames cleanly from any stream:

::code-wrapper{language="lua"}
```lua
local function read_frame(f)
  local hdr = f:read(5)  -- 1-byte type + 4-byte big-endian payload length
  if not hdr or #hdr < 5 then return nil, "eof" end
  local kind, len = string.unpack(">BI4", hdr)
  local body = f:read(len)
  if not body or #body < len then return nil, "truncated frame" end
  return kind, body
end
```
::

## Standard Streams & Subprocesses (`io.popen`)

Use `io.stdout:write(...)` for clean data pipes (unlike `print`, it adds no tabs or trailing `\n`) and `io.stderr:write(...)` for diagnostics. Avoid mutating process-global defaults with `io.input(...)` / `io.output(...)` in reusable modules — always operate on explicit file handles.

`io.popen(cmd, "r")` spawns a shell command and streams its `stdout`; in Lua 5.2+, `pipe:close()` returns `ok, reason, exit_code`:

::code-wrapper{language="lua"}
```lua
local pipe = assert(io.popen("uname -s", "r"))
local kernel = pipe:read("l")
local ok, why, code = pipe:close()
print(kernel, ok, why, code)  -- Darwin  true  exit  0
```
::

### The `io.popen` Command-Injection Trap

**❌ Naive**: Concatenating untrusted filenames or user input into `io.popen` hands arbitrary shell execution to `/bin/sh -c`!

::code-wrapper{language="lua"}
```lua
-- CRITICAL VULN: user_file = 'foo; rm -rf ~' executes in /bin/sh!
local p = io.popen("wc -l " .. user_file, "r")
```
::

**✅ Pro**: Count lines directly in pure Lua (`f:lines()`), use `luafilesystem` (`lfs.dir` / `lfs.attributes`) for directories, or POSIX `execve` bindings (`luaposix`) that bypass the shell completely. If you *must* pass an argument to a POSIX shell, single-quote escape it strictly:

::code-wrapper{language="lua"}
```lua
local function sh_quote(s)
  assert(not s:find("%z"), "NUL byte forbidden in shell arg")
  return "'" .. s:gsub("'", "'\\''") .. "'"
end
```
::

## 💡 Tips & Tricks

- **Performance**: Prefer `f:write(a, ",", b, "\n")` or `table.concat(buf)` before a single `f:write` when emitting thousands of CSV rows — fewer C boundary crossings and zero intermediate concatenated strings.
- **Portability**: In Lua 5.1 / LuaJIT, read format strings require the leading asterisk (`"*a"`, `"*l"`, `"*n"`), whereas Lua 5.3+ accepts both `"*a"` and `"a"`. Write `"*a"` and `"*l"` if your library targets both LuaJIT and Lua 5.4!
- **Operations**: Call `io.stdout:setvbuf("line")` at startup in Docker / systemd daemons — otherwise C block-buffers redirected `stdout` up to `4 KB`, making real-time logs look frozen.
- **Safety**: Check the return value of `f:write(...)` (`assert(f:write(chunk))`)! When a disk fills up (`ENOSPC`) or a pipe breaks (`EPIPE`), `f:write` does **not** throw — it returns `nil, err_msg, errno`.

## ⚠️ Edge Cases & Gotchas

- **Trap (`io.lines(path)` vs `f:lines()`)**: Top-level `io.lines("file.txt")` automatically closes the file **only if the loop runs to EOF**! If you `break` or `return` early in Lua 5.1–5.3, the hidden handle stays open until GC! Use `local f <close> = assert(io.open(...))` + `f:lines()` (or Lua 5.4's `for line in io.lines(path) do`, which adds a hidden to-be-closed variable).
- **Trap (`f:read("*n")` infinite loop on bad text)**: When `"*n"` hits non-numeric characters (like `"abc"`), it returns `nil` **without advancing the file cursor**! Looping `while true do local n = f:read("*n") ...` without breaking on `nil` spins forever at the same byte.
- **Trap (Read ↔ Write switching on `"r+"` / `"w+"` handles)**: Standard ANSI C streams forbid reading immediately after writing (or writing after reading) without an intervening `f:flush()` or `f:seek("cur", 0)` — skipping it silently corrupts buffer offsets!
- **Portability (`os.rename` across filesystems & Windows)**: `os.rename(tmp, dst)` fails with `EXDEV` if `/tmp` is a different mount from `dst` — always create the temp file in the **same directory** as `dst`. On Windows, `os.rename` can fail if `dst` already exists unless replaced via platform APIs.

## 🔍 Spot the Bug

Why does this binary downloader corrupt PNG images on Windows and silently succeed even when the disk is 100% full?

::code-wrapper{language="lua"}
```lua
local function save_png(path, raw_bytes)
  local f <close> = assert(io.open(path, "w"))
  f:write(raw_bytes)
  return true
end
```
::

<details>
<summary>Answer</summary>

Two classic production bugs:

1. **Text mode `"w"` instead of binary `"wb"`**: On Windows, `"w"` translates every `0x0A` (`\n`) byte inside the PNG binary stream into `0x0D 0x0A` (`\r\n`), instantly corrupting the PNG signature (`\x89PNG\r\n\x1a\n`) and compressed image chunks! Always use `"wb"` / `"rb"` for binary data.
2. **Ignored `f:write` and `f:flush` errors**: `f:write` returns `nil, err` on disk-full (`ENOSPC`), and `<close>` silently swallows close/flush errors on file handles instead of raising them. Always assert both write and close:

::code-wrapper{language="lua"}
```lua
local function save_png(path, raw_bytes)
  local f <close> = assert(io.open(path, "wb"))
  assert(f:write(raw_bytes))
  assert(f:close())
  return true
end
```
::

</details>
