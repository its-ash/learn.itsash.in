---
title: "07 — Metatables, Metamethods & Proxies"
description: "Full metamethod reference, operator overloading, `__index`/`__newindex` proxies, read-only tables, `__gc`/`__close` for resources."
section: "Intermediate"
tags: ["metatables", "metamethods"]
---

# 07 — Metatables, Metamethods & Proxies

Lua deliberately ships without classes, operator keywords, or property decorators — instead, it gives you **metatables**. Whenever you index a missing key, add two tables, or leave a lexical scope, the Lua VM checks whether the value carries a hidden metatable of fallback hooks (**metamethods**). Pros treat metatables as programmable dispatch tables: one tiny mechanism powers prototype OOP, immutable config proxies, lazy caches, operator math, and deterministic RAII cleanup.

**Practice goal** · Understand exact fallback dispatch rules (`rawget`/`rawset` vs missing-key triggers) and build safe proxies, classes, and `<close>` resources.

## Quick prediction

What happens here, and why?

::code-wrapper{language="lua"}
```lua
local t = setmetatable({ x = false }, { __index = { x = true, y = 99 } })
print(t.x, t.y)
```
::

<details>
<summary>Check your reasoning</summary>

Prints `false  99`. `__index` is a **fallback**, not an interceptor: because `x` exists in `t` (with value `false`, which is distinct from `nil`), Lua returns `false` directly without consulting `__index`. Key `y` is absent (`nil`), so Lua falls back to `__index.y`.

</details>

## Metatable Essentials & Core Reference

`setmetatable(t, mt)` attaches `mt` to table `t` and returns `t` (making one-liner construction idiomatic). `rawget(t, k)` and `rawset(t, k, v)` access `t` directly, bypassing `__index` and `__newindex`.

::code-wrapper{language="lua"}
```lua
local mt = {
  __tostring = function(self) return "Box(" .. tostring(self.v) .. ")" end,
}
local b = setmetatable({ v = 42 }, mt)
print(b, getmetatable(b) == mt)  -- Box(42)  true
```
::

| Category | Metamethods | VM Trigger Rule |
|---|---|---|
| Lookup & Mutation | `__index`, `__newindex` | Fires **only** when `t[k]` is currently `nil` |
| Callable & Display | `__call`, `__tostring`, `__metatable` | `t(...)`, `tostring(t)`, lock/hide `getmetatable(t)` |
| Arithmetic & Bitwise | `__add`, `__sub`, `__mul`, `__div`, `__idiv`, `__mod`, `__pow`, `__unm`, `__band`, `__bor`, `__bxor`, `__shl`, `__shr` | Left operand checked first, then right operand if non-numeric |
| Relational & Concat | `__eq`, `__lt`, `__le`, `__concat`, `__len` | `==` (`~=`), `<` (`>`), `<=` (`>=`), `..`, `#t` |
| Iteration & Lifecycle | `__pairs`, `__mode`, `__gc`, `__close` | `pairs(t)`, weak keys/values, GC finalizer (5.4+ tables), `<close>` scope exit |

## `__index`: Table Fast-Path vs Function Fallback

`__index` accepts either a **table** or a **function**. Pointing `__index` at a table tells the Lua VM to chase prototype chains directly in C with zero Lua function-call allocation — the foundation of Lua OOP:

::code-wrapper{language="lua"}
```lua
local Animal = {}
Animal.__index = Animal
function Animal:speak() return self.name .. " makes a noise" end

local Dog = setmetatable({}, { __index = Animal })
Dog.__index = Dog
function Dog.new(name) return setmetatable({ name = name }, Dog) end

print(Dog.new("Rex"):speak())  -- "Rex makes a noise" (instance -> Dog -> Animal)
```
::

Use a **function** for `__index` when computing defaults dynamically or memoizing lazy loads via `rawset`:

::code-wrapper{language="lua"}
```lua
local fib
fib = setmetatable({ [0] = 0, [1] = 1 }, {
  __index = function(self, n)
    local val = self[n - 1] + self[n - 2]
    rawset(self, n, val)  -- cache in self so future reads skip __index
    return val
  end,
})
print(fib[10])  -- 55
```
::

### The Recursive `__index` Trap

**❌ Naive**: Indexing `self[k]` inside `__index` (or assigning `self[k] = v` inside `__newindex`) re-triggers the exact same metamethod when the key is missing, overflowing the C call stack.

::code-wrapper{language="lua"}
```lua
local bad = setmetatable({}, {
  __index = function(self, k) return self[k] or "default" end,  -- stack overflow!
})
```
::

**✅ Pro**: Use `rawget` / `rawset`, or point `__index` at a static defaults table.

::code-wrapper{language="lua"}
```lua
local good = setmetatable({}, {
  __index = function(self, k)
    local v = rawget(self, k)
    return v ~= nil and v or "default"
  end,
})
```
::

## `__newindex` & True Proxy Tables

Because `__index` and `__newindex` **skip existing keys**, attaching them directly to a populated table cannot audit updates to keys that already exist. To intercept *every* read and write, keep an **empty proxy table** in front of a private backing table captured in a closure:

::code-wrapper{language="lua"}
```lua
local function readonly(backing)
  return setmetatable({}, {
    __index = backing,
    __newindex = function(_, k) error("read-only key: " .. tostring(k), 2) end,
    __pairs = function() return pairs(backing) end,
    __len = function() return #backing end,
    __metatable = false,  -- prevents callers from tampering via getmetatable()
  })
end

local cfg = readonly({ host = "127.0.0.1", port = 8080 })
print(cfg.port, #cfg)  -- 8080  0
```
::

Because `cfg` itself stays permanently empty, every read and every write attempt is guaranteed to fire the metatable hooks, and `__metatable = false` makes `getmetatable(cfg)` return `false` while blocking `setmetatable`.

## Operator Overloading & `__eq` Identity Rules

Custom numeric types like 2D vectors overload operators by defining arithmetic metamethods on their class table:

::code-wrapper{language="lua"}
```lua
local Vec = {}; Vec.__index = Vec
function Vec.new(x, y) return setmetatable({ x = x, y = y }, Vec) end
function Vec.__add(a, b) return Vec.new(a.x + b.x, a.y + b.y) end
function Vec.__eq(a, b) return a.x == b.x and a.y == b.y end
function Vec.__tostring(v) return string.format("(%g, %g)", v.x, v.y) end

print(Vec.new(1, 2) + Vec.new(3, 4) == Vec.new(4, 6))  -- true
```
::

Handle mixed-type scalar multiplication (`3 * v` vs `v * 3`) by checking `type(a) == "number"` inside `__mul`:

::code-wrapper{language="lua"}
```lua
function Vec.__mul(a, b)
  if type(a) == "number" then return Vec.new(a * b.x, a * b.y) end
  if type(b) == "number" then return Vec.new(a.x * b, a.y * b) end
  return a.x * b.x + a.y * b.y  -- dot product
end
```
::

Beware Lua's `__eq` rule: `a == b` checks reference identity first, then fires `__eq` **only** if both operands are tables/userdata (never primitive numbers/strings) and resolve to the same `__eq` metamethod.

## Callable Tables (`__call`) & Ordered Iteration (`__pairs`)

`__call` lets a stateful table act like a function — clean for constructors (`Vec(1, 2)` instead of `Vec.new(1, 2)`) or inspectable memoizers:

::code-wrapper{language="lua"}
```lua
setmetatable(Vec, {
  __call = function(_, x, y) return Vec.new(x, y) end,
})
print(Vec(5, 9))  -- (5, 9)
```
::

`__pairs` and `__len` let custom containers integrate seamlessly with standard `for k, v in pairs(obj)` loops:

::code-wrapper{language="lua"}
```lua
local function ordered(keys, map)
  return setmetatable({}, {
    __len = function() return #keys end,
    __pairs = function()
      local i = 0
      return function()
        i = i + 1; local k = keys[i]
        if k ~= nil then return k, map[k] end
      end
    end,
  })
end
```
::

## Weak Tables (`__mode`) & Deterministic `<close>` (Lua 5.4+)

Regular tables hold strong references that prevent garbage collection. Setting `__mode = "k"` (weak keys) or `__mode = "v"` (weak values) tells the GC to evict entries automatically once no external references remain — ideal for object metadata side-tables without memory leaks:

::code-wrapper{language="lua"}
```lua
local meta = setmetatable({}, { __mode = "k" })  -- weak keys
do
  local req = {}
  meta[req] = { started_at = os.clock() }
end
collectgarbage()
print(next(meta))  -- nil (req key was collected automatically!)
```
::

Never rely on `__gc` for scarce OS handles (files, sockets, locks) because GC timing is non-deterministic. In Lua 5.4+, declare locals with `<close>`: the VM runs `__close(self, err)` deterministically the instant the scope exits, even during an uncaught error:

::code-wrapper{language="lua"}
```lua
local function guard(fn)
  return setmetatable({}, { __close = function(_, err) fn(err) end })
end

do
  local _ <close> = guard(function(err) print("cleanup, err=", err) end)
  print("working")
end  -- prints "cleanup, err= nil" immediately here
```
::

## 💡 Tips & Tricks

- **Performance**: Prefer `__index = ClassTable` over `__index = function(...)` on hot paths. LuaJIT traces table-chained `__index` lookups down to machine-code field offsets, whereas closure dispatch adds overhead.
- **Safety**: Lock public metatables by setting `mt.__metatable = "locked"`. Callers cannot extract or replace your metatable with `getmetatable` / `setmetatable`.
- **Idiom**: Attach private per-instance data to a weak-key table (`__mode = "k"`) inside your module closure instead of polluting `self` with `_private` keys that callers can mutate with `rawset`.
- **Debug**: Implement `__name = "MyType"` on metatables in Lua 5.4+ so default `tostring()` and type error messages print `"MyType: 0x..."` instead of generic `"table"`.

## ⚠️ Edge Cases & Gotchas

- **Trap (Mutable fields on the class/metatable)**: Putting `Class.items = {}` on the prototype table means every instance that reads `self.items` mutates the **exact same shared table**! Always initialize mutable tables inside `Class.new()`.

::code-wrapper{language="lua"}
```lua
local Bag = { items = {} }; Bag.__index = Bag  -- BUG: shared across instances!
local a, b = setmetatable({}, Bag), setmetatable({}, Bag)
table.insert(a.items, "coin")
print(#b.items)  -- 1 (b sees a's mutation!)
```
::

- **Trap (`#t` ignores `__len` in Lua 5.1 / default LuaJIT)**: Lua 5.1 and standard LuaJIT (unless compiled with `-DLUAJIT_ENABLE_LUA52COMPAT`) only fire `__len` on userdata, **not** on plain Lua tables! Provide an explicit `:size()` method if targeting LuaJIT.
- **Trap (`__gc` registration timing)**: In Lua 5.4+, `__gc` only runs on a table if `__gc` was already present in the metatable *at the moment `setmetatable(t, mt)` was called*. Adding `mt.__gc = fn` afterward silently does nothing!
- **Gotcha (`rawlen`, `rawequal`, `rawget`, `rawset`)**: Remember that proxy tables break naive code that calls `rawget(proxy, k)` (which sees an empty table). Keep proxies transparent via `__index` and `__pairs`.

## 🔍 Spot the Bug

Why does this audit proxy log the first assignment to `user.role`, but completely miss the second assignment?

::code-wrapper{language="lua"}
```lua
local function audited(t)
  return setmetatable(t, {
    __newindex = function(self, k, v)
      print("AUDIT:", k, "->", v)
      rawset(self, k, v)
    end,
  })
end

local user = audited({})
user.role = "guest"
user.role = "admin"
```
::

<details>
<summary>Answer</summary>

Only `AUDIT: role -> guest` is printed; the escalation to `"admin"` is silently unlogged!

`rawset(self, k, v)` stores `role = "guest"` directly inside `user`. Because `__newindex` **only triggers when the key is currently absent (`nil`)**, the second assignment `user.role = "admin"` sees an existing key and mutates `user` directly without calling `__newindex`.

**Fix**: Keep an empty proxy table separate from the backing storage table:

::code-wrapper{language="lua"}
```lua
local function audited(backing)
  return setmetatable({}, {
    __index = backing,
    __newindex = function(_, k, v)
      print("AUDIT:", k, "->", v)
      backing[k] = v  -- proxy stays empty, so every future write still triggers!
    end,
  })
end
```
::

</details>
