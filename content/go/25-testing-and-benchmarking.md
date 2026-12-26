---
title: "25 — Testing & Benchmarking"
description: "Table-driven tests, `t.Parallel`, benchmark allocation analysis, fuzzing, `httptest`, coverage gating."
section: "Advanced"
tags: ["testing", "benchmarking"]
---

# 25 — Testing & Benchmarking

Go builds unit testing, micro-benchmarking, coverage analysis, race detection, and coverage-guided fuzzing straight into the `go test` toolchain—zero third-party test runners required. Under the hood, `go test` compiles a dedicated test binary per package, runs package binaries in parallel across CPU cores, and caches results based on source and environment hashes. A pro writes fast table-driven subtests, prevents dead-code elimination in benchmarks, and treats heap allocations per op (`allocs/op`) as a first-class metric.

**Practice goal** · Measure execution time and heap allocations for empty vs populated inputs without compiler dead-code elimination skewing the numbers.

## Quick prediction

What happens here, and why?

::code-wrapper{language="bash"}
```bash
go test -count=1 ./...
```
::

<details>
<summary>Check your reasoning</summary>

Forces every test package to execute fresh by bypassing Go's test result cache. Without `-count=1` (the idiomatic cache-busting flag), `go test ./pkg` prints `(cached)` if neither the code nor tracked environment variables changed—hiding flaky or time-dependent bugs.

</details>

## Table-Driven Subtests — The Production Standard

Instead of duplicating assertion boilerplate across ten functions, pros declare a slice of anonymous structs and run each case inside `t.Run`. This gives every case an addressable path (`go test -run TestValidate/empty_email`) and isolated parallel execution.

::code-wrapper{language="go"}
```go
func TestValidate(t *testing.T) {
	t.Parallel()
	cases := []struct{ name, email string; wantErr bool }{
		{"valid", "a@b.com", false},
		{"empty_email", "", true},
		{"missing_at", "invalid.com", true},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			if err := Validate(tc.email); (err != nil) != tc.wantErr {
				t.Fatalf("Validate(%q) err = %v, wantErr %v", tc.email, err, tc.wantErr)
			}
		})
	}
}
```
::

### Clean Helpers with `t.Helper()` & `t.Cleanup()`

Without `t.Helper()`, failure logs point to the line inside your helper function instead of the failing test case. Pair it with `t.Cleanup()` for teardown that runs automatically even if a subtest calls `t.Fatal`:

::code-wrapper{language="go"}
```go
func mustOpenTempDB(t *testing.T) *DB {
	t.Helper() // failure line numbers report the caller, not this line!
	db := openTestDB(t.Context())
	t.Cleanup(func() { _ = db.Close() })
	return db
}
```
::

## Benchmarking & Statistical Comparison

Go benchmarks measure three core metrics when run with `-benchmem`:

| Metric | Meaning | Why Pros Watch It |
| :--- | :--- | :--- |
| `ns/op` | Wall nanoseconds per iteration | Measures raw latency; noisy on shared CI runners. |
| `B/op` | Heap bytes allocated per iteration | Directly drives GC scan frequency and memory footprint. |
| `allocs/op` | Distinct heap allocations per iteration | The #1 stable signal; dropping `allocs/op` cuts GC tail latency. |

### ❌ Naive Benchmark (Setup Included + Dead-Code Risk)

::code-wrapper{language="go"}
```go
func BenchmarkParseNaive(b *testing.B) {
	for i := 0; i < b.N; i++ {
		input := loadFixture() // ❌ benchmarks fixture setup on every iteration!
		Parse(input)           // ❌ pure call result discarded; compiler may optimize away
	}
}
```
::

### ✅ Pro Benchmark (`b.Loop` in Go 1.24+ / Package Sink)

Go 1.24 introduced `b.Loop()`, which automatically resets the timer after setup, runs the target cleanly, and prevents the compiler from optimizing away the loop body:

::code-wrapper{language="go"}
```go
var sink Result

func BenchmarkParse(b *testing.B) {
	input := loadFixture() // excluded automatically before first b.Loop() call
	b.ReportAllocs()
	for b.Loop() {
		sink, _ = Parse(input)
	}
}
```
::

**Why**: Assigning to a package-level `sink` (alongside `b.Loop()`) guarantees escape/liveness so the compiler cannot elide pure functions, and `b.Loop()` evaluates setup only once instead of re-running the whole function while calibrating `b.N`.

Compare before/after changes across 10 runs with `benchstat` so CPU thermal throttling doesn't fool you:

::code-wrapper{language="bash"}
```bash
go test -run '^$' -bench=BenchmarkParse -benchmem -count=10 > old.txt
# apply optimization, then rerun into new.txt
benchstat old.txt new.txt
```
::

## Coverage-Guided Fuzzing

Unit tests only check inputs you imagined; `Fuzz*` targets mutate a seed corpus using branch-coverage feedback to uncover panics, out-of-bounds slices, and round-trip invariant bugs:

::code-wrapper{language="go"}
```go
func FuzzParse(f *testing.F) {
	f.Add("id=42&role=admin")
	f.Add("")
	f.Fuzz(func(t *testing.T, raw string) {
		kv, err := ParseQuery(raw)
		if err != nil {
			return // expected parse errors are fine; panics fail immediately
		}
		if len(kv) == 0 && strings.Contains(raw, "=") {
			t.Fatalf("lost key-value pair for %q", raw)
		}
	})
}
```
::

Any crashing input is automatically written to `testdata/fuzz/FuzzParse/<hash>` and replayed as a fast deterministic regression test on every future `go test` run!

## `httptest` & Deterministic Concurrency (`testing/synctest`)

Test `http.Handler` logic directly in memory without opening TCP ports using `httptest.NewRecorder` (use `httptest.NewServer` only when testing real wire timeouts or TLS/client stacks):

::code-wrapper{language="go"}
```go
func TestGetUser(t *testing.T) {
	req := httptest.NewRequest(http.MethodGet, "/users/1", nil)
	rec := httptest.NewRecorder()
	NewUserHandler(fakeStore).ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("status = %d, want 200", rec.Code)
	}
}
```
::

For concurrent or timer-driven code, avoid flaky `time.Sleep(50 * time.Millisecond)` waits—use Go's `testing/synctest` virtual-clock bubble (stabilized in Go 1.25+):

::code-wrapper{language="go"}
```go
func TestTimeout(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		time.Sleep(5 * time.Hour) // advances instantly on fake clock when bubble blocks!
	})
}
```
::

## Coverage & Race Gating in CI

Always run the race detector and enforce coverage profiles in CI:

::code-wrapper{language="bash"}
```bash
go test -race -shuffle=on -coverprofile=cover.out ./...
go tool cover -func=cover.out | tail -n 1
```
::

## 💡 Tips & Tricks

- **Safety**: Pass `-race -shuffle=on` in CI — `-race` catches unsynchronized shared-memory writes at runtime, while `-shuffle=on` randomizes test execution order to expose hidden global-state coupling.
- **Idiom**: Use `t.Context()` (Go 1.24+) instead of `context.Background()` in tests — it cancels automatically just before `t.Cleanup` functions run, preventing leaked background goroutines.
- **Performance**: Pass `-run '^$'` when running `-bench` so `go test` skips slow unit tests and goes straight to your benchmarks.
- **Clarity**: Prefer stdlib `slices.Equal`, `maps.Equal`, or `google/go-cmp/cmp` (`cmp.Diff(want, got)`) over `reflect.DeepEqual`, which fails awkwardly on nil-vs-empty slices and unexported fields.

## ⚠️ Edge Cases & Gotchas

- **Parallel Subtests + Shared `t.Cleanup`**: A parent test's `t.Cleanup` waits until **all** `t.Parallel()` child subtests finish, whereas a `defer` in the parent function runs **before** parallel subtests even start! Always use `t.Cleanup` for shared fixtures.
- **`t.Fatal` Inside a Child Goroutine**: Calling `t.Fatal` or `t.FailNow` from a non-test goroutine calls `runtime.Goexit()` on *that* goroutine rather than stopping the test, causing mysterious hangs or panics. Call `t.Error` + cancel context instead.
- **`httptest.NewRequest` Panics on Bad URLs**: `httptest.NewRequest` panics on malformed URLs (convenient for hardcoded test literals); use `http.NewRequest` if testing malformed URL handling itself.
- **100% Line Coverage ≠ Race-Free**: Line coverage only proves statements executed sequentially once; always pair unit tests with `-race` and fuzz targets on parsers/decoders.

## 🔍 Spot the Bug

Why do the parallel subtests below crash with `"database closed"` before executing a single query?

::code-wrapper{language="go"}
```go
func TestQueries(t *testing.T) {
	db := openTestDB()
	defer db.Close()

	for _, q := range []string{"SELECT 1", "SELECT 2"} {
		t.Run(q, func(t *testing.T) {
			t.Parallel()
			if err := db.Exec(q); err != nil {
				t.Error(err)
			}
		})
	}
}
```
::

<details>
<summary>Answer</summary>

When a subtest calls `t.Parallel()`, it pauses immediately and lets `TestQueries` continue iterating and return. As soon as `TestQueries` returns, **`defer db.Close()` executes immediately**—before the paused parallel subtests are resumed by the test runner!

Replace `defer db.Close()` with `t.Cleanup(func() { db.Close() })`, which Go guarantees will run only after `TestQueries` **and all of its parallel subtests** have completed.

</details>

## 📚 What's Next

→ [26 — Concurrency Patterns](/go/26-concurrency-patterns) — worker pools, bounded `errgroup`, backpressure pipelines, fan-out/fan-in, and leak-free shutdown.
