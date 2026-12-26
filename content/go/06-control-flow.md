---
title: "06 — Control Flow"
description: "`if`-init scoping, `range` internals, switch dispatch, labeled breaks, Go 1.22 loop scoping fix."
section: "Intermediate"
tags: ["control", "flow"]
---

# 06 — Control Flow

Go strips control flow down to five keywords (`if`, `for`, `switch`, `select`, `goto`) so every branch and loop maps predictably to machine instructions and goroutine schedules. In production services, subtle mistakes in loop variable capture, `range` snapshots, or non-blocking `select` statements cause silent data races and 100% CPU busy-spins. A seasoned Go engineer pictures every `if` block as a tight lexical scope, every `range` header as a one-time expression evaluation, and every `select` as a scheduler park-or-poll decision.

**Practice goal** · Capture the loop index in a deferred call.

## Quick prediction

What happens here, and why?

::code-wrapper{language="go"}
```go
for i := 0; i < 3; i++ { defer fmt.Print(i) }
```
::

<details>
<summary>Check your reasoning</summary>

Prints `210` on function exit. `defer` evaluates its arguments (`i`) immediately when the `defer` statement executes, then pushes each call onto a LIFO (last-in, first-out) stack.

</details>

## `if` — Init Statement and Lexical Scoping

An `if` statement accepts an optional initialization clause (`if init; condition`) whose variables live strictly inside the `if`/`else` chain.

❌ **Naive (Leaking temporary error variables into outer scope)**:

::code-wrapper{language="go"}
```go
err := doWork()
if err != nil {
	return err
}
// err remains in scope for the rest of the function
```
::

✅ **Pro Fix (Tight block-scoped `if`-init)**:

::code-wrapper{language="go"}
```go
if user, err := fetchUser(id); err != nil {
	return err
} else {
	process(user) // user and err exist only in this if/else chain
}
```
::

**Why**: Scoping `err` and temporary values to the `if` block prevents accidental reuse or variable shadowing later in the function.

### Mandatory Same-Line Braces

Go's lexer uses Automatic Semicolon Insertion (ASI), inserting a `;` at the end of a line after identifiers, literals, or closing parentheses. Putting `{` on a new line turns `if x > 0` into `if x > 0;`, causing an immediate syntax error.

::code-wrapper{language="go"}
```go
if x > 0 { return } // ✅ braces are mandatory, even for one-liners
```
::

## `for` — One Loop Keyword, Four Shapes

Go has no `while` or `do-while`; `for` handles every iteration pattern.

| Form | Syntax | Common Use Case |
| :--- | :--- | :--- |
| **C-style** | `for i := 0; i < n; i++ { ... }` | Custom step sizes or backward iteration |
| **Condition-only** | `for n > 0 { n-- }` | Replaces `while` loops |
| **Infinite** | `for { if done { break } }` | Server accept loops and worker event loops |
| **Range** | `for k, v := range src { ... }` | Slices, arrays, strings, maps, channels, integers (`1.22+`) |

::code-wrapper{language="go"}
```go
for i := range 5 { fmt.Print(i) }        // Go 1.22+: 01234
for pos, r := range "café" { _, _ = pos, r } // UTF-8 byte offset + rune
for msg := range inboxCh { handle(msg) } // reads until inboxCh is closed
```
::

### `range` Internals & Snapshot Semantics

`range` evaluates its target expression **once** before iteration starts. What happens next depends on the underlying type:

| Target Type | What `range` Yields | Under-the-Hood Behavior |
| :--- | :--- | :--- |
| **Slice / Array** | `(index, elementCopy)` | Captures initial `len`; appending inside the loop will not extend iteration. Note: `[N]T` copies the whole array unless you range over `&arr`. |
| **String** | `(byteOffset, rune)` | Decodes UTF-8 lazily; `byteOffset` jumps by 1–4 bytes per code point (invalid bytes yield `U+FFFD`). |
| **Map** | `(key, value)` | Randomizes starting bucket and offset on every run to prevent order coupling. |
| **Channel** | `element` | Blocks on receive until a value arrives or the channel is closed. |
| **Integer (`1.22+`)** | `0` to `n-1` | Desugars to `for i := 0; i < n; i++`; panics if `n < 0`. |

Because `range` copies each element into the value variable, mutating `v` never mutates the slice:

❌ **Naive (Mutating the copied range value)**:

::code-wrapper{language="go"}
```go
for _, acc := range accounts {
	acc.Balance += 100 // mutates local copy; slice element is unchanged!
}
```
::

✅ **Pro Fix (Mutate by index)**:

::code-wrapper{language="go"}
```go
for i := range accounts {
	accounts[i].Balance += 100 // mutates the element in place, zero struct copy
}
```
::

**Why**: `for _, v := range s` copies `s[i]` by value into `v` on each step; indexing `s[i]` addresses the backing array directly.

### Ordered Map Iteration

Because map `range` order is intentionally randomized by the runtime, sort keys explicitly whenever deterministic output matters:

::code-wrapper{language="go"}
```go
keys := slices.Sorted(maps.Keys(scores)) // Go 1.23+ stdlib iterators
for _, k := range keys {
	fmt.Println(k, scores[k])
}
```
::

### Go 1.22 Loop Variable Scoping

Before Go 1.22, `for` allocated a **single** variable for the entire loop and overwrote it each step, causing closures and goroutines to observe the final value. Starting in `go 1.22` (controlled by the `go` version line in `go.mod`), each iteration creates a fresh variable:

::code-wrapper{language="go"}
```go
var wg sync.WaitGroup
for i := range 3 {
	wg.Go(func() { fmt.Println(i) }) // Go 1.22+: each closure captures a distinct i
}
wg.Wait()
```
::

## `switch` & Type Switches

Go `switch` cases **do not fall through** by default—no `break` required. Cases can match comma-separated values or arbitrary boolean expressions.

::code-wrapper{language="go"}
```go
switch code := fetchStatus(); { // init statement + expressionless switch
case code >= 500:
	return ErrServer
case code == 404, code == 410:
	return ErrNotFound
default:
	return nil
}
```
::

If you explicitly write `fallthrough`, Go jumps **unconditionally** into the next case body without evaluating that next case's condition.

### Type Switch — Interface Dispatch

A type switch inspects an interface value's dynamic runtime type and binds a strongly typed variable per branch:

::code-wrapper{language="go"}
```go
func describe(v any) string {
	switch x := v.(type) {
	case nil:
		return "nil"
	case int, int64:
		return fmt.Sprintf("int: %v", x) // multi-type case keeps x as any
	case error:
		return x.Error()                 // single-type case narrows x to error
	default:
		return fmt.Sprintf("other: %T", x)
	}
}
```
::

### State Machine Dispatch with Tuple `switch`

Instead of deeply nested `switch` blocks, match `(State, Event)` struct literals directly for clean, table-like state transitions:

::code-wrapper{language="go"}
```go
type transitionKey struct{ s State; e Event }

func nextState(s State, e Event) (State, error) {
	switch (transitionKey{s, e}) {
	case transitionKey{StateIdle, EventConnect}:
		return StateConnecting, nil
	case transitionKey{StateConnecting, EventConnected}:
		return StateConnected, nil
	default:
		return s, fmt.Errorf("invalid transition: state=%d event=%d", s, e)
	}
}
```
::

## Labeled `break` / `continue` & `select`

An unlabeled `break` inside a `switch` or `select` exits **only** that `switch`/`select`, leaving an enclosing `for` loop running forever!

❌ **Naive (`break` trapped inside `select`)**:

::code-wrapper{language="go"}
```go
for {
	select {
	case <-ctx.Done():
		break // BUG: exits select, immediately loops again!
	case job := <-jobs:
		run(job)
	}
}
```
::

✅ **Pro Fix (`return` directly or use a labeled `break`)**:

::code-wrapper{language="go"}
```go
loop:
	for {
		select {
		case <-ctx.Done():
			break loop // exits the outer for loop cleanly
		case job := <-jobs:
			run(job)
		}
	}
```
::

**Why**: In Go's grammar, `break` targets the innermost `for`, `switch`, or `select`; adding a label explicitly binds `break` (or `continue` in nested matrix loops) to the outer `for`.

### `select` Fairness & The `default` Spin Trap

When multiple `select` cases are ready simultaneously, Go's runtime picks one via pseudo-random uniform selection to prevent starvation. Adding a `default` branch makes `select` non-blocking—if placed inside an unthrottled `for` loop, it spins a CPU core at 100%.

### `goto` Restrictions

Idiomatic Go almost never uses `goto` (aside from generated parsers or centralized low-level cleanup). The compiler forbids jumping over variable declarations or jumping into an inner block, preventing uninitialized stack state.

## 💡 Tips & Tricks

- **Idiom**: Use `if err := fn(); err != nil` to keep error variables tightly scoped to the check that handles them.
- **Idiom**: Prefer `for i := range n` (Go 1.22+) over three-clause C loops for simple `0..n-1` counts—it eliminates off-by-one boundary typos.
- **Performance**: When iterating over slices of large structs (>64 bytes), use index-only `for i := range items` and read `items[i]` to avoid copying the entire struct on every iteration.
- **Idiom**: Use `slices.Sorted(maps.Keys(m))` (Go 1.23+) whenever map output feeds logs, tests, or hashes that require deterministic ordering.
- **Safety**: Prefer `return` over `break` when exiting a worker `for { select { ... } }` loop, or attach an explicit `loop:` label so maintenance refactors never trap `break` inside `select`.

## ⚠️ Edge Cases & Gotchas

- **Trap (`range` over value array copies the array)**: `for _, v := range bigArray` copies the entire `[N]T` array before looping! Fix: range over a pointer or slice (`for _, v := range &bigArray` or `bigArray[:]`).
- **Trap (`default` inside `for-select` burns 100% CPU)**: A `for { select { case v := <-ch: ... default: } }` loop never parks the goroutine when `ch` is empty. Fix: omit `default` so the scheduler parks the goroutine until a channel is ready.
- **Trap (`time.After` inside a loop leaks timers pre-1.23)**: Calling `case <-time.After(time.Second):` on high-throughput loop turns allocates a new timer every iteration. Fix: reuse a `time.NewTimer` with `Reset`, or use `context.WithTimeout` outside the loop.
- **Trap (String `range` yields byte offsets, not character counts)**: In `for i, r := range "a€b"`, `i` takes values `0`, `1`, `4` (since `€` is 3 UTF-8 bytes), not `0`, `1`, `2`.
- **Trap (`fallthrough` ignores the next case condition)**: `fallthrough` executes the next branch body unconditionally, even if that branch's condition is false.
- **Trap (Negative integer `range` panics)**: `n := -1; for range n {}` compiles if `n` is a runtime variable, then panics with `runtime error: range clause: negative range value`. Always guard computed bounds with `if n > 0`.
- **Trap (`go.mod` controls loop variable semantics)**: A module declaring `go 1.21` in `go.mod` still uses shared-variable loop semantics even when compiled with a Go 1.26+ toolchain!

## 🔍 Spot the Bug

What happens when `cancel()` is called on this worker?

::code-wrapper{language="go"}
```go
func worker(ctx context.Context, jobs <-chan int) int {
	processed := 0
	for {
		select {
		case <-ctx.Done():
			break
		case <-jobs:
			processed++
		}
	}
	return processed
}
```
::

<details>
<summary>Answer</summary>

`worker` hangs in an **infinite busy-spin** at 100% CPU and never returns `processed`!

Once `ctx` is canceled, `ctx.Done()` is closed (so `<-ctx.Done()` is always immediately ready). However, the unlabeled `break` only exits the `select` statement, not the enclosing `for` loop. On every turn, the `for` loop re-enters `select`, reads the closed `ctx.Done()` channel without blocking, breaks out of `select`, and repeats forever.

**Fix**: Return `processed` directly (`return processed`), or label the outer loop (`loop: for { ... break loop }`).

</details>

## 📚 What's Next

→ [07 — Arrays, Slices & Strings](/go/07-arrays-slices-and-strings) — slice header mechanics, `append` growth strategy, aliasing traps, and zero-allocation string patterns.
