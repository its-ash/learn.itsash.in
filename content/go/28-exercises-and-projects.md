---
title: "28 — Exercises & Project Ideas"
description: "From beginner to expert: generics, concurrency patterns, concurrent web crawler, graceful server, capstone task queue."
section: "Practice"
tags: ["exercises", "projects"]
---

# 28 — Exercises & Project Ideas

Reading Go makes you nod along; building systems under `go test -race`, context cancellation, and allocation budgets turns you into a Go engineer. Every project below targets a real production mechanism—generic memory retention, lock contention, channel backpressure, HTTP socket draining, and crash-safe task delivery. Treat each specification as an engineering ticket: write table-driven tests first, thread `context.Context` through every blocking boundary, and verify zero goroutine leaks before moving up a tier.

**Practice goal** · Reject an empty input line while still preserving intentionally empty CSV/delimited fields, then progress through four tiers of production Go challenges.

## Quick prediction

What happens here, and why?

::code-wrapper{language="go"}
```go
parts := strings.Split("", ",")
fmt.Println(len(parts), fmt.Sprintf("%q", parts))
```
::

<details>
<summary>Check your reasoning</summary>

Prints `1 [""]`, **not** `0 []`! When the input string is empty and the separator is non-empty, `strings.Split` returns a 1-element slice containing `""`. Guard empty inputs explicitly (`if s == "" { return nil }`) before splitting!

</details>

## Tier 1 — Foundations & Generics

| # | Challenge | Core Packages & Concepts | Acceptance Bar |
| :--- | :--- | :--- | :--- |
| **1** | **Streaming CSV-to-JSON Filter CLI** | `flag`, `encoding/csv`, `encoding/json` | Stream row-by-row via `r.Read()` (never load whole file with `ReadAll`), exit `2` on invalid flags. |
| **2** | **Leak-Free Generic `Stack[T]` & `Queue[T]`** | Type parameters (`[T any]`), slices | Zero memory retention of popped pointer elements; 100% table-driven test coverage. |
| **3** | **Top-K Word Frequency Counter** | `bufio.Scanner`, `maps`, `slices.SortFunc` | Handle tokens $>64$ KB via `scanner.Buffer`, break ties deterministically alphabetically. |
| **4** | **Thread-Safe In-Memory URL Shortener** | `sync.RWMutex`, `crypto/rand`, custom errors | Concurrent `Shorten`/`Resolve` passes `go test -race` with 100 parallel goroutines. |

### Watch Out in Exercise 1: Stream CSV Rows Instead of `ReadAll()`

Beginners call `csv.NewReader(f).ReadAll()`, which loads a 4 GB CSV entirely into RAM. Stream one record at a time until `io.EOF`:

::code-wrapper{language="go"}
```go
r := csv.NewReader(f)
for {
	row, err := r.Read()
	if errors.Is(err, io.EOF) {
		break
	}
	if err != nil {
		return err
	}
	emitIfMatch(enc, row)
}
```
::

### Watch Out in Exercise 2: Clear Popped Slots in Generic Slices!

### ❌ Naive Generic `Pop` (Pins Dead Pointers in Backing Array)

::code-wrapper{language="go"}
```go
func (s *Stack[T]) Pop() (T, bool) {
	var zero T
	if len(s.items) == 0 { return zero, false }
	v := s.items[len(s.items)-1]
	s.items = s.items[:len(s.items)-1] // ❌ backing array still holds reference to v!
	return v, true
}
```
::

### ✅ Leak-Free Generic `Pop`

::code-wrapper{language="go"}
```go
func (s *Stack[T]) Pop() (T, bool) {
	var zero T
	if len(s.items) == 0 { return zero, false }
	idx := len(s.items) - 1
	v := s.items[idx]
	s.items[idx] = zero // ✅ zero the slot so GC can collect pointers inside T!
	s.items = s.items[:idx]
	return v, true
}
```
::

**Why**: Shrinking slice length (`s.items[:idx]`) leaves the underlying backing array intact; if `T` is `*BigPayload`, the garbage collector treats that unreachable slot above `len` (up to `cap`) as live until overwritten!

## Tier 2 — Concurrency, Errors & Time

| # | Challenge | Core Packages & Concepts | Acceptance Bar |
| :--- | :--- | :--- | :--- |
| **5** | **Cancellable Worker Pool** | `context.Context`, `sync.WaitGroup` (`wg.Go`), channels | 1,000 jobs across 10 workers; canceling after 50 jobs leaves 0 leaked goroutines. |
| **6** | **3-Stage Backpressure Pipeline** | Directional channels (`<-chan`, `chan<-`), benchmarks | Benchmark throughput & allocs across buffer sizes `0`, `16`, and `256` with `b.Loop()`. |
| **7** | **Typed `ValidationError` Mapper** | `fmt.Errorf("%w")`, `errors.As` / `errors.AsType` | Unwrap multi-layer domain errors into RFC 9457 JSON problem responses. |
| **8** | **Token-Bucket Rate Limiter** | `time.Ticker` or monotonic token math, `synctest` | Deterministic burst + refill tests using `testing/synctest` (zero real `time.Sleep`). |
| **9** | **Sharded TTL Cache** | `sync.RWMutex`, monotonic `time.Time`, background sweep | Lazy expiry without TOCTOU race + cancellable background eviction loop. |

### Watch Out in Exercise 9: Double-Check Under Write Lock (TOCTOU)

Upgrading from `RLock()` to `Lock()` drops the lock in between—another goroutine can refresh the key with a fresh TTL right before you delete it! Always re-verify expiry after acquiring `Lock()`:

::code-wrapper{language="go"}
```go
func (c *Cache) deleteIfExpired(key string, now time.Time) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if e, ok := c.items[key]; ok && now.After(e.expiry) {
		delete(c.items, key) // safe: re-checked after taking write lock!
	}
}
```
::

## Tier 3 — Production Network & Performance Systems

| # | Challenge | Core Packages & Concepts | Acceptance Bar |
| :--- | :--- | :--- | :--- |
| **10** | **Bounded Concurrent Web Crawler** | `net/http`, `sync.Map`, worker pool / queue | Deduplicate URLs via `LoadOrStore`, bound concurrency without deadlocking cyclic graphs. |
| **11** | **NDJSON Streaming HTTP Endpoint** | `http.ResponseController`, `json.Encoder` | Flush each JSON line immediately (`rc.Flush()`), stop streaming when `r.Context()` cancels. |
| **12** | **Zero-Allocation Log Line Parser** | `pprof`, `strings.Cut`, `strconv`, `-gcflags='-m'` | Bring steady-state `ParseLine([]byte)` down to **`0 allocs/op`** verified by `-benchmem`. |
| **13** | **Graceful HTTP Server** | `http.Server`, `signal.NotifyContext`, timeouts | Set `ReadHeaderTimeout`, drain in-flight requests on `SIGTERM` within a 15s deadline. |

### Watch Out in Exercise 10: Cyclic Worker-Enqueue Deadlock

If $K$ workers pull from a bounded `jobs` channel of capacity 100 and synchronously push discovered child links **back into the same `jobs` channel**, all $K$ workers eventually block on `jobs <- child` waiting for a free worker that doesn't exist! Decouple work tracking with an unbounded in-memory coordinator queue or track in-flight work count with a semaphore over `WaitGroup`.

### Watch Out in Exercise 13: Graceful `http.Server` Skeleton

Always configure explicit timeouts on `http.Server` (Slowloris protection) and pass a bounded shutdown context to `srv.Shutdown`:

::code-wrapper{language="go"}
```go
go func() {
	if err := srv.ListenAndServe(); !errors.Is(err, http.ErrServerClosed) {
		log.Fatalf("listen: %v", err)
	}
}()
<-sigCtx.Done() // blocks until SIGINT or SIGTERM
shutCtx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
defer cancel()
_ = srv.Shutdown(shutCtx) // stops new accepts and drains active handlers
```
::

## Tier 4 — Staff-Level Systems & Capstone

| # | Challenge | Core Packages & Concepts | Acceptance Bar |
| :--- | :--- | :--- | :--- |
| **14** | **Fuzz-Verified Binary Frame Codec** | `encoding/binary`, `io.ReadFull`, `testing.F` | Length-prefixed + CRC32 codec survives 5 minutes of `go test -fuzz` with 0 panics. |
| **15** | **Threshold-Gated Parallel Merge Sort** | Goroutines, `errgroup`/semaphore, `benchstat` | Fall back to `slices.Sort` below a measured cutoff size $K$; beat sequential sort on $10^7$ ints. |
| **16** | **SPSC Lock-Free Ring Buffer** | `sync/atomic.Uint64`, cache-line padding (`[64]byte`) | Zero `allocs/op` under `-race`; measure throughput with vs without false-sharing padding. |
| **17** | **Fixed-Point `Money` Type** | `int64` minor units, `json.Marshaler`, overflow checks | Reject float rounding (`"$12.34"` ↔ `1234` cents), detect `int64` addition/multiply overflow. |
| **18** | **Capstone: Distributed Task Queue** | Redis/Postgres lease queue, DLQ, `/metrics`, graceful drain | At-least-once visibility-timeout leasing, exponential retry + dead-letter queue, clean `SIGTERM` drain. |

### Watch Out in Exercise 17: Minor-Unit Overflow Guard

Never store currency in `float64` (`0.1 + 0.2 != 0.3`). Store integer minor units (`int64` cents) and guard arithmetic boundaries with `math/bits` or `math.MaxInt64`:

::code-wrapper{language="go"}
```go
func AddCents(a, b int64) (int64, error) {
	if (b > 0 && a > math.MaxInt64-b) || (b < 0 && a < math.MinInt64-b) {
		return 0, errors.New("money overflow")
	}
	return a + b, nil
}
```
::

## 💡 Tips & Tricks

- **Workflow**: Run `go test -race -count=1 ./...` from your very first test — debugging a data race across 30 lines of code takes two minutes; debugging one across 3,000 lines takes two days.
- **Idiom**: Make `ctx context.Context` the first argument of every I/O, queue, or background-loop method, and test cancellation explicitly by passing an already-canceled context.
- **Performance**: When optimizing Exercises 12 and 16, inspect `go build -gcflags='-m'` alongside `benchstat` so you understand *why* each heap escape disappeared.
- **Safety**: Wrap `os.OpenRoot(dir)` (Go 1.24+) whenever a CLI or server opens user-supplied file paths so `../../etc/passwd` traversal is rejected by the OS/stdlib boundary.

## ⚠️ Edge Cases & Gotchas

- **`strings.Split("", sep)` Returns `[""]`**: Always check `len(strings.TrimSpace(line)) == 0` before splitting delimited text, or an empty file will parse as 1 malformed record.
- **`bufio.Scanner` Fails Silently Without `scanner.Err()`**: `for scanner.Scan()` stops on **both** `io.EOF` and I/O errors (including lines $> 64$ KB `bufio.MaxScanTokenSize`). Always check `if err := scanner.Err(); err != nil` after the loop!
- **Passing Expired `sigCtx` into `srv.Shutdown`**: Once `SIGINT` fires, `sigCtx` is **already canceled**—passing `sigCtx` to `srv.Shutdown(sigCtx)` aborts in-flight requests instantaneously! Always derive `shutCtx` from `context.Background()` with a fresh timeout.
- **Self-Enqueuing Worker Pool Deadlock**: Never let all workers block sending child tasks into the same bounded channel they read from; a cycle or burst deeper than channel capacity deadlocks every worker simultaneously.

## 🔍 Spot the Bug

Why does this line counter silently report **42 lines** on a 10,000-line log file and exit with code `0` (success)?

::code-wrapper{language="go"}
```go
func countLines(r io.Reader) (int, error) {
	sc := bufio.NewScanner(r)
	n := 0
	for sc.Scan() {
		n++
	}
	return n, nil
}
```
::

<details>
<summary>Answer</summary>

Line 43 was longer than `bufio.Scanner`'s default **64 KB** token limit (`bufio.MaxScanTokenSize`). When `sc.Scan()` hits `bufio.ErrTooLong` (or a disk/socket read error), it simply returns `false` to exit the loop! Because `countLines` hardcoded `return n, nil` instead of returning **`sc.Err()`**, the error was silently swallowed as a normal EOF.

**Fix**: Increase the buffer if large lines are expected (`sc.Buffer(make([]byte, 64<<10), 4<<20)`) and **always** `return n, sc.Err()`.

</details>

## 📚 What's Next

→ [Effective Go](https://go.dev/doc/effective_go) & [Go Standard Library Reference](https://pkg.go.dev/std) — keep sharpening your instincts against stdlib source code, one production service at a time.
