---
title: "03 — Variables, Constants & Types"
description: "Zero-value memory layout, untyped constant precision, `iota` bit flags, named types, shadowing trap."
section: "Foundations"
tags: ["variables", "constants", "types"]
---

# 03 — Variables, Constants & Types

In C or C++, forgetting to initialize a variable leaves random stack garbage in memory; in dynamic languages, everything starts as a boxed heap object or `undefined`. Go eliminates uninitialized memory completely: every variable you declare is zeroed down to the bit before your code can touch it, while constants exist purely inside the compiler with arbitrary mathematical precision (~256+ bits) and zero runtime footprint. A pro pictures every declaration by its exact byte representation on the stack and uses distinct named types so the compiler — at zero runtime cost — makes unit or ID mix-ups impossible to compile.

**Practice goal** · Pick the right variable declaration form, exploit zero-value initialization safely, model domain invariants with named types and `iota` bitmasks, and eliminate `:=` block-shadowing bugs.

## Quick prediction

Does this constant compile on a 64-bit machine, and what happens when you assign it to an `int`?

::code-wrapper{language="go"}
```go
const huge = 1 << 80
const ok   = huge >> 78
```
::

<details>
<summary>Check your reasoning</summary>

Both `const` lines compile cleanly! Untyped constants live exclusively in the compiler using arbitrary-precision arithmetic, so `1 << 80` does not overflow during compile-time math and `ok` evaluates to `4`. However, `x := huge` fails to compile (`constant 1208925819614629174706176 overflows int`) because a runtime `int` variable has a fixed 64-bit width.

</details>

## Variable Declaration Forms

Go gives you four ways to bind a variable, each signaling clear intent to someone reading your code:

| Form | Valid Scope | Idiomatic Use Case |
|---|---|---|
| `x := 42` | Inside functions only | Default choice for local variables when the inferred type (`int`) matches what you want |
| `var x int64 = 42` | Package or function | When you need a specific width/interface (`int64`, `io.Reader`) instead of the literal's default type |
| `var x Buffer` | Package or function | When you want the **zero value** ready for immediate use without an initializer |
| `var ( ... )` | Package or function | Grouping related package-level state or multi-step local declarations cleanly |

::code-wrapper{language="go"}
```go
var defaultTimeout = 30 * time.Second // package scope requires 'var' (':=' is illegal outside funcs)

func connect(addr string) error {
	var retries int64 = 3              // explicit int64 instead of default int
	conn, err := dial(addr, retries)   // short declaration for local call results
	if err != nil {
		return err
	}
	return conn.Close()
}
```
::

### The `:=` Block-Shadowing Trap

Inside the *same* lexical block, `a, err := ...` reuses an existing `err` as long as at least one variable on the left (`a`) is brand new. Inside a **nested `{ ... }` block** (`if`, `for`, `switch`), `:=` *always* declares fresh inner variables that hide outer ones!

**❌ Naive Beginner Bug** — Accidentally shadowing an outer variable with `:=` inside an `if` block:

::code-wrapper{language="go"}
```go
var client *http.Client
if useTLS {
	client, err := newTLSClient() // DECLARES a brand-new inner 'client'!
	if err != nil {
		return err
	}
	_ = client
}
// BUG: outer 'client' here is STILL nil!
```
::

**✅ Pro Fix** — Pre-declare `err` (or assign into a temporary) and use plain `=` to mutate the outer variable:

::code-wrapper{language="go"}
```go
var (
	client *http.Client
	err    error
)
if useTLS {
	client, err = newTLSClient() // '=' mutates the outer 'client' variable
	if err != nil {
		return err
	}
}
```
::

**Why**: Lexical scoping binds `:=` to the innermost `{}` block. Whenever every variable you want to update lives in an outer scope, `:=` silently creates a short-lived clone on the inner scope that vanishes at `}`.

## Zero Values & Memory Layout

Every allocated variable in Go starts with all bits cleared (`0`). Knowing what "all zero bytes" means for each type (on 64-bit architectures) explains half of Go's runtime behavior:

| Type | Zero Value | Exact 64-bit Memory Representation |
|---|---|---|
| `int`, `int64`, `float64`, `bool` | `0`, `0.0`, `false` | 8 bytes (or 1 byte for `bool`) of `0x00` |
| `string` | `""` | 16-byte header: `{ptr: nil, len: 0}` |
| `[]T` (slice) | `nil` | 24-byte header: `{ptr: nil, len: 0, cap: 0}` (`append` and `len` work safely!) |
| `map[K]V`, `chan T`, `*T`, `func()` | `nil` | 8-byte `0x00` pointer (reading a `nil` map works; **writing panics**!) |
| `interface` (`any`, `error`) | `nil` | 16-byte pair: `{type: nil, data: nil}` |
| `struct` | Every field zeroed | Contiguous block with every field set to its own zero value |

### Nil Slice vs Empty Slice in JSON APIs

Both a `nil` slice and an initialized empty slice have `len(s) == 0` and behave identically in `for range` and `append` — yet `encoding/json` serializes them differently:

::code-wrapper{language="go"}
```go
var nilSlice []string          // {ptr: nil, len: 0, cap: 0} -> json.Marshal emits: null
emptySlice := []string{}       // {ptr: non-nil, len: 0, cap: 0} -> json.Marshal emits: []
fmt.Println(nilSlice == nil, emptySlice == nil) // true false
```
::

Frontend consumers often crash on `"items": null` when expecting `"items": []` — initialize API response slices with `make([]Item, 0)` or `[]Item{}` when an empty JSON array is part of your contract.

### Make the Zero Value Useful

Design structs so `var buf bytes.Buffer` or `var mu sync.Mutex` works immediately without calling an `Init()` method. When a struct *cannot* operate safely at its zero value (e.g., it requires a database pool), keep fields unexported and expose a `NewService(db)` constructor.

## Untyped vs Typed Constants

Untyped constants float above Go's strict type system until used in a typed expression, adapting seamlessly without casts — and performing compile-time float math without IEEE 754 rounding drift:

::code-wrapper{language="go"}
```go
const untypedTimeout = 30        // untyped integer constant
const typedTimeout int = 30      // locked to 'int'

var a int64 = untypedTimeout     // compiles: adapts directly to int64
var b int64 = int64(typedTimeout) // typed constant requires explicit conversion
```
::

Notice the precision difference between compile-time untyped float math and runtime `float64` registers:

::code-wrapper{language="go"}
```go
const exactThirds = 0.1 + 0.2 // evaluated in arbitrary-precision rational float at compile time
x, y := 0.1, 0.2              // runtime IEEE 754 float64 variables
fmt.Println(exactThirds == 0.3, x+y == 0.3) // true false
```
::

## `iota` — Enums, Bitmask Flags & Unit Multipliers

Inside a `const ( ... )` block, `iota` starts at `0` on the first specification line and increments by `1` for **every line** in the block, repeating the previous expression whenever you omit the right-hand side.

::code-wrapper{language="go"}
```go
type Perm uint8

const (
	PermRead Perm = 1 << iota // 1 << 0 == 1 (0b0001)
	PermWrite                 // 1 << 1 == 2 (0b0010)
	PermExec                  // 1 << 2 == 4 (0b0100)
)

func Has(current, want Perm) bool { return current&want == want }
```
::

Skip `0` with `_ = iota` so an uninitialized zero-value struct field never silently masquerades as a valid enum state (like `RoleAdmin = 0`!):

::code-wrapper{language="go"}
```go
type Role uint8

const (
	_ Role = iota // 0 = invalid/unset zero value!
	RoleViewer    // 1
	RoleEditor    // 2
	RoleAdmin     // 3
)
```
::

## Named Domain Types & the Blank Identifier (`_`)

`type UserID int64` creates a **brand-new distinct type** (whereas `type Alias = int64` with `=` creates a mere alias for the exact same type). Named types carry zero memory or CPU overhead while stopping parameter-order bugs at compile time:

::code-wrapper{language="go"}
```go
type UserID int64
type OrgID  int64

func TransferOwner(u UserID, o OrgID) {}

// TransferOwner(OrgID(9), UserID(1)) // COMPILE ERROR: cannot use OrgID as UserID!
```
::

You can also use the write-only blank identifier `_` as a zero-cost compile-time assertion that a type implements an interface:

::code-wrapper{language="go"}
```go
var _ fmt.Stringer = (*UserID)(nil) // fails at compile time if UserID drops String() string
```
::

## 💡 Tips & Tricks

- **Safety**: Never assign `0` (`iota`'s first value) to a privileged or destructive enum state like `StatusApproved` or `RoleAdmin` — any uninitialized struct field defaults to `0`! Reserve `0` for `Unknown` / `_`.
- **Idiom**: Prefer untyped constants (`const MaxBatch = 500`) over typed constants (`const MaxBatch int = 500`) unless exporting an enum type like `time.Duration`; callers avoid noisy `int64(MaxBatch)` casts.
- **Tooling**: Generate fast `.String()` methods for `iota` enums automatically with `//go:generate go run golang.org/x/tools/cmd/stringer@latest -type=Role` so logs print `RoleAdmin` instead of `3`.
- **Debug**: Enable `govet`'s `shadow` analyzer inside `.golangci.yml` to fail CI whenever an inner `err :=` or `ctx :=` accidentally shadows an outer variable.

## ⚠️ Edge Cases & Gotchas

- **Gotcha (`var x = nil` will not compile)**: `nil` is overloaded across pointers, slices, maps, channels, funcs, and interfaces, so the compiler cannot infer a single concrete type from `x := nil`. Always specify the type: `var p *User = nil` (or simply `var p *User`).
- **Gotcha (`iota` counts lines, not uses)**: In `const ( A = 100; B = iota )`, `B` equals **`1`**, not `0`, because `B` sits on the second constant line (index 1) of the `const` block.
- **Gotcha (Writing to a zero-value `nil` map panics)**: Unlike a `nil` slice where `append(s, 1)` allocates automatically, `var m map[string]int; m["a"] = 1` crashes with `panic: assignment to entry in nil map`. Always initialize writable maps with `m := make(map[string]int)` or `m := map[string]int{}`.
- **Gotcha (Named types vs untyped literals vs typed variables)**: `var d time.Duration = 5` compiles because `5` is an untyped constant that adapts to `time.Duration` (`int64`), whereas `sec := 5; var d time.Duration = sec` fails to compile and requires `time.Duration(sec) * time.Second`.
- **Gotcha (Go 1.22+ loop variable scoping)**: Before Go 1.22, `for i, v := range items` reused a single memory address for `i` and `v` across all iterations, breaking closures/goroutines unless you wrote `v := v`. Go 1.22+ allocates per-iteration variables automatically as long as `go.mod` specifies `go 1.22` or newer.

## 🔍 Spot the Bug

What does `loadPort()` return when `os.Getenv("PORT")` is `"9090"`?

::code-wrapper{language="go"}
```go
func loadPort() (int, error) {
	port := 8080
	if raw := os.Getenv("PORT"); raw != "" {
		port, err := strconv.Atoi(raw)
		if err != nil {
			return 0, err
		}
		_ = port
	}
	return port, nil
}
```
::

<details>
<summary>Answer</summary>

It returns **`8080, nil`** — silently ignoring `PORT=9090`!

Inside the `if` block, `port, err := strconv.Atoi(raw)` uses `:=` inside a nested scope. Because `err` is new, Go allows `:=`, which creates a **brand-new inner `port` variable** scoped strictly to the `if` body and leaves the outer `port` untouched at `8080`.

Fix it by declaring `var err error` before updates (or using a distinct variable name like `parsed, err := strconv.Atoi(raw)` followed by `port = parsed`).

</details>

## 📚 What's Next

→ [04 — Basic Types & Conversions](/go/04-basic-types-and-conversions) — silent integer overflow, IEEE 754 float traps, UTF-8 string memory layout, `[]byte` ↔ `string` copy allocations, and zero-allocation string builders.
