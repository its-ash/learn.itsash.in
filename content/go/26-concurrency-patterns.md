---
title: "26 — Concurrency Patterns"
description: "Worker pool, pipeline, fan-out/fan-in, `errgroup`, semaphore, generator, graceful shutdown."
section: "Advanced"
tags: ["concurrency", "patterns"]
---

# 26 — Concurrency Patterns

Spawning a goroutine costs ~2 KB of stack, which makes concurrency feel free—until an incoming traffic spike launches 500,000 unbounded goroutines, starves your database connection pool, and OOM-kills the service. Production Go concurrency is the art of **structured lifecycles and backpressure**: every goroutine must have an explicit owner, a concurrency cap, and a guaranteed exit path when a downstream consumer cancels or fails.

**Practice goal** · Stop an upstream producer cleanly the moment a downstream consumer exits early, with zero leaked goroutines.

## Quick prediction

What happens here, and why?

::code-wrapper{language="go"}
```go
jobs := make(chan int, 1); jobs <- 1; close(jobs); fmt.Println(<-jobs, <-jobs)
```
::

<details>
<summary>Check your reasoning</summary>

Prints `1 0`. Closing a buffered channel does **not** discard queued items: the first receive drains `1`, and every subsequent receive on the closed, empty channel immediately returns the element type's zero value (`0`, with `ok == false`).

</details>

## Choosing the Right Pattern

| Situation | Idiomatic Pattern | Why |
| :--- | :--- | :--- |
| Batch of $N$ tasks, fail fast on first error | `errgroup.WithContext` + `g.SetLimit(k)` | Bounds active goroutines, cancels siblings on error, returns first `err`. |
| Long-lived stream of jobs with fixed workers | Worker Pool (`chan Job` + `WaitGroup.Go`) | Reuses $K$ workers and exerts backpressure via channel capacity. |
| Multi-stage stream transform (parse → enrich → write) | Channel Pipeline (`<-chan T`) | Decouples stage speeds; each producer owns and closes its output channel. |
| Throttle dynamic callers (e.g., inside HTTP handlers) | Weighted Semaphore or `chan struct{}` | Caps in-flight downstream calls without reshaping code into job structs. |

## Bounded Parallelism — Unbounded Fan-Out vs `errgroup`

### ❌ Naive Unbounded Goroutine Loop

::code-wrapper{language="go"}
```go
for _, url := range millionURLs {
	go fetch(url) // ❌ 1M goroutines at once: FD exhaustion + OOM + lost errors!
}
```
::

### ✅ Pro Bounded `errgroup` (`golang.org/x/sync/errgroup`)

`errgroup.WithContext` pairs a concurrency limit (`SetLimit`) with automatic sibling cancellation the instant any task returns a non-nil error:

::code-wrapper{language="go"}
```go
func fetchAll(ctx context.Context, urls []string) ([][]byte, error) {
	g, ctx := errgroup.WithContext(ctx)
	g.SetLimit(16) // at most 16 concurrent fetches; g.Go blocks when full
	out := make([][]byte, len(urls))
	for i, u := range urls {
		g.Go(func() error {
			b, err := fetch(ctx, u)
			out[i] = b // race-free: each goroutine owns a distinct slice index i
			return err // non-nil cancels ctx for all sibling tasks
		})
	}
	return out, g.Wait()
}
```
::

**Why**: Writing to pre-allocated `out[i]` avoids mutexes or result channels altogether (distinct memory locations per index), and `g.SetLimit(16)` provides natural backpressure before spawning goroutines.

## Worker Pool — Streaming Jobs with `WaitGroup.Go`

When jobs arrive continuously over a channel rather than a slice of known size, spin up $K$ fixed workers and close the `results` channel once all workers exit (using Go 1.25's `wg.Go` to eliminate `Add(1)`/`defer Done()` mismatches):

::code-wrapper{language="go"}
```go
func runPool(ctx context.Context, workers int, jobs <-chan Job) <-chan Result {
	out := make(chan Result, workers)
	var wg sync.WaitGroup
	for range workers {
		wg.Go(func() {
			for j := range jobs {
				select {
				case out <- process(ctx, j):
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

## Cancellable Generators & Pipelines

Every pipeline stage follows two iron rules: **the producer closes its own output channel**, and **every blocking send selects on `<-ctx.Done()`**.

### ❌ Leaky Generator (Hangs When Consumer Stops Early)

::code-wrapper{language="go"}
```go
func naturals() <-chan int {
	out := make(chan int)
	go func() {
		for i := 0; ; i++ { out <- i } // ❌ blocks forever once caller stops reading!
	}()
	return out
}
```
::

### ✅ Context-Aware Pipeline Stage

::code-wrapper{language="go"}
```go
func mapStage(ctx context.Context, in <-chan int, fn func(int) int) <-chan int {
	out := make(chan int)
	go func() {
		defer close(out)
		for v := range in {
			select {
			case out <- fn(v):
			case <-ctx.Done():
				return // unblocks and exits cleanly if downstream cancels!
			}
		}
	}()
	return out
}
```
::

**Why**: If a downstream consumer finds its first match and calls `cancel()`, `<-ctx.Done()` immediately unblocks every upstream `out <-` send, tearing down the entire pipeline in reverse without stranding goroutines.

## Fan-In & Lightweight Semaphores

To merge $N$ concurrent channels into one stream (**fan-in**), forward each channel in a `wg.Go` task and close `merged` after `wg.Wait()`:

::code-wrapper{language="go"}
```go
func merge[T any](ctx context.Context, chans ...<-chan T) <-chan T {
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

When you just need to throttle concurrent calls inside independent HTTP handlers without stdlib dependencies, a buffered `chan struct{}` acts as a zero-dependency counting semaphore:

::code-wrapper{language="go"}
```go
select {
case sem <- struct{}{}: // acquire slot (capacity = max concurrency)
	defer func() { <-sem }()
	return callDownstream(ctx)
case <-ctx.Done():
	return ctx.Err()
}
```
::

## Graceful Shutdown with `signal.NotifyContext`

Tie OS termination signals (`SIGINT`, `SIGTERM`) directly into your root `context.Context` so every worker pool, pipeline, and server drains cleanly:

::code-wrapper{language="go"}
```go
func main() {
	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM)
	defer stop()

	if err := runWorkerService(ctx); err != nil && !errors.Is(err, context.Canceled) {
		log.Fatal(err)
	}
}
```
::

## 💡 Tips & Tricks

- **Idiom**: Only the **sender** (or a coordinator `wg.Wait()` goroutine after all senders exit) should `close(ch)` — closing from a receiver risks panicking an active sender (`send on closed channel`).
- **Clarity**: Prefer `errgroup.WithContext` + `g.SetLimit(n)` over hand-rolling `WaitGroup` + `chan error` + mutexes whenever processing a bounded slice of tasks.
- **Performance**: Pre-allocate a result slice (`make([]R, len(inputs))`) and write to `results[i]` by index instead of funneling fixed-count results through a channel or mutex.
- **Debug**: Enable `pprof` goroutine profiles (or Go 1.27's `goroutineleak` profile / `uber-go/goleak` in tests) to catch stranded pipeline stages automatically in CI.

## ⚠️ Edge Cases & Gotchas

- **Unbuffered Error Channels Leak Siblings**: Launching $N$ goroutines that write to `errCh := make(chan error)` (unbuffered) when the caller only reads `<-errCh` once strands the remaining $N-1$ failing goroutines forever! Always buffer `make(chan error, N)` or use `errgroup`.
- **Unfair `select` Under Saturation**: When both `jobs` and `ctx.Done()` are ready simultaneously, `select` chooses pseudo-randomly—a worker might process one extra buffered job after cancellation unless you check `if ctx.Err() != nil` first.
- **Deadlock When Waiting Before Draining**: Calling `wg.Wait()` on the main goroutine *before* ranging over an unbuffered `results` channel deadlocks as soon as workers block trying to send their first result. Put `wg.Wait(); close(results)` in its own goroutine.
- **Pre-Go 1.22 Loop Variable Capture**: In Go 1.22+, `for i, v := range s` creates fresh variables per iteration; in older Go versions (`go 1.21` or earlier in `go.mod`), closures shared one `v` variable unless shadowed (`v := v`).

## 🔍 Spot the Bug

What happens when **all 3** `fetch` calls fail at the same time in this function?

::code-wrapper{language="go"}
```go
func firstError(ctx context.Context, urls [3]string) error {
	errCh := make(chan error)
	for _, u := range urls {
		go func() {
			if err := fetch(ctx, u); err != nil {
				errCh <- err
			}
		}()
	}
	return <-errCh
}
```
::

<details>
<summary>Answer</summary>

**Two goroutines leak permanently (and if all 3 succeed, `firstError` deadlocks forever!).**

1. `errCh` is **unbuffered** (`make(chan error)`). The first failing goroutine pairs with `return <-errCh`, and `firstError` returns immediately. Nobody ever reads from `errCh` again, so the other 2 failing goroutines block on `errCh <- err` for the entire lifetime of the process!
2. Worse, if all 3 `fetch` calls return `nil`, nothing is sent or closed on `errCh`, so `return <-errCh` blocks forever.

**Pro fix**: Use `errgroup.WithContext(ctx)` (or buffer `make(chan error, len(urls))` paired with a `WaitGroup` that closes `errCh`).

</details>

## 📚 What's Next

→ [27 — Profiling & Performance](/go/27-profiling-and-performance) — `pprof` flame graphs, compiler escape analysis, zero-allocation hot paths, and `sync.Pool`.
