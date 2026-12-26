---
title: "27 — Profiling & Performance"
description: "`pprof` CPU/heap/goroutine, escape analysis, allocation reduction, `strings.Builder`, `sync.Pool`, inlining."
section: "Advanced"
tags: ["profiling", "performance"]
---

# 27 — Profiling & Performance

Guessing where Go code is slow almost always wastes time on code taking 0.5% of CPU while a hidden heap allocation inside a loop triggers constant garbage-collection scans. Under the hood, Go stack allocations are virtually free—just bumping a stack pointer and reclaiming on return—whereas values that **escape to the heap** require allocator bookkeeping and concurrent GC tracing. Performance engineering in Go follows an iron discipline: **benchmark → profile with `pprof` → inspect escape analysis → cut heap allocations on the top hotspot → verify with `benchstat`**.

**Practice goal** · Compare an unbuffered vs pre-sized buffer on identical input and eliminate heap allocations on the hot path.

## Quick prediction

What happens here, and why?

::code-wrapper{language="bash"}
```bash
go test -run '^$' -bench . -benchmem
```
::

<details>
<summary>Check your reasoning</summary>

Skips all unit tests (`-run '^$'` matches no `Test*` name), runs every `Benchmark*` function, and prints `B/op` and `allocs/op` alongside `ns/op` so you see heap pressure independently of wall-clock noise.

</details>

## The Optimization Loop & `pprof` Profiles

Never optimize blind. Go's built-in `pprof` samples five distinct runtime dimensions:

| Profile Type | How to Capture / Endpoint | What Bottleneck It Exposes |
| :--- | :--- | :--- |
| **CPU** | `-cpuprofile=cpu.out` / `/debug/pprof/profile?seconds=30` | Hot loops, regexes, reflection, serialization, GC assist CPU. |
| **Heap** (`alloc_space` / `inuse_space`) | `-memprofile=mem.out` / `/debug/pprof/heap` | Churn allocations (`alloc_space`) vs retained memory leaks (`inuse_space`). |
| **Goroutine** | `/debug/pprof/goroutine` | Leaked goroutines and where thousands of workers are parked. |
| **Mutex & Block** | `-mutexprofile` / `-blockprofile` | Lock contention (`sync.Mutex`) and channel/syscall stalls. |

Capture a profile from a benchmark and open the interactive flame-graph and line-by-line assembly/source viewer in your browser:

::code-wrapper{language="bash"}
```bash
go test -run '^$' -bench=BenchmarkHotPath -cpuprofile=cpu.out -memprofile=mem.out
go tool pprof -http=:8080 mem.out
```
::

To inspect a live service safely, bind `net/http/pprof` strictly to `127.0.0.1` (never a public ingress!) on a dedicated admin mux:

::code-wrapper{language="go"}
```go
import _ "net/http/pprof" // registers /debug/pprof/* on http.DefaultServeMux

go func() { log.Println(http.ListenAndServe("127.0.0.1:6060", nil)) }()
```
::

Diff two heap snapshots taken 60 seconds apart under load to pinpoint slow memory leaks:

::code-wrapper{language="bash"}
```bash
go tool pprof -http=:8080 -base=heap_before.out heap_after.out
```
::

## Escape Analysis — Stack vs Heap

The Go compiler proves at compile time whether a variable's lifetime stays inside its function frame (stack) or outlives/outgrows it (escapes to heap). Ask the compiler directly with `-gcflags='-m'`:

::code-wrapper{language="bash"}
```bash
go build -gcflags='-m' ./...
```
::

Common triggers that force values onto the heap:
- Returning the address of a local variable (`return &User{}`) or storing a pointer in a heap-allocated slice/map/channel.
- **Interface boxing**: passing concrete values to `any` parameters (like `fmt.Println(x)`) when the compiler cannot prove non-escape.
- Closures capturing and mutating local variables outliving the stack frame, or slices dynamic/oversized at compile time (`make([]byte, n)` where `n` is unknown or > 64 KB).

### ❌ Hidden Interface Boxing Escape in a Hot Loop

::code-wrapper{language="go"}
```go
for i := range 1_000_000 {
	s := fmt.Sprintf("%d", i) // ❌ boxes i into `any` + reflection + heap alloc
	_ = s
}
```
::

### ✅ Typed `strconv` / `AppendInt` (Zero Heap Boxing)

::code-wrapper{language="go"}
```go
buf := make([]byte, 0, 32)
for i := range 1_000_000 {
	buf = strconv.AppendInt(buf[:0], int64(i), 10) // ✅ 0 allocs/op!
}
```
::

**Why**: `strconv.AppendInt` takes a concrete `int64` and writes digits straight into a reused stack-backed `[]byte`, bypassing `any` interface boxing and reflection completely.

## High-Impact Allocation Reduction Patterns

### 1. String Building: `+=` vs Pre-Grown `strings.Builder`

Concatenating immutable strings in a loop with `+=` copies all previous bytes on every step ($O(n^2)$ bytes copied, $N$ heap allocations):

::code-wrapper{language="go"}
```go
// ❌ O(n²) copies, N heap allocations:
s := ""
for _, part := range parts { s += part }
```
::

::code-wrapper{language="go"}
```go
// ✅ O(n) single heap allocation:
var b strings.Builder
b.Grow(totalBytes)
for _, part := range parts { b.WriteString(part) }
out := b.String() // zero-copy string header over internal buffer!
```
::

### 2. Pre-Sizing Slices & Maps + Avoiding `[]byte(s)` Copies

Allocate capacity upfront when input length is known, and call `strings.*` on `string` (or `bytes.*` on `[]byte`) instead of converting back and forth:

::code-wrapper{language="go"}
```go
out := make([]Item, 0, len(raw))     // 1 backing-array alloc instead of ~log2(N)
index := make(map[string]int, count) // pre-sizes hash buckets, skipping rehashes
ok := strings.Contains(line, "ERR")  // 0 allocs (vs bytes.Contains([]byte(line), ...))
```
::

### 3. `sync.Pool` for Short-Lived Scratch Buffers

When concurrent handlers repeatedly allocate temporary `bytes.Buffer` or encoder scratch space, amortize heap pressure with `sync.Pool`—and **always reset before `Put`**:

::code-wrapper{language="go"}
```go
var bufPool = sync.Pool{New: func() any { return new(bytes.Buffer) }}

func renderJSON(v any) ([]byte, error) {
	buf := bufPool.Get().(*bytes.Buffer)
	buf.Reset()
	defer bufPool.Put(buf)
	err := json.NewEncoder(buf).Encode(v)
	return bytes.Clone(buf.Bytes()), err // clone! buf is reused after defer Put
}
```
::

**Why**: Returning `buf.Bytes()` directly without `bytes.Clone` causes catastrophic data corruption once another goroutine pulls the same `*bytes.Buffer` from `bufPool` and overwrites its backing array!

## Inlining & Memory Limits (`GOMEMLIMIT`)

Small leaf functions under the compiler's AST cost budget (~80 nodes, no complex loops) are **inlined** into their callers, eliminating call overhead and letting escape analysis see across function boundaries (`go build -gcflags='-m'` prints `can inline ...`).

In containerized deployments (Docker / Kubernetes), pair default `GOGC=100` with `GOMEMLIMIT` set to ~85–90% of the container memory limit (e.g., `GOMEMLIMIT=450MiB` in a `512MiB` pod) so the GC runs aggressively near the ceiling instead of letting a transient allocation spike trigger the Linux OOM-killer.

## 💡 Tips & Tricks

- **Performance**: Check `-alloc_space` (total churn over time) vs `-inuse_space` (currently live heap) in `go tool pprof mem.out` — high `alloc_space` with low `inuse_space` means GC thrashing, while climbing `inuse_space` means a leak.
- **Safety**: Cap pooled buffer growth before returning to `sync.Pool` (e.g., `if buf.Cap() > 64<<10 { return }`) so one huge 50 MB request doesn't pin a 50 MB buffer in the pool until GC clears it.
- **Operations**: In Go 1.25+, the runtime automatically reads Linux cgroup CPU quotas to set `GOMAXPROCS`; pair it with `GOMEMLIMIT` for predictable container tail latency.
- **Idiom**: Pass small structs ($\le$ 3–4 words) by **value** rather than pointer when mutation isn't needed — value copies stay in CPU registers/stack, whereas `&Small{}` often forces a heap escape!

## ⚠️ Edge Cases & Gotchas

- **Use-After-Put Corruption with `sync.Pool`**: Returning a slice backed by a pooled `bytes.Buffer` (`return buf.Bytes()`) aliases memory that the next `bufPool.Get()` caller overwrites concurrently. Always copy out or finish reading before `Put`.
- **Sub-Slicing Huge Buffers Pins Memory**: `header := tenMBSlice[:32]` keeps the entire 10 MB backing array alive in memory until `header` becomes unreachable. Use `bytes.Clone(tenMBSlice[:32])` to release the large buffer.
- **Public `/debug/pprof` Exposure**: Importing `_ "net/http/pprof"` attaches profiling routes to `http.DefaultServeMux`. If your public server uses `DefaultServeMux` (`Handler: nil`), anyone on the internet can trigger CPU profiles and dump heap metadata! Always use a dedicated `http.NewServeMux()` for public routes.
- **Always-On Block/Mutex Profiling Overhead**: Setting `runtime.SetBlockProfileRate(1)` records *every* nanosecond block event and severely degrades throughput; use sampling rates (e.g., `10_000` ns) or enable briefly during diagnosis.

## 🔍 Spot the Bug

This zero-alloc optimization cut `allocs/op` in benchmarks, yet under concurrent HTTP load users occasionally receive **another user's JSON payload**. Why?

::code-wrapper{language="go"}
```go
func encodeResponse(u User) []byte {
	buf := bufPool.Get().(*bytes.Buffer)
	buf.Reset()
	_ = json.NewEncoder(buf).Encode(u)
	out := buf.Bytes()
	bufPool.Put(buf)
	return out
}
```
::

<details>
<summary>Answer</summary>

`buf.Bytes()` returns a slice header pointing **directly into `buf`'s internal backing array**—it does not copy the bytes. Calling `bufPool.Put(buf)` immediately hands that `*bytes.Buffer` back to `sync.Pool`, so a second goroutine calling `encodeResponse` calls `buf.Reset()` and overwrites the exact same underlying bytes while the first goroutine is still writing `out` to the network socket!

**Fix**: Either write `buf` to the `io.Writer` *before* calling `bufPool.Put(buf)`, or return `bytes.Clone(buf.Bytes())` so the returned slice owns an independent copy.

</details>

## 📚 What's Next

→ [28 — Exercises & Project Ideas](/go/28-exercises-and-projects) — hands-on drills from generic data structures and TTL caches to crawlers, graceful servers, and a distributed task queue.
