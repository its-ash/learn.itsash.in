---
title: "08 — Modules, Packages & Dependency Management"
description: "`require` cache, `package.searchers`/`preload`, circular dependency resolution, hot-reload, dependency injection, `luarocks`."
section: "Intermediate"
tags: ["modules", "packages"]
---

# 08 — Modules, Packages & Dependency Management

Lua has no `import` or `export` syntax baked into its grammar — a module is simply an ordinary Lua chunk that returns a table (or function), and `require` is a regular standard-library function backed by two plain tables: `package.loaded` and `package.searchers`. Because the entire loader pipeline is exposed at runtime, pros can mock dependencies in-memory, embed virtual filesystems in C binaries, and hot-reload live game scripts without restarting the VM.

**Practice goal** · Master `require` caching rules, structure leak-free modules, resolve circular dependencies, and wire testable dependencies.

## Quick prediction

What happens here, and why?

::code-wrapper{language="lua"}
```lua
package.loaded["demo"] = false
print(pcall(require, "demo"))
```
::

<details>
<summary>Check your reasoning</summary>

Prints `false` followed by `"module 'demo' not found..."`. `require` treats **both `nil` and `false`** in `package.loaded[name]` as "not loaded yet" and triggers a fresh search! (That is also why a module returning `false` breaks caching.)

</details>

## How `require(name)` Actually Works

Calling `require("net.http")` runs a deterministic 4-step pipeline:

1. **Cache check**: If `package.loaded["net.http"]` is truthy, return it immediately without touching disk.
2. **Searcher scan**: Iterate `package.searchers` (called `package.loaders` in Lua 5.1/LuaJIT) until a searcher returns a loader function (plus optional loader data).
3. **Execution**: Call `loader("net.http", loader_data)` once.
4. **Cache write**: Store the non-`nil` return value in `package.loaded["net.http"]` (or store `true` if the chunk returned `nil`/nothing) and return it.

::code-wrapper{language="lua"}
```lua
package.preload["greeter"] = function(modname)
  return { name = modname, hi = function(who) return "Hello, " .. who end }
end

local a = require("greeter")
local b = require("greeter")
print(a == b, a.hi("Lua"))  -- true  "Hello, Lua"
```
::

## Search Paths (`package.path` & `package.cpath`)

The default searchers check four locations in order:

| Order | Searcher | What It Resolves |
|---|---|---|
| 1 | `package.preload[name]` | In-memory loader functions registered at runtime (mocks, bundled scripts) |
| 2 | Lua file searcher | Replaces `.` with `/` in `name`, substitutes `?` across `;`-separated `package.path` |
| 3 | C library searcher | Substitutes `?` across `package.cpath` (`.so`/`.dll`) and calls `luaopen_<name>` |
| 4 | All-in-one C root | Loads `a.so` and looks up `luaopen_a_b` when requiring submodule `"a.b"` |

Use `package.searchpath` to debug resolution without executing the file:

::code-wrapper{language="lua"}
```lua
package.path = "./src/?.lua;./src/?/init.lua;" .. package.path
local file, err = package.searchpath("app.router", package.path)
print(file or err)  -- "./src/app/router.lua" or full list of tried paths
```
::

When organizing multi-file packages, `src/mylib/init.lua` acts as the package root so `require("mylib")` loads `init.lua` while `require("mylib.codec")` loads `src/mylib/codec.lua`.

## Clean Module Idioms & Preventing Global Leaks

**❌ Naive**: Forgetting `local` inside a module silently pollutes `_G` for every other file in the process, or using legacy Lua 5.1 `module(..., package.seeall)` exposes the entire global namespace on your module table.

::code-wrapper{language="lua"}
```lua
M = {}  -- BUG: global variable M clobbers any outer M!
function helper(x) return x * 2 end  -- BUG: leaks global `helper`!
function M.run(x) return helper(x) end
return M
```
::

**✅ Pro**: Use a local module table `M` with local private helpers — zero globals touched, explicit exports, works identically from Lua 5.1/LuaJIT through Lua 5.4:

::code-wrapper{language="lua"}
```lua
local M = {}

local function clamp(x, lo, hi)  -- truly private upvalue
  return math.max(lo, math.min(hi, x))
end

function M.volume(level)
  return clamp(level, 0, 100)
end

return M
```
::

To catch accidental global writes inside a module (or your entire app) during development, lock `_G` or freeze `_ENV`:

::code-wrapper{language="lua"}
```lua
local assert, math = assert, math  -- capture needed stdlib locals first
local _ENV = nil                   -- Lua 5.2+: any accidental global is a compile/runtime error!
```
::

## Circular Dependencies

If `a.lua` calls `require("b")` at the top of the file and `b.lua` immediately calls `require("a")` at the top of the file, `a.lua` has not finished executing yet — in modern Lua this throws `"loop or previous error loading module 'a'"`!

Fix cycles by extracting shared constants into a third leaf module, or by **lazy-requiring inside the function** that actually needs the peer module at call time:

::code-wrapper{language="lua"}
```lua
local M = {}
local peer  -- cached on first call

function M.notify(msg)
  peer = peer or require("service.peer")  -- resolved after both modules finish loading
  return peer.handle(msg)
end

return M
```
::

## Hot-Reloading Live Modules Safely

Simply setting `package.loaded[name] = nil` and calling `require(name)` creates a **brand-new table**, leaving any existing callers holding stale references to the old table! Pros hot-reload by **updating the existing module table in place** so existing `local mod = require(...)` bindings see new functions immediately:

::code-wrapper{language="lua"}
```lua
local function hot_reload(name)
  local old = package.loaded[name]
  package.loaded[name] = nil
  local ok, fresh = pcall(require, name)
  if not ok then package.loaded[name] = old; return nil, fresh end
  if type(old) == "table" and type(fresh) == "table" then
    for k, v in pairs(fresh) do old[k] = v end  -- mutate existing table in place
    package.loaded[name] = old
    return old
  end
  return fresh
end
```
::

## Dependency Injection & `package.preload` Mocks

Hardcoding network or database clients inside module functions makes unit testing painful. Pass dependencies into a constructor (`M.new(deps)`) with sensible lazy defaults, or stub modules in tests via `package.preload`:

::code-wrapper{language="lua"}
```lua
local M = {}
function M.new(deps)
  local http = (deps and deps.http) or require("socket.http")
  return { fetch = function(id) return http.request("https://api.local/u/" .. id) end }
end
return M
```
::

## Managing External Packages with `luarocks`

`luarocks` builds and installs both pure-Lua packages and C extensions into either a system tree or a project-local `./lua_modules` tree:

::code-wrapper{language="bash"}
```bash
luarocks install --tree lua_modules lua-cjson
eval "$(luarocks path --tree lua_modules)"  # exports LUA_PATH & LUA_CPATH
lua -e 'print(require("cjson").encode({ok = true}))'
```
::

## 💡 Tips & Tricks

- **Safety**: Keep module top-level code **side-effect free** (no opening sockets, spawning timers, or registering global hooks on load). Expose an explicit `M.init(cfg)` so requiring a module in tests or hot-reloading never double-registers callbacks.
- **Idiom**: Inside any loaded module chunk, vararg `...` holds `(modname, filepath)`. Use `local MOD = ...` to build relative sibling imports (`require(MOD:match("^(.+)%.[^.]+$") .. ".util")`).
- **Performance**: Cache heavily used module functions in file-scope locals (`local byte = string.byte`) inside tight inner loops to avoid hash-table lookups per iteration.
- **Testing**: Always clean up `package.preload[name] = nil` and `package.loaded[name] = nil` in test teardown so mock modules do not leak across test files.

## ⚠️ Edge Cases & Gotchas

- **Trap (Returning nothing or `false` from a module)**: If a module forgets `return M`, `require` caches and returns `true`, leading to puzzling `"attempt to index a boolean value"` errors in callers. Returning `false` is worse: `package.loaded[name]` becomes `false`, forcing `require` to re-execute the file on every call!
- **Trap (Aliasing the same file under two names)**: `require("app.util")` and `require("src.app.util")` use the string key literally in `package.loaded`. Even if both paths resolve to the same file on disk, Lua executes the file **twice** and creates two separate module instances!
- **Portability (`LUA_PATH` double semicolon `;;`)**: When overriding `LUA_PATH` in shell scripts, always end with `;;` (e.g., `LUA_PATH="./src/?.lua;;"`). Lua replaces `;;` with the default system search path; omitting it breaks standard installed rocks!
- **Security (Custom searchers & `load`)**: When writing a custom searcher in `package.searchers`, pass `"t"` mode to `load(source, "@" .. name, "t")` so attackers cannot inject crafted precompiled Lua bytecode chunks.

## 🔍 Spot the Bug

Why does `test_2` unexpectedly use the mock database from `test_1` even though `package.preload["db"]` was cleared?

::code-wrapper{language="lua"}
```lua
-- test_1
package.preload["db"] = function() return { mode = "mock" } end
assert(require("db").mode == "mock")

-- teardown before test_2
package.preload["db"] = nil
print(require("db").mode)  -- expected "prod" from ./db.lua!
```
::

<details>
<summary>Answer</summary>

Prints `"mock"` instead of loading `./db.lua`!

`package.preload` is only consulted bySearcher #1 **when `package.loaded["db"]` is empty (`nil` or `false`)**. The first `require("db")` stored `{ mode = "mock" }` inside `package.loaded["db"]`. Clearing `package.preload["db"]` alone does not evict the cached result!

**Fix**: Clear **both** tables during test teardown:

::code-wrapper{language="lua"}
```lua
package.preload["db"] = nil
package.loaded["db"] = nil
```
::

</details>
