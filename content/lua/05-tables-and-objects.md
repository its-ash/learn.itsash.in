---
title: "05 — Tables, OOP, Copy Semantics & Data Structures"
description: "Array/hash internals, reference vs value, shallow/deep copy with cycles, OOP via `__index`, mixins, linked list, ring buffer, object pool."
section: "Foundations"
tags: ["tables", "objects"]
---

# 05 — Tables, OOP, Copy Semantics & Data Structures

Tables are Lua's **only** composite data structure — arrays, dictionaries, sets, namespaces, queues, and OOP classes are all built from `{}`. Under the hood, every Lua table dynamically maintains **two** storage regions in C: a compact contiguous **array part** for integer keys `1..n` and an open-addressed **hash part** for everything else. Once you picture how references, rehashing, and `__index` prototype chains operate on that single structure, you can model any data structure or object hierarchy in a dozen lines of clean Lua.

**Practice goal** · Master array/hash storage rules, cycle-safe copying, metatable OOP inheritance, and `O(1)` queues/pools.

## Quick prediction

What happens here, and why?

::code-wrapper{language="lua"}
```lua
local a = { score = 10 }
local b = { score = 10 }
print(a == b, ({ a = false }).a == nil)
```
::

<details>
<summary>Check your reasoning</summary>

Prints `false   false`.
1. Tables are **reference types**: `a == b` compares memory identity, not contents (unless both share an `__eq` metamethod).
2. `{ a = false }` stores the boolean `false` under key `"a"`, so `t.a` is `false` (present), whereas assigning `t.a = nil` deletes the key completely.

</details>

## Inside a Table: Array Part vs Hash Part

When a table grows, Lua's rehash algorithm chooses a power-of-two array size such that at least half of its `1..2^k` slots are filled, placing remaining keys into the hash part:

::code-wrapper{language="lua"}
```lua
local mixed = { "first", "second", role = "admin", [1000] = "sparse" }
print(mixed[1], mixed.role, #mixed) -- first  admin  2 (`role` & `1000` live in hash part)
```
::

Constructing `{ x = 1, y = 2 }` pre-sizes the hash slots at compile time (`OP_NEWTABLE`), whereas starting with `{}` and inserting keys one by one triggers `O(n)` rehashes at powers of two (`1, 2, 4, 8...`).

## Reference Semantics, Shallow Copy & Cycle-Safe Deep Copy

Assigning `local b = a` or passing a table to a function copies **only the 8-byte pointer**. Beware of sharing a default options table across instances:

::code-wrapper{language="lua"}
```lua
-- ❌ Naive: every player shares the SAME `inventory` table in memory!
local DEFAULTS = { hp = 100, bag = {} }
local function bad_player() return DEFAULTS end
```
::

A **shallow copy** duplicates top-level keys (`bag` would still be shared!), while a **deep copy** clones nested tables recursively and uses a `seen` map so self-referential cycles don't overflow the stack:

::code-wrapper{language="lua"}
```lua
local function deep_copy(v, seen)
  if type(v) ~= "table" then return v end
  seen = seen or {}
  if seen[v] then return seen[v] end
  local out = {}
  seen[v] = out -- record BEFORE recursing to handle cycles!
  for k, val in pairs(v) do out[deep_copy(k, seen)] = deep_copy(val, seen) end
  return setmetatable(out, getmetatable(v))
end

local node = {}; node.self = node
local clone = deep_copy(node)
print(clone ~= node, clone.self == clone) -- true  true
```
::

## Prototype OOP & Inheritance via `__index`

Lua doesn't need a `class` keyword. When you look up `cat:speak()` (`cat.speak(cat)`) and `"speak"` is missing on the `cat` instance table, Lua checks `cat`'s metatable for `__index` and follows it up the chain:

::code-wrapper{language="lua"}
```lua
local Animal = {}
Animal.__index = Animal -- instances fall back to Animal for methods

function Animal.new(name)
  return setmetatable({ name = name }, Animal)
end

function Animal:speak() return self.name .. " makes a sound" end
print(Animal.new("Milo"):speak()) -- Milo makes a sound
```
::

To create a subclass (`Dog` inherits from `Animal`), point `Dog`'s own metatable `__index` at `Animal`, and make sure `Dog.new` initializes base fields via `Animal.new`:

::code-wrapper{language="lua"}
```lua
local Dog = setmetatable({}, { __index = Animal })
Dog.__index = Dog

function Dog.new(name, breed)
  local self = Animal.new(name) -- initialize base fields!
  self.breed = breed
  return setmetatable(self, Dog)
end

function Dog:speak() return self.name .. " (" .. self.breed .. ") barks!" end
print(Dog.new("Rex", "Husky"):speak()) -- Rex (Husky) barks!
```
::

Need horizontal code reuse without deep hierarchies? Copy methods from capability tables (**mixins**):

::code-wrapper{language="lua"}
```lua
local function include(cls, mixin)
  for k, fn in pairs(mixin) do
    if type(fn) == "function" then cls[k] = fn end
  end
end
```
::

## High-Speed Data Structures in 12 Lines

### 1. `O(1)` Double-Ended Queue (Never Use `table.remove(t, 1)`!)

Calling `table.remove(t, 1)` shifts every remaining element down in C (`O(n)`). Use two moving integer cursors (`first`, `last`) on a plain table for true `O(1)` push/pop without linked-list node allocations:

::code-wrapper{language="lua"}
```lua
local Queue = {}; Queue.__index = Queue
function Queue.new() return setmetatable({ first = 1, last = 0 }, Queue) end

function Queue:push(v)
  self.last = self.last + 1; self[self.last] = v
end

function Queue:pop()
  if self.first > self.last then return nil end
  local v = self[self.first]
  self[self.first] = nil -- clear slot so GC can free `v`!
  self.first = self.first + 1
  return v
end
```
::

### 2. Object Pool (Zero-GC Frame Loops)

In real-time games or proxies, recycle temporary tables instead of allocating and garbage-collecting thousands per second:

::code-wrapper{language="lua"}
```lua
local function make_pool(create, reset)
  local free = {}
  return {
    acquire = function() return table.remove(free) or create() end,
    release = function(obj) reset(obj); free[#free + 1] = obj end,
  }
end
```
::

## Essential `table.*` Operations

- **`table.insert(t, v)`** vs **`t[#t + 1] = v`**: Both append, but `t[#t + 1] = v` avoids a C-function call and runs faster in tight loops.
- **`table.move(src, f, e, dest_idx, dst)`**: Bulk-copies array slices in C (`memmove`-style, overlap-safe).
- **`table.sort(t, cmp)`**: Sorts `1..#t` in-place (note: `cmp(a, b)` **must** return strict `<`, never `<=`, or Lua throws `invalid order function for sorting`!).

::code-wrapper{language="lua"}
```lua
local scores = { 40, 10, 90, 20 }
table.sort(scores, function(a, b) return a > b end) -- strict `>`, NEVER `>=`!
print(table.concat(scores, ", "))                   -- 90, 40, 20, 10
```
::

## 💡 Tips & Tricks

- **Performance**: Always set `__index = ClassTable` (a table) rather than `__index = function(t, k) ... end` on hot objects. The VM resolves table-to-table `__index` chains directly in C without pushing a Lua stack frame!
- **Performance**: Pre-populate known fields directly in the table literal (`{ x = x, y = y, vx = 0, vy = 0 }`) instead of starting with `{}` and assigning 4 fields afterward; Lua sizes the hash table in one allocation with zero rehashes.
- **Idiom**: Represent fast membership sets as `{ ["admin"] = true, ["editor"] = true }` so `if allowed[role] then` checks membership in `O(1)`.

## ⚠️ Edge Cases & Gotchas

- **Inserting new keys while iterating with `pairs(t)` is Undefined Behavior**: Modifying existing keys (`t[k] = new_v` or even `t[k] = nil` to delete) during `pairs(t)` is safe in Lua, **but adding a brand-new key** can trigger a hash rehash mid-loop, causing `pairs` to skip keys, visit keys twice, or error with `invalid key to 'next'`!

::code-wrapper{language="lua"}
```lua
-- ✅ Pro: snapshot keys first before inserting new keys into `t`
local keys = {}
for k in pairs(t) do keys[#keys + 1] = k end
for _, k in ipairs(keys) do t[k .. "_bak"] = t[k] end
```
::

- **`table.sort` comparator returning `true` when `a == b`**: Writing `function(a, b) return a.score >= b.score end` violates strict weak ordering and crashes `table.sort` at runtime on certain array sizes! Always use `<` or `>`.
- **Class-level mutable fields shared across all instances**: Putting `Animal.tags = {}` on the class table and calling `table.insert(self.tags, "pet")` reads `Animal.tags` via `__index` and mutates the **shared class array**! Initialize per-instance tables inside `.new()`.

## 🔍 Spot the Bug

Every new `Player` should start with their own empty `items` list, and `p1` picks up a `"sword"`. Why does `p2` mysteriously have a `"sword"` too?

::code-wrapper{language="lua"}
```lua
local Player = { hp = 100, items = {} }
Player.__index = Player

function Player.new(name)
  return setmetatable({ name = name }, Player)
end

function Player:loot(item)
  self.items[#self.items + 1] = item
end

local p1, p2 = Player.new("Aria"), Player.new("Bram")
p1:loot("sword")
print(p2.items[1], p1.hp)
```
::

<details>
<summary>Answer</summary>

It prints `sword   100`!

When `p1:loot("sword")` evaluates `self.items`, `"items"` does not exist on `p1`, so Lua follows `__index` to `Player.items` and mutates **`Player.items` in place**! Contrast that with `p1.hp = 80`, which triggers a direct key assignment (`__newindex` / raw set) on `p1` itself without mutating `Player.hp`.

**Rule**: Immutable scalar defaults (`hp = 100`) on a class table are safe, **mutable tables (`items = {}`) must always be created fresh inside `Player.new`**:

::code-wrapper{language="lua"}
```lua
function Player.new(name)
  return setmetatable({ name = name, items = {} }, Player)
end
```
::

</details>
