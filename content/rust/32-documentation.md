---
title: "32 — Documentation"
description: "`rustdoc`, doc tests, intra-doc links."
section: "Advanced"
tags: ["documentation"]
---

# 32 — Documentation

In most languages, documentation comments slowly rot out of sync with the code they describe; in Rust, `rustdoc` turns Markdown doc comments into searchable HTML **and** compiles every code example as an automated integration test. In production libraries and team workspaces, clear `# Errors`, `# Panics`, and `# Safety` contracts tell callers exactly how to use an API without reading its implementation. Under the hood, a pro knows that `cargo test --doc` compiles each fenced doc snippet as an independent external crate linking against your library's public surface.

**Practice goal** · Write crisp API docs with verified intra-doc links, hidden test boilerplate, and enforced `# Errors` / `# Panics` / `# Safety` contracts.

## Quick prediction

Why does `cargo test --doc` fail to compile this doc test even though `parse_port` is right below it in `src/lib.rs`?

::code-wrapper{language="rust"}
```rust
/// ```
/// assert_eq!(parse_port("8080"), Some(8080));
/// ```
pub fn parse_port(s: &str) -> Option<u16> { s.parse().ok() }
```
::

<details>
<summary>Check your reasoning</summary>

Each doc test compiles as a **separate external crate**—just like a downstream user who added your crate to their `Cargo.toml`. Bare `parse_port` is not in scope outside your module! Prefix or import the crate name (`assert_eq!(my_crate::parse_port("8080"), Some(8080));`) so external callers can copy-paste your snippet verbatim and run it.

</details>

## Outer (`///`) vs Inner (`//!`) Doc Comments

`rustdoc` parses Markdown from three distinct comment styles:

| Syntax | Target | Typical Use |
|---|---|---|
| `//!` | **Enclosing** crate or module | Top of `src/lib.rs` or `mod.rs`—crate overview, architecture summary, quick-start snippet. |
| `///` | **Next** item (`fn`, `struct`, `enum`, variant) | First line = 1-sentence summary shown in search & module tables; blank line; details + examples. |
| `//` | Compiler ignores completely | Internal implementation notes that never appear in generated HTML docs. |

::code-wrapper{language="rust"}
```rust
//! Fast bounded frame codec for internal RPC streams.

/// Decodes a 2-byte big-endian length header.
pub const fn decode_len(hdr: [u8; 2]) -> u16 {
    u16::from_be_bytes(hdr)
}
```
::

Build your crate's docs (along with offline docs for every dependency in `Cargo.lock`!) and run doc tests:

::code-wrapper{language="bash"}
```bash
cargo doc --no-deps --open    # generate HTML docs for your crate and open in browser
cargo test --doc              # compile & execute every doc example
```
::

## Standard Contract Sections & Hidden Setup (`# `)

Idiomatic Rust docs follow four standard Markdown headings whenever applicable:

- **`# Examples`**: Show the 90% real-world call first. Prefix setup or error-wrapping lines with `# ` (hash + space) so `rustdoc` hides them in HTML while **still compiling and running** them in `cargo test --doc`!
- **`# Errors`**: Mandatory when returning `Result<T, E>`—state the exact conditions that produce `Err`.
- **`# Panics`**: Mandatory if any input or state can panic (`assert!`, out-of-bounds index, `.unwrap()`).
- **`# Safety`**: Mandatory on every `unsafe fn` or `unsafe trait`—list the invariants the caller must uphold.

::code-wrapper{language="rust"}
```rust
/// Parses a non-privileged TCP port (`1024..=65535`).
///
/// # Errors
///
/// Returns an error if `raw` is not a valid `u16` or is below `1024`.
///
/// # Examples
///
/// ```
/// let port = my_crate::parse_user_port("8080")?;
/// assert_eq!(port, 8080);
/// # Ok::<(), &'static str>(())
/// ```
pub fn parse_user_port(raw: &str) -> Result<u16, &'static str> {
    let p: u16 = raw.trim().parse().map_err(|_| "invalid u16")?;
    (p >= 1024).then_some(p).ok_or("privileged port < 1024")
}
```
::

Without that hidden `# Ok::<(), &'static str>(())` line at the bottom, `rustdoc` wraps the snippet in `fn main() { ... }` returning `()`, and the `?` operator fails to compile!

## Controlling Doc-Test Execution

Tag fenced code blocks inside `///` when an example intentionally panics, demonstrates a compile-time type error, or requires external network/OS state:

| Fence Tag | Compiled? | Executed? | When to Use |
|---|---|---|---|
| ```` ``` ```` (default) | Yes | Yes | Almost everywhere—verified happy paths & edge cases (Edition 2024 merges tests into one binary for speed!). |
| ```` ```no_run ```` | Yes | No | Network servers, file deletion, infinite event loops that must type-check without running in CI. |
| ```` ```should_panic ```` | Yes | Yes (must panic) | Demonstrating documented `# Panics` preconditions. |
| ```` ```compile_fail ```` | Must **fail** | No | Proving a typestate or lifetime API rejects invalid calls at compile time! |
| ```` ```ignore ```` | **No** | **No** | **Avoid**—silently rots into broken syntax within months. |

## Intra-Doc Links & Compiler Enforcement

Wrap Rust paths in bracketed backticks—`` [`parse_user_port`] ``, `` [`Option::None`] ``, `` [`Vec::with_capacity`] ``—and `rustdoc` resolves them using module scope into clickable cross-crate hyperlinks! Turn missing docs and broken links into warnings across your library:

::code-wrapper{language="rust"}
```rust
#![warn(missing_docs)]
#![warn(rustdoc::broken_intra_doc_links)]

/// Fallible cousin of [`parse_user_port`] that maps errors to [`None`].
pub fn try_user_port(raw: &str) -> Option<u16> {
    parse_user_port(raw).ok()
}
```
::

## Embedding `README.md` Without Duplication

Instead of maintaining identical quick-start prose in `README.md` and `src/lib.rs`, include the README straight into crate-level docs so `cargo test --doc` type-checks your README snippets too!

::code-wrapper{language="rust"}
```rust
#![doc = include_str!("../README.md")]
```
::

## 💡 Tips & Tricks

- **CI**: Run `RUSTDOCFLAGS="-D warnings" cargo doc --no-deps --document-private-items` in CI to catch broken `[`links`]` and malformed HTML tags before merging.
- **Clarity**: Keep the very first line of `///` under ~80 characters in imperative/third-person declarative style (*"Returns the byte length..."*)—`rustdoc` renders only that first paragraph in module summary tables.
- **Performance**: Rust Edition 2024 automatically coalesces standalone doc tests into a single test binary instead of invoking the linker once per snippet, cutting `cargo test --doc` times dramatically.
- **Idiom**: Use `#[doc(hidden)]` on `pub` items that exist purely so a `macro_rules!` expansion in downstream crates can reach them without cluttering user-facing HTML docs.
- **Idiom**: Re-export key types at crate root (`pub use crate::conn::Client;`) and use `#[doc(inline)]` when needed so users see a clean flat navigation tree instead of hunting through internal folders.

## ⚠️ Edge Cases & Gotchas

- **Binary-Only Crates Skip Doc Tests**: `cargo test --doc` **only runs on library targets** (`src/lib.rs`)! Any `///` examples inside a binary-only crate (`src/main.rs` with no `src/lib.rs`) are **never compiled or tested**. Put core logic and docs in `src/lib.rs` and keep `src/main.rs` as a thin CLI entrypoint.
- **Hidden Comment Trap**: `# ` hides a line in a doc test *only* when followed by a space (or end-of-line). `#![allow(...)]` or `#[derive(Debug)]` inside an example has **no** space after `#`, so it remains visible as a normal Rust attribute; write `# #[derive(Debug)]` (hash, space, attribute) to hide an attribute!
- **`compile_fail` False Positives**: A ```` ```compile_fail ```` block passes if compilation fails for **any** reason—including a typo in an import (`use my_crat::Foo;`) rather than the lifetime error you meant to prove! Double-check that removing the single offending line turns the snippet green.
- **Private Items**: Doc tests cannot call `pub(crate)` or private helpers because they compile as an external crate.

## 🔍 Spot the Bug

A maintainer writes a `compile_fail` doc test to prove their `Send`-guard prevents `NonSendToken` from crossing threads. `cargo test --doc` passes green! Why is this test actually proving nothing at all?

::code-wrapper{language="rust"}
```rust
/// Proves `NonSendToken` cannot be moved into `std::thread::spawn`:
///
/// ```compile_fail
/// let tok = NonSendToken::new();
/// std::thread::spawn(move || drop(tok));
/// ```
pub struct NonSendToken { pub id: u64 }

impl NonSendToken { pub fn new() -> Self { Self { id: 1 } } }
```
::

<details>
<summary>Answer</summary>

Two bugs collide here:

1. `NonSendToken { id: u64 }` **actually IS `Send`** (because `u64: Send` and `Send` is an auto-trait)!
2. The `compile_fail` doc test only "passed" (failed to compile) because `NonSendToken` wasn't imported with its crate path (`error[E0433]: failed to resolve: use of undeclared type NonSendToken`)!

Always import the full crate path inside `compile_fail` tests (and verify the setup lines compile in a normal test first), and opt out of `Send`/`Sync` explicitly with `PhantomData<*const ()>`:

::code-wrapper{language="rust"}
```rust
use std::marker::PhantomData;

/// ```compile_fail
/// let tok = my_crate::NonSendToken::new();
/// std::thread::spawn(move || drop(tok)); // fails SOLELY due to `*const () cannot be sent`
/// ```
pub struct NonSendToken { id: u64, _not_send: PhantomData<*const ()> }
```
::

</details>
