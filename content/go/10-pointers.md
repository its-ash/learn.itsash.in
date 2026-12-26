---
title: "10 — Pointers"
description: "Escape analysis (stack vs heap), value vs pointer method sets, nil receiver safety, when pointers hurt."
section: "Intermediate"
tags: ["pointers"]
---

# 10 — Pointers

Go gives you genuine memory pointers (`*T`) without pointer arithmetic or C-style dangling-stack crashes. Instead of forcing you to pick `malloc` vs stack manually, the Go compiler runs **escape analysis** on every build—keeping short-lived values on a goroutine's ultra-fast stack and promoting values to the garbage-collected heap only when their address outlives the frame. A principal Go engineer treats pointers not as an automatic "optimization," but as an explicit signal of **shared mutation**, **optionality (`nil`)**, or **large-struct ownership**—knowing that unnecessary pointers actually slow services down via GC scan pressure and CPU cache misses.

**Practice goal** · Return an absent pointer without dereferencing it.

## Quick prediction

What happens here, and why?

::code-wrapper{language="go"}
```go
var p *int; fmt.Println(p == nil)
```
::

<details>
<summary>Check your reasoning</summary>

Prints `true`. The zero value of every pointer type `*T` is `nil` (pointing to no memory address). Dereferencing `*p` while `p == nil` triggers an immediate runtime panic.

</details>

## Pointer Mechanics & Struct Auto-Dereferencing

Go uses two pointer operators: `&x` takes the memory address of `x` (producing a `*T`), and `*p` dereferences `p` to read or write the target value. Unlike C, Go has no `->` operator—selecting a field or method on a struct pointer (`u.Name`) automatically dereferences `(*u).Name`.

::code-wrapper{language="go"}
```go
type Node struct{ Val int }

n := &Node{Val: 10} // *Node allocated via composite literal address
n.Val = 20          // auto-dereferences (*n).Val = 20
```
::

Note that starting in **Go 1.26+**, `new(expr)` also accepts an initial value expression directly (e.g., `p := new(42)` returns `*int` pointing to `42`, alongside classic `new(int)` which returns a zeroed `*int`), making optional scalar pointer fields effortless to construct!

## Escape Analysis — Stack vs Heap

In C, returning `&local` from a function corrupts memory because the stack frame is destroyed on return. In Go, returning `&local` is **100% memory-safe**: the compiler's escape analyzer proves `&local` outlives the function and allocates `local` on the heap automatically.

::code-wrapper{language="go"}
```go
func stayOnStack() int {
	x := 42
	return x // copied by value -> zero heap allocation, zero GC work
}

func escapeToHeap() *int {
	x := 42
	return &x // &x outlives frame -> compiler moves x to GC heap
}
```
::

Inspect exact compiler escape decisions on any package with `-gcflags="-m"`:

::code-wrapper{language="bash"}
```bash
go build -gcflags="-m" ./...
```
::

### Why "Pointer Everywhere" Hurts Performance

Beginners coming from Java or C++ often return `*SmallStruct` everywhere thinking they are "saving a copy." Often, they make latency **worse**:

❌ **Naive (Forcing a 16-byte struct onto the GC heap)**:

::code-wrapper{language="go"}
```go
type Point struct{ X, Y float64 } // 16 bytes (2 CPU registers!)

func midpointBad(a, b *Point) *Point {
	return &Point{X: (a.X + b.X) / 2, Y: (a.Y + b.Y) / 2} // heap alloc + GC tracking!
}
```
::

✅ **Pro Fix (Pass and return small immutable structs by value)**:

::code-wrapper{language="go"}
```go
func midpointGood(a, b Point) Point {
	return Point{X: (a.X + b.X) / 2, Y: (a.Y + b.Y) / 2} // passed in registers, 0 allocs!
}
```
::

**Why**: Go's register ABI passes and returns small structs directly in CPU registers with zero heap allocation and zero garbage collector pointer-scanning overhead.

### Hidden Interface Escapes

Boxing a concrete value into an interface (`any`, `io.Reader`) or passing arguments to `fmt.Println(x)` frequently forces `x` to escape to the heap because interface words hold data pointers and dynamic calls obscure lifetime tracking from static escape analysis.

## When to Use Value vs Pointer

| Scenario | Choose | Why |
| :--- | :--- | :--- |
| **Mutating caller state / structs with `sync.Mutex`** | **Pointer (`*T`)** | Copies won't persist mutations; copying a `sync.Mutex` breaks locking invariants |
| **Optional / nullable scalar (`nil` vs `0`)** | **Pointer (`*T`)** | Distinguishes omitted JSON PATCH fields (`nil`) from explicit zero (`0`, `""`, `false`) |
| **Large structs (> ~64–128 bytes)** | **Pointer (`*T`)** | Avoids multi-cache-line memory copy on every call |
| **Small immutable data (`time.Time`, `Point`, IDs)** | **Value (`T`)** | Register/stack-resident, cache-local, zero `nil` panic risk |
| **Slices, maps, channels, functions** | **Value (`[]T`, `map[K]V`)** | Already thin descriptors/pointers internally—`**map` is almost always a mistake |

## Pointers & Interface Method Sets

Go enforces a strict rule connecting pointers to interfaces:
- A value of type **`T`** has **only value-receiver `(T)`** methods in its method set.
- A pointer of type **`*T`** has **both value-receiver `(T)` and pointer-receiver `(*T)`** methods in its method set.

::code-wrapper{language="go"}
```go
type Flusher interface{ Flush() error }

type Buffer struct{ data []byte }
func (b *Buffer) Flush() error { b.data = b.data[:0]; return nil }

// var f Flusher = Buffer{}  // ❌ compile error: Buffer does not implement Flusher
var f Flusher = &Buffer{}    // ✅ *Buffer implements Flusher
```
::

**Why**: A value stored inside an interface box is not directly addressable—if Go allowed calling `(*Buffer).Flush()` on a boxed `Buffer` copy, the mutation inside `Flush()` would silently vanish on a temporary copy!

## Nil Pointer Safety & Typed-Nil Sentinels

Always guard nullable pointers before dereferencing fields (`if u != nil`). Note that calling a **pointer-receiver method** on a `nil` `*T` does *not* panic at the call site—it enters the method with `receiver == nil`, allowing clean default fallbacks:

::code-wrapper{language="go"}
```go
type Config struct{ Timeout *time.Duration }

func (c *Config) EffectiveTimeout() time.Duration {
	if c == nil || c.Timeout == nil {
		return 30 * time.Second
	}
	return *c.Timeout
}
```
::

## 💡 Tips & Tricks

- **Performance**: Profile allocations with `go test -bench=. -benchmem` and `go build -gcflags="-m=2"` before switching values to pointers—eliminating one heap escape beats saving a 32-byte stack copy every time.
- **Idiom (Go 1.26+ `new(val)`)**: When constructing optional config or API structs with `*int` or `*bool` fields, use `new(true)` / `new(30)` (Go 1.26+) or a generic 1-liner `func ptr[T any](v T) *T { return &v }`.
- **Safety**: Never pass `*[]T` unless a function genuinely needs to modify the caller's slice `len`/`cap` in place and cannot simply return `([]T, error)`.
- **Safety**: Structs embedding `sync.Mutex`, `sync.WaitGroup`, or `atomic.Int64` **must always** be passed and stored as pointers (`*Service`), never copied by value.
- **Idiom**: Document explicitly when exported functions can return `(*T, nil)` with a `nil` pointer vs returning `(nil, ErrNotFound)`—prefer returning an explicit sentinel error (`ErrNotFound`) so callers aren't surprised by `nil` when `err == nil`.

## ⚠️ Edge Cases & Gotchas

- **Trap (The Typed-Nil Interface Bug)**: Assigning a `nil` pointer (`var err *MyError = nil`) to an `error` interface creates a **non-nil interface** (`err != nil` is `true`!) because the interface box holds `(type=*MyError, data=nil)`. Always return a literal untyped `nil` for `error` returns!
- **Trap (Shallow Struct Copies Share Pointer/Slice Targets)**: `b := a` copies a struct byte-for-byte; any `*Field`, `[]T`, or `map[K]V` inside `b` still points to the **exact same** underlying heap memory as `a`!
- **Trap (Passing `*slice` or `*map` by habit)**: `*map[string]int` adds useless double pointer indirection without making map ops safer. Pass `map[string]int` directly.
- **Trap (Value-receiver method called on `nil` `*T` panics)**: If `func (u User) Name() string` has a **value** receiver and `var p *User = nil`, calling `p.Name()` immediately panics because Go auto-dereferences `*p` at the call site to copy the `User` value!
- **Trap (`*p++` increments the value, not the pointer)**: Unlike C where `*p++` advances the pointer address, Go has no pointer arithmetic—`*p++` parses strictly as `(*p)++`.

## 🔍 Spot the Bug

`runCheck()` succeeds without errors, yet `main` logs `"failed: <nil>"` and exits! Why?

::code-wrapper{language="go"}
```go
type ValidationError struct{ Msg string }
func (e *ValidationError) Error() string { return e.Msg }

func runCheck(ok bool) error {
	var vErr *ValidationError // nil *ValidationError
	if !ok {
		vErr = &ValidationError{Msg: "bad input"}
	}
	return vErr
}

func main() {
	if err := runCheck(true); err != nil {
		log.Fatalf("failed: %v", err)
	}
}
```
::

<details>
<summary>Answer</summary>

`runCheck(true)` returns a **typed `nil` pointer wrapped inside an `error` interface**!

An interface value in Go consists of two words: `(dynamicType, dynamicValue)` and equals `nil` **only when both words are `nil`**. Returning `vErr` (whose static type is `*ValidationError` and value is `nil`) boxes `(type=*ValidationError, value=nil)` into `error`, making `err != nil` evaluate to `true`!

**Fix**: Never return a typed nil pointer variable as an `error`—return literal `nil` on the happy path:
`if !ok { return &ValidationError{Msg: "bad input"} }; return nil`.

</details>

## 📚 What's Next

→ [11 — Methods & Receivers](/go/11-methods-and-receivers) — value vs pointer receivers, method-set rules, nil receiver methods, and embedding promotion.
