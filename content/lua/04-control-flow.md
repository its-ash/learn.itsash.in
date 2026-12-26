---
title: "04 — Control Flow, Dispatch Tables & Iterator Protocols"
description: "`if` as statement, numeric/generic `for` with the iterator protocol, table dispatch as `switch`, `goto` for state machines."
section: "Foundations"
tags: ["control", "flow"]
---

# 04 — Control Flow, Dispatch Tables & Iterator Protocols

Lua keeps its control-flow grammar deliberately tiny: there is no `switch` statement, no `continue` keyword, and `if` is strictly a statement rather than an expression. Instead of bloating the compiler, Lua exposes fast primitives — **short-circuit value operators**, **`O(1)` function dispatch tables**, **`goto` labels**, and a zero-allocation **generic `for` iterator protocol**. A pro pictures every `for k, v in iter` loop as a simple 3-register state machine (`iterator_fn, invariant_state, control_var`) ticking inside the VM without allocating closures.

**Practice goal** · Avoid ternary and float-loop traps, replace `switch` chains with dispatch tables, and write custom iterators.

## Quick prediction

What happens here, and why?

::code-wrapper{language="lua"}
```lua
local allow_empty = true
local label = allow_empty and false or "fallback"
print(label)
```
::

<details>
<summary>Check your reasoning</summary>

Prints `"fallback"` — **not** `false`!
`allow_empty and false` evaluates to `false`. Then `false or "fallback"` sees a falsy left side and evaluates to `"fallback"`. Never use `cond and a or b` when `a` can evaluate to `false` or `nil`!

</details>

## `if` Statements & the `and`/`or` Ternary Trap

Logical operators `and` and `or` short-circuit and return the **deciding operand value** (not a coerced boolean), while `not` always returns `true` or `false`:

::code-wrapper{language="lua"}
```lua
print("hi" and 42)   -- 42   (left is truthy → returns right)
print(nil and 42)    -- nil  (left is falsy  → short-circuits left)
print(false or "ok") -- "ok" (left is falsy  → returns right)
print(not 0)         -- false (remember: 0 is truthy!)
```
::

When the "true" branch might legitimately be `false` or `nil`, write an explicit `if`/`else` statement instead of a clever broken one-liner:

::code-wrapper{language="lua"}
```lua
-- ✅ Pro: crystal clear and handles `false` / `nil` branches safely
local res
if allow_empty then res = false else res = "fallback" end
```
::

## Numeric `for` Loops: Steps, Bounds & Float Drift

`for i = start, stop, step do` evaluates `start`, `stop`, and `step` (default `+1`) **once** before entering the loop, and creates a fresh local `i` for every iteration:

::code-wrapper{language="lua"}
```lua
for i = 3, 1 do print(i) end     -- prints NOTHING (default step is +1, and 3 > 1)
for i = 3, -1, -2 do print(i) end -- prints 3, 1, -1
```
::

Never step by binary-inexact decimals like `0.1`: IEEE-754 rounding drift (`0.1 * 10` accumulated via `+` becomes `1.0000000000000002 > 1.0`) can silently drop your final iteration!

::code-wrapper{language="lua"}
```lua
-- ❌ Naive: accumulated float error often stops at 0.9, skipping 1.0!
for x = 0.1, 1.0, 0.1 do end

-- ✅ Pro: loop over exact integers and scale
for i = 1, 10 do
  local x = i / 10
end
```
::

## `while`, `repeat ... until`, and `goto continue`

Unlike C's `do ... while`, Lua's `repeat ... until cond` keeps locals declared *inside* the loop body in scope for the `until` condition:

::code-wrapper{language="lua"}
```lua
local attempts = 0
repeat
  attempts = attempts + 1
  local done = (attempts == 3)
until done -- `done` is still in scope here!
```
::

Lua has no `continue` keyword, and `break` only exits the **innermost** loop. Since Lua 5.2+, `goto` with `::label::` cleanly handles both `continue` and multi-loop escapes:

::code-wrapper{language="lua"}
```lua
for _, n in ipairs({ 10, -3, 25, 0, 8 }) do
  if n <= 0 then goto continue end
  print("valid:", n)
  ::continue::
end
```
::

## Generic `for` & the Zero-Allocation Iterator Protocol

Every `for k, v in explist do` loop expects `explist` to produce three values: `(iter_fn, state, ctrl_var)`. Each step calls `k, v = iter_fn(state, ctrl_var)`, updates `ctrl_var = k`, and stops as soon as `k == nil`.

| Built-in | Visits | Order | Stops At First `nil` Hole? |
|---|---|---|---|
| `ipairs(t)` | Integer keys `1, 2, ...` | Sequential `1..n` | **Yes** |
| `pairs(t)` | All keys (array + hash) | **Arbitrary hash order** | No (visits all non-`nil` keys) |

You can write **closure-based iterators** (easy, allocates 1 closure per loop) or **stateless iterators** like `ipairs` (zero heap allocations per loop — critical in 60 FPS game loops):

::code-wrapper{language="lua"}
```lua
-- ✅ Pro stateless reverse iterator: 0 allocations when called!
local function rev_next(t, i)
  i = i - 1
  if i >= 1 then return i, t[i] end
end

local function ripairs(t) return rev_next, t, #t + 1 end

for i, v in ripairs({ "a", "b", "c" }) do print(i, v) end -- 3 c, 2 b, 1 a
```
::

## Table Dispatch: Lua's `O(1)` `switch` Statement

Instead of a 15-branch `elseif` chain (`O(n)` string comparisons), pros map keys directly to handler functions in a lookup table (`O(1)` hash lookup):

::code-wrapper{language="lua"}
```lua
local handlers = {
  ping = function() return "pong" end,
  add  = function(a, b) return a + b end,
}

local function dispatch(cmd, ...)
  local fn = handlers[cmd]
  if not fn then return nil, "unknown command: " .. tostring(cmd) end
  return fn(...)
end

print(dispatch("add", 4, 9)) -- 13
```
::

## Scoped Resource Lifetimes with `do ... end` & `<close>`

Wrap temporary buffers or file handles in `do ... end`. In Lua 5.4+, annotating a local with `<close>` guarantees its `__close` metamethod runs the instant execution leaves the block — whether normally, via `break`/`goto`/`return`, or on an uncaught error:

::code-wrapper{language="lua"}
```lua
do
  local f <close> = assert(io.open("/dev/null", "r"))
  print(type(f))
end -- `f` is guaranteed closed right here!
```
::

## 💡 Tips & Tricks

- **Performance**: Prefer numeric `for i = 1, #t do` over `ipairs(t)` in ultra-hot inner loops; both PUC-Rio Lua and LuaJIT compile numeric `for` into a single dedicated VM instruction (`OP_FORLOOP`).
- **Determinism**: Never rely on `pairs(t)` iteration order for tests, serialization, or network checksums — Lua randomizes hash seeds per run. Sort keys into an array first:

::code-wrapper{language="lua"}
```lua
local keys = {}
for k in pairs(cfg) do keys[#keys + 1] = k end
table.sort(keys)
for _, k in ipairs(keys) do print(k, cfg[k]) end
```
::

- **Clarity**: Restrict `goto` strictly to `::continue::`, multi-loop `::found::` breaks, and parser state machines. Never jump backward when a `while` loop expresses the intent.

## ⚠️ Edge Cases & Gotchas

- **`goto` cannot jump over a `local` into its active scope**: Putting `::continue::` *before* the end of a block that declares a `local` after the `goto` fails to compile! Always place `::continue::` as the **very last statement** inside the loop body (or wrap locals in an inner `do ... end`).

::code-wrapper{language="lua"}
```lua
for i = 1, 3 do
  if i == 2 then goto continue end
  local msg = "item " .. i -- ERROR if anything existed AFTER ::continue:: using msg!
  print(msg)
  ::continue::             -- Safe ONLY because block ends immediately here
end
```
::

- **Integer keys vs numeric string keys in dispatch tables**: `routes[404]` and `routes["404"]` are **two completely separate keys** (`404 ~= "404"`), whereas `routes[404.0]` aliases `routes[404]` in Lua 5.3+. Normalize external keys (`tonumber` or `tostring`) before lookup.
- **Mutating the loop variable inside `for i = 1, 5`**: Assigning `i = 99` inside a numeric `for` body only modifies a shadow local for that single iteration; the VM's internal loop counter ignores your assignment and still runs `2, 3, 4, 5`! Use a `while` loop when you must advance the index dynamically.

## 🔍 Spot the Bug

This token scanner tries to skip `"--"` comment tokens along with the comment text immediately following them by advancing `i = i + 1` inside a numeric `for` loop. What actually prints?

::code-wrapper{language="lua"}
```lua
local tokens = { "SELECT", "--", "secret_comment", "FROM", "users" }
local kept = {}

for i = 1, #tokens do
  if tokens[i] == "--" then
    i = i + 1 -- try to skip the next token too
  else
    kept[#kept + 1] = tokens[i]
  end
end

print(table.concat(kept, " "))
```
::

<details>
<summary>Answer</summary>

It prints `SELECT secret_comment FROM users` — `"secret_comment"` was **not** skipped!

In Lua, a numeric `for` loop keeps a hidden internal VM counter register and copies it into a fresh `local i` at the top of each iteration. Mutating `i = i + 1` inside the body has **zero effect** on the next iteration's `i`!

Fix it by switching to a `while i <= #tokens` loop whenever iteration needs variable step jumps:

::code-wrapper{language="lua"}
```lua
local i = 1
while i <= #tokens do
  if tokens[i] == "--" then
    i = i + 2
  else
    kept[#kept + 1] = tokens[i]
    i = i + 1
  end
end
```
::

</details>
