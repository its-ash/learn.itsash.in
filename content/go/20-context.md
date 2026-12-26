---
title: "20 — Context"
description: "Cancellation trees, deadlines, the `cancel` leak, request-scoped values, `errgroup` bounded concurrency."
section: "Advanced"
tags: ["context"]
---

# 20 — Context

`context.Context` is Go's nervous system for request lifecycles: when an HTTP client disconnects or a 200 ms SLA expires, `Context` broadcasts an immediate stop signal to every database query, RPC call, and child goroutine working on that request. Without it, abandoned upstream requests leave zombie queries burning database CPU long after nobody is listening for the answer. Under the hood, contexts form an immutable parent-to-child tree where canceling any node closes its internal `done` channel and recursively detaches and cancels every descendant below it.

**Practice goal** · Propagate cancellation down a call chain while tearing down timers cleanly.

## Quick prediction

What happens here, and why?

::code-wrapper{language="go"}
```go
ctx, cancel := context.WithCancel(context.Background()); cancel(); fmt.Println(ctx.Err())
```
::

<details>
<summary>Check your reasoning</summary>

Prints `context canceled`. Calling `cancel()` closes `ctx.Done()` and sets `ctx.Err()` immediately — note that it only *signals* cancellation and does not wait for background goroutines to finish.

</details>

## The Context Tree & Constructors

Contexts are immutable values derived from a parent; cancellation flows strictly **downward** (canceling a child never cancels its parent or siblings):

| Constructor | When It Cancels | `ctx.Err()` Value | Must Call `defer cancel()`? |
|---|---|---|---|
| `context.Background()` | Never (root for `main` / init) | `nil` | N/A |
| `context.WithCancel(p)` | When `cancel()` or parent cancels | `context.Canceled` | **Yes** (unlinks child from parent) |
| `context.WithTimeout(p, d)` | After duration `d`, `cancel()`, or parent | `DeadlineExceeded` / `Canceled` | **Yes** (stops timer + unlinks) |
| `context.WithCancelCause(p)` | When `cancel(err)` or parent cancels | `Canceled` (`context.Cause(ctx)` == `err`) | **Yes** |
| `context.WithoutCancel(p)` | Never (detaches cancellation, keeps values) | `nil` | N/A |

### Custom Cancellation Reasons (`WithCancelCause`)

Go 1.20+ lets you attach the *exact* domain error that triggered cancellation while keeping `ctx.Err()` compatible with `context.Canceled`:

::code-wrapper{language="go"}
```go
ctx, cancel := context.WithCancelCause(parent)
cancel(ErrUpstreamQuotaExceeded)

fmt.Println(ctx.Err())          // context canceled
fmt.Println(context.Cause(ctx)) // upstream quota exceeded
```
::

## The `cancel` Leak — The #1 Context Bug

**❌ Naive Beginner Timeout**

::code-wrapper{language="go"}
```go
func fetchUser(ctx context.Context, url string) (*http.Response, error) {
	ctx, _ = context.WithTimeout(ctx, 5*time.Second) // ❌ cancel discarded!
	req, _ := http.NewRequestWithContext(ctx, http.MethodGet, url, nil)
	return client.Do(req)
}
```
::

**✅ Pro Fix**

::code-wrapper{language="go"}
```go
func fetchUser(ctx context.Context, url string) (*http.Response, error) {
	ctx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel() // stops timer AND detaches child from parent's children map
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, url, nil)
	if err != nil { return nil, err }
	return client.Do(req)
}
```
::

**Why**: If `fetchUser` finishes in 5 ms without calling `cancel()`, the 5-second runtime timer stays active *and* the child reference remains attached to a long-lived `parent` context's internal child set for 4.995 seconds — leaking memory under high RPS.

## Honoring Cancellation Across I/O and CPU Loops

Standard library I/O (`http.NewRequestWithContext`, `db.QueryContext`) watches `ctx.Done()` automatically. In custom goroutines or heavy CPU loops, check cancellation explicitly:

::code-wrapper{language="go"}
```go
func crunchBatch(ctx context.Context, items []Item) (int, error) {
	sum := 0
	for i, it := range items {
		if i&1023 == 0 && ctx.Err() != nil { // cheap check every 1024 items
			return 0, context.Cause(ctx)
		}
		sum += score(it)
	}
	return sum, nil
}
```
::

Need to fire an audit log after returning an HTTP response without `r.Context()` killing it on handler exit? Use Go 1.21+ `context.WithoutCancel` so trace IDs survive while cancellation is detached:

::code-wrapper{language="go"}
```go
auditCtx, cancel := context.WithTimeout(context.WithoutCancel(r.Context()), 2*time.Second)
go func() {
	defer cancel()
	writeAuditLog(auditCtx, event)
}()
```
::

## Type-Safe Request-Scoped Values

Reserve `context.WithValue` strictly for cross-cutting request metadata (trace IDs, auth principals, logger attributes) — never optional function arguments.

**❌ Naive String Key (Collision-Prone)**

::code-wrapper{language="go"}
```go
ctx = context.WithValue(ctx, "request_id", id) // any package using "request_id" overwrites this!
```
::

**✅ Pro Fix (Unexported Zero-Byte Struct Key)**

::code-wrapper{language="go"}
```go
type reqIDKey struct{} // 0 bytes, impossible for external packages to collide

func WithRequestID(ctx context.Context, id string) context.Context {
	return context.WithValue(ctx, reqIDKey{}, id)
}

func RequestID(ctx context.Context) (string, bool) {
	id, ok := ctx.Value(reqIDKey{}).(string)
	return id, ok
}
```
::

**Why**: Interface equality compares both dynamic type and dynamic value; an unexported empty struct `reqIDKey{}` costs zero heap allocation when boxed into `any` and cannot be forged outside your package.

## Bounded Fan-Out with `errgroup`

`golang.org/x/sync/errgroup` pairs `WaitGroup`, first-error capture, bounded concurrency (`SetLimit`), and automatic sibling cancellation (`WithContext`):

::code-wrapper{language="go"}
```go
func fetchAll(ctx context.Context, urls []string) ([][]byte, error) {
	g, ctx := errgroup.WithContext(ctx)
	g.SetLimit(10) // bound concurrency to 10 in-flight requests
	out := make([][]byte, len(urls))
	for i, u := range urls {
		g.Go(func() error { // Go 1.22+ scopes loop vars i, u per iteration
			b, err := fetch(ctx, u)
			if err == nil { out[i] = b }
			return err // non-nil cancels derived ctx for all other goroutines
		})
	}
	return out, g.Wait()
}
```
::

## 💡 Tips & Tricks

- **Idiom**: Always pass `ctx context.Context` as the **first parameter** of every I/O or blocking function, and never store `Context` inside a struct field.
- **Idiom**: Use `context.AfterFunc(ctx, func() { ... })` (Go 1.21+) to close a non-context-aware resource (like a raw `net.Conn` or C FFI handle) immediately when `ctx` cancels, without dedicating a watcher goroutine.
- **Safety**: Use `t.Context()` (Go 1.24+) in unit tests instead of `context.Background()` so background goroutines receive a cancel signal automatically before `t.Cleanup` runs.
- **Idiom**: Inspect `errors.Is(err, context.Canceled)` vs `errors.Is(err, context.DeadlineExceeded)` at HTTP boundaries — client disconnects (`499` / silent drop) are not server 500 alerts!

## ⚠️ Edge Cases & Gotchas

- **Gotcha (`errgroup` context trap)**: The `ctx` returned by `g, ctx := errgroup.WithContext(parent)` is **automatically canceled** as soon as `g.Wait()` returns — even when every task succeeded! Never pass that `ctx` to work that runs *after* `g.Wait()`:

::code-wrapper{language="go"}
```go
g, gCtx := errgroup.WithContext(ctx) // rename to gCtx!
g.Go(func() error { return step1(gCtx) })
_ = g.Wait()
step2(ctx) // ✅ use parent ctx; gCtx is already canceled here!
```
::

- **Gotcha (Returning before `defer cancel()` finishes async work)**: If a function spawns a background goroutine using its own `ctx` and has `defer cancel()`, returning cancels the background goroutine immediately before it runs! Wait on the goroutine before returning, or transfer `cancel` ownership to the goroutine.
- **Gotcha (HTTP handler context dies on return)**: `net/http` cancels `r.Context()` the instant `ServeHTTP` returns. Detach intentional fire-and-forget tasks with `context.WithoutCancel(r.Context())` plus a fresh `WithTimeout`.
- **Gotcha (`nil` context panic)**: Passing `nil` for `ctx` panics inside `WithCancel`, `http.NewRequestWithContext`, and `sql.DB`. Use `context.TODO()` if refactoring legacy code without a context yet.

## 🔍 Spot the Bug

Why does `saveSummary` always fail with `context canceled` even though `g.Wait()` returned `nil`?

::code-wrapper{language="go"}
```go
func processOrder(ctx context.Context, id string) error {
	g, ctx := errgroup.WithContext(ctx)
	g.Go(func() error { return chargeCard(ctx, id) })
	g.Go(func() error { return reserveStock(ctx, id) })
	if err := g.Wait(); err != nil {
		return err
	}
	return saveSummary(ctx, id)
}
```
::

<details>
<summary>Answer</summary>

`g, ctx := errgroup.WithContext(ctx)` **shadowed** the outer `ctx` variable! When `g.Wait()` finishes (even with `nil` error), `errgroup` calls its internal `cancel()` to clean up resources, leaving the shadowed `ctx` permanently canceled before `saveSummary(ctx, id)` runs.

Name the group context `gCtx` so the parent `ctx` stays intact for subsequent steps:

::code-wrapper{language="go"}
```go
g, gCtx := errgroup.WithContext(ctx)
g.Go(func() error { return chargeCard(gCtx, id) })
g.Go(func() error { return reserveStock(gCtx, id) })
if err := g.Wait(); err != nil { return err }
return saveSummary(ctx, id) // parent ctx is still alive!
```
::

</details>

## 📚 What's Next

→ [21 — Packages & Modules](/go/21-packages-and-modules) — Minimal Version Selection, `/v2+` semantic import versioning, `internal/` boundaries, `go.work`, and `go tool`.
