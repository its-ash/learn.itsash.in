---
title: "03 — Functions, Closures, Varargs & TCO"
description: "First-class functions, MRV truncation rules, varargs with `select`/`pack`, proper tail calls, state machines."
section: "Foundations"
tags: ["functions"]
---

# 03 — Functions, Closures, Varargs & TCO

In Lua, every function is an anonymous closure created at runtime — even `function foo()` is simply syntactic sugar for assigning a closure to `foo`. What makes Lua's function model uniquely expressive (and full of subtle traps) is how the register VM handles **multiple return values (MRVs)**, stack-resident **varargs (`...`)**, and guaranteed **proper tail calls (PTC)**. A pro pictures function arguments and returns as dynamic register slices on the Lua stack that expand or truncate depending on their exact syntactic position.

**Practice goal** · Wield multiple returns, `nil`-safe varargs, private closure state, and zero-stack tail calls cleanly.

## Quick prediction

What happens here, and why?

::code-wrapper{language="lua"}
```lua
local function pair() return "a", "b" end
print(pair(), "c")
print("c", pair())
```
::

<details>
<summary>Check your reasoning</summary>

Line 2 prints `a   c` (Notice `"b"` vanished!). Line 3 prints `c   a   b`.
In Lua, a multi-return call or `...` expands to **all** its values **only when it is the very last expression** in an expression list. Anywhere else, Lua truncates it to strictly 1 value.

</details>

## Declarations, Recursion & Method Sugar

Writing `local function f() ... end` is **not** quite identical to `local f = function() ... end`. The first declares `local f` *before* compiling the body so recursive calls resolve to the local variable instead of looking up a global `f`:

::code-wrapper{language="lua"}
```lua
-- ❌ Naive: `fact` is not in scope inside the right-hand side; looks up _G.fact (nil!)
local bad_fact = function(n) return n <= 1 and 1 or n * bad_fact(n - 1) end

-- ✅ Pro: `local function` pre-declares `fact` before compiling the body
local function fact(n) return n <= 1 and 1 or n * fact(n - 1) end
print(fact(5)) -- 120
```
::

Similarly, colon syntax `obj:send(msg)` is pure sugar for passing `obj` as hidden first parameter `self` (`obj.send(obj, msg)`):

::code-wrapper{language="lua"}
```lua
local Counter = { n = 0 }
function Counter:add(dx) self.n = self.n + dx; return self.n end

print(Counter:add(5), Counter.add(Counter, 2)) -- 5  7
```
::

If a function takes a single table or string literal, Lua lets you omit parentheses (`create_server { port = 8080 }`), which powers Lua's clean config DSLs.

## Multiple Return Values (MRV) & Truncation Rules

Functions can return any number of comma-separated values with zero tuple allocation on the heap. Where beginners trip up is **positional truncation**:

| Call Context | How `f()` Expands (when `f()` returns `10, 20`) | Result |
|---|---|---|
| `local a, b = f()` | Last expression → expands all | `a = 10, b = 20` |
| `local a, b = f(), 99` | Not last → **truncated to 1 value!** | `a = 10, b = 99` (`20` lost) |
| `local t = { f() }` | Last in table → expands all | `{ 10, 20 }` |
| `local t = { f(), 99 }` | Not last → **truncated to 1 value!** | `{ 10, 99 }` |
| `return (f())` | Wrapped in `()` → **forced to 1 value!** | Returns only `10` |

Wrapping a call in extra parentheses `(fn())` deliberately discards extra return values — crucial when passing `string.gsub` (which returns `new_str, match_count`) into `tonumber` or `print`:

::code-wrapper{language="lua"}
```lua
-- string.gsub returns ("42", 1); tonumber("42", 1) crashes because base 1 is invalid!
-- print(tonumber((" 42 "):gsub("%s+", ""))) --> ERROR without extra parens on gsub!
local clean = ((" 42 "):gsub("%s+", "")) -- extra parens keep ONLY "42"
print(tonumber(clean))                   -- 42
```
::

## Varargs (`...`), `select`, and `table.pack`

Avoid packing `{...}` in hot paths or when arguments might contain `nil` holes. Instead, inspect stack varargs directly with `select("#", ...)` (zero heap allocation) or preserve exact counts with `table.pack(...)`:

::code-wrapper{language="lua"}
```lua
-- ❌ Naive: `{...}` drops trailing nils and `#` breaks on middle nils
local function count_bad(...) return #{ ... } end
print(count_bad("a", nil, nil)) -- 1 (wrong: 3 arguments were passed!)
```
::

Use `select` for zero-allocation loops, or `table.pack` / `table.unpack(t, 1, t.n)` when storing arguments for delayed execution:

::code-wrapper{language="lua"}
```lua
-- ✅ Pro: preserves every nil slot accurately
local function defer(fn, ...)
  local args = table.pack(...) -- stores args.n = exact argument count
  return function() return fn(table.unpack(args, 1, args.n)) end
end

local job = defer(print, "user", nil, "ok", nil)
job() -- user  nil  ok  nil
```
::

For fast vararg inspection without allocating any table at all:

::code-wrapper{language="lua"}
```lua
local function sum_all(...)
  local total = 0
  for i = 1, select("#", ...) do
    total = total + (select(i, ...) or 0)
  end
  return total
end
print(sum_all(10, nil, 25, 5)) -- 40
```
::

## Closures for True Private State

Table fields are always public in Lua. When you need tamper-proof encapsulation (like credentials, balances, or rate-limiter tokens), store state in closure upvalues instead of `self`:

::code-wrapper{language="lua"}
```lua
local function make_wallet(balance)
  return {
    deposit  = function(n) assert(n > 0); balance = balance + n; return balance end,
    withdraw = function(n) assert(n > 0 and balance >= n); balance = balance - n; return balance end,
    peek     = function() return balance end,
  }
end

local w = make_wallet(100)
print(w.deposit(50), w.balance) -- 150  nil (`balance` cannot be read or mutated directly)
```
::

## Proper Tail Calls (PTC) & Zero-Stack State Machines

When a function ends with `return other_fn(args)` — literally returning the **exact, unmodified call** — Lua reuses the current stack frame instead of pushing a new one. You can recurse millions of times in `O(1)` stack memory.

Be careful: doing **any** work after the call breaks tail position!

::code-wrapper{language="lua"}
```lua
-- ❌ Not a tail call: `+ n` happens AFTER `sum_bad` returns (overflows stack on large n)
local function sum_bad(n) return n == 0 and 0 or n + sum_bad(n - 1) end

-- ✅ Proper tail call: accumulator moves math BEFORE the call; constant O(1) stack!
local function sum_pro(n, acc)
  acc = acc or 0
  if n == 0 then return acc end
  return sum_pro(n - 1, acc + n)
end
print(sum_pro(1000000)) -- 500000500000 (zero stack growth)
```
::

Pros model protocol parsers and game AI as mutually recursive state functions using tail calls — crisp control flow with zero stack buildup:

::code-wrapper{language="lua"}
```lua
local idle, active

function idle(ev, rest, i)
  if not ev then return "stopped" end
  return ev == "start" and active(rest[i], rest, i + 1) or idle(rest[i], rest, i + 1)
end

function active(ev, rest, i)
  if not ev then return "running" end
  return ev == "stop" and idle(rest[i], rest, i + 1) or active(rest[i], rest, i + 1)
end

local events = { "ping", "start", "work", "Running" }
print(idle(events[1], events, 2)) -- running
```
::

*(Note: above, `ev == "start" and active(...) or idle(...)` evaluates inside a boolean expression, which is **not** a tail call! Always use `if ev == "start" then return active(...) else return idle(...) end` for genuine PTC!)*

Let's write that exact transition properly so the VM emits the `TAILCALL` opcode:

::code-wrapper{language="lua"}
```lua
local function step_idle(events, i)
  local ev = events[i]
  if not ev then return "idle" end
  if ev == "start" then return step_idle(events, i + 1) end -- emits OP_TAILCALL
  return step_idle(events, i + 1)
end
```
::

## 💡 Tips & Tricks

- **Debug**: Wrap entrypoints in `xpcall(fn, debug.traceback)` instead of `pcall(fn)`. `pcall` unwinds the stack before returning the error string, losing caller frames; `xpcall` runs the handler *before* unwinding!

::code-wrapper{language="lua"}
```lua
local ok, err = xpcall(function() error("bad packet") end, debug.traceback)
```
::

- **Performance**: Avoid creating anonymous closures inside inner per-frame loops (`60 FPS * 1,000 entities = 60,000 GC allocations/sec`). Hoist helper functions to module scope and pass context as arguments.
- **Idiom**: Make configuration or factory tables directly callable like functions via the `__call` metamethod (`setmetatable(M, { __call = function(_, ...) return M.new(...) end })`).

## ⚠️ Edge Cases & Gotchas

- **Expressions that silently kill Proper Tail Calls**: None of the following are tail calls in Lua, and all of them grow the call stack:
  - `return (f(x))` — parentheses force single-return adjustment after `f` finishes.
  - `return f(x) + 1` or `return cond and f(x) or g(x)` — operators inspect/adjust the result after the call.
  - `local r = f(x); return r` — stores into a local before returning.
  - Calling `return f(x)` inside a block holding a Lua 5.4 `<close>` variable — cleanup must run *after* `f(x)` returns!
- **Forgetting `:` vs `.` shifts every parameter by one**: Calling `player.damage(50)` instead of `player:damage(50)` binds `self = 50` and `amount = nil`, producing cryptic `attempt to index a number value (local 'self')` errors.
- **Memoizing `nil` or `false` results**: In a memoize wrapper, checking `if cache[k] then return cache[k] end` recomputes whenever `fn(k)` legitimately returns `false` or `nil`. Check `if cache[k] ~= nil` (and use a unique sentinel `local NIL = {}` if `nil` results must be cached).

## 🔍 Spot the Bug

A developer writes a helper that logs every call to an API function and forwards all its arguments and return values. Two subtle bugs break production callers — what are they?

::code-wrapper{language="lua"}
```lua
local function trace_calls(name, fn)
  return function(...)
    print("[CALL]", name, ...)
    local res = fn(...)
    return res
  end
end

local function split_host_port() return "127.0.0.1", 8080 end
local traced = trace_calls("split", split_host_port)
local host, port = traced()
print(host, port)
```
::

<details>
<summary>Answer</summary>

It prints `127.0.0.1   nil` — the second return value (`8080`) was silently dropped!

1. **Bug 1 (MRV truncation)**: `local res = fn(...)` only captures the **first** return value of `fn(...)`, discarding `8080` (and also breaking tail-call optimization!).
2. **Fix**: Simply `return fn(...)` directly on the last line! That forwards **all** multiple return values and makes `fn(...)` a zero-overhead proper tail call:

::code-wrapper{language="lua"}
```lua
local function trace_calls(name, fn)
  return function(...)
    print("[CALL]", name, ...)
    return fn(...) -- forwards ALL return values + proper tail call!
  end
end
```
::

</details>
