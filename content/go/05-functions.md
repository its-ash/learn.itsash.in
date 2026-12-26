---
title: "05 — Functions"
description: "Multiple returns, closure capture semantics, `defer` execution model, variadic options pattern."
section: "Foundations"
tags: ["functions"]
---

# 05 — Functions

Functions in Go are first-class citizens designed around explicit data flow: errors come back right alongside return values on the stack instead of unwinding hidden exception tables, closures capture outer variables by live reference, and `defer` pins cleanup right next to resource acquisition. Under the hood, modern Go compiles common `defer` calls into zero-allocation inline bitmasks ("open-coded defers") costing barely ~1 nanosecond, while escape analysis promotes closure-captured variables seamlessly from the stack to the heap when they outlive their frame.

**Practice goal** · Use `(value, error)` and named return values cleanly, design extensible constructors with variadic functional options, trace closure reference capture, and avoid `defer` loop leaks.

## Quick prediction

What value does `fee(5)` return to its caller?

::code-wrapper{language="go"}
```go
func fee(n int) (v int) {
	defer func() { v++ }()
	return n
}
```
::

<details>
<summary>Check your reasoning</summary>

It returns **`6`**! In Go, `return n` is a two-step operation: first it assigns `n` (`5`) into the named return slot `v`, and second it executes any deferred functions *before* handing control back to the caller. Because the deferred closure increments `v` directly, the caller receives `6`.

</details>

## Multiple Returns & Named Return Values

Returning `(T, error)` is the heartbeat of Go APIs — callers immediately check `if err != nil` before touching the result:

::code-wrapper{language="go"}
```go
func parseHostPort(addr string) (string, int, error) {
	host, rawPort, err := net.SplitHostPort(addr)
	if err != nil {
		return "", 0, fmt.Errorf("split %q: %w", addr, err)
	}
	port, err := strconv.Atoi(rawPort)
	return host, port, err
}
```
::

### When Named Returns Shine (and When They Hurt)

**❌ Naive Beginner Habit** — Using "naked" `return` statements with named returns in multi-branch functions:

::code-wrapper{language="go"}
```go
func computeQuota(tier string) (limit int, ok bool) {
	if tier == "pro" {
		limit, ok = 1000, true
		return // reader must hunt upward to figure out what variables are returned!
	}
	return
}
```
::

**✅ Pro Fix** — Reserve named return parameters for documentation clarity or **modifying a return error inside `defer`** (like transaction rollback or `Close()` error checking), and still write explicit `return` operands:

::code-wrapper{language="go"}
```go
func writeAtomically(path string, data []byte) (err error) {
	f, err := os.Create(path)
	if err != nil {
		return err
	}
	defer func() {
		err = errors.Join(err, f.Close()) // captures disk-flush errors from Close()!
	}()
	_, err = f.Write(data)
	return err
}
```
::

**Why**: Ignoring `f.Close()` on a writable file silently drops write-buffer flush errors on NFS/cloud volumes; naming `(err error)` lets `defer` merge any `Close()` failure into the returned error without losing the original write error.

## Variadic Functions & the Functional Options Pattern

A variadic parameter (`...T`, valid only in the final parameter slot) arrives inside the function as a regular slice `[]T`. Callers can pass comma-separated items (`sum(1, 2, 3)`) or unpack an existing slice with `...` (`sum(nums...)`).

Production Go libraries combine variadic parameters with first-class function types to build clean, backward-compatible constructors — the **Functional Options Pattern**:

::code-wrapper{language="go"}
```go
type Option func(*Server)

func WithTimeout(d time.Duration) Option {
	return func(s *Server) { s.timeout = d }
}

func NewServer(addr string, opts ...Option) *Server {
	s := &Server{addr: addr, timeout: 30 * time.Second} // safe defaults first
	for _, opt := range opts {
		opt(s)
	}
	return s
}
```
::

Callers pay zero ceremony when defaults suffice (`NewServer(":8080")`) and get self-documenting overrides when needed (`NewServer(":8080", WithTimeout(5*time.Second))`).

## First-Class Functions & Closure Capture Semantics

Functions are ordinary values: you can store them in struct fields, pass them as strategies, or return closures that retain private state across calls. Crucially, **Go closures capture outer variables by reference (shared pointer to the variable), not by value snapshot**:

::code-wrapper{language="go"}
```go
func newSequence(start int) func() int {
	n := start // escapes to the heap because the returned closure outlives newSequence
	return func() int {
		n++
		return n
	}
}
```
::

Because closures hold a live reference to the variable itself, mutations made *after* creating a closure are visible when the closure later runs:

::code-wrapper{language="go"}
```go
status := "starting"
report := func() string { return status }
status = "ready"
fmt.Println(report()) // prints "ready", NOT "starting"!
```
::

## `defer` — The Execution Model

Every `defer` statement obeys three ironclad runtime rules:

| Rule | Exact Runtime Behavior |
|---|---|
| **1. Function-scoped LIFO** | Deferred calls stack up and unwind Last-In, First-Out when the **surrounding function** returns (or panics) — *not* when an `if` or `for` `{}` block ends! |
| **2. Immediate argument evaluation** | The function value and its arguments are evaluated **at the moment `defer` executes**, not when the function exits |
| **3. Open-coded fast path** | Functions with ≤ 8 `defer` statements outside loops compile to a 1-byte stack bitmask (~1 ns overhead, zero heap allocations) |

### Immediate Argument Evaluation vs Closure Evaluation

Compare passing a variable directly into `defer` versus reading it inside a deferred closure:

::code-wrapper{language="go"}
```go
func traceTiming() {
	step := "connect"
	defer fmt.Println("direct arg:", step)             // evaluates 'step' NOW -> "connect"
	defer func() { fmt.Println("closure:", step) }()   // reads 'step' AT EXIT -> "done"
	step = "done"
}
```
::

Because LIFO runs the second `defer` first, `traceTiming()` prints `closure: done` followed by `direct arg: connect`. Watch out for `defer fmt.Println("took", time.Since(start))` — `time.Since(start)` evaluates immediately on line 2 (~0 ns) unless wrapped in `defer func() { ... }()`!

### The `defer`-Inside-a-Loop Resource Leak

**❌ Naive Beginner Bug** — Calling `defer f.Close()` directly inside a `for` loop:

::code-wrapper{language="go"}
```go
func scanAllBad(paths []string) error {
	for _, p := range paths {
		f, err := os.Open(p)
		if err != nil {
			return err
		}
		defer f.Close() // LEAK: stays open until scanAllBad finishes all 10,000 files!
	}
	return nil
}
```
::

**✅ Pro Fix** — Extract one iteration into a small helper function so `defer f.Close()` fires at the end of **every single file**:

::code-wrapper{language="go"}
```go
func scanOne(path string) error {
	f, err := os.Open(path)
	if err != nil {
		return err
	}
	defer f.Close() // closes immediately when scanOne returns!
	return consume(f)
}
```
::

**Why**: `defer` attaches to the enclosing *function frame*, never to a `for` block. Inside a loop over 10,000 files or HTTP responses, loop-deferred closes pile up on the heap and crash the process with `EMFILE (too many open files)` while disabling the compiler's open-coded defer optimization.

## Panic Recovery Boundaries

`recover()` stops an active panicking stack unwind **only when called directly inside a deferred function**:

::code-wrapper{language="go"}
```go
func runSafely(job func() error) (err error) {
	defer func() {
		if r := recover(); r != nil {
			err = fmt.Errorf("job panicked: %v", r)
		}
	}()
	return job()
}
```
::

## 💡 Tips & Tricks

- **Safety**: Always check the error *before* registering `defer`: write `resp, err := client.Do(req); if err != nil { return err }; defer resp.Body.Close()`. Putting `defer` before `if err != nil` panics with a nil-pointer dereference whenever `resp` is `nil`!
- **Idiom**: When an option can fail validation (e.g., negative port or bad regex), define `type Option func(*Config) error` so `NewClient(opts ...Option) (*Client, error)` validates cleanly at startup instead of panicking.
- **Debug**: Remember the timer rule: `defer recordLatency(time.Now())` works *only* if `recordLatency(start time.Time)` computes `time.Since(start)` *inside* `recordLatency`! Passing `time.Now()` captures the start timestamp eagerly at `defer` time — a classic neat Go idiom.
- **Performance**: When forwarding a `[]T` slice into a variadic `fn(items...)`, Go passes the existing slice header directly without allocating a new backing array — just remember the callee can mutate elements of `items` unless it copies them!

## ⚠️ Edge Cases & Gotchas

- **Gotcha (Receiver evaluation in `defer x.Method()`)**: If `Method` has a **value receiver** `(x T)`, `defer x.Method()` copies `x` immediately when `defer` runs; if `Method` has a **pointer receiver** `(x *T)`, `defer x.Method()` copies the pointer immediately and observes later field mutations on `*x`!
- **Gotcha (`recover()` inside a nested helper fails)**: Calling `defer func() { helperThatCallsRecover() }()` works (one frame deep), whereas `defer recover()` directly (0 frames deep) or two nested calls deep does **not** catch the panic! Always follow the canonical `defer func() { if r := recover(); r != nil { ... } }()` pattern.
- **Gotcha (Mutating variadic slices aliased by the caller)**: Inside `func logTags(tags ...string)`, `tags` may share backing memory with a slice the caller unpacked via `logTags(myTags...)`. Never sort or overwrite a variadic parameter slice in place without cloning (`slices.Clone(tags)`).
- **Gotcha (Uncaught goroutine panics crash the whole binary)**: A `defer`/`recover()` in `main()` **cannot** catch a panic thrown inside a child `go func() { ... }()` goroutine — every background goroutine owns an independent call stack and must install its own recovery boundary if running untrusted plugins/jobs.

## 🧠 Quick Quiz

What integer does `calc()` return? Trace every step carefully!

::code-wrapper{language="go"}
```go
func calc() (res int) {
	defer func() { res *= 2 }()
	defer func() { res += 10 }()
	return 5
}
```
::

<details>
<summary>Answer</summary>

`calc()` returns **`30`**.

Step-by-step execution on return:
1. `return 5` writes `5` into the named return variable `res` (`res = 5`).
2. Deferred functions execute in **LIFO (Last-In, First-Out)** order:
   - The second registered defer runs first: `res += 10` turns `5` into **`15`**.
   - The first registered defer runs next: `res *= 2` turns `15` into **`30`**.
3. The function exits and hands `30` to the caller.

</details>

## 📚 What's Next

→ [06 — Control Flow](/go/06-control-flow) — scoped `if` initializers, `for range` value-copy traps, fallthrough-free `switch` dispatch, labeled breaks, and Go 1.22 loop variable semantics.
