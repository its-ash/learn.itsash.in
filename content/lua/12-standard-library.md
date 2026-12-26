---
title: "12 — Standard Library Deep-Dive"
description: "`math` (random/precision/integer), `os` (time/date/env), `table` (sort/move/pack), `debug` (introspection/hooks), `package` (searchers/preload)."
section: "Advanced"
tags: ["standard", "library"]
---

# 12 — Standard Library Deep-Dive

Lua keeps its standard library tiny so the entire VM fits inside game engines, routers, and databases in under 300 KB. Instead of sprawling standard packages, you get nine focused C-backed tables (`math`, `string`, `table`, `io`, `os`, `debug`, `coroutine`, `utf8`, `package`) where every function maps closely to an ANSI C call or direct VM primitive. A pro pictures each module not as black-box magic, but as thin, high-speed hooks into IEEE 754 floats, 64-bit signed integers, C `strftime`, and Lua's internal call stack.

**Practice goal** · Compare integer parts of positive and negative fractions.

## Quick prediction

What happens here, and why?

::code-wrapper{language="lua"}
```lua
print(math.floor(-1.2), math.modf(-1.2))
```
::

<details>
<summary>Check your reasoning</summary>

Prints `-2` and `-1` (plus `-0.2` if captured, though `math.modf` as the last call in `print` prints `-1   -0.2`! Specifically: `-2   -1   -0.2`). `math.floor` rounds toward $-\infty$, while `math.modf` truncates toward zero and returns both the integer and fractional parts.

</details>

## `math` — Integers, Floats & Wrapping

Since Lua 5.3, numbers have two internal subtypes: 64-bit signed `integer` and IEEE 754 `float`. Exceeding `math.maxinteger` silently wraps via two's-complement arithmetic instead of raising an error, and floats lose integer precision past $2^{53}$.

::code-wrapper{language="lua"}
```lua
print(math.type(42), math.type(42.0))         -- "integer"   "float"
print(math.maxinteger + 1 == math.mininteger) -- true (silent two's-complement wrap!)
print(math.maxinteger == math.maxinteger + 0.0) -- false (float loses precision > 2^53)
print(math.tointeger(3.0), math.tointeger(3.5)) -- 3   nil
```
::

### Modulo (`%`) vs `math.fmod` & `NaN`

Lua's `%` operator follows mathematical floor division (sign matches the divisor), whereas `math.fmod` truncates toward zero (sign matches the dividend). Meanwhile, `0 / 0` yields IEEE `NaN`, the only value in Lua unequal to itself.

::code-wrapper{language="lua"}
```lua
print(-10 % 3, math.fmod(-10, 3)) -- 2   -1
local nan = 0 / 0
print(nan == nan, nan ~= nan)     -- false   true (idiomatic NaN check)
```
::

### `math.random` & Proper Seeding

Calling `math.randomseed(os.time())` inside a tight loop resets the PRNG to the exact same second, producing identical outputs.

**❌ Naive — Reseeding per call**:

::code-wrapper{language="lua"}
```lua
local function roll_bad()
  math.randomseed(os.time()) -- resets state every call within the same second!
  return math.random(1, 100)
end
```
::

**✅ Pro — Seed once at startup (Lua 5.4 auto-seeds or takes two 64-bit seeds)**:

::code-wrapper{language="lua"}
```lua
-- Seed ONCE at process startup using wall time + CPU clock ticks
math.randomseed(os.time(), math.floor(os.clock() * 1e6))
print(math.random(), math.random(1, 6)) -- [0,1) float, [1,6] integer
```
::

For cryptographic tokens, never use `math.random`; read `/dev/urandom` or bind OpenSSL.

## `os` — Time, Date & DST-Safe Arithmetic

| Function | Clock Type | Common Production Use |
|---|---|---|
| `os.time(tbl?)` | Wall-clock epoch seconds | Timestamps, expiration checks |
| `os.date(fmt, t?)` | Formatted string or `*t` table | `"!%Y-%m-%dT%H:%M:%SZ"` (`!` forces UTC) |
| `os.clock()` | Process CPU seconds (float) | Micro-benchmarking CPU loops |
| `os.execute(cmd)` | Subshell status (`ok, why, code`) | Scripting (avoid untrusted input!) |

Adding `86400` seconds to a midnight timestamp can land on the same day or skip a day across Daylight Saving Time transitions. Normalize calendar math to `hour = 12` (noon):

::code-wrapper{language="lua"}
```lua
local function add_days(y, m, d, days)
  local noon = os.time({ year = y, month = m, day = d, hour = 12 })
  return os.date("*t", noon + days * 86400)
end

local next_wk = add_days(2026, 3, 8, 7) -- safe across spring DST jump
print(os.date("!%Y-%m-%d", os.time(next_wk)))
```
::

## `table` — Bulk Moves, Nil-Safe Packing & Strict Sorting

`table.insert` and `table.remove` shift trailing elements in $O(n)$. For block shifts or cloning slices in C speed, use `table.move`. When capturing varargs that might contain `nil`, use `table.pack` so `.n` records the true argument count:

::code-wrapper{language="lua"}
```lua
local a = { 10, 20, 30, 40, 50 }
table.move(a, 2, 4, 1) -- shifts a[2..4] to index 1: {20, 30, 40, 40, 50}

local args = table.pack("id", nil, "paid") -- { "id", nil, "paid", n = 3 }
print(table.unpack(args, 1, args.n))       -- id   nil   paid
```
::

### `table.sort` Requires Strict `<`

`table.sort` sorts in-place (and is stable starting in Lua 5.4). Your comparator **must** return `true` only when `a` strictly precedes `b`.

**❌ Naive — Using `<=` breaks Quicksort invariants**:

::code-wrapper{language="lua"}
```lua
-- WRONG: returns true for both comp(x, x), risking out-of-bounds read or error!
table.sort(users, function(a, b) return a.age <= b.age end)
```
::

**✅ Pro — Strict weak ordering with tie-breaker**:

::code-wrapper{language="lua"}
```lua
table.sort(users, function(a, b)
  if a.age ~= b.age then return a.age < b.age end
  return a.name < b.name -- deterministic tie-breaker
end)
```
::

## `string.format("%q")` & Binary Packing

`string.format` mirrors C `printf`, plus `%q` which escapes quotes, newlines, and control bytes into valid Lua literal syntax. Since Lua 5.3, `string.pack` and `string.unpack` parse binary network protocols without C bindings:

::code-wrapper{language="lua"}
```lua
local safe = string.format("%q", 'line1\n"quoted"')
local pkt = string.pack(">I2I4", 8080, 1048576) -- big-endian uint16 + uint32
local port, size = string.unpack(">I2I4", pkt)
print(port, size) -- 8080   1048576
```
::

## `debug` & `package` — Introspection and Custom Searchers

`debug.getinfo` and `debug.sethook` inspect stack frames and trace line execution, though hooks add heavy per-instruction overhead and should stay disabled in hot production traffic:

::code-wrapper{language="lua"}
```lua
local function caller_loc()
  local info = debug.getinfo(2, "Sl")
  return info and (info.short_src .. ":" .. info.currentline) or "?"
end
print(debug.traceback("checkpoint at " .. caller_loc(), 1))
```
::

When `require("mod")` runs, Lua checks `package.loaded["mod"]`, then walks `package.searchers` (starting with `package.preload`). You can inject virtual or embedded modules cleanly via `package.preload`:

::code-wrapper{language="lua"}
```lua
package.preload["virtual.cfg"] = function()
  return { env = "prod", retries = 3 }
end
print(require("virtual.cfg").env) -- "prod" (no disk lookup!)
```
::

## 💡 Tips & Tricks

- **Benchmarking**: Use `os.clock()` for CPU micro-benchmarks and `os.time()` (or C high-res timers) for wall-clock elapsed time; `os.clock()` ignores time spent sleeping on I/O.
- **Serialization**: Use `string.format("%q", str)` whenever generating Lua source or log strings with arbitrary user bytes—it safely escapes control characters and quotes.
- **Binary Protocols**: `string.unpack` returns the next unread byte index as its final return value, letting you parse packet streams without slicing substrings.
- **Hot Reload**: Set `package.loaded["my_mod"] = nil` to force the next `require("my_mod")` to reload from disk, updating existing references intentionally afterward.

## ⚠️ Edge Cases & Gotchas

- **Silent Integer Overflow**: `math.maxinteger + 1` wraps to `math.mininteger` without throwing an error. Guard financial or counter math before adding large offsets.
- **`table.concat` Rejects `nil` and Booleans**: `table.concat({"a", nil, "b"}, ",")` throws an immediate runtime error if `#t` spans across the `nil` slot. Convert elements via `tostring` first.
- **`string.format("%s", nil)` Errors in Lua 5.1/LuaJIT**: Lua 5.3+ auto-calls `tostring` for `%s`, but LuaJIT throws `bad argument #2 (string expected, got nil)`. Pass `tostring(v)` explicitly for portable code.
- **Locale-Dependent `os.date`**: Specifiers like `%A` or `%c` change output based on the host C locale. Always use explicit numeric formats like `"!%Y-%m-%dT%H:%M:%SZ"` for machine data.

## 🔍 Spot the Bug

Why does this test intermittently crash with `invalid order function for sorting` in Lua 5.4?

::code-wrapper{language="lua"}
```lua
local scores = { 40, 10, 40, 20, 40, 30 }
table.sort(scores, function(a, b)
  return a >= b
end)
```
::

<details>
<summary>Answer</summary>

The comparator uses `a >= b` instead of strict `a > b`. When comparing equal elements (`40 >= 40`), the comparator claims `a` must come strictly before `b` **and** `b` must come strictly before `a`. This violates strict weak ordering, causing partition indices to run past array bounds or trigger Lua 5.4's `invalid order function for sorting` runtime guard.

Fix: change `>=` to `>`:

::code-wrapper{language="lua"}
```lua
table.sort(scores, function(a, b) return a > b end)
```
::

</details>
