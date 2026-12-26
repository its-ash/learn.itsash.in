---
title: "15 — Best Practices, Patterns & Production Engineering"
description: "Strict mode, module design, error architecture, RAII via `<close>`, config layering, logging, anti-patterns catalog."
section: "Advanced"
tags: ["best", "practices"]
---

# 15 — Best Practices, Patterns & Production Engineering

Lua's flexibility is both its superpower and its sharpest trap: a single misspelled variable silently creates or reads `nil` from `_G`, `opts.enabled or true` quietly overwrites an explicit `false`, and an unclosed file handle leaks descriptors under error bursts. Production Lua teams eliminate entire bug classes through five habits: locking `_G` (plus `luacheck` in CI), keeping module state strictly local, returning `(nil, err)` across expected boundaries, releasing resources deterministically with `<close>`, and validating config upfront.

**Practice goal** · Preserve false, zero and an empty string in configuration.

## Quick prediction

What happens here, and why?

::code-wrapper{language="lua"}
```lua
local enabled = false
print(enabled or true)
```
::

<details>
<summary>Check your reasoning</summary>

Prints `true`! Because `false` and `nil` are both falsy, `enabled or true` discards an intentional `false`. Always write `if enabled == nil then enabled = true end` for boolean options.

</details>

## Locking `_G` Against Accidental Globals

By default, writing ` user_id = 42` without `local` mutates `_G`, and reading `usr_id` evaluates to `nil`. Attaching `__newindex` and `__index` to `_G` at startup turns typos into immediate, loud stack traces:

::code-wrapper{language="lua"}
```lua
setmetatable(_G, {
  __newindex = function(_, k)
    error("write to undeclared global: " .. tostring(k), 2)
  end,
  __index = function(_, k)
    error("read of undeclared global: " .. tostring(k), 2)
  end,
})
```
::

Pair runtime `_G` guards with static linting via **`luacheck`** so typos fail before code ever runs:

::code-wrapper{language="bash"}
```bash
luacheck src/ test/ --std lua54 --no-unused-args
```
::

## Production Module Anatomy

Never mutate `_G` inside a module, and avoid storing singleton mutable state at module scope when multiple instances might coexist. Return a clean local table `M` with constructor-scoped state:

::code-wrapper{language="lua"}
```lua
local sformat = string.format
local Limiter = {}
Limiter.__index = Limiter

function Limiter.new(max_rps)
  assert(type(max_rps) == "number" and max_rps > 0, "max_rps must be > 0")
  return setmetatable({ max_rps = max_rps, count = 0 }, Limiter)
end

function Limiter:allow()
  if self.count >= self.max_rps then return false, sformat("limit %d", self.max_rps) end
  self.count = self.count + 1
  return true
end

return Limiter
```
::

## Error Architecture: `(nil, err)` vs `error()`

Use a consistent two-tier contract across every service:

| Failure Type | Idiom | Example |
|---|---|---|
| Expected operational failure | Return `nil, err_table_or_msg` | Socket timeout, user not found, bad JSON |
| Programmer contract violation | Raise `error(msg, 2)` / `assert` | `nil` required config, wrong argument type |
| Top-level request boundary | Catch with `xpcall(fn, debug.traceback)` | HTTP worker, plugin hook, coroutine loop |

Structured error tables let callers branch cleanly on retryability without fragile regexes on message strings:

::code-wrapper{language="lua"}
```lua
local function err_transient(code, msg)
  return { code = code, msg = msg, retryable = true }
end

local data, err = fetch_remote()
if not data then
  if err.retryable then schedule_retry() end
  return nil, err
end
```
::

## Deterministic Cleanup with `<close>` (RAII)

Relying on garbage collection (`__gc`) to close files, sockets, or mutex locks is non-deterministic—under low memory pressure, handles stay open for minutes. Lua 5.4's `<close>` attribute guarantees `__close` runs the instant the variable's lexical scope exits, even on `return`, `break`, or uncaught `error()`:

::code-wrapper{language="lua"}
```lua
local function with_lock(lock)
  return setmetatable({}, { __close = function() lock:release() end })
end

local function update_account(lock, fn)
  lock:acquire()
  local _guard <close> = with_lock(lock)
  return fn() -- lock:release() runs guaranteed, even if fn() throws!
end
```
::

*(On Lua 5.1 / LuaJIT, wrap `fn()` in `pcall`, run `lock:release()`, and re-raise on `!ok`.)*

## Safe Configuration Layering & Sandboxed Config Files

When merging config layers (`defaults` → `file` → `env` → `cli`), preserve falsy booleans (`false`) and load Lua config files in text-only mode (`"t"`) with an empty environment `{}` so config files cannot execute arbitrary `os.execute` calls:

::code-wrapper{language="lua"}
```lua
local function merge_opts(defaults, overrides)
  local out = {}
  for k, v in pairs(defaults) do out[k] = v end
  for k, v in pairs(overrides or {}) do out[k] = v end -- preserves `false`!
  return out
end

local chunk = assert(loadfile("app.conf.lua", "t", {})) -- "t" blocks bytecode, {} blocks _G
local cfg = merge_opts({ tls = true, port = 8080 }, chunk())
```
::

## Common Production Anti-Patterns

| ❌ Anti-Pattern | ✅ Production Idiom | Why It Matters |
|---|---|---|
| `opts.tls or true` | `opts.tls == nil and true or opts.tls` (careful: ternary trap!) → `if opts.tls == nil then ...` | `false and a or b` still evaluates to `b` when the middle branch is `false`! Use `if x == nil`. |
| `for k in pairs(t) do t[new_k] = 1 end` | Collect new keys first, insert after loop | Inserting new keys during `pairs` triggers undefined `next()` traversal / errors. |
| `#sparse_table` | Track explicit `.n` count | `#t` stops at *any* arbitrary `nil` border in a sparse table. |
| Ignoring `local ok, err = f(...)` | Always check `if not ok then ... end` | Unchecked `nil` propagates into distant `attempt to index a nil value` crashes. |

Notice the subtle Lua ternary trap above: `cond and val_true or val_false` breaks whenever `val_true` itself can be `false` or `nil`!

::code-wrapper{language="lua"}
```lua
local user_flag = false
-- ❌ BUG: (user_flag ~= nil) is true -> evaluates `false or true` -> returns true!
local bad = (user_flag ~= nil) and user_flag or true

-- ✅ SAFE: explicit nil check handles false cleanly
local good = true
if user_flag ~= nil then good = user_flag end
```
::

## 💡 Tips & Tricks

- **Static Analysis First**: Add `.luacheckrc` with `std = "lua54"` (or `"luajit"`) to every repository—catching shadowed locals and globals statically costs zero runtime CPU.
- **Flush Structured Logs on Error**: Buffered `stderr` / file streams can lose the final lines before a C host crash; call `io.stderr:flush()` on `ERROR`/`FATAL` log entries.
- **Immutable State Patches**: Shallow-copy config or state tables on update instead of mutating shared tables across coroutines to prevent mid-yield race bugs.
- **Text-Only `load`**: Always pass mode `"t"` (`load(src, name, "t", env)`) whenever loading dynamic strings so crafted binary bytecode cannot bypass VM safety checks.

## ⚠️ Edge Cases & Gotchas

- **Mutating Keys Inside `pairs()`**: Assigning `t[existing_k] = nil` during `pairs(t)` is permitted in Lua, but inserting a **new** key (`t[new_k] = v`) may rehash the table mid-scan and crash `invalid key to 'next'`.
- **`error(msg, 0)` Strips File/Line Context**: Only pass level `0` when throwing structured table objects whose context is already captured; passing `0` on string errors hides where the crash happened.
- **`0` and `""` Are Truthy**: Porting JavaScript or Python checks like `if count then` or `if err_str then` silently executes when `count == 0` or `err_str == ""`. Compare `count > 0` and `err_str ~= ""` explicitly.

## 🔍 Spot the Bug

Why does deleting users occasionally crash with `invalid key to 'next'` or skip entries in production?

::code-wrapper{language="lua"}
```lua
local function archive_inactive(sessions)
  for id, sess in pairs(sessions) do
    if sess.expired then
      sessions[id] = nil
      sessions["archived:" .. id] = sess
    end
  end
end
```
::

<details>
<summary>Answer</summary>

While clearing an existing key (`sessions[id] = nil`) during `pairs()` is safe, inserting a **brand-new key** (`sessions["archived:" .. id] = sess`) while iterating with `pairs` mutates/rehashes the hash table mid-traversal. Lua's `next()` cursor loses its bucket position, skipping keys or throwing `invalid key to 'next'`.

Fix: collect expired IDs first, then mutate in a second pass:

::code-wrapper{language="lua"}
```lua
local expired = {}
for id, sess in pairs(sessions) do
  if sess.expired then expired[#expired + 1] = id end
end
for _, id in ipairs(expired) do
  sessions["archived:" .. id], sessions[id] = sessions[id], nil
end
```
::

</details>
