---
title: "13 — Performance, Memory & LuaJIT"
description: "Global vs local cost, table rehash avoidance, `table.concat` vs `..`, closure allocation, `collectgarbage` profiling, LuaJIT FFI."
section: "Advanced"
tags: ["performance"]
---

# 13 — Performance, Memory & LuaJIT

Standard PUC-Rio Lua is already one of the fastest bytecode interpreters ever built, and LuaJIT compiles hot traces straight to native machine code that rivals C. Yet a single naive pattern—like concatenating strings with `..` in a loop or allocating closures per frame—can turn a 2-millisecond pass into a 5-second garbage-collection stall. A pro pictures every line in terms of VM registers, hash table rehashes, interned string allocations, and trace-compiler guards.

**Practice goal** · Join a row ending with an empty field.

## Quick prediction

What happens here, and why?

::code-wrapper{language="lua"}
```lua
print(table.concat({"a", "", "b"}, ","))
```
::

<details>
<summary>Check your reasoning</summary>

Prints `a,,b`. Empty strings are valid string elements and survive concatenation untouched, allocating the final `"a,,b"` buffer in one C pass.

</details>

## Registers vs Hash Lookups: Why `local` Wins

Lua uses a **register-based VM**. Reading a `local` variable accesses a direct stack register slot in $O(1)$ with zero hashing. Reading a global like `math.sin` performs two hash lookups (`_ENV["math"]`, then `math["sin"]`) on every iteration.

**❌ Naive — Double hash lookup inside a tight loop**:

::code-wrapper{language="lua"}
```lua
local function sum_roots_slow(n)
  local acc = 0
  for i = 1, n do acc = acc + math.sqrt(i) end -- _ENV["math"]["sqrt"] x N
  return acc
end
```
::

**✅ Pro — Cache hot functions in local registers**:

::code-wrapper{language="lua"}
```lua
local sqrt = math.sqrt -- resolved once at load time

local function sum_roots_fast(n)
  local acc = 0
  for i = 1, n do acc = acc + sqrt(i) end -- direct register slot
  return acc
end
```
::

## Table Growth, Rehashes & Loop Iteration

Every Lua table splits internally into a C array part (`1..n`) and a hash part, growing in powers of two (`1, 2, 4, 8, ...`). Appending 1,000,000 items into `{}` triggers 20 full rehashes and array copies.

| Append / Loop Idiom | Relative Speed | Mechanism |
|---|---|---|
| `for i = 1, n do t[i] = v end` | Fastest | Direct VM opcode, `#t` not recomputed |
| `t[#t + 1] = v` | Fast | No C call, but evaluates `#t` border each time |
| `table.insert(t, v)` | Slower | Full function call + `#t` check per item |
| `for i = 1, #t` vs `ipairs` vs `pairs` | `for i` > `ipairs` > `pairs` | Numeric `for` uses one VM jump opcode; `pairs` calls `next()` |

When reusing scratch buffers at 60 FPS (games, proxies), clear keys in-place instead of allocating `{}` so the table keeps its pre-sized C capacity:

::code-wrapper{language="lua"}
```lua
local scratch = {}
local function process_frame(count)
  for i = 1, count do scratch[i] = i * 2 end
  for i = count + 1, #scratch do scratch[i] = nil end -- shrink without reallocating!
end
```
::

## String Building: $O(n^2)$ `..` vs $O(n)$ `table.concat`

Lua strings are immutable and interned. Doing `s = s .. chunk` inside a loop allocates and copies the entire growing string on every iteration—turning 100,000 appends into billions of copied bytes.

**❌ Naive — Quadratic string copying**:

::code-wrapper{language="lua"}
```lua
local s = ""
for i = 1, 50000 do s = s .. i .. "," end -- O(n^2) memory churn!
```
::

**✅ Pro — Single-allocation C buffer join**:

::code-wrapper{language="lua"}
```lua
local parts = {}
for i = 1, 50000 do parts[i] = i end
local s = table.concat(parts, ",") -- O(n): computes total length, copies once
```
::

## Closure Allocation & Object Pooling

Every `function() ... end` expression evaluated at runtime allocates a new GC-managed closure object. Hoist static helpers to module scope so zero closures allocate per call:

::code-wrapper{language="lua"}
```lua
-- ❌ BAD: allocates a new closure on every sort call
local function sort_bad(list)
  table.sort(list, function(a, b) return a.score > b.score end)
end

-- ✅ PRO: hoisted comparator allocates once when module loads
local function by_score_desc(a, b) return a.score > b.score end
local function sort_pro(list) table.sort(list, by_score_desc) end
```
::

## Memory Profiling & `collectgarbage`

Measure net allocations accurately by running a full GC cycle before and after your target workload, or stop the GC temporarily during micro-benchmarks to isolate CPU cost from sweep pauses:

::code-wrapper{language="lua"}
```lua
local function measure_kb(fn)
  collectgarbage("collect")
  local before = collectgarbage("count") -- live memory in KB
  fn()
  local peak = collectgarbage("count") - before
  collectgarbage("collect")
  return peak, collectgarbage("count") - before -- peak KB, retained KB
end
```
::

In Lua 5.4, switch from incremental GC to generational GC (`collectgarbage("generational")`) when workloads allocate many short-lived request objects.

## LuaJIT — Trace Compilation & FFI

LuaJIT targets Lua 5.1 ABI compatibility (with select 5.2 extensions) and records hot loops into linear native machine-code traces. Its `ffi` library lets Lua allocate unboxed C structs directly off the C heap with zero Lua table or GC node overhead:

::code-wrapper{language="lua"}
```lua
local ffi = require("ffi")
ffi.cdef[[ typedef struct { double x, y; } vec2_t; ]]

local pts = ffi.new("vec2_t[?]", 100000) -- contiguous 1.6 MB C array (0-indexed!)
for i = 0, 99999 do
  pts[i].x, pts[i].y = i, i * 0.5
end
```
::

### Common LuaJIT Trace Aborts (NYI)

If a hot loop hits a "Not Yet Implemented" (NYI) construct or excessive type instability, LuaJIT aborts the trace and falls back to the interpreter:

- **Polymorphic call sites**: Passing 6+ different function/metatable shapes through one loop variable causes trace explosion.
- **`pairs()` / `next()` in older LuaJIT**: Unordered hash iteration can abort or deoptimize traces compared to numeric `for i = 1, n`.
- **C-to-Lua FFI callbacks**: Calling C from Lua via `ffi.C.fn()` compiles directly into machine instructions; passing a Lua closure *as a C callback* cannot be JIT-traced and adds heavy marshaling overhead.

## 💡 Tips & Tricks

- **Pre-sizing in LuaJIT / OpenResty**: Use `require("table.new")(narr, nrec)` when available to pre-allocate exact array and hash slots in one C call.
- **Zero-Alloc Varargs**: Never pack `{...}` inside a hot loop just to iterate arguments; read `select("#", ...)` and `select(i, ...)` to stay on the VM stack.
- **Trace Inspection**: Run `luajit -jv app.lua` or `-jdump` during performance tuning to spot silent trace aborts and branch side-exits immediately.
- **Cache `#t`**: `#t` does a binary search on the array/hash boundary ($O(\log n)$ on sparse or hash-backed tables). Store `local n = #t` before tight loops if the table isn't mutated.

## ⚠️ Edge Cases & Gotchas

- **FFI Arrays Are 0-Indexed**: `ffi.new("int[10]")` has valid indices `0..9`. Accessing `arr[10]` reads or corrupts out-of-bounds C memory without automatic Lua resizing!
- **FFI Lifetimes & Dangling Pointers**: `ffi.new` allocations ARE tracked by LuaJIT's GC, *except* pointers returned from `ffi.C.malloc` (wrap those with `ffi.gc(ptr, ffi.C.free)`), and taking raw C pointers to a `cdata` whose Lua variable goes out of scope leaves a dangling C pointer!
- **Stopping GC in Production**: `collectgarbage("stop")` is only for isolated benchmarks or bounded real-time frames followed immediately by a manual step—leaving GC stopped causes unbounded OOM crashes.

## 🔍 Spot the Bug

Why does this LuaJIT FFI snippet corrupt memory on the final iteration?

::code-wrapper{language="lua"}
```lua
local ffi = require("ffi")
local buf = ffi.new("uint32_t[?]", 4)

for i = 1, 4 do
  buf[i] = i * 10
end
```
::

<details>
<summary>Answer</summary>

Lua tables are 1-indexed, so Lua developers instinctively write `for i = 1, 4`. However, LuaJIT FFI arrays follow **C 0-based indexing** (`0` through `3`). Writing `buf[4]` writes 4 bytes **past the end of the allocated C buffer** (undefined behavior / heap corruption), while leaving `buf[0]` at `0`.

Fix: iterate `0` to `n - 1`:

::code-wrapper{language="lua"}
```lua
for i = 0, 3 do
  buf[i] = (i + 1) * 10
end
```
::

</details>
