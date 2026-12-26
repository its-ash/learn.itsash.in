---
title: "02 — Types, Scoping, Integers & Memory Semantics"
description: "8-type system, integer/float duality, `_ENV` mechanics, upvalue cells, table reference semantics, weak tables."
section: "Foundations"
tags: ["variables", "data", "types"]
---

# 02 — Types, Scoping, Integers & Memory Semantics

Values in Lua carry types; variables do not. Under the hood, every Lua value is a compact tagged struct (`TValue`) representing one of just **8 runtime types**, while lexical scoping turns captured `local` variables into heap-allocated **upvalue cells** that outlive their stack frame. Mastering Lua's sharp edges — like `0` and `""` being truthy, 64-bit integer vs float division, and `nil` holes breaking `#t` — prevents 90% of production Lua bugs before you write them.

**Practice goal** · Handle truthiness, integer precision, lexical upvalues, and reference lifetimes without silent data loss.

## Quick prediction

What happens here, and why?

::code-wrapper{language="lua"}
```lua
local timeout = 0
print(timeout and "enabled" or "disabled")
```
::

<details>
<summary>Check your reasoning</summary>

Prints `enabled`. In Lua, **only `false` and `nil` are falsy**. `0`, `0.0`, `""` (empty string), and `{}` (empty table) are all truthy!

</details>

## The 8 Runtime Types

`type(v)` always returns one of eight lowercase string names and never throws — even on `nil`:

| `type(v)` | Value / Reference | What It Represents |
|---|---|---|
| `"nil"` | Value | Absence of data; assigning `nil` deletes a table key |
| `"boolean"` | Value | `false` or `true` (the only falsy values are `false` and `nil`) |
| `"number"` | Value | Unified number type backed by 64-bit `integer` or IEEE-754 `float` (Lua 5.3+) |
| `"string"` | Interned Value | Immutable byte sequence; identical strings share one memory address (`O(1)` `==`) |
| `"table"` | Reference (GC) | Lua's sole data structure (combined `1..n` array + hash map) |
| `"function"` | Reference (GC) | First-class Lua closure or C function |
| `"thread"` | Reference (GC) | Independent coroutine execution stack (not an OS thread) |
| `"userdata"` | Reference (GC) | Raw C memory block or pointer managed with optional Lua metatables |

Because custom classes are just tables, pros check object types by comparing metatables directly:

::code-wrapper{language="lua"}
```lua
local Vec2 = {}; Vec2.__index = Vec2
local function new_vec(x, y) return setmetatable({ x = x, y = y }, Vec2) end
local function is_vec2(v) return getmetatable(v) == Vec2 end

print(type(new_vec(1, 2)), is_vec2(new_vec(1, 2))) -- table  true
```
::

## Truthiness & Safe Option Defaults

Because `0` and `""` are truthy, the common `opts.val or default` idiom works safely for `0`, **except** when `opts.val` is a boolean that can legitimately be `false`!

::code-wrapper{language="lua"}
```lua
-- ❌ Naive: explicit `tls = false` is falsy, so `or true` overrides it back to true!
local function connect_bad(opts)
  local tls = opts.tls or true
  return tls
end
print(connect_bad({ tls = false })) -- true (BUG!)
```
::

Compare explicitly against `nil` (or `~= false` for default-on booleans):

::code-wrapper{language="lua"}
```lua
-- ✅ Pro: preserves explicit false; only falls back when key is nil
local function connect_pro(opts)
  local tls = (opts.tls == nil) and true or opts.tls
  local retries = (opts.retries == nil) and 3 or opts.retries
  return tls, retries
end
print(connect_pro({ tls = false, retries = 0 })) -- false  0
```
::

## Numbers: 64-Bit Integers vs Floats (Lua 5.3+)

Both `42` and `42.0` report `type(x) == "number"` and compare equal (`42 == 42.0` is `true`), yet Lua tracks an internal subtype visible via `math.type()`:

::code-wrapper{language="lua"}
```lua
print(math.type(10), math.type(10.0))     -- integer  float
print(10 / 2, math.type(10 / 2))          -- 5.0      float   (`/` ALWAYS returns float)
print(10 // 3, math.type(10 // 3))        -- 3        integer (`//` floor-divides integers)
print(2 ^ 10, math.type(2 ^ 10))          -- 1024.0   float   (`^` ALWAYS returns float)
```
::

Watch out for large 64-bit IDs (like Snowflake IDs or database keys above `2^53`): converting them through float operations (`/`, `^`, or JSON parsers using doubles) silently rounds low bits:

::code-wrapper{language="lua"}
```lua
local id = (1 << 53) + 1
print(id == (id + 0.0))       -- true in 5.4? No: false! Float loses the +1 bit
print(math.tointeger(2^53+1)) -- nil (cannot convert inexact float to integer)
```
::

## Lexical Scoping, Upvalues & `_ENV`

Variables in Lua are **global by default** unless declared with `local`. Every `local` is block-scoped (`do`, `if`, `for`, `while`, `function`) from its declaration line downward:

::code-wrapper{language="lua"}
```lua
do
  local x = 10
  print(x) -- 10
end
print(x)   -- nil (out of scope)
```
::

When an inner function references an outer `local`, the VM promotes that stack slot into a heap **upvalue cell** when the block exits. Multiple closures share that exact mutable cell:

::code-wrapper{language="lua"}
```lua
local function counter()
  local n = 0
  return function() n = n + 1; return n end
end
local next_id = counter()
print(next_id(), next_id()) -- 1  2
```
::

What about globals? Every free variable `foo = 1` is compiled into `_ENV.foo = 1`, where `_ENV` is simply an implicit outer upvalue initialized to `_G`. Rebinding `local _ENV` redirects all unqualified names inside a block without touching `_G`:

::code-wrapper{language="lua"}
```lua
local M = {}
do
  local _ENV = M
  version = "2.0" -- writes M.version, NOT _G.version!
end
print(M.version, _G.version) -- 2.0  nil
```
::

## Strings: Interned Bytes & the Loop Concat Trap

Lua strings are immutable 8-bit byte sequences. `#s` counts **bytes**, not Unicode characters (`utf8.len` counts codepoints):

::code-wrapper{language="lua"}
```lua
local word = "café"
print(#word, utf8.len(word)) -- 5 bytes, 4 UTF-8 codepoints
```
::

Because strings are immutable and interned on creation, concatenating inside a loop copies the growing prefix every iteration (`O(n²)` allocations):

::code-wrapper{language="lua"}
```lua
-- ❌ Naive: allocates and re-hashes 10,000 intermediate strings (O(n²))
local out = ""
for i = 1, 10000 do out = out .. i .. "," end
```
::

Collect chunks in an array table and join once with `table.concat`:

::code-wrapper{language="lua"}
```lua
-- ✅ Pro: single allocation and linear copy (O(n), ~100x faster)
local parts = {}
for i = 1, 10000 do parts[i] = tostring(i) end
local out = table.concat(parts, ",")
```
::

## Coercion Traps & Weak Tables

Lua automatically coerces numeric strings in `+` and numbers in `..`, which hides bad input until runtime crashes on `"N/A" + 1`, while `==` **never** coerces (`"10" == 10` is `false`). Validate external inputs explicitly:

::code-wrapper{language="lua"}
```lua
local raw = "42"
local count = assert(tonumber(raw), "expected numeric count") + 1
print(count, "42" == 42) -- 43  false
```
::

Tables, functions, and threads live on the garbage-collected heap by reference. If you cache objects in a normal table, that cache holds strong references and leaks memory forever. Giving the cache a metatable with `__mode = "k"` (weak keys) or `__mode = "v"` (weak values) lets the GC reclaim entries automatically when nothing else references them:

::code-wrapper{language="lua"}
```lua
local cache = setmetatable({}, { __mode = "v" }) -- weak values
do
  local payload = { data = "temp" }
  cache.job1 = payload
end
collectgarbage("collect")
print(cache.job1) -- nil (collected automatically once payload left scope!)
```
::

## 💡 Tips & Tricks

- **Safety**: Validate integer inputs with `math.tointeger(tonumber(x))` instead of `tonumber(x)` alone when indexing arrays or bit-shifting, rejecting fractional floats like `3.5`.
- **Performance**: Test whether any table (array, dict, or mixed) is empty in `O(1)` time using `next(t) == nil`. Never use `#t == 0` on dictionary tables — `#` ignores hash keys completely!

::code-wrapper{language="lua"}
```lua
local dict = { host = "localhost" }
print(#dict, next(dict) == nil) -- 0 (misleading!), false (accurate!)
```
::

- **Idiom**: Use raw long strings `[[...]]` or `[=[...]=]` for multi-line SQL, regex patterns, or Windows paths so backslashes require zero escaping.
- **Memory**: Check live Lua heap memory anytime in kilobytes with `collectgarbage("count")`.

## ⚠️ Edge Cases & Gotchas

- **Integer overflow wraps silently**: Unlike Python (arbitrary precision), Lua 64-bit integers wrap two's-complement on overflow (`math.maxinteger + 1 == math.mininteger`).
- **Floor division `//` rounds toward `−∞`, not zero**: `-7 // 2` evaluates to `-4` (unlike C or JavaScript `Math.trunc`, which give `-3`).
- **`nil` inside an array creates a "hole" that breaks `#`**: For `{ 10, nil, 30 }`, `#t` is allowed to return **either `1` or `3`** because `#t` binary-searches for *any* index `i` where `t[i] ~= nil` and `t[i + 1] == nil`. Store an explicit `.n` count whenever `nil` elements are valid.

::code-wrapper{language="lua"}
```lua
local row = { "ok", nil, "done", n = 3 }
for i = 1, row.n do print(i, row[i]) end -- safely visits index 2 (nil) and 3 ("done")
```
::

- **Loop closure capture (`for` vs `while`)**: Numeric/generic `for` loops create a **fresh** loop variable per iteration, whereas `while` mutates a single outer variable unless you declare an inner `local` copy.

## 🔍 Spot the Bug

This config loader merges user settings over defaults, then checks if any overrides were passed. Two things go wrong here — can you spot both?

::code-wrapper{language="lua"}
```lua
local function apply_config(overrides)
  if #overrides == 0 then return { retries = 3, readonly = true } end
  return {
    retries  = overrides.retries or 3,
    readonly = overrides.readonly or true,
  }
end

local cfg = apply_config({ retries = 0, readonly = false })
print(cfg.retries, cfg.readonly)
```
::

<details>
<summary>Answer</summary>

It prints `3   true` instead of `0   false`!

1. **Bug 1 (`#overrides == 0`)**: `overrides` only has string keys (`retries`, `readonly`), so its array part is empty and `#overrides` is **`0`**! The function exits early on line 2 and ignores **every** dictionary override. Fix: check `if next(overrides) == nil then`.
2. **Bug 2 (`overrides.readonly or true`)**: Even after fixing line 2, `false or true` evaluates to `true`, discarding `readonly = false` (though `0 or 3` would keep `0` because `0` is truthy). Fix: `(overrides.readonly == nil) and true or overrides.readonly`.

</details>
