---
title: "13 — Type Assertions & Type Switches"
description: "Comma-ok assertions, type switch dispatch, interface-to-interface capability checks, JSON `float64` trap."
section: "Intermediate"
tags: ["type", "assertions", "switches"]
---

# 13 — Type Assertions & Type Switches

Once a value crosses an interface boundary (`any`, `io.Reader`, `error`), the compiler forgets its concrete fields and extra methods. Type assertions and type switches are how you safely inspect that interface's runtime `type` pointer — letting you unpack decoded payloads, upgrade an `io.Writer` to an `io.Flusher` when supported, or branch on polymorphic events. Professionals treat single-value assertions (`x.(T)`) as live grenades and reach for comma-ok (`v, ok := x.(T)`) or exhaustive `switch v := x.(type)` blocks by default.

**Practice goal** · Safely distinguish a missing/mismatched dynamic type from a valid numeric zero (`0`).

## Quick prediction

What happens here, and why?

::code-wrapper{language="go"}
```go
v, ok := any(3).(int64)
fmt.Println(v, ok)
```
::

<details>
<summary>Check your reasoning</summary>

Prints `0 false`. Untyped `3` defaults to `int` when boxed into `any`. Type assertions check **exact** runtime type identity (or interface satisfaction) — they never perform numeric conversion from `int` to `int64`.

</details>

## Panicking vs Comma-Ok Type Assertions

A type assertion inspects an interface's dynamic type against target `T`. Always prefer the two-value comma-ok form whenever input comes from callers, reflection, context values, or untyped data.

| Form | When It Matches | When It Mismatches | When to Use |
|---|---|---|---|
| `v := i.(T)` | Returns `T` | **Panics immediately** | Never on external data; only when mismatch proves an impossible internal bug |
| `v, ok := i.(T)` | Returns `(v, true)` | Returns `(zeroOfT, false)` | Default in all production code |

❌ **Naive (single-value assertion panics on unexpected or `nil` interface)**:

::code-wrapper{language="go"}
```go
func readHeader(v any) string {
	return v.(string) // PANIC if v is nil, int, or []byte!
}
```
::

✅ **Pro Fix (comma-ok guard returns clean fallback or error)**:

::code-wrapper{language="go"}
```go
func readHeader(v any) (string, bool) {
	s, ok := v.(string)
	return s, ok
}
```
::

**Why**: If `v` holds `""` (empty string), `s` is `""` and `ok` is `true`; if `v` holds `42` or `nil`, `s` is `""` and `ok` is `false` without unwinding the goroutine stack.

## Type Switch — Multi-Type Dispatch

When handling more than one dynamic type, `switch v := x.(type)` checks cases **top to bottom** and automatically binds `v` to each single-type branch's concrete type:

::code-wrapper{language="go"}
```go
func describe(i any) string {
	switch v := i.(type) {
	case nil:
		return "nil"
	case int:
		return fmt.Sprintf("int=%d", v*2) // v has static type int
	case string:
		return fmt.Sprintf("str=%dB", len(v)) // v has static type string
	default:
		return fmt.Sprintf("other=%T", v)
	}
}
```
::

Watch out for **multi-type cases**: when a single `case` lists multiple types (`case int, int64:`), Go cannot pick one concrete type for `v`, so `v` stays typed as the original interface (`any`).

::code-wrapper{language="go"}
```go
switch v := i.(type) {
case int, int64:
	// v is still `any` here — v + 1 will NOT compile!
	fmt.Printf("integer value: %v\n", v)
}
```
::

## Interface-to-Interface Assertions (Capability Upgrades)

Asserting an interface against **another interface** asks the runtime: *"Does the concrete type stored inside `w` also implement this extra method set?"* The standard library uses this everywhere (`io.Copy` upgrades to `io.WriterTo`, `http.ResponseWriter` upgrades to `http.Flusher`).

::code-wrapper{language="go"}
```go
func writeAndFlush(w io.Writer, msg []byte) error {
	if _, err := w.Write(msg); err != nil {
		return err
	}
	if f, ok := w.(http.Flusher); ok { // optional capability check
		f.Flush()
	}
	return nil
}
```
::

At runtime, Go inspects `w`'s concrete type metadata and builds a new `itab` for `http.Flusher` on the fly if `Flush()` exists.

## The `encoding/json` `float64` Trap

Unmarshaling JSON into `any` (`map[string]any`) turns **every** JSON number — including integers like `{"count": 42}` — into a `float64`, causing `.(int)` to panic or fail.

❌ **Naive (asserting decoded JSON numbers to `int`)**:

::code-wrapper{language="go"}
```go
var m map[string]any
_ = json.Unmarshal([]byte(`{"count": 42}`), &m)
n := m["count"].(int) // PANIC: interface {} is float64, not int
```
::

✅ **Pro Fix 1 — Unmarshal directly into a typed struct (best)**:

::code-wrapper{language="go"}
```go
type Payload struct {
	Count int64 `json:"count"`
}
var p Payload
_ = json.Unmarshal([]byte(`{"count": 42}`), &p) // exact int64, no float precision loss
```
::

✅ **Pro Fix 2 — Enable `UseNumber()` when dynamic maps are unavoidable**:

::code-wrapper{language="go"}
```go
dec := json.NewDecoder(strings.NewReader(`{"id": 9007199254740993}`))
dec.UseNumber() // preserves exact digits as json.Number string
var m map[string]any
_ = dec.Decode(&m)
id, err := m["id"].(json.Number).Int64() // exact 64-bit integer!
```
::

**Why**: IEEE-754 `float64` only has 53 bits of significand precision, silently corrupting 64-bit Snowflake/database IDs above `9,007,199,254,740,992` unless you decode into `int64` or `json.Number`.

## 💡 Tips & Tricks

- **Safety**: Always keep the `ok` boolean when asserting types whose zero value (`0`, `""`, `false`) is also a valid domain value — checking `v == 0` cannot tell `"missing"` apart from `"present and 0"`.
- **Idiom**: Prefer `errors.As` (or `errors.AsType[T]` in Go 1.26+) over raw `err.(*MyError)` assertions on `error` values — raw type assertions fail whenever an error has been wrapped with `fmt.Errorf("%w", err)`.
- **Idiom**: Use interface-to-interface assertions (`w.(io.StringWriter)`) to unlock fast paths without polluting your base consumer interface with optional methods.
- **Clarity**: Order type switch cases from **most specific to most general** (put concrete `*MyError` before interface `error`), because the first matching branch wins.

## ⚠️ Edge Cases & Gotchas

- **Pointer vs value mismatch**: If `x` holds `&Dog{}`, `x.(Dog)` returns `ok == false`! Assertions do not auto-dereference pointers; you must assert `x.(*Dog)`.
- **`case nil:` only matches true `(nil, nil)` interfaces**: An interface holding a typed nil pointer (`(*Dog)(nil)`) skips `case nil:` and enters `case *Dog:` with `v == nil`:

::code-wrapper{language="go"}
```go
var d *Dog
var x any = d
switch v := x.(type) {
case nil:
	fmt.Println("nil interface") // skipped!
case *Dog:
	fmt.Println("dog ptr:", v == nil) // prints: dog ptr: true
}
```
::

- **Asserting on a nil interface always fails**: `var r io.Reader; _, ok := r.(io.Reader)` yields `ok == false` because a `(nil, nil)` interface has no concrete type to satisfy any interface.
- **Asserting non-interfaces is a compile error**: `x.(int)` only compiles when `x`'s static type is an interface.

## 🧠 Quick Quiz

What does this snippet print?

::code-wrapper{language="go"}
```go
func classify(err any) string {
	switch err.(type) {
	case error:
		return "generic error"
	case *os.PathError:
		return "path error"
	default:
		return "unknown"
	}
}

func main() {
	fmt.Println(classify(&os.PathError{Op: "open", Path: "/tmp/x", Err: os.ErrNotExist}))
}
```
::

<details>
<summary>Answer</summary>

Prints `generic error`.

Type switch cases evaluate strictly top-to-bottom. Because `*os.PathError` implements the `error` interface, `case error:` matches first and shadows `case *os.PathError:` below it, making the specific branch unreachable. Put concrete types (`case *os.PathError:`) **above** broader interface cases (`case error:`).

</details>

## 📚 What's Next

→ [14 — Generics](/go/14-generics) — type parameters, `~T` underlying-type constraints, `cmp.Ordered`, and standard `slices`/`maps` utilities.
