---
title: "19 — sync Package"
description: "Mutex/RWMutex internals, WaitGroup race-free usage, Once lazy init, Cond, Pool allocation reuse, Map."
section: "Advanced"
tags: ["sync", "package"]
---

# 19 — sync Package

Channels shine when transferring ownership of data or orchestrating workflows, while the `sync` package rules when multiple goroutines must guard shared in-memory state with minimal overhead. High-throughput caches, connection pools, and lazy singletons rely on `sync` primitives to protect critical sections and recycle allocations without GC churn. Under the hood, Go's mutexes combine fast atomic compare-and-swap (CAS) paths with runtime semaphore parking (`futex` on Linux) so uncontended locks stay purely in user space.

**Practice goal** · Guarantee single initialization across concurrent callers without race conditions.

## Quick prediction

What happens here, and why?

::code-wrapper{language="go"}
```go
var once sync.Once; once.Do(func(){}); once.Do(func(){fmt.Print(1)})
```
::

<details>
<summary>Check your reasoning</summary>

Prints nothing. `sync.Once` tracks completion per `Once` instance, not per function pointer — the first `Do` marks the instance done, so every subsequent `Do` is a no-op.

</details>

## `sync.Mutex` vs `sync.RWMutex`

Go's `sync.Mutex` is **non-reentrant** (no goroutine ownership tracking — locking twice from the same goroutine deadlocks immediately). Embed or store it directly alongside the fields it guards:

::code-wrapper{language="go"}
```go
type Counter struct {
	mu sync.Mutex
	n  int
}

func (c *Counter) Inc() {
	c.mu.Lock()
	defer c.mu.Unlock() // safe even if critical section panics
	c.n++
}
```
::

Choose between `Mutex` and `RWMutex` based on contention profile, not habit:

| Primitive | Lock Cost | Best For | Pitfall |
|---|---|---|---|
| `sync.Mutex` | 1 atomic CAS (fast path) | Short critical sections, balanced reads/writes | Serializes concurrent readers |
| `sync.RWMutex` | Atomic reader counter on every `RLock`/`RUnlock` | Read-heavy (>90% reads) + non-trivial read work | Cache-line bouncing across cores on tiny reads makes it slower than `Mutex` |

::code-wrapper{language="go"}
```go
func (c *Cache) Get(k string) (string, bool) {
	c.mu.RLock()
	defer c.mu.RUnlock()
	v, ok := c.data[k]
	return v, ok
}
```
::

## `sync.WaitGroup` — Race-Free Goroutine Joins

**❌ Naive Beginner Pattern (Races with `Wait`)**

::code-wrapper{language="go"}
```go
var wg sync.WaitGroup
for i := range 5 {
	go func() {
		wg.Add(1) // ❌ Wait() can run and see counter == 0 before this executes!
		defer wg.Done()
		work(i)
	}()
}
wg.Wait()
```
::

**✅ Pro Fix (`wg.Go` in Go 1.25+, or `Add` Before `go`)**

::code-wrapper{language="go"}
```go
var wg sync.WaitGroup
for i := range 5 {
	wg.Go(func() { // Go 1.25+: calls Add(1) synchronously, then Done() via defer
		work(i)
	})
}
wg.Wait()
```
::

**Why**: Calling `wg.Add(1)` on the parent goroutine *before* spawning ensures the internal atomic counter is strictly positive when `wg.Wait()` executes; Go 1.25's `wg.Go` encapsulates both `Add(1)` and `defer Done()` so mismatched counts are impossible.

## `sync.Once`, `OnceValue`, and `OnceValues`

Instead of package-level globals paired with boilerplate `sync.Once`, Go 1.21+ provides `sync.OnceValue` and `sync.OnceValues` for type-safe lazy initialization with error propagation:

::code-wrapper{language="go"}
```go
var loadDB = sync.OnceValues(func() (*sql.DB, error) {
	return sql.Open("pgx", os.Getenv("DATABASE_URL"))
})

func GetDB() (*sql.DB, error) {
	return loadDB() // runs once; caches and replays (*sql.DB, error) to all callers
}
```
::

Why it works: an atomic fast-path flag checks completion in ~1 ns after initialization, while slow-path callers block on an internal mutex until the first execution finishes.

## `sync.Cond` — Condition Waiting

Use `sync.Cond` when goroutines must sleep until an arbitrary shared predicate becomes true (especially with `Broadcast` waking multiple waiters at once):

::code-wrapper{language="go"}
```go
func (q *Queue) Pop() Item {
	q.mu.Lock()
	defer q.mu.Unlock()
	for len(q.items) == 0 { // MUST use `for`, never `if`!
		q.cond.Wait() // atomically unlocks q.mu, parks, and re-locks on wake
	}
	it := q.items[0]
	q.items = q.items[1:]
	return it
}
```
::

Always re-check the predicate in a `for` loop: another goroutine can steal the item between `Signal()` and `Wait()` re-acquiring `q.mu`.

## `sync.Pool` — Temporary Allocation Recycling

`sync.Pool` caches short-lived scratch objects (like `*bytes.Buffer`) per `P` (logical processor) to slash heap allocations and GC pressure on hot paths:

::code-wrapper{language="go"}
```go
var bufPool = sync.Pool{New: func() any { return new(bytes.Buffer) }}

func render(src []byte) string {
	b := bufPool.Get().(*bytes.Buffer)
	b.Reset() // always clear dirty state!
	defer func() {
		if b.Cap() <= 64<<10 { bufPool.Put(b) } // drop oversized buffers
	}()
	b.Write(src)
	return b.String()
}
```
::

Cap pooled capacities (e.g., `<= 64 KiB`): if one spike grows a buffer to 50 MB and you return it to `sync.Pool`, that 50 MB backing array stays pinned in memory across requests.

## `sync.Map` vs Generic `RWMutex` Map

`sync.Map` is specialized for two narrow workloads: write-once/read-many caches and disjoint key sets across many cores. For general use, a generic `RWMutex` wrapper wins on type safety and balanced write throughput:

::code-wrapper{language="go"}
```go
type SafeMap[K comparable, V any] struct {
	mu sync.RWMutex
	m  map[K]V
}

func (s *SafeMap[K, V]) Set(k K, v V) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.m[k] = v
}
```
::

## 💡 Tips & Tricks

- **Idiom**: Prefer `wg.Go(fn)` (Go 1.25+) over manual `wg.Add(1)` / `defer wg.Done()` so early returns or panics can never leave a `WaitGroup` counter stranded.
- **Idiom**: Use `sync.OnceValues` instead of raw `sync.Once` whenever lazy setup returns `(T, error)`.
- **Performance**: Unlock a `Mutex` explicitly (instead of `defer`) only when significant non-critical I/O follows in the same function; otherwise `defer mu.Unlock()` has negligible cost (stack-inlined since Go 1.14).
- **Performance**: Cap buffer sizes returned to `sync.Pool` (`b.Cap() <= maxCap`) to prevent rare large payloads from permanently inflating RSS memory.
- **Safety**: Run `go vet ./...` and `go test -race ./...` in CI — `vet` flags copied locks at compile time and `-race` catches unsynchronized memory accesses at runtime.

## ⚠️ Edge Cases & Gotchas

- **Gotcha (Copying a lock by value)**: `Mutex`, `RWMutex`, `WaitGroup`, `Once`, and `Cond` contain internal pointers/counters and `noCopy` sentinels. Passing a struct containing one by value duplicates the lock state and breaks mutual exclusion! Always use pointer receivers (`func (c *Counter)`).
- **Gotcha (Recursive `RLock` deadlock)**: Calling `mu.RLock()` twice in the *same* goroutine deadlocks if another goroutine calls `mu.Lock()` in between! `RWMutex` blocks new `RLock` calls once a writer queues up (to prevent writer starvation), so the second `RLock` waits on the writer while the writer waits on the first `RLock`.
- **Gotcha (`Once.Do` recursion deadlock)**: Calling `once.Do(g)` from inside `once.Do(f)` deadlocks forever because `Do` holds an internal mutex until `f` returns.
- **Gotcha (`sync.Pool` eviction)**: The Go garbage collector clears `sync.Pool` items across GC cycles (using a two-cycle victim cache). Never store stateful resources like open sockets or DB connections that require deterministic `.Close()` calls in `sync.Pool`.

## 🔍 Spot the Bug

Why does this struct occasionally corrupt `s.hits` under concurrent traffic even though `Record()` locks `s.mu`?

::code-wrapper{language="go"}
```go
type Stats struct {
	mu   sync.Mutex
	hits int
}

func (s Stats) Record() {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.hits++
}
```
::

<details>
<summary>Answer</summary>

`Record()` has a **value receiver** (`s Stats`) instead of a pointer receiver (`s *Stats`)!

1. Every call copies `Stats`, locking a brand-new local `sync.Mutex` copy instead of a shared lock (`go vet` flags `Record passes lock by value: Stats`).
2. `s.hits++` mutates the discarded copy, so the caller's `Stats.hits` stays `0` (or races if pointers are mixed elsewhere).

Fix with a pointer receiver:

::code-wrapper{language="go"}
```go
func (s *Stats) Record() {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.hits++
}
```
::

</details>

## 📚 What's Next

→ [20 — Context](/go/20-context) — cancellation trees, deadlines, request-scoped values, `WithoutCancel`, and `errgroup`.
