---
title: "01 — Runtime Architecture, Embedding & Execution Model"
description: "Chunk compilation, `load`/`loadfile`/`require` pipeline, `_G` registry, sandboxing, hot-reload."
section: "Foundations"
tags: ["getting", "started"]
---

# 01 — Runtime Architecture, Embedding & Execution Model

Every piece of Lua code you run — whether a file, a REPL line, or a Redis script — is compiled as a **chunk** into register-based VM bytecode before a single instruction executes. In production software, Lua rarely runs alone; its entire engine is a tiny C library (`liblua`) embedded inside hosts like Neovim, NGINX, or Roblox. A pro pictures every file or string handed to Lua as an anonymous function compiled against an environment table (`_ENV`), giving you complete control over error boundaries, hot-reloading, and security sandboxes.

**Practice goal** · Compile, isolate, and execute dynamic Lua chunks without crashing the host or leaking globals.

## Quick prediction

What happens here, and why?

::code-wrapper{language="lua"}
```lua
local fn = load("return _VERSION")
print(type(fn), fn())
```
::

<details>
<summary>Check your reasoning</summary>

Prints `function` followed by your active Lua version (such as `Lua 5.4`). `load()` compiles source text into a callable Lua function **without** executing it; calling `fn()` runs the bytecode.

</details>

## Installing & Verifying Your Toolchain

You can run standard PUC-Rio Lua (`lua`, currently 5.4) or LuaJIT (`luajit`, a blazing-fast JIT targeting Lua 5.1 semantics). Always verify which runtime is active before debugging version-specific features.

::code-wrapper{language="bash"}
```bash
brew install lua luarocks   # macOS (use `sudo apt install lua5.4 luarocks` on Debian/Ubuntu)
luarocks install luacheck   # static linter that catches accidental globals
lua -v && luacheck -v
```
::

In the interactive REPL (`lua`), note that each line you submit is compiled as its own separate chunk, so a `local` variable declared on one line vanishes on the next unless wrapped in a `do ... end` block:

::code-wrapper{language="lua"}
```lua
do local price = 4; print(price * 3) end -- 12 (lives inside one chunk)
```
::

## Chunk Compilation: `load`, `loadfile`, `dofile`, and `require`

Lua gives you four ways to load code, each with different caching and error behavior:

| Function | Compiles? | Executes Immediately? | Caches Result? | Error Behavior |
|---|---|---|---|---|
| `load(str)` | Yes (string) | No — returns function | No | Returns `nil, err_msg` |
| `loadfile(path)` | Yes (file) | No — returns function | No | Returns `nil, err_msg` |
| `dofile(path)` | Yes (file) | Yes | No | **Throws uncaught error** |
| `require(mod)` | Yes (`package.path`) | Yes (once) | Yes (`package.loaded`) | Throws if unprotected |

`load` turns a string into a regular closure. Syntax errors are caught cleanly at compile time before any side effects happen:

::code-wrapper{language="lua"}
```lua
local chunk, err = load("local x = 10; return x + 5")
assert(chunk, err)
local ok, res = pcall(chunk)
print(ok, res) -- true  15
```
::

### ❌ Naive vs ✅ Pro: Loading External Scripts

Beginners often reach for `dofile()` to load user configs or plugins, which immediately crashes the host process if the file has a syntax typo or runtime bug:

::code-wrapper{language="lua"}
```lua
-- ❌ Naive: uncaught syntax or runtime error terminates the host process
dofile("user_plugin.lua")
```
::

Pros separate compilation (`loadfile` in text-only `"t"` mode) from protected execution (`pcall`):

::code-wrapper{language="lua"}
```lua
-- ✅ Pro: text-only compile check + protected runtime call
local fn, compile_err = loadfile("user_plugin.lua", "t")
if not fn then
  io.stderr:write("Compile error: ", compile_err, "\n")
else
  local ok, run_err = pcall(fn)
  if not ok then io.stderr:write("Runtime error: ", run_err, "\n") end
end
```
::

## Sandboxing Untrusted Code

The 4th argument to `load(chunk, name, mode, env)` replaces the chunk's global lookup table (`_ENV`). Any global not explicitly whitelisted in `env` resolves to `nil`, blocking access to `os.execute`, `io.open`, or `debug`:

::code-wrapper{language="lua"}
```lua
local safe_env = {
  print = print,
  math = { sqrt = math.sqrt, floor = math.floor },
}

local untrusted = "print(math.sqrt(81)); os.exit(1)"
local fn, err = load(untrusted, "=sandbox", "t", safe_env)
local ok, run_err = pcall(fn)
print(ok, run_err) -- prints 9.0, then: false  sandbox:1: attempt to index a nil value (global 'os')
```
::

Notice `"t"` as the 3rd argument: it rejects precompiled binary bytecode, closing a classic VM escape vector where crafted bytecode bypasses parser invariants.

## The Global Table (`_G`) & Strict Mode

Every Lua state keeps a normal table of globals accessible via `_G`. Forgetting `local` silently pollutes `_G`:

::code-wrapper{language="lua"}
```lua
accidental_global = 42
print(_G["accidental_global"] == 42) -- true
print(_G._G == _G)                   -- true (_G references itself)
```
::

In production apps, attach a metatable to `_G` during startup so typos in variable names fail fast instead of silently returning `nil` or creating globals:

::code-wrapper{language="lua"}
```lua
setmetatable(_G, {
  __index = function(_, k) error("read undefined global: " .. tostring(k), 2) end,
  __newindex = function(_, k) error("write global blocked: " .. tostring(k), 2) end,
})
```
::

## Hot-Reloading Modules via `package.loaded`

`require("my.mod")` searches `package.path`, runs the file once, and caches its return value in `package.loaded["my.mod"]`. Clearing that cache slot forces the next `require` to reload from disk — handy for live game AI or Neovim plugin development:

::code-wrapper{language="lua"}
```lua
local function hot_reload(mod_name)
  package.loaded[mod_name] = nil
  return require(mod_name)
end
```
::

## Command-Line Arguments (`arg`) & Bytecode (`luac`)

When invoked from a shell as `lua script.lua --port 8080`, Lua populates a global `arg` table where `arg[0]` is `"script.lua"`, `arg[-1]` is `"lua"`, and `arg[1..n]` hold positional arguments:

::code-wrapper{language="lua"}
```lua
for i = 1, #arg do
  print(i, arg[i])
end
```
::

To inspect the VM instructions Lua generates for your script without running it, use `luac -l`:

::code-wrapper{language="bash"}
```bash
luac -l -p script.lua   # -l lists VM opcodes; -p parses/compiles without writing luac.out
```
::

## 💡 Tips & Tricks

- **Performance**: Localize hot standard-library functions at the top of performance-critical modules so the VM reads a fast local register/upvalue instead of doing two hash lookups (`_G["string"]["format"]`) per iteration.

::code-wrapper{language="lua"}
```lua
local sformat, mrandom = string.format, math.random
local function short_id() return sformat("%04x%04x", mrandom(0, 0xffff), mrandom(0, 0xffff)) end
```
::

- **Security**: Always pass `"t"` (text-only mode) to `load` and `loadfile` whenever input comes from users, network sockets, or mod directories. The default `"bt"` accepts raw binary bytecode.
- **Debug**: Prefix chunk names in `load(src, "=my_plugin", "t", env)` with `"="` so stack traces print clean `my_plugin:12:` locations instead of `[string "my_plugin"]:12:`.
- **Portability**: Ship `.lua` source files rather than `luac` bytecode files. Lua bytecode is tied to the exact Lua minor version and CPU endianness/word size.

## ⚠️ Edge Cases & Gotchas

- **Sandbox leak via shared sub-tables**: Putting `string = string` inside a sandbox `env` exposes the **real** `string` table; untrusted code can overwrite `string.gsub` for the entire host VM, or inspect `getmetatable("")`. Always copy only needed functions into a fresh table (`string = { sub = string.sub }`).
- **`load()` binds `_ENV` at compile time, not call time**: Reassigning `_ENV` after `load("x = 1")` does **not** redirect `x`; `load` without an explicit 4th argument always binds the global `_G` stored in the VM registry.

::code-wrapper{language="lua"}
```lua
local fn = load("leaked = 99") -- bound to _G right now
do
  local _ENV = {}              -- only affects code compiled inside this block
  fn()
end
print(_G.leaked)               -- 99 (still wrote to _G!)
```
::

- **Double side-effects on hot-reload**: Evicting `package.loaded[name] = nil` only clears the cache pointer. If the old module registered timers, event listeners, or global hooks when loaded, re-requiring registers them a **second** time unless you tear down old hooks first.
- **`dofile` ignores `package.path`**: `dofile("utils.lua")` looks relative to the current working directory, whereas `require("utils")` searches `package.path` templates (`?.lua;?/init.lua`).

## 🔍 Spot the Bug

A developer builds a sandbox for player-authored calculator formulas, assuming `env` snapshots values at compile time. What does this print, and where is the subtle mutation bug?

::code-wrapper{language="lua"}
```lua
local base_math = { pi = 3.14159 }
local env = { math = base_math }

local run_player = load("math.pi = 0; return Tax + 1", "=calc", "t", env)
env.Tax = 100
print(run_player(), base_math.pi)
```
::

<details>
<summary>Answer</summary>

It prints `101   0`.

There are two critical lessons here:
1. `env` is captured **by table reference**, not snapshotted. Setting `env.Tax = 100` after `load()` is visible when `run_player()` executes `Tax + 1` (`101`).
2. Because `env.math` points directly to `base_math` without cloning or read-only protection, the untrusted script overwrote `base_math.pi = 0` for every future script sharing `base_math`! Fix it by giving each sandbox a shallow copy of whitelisted library tables (`math = { pi = base_math.pi }`).

</details>
