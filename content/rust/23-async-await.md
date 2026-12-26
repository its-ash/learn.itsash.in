---
title: "23 — Async/Await"
description: "Lazy futures, `join!`, `spawn`, timeouts, `spawn_blocking`, `Send`."
section: "Advanced"
tags: ["async", "await"]
---

# 23 — Async/Await

OS threads cost megabytes of stack memory and kernel context switches—fine for 16 CPU cores, terrible for 50,000 idle network sockets. `async`/`await` lets a handful of worker threads multiplex tens of thousands of I/O-bound tasks cooperatively. Under the hood, `rustc` compiles every `async fn` into a zero-allocation state-machine struct implementing `Future`: nothing runs until an executor (like **Tokio**) polls it, and every `.await` is a yield point where the thread can switch to another ready task.

**Practice goal** · Show when an async block actually starts.

## Quick prediction

What happens here, and why?

::code-wrapper{language="rust"}
```rust
let work = async { println!("sent") };
```
::

<details>
<summary>Check your reasoning</summary>

Prints **nothing**. Unlike JavaScript Promises or Go goroutines, Rust futures are **100% lazy**—constructing an `async` block or calling an `async fn` merely builds an inert state-machine value that does zero work until `.await`ed or polled.

</details>

## Runtime Setup & Lazy Futures

Rust's standard library provides the `Future` trait, while an external runtime like **Tokio** provides the event loop (epoll/kqueue/IOCP) and thread pool:

::code-wrapper{language="toml"}
```toml
[dependencies]
tokio = { version = "1", features = ["rt-multi-thread", "macros", "time", "sync"] }
```
::

`#[tokio::main]` wraps `async fn main()` in a blocking runtime entry point:

::code-wrapper{language="rust"}
```rust
use std::time::Duration;

async fn fetch(id: u32) -> String {
    tokio::time::sleep(Duration::from_millis(50)).await; // yields worker thread!
    format!("item-{id}")
}

#[tokio::main]
async fn main() {
    let _unused = fetch(1);      // lazy: does NOTHING (compiler warns #[must_use])
    println!("{}", fetch(2).await); // runs and prints "item-2"
}
```
::

## Sequential `.await` vs `join!` vs `tokio::spawn`

**❌ Naive**: Two `.await`s in sequence run one *after* the other (`50ms + 50ms = 100ms`).

**✅ Pro**: Use `tokio::join!` (or `try_join!`) to poll fixed futures concurrently on the same task, or `tokio::spawn` / `JoinSet` to schedule independent background tasks across worker threads:

::code-wrapper{language="rust"}
```rust
let (a, b) = tokio::join!(fetch(1), fetch(2)); // overlaps: ~50ms total!

let handle = tokio::spawn(async { 40 + 2 });   // independent multi-thread task
assert_eq!(handle.await.unwrap(), 42);
```
::

## Rule #1: Never Block an Async Worker Thread

Calling `std::thread::sleep`, synchronous `std::fs`, or a 200ms CPU hash loop inside `async` **parks or monopolizes the Tokio OS thread**, starving every other concurrent socket scheduled on that core!

Offload CPU-heavy or blocking synchronous libraries to Tokio's dedicated blocking pool with `spawn_blocking`:

::code-wrapper{language="rust"}
```rust
let digest = tokio::task::spawn_blocking(|| {
    (0..5_000_000u64).fold(0u64, u64::wrapping_add) // safe off the async pool
}).await.unwrap();
```
::

## Timeouts & Drop-Based Cancellation

Because futures are plain Rust structs, **cancelling a future is just dropping it**. `tokio::time::timeout` drops the inner future at its current `.await` point if the deadline expires:

::code-wrapper{language="rust"}
```rust
use std::time::Duration;
use tokio::time::{sleep, timeout};

let res = timeout(Duration::from_millis(20), sleep(Duration::from_secs(5))).await;
assert!(res.is_err()); // Err(Elapsed) — the 5s sleep was cancelled & dropped!
```
::

## Why `MutexGuard` Cannot Cross `.await`

`tokio::spawn` requires futures to be `Send` because a task suspended at `.await` on Thread 1 might resume on Thread 2. `std::sync::MutexGuard` is `!Send` (OS locks must unlock on the thread that locked them):

::code-wrapper{language="rust"}
```rust
let state = std::sync::Arc::new(std::sync::Mutex::new(0));
tokio::spawn(async move {
    let next = {
        let mut g = state.lock().unwrap();
        *g += 1;
        *g
    }; // ✅ `MutexGuard` dropped BEFORE `.await` — future stays `Send`!
    tokio::time::sleep(std::time::Duration::from_millis(10)).await;
    next
});
```
::

Only reach for `tokio::sync::Mutex` in the rare case where you genuinely must hold a lock *across* an asynchronous I/O `.await`.

## 💡 Tips & Tricks

- **Idiom**: Manage dynamic fan-out tasks with `tokio::task::JoinSet`—if the parent task errors or times out, dropping `JoinSet` automatically aborts all in-flight children (no orphaned background tasks!).
- **Safety**: Wrap every outbound network call in `tokio::time::timeout`; unbounded `.await`s leak tasks on blackholed TCP connections.
- **Performance**: Prefer `std::sync::Mutex` (scoped tightly with `{ ... }` before `.await`) over `tokio::sync::Mutex` for fast in-memory state updates.
- **Idiom**: Use native `async fn` in traits (stabilized in Rust 1.75+) for static generics; only reach for `#[async_trait]` when you specifically need `dyn Trait` boxing.

## ⚠️ Edge Cases & Gotchas

- **Detached `tokio::spawn` leaks on cancellation**: Dropping a `JoinHandle` does **not** cancel a spawned task—it keeps running detached in the background unless you call `handle.abort()` or use `JoinSet`.
- **Cancel safety in `tokio::select!`**: When one branch of `select!` wins, losing branches are dropped mid-flight. Partially read buffers inside non-cancel-safe futures are lost unless hoisted outside the `select!` loop.
- **Deadlocking `std::sync::Mutex` in `join!`**: Even inside a single-threaded runtime, holding a `std::sync::MutexGuard` across `.await` when another sibling branch tries to lock the same mutex deadlocks the executor thread.
- **Runtime shutdown**: When `async fn main` returns, Tokio immediately drops unawaited background tasks at their next `.await` point.

## 🔍 Spot the Bug

This endpoint fetches 10 user profiles cleanly, yet takes **1,000 ms** instead of **100 ms**. Why, and how does a pro fix it safely?

::code-wrapper{language="rust"}
```rust
async fn fetch_user(id: u32) -> String {
    tokio::time::sleep(std::time::Duration::from_millis(100)).await;
    format!("user-{id}")
}

async fn load_all() -> Vec<String> {
    let mut out = Vec::new();
    for id in 0..10 { out.push(fetch_user(id).await); }
    out
}
```
::

<details>
<summary>Answer</summary>

Putting `.await` *inside* the `for` loop serializes every request—request `1` doesn't even start until request `0` finishes (`10 × 100ms = 1000ms`).

Spawn into a `tokio::task::JoinSet` so all 10 requests fly concurrently (~100ms total) and auto-abort if `load_all()` itself is cancelled by a timeout:

::code-wrapper{language="rust"}
```rust
async fn load_all() -> Vec<String> {
    let mut set = tokio::task::JoinSet::new();
    for id in 0..10 { set.spawn(fetch_user(id)); }
    set.join_all().await
}
```
::

</details>
