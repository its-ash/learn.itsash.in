---
title: "06 — Strings, Patterns & Byte Processing"
description: "Immutable interned strings, Lua pattern engine (not regex), captures, frontier `%f`, UTF-8, `string.byte`/`char` for binary protocols."
section: "Intermediate"
tags: ["string", "manipulation"]
---

# 06 — Strings, Patterns & Byte Processing

In OpenResty gateways, Neovim plugins, and game engines, Lua parses logs, text buffers, and binary packets without pulling in a massive regex engine. Under the hood, every Lua string is an immutable, 8-bit clean, hash-interned byte sequence: equality checks become `O(1)` pointer comparisons, while text processing relies on a fast, non-backtracking pattern matcher and `string.byte`/`string.pack` for raw bytes.

**Practice goal** · Count UTF-8 code points in a currency label and extract structured fields safely without regex traps.

## Quick prediction

What happens here, and why?

::code-wrapper{language="lua"}
```lua
print(#"€", utf8.len("€"))
```
::

<details>
<summary>Check your reasoning</summary>

Prints `3  1`. The `#` operator always measures raw byte length (`€` is three UTF-8 bytes: `0xE2 0x82 0xAC`), whereas `utf8.len` decodes UTF-8 sequences to count actual Unicode code points.

</details>

## String Interning, Long Brackets & Byte Slicing

Because Lua strings are immutable and interned inside the VM string table, two identical short strings point to the exact same memory address. Modifying a string always allocates a new string, and Lua provides no `s[i]` indexing syntax — use `string.sub` (1-indexed, negative indices count from the end).

::code-wrapper{language="lua"}
```lua
local s = "hello"
print(s == "hel" .. "lo")  -- true (O(1) interned pointer equality)
print(s:sub(1, 1), s:sub(-2))  -- "h"  "lo"
print(s:sub(2, -2))            -- "ell" (bytes 2 through len-1)
```
::

Long brackets `[[ ... ]]` preserve newlines and backslashes literally, and adding matching `=` signs lets you nest raw blocks cleanly without escaping quotes or inner brackets:

::code-wrapper{language="lua"}
```lua
local payload = [==[
{"msg": "raw \n stays literal", "nested": [[safe]]}
]==]
print(payload:find([[\n]], 1, true) ~= nil)  -- true
```
::

## Lua Patterns vs Regex

Lua does **not** embed PCRE regex (which would outweigh the entire Lua VM). Instead, it ships a compact character-by-character pattern engine using `%` as its escape character.

| Token | Meaning | Regex Difference |
|---|---|---|
| `%a` / `%d` / `%s` / `%w` | Letter / Digit / Whitespace / Alphanumeric | Uppercase (`%A`, `%D`, `%S`, `%W`) negates the class |
| `%l` / `%u` / `%p` / `%x` | Lowercase / Uppercase / Punctuation / Hex | Uses `%`, never `\` (`%.` matches literal `.`, `%%` matches `%`) |
| `+` / `*` / `?` | `1+` greedy / `0+` greedy / `0 or 1` | Applied to a single character class only, not `(group)+` |
| `-` | `0+` **lazy** (non-greedy) | Unique single-char token equivalent to regex `*?` |
| `^` / `$` / `()` | Start anchor / End anchor / Capture group | **No `\|` alternation**, no `(?:)`, no general lookahead |
| `%bxy` / `%f[set]` | Balanced delimiter pair / Frontier boundary | `%b()` matches nested parentheses cleanly! |

Because `-` is non-greedy and `%bxy` tracks balanced delimiters, tasks that trip up regex become clean one-liners:

::code-wrapper{language="lua"}
```lua
local tag = "<b>first</b><b>second</b>"
print(tag:match("<b>(.*)</b>"))   -- "first</b><b>second" (greedy *)
print(tag:match("<b>(.-)</b>"))   -- "first" (lazy -)
print("(a + (b * c)) + d":match("%b()"))  -- "(a + (b * c))" (balanced)
```
::

## Core Matchers: `match`, `find`, `gmatch`, `gsub`

The four workhorse functions cover extraction, offset lookup, streaming iteration, and transformation:

- `s:match(pat, init?)` returns captured strings (or the whole match if there are no `()`).
- `s:find(pat, init?, plain?)` returns `start_idx, end_idx, ...captures`. Pass `true` as the 4th argument for fast literal substring search.
- `s:gmatch(pat)` returns an iterator yielding captures across the string.
- `s:gsub(pat, repl, max_n?)` returns `new_string, count`, accepting a string, table, or function as `repl`.

::code-wrapper{language="lua"}
```lua
local y, m, d = ("2026-04-15"):match("(%d+)-(%d+)-(%d+)")  -- "2026", "04", "15"
local i, j = ("v1.2.3"):find(".", 1, true)                -- 3, 3 (literal dot!)

for k, v in ("host=db port=5432"):gmatch("(%w+)=(%w+)") do
  print(k, v)  -- host db / port 5432
end
```
::

Passing a **table** or **function** to `gsub` lets you build single-pass template engines without multiple scans:

::code-wrapper{language="lua"}
```lua
local vars = { user = "Alice", role = "admin" }
local out = ("Hi ${user} (${role}/${missing})"):gsub("%${([%w_]+)}", vars)
print(out)  -- "Hi Alice (admin/${missing})" (nil lookup leaves match unchanged)
```
::

### The `gsub` Replacement `%` Trap

**❌ Naive**: Passing untrusted or dynamic strings directly as `gsub`'s replacement string crashes or corrupts output whenever the string contains `%`.

::code-wrapper{language="lua"}
```lua
local discount = "50% off"
-- CRASH: bad capture index (%o) because gsub parses % in replacement strings!
local msg = ("Promo: {{deal}}"):gsub("{{deal}}", discount)
```
::

**✅ Pro**: Wrap dynamic replacement values in a closure — `gsub` uses a function's return string verbatim without interpreting `%` escapes.

::code-wrapper{language="lua"}
```lua
local discount = "50% off"
local msg = ("Promo: {{deal}}"):gsub("{{deal}}", function() return discount end)
print(msg)  -- "Promo: 50% off"
```
::

## Structured Parsing: Logs & Frontier Boundaries

Combine anchored captures (`^`) and lazy spans (`.-`) to parse access logs in a single pass without intermediate allocations:

::code-wrapper{language="lua"}
```lua
local LOG_PAT = '^(%S+) %S+ %S+ %[(.-)%] "(%S+) (%S+) %S+" (%d+) (%d+)'
local function parse_log(line)
  local ip, ts, verb, path, code, bytes = line:match(LOG_PAT)
  if not ip then return nil, "malformed log line" end
  return { ip = ip, ts = ts, verb = verb, path = path, code = tonumber(code), bytes = tonumber(bytes) }
end
```
::

When you need regex `\b` word boundaries, use the **frontier pattern** `%f[set]`, which matches the zero-width position where the previous byte is *not* in `set` and the next byte *is* in `set` (treating start/end of string as `\0`):

::code-wrapper{language="lua"}
```lua
-- Replace whole word "cat" without touching "scatter" or "catnip"
local res = ("cat scatter catnip cat"):gsub("%f[%w_]cat%f[^%w_]", "dog")
print(res)  -- "dog scatter catnip dog"
```
::

## UTF-8 Code Points vs Bytes (Lua 5.3+)

`string.sub`, `#s`, and character classes like `.` operate on single bytes. On UTF-8 text, slicing arbitrary byte offsets can split a multi-byte character in half. Use `utf8.offset` to translate character indices into safe byte boundaries, and `utf8.codes` to iterate code points:

::code-wrapper{language="lua"}
```lua
local function utf8_sub(s, i, j)
  local b1 = utf8.offset(s, i)
  local b2 = j and (utf8.offset(s, j + 1) - 1) or #s
  return b1 and s:sub(b1, b2) or ""
end

print(utf8_sub("héllo €!", 1, 7))  -- "héllo €" (safe multi-byte slice)
```
::

If input comes from the network, validate UTF-8 first: `utf8.len(s)` returns `nil, bad_byte_pos` when `s` contains invalid byte sequences.

## Binary Packing & Byte Inspection

Because Lua strings are 8-bit clean (embedded `\0` bytes are first-class citizens), they double as immutable byte buffers. In Lua 5.3+, prefer `string.pack` and `string.unpack` over manual bit-shifting arithmetic for binary protocols:

::code-wrapper{language="lua"}
```lua
-- ">I2I4s1": big-endian uint16, uint32, and 1-byte-length-prefixed string
local pkt = string.pack(">I2I4s1", 0x1234, 50000, "ping")
local id, seq, tag, next_pos = string.unpack(">I2I4s1", pkt)
print(string.format("0x%X %d %s (next=%d)", id, seq, tag, next_pos))
```
::

For single-byte inspection or LuaJIT/5.1 compatibility, `s:byte(i, j)` returns raw integer byte values (`0..255`) directly onto the Lua stack without allocating substrings:

::code-wrapper{language="lua"}
```lua
local b1, b2 = ("\x12\x34"):byte(1, 2)
local u16_be = b1 * 256 + b2  -- 0x1234 (4660)
```
::

## 💡 Tips & Tricks

- **Performance**: Never concatenate strings in a loop with `s = s .. chunk` — interning each intermediate buffer causes `O(n²)` copying. Collect chunks in a table and call `table.concat(parts)` once at the end.
- **Performance**: Anchor prefix checks with `^` (e.g., `s:find("^GET ")`) or pass `plain = true` (`s:find("needle", 1, true)`). Unanchored pattern failures scan every byte of the input before returning `nil`.
- **Safety**: Use `string.format("%q", val)` when generating Lua source or log values — it escapes quotes, control bytes, and newlines into a valid Lua literal.
- **Idiom**: `string.rep("?", n, ", ")` (Lua 5.2+) takes a third separator argument, generating `"?, ?, ?"` in one C call with zero intermediate tables.

::code-wrapper{language="lua"}
```lua
local placeholders = string.rep("?", 4, ", ")  -- "?, ?, ?, ?"
```
::

## ⚠️ Edge Cases & Gotchas

- **Trap (`gsub` returns two values)**: Wrapping `s:gsub(...)` directly inside another function call passes the *replacement count* as an extra unexpected argument! Wrap in extra parentheses `(s:gsub(...))` to keep only the string.

::code-wrapper{language="lua"}
```lua
print(tonumber(("ff"):gsub("f", "1")))    -- ERROR / wrong: passes ("11", 2) -> base 2!
print(tonumber((("ff"):gsub("f", "1"))))  -- 11 (parentheses truncate to 1 return value)
```
::

- **Trap (`string.format("%s", nil)` throws)**: Unlike `print` or Lua 5.4's `%p`, `%s` in Lua 5.1–5.3 rejects `nil` or booleans in some runtimes, and `%d` rejects `nil` everywhere. Guard nullable fields with `tostring(v)` or `v or "N/A"`.
- **Gotcha (Splitting by literal delimiter)**: Lua has no `string.split`, and `s:gmatch("([^.]+)")` treats `.` inside `[]` literally *unless* the delimiter is `%`, `-`, `]`, or `^`, plus `+` drops empty fields (`"a,,b"`). Escape magic punctuation before building dynamic patterns:

::code-wrapper{language="lua"}
```lua
local function escape_pat(s)
  return (s:gsub("([%^%$%(%)%%%.%[%]%*%+%-%?])", "%%%1"))
end
```
::

- **Portability (Locale-dependent character classes)**: `%a` and `%l` consult the C `ctype` locale in standard Lua, which can behave inconsistently across servers. Use explicit ASCII ranges like `[A-Za-z]` for protocol grammars.

## 🔍 Spot the Bug

Why does this domain check let an attacker bypass validation, and what is the second bug on the `gsub` line?

::code-wrapper{language="lua"}
```lua
local function sanitize_host(host)
  if not host:match("api.example.com") then return nil end
  return tonumber(host:gsub("%D+", ""))
end
print(sanitize_host("evil-apiXexampleYcom:8080"))
```
::

<details>
<summary>Answer</summary>

There are **two** classic Lua string bugs:

1. **Unescaped `.` and missing anchors**: In Lua patterns, `.` matches *any* character, and `match` without `^...$` matches anywhere inside the string. `"evil-apiXexampleYcom:8080"` matches `"api.example.com"`! Escape dots with `%.` and anchor both ends: `^api%.example%.com$`.
2. **Multi-return leak into `tonumber`**: `host:gsub("%D+", "")` returns **two** values: `("8080", 2)`. Passing both directly into `tonumber(str, base)` sets `base = 2`, so `"8080"` fails binary parsing and returns `nil`! Wrap in parentheses: `tonumber((host:gsub("%D+", "")))`.

</details>
