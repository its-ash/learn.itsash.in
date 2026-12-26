---
title: "27 — Attributes & `cfg`"
description: "`#[cfg]`, `#[derive]`, lints, `#[non_exhaustive]`."
section: "Advanced"
tags: ["attributes", "cfg"]
---

# 27 — Attributes & `cfg`

Attributes are compile-time annotations (`#[...]`) that steer how `rustc` generates code, enforces lints, lays out memory, and strips platform-specific items out of the syntax tree. In real systems, they let one codebase compile cleanly across Linux, macOS, Windows, and WebAssembly while keeping test helpers and unused drivers completely out of production binaries. Under the hood, a pro treats `#[derive]` and `#[cfg]` as AST passes that run *before* type checking—if an item's `#[cfg]` evaluates to `false`, the compiler erases it as if you never typed it.

**Practice goal** · Keep a test helper out of release builds and guard platform-specific calls without breaking cross-platform compilation.

## Quick prediction

What happens when an integration test in `tests/api.rs` tries to call `mycrate::fixture()`, and why?

::code-wrapper{language="rust"}
```rust
#[cfg(test)]
pub fn fixture() -> &'static str { "seed" }
```
::

<details>
<summary>Check your reasoning</summary>

It fails to compile (`cannot find function fixture`). `#[cfg(test)]` is only active when compiling a crate's *own* unit-test harness (`cargo test --lib`). Integration tests in `tests/` are separate crates that link against the normal library build—where `fixture()` was stripped out. Put shared integration fixtures in `tests/common/mod.rs` or behind a Cargo feature instead.

</details>

## Outer vs Inner Attributes

Outer attributes (`#[...]`) attach to the **next item**; inner attributes (`#![...]`, with `!`) attach to the **enclosing module or crate root**.

::code-wrapper{language="rust"}
```rust
#![warn(missing_debug_implementations)] // inner: applies to the whole crate/module

#[derive(Debug)]                        // outer: applies only to `Point`
pub struct Point { pub x: i32, pub y: i32 }
```
::

## `#[derive]` & Declaration-Order Traps

`#[derive]` expands trait boilerplate at compile time. For `Default` on enums, mark one unit variant with `#[default]`.

::code-wrapper{language="rust"}
```rust
#[derive(Debug, Default, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash)]
enum Priority {
    Low,
    #[default]
    Normal,
    Critical,
}

fn main() {
    assert_eq!(Priority::default(), Priority::Normal);
    assert!(Priority::Low < Priority::Critical); // derived Ord uses top-to-bottom order
}
```
::

**❌ Naive reorder**: Moving `Critical` to the top of `enum Priority` for readability silently flips `Priority::Critical < Priority::Low` to `true`, breaking priority queues and `sort()`. Implement `Ord` manually or test ordering explicitly when variant order carries business meaning.

## Lint Control: `#[expect]` Over `#[allow]`

Rust provides four lint levels, plus `#[expect]` (stabilized in Rust 1.81) so suppressed warnings never go stale:

| Attribute | Compiler Behavior |
|---|---|
| `#[allow(lint)]` | Silences the lint forever—even after the underlying issue is fixed. |
| `#[expect(lint, reason = "...")]` | Silences the lint now, and **warns** once the code no longer triggers it. |
| `#[warn(lint)]` | Emits a compiler warning (default for most lints). |
| `#[deny(lint)]` | Turns the lint into a hard error, overridable locally by inner `#[allow]`/`#[expect]`. |
| `#[forbid(lint)]` | Turns the lint into a hard error that **cannot** be overridden anywhere inside. |

::code-wrapper{language="rust"}
```rust
#[expect(dead_code, reason = "wired up in the Linux epoll backend next")]
fn poll_ready() -> bool { true }
```
::

## Guiding Callers: `#[must_use]`, `#[deprecated]`, `#[non_exhaustive]`

Library authors use attributes to prevent callers from ignoring return values or breaking when new enum variants arrive:

::code-wrapper{language="rust"}
```rust
#[must_use = "ignoring a Guard unlocks or drops the resource immediately"]
pub fn validate_token(tok: &str) -> bool { !tok.is_empty() }

#[deprecated(since = "2.1.0", note = "use `validate_token` instead")]
pub fn check_tok(tok: &str) -> bool { validate_token(tok) }

#[non_exhaustive] // downstream crates MUST include a `_ =>` wildcard arm
pub enum ApiError { Timeout, Unauthorized }
```
::

Calling `validate_token("abc");` without binding or checking the `bool` emits an immediate unused-return warning; writing `let _ = validate_token("abc");` explicitly opts out.

## Conditional Compilation with `#[cfg]` and `#[cfg_attr]`

Code gated by a false `#[cfg(...)]` is stripped from the AST before name resolution and type checking. Combine predicates with `all(...)`, `any(...)`, and `not(...)`:

| Predicate | Active When |
|---|---|
| `test` | Compiling unit tests (`rustc --test`) |
| `debug_assertions` | Unoptimized/dev builds (off in `--release` unless enabled in profile) |
| `unix` / `windows` | Target belongs to POSIX/Unix or Windows OS family |
| `target_os = "linux"` | Exact target OS (`"macos"`, `"windows"`, `"freebsd"`, `"android"`) |
| `target_arch = "aarch64"` | CPU architecture (`"x86_64"`, `"wasm32"`, `"riscv64"`) |
| `target_pointer_width = "64"` | 64-bit pointer targets (`"32"`, `"64"`) |
| `feature = "serde"` | Cargo feature `"serde"` is enabled (Chapter 28) |

::code-wrapper{language="rust"}
```rust
#[cfg(unix)]
fn newline() -> &'static str { "\n" }

#[cfg(windows)]
fn newline() -> &'static str { "\r\n" }

// `cfg_attr` conditionally applies another attribute (e.g. optional serde derive):
#[cfg_attr(feature = "serde", derive(serde::Serialize, serde::Deserialize))]
pub struct Packet { pub id: u64 }
```
::

## `#[cfg(...)]` vs `cfg!(...)` Macro

**❌ Naive**: Using `if cfg!(windows)` to call a function that only exists on Windows.

::code-wrapper{language="rust"}
```rust
#[cfg(windows)]
fn win32_handle() -> u32 { 1 }

fn bad() {
    // error[E0425] on Linux/macOS: `cfg!()` becomes `if false`,
    // so `rustc` STILL type-checks `win32_handle()`!
    // if cfg!(windows) { let _ = win32_handle(); }
}
```
::

**✅ Pro**: Gate platform-only symbols with `#[cfg]`, and save `cfg!()` for runtime booleans where **both** branches compile everywhere.

::code-wrapper{language="rust"}
```rust
fn good() {
    #[cfg(windows)]
    let _ = win32_handle(); // erased completely on Linux/macOS

    let mode = if cfg!(debug_assertions) { "dev" } else { "prod" };
    println!("{mode}");
}
```
::

## Layout & Optimization Attributes

Low-level attributes control function inlining and struct layout across FFI boundaries:

::code-wrapper{language="rust"}
```rust
#[inline]                // lets LLVM inline across crate boundaries
pub const fn align_up(n: usize) -> usize { (n + 7) & !7 }

#[repr(transparent)]     // guaranteed identical ABI layout to `u64`
pub struct UserId(pub u64);

#[repr(C)]               // predictable C field order & alignment for FFI
pub struct FrameHeader { pub tag: u8, pub len: u32 }
```
::

## 💡 Tips & Tricks

- **Debug**: Run `rustc --print cfg` (or add `--target wasm32-unknown-unknown`) to inspect every built-in `cfg` key active for a target.
- **Idiom**: Prefer `#[expect(lint, reason = "...")]` over `#[allow(lint)]` so tech debt notifies you the moment it becomes obsolete.
- **Safety**: Centralize crate lints in `Cargo.toml` under `[lints.rust]` / `[lints.clippy]` rather than pasting `#![warn(...)]` headers in every crate.
- **Idiom**: Never put `#![deny(warnings)]` inside library source—a new compiler release adding a harmless lint would break every user's build. Pass `RUSTFLAGS="-D warnings"` in CI instead.
- **Performance**: Put `#[must_use]` on custom `Result`-like types, builders, and RAII guards so dropped work never slips past code review.

## ⚠️ Edge Cases & Gotchas

- **Portability**: `#[cfg(not(target_os = "linux"))]` does **not** mean Windows—it also matches macOS, iOS, FreeBSD, Android, and `wasm32`. Match positive targets (`#[cfg(windows)]`) and end with `#[cfg(not(any(...)))] compile_error!("unsupported target");` when required.
- **Safety**: `#[cfg(debug_assertions)]` vanishes in `cargo build --release`. Never place input validation, auth checks, or side-effecting state transitions inside it.
- **Ordering**: Reordering fields in a `#[derive(PartialOrd, Ord)]` struct or variants in a derived enum silently alters `<`, `>`, `BTreeMap` key order, and `.sort()`.
- **Tooling**: Misspelled conditions like `#[cfg(featrue = "tls")]` evaluate to `false`. Modern `rustc` (1.80+ `check-cfg`) emits `unexpected cfg condition name`—treat that warning as a bug.
- **Visibility**: `#[non_exhaustive]` on a `pub struct` prevents external crates from constructing it with struct-literal syntax (`Config { a: 1 }`) or exhaustively destructuring it without `..`.
- **Irrevocable Lints**: `#![forbid(unsafe_code)]` at crate root blocks `#[allow(unsafe_code)]` everywhere in the crate, including macro expansions.

## 🔍 Spot the Bug

Why does this withdrawal guard pass every unit test in `cargo test` yet allow negative transfers in production?

::code-wrapper{language="rust"}
```rust
pub fn withdraw(balance: i64, amount: i64) -> Option<i64> {
    #[cfg(debug_assertions)]
    if amount <= 0 {
        return None;
    }
    (balance >= amount).then_some(balance - amount)
}
```
::

<details>
<summary>Answer</summary>

`cargo test` compiles in dev mode where `debug_assertions` is `true`, so `withdraw(100, -50)` returns `None` in tests. In `cargo build --release`, `debug_assertions` is `false`, `rustc` strips the `if amount <= 0` block completely, and `withdraw(100, -50)` computes `100 - (-50) = Some(150)`—minting money out of thin air!

Keep security and domain validation unconditional in all builds:

::code-wrapper{language="rust"}
```rust
pub fn withdraw(balance: i64, amount: i64) -> Option<i64> {
    if amount <= 0 || balance < amount {
        return None;
    }
    balance.checked_sub(amount)
}
```
::

</details>
