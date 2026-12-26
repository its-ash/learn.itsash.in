---
title: "16 — Goroutines"
description: "G-M-P scheduling model, stack growth, GOMAXPROCS, leak prevention, unbounded fan-out, preemption."
section: "Intermediate"
tags: ["goroutines"]
---

# 16 — Goroutines

OS threads start with 1–8 MB of fixed stack memory and require expensive kernel context switches, making "one thread per concurrent socket or sub-request" collapse at scale. A Go **goroutine** starts with just **2 KB** of dynamically resizable heap-backed stack and is multiplexed onto a small pool of OS threads in user space by Go's runtime scheduler. That makes launching 50,000 concurrent I/O tasks genuinely cheap — *provided* you treat every goroutine as an owned resource with a bounded concurrency limit and a guaranteed cancellation exit path.

**Practice goal** · Fan out concurrent work safely, wait for completion without races, and guarantee every spawned goroutine can exit.

## Quick prediction

What happens here, and why?

::code-wrapper{language="go"}
```go
func main() {
	go fmt.Println("done")
}
```
::

<details>
<summary>Check your reasoning</summary>

Usually prints **nothing**. `go` schedules the goroutine asynchronously and returns immediately; when `main()` returns, the Go runtime terminates the entire process immediately without waiting for background goroutines or running their `defer` blocks.

</details>

## Under the Hood — The G-M-P Scheduler

Go multiplexes user-space goroutines across OS threads using three runtime structs:

| Entity | Meaning | Role Under the Hood |
|---|---|---|
| **G** (Goroutine) | Your `go fn()` task | Starts at 2 KB stack (contiguous copying up to 1 GB); holds instruction/stack pointers |
| **M** (Machine) | Kernel OS thread | Executes code on a CPU core; parks when idle or blocked in a raw blocking syscall |
| **P** (Processor) | Logical execution slot (`GOMAXPROCS`) | Holds a lock-free local run queue of up to 256 runnable Gs + per-P memory cache (`mcache`) |

When a goroutine makes a network or timer call, Go's integrated **netpoller** (`epoll`/`kqueue`/`IOCP`) parks **only** the `G` while the `M` immediately grabs the next runnable `G` from its `P` — or **work-steals** half of another `P`'s queue if its own queue is empty. Since Go 1.14, the runtime also uses **asynchronous signal-based preemption** (~10 ms quantum) so tight CPU loops cannot starve sibling goroutines.

## Launching & Waiting — `WaitGroup` & `WaitGroup.Go` (Go 1.25+)

Never use `time.Sleep` to wait for goroutines. Use `sync.WaitGroup` — and on **Go 1.25+**, prefer `wg.Go(fn)` which handles `Add(1)` and `defer Done()` atomically for you so you can never misplace `Add`!

❌ **Naive (`wg.Add(1)` inside `go func()` races with `wg.Wait()`)**:

::code-wrapper{language="go"}
```go
var wg sync.WaitGroup
for _, u := range urls {
	go func() {
		wg.Add(1) // BUG: wg.Wait() can return before this goroutine even starts!
		defer wg.Done()
		fetch(u)
	}()
}
wg.Wait()
```
::

✅ **Pro Fix (Go 1.25+ `wg.Go`, or `wg.Add(1)` strictly *before* `go`)**:

::code-wrapper{language="go"}
```go
var wg sync.WaitGroup
for _, u := range urls {
	wg.Go(func() { // Go 1.25+: calls wg.Add(1) before spawn and defer wg.Done() inside
		fetch(u)
	})
}
wg.Wait()
```
::

*(On Go 1.22–1.24, call `wg.Add(1)` on the line **before** `go func() { defer wg.Done(); fetch(u) }()`.)*

## Goroutine Leaks — The Silent Memory Killer

The garbage collector **never** collects a blocked goroutine. If a goroutine blocks waiting to send or receive on a channel that nobody ever touches again, its 2 KB+ stack and every heap object it references stay pinned in RAM until OOM.

❌ **Naive (unbuffered channel leaks sender when caller times out early)**:

::code-wrapper{language="go"}
```go
func querySlow(ctx context.Context) (Result, error) {
	ch := make(chan Result) // unbuffered!
	go func() {
		ch <- runQuery() // LEAK: blocks forever if ctx expires first!
	}()
	select {
	case r := <-ch:
		return r, nil
	case <-ctx.Done():
		return Result{}, ctx.Err()
	}
}
```
::

✅ **Pro Fix (buffer size `1` + pass `ctx` down into the work)**:

::code-wrapper{language="go"}
```go
func querySlow(ctx context.Context) (Result, error) {
	ch := make(chan Result, 1) // buffer of 1 lets sender deposit and exit even if abandoned
	go func() {
		ch <- runQueryContext(ctx)
	}()
	select {
	case r := <-ch:
		return r, nil
	case <-ctx.Done():
		return Result{}, ctx.Err()
	}
}
```
::

**Why**: With `make(chan Result, 1)` and a context-aware query, even if `ctx.Done()` wins the `select` race, the worker goroutine finishes sending into the 1-slot buffer without a receiver and terminates cleanly.

## Unbounded Fan-Out vs Bounded Concurrency

Spawning one goroutine per item in an input slice (`for _, item := range millionItems { go handle(item) }`) won't crash the Go scheduler first — it will exhaust your **Postgres connection pool**, **OS file descriptors (`EMFILE`)**, or downstream API rate limits. Always bound concurrency with a fixed worker pool or `errgroup.SetLimit`:

::code-wrapper{language="go"}
```go
func processAll(ctx context.Context, urls []string) error {
	g, ctx := errgroup.WithContext(ctx)
	g.SetLimit(16) // at most 16 concurrent goroutines in flight!
	for _, u := range urls {
		g.Go(func() error {
			return fetchWithContext(ctx, u)
		})
	}
	return g.Wait() // cancels ctx on first error and waits for in-flight workers
}
```
::

## `GOMAXPROCS` & Containers

`runtime.GOMAXPROCS(0)` reports how many `P`s run Go code simultaneously. Starting in **Go 1.25**, the runtime natively reads Linux cgroup CPU quotas (e.g., a Kubernetes pod with `limits.cpu: "2"` on a 64-core node sets `GOMAXPROCS=2` automatically and adjusts dynamically). On older Go versions (≤ 1.24), import `go.uber.org/automaxprocs` so 64 `P`s don't thrash a 2-core container quota into CFS throttling latency spikes.

## 💡 Tips & Tricks

- **Ownership Rule**: Before typing `go`, answer two questions: **How will this goroutine know when to stop?** (`ctx.Done()` or closed input channel) and **Who waits for it to finish?** (`WaitGroup`, `errgroup`, or result channel).
- **Idiom**: Reach for `golang.org/x/sync/errgroup` (`errgroup.WithContext` + `g.SetLimit(N)`) whenever concurrent sub-tasks can fail or need concurrency caps.
- **Debug**: Expose `net/http/pprof` on an internal admin port and inspect `/debug/pprof/goroutine?debug=2` (or Go 1.27's `goroutineleak` profile) to spot thousands of goroutines parked at the same channel line.
- **Testing**: Add `goleak.VerifyTestMain(m)` (`go.uber.org/goleak`) in `TestMain` and run `go test -race ./...` in CI so leaked goroutines and unsynchronized memory writes fail builds immediately.

## ⚠️ Edge Cases & Gotchas

- **Loop variable capture across Go versions**: In **Go 1.22+**, `for _, u := range urls` creates a fresh `u` per iteration, making `go func() { fetch(u) }()` safe. In legacy modules with `go 1.21` or earlier in `go.mod`, all closures shared one variable and saw the final element unless you passed `u` as `go func(u string) { ... }(u)`.
- **Unrecovered panic in ANY goroutine kills the whole binary**: `recover()` only catches panics on the **same** goroutine stack. Wrap untrusted background handlers with a deferred `recover()`.
- **Stack growth invalidates raw stack addresses (handled by runtime)**: Because Go grows stacks by allocating a 2× buffer and copying the stack, pointers into stack variables are rewritten automatically by the runtime — which is why `cgo` pins memory and imposes ~10–20× higher call overhead than pure Go calls.
- **No goroutine-local storage (`ThreadLocal`)**: Go intentionally omits goroutine IDs so request state flows explicitly through `ctx context.Context` as the first parameter (`func Do(ctx context.Context, ...)`).

## 🔍 Spot the Bug

What happens when `search` returns early on the first fast replica response?

::code-wrapper{language="go"}
```go
func search(ctx context.Context, replicas []string) (string, error) {
	res := make(chan string)
	for _, addr := range replicas {
		go func() {
			res <- queryReplica(ctx, addr)
		}()
	}
	select {
	case first := <-res:
		return first, nil
	case <-ctx.Done():
		return "", ctx.Err()
	}
}
```
::

<details>
<summary>Answer</summary>

**Permanent goroutine leak!**

If `len(replicas)` is 3, `search` launches 3 goroutines sending into an **unbuffered** channel `res`, then reads **at most once** (or **zero** times if `ctx.Done()` fires first) and returns. The remaining 2–3 goroutines block forever on `res <- ...` because no receiver will ever read from `res` again!

Fix: buffer `res` to `len(replicas)` (and cancel sibling requests via a derived context so slow replicas stop working once the winner arrives):

::code-wrapper{language="go"}
```go
func search(ctx context.Context, replicas []string) (string, error) {
	ctx, cancel := context.WithCancel(ctx)
	defer cancel()
	res := make(chan string, len(replicas)) // every worker can send without blocking
	for _, addr := range replicas {
		go func() { res <- queryReplica(ctx, addr) }()
	}
	select {
	case first := <-res:
		return first, nil
	case <-ctx.Done():
		return "", ctx.Err()
	}
}
```
::

</details>

## 📚 What's Next

→ [17 — Channels](/go/17-channels) — `hchan` memory mechanics, channel state rules, directional signatures, `chan struct{}` broadcast signals, and nil-channel `select` gating.
