---
title: "15 — Error Handling"
description: "Error wrapping chains, `errors.Is`/`As`, sentinel vs typed errors, nil-interface trap, `errors.Join`, panic-vs-error."
section: "Intermediate"
tags: ["error", "handling"]
---

# 15 — Error Handling

Go deliberately omits `try/catch` exceptions so control flow never jumps invisibly across ten stack frames on a network timeout or missing row. Instead, `error` is just a built-in single-method interface (`Error() string`) returned alongside normal values, forcing every failure boundary into plain sight. Under the hood, modern Go builds **linked trees of errors**: each call layer wraps the lower-level cause with `fmt.Errorf("context: %w", err)`, giving operators human-readable causal breadcrumbs while preserving the original sentinel or struct for `errors.Is`, `errors.As`, and Go 1.26's generic `errors.AsType[T]`.

**Practice goal** · Wrap an underlying error across two layers with `%w` and match both sentinels and structured error types cleanly.

## Quick prediction

What happens here, and why?

::code-wrapper{language="go"}
```go
err1 := fmt.Errorf("read: %w", io.EOF)
err2 := fmt.Errorf("read: %v", io.EOF)
fmt.Println(errors.Is(err1, io.EOF), errors.Is(err2, io.EOF))
```
::

<details>
<summary>Check your reasoning</summary>

Prints `true false`. `%w` attaches `io.EOF` via an `Unwrap() error` method so `errors.Is` can walk the chain; `%v` converts `io.EOF` into flat text and severs the causal link (use `%v` intentionally when hiding internal implementation errors across public API boundaries).

</details>

## Wrapping Errors — Building Causal Context

Every layer that propagates an error upward should add **what it was trying to do and with which identifier** — never log *and* return the same error (which floods production logs with 4 duplicate entries per failure).

❌ **Naive (bare `return err` loses context, or `log + return` double-logs)**:

::code-wrapper{language="go"}
```go
func loadOrder(ctx context.Context, id int64) (*Order, error) {
	row, err := queryOrder(ctx, id)
	if err != nil {
		log.Printf("error: %v", err) // noisy duplicate log!
		return nil, err              // caller only sees "sql: no rows in result set"
	}
	return row, nil
}
```
::

✅ **Pro Fix (wrap with `%w` at each layer, log once at the top handler)**:

::code-wrapper{language="go"}
```go
func loadOrder(ctx context.Context, id int64) (*Order, error) {
	row, err := queryOrder(ctx, id)
	if err != nil {
		return nil, fmt.Errorf("load order %d: %w", id, err)
	}
	return row, nil
}
```
::

**Why**: Top-level middleware logs one clean breadcrumb line (`"checkout user 9: load order 42: sql: no rows in result set"`) while HTTP mapping code can still inspect `sql.ErrNoRows` inside the chain.

## Sentinel Matching with `errors.Is`

Sentinel errors are package-level values named `ErrXxx` (`sql.ErrNoRows`, `os.ErrNotExist`, `context.Canceled`). Never compare errors with `==` — `==` only checks the outermost wrapper and breaks the moment any function adds `fmt.Errorf("%w", err)`.

::code-wrapper{language="go"}
```go
var ErrNotFound = errors.New("user: not found")

func handleErr(err error) int {
	if errors.Is(err, ErrNotFound) { // walks Unwrap() chain (and errors.Join trees)
		return http.StatusNotFound
	}
	if errors.Is(err, context.DeadlineExceeded) {
		return http.StatusGatewayTimeout
	}
	return http.StatusInternalServerError
}
```
::

## Structured Error Extraction — `errors.As` & `errors.AsType`

When callers need structured metadata (which field failed validation, retry-after delay, Postgres SQLSTATE code), define a custom struct whose pointer implements `Error() string`:

::code-wrapper{language="go"}
```go
type ValidationError struct {
	Field  string
	Reason string
}

func (e *ValidationError) Error() string {
	return fmt.Sprintf("invalid %s: %s", e.Field, e.Reason)
}
```
::

Extract it across any number of `%w` wrappers using `errors.As` (passing `&target`, a pointer to your variable) — or in **Go 1.26+**, use generic `errors.AsType[T](err)` with zero predeclared variable boilerplate:

::code-wrapper{language="go"}
```go
// Go 1.13+ standard idiom (note &ve — pointer to *ValidationError):
var ve *ValidationError
if errors.As(err, &ve) {
	fmt.Println(ve.Field, ve.Reason)
}

// Go 1.26+ generic idiom (no &target pointer mistake possible):
if ve, ok := errors.AsType[*ValidationError](err); ok {
	fmt.Println(ve.Field, ve.Reason)
}
```
::

## Combining Independent Failures with `errors.Join`

When validating multiple fields or closing several resources in parallel, `errors.Join` (Go 1.20+) bundles every non-nil error into a single tree (`Unwrap() []error`) — and returns `nil` automatically if all inputs are `nil`!

::code-wrapper{language="go"}
```go
func validateUser(name, email string) error {
	var errs []error
	if name == "" {
		errs = append(errs, &ValidationError{Field: "name", Reason: "required"})
	}
	if !strings.Contains(email, "@") {
		errs = append(errs, &ValidationError{Field: "email", Reason: "missing @"})
	}
	return errors.Join(errs...) // nil when errs is empty!
}
```
::

Both `errors.Is` and `errors.As` traverse **all** branches of a joined error via pre-order depth-first search.

## `panic` and `recover` — Bugs Only, Never Control Flow

| Situation | Right Mechanism | Why |
|---|---|---|
| Bad user input, DB down, file missing, timeout | Return `error` | Expected operational failure; caller decides retry/status |
| Broken invariant, nil required dependency at startup, `regexp.MustCompile` constant | `panic(...)` | Programmer bug; fail fast during startup/tests |
| Top-level HTTP/RPC worker goroutine | `defer recover()` + stack log | Keep one buggy request from crashing the entire server process |

An unrecovered `panic` inside **any** goroutine terminates the **entire Go process**, even if `main` has a `recover()`. Every background goroutine handling untrusted requests needs its own boundary guard:

::code-wrapper{language="go"}
```go
func safeGo(fn func()) {
	go func() {
		defer func() {
			if r := recover(); r != nil {
				slog.Error("goroutine panic", "panic", r, "stack", string(debug.Stack()))
			}
		}()
		fn()
	}()
}
```
::

## 💡 Tips & Tricks

- **Idiom**: Handle errors once — either **wrap and return** (`fmt.Errorf("save user %d: %w", id, err)`) OR **log and degrade/respond** at the top boundary, never both.
- **Safety**: Use `%v` instead of `%w` at public SDK/module boundaries when you intentionally want to **prevent** callers from coupling to an internal third-party error type like `*pgconn.PgError`.
- **Idiom**: Prefix startup helper functions that panic on programmer mistakes with `Must` (`regexp.MustCompile`, `template.Must`), and call them only during `init` or `main` bootstrap.
- **Clarity**: Format wrapped messages without capital letters or trailing punctuation (`"open config: %w"`, not `"Failed to open config: %w."`) so chained messages read naturally: `"boot server: open config: permission denied"`.

## ⚠️ Edge Cases & Gotchas

- **`errors.As` without `&` panics at runtime**: Passing `var ve *ValidationError; errors.As(err, ve)` passes a non-pointer-to-target and **panics** (`errors: target must be a non-nil pointer`). Pass `&ve`, or use `errors.AsType[*ValidationError](err)` on Go 1.26+.
- **Typed nil error pointer (`(*MyError)(nil)`)**: Returning `var e *MyError; return e` from a function returning `error` produces a **non-nil** `error` interface! Always `return nil` explicitly.
- **Pointer vs value receiver on custom errors**: Implement `func (e *MyError) Error() string` on a **pointer** receiver and return `&MyError{}`. With a value receiver, two separate `MyError{}` instances with identical fields compare equal under `errors.Is`, causing accidental sentinel collisions!
- **`log.Fatal` and `os.Exit` skip `defer`**: Calling `log.Fatal(err)` immediately terminates the process via `os.Exit(1)` without running deferred DB closes, temp-file cleanups, or OpenTelemetry flushes. Reserve `os.Exit` for a thin wrapper in `main()`.
- **Deferred `Close()` error loss on writes**: Ignoring `f.Close()` on a writable file can silently lose buffered data that fails to flush to disk; capture it with a named return (`defer func() { err = errors.Join(err, f.Close()) }()`).

## 🔍 Spot the Bug

Two bugs lurk in `checkErr` when `run()` returns a wrapped `*ValidationError`. Spot both:

::code-wrapper{language="go"}
```go
func checkErr(err error) {
	if err == io.EOF {
		return
	}
	var ve *ValidationError
	if errors.As(err, ve) {
		fmt.Println("bad field:", ve.Field)
	}
}
```
::

<details>
<summary>Answer</summary>

1. **`err == io.EOF` misses wrapped EOFs**: If `run()` wrapped `io.EOF` with `fmt.Errorf("stream: %w", io.EOF)`, `err == io.EOF` is `false`. Use `errors.Is(err, io.EOF)`.
2. **`errors.As(err, ve)` panics**: `ve` is a `nil` `*ValidationError`, not a pointer to the target variable. `errors.As` panics with `errors: target must be a non-nil pointer`. Pass `&ve` (or use `ve, ok := errors.AsType[*ValidationError](err)` in Go 1.26+):

::code-wrapper{language="go"}
```go
func checkErr(err error) {
	if errors.Is(err, io.EOF) {
		return
	}
	var ve *ValidationError
	if errors.As(err, &ve) {
		fmt.Println("bad field:", ve.Field)
	}
}
```
::

</details>

## 📚 What's Next

→ [16 — Goroutines](/go/16-goroutines) — G-M-P scheduling, 2 KB dynamic stacks, `WaitGroup.Go`, bounded worker pools, and leak detection.
