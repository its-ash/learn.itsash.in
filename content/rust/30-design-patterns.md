---
title: "30 — Design Patterns in Rust"
description: "Builder, typestate, newtype, RAII."
section: "Advanced"
tags: ["design", "patterns"]
---

# 30 — Design Patterns in Rust

Classic object-oriented patterns often work around shared mutable state and deep inheritance trees; Rust's patterns instead leverage ownership, affine move semantics, and privacy boundaries to make illegal states unrepresentable. In production Rust, a well-placed newtype, builder, typestate machine, or RAII guard eliminates entire categories of runtime bugs—like using an unauthenticated socket, skipping email normalization, or leaking a lock on early `?` return. Under the hood, a pro turns runtime `if` checks into zero-sized types and module-private constructors that disappear completely once compiled.

**Practice goal** · Turn runtime preconditions into compile-time guarantees using smart constructors, builders, typestate transitions, `Cow`, and RAII guards.

## Quick prediction

Look closely at the two `let` bindings inside `main`. In what exact order do `"A"`, `"B"`, and `"work"` print?

::code-wrapper{language="rust"}
```rust
struct Guard(&'static str);
impl Drop for Guard { fn drop(&mut self) { println!("{}", self.0); } }

fn main() {
    let _ = Guard("A");
    let _g = Guard("B");
    println!("work");
}
```
::

<details>
<summary>Check your reasoning</summary>

It prints **`A`**, then **`work`**, then **`B`**. In Rust, `let _ = expr;` is a wildcard pattern that **does not bind** the value to any variable, so `Guard("A")` is dropped *immediately* at the semicolon! Naming it `let _g = ...` binds ownership for the rest of the lexical scope, dropping `"B"` at the closing brace.

</details>

## Parse, Don't Validate: Newtype + Smart Constructor

Instead of scattering `if !is_valid_port(p)` checks across twenty functions, wrap the primitive in a struct with a **private field** so the *only* way to obtain an instance is through a validating constructor:

::code-wrapper{language="rust"}
```rust
pub mod net {
    #[derive(Debug, Clone, Copy, PartialEq, Eq)]
    pub struct NonZeroPort(u16); // private inner `u16`!

    impl NonZeroPort {
        pub fn new(port: u16) -> Option<Self> {
            (port != 0).then_some(Self(port))
        }
        pub fn get(self) -> u16 { self.0 }
    }
}
```
::

Any downstream function accepting `port: net::NonZeroPort` never has to re-check `port == 0`—and writing `NonZeroPort(0)` outside `mod net` is a compile error (`E0603`).

## Builder Pattern (Required vs Optional Inputs)

Rust intentionally omits optional and keyword function arguments. When a struct has more than two or three optional settings, use a consuming builder—and take **required** inputs directly in `new()` so callers cannot forget them:

::code-wrapper{language="rust"}
```rust
#[derive(Debug)]
pub struct Client { url: String, timeout_ms: u64, retries: u8 }

pub struct ClientBuilder(Client);

impl ClientBuilder {
    pub fn new(url: impl Into<String>) -> Self { // required field enforced at compile time
        Self(Client { url: url.into(), timeout_ms: 5_000, retries: 3 })
    }
    #[must_use]
    pub fn timeout_ms(mut self, ms: u64) -> Self { self.0.timeout_ms = ms; self }
    #[must_use]
    pub fn retries(mut self, n: u8) -> Self { self.0.retries = n; self }
    pub fn build(self) -> Client { self.0 }
}
```
::

**Why not `Option` for required fields?** Storing `url: Option<String>` on the builder and calling `.unwrap()` or returning `Result` inside `.build()` pushes a missing-argument mistake from compile time to runtime.

## Typestate: Enforcing Protocol Order at Compile Time

By taking `self` **by value** and returning a differently parameterized type (`Conn<Authed>`), move semantics consume the old state so out-of-order or double transitions simply cannot compile:

::code-wrapper{language="rust"}
```rust
use std::marker::PhantomData;

pub enum Raw {}
pub enum Authed {}

pub struct Conn<State> { fd: i32, _state: PhantomData<State> }

impl Conn<Raw> {
    pub fn connect(fd: i32) -> Self { Self { fd, _state: PhantomData } }
    pub fn login(self, token: &str) -> Result<Conn<Authed>, &'static str> {
        (!token.is_empty()).then_some(Conn { fd: self.fd, _state: PhantomData }).ok_or("bad token")
    }
}

impl Conn<Authed> {
    pub fn query(&self, sql: &str) -> String { format!("fd={} sql={sql}", self.fd) }
}
```
::

Calling `Conn::connect(3).query("SELECT 1")` fails with `no method named query found for struct Conn<Raw>`, and once `.login(...)` succeeds, the old `Conn<Raw>` has been moved and cannot log in twice.

## RAII Guards (Deterministic Cleanup)

Rust has no `try / finally`. Instead, tie cleanup to a guard struct's `Drop` implementation—it runs automatically on normal exit, early `return`, `?` error propagation, and unwinding panics:

::code-wrapper{language="rust"}
```rust
use std::sync::atomic::{AtomicUsize, Ordering};

pub struct ActiveGauge<'a>(&'a AtomicUsize);

impl<'a> ActiveGauge<'a> {
    #[must_use = "bind the guard (`let _g = ...`) so it lives for the whole scope"]
    pub fn enter(counter: &'a AtomicUsize) -> Self {
        counter.fetch_add(1, Ordering::Relaxed);
        Self(counter)
    }
}

impl Drop for ActiveGauge<'_> {
    fn drop(&mut self) { self.0.fetch_sub(1, Ordering::Relaxed); }
}
```
::

## Conditional Allocation with `Cow<'a, B>`

When a function *usually* returns an unchanged borrowed slice (`99%` fast path) and *rarely* allocates a modified copy (`1%` slow path), return `std::borrow::Cow<'_, str>` (Clone-on-Write) instead of unconditionally allocating a `String`:

::code-wrapper{language="rust"}
```rust
use std::borrow::Cow;

pub fn sanitize_slug(raw: &str) -> Cow<'_, str> {
    if raw.bytes().any(|b| b == b' ') {
        Cow::Owned(raw.replace(' ', "-")) // allocates ONLY when spaces exist
    } else {
        Cow::Borrowed(raw)                // zero heap allocations!
    }
}
```
::

## Conversions (`From` / `TryFrom`) & Extension Traits

Two idiomatic glue patterns tie Rust APIs together without inheritance:

| Pattern | Rule of Thumb | Why Pros Use It |
|---|---|---|
| `impl From<A> for B` | Always implement `From` (or `TryFrom`), **never** `Into` directly. | The standard library's blanket impl grants `Into` automatically **and** wires into `?` error conversion. |
| **Extension Trait** | Define a local `pub trait StrExt` and implement it for foreign `str` or `[T]`. | Cleanly adds domain methods (`"hi".redact()`) to std/third-party types while obeying the orphan rule. |

::code-wrapper{language="rust"}
```rust
pub trait SliceExt<T> { fn second(&self) -> Option<&T>; }
impl<T> SliceExt<T> for [T] {
    fn second(&self) -> Option<&T> { self.get(1) }
}
```
::

## 💡 Tips & Tricks

- **Performance**: Use `.unwrap_or_else(|| expensive())` instead of `.unwrap_or(expensive())`—eager arguments are evaluated *before* calling `unwrap_or`, wasting allocations even on `Some`/`Ok`!
- **Idiom**: Combine `#[derive(Default)]` with struct update syntax (`Config { retries: 5, ..Default::default() }`) when a flat config struct has sensible defaults for every field and no private invariants.
- **Safety**: Seal public extension traits (via a private supertrait `trait Sealed {}`) when downstream users are meant to *call* the trait methods but never *implement* them for new types.
- **Idiom**: Prefer closures (`impl Fn(&Event) -> bool`) for single-method strategies; graduate to a dedicated trait only when a strategy bundles multiple coordinated methods or associated types.
- **Anti-Pattern**: Never abuse `impl Deref` to simulate OOP class inheritance—`Deref` is strictly for smart pointers (`Box`, `Arc`, `MutexGuard`), and misusing it creates baffling method-resolution surprises.

## ⚠️ Edge Cases & Gotchas

- **Privacy Leak**: Putting `pub` on a newtype's inner field (`pub struct Email(pub String);`) or defining callers inside the *same* module (where private fields are accessible!) bypasses smart-constructor validation. Isolate validated newtypes in their own tiny sub-module.
- **Immediate Drop**: `let _ = mutex.lock().unwrap();` unlocks the mutex on that exact line before the protected code runs! Always bind guards to a named variable (`let _guard = ...;`).
- **`mem::forget` & `Drop`**: `Drop` is guaranteed to run on scope exit and unwind, **except** if someone calls `std::mem::forget`, creates an `Rc` cycle, or triggers `panic = "abort"`. Never rely on `Drop` alone for memory-safety soundness in `unsafe` code.
- **Typestate Borrowing**: If a typestate transition takes `&mut self` instead of `self` by value, the type cannot change and callers can repeat invalid transitions.

## 🔍 Spot the Bug

This rate-limit token validator defines a smart constructor `ApiKey::parse`, yet unauthorized empty keys keep reaching `charge_customer` in production. What broke the invariant?

::code-wrapper{language="rust"}
```rust
#[derive(Debug)]
pub struct ApiKey(pub String);

impl ApiKey {
    pub fn parse(raw: &str) -> Option<Self> {
        let trimmed = raw.trim();
        (trimmed.starts_with("sk_") && trimmed.len() > 10).then(|| Self(trimmed.into()))
    }
}

pub fn charge_customer(key: &ApiKey, cents: u64) { /* ... */ }
```
::

<details>
<summary>Answer</summary>

Two holes let unvalidated strings slip straight past `ApiKey::parse`:

1. The tuple field is declared **`pub String`**, so *any* crate or teammate can construct `ApiKey(String::new())` directly without calling `parse`.
2. Even after removing `pub` from `String`, any function living in the **same module** as `ApiKey` can still access private fields—so put `ApiKey` inside its own small `mod api_key` and expose a read-only `as_str(&self) -> &str` getter:

::code-wrapper{language="rust"}
```rust
mod api_key {
    #[derive(Debug)]
    pub struct ApiKey(String);

    impl ApiKey {
        pub fn parse(raw: &str) -> Option<Self> {
            let s = raw.trim();
            (s.starts_with("sk_") && s.len() > 10).then(|| Self(s.into()))
        }
        pub fn as_str(&self) -> &str { &self.0 }
    }
}
```
::

</details>
