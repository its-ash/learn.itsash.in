---
title: "16 — Capstone: Projects & Exercises"
description: "JSON parser, coroutine pipeline, ORM query builder, plugin sandbox system, LRU cache, binary search, type checker, mini-REPL."
section: "Practice"
tags: ["exercises", "projects"]
---

# 16 — Capstone: Projects & Exercises

Reading syntax rules builds familiarity, but wiring metatables, coroutines, pattern parsers, and sandboxes together builds real engineering instinct. Every Lua host you meet in the wild—from Neovim and Redis to NGINX/OpenResty and game engines—combines these exact primitives into compact, zero-dependency architectures. Work through each mini-blueprint below step by step, keeping every piece modular and testable.

**Practice goal** · Unpack a row with a missing final column.

## Quick prediction

What happens here, and why?

::code-wrapper{language="lua"}
```lua
local row = table.pack("id", nil, "paid")
print(row.n, #row)
```
::

<details>
<summary>Check your reasoning</summary>

`row.n` is guaranteed to be `3`, whereas `#row` is non-deterministic on a table with holes (often `1` or `3` depending on internal array borders). Always pass `1, row.n` to `table.unpack` when nil holes can appear.

</details>

## Blueprint 1: Recursive-Descent JSON Decoder

Instead of one giant 150-line parser function, split recursive descent into three sharp layers: a cursor helper (`pos` index passed through without slicing strings!), primitive scanners, and an $O(1)$ character dispatch table.

### 1. Cursor & String Escape Scanner

Pass the current byte index `i` and return `(value, next_i)` so you never copy substrings while scanning:

::code-wrapper{language="lua"}
```lua
local ESC = { ['"'] = '"', ['\\'] = '\\', ['/'] = '/', n = '\n', t = '\t', r = '\r' }

local function skip_ws(s, i)
  return s:match("^%s*()", i) -- () empty capture returns the next byte index in C speed!
end
```
::

Notice the pro pattern trick `s:match("^%s*()", i)`: the empty capture `()` jumps past whitespace in C without allocating a single string! Now scan quoted strings using `table.concat`:

::code-wrapper{language="lua"}
```lua
local function parse_str(s, i)
  local out, j = {}, i + 1
  while j <= #s do
    local c = s:sub(j, j)
    if c == '"' then return table.concat(out), j + 1 end
    if c == "\\" then c = assert(ESC[s:sub(j + 1, j + 1)], "bad escape"); j = j + 1 end
    out[#out + 1], j = c, j + 1
  end
  error("unterminated string")
end
```
::

### 2. Value Dispatch Table & Array Parser

Dispatch by first byte in $O(1)$ and recurse for arrays/objects:

::code-wrapper{language="lua"}
```lua
local parse_val -- forward local declaration for mutual recursion

local function parse_arr(s, i)
  local arr, idx = {}, 1
  i = skip_ws(s, i + 1)
  if s:sub(i, i) == "]" then return arr, i + 1 end
  while true do
    arr[idx], i = parse_val(s, i)
    idx, i = idx + 1, skip_ws(s, i)
    local sep = s:sub(i, i)
    if sep == "]" then return arr, i + 1 end
    assert(sep == ",", "expected ',' or ']'"); i = i + 1
  end
end
```
::

Wire literals, numbers (`s:match("^-?%d+%.?%d*[eE]?[%+%-]?%d*", i)`), and objects into `parse_val`:

::code-wrapper{language="lua"}
```lua
local LIT = { ["true"] = true, ["false"] = false }

parse_val = function(s, i)
  i = skip_ws(s, i)
  local c = s:sub(i, i)
  if c == '"' then return parse_str(s, i) end
  if c == "[" then return parse_arr(s, i) end
  for k, v in pairs(LIT) do if s:sub(i, i + #k - 1) == k then return v, i + #k end end
  local num = s:match("^-?%d+%.?%d*", i)
  if num then return assert(tonumber(num)), i + #num end
  error("unexpected token at " .. i)
end
```
::

**Extension challenge**: Add `parse_obj(s, i)` for `{ "key": val }` and represent JSON `null` with a dedicated sentinel table (`local NULL = {}`) so `[1, null, 3]` doesn't poke a `nil` hole in Lua arrays!

## Blueprint 2: Lazy Coroutine Stream Pipeline

Pull-based coroutine pipelines process gigabyte log streams in constant RAM because upstream stages suspend until downstream pulls the next item:

::code-wrapper{language="lua"}
```lua
local function from_list(items)
  return coroutine.wrap(function()
    for i = 1, #items do coroutine.yield(items[i]) end
  end)
end

local function filter_map(upstream, fn)
  return coroutine.wrap(function()
    for item in upstream do
      local mapped = fn(item)
      if mapped ~= nil then coroutine.yield(mapped) end
    end
  end)
end
```
::

Compose stages declaratively without intermediate array allocations:

::code-wrapper{language="lua"}
```lua
local logs = from_list({ "INFO boot", "ERROR db timeout", "ERROR bad token" })
local errs = filter_map(logs, function(line)
  return line:match("^ERROR (.+)")
end)
for msg in errs do print("ALERT:", msg) end
```
::

## Blueprint 3: Injection-Safe Fluent Query Builder

Metatables make fluent method-chaining trivial. Keep SQL values strictly separated in a `params` array (never interpolated!) and whitelist identifier names with `"^[%a_][%w_]*$"`:

::code-wrapper{language="lua"}
```lua
local QB = {}; QB.__index = QB

function QB.from(tbl)
  assert(tbl:match("^[%a_][%w_]*$"), "unsafe table identifier")
  return setmetatable({ tbl = tbl, wheres = {}, params = {} }, QB)
end

function QB:where(expr, val)
  self.wheres[#self.wheres + 1] = expr
  self.params[#self.params + 1] = val
  return self
end
```
::

Compile the final statement and bound parameters cleanly:

::code-wrapper{language="lua"}
```lua
function QB:build()
  local sql = "SELECT * FROM " .. self.tbl
  if #self.wheres > 0 then
    sql = sql .. " WHERE " .. table.concat(self.wheres, " AND ")
  end
  return sql, self.params
end

local sql, params = QB.from("users"):where("age >= ?", 18):where("role = ?", "pro"):build()
```
::

## Blueprint 4: Sandboxed Plugin Host

Untrusted user plugins must never touch `io`, `os.execute`, `debug`, `package`, or raw bytecode. Compile with mode `"t"` (text only) and pass a minimal capability table as the 4th argument (`env`) to `load`:

::code-wrapper{language="lua"}
```lua
local function run_plugin(name, src, on_event)
  local env = {
    on = on_event,
    math = { floor = math.floor, max = math.max, min = math.min },
    tostring = tostring, pairs = pairs, ipairs = ipairs,
  }
  local chunk, err = load(src, "@" .. name, "t", env) -- "t" blocks binary bytecode!
  if not chunk then return false, err end
  return pcall(chunk)
end
```
::

Even `string` methods require care in hostile sandboxes because every string shares a global metatable (`getmetatable("")`), and CPU-bound infinite loops (`while true do end`) require `debug.sethook` instruction quotas from C!

## Practice Exercises

### 1. Integer-Division Binary Search

In Lua 5.3+, use `//` (floor integer division) so `mid` stays an exact integer without float conversion:

::code-wrapper{language="lua"}
```lua
local function bsearch(arr, target)
  local lo, hi = 1, #arr
  while lo <= hi do
    local mid = (lo + hi) // 2
    if arr[mid] == target then return mid
    elseif arr[mid] < target then lo = mid + 1
    else hi = mid - 1 end
  end
  return nil
end
```
::

### 2. $O(1)$ Doubly-Linked LRU Cache Node

An $O(1)$ LRU cache pairs a hash map (`key -> node`) with sentinel `head` and `tail` dummy nodes so `detach` and `attach_front` never need `nil` edge-case branches:

::code-wrapper{language="lua"}
```lua
local function detach(node)
  node.prev.next, node.next.prev = node.next, node.prev
end

local function attach_after(head, node)
  node.next, node.prev = head.next, head
  head.next.prev, head.next = node, node
end
```
::

**Your turn**: Wrap `detach` and `attach_after` inside an `LRU.new(cap)` table tracking `size` (never `#map`, since `#` only counts integer array keys `1..n`!) and evicting `tail.prev` when `size > cap`.

### 3. Metatable Composable Type Validators

Overload `__bor` (`A | B`) on validator metatables to compose runtime schema checks expressively:

::code-wrapper{language="lua"}
```lua
local T = {}; T.__index = T
function T.new(check) return setmetatable({ check = check }, T) end
T.__bor = function(a, b)
  return T.new(function(v) return a.check(v) or b.check(v) end)
end

local Int = T.new(function(v) return math.type(v) == "integer" end)
local Str = T.new(function(v) return type(v) == "string" end)
local ID = Int | Str
print(ID.check(42), ID.check("usr_1"), ID.check(3.14)) -- true   true   false
```
::

### 4. Persistent Mini-REPL Expression Trick

When building an interactive Lua REPL, try compiling `"return " .. line` first so bare expressions like `1 + 2` return values, falling back to `load(line)` for statements like `x = 10`:

::code-wrapper{language="lua"}
```lua
local function eval_repl(line, env)
  local fn, err = load("return " .. line, "=repl", "t", env)
  if not fn then fn, err = load(line, "=repl", "t", env) end
  if not fn then return false, err end
  return pcall(fn)
end
```
::

## 💡 Tips & Tricks

- **Zero-Copy Lexing**: Use Lua's empty capture `()` with an explicit start index `s:match("^pattern()", pos)` in parsers to advance cursors at C speed with zero string slicing.
- **Sentinel Nodes**: Dummy `head`/`tail` tables in linked lists eliminate 80% of `if self.head == nil` branches and bug-prone pointer updates.
- **Explicit Counts for Hash Maps**: Remember `#t` is always `0` for non-integer keys (`map["a"] = 1`). Maintain an explicit `self.size` integer counter in caches and sets.
- **REPL Multi-Returns**: Capture `eval_repl` results with `local res = table.pack(pcall(fn))` so `nil` return values inside multi-returns print accurately.

## ⚠️ Edge Cases & Gotchas

- **JSON `null` vs Lua `nil`**: Decoding JSON `null` to Lua `nil` silently deletes keys from objects and creates holes in arrays (`[1, null, 3]`). Provide a `json.null` lightuserdata or sentinel table.
- **String Metatable Sandbox Escape**: All Lua strings share one metatable; if untrusted plugin code can mutate `getmetatable("").__index`, it affects host strings too! Copy or lock metatables (`__metatable = false`) before running untrusted chunks.
- **Infinite Loops in Sandboxes**: Environment sandboxing blocks I/O, not CPU or RAM exhaustion (`("a"):rep(1e9)`). Enforce instruction hooks and memory limits in the C host for hostile code.

## 🔍 Spot the Bug

Why does this LRU cache **never** evict old keys and grow until out-of-memory when string keys are inserted?

::code-wrapper{language="lua"}
```lua
function LRUCache:put(key, val)
  if not self.map[key] and #self.map >= self.capacity then
    self:evict_oldest()
  end
  self.map[key] = { key = key, val = val }
end
```
::

<details>
<summary>Answer</summary>

`#self.map` only measures the integer sequence `1..n` in the array part of a table! When `key` is a string (e.g., `"user:42"`), entries live in the hash part, so `#self.map` evaluates to **`0` forever**. `0 >= self.capacity` is never true, so `self:evict_oldest()` never runs.

Fix: maintain an explicit `self.size` counter incremented on new inserts and decremented on evictions:

::code-wrapper{language="lua"}
```lua
if not self.map[key] then
  if self.size >= self.capacity then self:evict_oldest() end
  self.size = self.size + 1
end
```
::

</details>
