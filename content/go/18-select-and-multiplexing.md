---
title: "18 — Select & Multiplexing"
description: "`time.After` leak, fan-in/fan-out, priority selects, for-select loops, nil-channel state machines."
section: "Advanced"
tags: ["select", "multiplexing"]
---

# 18 — Select & Multiplexing

`select` is Go's concurrent switchboard: it watches multiple channel operations at once and fires whichever branch becomes ready first. In real services, every worker pool, timeout boundary, and graceful shutdown relies on `select` to juggle incoming work against cancellation signals without burning CPU. Under the hood, the runtime shuffles case order pseudo-randomly, polls every non-nil channel, and parks the goroutine across all wait queues simultaneously if none can proceed.

**Practice goal** · Disable one select branch dynamically using a `nil` channel.

## Quick prediction

What happens here, and why?

::code-wrapper{language="go"}
```go
select { case <-time.After(time.Second): fmt.Print(1); default: fmt.Print(2) }
```
::

<details>
<summary>Check your reasoning</summary>

Prints `2` immediately. Because the 1-second timer is not ready on the first poll, the `default` branch makes the `select` non-blocking and executes right away.

</details>

## Select Mechanics & State Table

When a goroutine enters `select`, the Go runtime (`runtime.selectgo`) evaluates all channel expressions and right-hand send payloads top-to-bottom once, then decides which case runs:

| Condition | Runtime Behavior |
|---|---|
| Multiple cases ready | Picks **one uniformly at random** to prevent order-based starvation |
| Zero cases ready, no `default` | Parks the goroutine until any case becomes ready |
| Zero cases ready, `default` present | Runs `default` immediately without blocking |
| Case channel is `nil` | Ignored completely (never ready) |
| `select {}` (empty) | Parks forever (deadlocks if all goroutines are parked) |

### Nil-Channel State Machine

Setting a local channel variable to `nil` turns off its `select` branch cleanly without extra boolean flags:

::code-wrapper{language="go"}
```go
for a != nil || b != nil {
	select {
	case v, ok := <-a:
		if !ok { a = nil; continue } // disable branch once closed
		fmt.Println("a:", v)
	case v, ok := <-b:
		if !ok { b = nil; continue }
		fmt.Println("b:", v)
	}
}
```
::

Why this works: reading from a closed channel returns `(zero, false)` immediately forever, which would cause a busy-spin; assigning `a = nil` disables that case so `select` waits solely on `b`.

## Timeouts & The `time.After` Leak

**❌ Naive Beginner Loop**

::code-wrapper{language="go"}
```go
for {
	select {
	case v := <-input:
		process(v)
	case <-time.After(2 * time.Second): // allocates a new timer every message!
		return ErrIdleTimeout
	}
}
```
::

**✅ Pro Fix**

::code-wrapper{language="go"}
```go
timer := time.NewTimer(2 * time.Second)
defer timer.Stop()
for {
	timer.Reset(2 * time.Second)
	select {
	case v := <-input:
		process(v)
	case <-timer.C:
		return ErrIdleTimeout
	}
}
```
::

**Why**: Prior to Go 1.23, uncollected `time.After` timers stayed pinned in the runtime timer heap until they expired; even in Go 1.23+ where unreferenced timers can be garbage-collected, allocating a fresh timer + channel on every hot-loop message creates unnecessary GC pressure compared to `timer.Reset`.

## The `for-select` Loop & The `break` Trap

Every long-running goroutine needs an exit path via `<-ctx.Done()`, including on blocked sends. Watch out for unscoped `break`:

**❌ Naive `break` (Stays in the Loop!)**

::code-wrapper{language="go"}
```go
for {
	select {
	case <-ctx.Done():
		break // only exits select, NOT the for loop!
	case v := <-ch:
		process(v)
	}
}
```
::

**✅ Pro Fix (`return` or Labeled `break`)**

::code-wrapper{language="go"}
```go
loop:
for {
	select {
	case <-ctx.Done():
		break loop // exits the outer for loop cleanly
	case v, ok := <-ch:
		if !ok { return }
		select {
		case out <- transform(v):
		case <-ctx.Done():
			return
		}
	}
}
```
::

**Why**: In Go, an unlabeled `break` terminates the innermost `for`, `switch`, or `select` — so inside `select`, it jumps right back to the next `for` iteration.

## Fan-In & Fan-Out Multiplexing

**Fan-In** merges $N$ input streams into one output channel, closing the output only after every forwarder exits (using Go 1.25+ `wg.Go`):

::code-wrapper{language="go"}
```go
func fanIn[T any](ctx context.Context, chans ...<-chan T) <-chan T {
	out := make(chan T)
	var wg sync.WaitGroup
	for _, ch := range chans {
		wg.Go(func() {
			for v := range ch {
				select {
				case out <- v:
				case <-ctx.Done():
					return
				}
			}
		})
	}
	go func() { wg.Wait(); close(out) }()
	return out
}
```
::

**Fan-Out** distributes one job stream across a bounded pool of `workers` goroutines so backpressure propagates naturally when `jobs` fills up:

::code-wrapper{language="go"}
```go
func fanOut(ctx context.Context, jobs <-chan Job, workers int) <-chan Result {
	res := make(chan Result)
	var wg sync.WaitGroup
	for range workers {
		wg.Go(func() {
			for j := range jobs {
				select {
				case res <- run(ctx, j):
				case <-ctx.Done():
					return
				}
			}
		})
	}
	go func() { wg.Wait(); close(res) }()
	return res
}
```
::

## Priority Select & Non-Blocking Drops

Because `select` picks ready cases uniformly at random, enforce priority by checking the high-priority channel in a non-blocking `select` first:

::code-wrapper{language="go"}
```go
for {
	select {
	case msg := <-high:
		handle(msg)
		continue
	default:
	}
	select {
	case msg := <-high:
		handle(msg)
	case msg := <-low:
		handle(msg)
	}
}
```
::

For telemetry or metrics where shedding load beats stalling request handlers, pair a buffered channel with `default`:

::code-wrapper{language="go"}
```go
select {
case metricsCh <- event:
default:
	droppedEvents.Add(1) // queue full — shed immediately
}
```
::

## 💡 Tips & Tricks

- **Idiom**: Always guard both receives and sends with `case <-ctx.Done():` inside pipelines — an unguarded `out <- val` leaks the goroutine forever if downstream stops reading.
- **Performance**: Reuse a single `time.NewTimer` with `timer.Reset(d)` inside hot `for-select` loops instead of allocating `time.After(d)` on every iteration.
- **Idiom**: Set closed input channels to `nil` when merging fixed channels (`ch1 = nil`) to disable exhausted branches without spawning extra goroutines.
- **Safety**: Use `signal.NotifyContext(ctx, syscall.SIGINT, syscall.SIGTERM)` in `main` so OS shutdown signals automatically close `<-ctx.Done()` across every `select` loop.
- **Debug**: Never place an empty `default:` inside an unthrottled `for { select { ... } }` loop — it turns a parking wait into a 100% CPU busy-spin.

## ⚠️ Edge Cases & Gotchas

- **Gotcha (`break` scope)**: `break` inside `select` only breaks out of `select`, never the enclosing `for` loop. Use `return` or `break label`.
- **Gotcha (Expression evaluation order)**: In `select { case out <- slowCompute(): ... }`, `slowCompute()` runs *before* `select` checks whether `out` can accept a send! Compute values only when ready, or guard with a two-step state variable.

::code-wrapper{language="go"}
```go
select {
case out <- expensiveCall(): // expensiveCall() ALWAYS runs even if default fires!
default:
}
```
::

- **Gotcha (Closed-channel spin)**: A closed channel is *always* ready and yields `(zero, false)`. Forgetting the `, ok` check in a `for-select` spins at millions of iterations per second processing zero values.
- **Gotcha (Send on closed channel)**: `select` does **not** catch panics from sending to a closed channel — even if `default` or another case is also ready, picking the closed send panics immediately.
- **Gotcha (Priority starvation)**: In the nested priority `select` pattern, a continuously flooded `high` channel starves `low` completely. Cap consecutive high-priority drains if fairness is required.

## 🔍 Spot the Bug

Why does this worker suddenly peg one CPU core at 100% as soon as the producer closes `jobs`?

::code-wrapper{language="go"}
```go
func worker(ctx context.Context, jobs <-chan int) {
	for {
		select {
		case j := <-jobs:
			fmt.Println("job:", j)
		case <-ctx.Done():
			return
		}
	}
}
```
::

<details>
<summary>Answer</summary>

When `jobs` is closed, `<-jobs` never blocks again — it immediately returns the zero value `0` on every iteration, spamming `"job: 0"` in an infinite tight loop!

Always check `, ok` when receiving inside a `for-select` loop (or set `jobs = nil` if waiting on other channels):

::code-wrapper{language="go"}
```go
case j, ok := <-jobs:
	if !ok {
		return // channel closed — exit cleanly
	}
	fmt.Println("job:", j)
```
::

</details>

## 📚 What's Next

→ [19 — sync Package](/go/19-sync-package) — `Mutex`, `RWMutex`, `WaitGroup`, `Once`, `Cond`, `Pool`, and `Map` — low-level memory synchronization primitives.
