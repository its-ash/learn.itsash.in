---
title: "14 — Testing, Mocking & TDD"
description: "Assertion library, parametric/table-based tests, `package.preload` mocking, dependency injection, coverage with `debug.sethook`, `busted`."
section: "Advanced"
tags: ["testing"]
---

# 14 — Testing, Mocking & TDD

Because Lua compiles in microseconds and treats every module as a plain returned table, testing Lua code feels effortless once you wire boundaries properly. Without static types at runtime, automated tests are your primary defense against `nil` dereferences, table identity traps, and silent coercion bugs. A pro architectures modules around explicit dependency injection, intercepts legacy `require` boundaries cleanly via `package.preload`, and drives edge cases through compact parametric tables.

**Practice goal** · Compare two tables with equal nested fields.

## Quick prediction

What happens here, and why?

::code-wrapper{language="lua"}
```lua
print({ id = 1 } == { id = 1 })
```
::

<details>
<summary>Check your reasoning</summary>

Prints `false`. Unless both tables share a metatable with `__eq`, Lua compares tables strictly by memory reference (identity), never by structural contents.

</details>

## Building Sharp Assertions (Strict Equality, Deep Compare & Errors)

Standard `assert(cond, msg)` checks truthiness, which misses two critical test needs: structural table equality and verifying that invalid inputs raise specific errors. Notice the `level = 2` passed to `error(..., 2)` so failures point to the test line, not inside the assertion helper:

::code-wrapper{language="lua"}
```lua
local A = {}

function A.eq(exp, act, msg)
  if exp ~= act then
    error(("%s: expected %s, got %s"):format(msg or "eq", tostring(exp), tostring(act)), 2)
  end
end

function A.raises(fn, pattern)
  local ok, err = pcall(fn)
  if ok then error("expected error, got success", 2) end
  if pattern and not tostring(err):match(pattern) then
    error(("error %q did not match %q"):format(tostring(err), pattern), 2)
  end
end
```
::

For nested tables (including cycle safety), recurse over keys in both directions:

::code-wrapper{language="lua"}
```lua
function A.same(a, b, seen)
  if a == b then return true end
  if type(a) ~= "table" or type(b) ~= "table" then return false end
  seen = seen or {}
  if seen[a] == b then return true end
  seen[a] = b
  for k, v in pairs(a) do if not A.same(v, b[k], seen) then return false end end
  for k in pairs(b) do if a[k] == nil then return false end end
  return true
end
```
::

## Parametric (Table-Driven) Tests

Instead of copy-pasting five nearly identical test blocks, list inputs and expected outputs as rows in a table. Adding an edge case becomes a one-line row:

::code-wrapper{language="lua"}
```lua
local function trim(s) return (s:match("^%s*(.-)%s*$")) end

local cases = {
  { name = "both sides", in_s = "  hi  ", out = "hi" },
  { name = "tabs/newlines", in_s = "\thi\n", out = "hi" },
  { name = "all spaces", in_s = "   ", out = "" },
}
for _, c in ipairs(cases) do
  A.eq(c.out, trim(c.in_s), c.name)
end
```
::

## Dependency Injection vs `package.preload` Mocking

Hardcoding `require("http")` at the top of a module couples tests to real network sockets. Prefer constructor injection first, falling back to the real dependency in production:

**❌ Naive — Hardcoded `require` forces global monkey-patching**:

::code-wrapper{language="lua"}
```lua
local http = require("socket.http")
return { get_status = function(url) local _, code = http.request(url); return code end }
```
::

**✅ Pro — Inject dependencies with sensible defaults**:

::code-wrapper{language="lua"}
```lua
local Client = {}
function Client.new(deps)
  local http = (deps and deps.http) or require("socket.http")
  return { get_status = function(url) local _, c = http.request(url); return c end }
end
return Client
```
::

Testing `Client` now takes four lines with zero module-cache pollution:

::code-wrapper{language="lua"}
```lua
local fake_http = { request = function(u) return "ok", 200 end }
local c = Client.new({ http = fake_http })
A.eq(200, c.get_status("https://example.com"))
```
::

### Mocking Legacy `require` Calls Safely

When testing third-party code that hardcodes `require("db")`, register a stub in `package.preload["db"]` *before* requiring the subject, and always clean up both `package.preload` and `package.loaded` in teardown:

::code-wrapper{language="lua"}
```lua
local function with_mock_module(name, stub, fn)
  local old_loaded, old_preload = package.loaded[name], package.preload[name]
  package.loaded[name] = nil
  package.preload[name] = function() return stub end
  local ok, err = pcall(fn)
  package.loaded[name], package.preload[name] = old_loaded, old_preload
  if not ok then error(err, 2) end
end
```
::

## Testing Coroutines, CLI Subprocesses & `busted`

Drain coroutine generators into a plain slice to assert sequence behavior deterministically:

::code-wrapper{language="lua"}
```lua
local function drain(iter)
  local out = {}
  for v in iter do out[#out + 1] = v end
  return out
end
```
::

In larger projects, install **`busted`** (`luarocks install busted`, paired with **`luacov`** for `debug.sethook` line coverage). `busted` provides BDD blocks, spies, and `assert.are.same` out of the box:

::code-wrapper{language="lua"}
```lua
describe("user parser", function()
  it("parses key=value pairs deeply", function()
    assert.are.same({ role = "admin" }, { role = "admin" })
  end)

  it("rejects nil input", function()
    assert.has_error(function() error("missing payload") end, "missing payload")
  end)
end)
```
::

## 💡 Tips & Tricks

- **Strict Booleans**: Assert `actual == true`, never `if actual then`, when testing predicates—remember that `0` and `""` are truthy in Lua!
- **Cached Modules Under Mock**: If module `service` was already required earlier in the test suite, setting `package.preload["db"]` alone won't re-wire `service`—evict `package.loaded["service"] = nil` too.
- **Line Coverage**: Run `busted --coverage` with `luacov` in CI instead of rolling custom line counters; it handles multiline literals and comments accurately.
- **CI Exit Codes**: Always terminate custom test runners with `os.exit(failed == 0 and 0 or 1)` so shell pipelines detect failures.

## ⚠️ Edge Cases & Gotchas

- **Global Monkey-Patching Leaks on Failure**: Overwriting `io.open = fake_open` without wrapping the test in `pcall` leaves `io.open` broken for the rest of the test runner when an assertion throws!
- **`busted` `equal` vs `same`**: `assert.are.equal(t1, t2)` checks reference identity (`==`); use `assert.are.same(t1, t2)` for deep table comparison.
- **`string.gsub` Extra Return Value in `eq`**: Passing `A.eq("ab", str:gsub("%s", ""))` passes `gsub`'s **count** (`1`) into `A.eq`'s third `msg` parameter! Wrap multi-return calls in parentheses: `A.eq("ab", (str:gsub("%s", "")))`.

## 🔍 Spot the Bug

Why does this mock leak into subsequent test files whenever the assertion fails?

::code-wrapper{language="lua"}
```lua
local function test_expiry()
  local real_time = os.time
  os.time = function() return 2000000000 end

  assert(is_token_expired(1999999999) == false) -- fails!
  os.time = real_time
end
```
::

<details>
<summary>Answer</summary>

When `assert(...)` fails, it raises a Lua error that unwinds the stack immediately—skipping `os.time = real_time`. Every remaining test in the suite runs with `os.time` frozen at `2000000000`, causing cascading phantom failures.

Fix: inject a `clock` function into `is_token_expired(exp, clock)`, or restore `os.time` after `pcall` (or via a Lua 5.4 `<close>` guard):

::code-wrapper{language="lua"}
```lua
local ok, err = pcall(function()
  assert(is_token_expired(1999999999) == false)
end)
os.time = real_time -- always runs!
if not ok then error(err, 2) end
```
::

</details>
