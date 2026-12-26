---
title: "03 — Variables & Mutability"
description: "Immutability, shadowing, `const`, `static`."
section: "Foundations"
tags: ["variables", "mutability"]
---

# 03 — Variables & Mutability

In Rust, immutability is the default contract: when you read `let config = load();`, you know nothing twenty lines later can silently mutate `config` unless the author explicitly opted into `let mut`. Under the hood, `mut` is a property of the **variable binding** rather than the heap data itself, while **shadowing** (`let x = ...; let x = ...;`) creates a brand-new stack slot that can even change types as data transforms through a pipeline. Understanding how bindings interact with scope, drop order, and global state prevents subtle resource leaks and lock bugs.

**Practice goal** · Transform raw text into a typed value via shadowing, and tell apart immediate wildcard drops (`let _`) from scope-bound bindings (`let _guard`).

## Quick prediction

Does this compile, and what is `n`'s final type and value?

::code-wrapper{language="rust"}
```rust
let n = "42";
let n = n.len();
```
::

<details>
<summary>Check your reasoning</summary>

Compiles cleanly! The second `let n` **shadows** the first `&str` binding with a brand-new `usize` binding equal to `2`. Had you written `let mut n = "42"; n = n.len();`, it would fail with a type mismatch (`expected &str, found usize`).

</details>

## Immutable Bindings vs `let mut`

Bindings are immutable unless declared with `mut`:

::code-wrapper{language="rust"}
```rust
fn main() {
    let x = 5;
    // x = 6;       // error[E0384]: cannot assign twice to immutable variable `x`
    let mut y = 5;
    y += 1;
    println!("{x} {y}"); // 5 6
}
```
::

Because `mut` belongs to the **binding**, moving an immutable value into a `let mut` binding unlocks mutation — and moving a `mut` value into a plain `let` freezes it!

::code-wrapper{language="rust"}
```rust
fn main() {
    let v = vec![1, 2];
    let mut v = v; // move same Vec into a mutable binding (zero allocation)
    v.push(3);
    let v = v;     // freeze it again for the rest of the function!
    println!("{v:?}");
}
```
::

## Deferred Initialization (No Uninitialized Reads)

You can declare a binding first and initialize it across branches without `mut`, as long as the compiler can prove **every** reachable path assigns it once before first read:

::code-wrapper{language="rust"}
```rust
fn main() {
    let role;
    if std::env::args().len() > 1 {
        role = "cli";
    } else {
        role = "default";
    }
    println!("{role}"); // compiler verified both branches initialized `role`
}
```
::

## Shadowing & Scope Boundaries

Shadowing lets you refine raw input step by step without inventing throwaway names (`raw_port`, `trimmed_port`, `parsed_port`):

::code-wrapper{language="rust"}
```rust
fn main() {
    let port = " 8080\n";
    let port = port.trim();                // &str
    let port: u16 = port.parse().unwrap(); // u16
    println!("{}", port + 1);              // 8081
}
```
::

A shadow created inside an inner `{ ... }` block only hides the outer binding until that block ends — it never overwrites the outer variable:

::code-wrapper{language="rust"}
```rust
fn main() {
    let x = 5;
    {
        let x = x * 10;
        println!("inner: {x}"); // 50
    }
    println!("outer: {x}");     // 5 (untouched!)
}
```
::

## The Drop Trap: Shadowing vs `let _` vs `let _x`

Shadowing hides a name, **not** the underlying value — the old value stays alive on the stack until the block exits, dropping in **reverse** creation order (LIFO). Even trickier: `let _ = val;` does **not** bind `val` at all and drops it immediately on that line!

::code-wrapper{language="rust"}
```rust
struct Tag(&'static str);
impl Drop for Tag {
    fn drop(&mut self) { println!("drop {}", self.0); }
}

fn main() {
    let x = Tag("1-first");
    let x = Tag("2-shadow"); // "1-first" is hidden, NOT dropped yet!
    let _ = Tag("3-wild");   // `_` drops IMMEDIATELY right here!
    let _k = Tag("4-named"); // `_k` binds until end of scope
    println!("body done ({})", x.0);
}
```
::

Running this prints `drop 3-wild` **before** `body done`, and then `drop 4-named`, `drop 2-shadow`, `drop 1-first` at the closing brace.

## `const`, `static`, and Safe Global State

| Feature | `let` | `const` | `static` |
|---|---|---|---|
| Type annotation | Inferred or explicit | **Required** | **Required** |
| Evaluated when | Runtime | Compile time (`const` context) | Compile time (or lazy wrapper) |
| Memory address | Stack slot | Inlined at every call site | Single fixed global address |

**❌ Naive**: Reaching for `static mut` for global counters or caches. In Rust Edition 2024, taking `&` or `&mut` to a `static mut` is a hard error by default because concurrent access causes instant Undefined Behavior.

::code-wrapper{language="rust"}
```rust
static mut HITS: u64 = 0;
// unsafe { let r = &HITS; } // error[E0133] / deny(static_mut_refs) in Edition 2024!
```
::

**✅ Pro**: Use lock-free atomics for counters/flags, and `std::sync::LazyLock` (or `OnceLock`) for one-time runtime initialization:

::code-wrapper{language="rust"}
```rust
use std::sync::LazyLock;
use std::sync::atomic::{AtomicU64, Ordering};

static HITS: AtomicU64 = AtomicU64::new(0);
static APP_ID: LazyLock<String> = LazyLock::new(|| format!("pid-{}", std::process::id()));

fn main() {
    HITS.fetch_add(1, Ordering::Relaxed);
    println!("{} hits={}", *APP_ID, HITS.load(Ordering::Relaxed));
}
```
::

## Early Unpacking with `let ... else`

When a pattern *must* match to continue, `let ... else` binds variables in the outer scope without rightward indentation drift. The `else` block **must diverge** (`return`, `break`, `continue`, or `panic!`):

::code-wrapper{language="rust"}
```rust
fn parse_header(line: &str) -> Option<(&str, &str)> {
    let Some((k, v)) = line.split_once(':') else {
        return None;
    };
    Some((k.trim(), v.trim()))
}
```
::

## 💡 Tips & Tricks

- **Debug**: Wrap any sub-expression in `dbg!(x * 2)` — it prints the file, line, expression text, and value to `stderr`, then returns ownership of the value right back into your calculation.
- **Idiom**: Mutate inside a short setup block or freeze after mutation (`let v = v;`) so accidental writes later in the function cannot compile.
- **Clarity**: Use numeric underscores (`const TIMEOUT_MS: u64 = 30_000;`) so magnitudes are readable at a glance.
- **Modern Stdlib**: Prefer `std::sync::LazyLock` (stabilized in std) over older external crates like `lazy_static!` or `once_cell`.

## ⚠️ Edge Cases & Gotchas

- **Concurrency Bug (`let _ = mutex.lock()`)**: Writing `let _ = mtx.lock().unwrap();` acquires the lock and **immediately drops and unlocks it on the same line**! Always bind a named guard (`let _guard = mtx.lock().unwrap();`) so the lock stays held until the scope exits.
- **Memory Retention**: Shadowing a huge `let buf = vec![0u8; 100_000_000];` with `let buf = buf.len();` does **not** free the 100 MB vector until the block ends — call `drop(buf)` explicitly before shadowing if you need the RAM back early.
- **`const` Interior Mutability Trap**: Because `const` values are copied/inlined at every usage site, mutating an `AtomicUsize` declared as `const` mutates a temporary copy and throws it away! Atomics and `LazyLock` must always be `static`.
- **Type Lock**: `let mut x = 1;` never allows `x = "one";` — only shadowing (`let x = "one";`) creates a new binding with a new type.

## 🔍 Spot the Bug

A developer wrote a helper meant to hold a guard active while `step()` executes, yet two threads enter `step()` simultaneously! Why?

::code-wrapper{language="rust"}
```rust
use std::sync::Mutex;
static LOCK: Mutex<()> = Mutex::new(());

fn process(step: fn()) {
    let _ = LOCK.lock().unwrap();
    step();
}
```
::

<details>
<summary>Answer</summary>

`let _ = ...` is the wildcard discard pattern — it never binds the `MutexGuard` to a stack variable, so the guard is dropped (unlocking `LOCK`) **before** `step()` even begins!

Fix: bind it to an underscore-prefixed identifier so it lives until the closing `}` of `process()`:

::code-wrapper{language="rust"}
```rust
fn process(step: fn()) {
    let _guard = LOCK.lock().unwrap(); // held until `process()` returns!
    step();
}
```
::

</details>
