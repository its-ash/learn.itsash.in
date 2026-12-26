---
title: "22 — Concurrency"
description: "`Send`/`Sync`, threads, channels, atomics."
section: "Advanced"
tags: ["concurrency"]
---

# 22 — Concurrency

In C++ or Go, two threads mutating the same map or vector without a lock silently corrupt memory at 3 AM in production. Rust turns concurrency rules into ordinary type checking via two auto-implemented marker traits: `Send` (safe to transfer ownership to another thread) and `Sync` (safe to share `&T` across threads simultaneously). Under the hood, OS threads still share a flat address space with zero runtime supervision—the compiler simply refuses to build any thread spawn where unsynchronized aliasing could race.

**Practice goal** · Propagate a worker failure to its caller.

## Quick prediction

What happens here, and why?

::code-wrapper{language="rust"}
```rust
let h = std::thread::spawn(|| 42); println!("{:?}", h.join());
```
::

<details>
<summary>Check your reasoning</summary>

Prints `Ok(42)`. `JoinHandle::join()` blocks until the OS thread exits and returns `Result<T, Box<dyn Any + Send>>`—isolating any panic inside the worker thread as an `Err` rather than crashing the caller automatically.

</details>

## `Send` and `Sync` at a Glance

| Type | `Send`? | `Sync`? | Why |
|---|---|---|---|
| Primitives, `String`, `Vec<T>` | Yes | Yes | Owned data with no unsynchronized interior mutation |
| `Rc<T>` | **No** | **No** | Non-atomic reference count races across cores |
| `Cell<T>` / `RefCell<T>` | Yes (if `T: Send`) | **No** | Non-atomic mutation behind `&T` |
| `Arc<T>` | Yes (if `T: Send + Sync`) | Yes (if `T: Send + Sync`) | Atomic reference count; shared `&T` access |
| `Mutex<T>` | Yes (if `T: Send`) | Yes (if `T: Send`) | OS/futex lock serializes access behind `&Mutex<T>` |

## Spawning Threads vs `thread::scope`

`thread::spawn` requires a `'static` closure (often using `move`) because an detached thread could outlive the stack frame that spawned it:

::code-wrapper{language="rust"}
```rust
let nums = vec![1, 2, 3, 4];
let handle = std::thread::spawn(move || nums.iter().sum::<i32>());
assert_eq!(handle.join().unwrap(), 10);
```
::

When workers finish *before* your function returns, `std::thread::scope` lets threads **borrow local stack variables directly** without `Arc` or `.clone()`—auto-joining every thread before the scope exits:

::code-wrapper{language="rust"}
```rust
let data = [10, 20, 30, 40];
std::thread::scope(|s| {
    s.spawn(|| println!("left: {}", data[..2].iter().sum::<i32>()));
    s.spawn(|| println!("right: {}", data[2..].iter().sum::<i32>()));
}); // guaranteed joined here; `data` is safe to mutate or drop next
```
::

## Shared State: `Arc<Mutex<T>>`

In Rust, a `Mutex<T>` *contains* the data `T`—you literally cannot reach `T` without locking first, and unlocking happens automatically when `MutexGuard` drops:

::code-wrapper{language="rust"}
```rust
use std::{sync::{Arc, Mutex}, thread};

let total = Arc::new(Mutex::new(0));
thread::scope(|s| {
    for _ in 0..4 {
        let c = Arc::clone(&total);
        s.spawn(move || *c.lock().unwrap() += 1); // guard drops at `;`
    }
});
assert_eq!(*total.lock().unwrap(), 4);
```
::

### Guard Lifetime & Deadlock Trap

**❌ Naive**: Binding a `MutexGuard` across slow work—or locking the same `Mutex` a second time on the same thread—stalls other threads or **deadlocks forever**:

::code-wrapper{language="rust"}
```rust
let m = std::sync::Mutex::new(vec![1]);
// let _g = m.lock().unwrap();
// m.lock().unwrap().push(2); // DEADLOCK: std::sync::Mutex is not re-entrant!
```
::

**✅ Pro**: Extract or mutate inside a tiny statement/block so the guard drops immediately, and handle lock poisoning if a worker might panic while holding the lock:

::code-wrapper{language="rust"}
```rust
let m = std::sync::Mutex::new(vec![1, 2]);
let len = m.lock().unwrap_or_else(|e| e.into_inner()).len(); // guard drops at `;`
m.lock().unwrap().push(len);
```
::

## Message Passing: Bounded Channels

Prefer bounded `mpsc::sync_channel(cap)` in production so fast producers apply backpressure instead of exhausting RAM. Remember to drop the original `tx` so `rx` knows no more messages can arrive:

::code-wrapper{language="rust"}
```rust
let (tx, rx) = std::sync::mpsc::sync_channel(8);
for id in 0..3 {
    let tx = tx.clone();
    std::thread::spawn(move || tx.send(id * 10).unwrap());
}
drop(tx); // crucial: closes channel once the 3 worker clones drop
let mut out: Vec<_> = rx.into_iter().collect();
out.sort_unstable();
assert_eq!(out, [0, 10, 20]);
```
::

## Lock-Free Atomics for Counters & Flags

For single primitive counters or shutdown flags, `std::sync::atomic` compiles directly to CPU atomic instructions (`LOCK XADD` / `LDADD`) without OS mutex overhead:

::code-wrapper{language="rust"}
```rust
use std::sync::atomic::{AtomicUsize, Ordering};

let hits = AtomicUsize::new(0);
std::thread::scope(|s| {
    for _ in 0..4 { s.spawn(|| { hits.fetch_add(1, Ordering::Relaxed); }); }
});
assert_eq!(hits.load(Ordering::Relaxed), 4);
```
::

## 💡 Tips & Tricks

- **Idiom**: Reach for `std::thread::scope` before `Arc::new(...)` whenever worker lifetimes fit cleanly inside one stack frame.
- **Performance**: Use `AtomicBool` / `AtomicU64` for metrics and flags, `RwLock<T>` for read-heavy configs, and `Mutex<T>` for general shared state.
- **Safety**: Enforce bounded channels (`sync_channel(N)`) at thread boundaries so sudden traffic spikes apply backpressure instead of OOM-killing your service.
- **Idiom**: Keep `MutexGuard` scopes tight—never do network I/O, disk reads, or sleeps while holding a lock.

## ⚠️ Edge Cases & Gotchas

- **Deadlocks are safe Rust**: Rust guarantees **zero data races** (UB), not zero deadlocks or race conditions. Locking `Mutex A` then `Mutex B` on thread 1 while thread 2 locks `B` then `A` hangs forever.
- **Process exit kills detached threads**: Returning from `main()` terminates all unjoined `thread::spawn` workers mid-instruction without running their `Drop` destructors.
- **`let _ = m.lock()` drops instantly**: Wildcard `_` does not bind a variable, so `let _ = m.lock().unwrap();` unlocks on the exact same line (use `let _guard = ...;` if needed; `rustc` warns on `let _`).
- **Mutex poisoning**: If a thread panics while holding a `MutexGuard`, future `.lock()` calls return `Err(PoisonError)`. Recover the inner guard with `.unwrap_or_else(|e| e.into_inner())` if invariants remain intact.

## 🔍 Spot the Bug

Why does this program print all three numbers and then hang forever without printing `"done"`?

::code-wrapper{language="rust"}
```rust
fn main() {
    let (tx, rx) = std::sync::mpsc::channel();
    for i in 0..3 {
        let tx = tx.clone();
        std::thread::spawn(move || tx.send(i).unwrap());
    }
    for msg in rx { println!("got {msg}"); }
    println!("done");
}
```
::

<details>
<summary>Answer</summary>

Iterating over `rx` (`for msg in rx`) blocks until **every** `Sender` handle has been dropped. Each worker moves and drops its cloned `tx`, *but the original `tx` in `main` is still alive on the stack*, so `rx` waits forever for a 4th message.

Add `drop(tx);` right before `for msg in rx` (or construct workers inside a helper block that owns and drops `tx`).

</details>
