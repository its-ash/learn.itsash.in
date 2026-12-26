---
title: "17 — Channels"
description: "Channel semantics table, close rules, directional channels, nil channel patterns, `chan struct{}` signals."
section: "Advanced"
tags: ["channels"]
---

# 17 — Channels

Go's concurrency proverb — *"Don't communicate by sharing memory; share memory by communicating"* — comes alive through **channels**: typed, goroutine-safe conduits that combine data transfer with synchronization. Under the hood, `make(chan T, cap)` allocates a heap `runtime.hchan` struct (~96 bytes) containing a mutex, an optional circular ring buffer, and two wait queues (`sendq` and `recvq`) of parked goroutines (`sudog`). When a sender meets an already-waiting receiver, the runtime copies the value **directly from one goroutine's stack into the other's** without even touching the ring buffer!

**Practice goal** · Master every send/receive/close state transition, enforce ownership with directional channel types, and distinguish buffered zero values from a closed channel.

## Quick prediction

What happens here, and why?

::code-wrapper{language="go"}
```go
ch := make(chan int, 1)
ch <- 0
close(ch)
v1, ok1 := <-ch
v2, ok2 := <-ch
fmt.Println(v1, ok1, "|", v2, ok2)
```
::

<details>
<summary>Check your reasoning</summary>

Prints `0 true | 0 false`. Closing a channel does **not** discard buffered items: `v1` receives the real buffered `0` (`ok1 == true`), and only once the buffer is drained does `v2` return the type's zero value with `ok2 == false`.

</details>

## The Channel State Matrix (Memorize This!)

Every channel bug in production comes down to forgetting how **nil**, **open**, and **closed** channels behave under send, receive, and `close`:

| Operation | `nil` Channel (`var ch chan T`) | Open Channel | Closed Channel |
|---|---|---|---|
| **Send** (`ch <- v`) | **Blocks forever** | Sends into buffer or blocks until receiver arrives | **PANICS** (`send on closed channel`) |
| **Receive** (`v, ok := <-ch`) | **Blocks forever** | Pops FIFO value (`ok=true`) or blocks until sender arrives | Drains remaining buffer (`ok=true`), then returns `(zero, false)` immediately forever |
| **Close** (`close(ch)`) | **PANICS** (`close of nil channel`) | Marks closed & wakes **all** waiting receivers | **PANICS** (`close of closed channel`) |

Unbuffered channels (`make(chan T)`) guarantee a **synchronous rendezvous**: the send completes *happens-before* the receive returns (or simultaneous handoff), meaning the sender knows a receiver actually took the item. Buffered channels (`make(chan T, N)`) decouple bursty producers from steady consumers up to `N` items before back-pressure kicks in.

## Closing Ownership & Directional Signatures

Because sending to a closed channel **panics**, Go enforces one golden ownership rule: **only the sender (or a coordinator waiting on all senders) ever closes a channel — never a receiver.** Encode that contract in function signatures using directional types (`chan<- T` send-only, `<-chan T` receive-only):

::code-wrapper{language="go"}
```go
func generate(nums ...int) <-chan int {
	out := make(chan int, len(nums))
	for _, n := range nums {
		out <- n
	}
	close(out) // safe: sole producer owns and closes out
	return out // caller receives <-chan int; compiler forbids close(out) or out <- x!
}
```
::

When **multiple** worker goroutines send into one shared output channel, none of the workers may call `close(out)` individually. Spawn one coordinator goroutine that closes `out` after `wg.Wait()` returns:

::code-wrapper{language="go"}
```go
func fanInWorkers(jobs []int) <-chan int {
	out := make(chan int)
	var wg sync.WaitGroup
	for _, j := range jobs {
		wg.Go(func() { out <- j * 2 }) // Go 1.25+ WaitGroup.Go
	}
	go func() {
		wg.Wait()
		close(out) // safe: every send has completed before close!
	}()
	return out
}
```
::

## Zero-Byte Broadcast Signals — `chan struct{}`

Sending one value (`done <- struct{}{}`) wakes **at most one** waiting goroutine. Calling `close(done)` on a `chan struct{}` unblocks **every** goroutine waiting on `<-done` simultaneously — with zero byte payload allocation (`unsafe.Sizeof(struct{}{}) == 0`):

::code-wrapper{language="go"}
```go
done := make(chan struct{})
for id := range 3 {
	go func() {
		<-done // blocks until close(done)
		fmt.Println("stopping worker", id)
	}()
}
close(done) // broadcasts shutdown to ALL 3 workers at once
```
::

*(In request pipelines, `ctx, cancel := context.WithCancel(parent)` uses this exact `close(chan struct{})` mechanism inside `ctx.Done()`.)*

## Nil Channels in `select` — Dynamic Case Gating

Why does receiving or sending on a `nil` channel block forever instead of panicking? So you can **turn `select` branches on and off at runtime** by toggling a channel variable between a real channel and `nil`!

❌ **Naive (reading a closed channel inside a `select` loop spins at 100% CPU!)**:

::code-wrapper{language="go"}
```go
for {
	select {
	case v := <-a: // BUG: once `a` closes, this fires immediately with 0 forever!
		process(v)
	case v := <-b:
		process(v)
	}
}
```
::

✅ **Pro Fix (check `ok` and set drained channel variable to `nil` to disable it)**:

::code-wrapper{language="go"}
```go
for a != nil || b != nil {
	select {
	case v, ok := <-a:
		if !ok { a = nil; continue } // nil disables `case <-a` cleanly!
		process(v)
	case v, ok := <-b:
		if !ok { b = nil; continue }
		process(v)
	}
}
```
::

**Why**: A closed channel is **always ready** in `select` (returning `(zero, false)` in a hot infinite loop), whereas a `nil` channel is **never ready** and cleanly drops out of `select` contention until both `a` and `b` reach `nil`.

## Deliberate Buffer Sizing & Memory Footprint

Buffer capacity is an architectural back-pressure choice, **never** a band-aid to hide a deadlock. Inside `runtime.hchan`, Go allocates `cap * sizeof(T)` upfront:

| Channel Declaration | Upfront RAM | Best Use Case |
|---|---|---|
| `make(chan Job)` | ~96 B | Strict handoff / back-pressure immediately on producer |
| `make(chan Result, 1)` | ~96 B + `1×sizeof(Result)` | Async future/promise so 1 background sender never leaks |
| `make(chan Event, 256)` | ~96 B + `256×sizeof(Event)` | Smoothing short I/O bursts between pipeline stages |
| `make(chan [64]KB, 100_000)` | **~6.4 GB!** | Anti-pattern: pass pointers (`*Chunk`) or smaller buffers! |

## 💡 Tips & Tricks

- **Idiom**: Always ask *"Who owns closing this channel?"* — make that owner return `<-chan T` so no consumer can accidentally `close()` or send to it.
- **Idiom**: You do **not** need to `close()` every channel before discarding it; channels are garbage-collected like any other struct once unreachable. Only call `close(ch)` when receivers explicitly wait for an EOF/broadcast signal (`range ch` or `<-done`).
- **Performance**: For large struct payloads (> 64–128 bytes), send pointers (`chan *Order`) rather than values (`chan Order`) to avoid copying kilobytes across `hchan` buffers — just treat the struct as immutable after sending to avoid data races!
- **Sizing**: Never check `if len(ch) < cap(ch) { ch <- v }` — under concurrency, another goroutine will fill the slot between `len(ch)` and the send. Use a non-blocking `select { case ch <- v: default: }` instead.

## ⚠️ Edge Cases & Gotchas

- **`for v := range ch` hangs forever if the sender never closes `ch`**: `range` loops until `ch` is closed and drained; if a producer returns early on an error without `defer close(out)`, downstream `range` consumers leak forever.
- **Closing a channel inside `select` receivers**: If a consumer gives up early (`ctx.Done()`), do **not** have the consumer close `ch` — the producer will panic on its next `ch <- v`! Signal the producer via `ctx` so the **producer** stops and closes `ch`.
- **Double-close panic on shutdown methods**: If `Stop()` might be called twice by callers, guard `close(s.quit)` with `sync.Once` (`s.stopOnce.Do(func() { close(s.quit) })`).
- **Buffered channels hide deadlocks until traffic spikes**: `ch := make(chan int, 100)` on a single goroutine that sends before starting a receiver works in unit tests of 5 items — and deadlocks in production at item 101!

## 🔍 Spot the Bug

Why does `mergeTwo` spike a CPU core to 100% and print endless zeros as soon as `a` closes before `b`?

::code-wrapper{language="go"}
```go
func mergeTwo(a, b <-chan int) {
	for {
		select {
		case v := <-a:
			fmt.Println("from a:", v)
		case v := <-b:
			fmt.Println("from b:", v)
		}
	}
}
```
::

<details>
<summary>Answer</summary>

Two bugs:
1. **Closed channels never block**: As soon as `a` closes, `<-a` immediately yields `0` on **every** iteration without blocking, starving `b` or spinning endlessly printing `from a: 0`.
2. **No termination condition**: Even after both `a` and `b` close, `for {}` never exits.

Fix: capture `v, ok`, set each closed channel variable to `nil` (disabling its `select` case), and loop while `a != nil || b != nil`:

::code-wrapper{language="go"}
```go
func mergeTwo(a, b <-chan int) {
	for a != nil || b != nil {
		select {
		case v, ok := <-a:
			if !ok { a = nil; continue }
			fmt.Println("from a:", v)
		case v, ok := <-b:
			if !ok { b = nil; continue }
			fmt.Println("from b:", v)
		}
	}
}
```
::

</details>

## 📚 What's Next

→ [18 — Select & Multiplexing](/go/18-select-and-multiplexing) — timeout patterns, fan-in, priority selects, and the `time.After` leak.
