---
title: "09 — Error Handling, `pcall` & Structured Errors"
description: "`error` levels, `pcall`/`xpcall`, structured errors with metatables, retry with backoff, circuit breaker, `<close>` cleanup."
section: "Intermediate"
tags: ["error", "handling"]
---

# 09 — Error Handling, `pcall` & Structured Errors

Lua skips `try`/`catch`/`throw` syntax in favor of two distinct idioms: **return `nil, err` values** for expected operational failures (missing files, network timeouts, invalid user input), and **`error()` + `pcall`/`xpcall`** (which unwind the Lua stack via C `longjmp` / exceptions) for programmer bugs and panic boundaries. Knowing when to return vs throw — and how to capture stack traces *before* the VM unwinds frames — separates resilient services from silent black-hole crashes.

**Practice goal** · Choose `nil, err` vs `error()`, blame the right caller with error levels, preserve tracebacks via `xpcall`, and clean up deterministically with `<close>`.

## Quick prediction

What happens here, and why?

::code-wrapper{language="lua"}
```lua
print(pcall(function() return false, "denied" end))
```
::

<details>
<summary>Check your reasoning</summary>

Prints `true  false  denied`. `pcall` prepends its own boolean status (`true` = no `error()` was thrown; `false` = caught an error). Returning `false` normally does **not** trigger `pcall` failure!

</details>

## Idiom 1: `nil, err` & `assert()` for Expected Failures

Standard Lua I/O and production libraries return `result` on success or `nil, err_msg, err_code` on expected failures — zero stack-unwinding overhead and crystal-clear control flow. Callers can handle `nil, err` gracefully or promote it to a hard panic with `assert(...)`, which returns *all* arguments untouched when the first argument is truthy:

::code-wrapper{language="lua"}
```lua
local function parse_port(raw)
  local n = tonumber(raw)
  if not n or n < 1 or n > 65535 then return nil, "invalid port: " .. tostring(raw) end
  return n
end

local port, err = parse_port("8080")
local strict_port = assert(parse_port("80"))  -- promotes nil, err into error(err)
```
::

## Idiom 2: `error(msg, level)` & Caller Blame

When a contract or precondition is violated, throw with `error(value, level)`. The `level` argument controls which stack frame gets prepended as `file:line:` when `value` is a string:

| Level | Location Prepended | When to Use |
|---|---|---|
| `1` (default) | Inside the function calling `error()` | Internal invariant failures inside your own function |
| `2` | The **caller** of your function | Public API argument validation (`bad argument` points at the caller's mistake) |
| `0` | None (raw string untouched) | Re-throwing an already formatted message or CLI user-facing errors |

::code-wrapper{language="lua"}
```lua
local function divide(a, b)
  if type(a) ~= "number" or type(b) ~= "number" then
    error("numbers expected", 2)  -- blames the line that called divide()!
  end
  if b == 0 then return nil, "division by zero" end
  return a / b
end
```
::

## `pcall` vs `xpcall`: The Stack-Unwind Trap

`pcall(fn, arg1, ...)` executes `fn(arg1, ...)` in protected mode, returning `true, ...results` or `false, err_val`.

**❌ Naive**: Calling `debug.traceback()` *after* `pcall` returns loses the entire call stack where the crash actually happened — `pcall` has already unwound and destroyed those frames!

::code-wrapper{language="lua"}
```lua
local function inner() error("db exploded") end
local ok, err = pcall(inner)
-- Too late! Stack already unwound; traceback only shows current frame, not inner()!
print(debug.traceback(err))
```
::

**✅ Pro**: Use `xpcall(fn, msgh, arg1, ...)`. The message handler `msgh` runs **inside the failing stack frame before unwinding**, letting `debug.traceback` snapshot the full live call chain and locals:

::code-wrapper{language="lua"}
```lua
local function inner() error("db exploded") end
local function on_err(e) return debug.traceback(tostring(e), 2) end

local ok, trace = xpcall(inner, on_err)
if not ok then print(trace) end  -- shows inner() frame & exact line!
```
::

## Structured Error Objects with Metatables

`error()` can throw **any Lua value**, including tables! Attaching a metatable with `__tostring` gives callers machine-readable error codes (`err.code`, `err.retryable`) while remaining safe if an outer logger calls `tostring(err)`:

::code-wrapper{language="lua"}
```lua
local AppErr = {}; AppErr.__index = AppErr
function AppErr.__tostring(e) return string.format("[%s] %s", e.code, e.msg) end
function AppErr.new(code, msg, retryable)
  return setmetatable({ code = code, msg = msg, retryable = retryable == true }, AppErr)
end

local ok, err = pcall(function()
  error(AppErr.new("E_TIMEOUT", "upstream 504", true))
end)
print(ok, err.code, err.retryable, tostring(err))  -- false  E_TIMEOUT  true  [E_TIMEOUT] upstream 504
```
::

Notice that Lua does **not** prepend `file:line:` to non-string error objects — attach `trace = debug.traceback("", 2)` inside `AppErr.new` or inside an `xpcall` handler when you need both structured fields and stack traces.

## Resilience Patterns: Retry & Circuit Breaker

With structured `retryable` flags, an exponential backoff wrapper stays under 15 lines and avoids retrying permanent `4xx` validation errors:

::code-wrapper{language="lua"}
```lua
local function retry(fn, max_tries, sleep_fn)
  for attempt = 1, max_tries do
    local ok, res = pcall(fn, attempt)
    if ok then return res end
    if type(res) == "table" and not res.retryable then return nil, res end
    if attempt == max_tries then return nil, res end
    sleep_fn(math.min(0.1 * (2 ^ (attempt - 1)), 5.0))
  end
end
```
::

Pair retries with a compact **circuit breaker** so an overloaded downstream service fails fast instead of stalling worker coroutines:

::code-wrapper{language="lua"}
```lua
local function make_breaker(limit, cooldown, now_fn)
  local fails, opened_at = 0, 0
  return function(fn)
    if fails >= limit and (now_fn() - opened_at) < cooldown then
      return nil, "E_CIRCUIT_OPEN"
    end
    local ok, res = pcall(fn)
    if ok then fails = 0; return res end
    fails, opened_at = fails + 1, now_fn()
    return nil, res
  end
end
```
::

## Deterministic Cleanup with `<close>` (Lua 5.4+)

Before Lua 5.4, simulating `try / finally` required wrapping every body in `pcall`, saving results with `table.pack`, running cleanup, and re-throwing. With `<close>`, cleanup runs automatically on normal return, `break`, **and** uncaught errors — receiving the in-flight error object as its second parameter:

::code-wrapper{language="lua"}
```lua
local function defer(fn)
  return setmetatable({}, { __close = function(_, err) fn(err) end })
end

local function with_tx(db)
  db:exec("BEGIN")
  local _ <close> = defer(function(err)
    db:exec(err and "ROLLBACK" or "COMMIT")
  end)
  db:exec("INSERT INTO jobs VALUES (1)")
end
```
::

## 💡 Tips & Tricks

- **Performance**: Never use `error()` / `pcall()` for normal loop exits or routine cache misses — return `nil, err`. Unwinding frames and building tracebacks allocates strings and breaks LuaJIT trace compilation in older runtimes.
- **Performance**: Avoid `assert(ok, string.format("failed: %s", dump(big_table)))` on hot paths! Lua evaluates function arguments **eagerly** before calling `assert`, running `string.format` and `dump` even when `ok` is `true`. Use `if not ok then error(...) end`.
- **Debug**: `debug.getinfo(2, "Sl")` returns `{ short_src = ..., currentline = ... }` for lightweight structured logging without building a full multi-frame traceback string.
- **Safety**: Inside an `xpcall` message handler, never perform risky I/O that could throw a *second* error — if `msgh` throws, Lua aborts up to ~200 recursive retries and returns `"error in error handling"`, losing the original failure!

## ⚠️ Edge Cases & Gotchas

- **Trap (Lua 5.1 `xpcall` drops extra arguments)**: In strict Lua 5.1 (unlike LuaJIT and Lua 5.2+), `xpcall(fn, msgh)` does **not** forward extra arguments to `fn`! Wrap arguments in a closure `xpcall(function() return fn(a, b) end, msgh)` if supporting stock Lua 5.1.
- **Trap (Preserving multiple return values + `nil` holes across `pcall`)**: If a wrapped function can return `(nil, "reason")`, capturing `local ok, a, b = pcall(fn)` works for fixed arity, or use `table.pack(pcall(fn))` and `table.unpack(res, 2, res.n)` for arbitrary variadic returns.
- **Trap (Catching everything hides bugs)**: Blanket `local ok = pcall(fn)` with an empty failure branch swallows syntax typos (`attempt to call a nil value`) alongside network errors. Always inspect or log `err` when `not ok`.
- **Safety (`debug.sethook` in production)**: Line hooks (`debug.sethook(fn, "l")`) fire on every single VM instruction line and disable JIT compilation, slowing scripts by `10x–100x`. Always clear hooks with `debug.sethook()` immediately after profiling.

## 🔍 Spot the Bug

What happens if `parse_header(pkt)` runs `100,000` times per second on valid packets?

::code-wrapper{language="lua"}
```lua
local function hex_dump(s)
  return (s:gsub(".", function(c) return string.format("%02X ", c:byte()) end))
end

local function parse_header(pkt)
  assert(#pkt >= 8, "truncated packet: " .. hex_dump(pkt))
  return string.unpack(">I4I4", pkt)
end
```
::

<details>
<summary>Answer</summary>

Throughput collapses! `assert` is an ordinary Lua C function, **not** a short-circuiting macro. Lua evaluates `"truncated packet: " .. hex_dump(pkt)` on **every single valid packet** before `assert` even checks `#pkt >= 8`, running `gsub` and `string.format` per byte for nothing.

**Fix**: Guard expensive diagnostic formatting with an `if` branch (and pass level `2` so the error points at the caller):

::code-wrapper{language="lua"}
```lua
local function parse_header(pkt)
  if #pkt < 8 then
    error("truncated packet: " .. hex_dump(pkt), 2)
  end
  return string.unpack(">I4I4", pkt)
end
```
::

</details>
