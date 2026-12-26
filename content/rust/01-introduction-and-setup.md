---
title: "01 — Introduction & Setup"
description: "Toolchain, cargo, project layout."
section: "Foundations"
tags: ["introduction", "setup"]
---

# 01 — Introduction & Setup

Rust compiles directly to native machine code with zero garbage collector and zero runtime memory overhead. Under the hood, `rustc` enforces memory lifetime and thread-safety rules before emitting LLVM machine instructions — turning C-style crashes (use-after-free, buffer overruns, data races) into clear compile-time errors. Professionals also pay close attention to **build profiles**, because debug and release binaries compile the exact same source code with different runtime checks and optimization passes.

**Practice goal** · Compare debug assertions and integer overflow behavior across debug and release build profiles.

## Quick prediction

What happens here when you run `cargo run` versus `cargo run --release`, and why?

::code-wrapper{language="rust"}
```rust
println!("{}", cfg!(debug_assertions));
```
::

<details>
<summary>Check your reasoning</summary>

Prints `true` in a development build (`cargo run`) and `false` in a release build (`cargo run --release`). Build profiles control optimization level, debug symbols, and whether `debug_assertions` (including runtime integer overflow panics) are enabled.

</details>

## Install the Toolchain

`rustup` manages compiler versions (`stable`, `beta`, `nightly`) and cross-compilation targets, while `cargo` builds, tests, lints, and manages dependencies.

::code-wrapper{language="bash"}
```bash
curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs | sh
rustc --version && cargo --version
rustup update stable
```
::

## Your First Program & Deterministic Cleanup

Unlike garbage-collected languages that free memory "sometime later", Rust frees heap memory deterministically at the exact closing brace `}` where its owner goes out of scope.

::code-wrapper{language="rust"}
```rust
fn main() {
    let v = vec![1, 2, 3];
    println!("{v:?}");
} // `v`'s heap buffer is freed right here
```
::

Compile and run a standalone file directly with `rustc` (for real projects, you will use `cargo`):

::code-wrapper{language="bash"}
```bash
rustc main.rs && ./main
```
::

If you free a value early and try to read it afterward, the compiler blocks the build before an executable can even be created:

::code-wrapper{language="rust"}
```rust
fn main() {
    let s = String::from("hi");
    drop(s);
    println!("{s}"); // error[E0382]: borrow of moved value: `s`
}
```
::

## Debug vs Release — Same Source, Different Runtime Rules

Cargo provides two primary build profiles out of the box:

| Command | Profile | Compile Speed | Binary Speed | Overflow & `debug_assert!` |
|---|---|---|---|---|
| `cargo build` | `dev` (debug) | Fast (`opt-level = 0`) | Unoptimized | Panics immediately |
| `cargo build --release` | `release` | Slower (`opt-level = 3`) | Native peak speed | Wraps two's-complement / stripped |

If an overflow is visible at **compile time**, `rustc` rejects it in every profile:

::code-wrapper{language="rust"}
```rust
fn main() {
    let x: u8 = 250 + 10; // error: attempt to compute `250_u8 + 10_u8`, which would overflow
    println!("{x}");
}
```
::

**❌ Naive**: Relying on `+` with runtime inputs and assuming overflow always panics. In `cargo run` this panics; in `cargo run --release` it silently wraps `260` around to `4`!

::code-wrapper{language="rust"}
```rust
fn main() {
    let x: u8 = std::env::args().count() as u8 + 249; // 250 at runtime
    println!("{}", x + 10); // debug: PANIC | release: prints 4
}
```
::

**✅ Pro**: State your exact overflow contract so debug and release behave identically:

::code-wrapper{language="rust"}
```rust
fn main() {
    let x: u8 = 250;
    println!("{:?}", x.checked_add(10));  // None (detects overflow)
    println!("{}", x.saturating_add(10)); // 255  (clamps at max)
    println!("{}", x.wrapping_add(10));   // 4    (explicit modular wrap)
}
```
::

Similarly, `debug_assert!` is stripped out completely in release builds unless overridden, whereas `assert!` always runs:

::code-wrapper{language="rust"}
```rust
fn main() {
    let count = 1;
    debug_assert!(count > 0); // checked in debug, zero cost (removed) in release
    assert!(count > 0);       // checked in BOTH debug and release
}
```
::

## Pinning Toolchains & Editions

Drop a `rust-toolchain.toml` in your repository root so every developer laptop and CI runner automatically uses the exact same compiler and tools:

::code-wrapper{language="toml"}
```toml
[toolchain]
channel = "1.85.0"
components = ["rustfmt", "clippy"]
```
::

An **edition** (`2015`, `2018`, `2021`, `2024`) in `Cargo.toml` opts your crate into newer syntax and safety defaults without splitting the ecosystem — a 2024 crate links seamlessly with 2018 or 2021 dependencies:

::code-wrapper{language="toml"}
```toml
[package]
name = "hello"
version = "0.1.0"
edition = "2024"
```
::

## 💡 Tips & Tricks

- **Tooling**: Run `rustup doc --std` to open the full standard library documentation offline in your browser.
- **Safety**: Run `cargo clippy` continuously — it flags hundreds of subtle performance, correctness, and style bugs before code review.
- **Idiom**: Format every save with `cargo fmt` so diffs stay clean and style debates disappear.
- **Debug**: Run `cargo build --timings` to generate an HTML waterfall chart showing which crates bottleneck your compile times.
- **Reproducibility**: Commit `rust-toolchain.toml` and `Cargo.lock` for binary applications so local and CI builds match bit-for-bit.

## ⚠️ Edge Cases & Gotchas

- **Safety**: `+`, `-`, and `*` panic on overflow in debug builds but silently wrap in release builds. Always use `checked_*`, `saturating_*`, or `wrapping_*` for untrusted arithmetic.
- **Compile-time folding**: Constant expressions like `255u8 + 1` fail to compile outright rather than waiting to panic or wrap at runtime.
- **Side effects in assertions**: Never put stateful work inside `debug_assert!(queue.pop().is_some())` — in `--release`, the entire expression disappears and `pop()` is never called!
- **Portability**: `usize` is 8 bytes on 64-bit servers (`x86_64`/`aarch64`) but 4 bytes on `wasm32`. Never assume `usize` holds 64-bit timestamps or file offsets on every target.
- **Build cache**: If a toolchain update produces cryptic linker errors, run `cargo clean` to wipe stale artifacts in `target/`.

## 🔍 Spot the Bug

CI runs `cargo test`, passes green, and deploys `cargo build --release`. In production, a user's balance wraps from `$42,949,672.90` down to `$0.04`. Why didn't tests catch it?

::code-wrapper{language="rust"}
```rust
pub fn credit_cents(balance: u32, deposit: u32) -> u32 {
    balance + deposit
}
```
::

<details>
<summary>Answer</summary>

`cargo test` compiles with the **debug** profile, where `u32` overflow panics (and no test happened to hit `u32::MAX`, `4_294_967_295` cents). Production runs the **release** profile, where `balance + deposit` silently wraps modulo $2^{32}$ without panicking.

Fix: use wider integer types (`u64` or `i64` for minor currency units) **and** return an explicit `Option` or `Result` via `checked_add`:

::code-wrapper{language="rust"}
```rust
pub fn credit_cents(balance: u64, deposit: u64) -> Option<u64> {
    balance.checked_add(deposit)
}
```
::

Also run `cargo test --release` in CI for arithmetic-heavy crates.

</details>
