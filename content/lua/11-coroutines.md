---
title: "11 — Coroutines, Cooperative Multitasking & Generators"
description: "`create`/`resume`/`yield` protocol, stackful yielding, generators as iterators, producer-consumer pipelines, cooperative scheduler."
section: "Advanced"
tags: ["coroutines"]
---

# 11 — Coroutines, Cooperative Multitasking & Generators

Every request handler in OpenResty/Nginx, frame-sliced AI routine in game engines, and async plugin task in Neovim runs on a Lua **coroutine**. Under the hood, a coroutine (`type(co) == "thread"`) is **not** an OS kernel thread — it is an independent `lua_State` call stack inside the same single-threaded VM (~`1–2 KB` of RAM) that suspends voluntarily at `coroutine.yield` and resumes right where it left off. Because Lua coroutines are **asymmetric** (`resume` and `yield` are distinct operations) and **stackful**, you can pause execution arbitrarily deep inside nested helper functions without polluting your codebase with `async`/`await` keywords.

**Practice goal** · Trace bidirectional `resume`/`yield` data flow, write lazy stackful iterators, compose pull pipelines, and schedule non-blocking tasks cleanly.

## Quick prediction

What happens here, and why?

::code-wrapper{language="lua"}
```lua
local co = coroutine.create(function(x) return x + 1 end)
print(coroutine.resume(co, 6))
print(coroutine.resume(co, 6))
```
::

<details>
<summary>Check your reasoning</summary>

First line prints `true  7`; second line prints `false  cannot resume dead coroutine`. `coroutine.resume` acts like `pcall` — it returns `true` plus yielded/returned values while alive, and transitions the coroutine to `"dead"` once its body returns or throws.

</details>

## Lifecycle States & Bidirectional Value Passing

A coroutine moves through four `coroutine.status(co)` states:

| Status | Meaning |
|---|---|
| `"suspended"` | Freshly created via `coroutine.create(fn)` or paused inside `coroutine.yield(...)` |
| `"running"` | Currently executing on this stack (`coroutine.running()` returns `co, is_main`) |
| `"normal"` | Resumed *another* child coroutine and is waiting for that child to yield/return |
| `"dead"` | Returned normally or threw an uncaught error; its stack cannot be resumed again |

Values flow **both ways** across `resume` and `yield` — memorize one rule: **first `resume` feeds function parameters; every later `resume` becomes the return value of the paused `yield()`**:

::code-wrapper{language="lua"}
```lua
local co = coroutine.create(function(a)       -- 1st resume passes a = 10
  local b = coroutine.yield(a * 2)            -- yields 20; 2nd resume sets b = 5
  return a + b                                -- returns 15 to 2nd resume, then dies
end)

print(coroutine.resume(co, 10))  -- true  20
print(coroutine.resume(co, 5))   -- true  15
print(coroutine.status(co))      -- "dead"
```
::

## `coroutine.wrap` & Lazy `for` Iterators

`coroutine.wrap(fn)` wraps `create` + `resume` into a plain callable function that strips the leading `true` boolean (and re-throws errors directly instead of returning `false, err`). Because generic `for x in iter do` simply calls `iter()` until the first return value is `nil`, any `coroutine.wrap` generator works directly as a `for`-loop iterator!

::code-wrapper{language="lua"}
```lua
local function fib_upto(limit)
  return coroutine.wrap(function()
    local a, b = 0, 1
    while b <= limit do
      coroutine.yield(b)
      a, b = b, a + b
    end
  end)
end

for n in fib_upto(30) do io.write(n, " ") end  -- 1 1 2 3 5 8 13 21
```
::

## Why Stackful Matters: Recursive Tree Iteration

In JavaScript or Python (`yield` / `yield from`), a generator can only yield from its own top frame. Because Lua coroutines own a full call stack, a recursive helper can call `coroutine.yield` ten frames deep and suspend the entire coroutine cleanly — zero manual stack arrays required:

::code-wrapper{language="lua"}
```lua
local function walk_tree(root)
  local function visit(node)
    if not node then return end
    visit(node.left)
    coroutine.yield(node.val)  -- yields across arbitrary recursion depth!
    visit(node.right)
  end
  return coroutine.wrap(function() visit(root) end)
end
```
::

## Pull-Based Producer–Consumer Pipelines

Chaining `coroutine.wrap` stages builds lazy streaming pipelines with automatic backpressure: upstream stages compute zero items until the downstream consumer pulls the next value:

::code-wrapper{language="lua"}
```lua
local function filter(src, pred)
  return coroutine.wrap(function()
    for v in src do if pred(v) then coroutine.yield(v) end end
  end)
end

local function map(src, fn)
  return coroutine.wrap(function()
    for v in src do coroutine.yield(fn(v)) end
  end)
end
```
::

Composing stages reads like Unix pipes while keeping memory `O(1)` even over million-line streams:

::code-wrapper{language="lua"}
```lua
local nums = coroutine.wrap(function()
  for _, s in ipairs({ "10", "bad", "25", "40" }) do coroutine.yield(tonumber(s)) end
end)
-- Wait: yielding nil terminates `for`! Filter non-numbers BEFORE yielding:
```
::

Watch that subtle trap above: in generic `for v in iter do`, yielding `nil` (`tonumber("bad")`) **terminates the loop immediately**! Always skip or wrap nullable items before yielding to a `for` consumer:

::code-wrapper{language="lua"}
```lua
local function numbers_from(list)
  return coroutine.wrap(function()
    for _, s in ipairs(list) do
      local n = tonumber(s)
      if n then coroutine.yield(n) end
    end
  end)
end

for v in map(filter(numbers_from({ "10", "bad", "25" }), function(n) return n > 12 end),
             function(n) return n * 2 end) do
  print(v)  -- 50
end
```
::

## Cooperative Event Loop & `coroutine.close` (Lua 5.4+)

Frameworks like OpenResty and Neovim turn callback-based non-blocking I/O into straight-line code by passing the current coroutine into an async callback, yielding immediately, and calling `coroutine.resume(co, result)` when the socket or timer fires:

::code-wrapper{language="lua"}
```lua
local function await(register_async)
  local co = assert(coroutine.running(), "await must run inside a coroutine")
  register_async(function(...) assert(coroutine.resume(co, ...)) end)
  return coroutine.yield()
end
```
::

What if a suspended coroutine holds `<close>` resources (like an open file or DB transaction) and you cancel the task early so it never resumes to completion? In Lua 5.4+, call `coroutine.close(co)`: it unwinds the suspended stack, runs all pending `__close` metamethods, and marks `co` `"dead"`:

::code-wrapper{language="lua"}
```lua
local co = coroutine.create(function()
  local _ <close> = setmetatable({}, { __close = function() print("released!") end })
  coroutine.yield("paused")
end)
coroutine.resume(co)
assert(coroutine.close(co))  -- prints "released!", status -> "dead"
```
::

## 💡 Tips & Tricks

- **Safety**: Use `coroutine.wrap` when iterating locally where exceptions should bubble up immediately; use `coroutine.create` + `coroutine.resume` in schedulers so one crashing task returns `false, err` without killing the entire event loop.
- **Debug**: Pass a coroutine as the **first argument** to `debug.traceback(co, err)` after `coroutine.resume` returns `false, err`! Unlike `pcall`, a failed coroutine preserves its dead stack intact until GC so you can inspect the exact crash backtrace afterward!

::code-wrapper{language="lua"}
```lua
local co = coroutine.create(function() error("task boom") end)
local ok, err = coroutine.resume(co)
if not ok then print(debug.traceback(co, err)) end  -- full coroutine stack trace!
```
::

- **Safety**: Check `coroutine.isyieldable()` (Lua 5.3+) before yielding inside library helpers that might be called from the main thread or across a non-yieldable C boundary.
- **Performance**: For ultra-hot inner-loop iterators (millions of integers per second without nested recursion), a simple stateful closure (`local i = 0; return function() ... end`) allocates less than creating a coroutine stack. Save coroutines for stateful grammars, trees, and async I/O.

## ⚠️ Edge Cases & Gotchas

- **Trap (Yielding across C-call boundaries)**: In standard Lua 5.1, `table.sort`, `string.gsub` callbacks, metamethods, and `pcall` execute across C stack frames that cannot be suspended — yielding inside them throws `"attempt to yield across C-call boundary"`. Lua 5.2+ and LuaJIT 2.1 support yieldable `pcall`/`xpcall` and metamethods, **except** C iterators/comparators like `table.sort` or `__gc`/`__close` finalizers!
- **Trap (CPU starvation blocks everything)**: Cooperative multitasking has **zero preemption**. A tight CPU loop (`while true do ... end` without `coroutine.yield()`) freezes every other coroutine on the thread and stalls timers/heartbeats. Yield periodically during heavy batch loops.
- **Trap (Yielding `nil` stops `for ... in` loops)**: A generic `for` loop stops the moment the first yielded value is `nil`. Yield a sentinel (`false`) or put a boolean/index first (`for idx, val in gen do`).
- **Gotcha (Abandoned suspended coroutines & `<close>`)**: If you drop all references to a paused coroutine without calling `coroutine.close(co)`, its `<close>` variables will **not** run deterministically (only `__gc` runs when eventually collected). Always `coroutine.close(co)` cancelled tasks in Lua 5.4+.

## 🔍 Spot the Bug

What gets printed by this request pipeline, and why is `"first_token"` completely lost?

::code-wrapper{language="lua"}
```lua
local worker = coroutine.create(function()
  local token = coroutine.yield("ready")
  return "auth=" .. tostring(token)
end)

print(coroutine.resume(worker, "first_token"))
print(coroutine.resume(worker))
```
::

<details>
<summary>Answer</summary>

Prints:
1. `true  ready`
2. `true  auth=nil`

**Why**: The arguments to the **first** `coroutine.resume(worker, "first_token")` are passed as parameters to the coroutine's main function `function() ... end` (which takes zero parameters, so `"first_token"` is discarded!). `local token = coroutine.yield("ready")` receives the arguments passed to the **second** `coroutine.resume(worker, ...)` call, which passed nothing (`nil`).

**Fix**: Either accept `token` as a function parameter if sent on startup, or pass `"first_token"` on the second `resume` after observing `"ready"`:

::code-wrapper{language="lua"}
```lua
print(coroutine.resume(worker))                 -- true  ready
print(coroutine.resume(worker, "first_token"))  -- true  auth=first_token
```
::

</details>
