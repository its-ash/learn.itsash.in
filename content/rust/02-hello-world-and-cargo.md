---
title: "02 — Hello World & Cargo"
description: "`Cargo.toml`, dependencies, workspaces."
section: "Foundations"
tags: ["hello", "world", "cargo"]
---

# 02 — Hello World & Cargo

Cargo is Rust's unified project manager, build orchestrator, dependency resolver, and test runner. Instead of juggling `Makefile`s, linker flags, and runtime format-string crashes, Cargo standardizes every Rust project's layout while macros like `println!` validate your format placeholders against argument types at compile time. Mastering Cargo's lockfile semantics, pre-1.0 version rules, and CLI flags early saves hours of CI debugging later.

**Practice goal** · Pass CLI flags cleanly through Cargo to your binary and format output with compile-time checked macros.

## Quick prediction

What happens here, and why is the standalone `--` required?

::code-wrapper{language="bash"}
```bash
cargo run -- --help
```
::

<details>
<summary>Check your reasoning</summary>

Everything before `--` is parsed by Cargo; everything after `--` is forwarded as `argv` to your compiled binary. Without `--`, `cargo run --help` prints Cargo's own manual and never executes your program.

</details>

## Compile-Checked Macros: `println!`

`println!` ends with `!` because it invokes a **macro** expanded at compile time, not an ordinary variadic function. The compiler parses your format string and verifies argument counts and formatting traits before generating machine code:

::code-wrapper{language="rust"}
```rust
fn main() {
    let name = "Ferris";
    println!("Hello, {name}!"); // inline variable capture (Rust 2021+)
    // println!("Hello, {}!");  // compile error: 1 positional argument, 0 given
}
```
::

## Essential Formatting Specifiers

Format specifiers sit after `:` inside `{}`:

::code-wrapper{language="rust"}
```rust
fn main() {
    let n = 42;
    println!("{{literal}} = {n}");          // {literal} = 42  (double braces escape)
    println!("[{n:>5}] [{n:<5}] [{n:05}]"); // [   42] [42   ] [00042]
    println!("{:.2} | {:#x}", 3.14159, 255);// 3.14 | 0xff
    eprintln!("error: wrote to stderr");    // logs/errors belong on stderr
}
```
::

**❌ Naive**: Trying to print a `Vec` or custom struct with `{}` (`Display`).

::code-wrapper{language="rust"}
```rust
fn main() {
    let nums = vec![1, 2, 3];
    println!("{nums}"); // error[E0277]: `Vec<{integer}>` doesn't implement `Display`
}
```
::

**✅ Pro**: `{}` requires user-facing `Display`; developer inspection uses `{:?}` (compact `Debug`) or `{:#?}` (pretty multiline `Debug`):

::code-wrapper{language="rust"}
```rust
fn main() {
    let nums = vec![1, 2, 3];
    println!("{nums:?}");  // [1, 2, 3]
    println!("{nums:#?}"); // pretty-printed across lines
}
```
::

## Everyday Cargo Workflow

`cargo new` scaffolds `Cargo.toml`, `src/main.rs`, and `.gitignore` ready to build:

::code-wrapper{language="bash"}
```bash
cargo new hello && cd hello
cargo check              # fast type + borrow check (skips LLVM codegen!)
cargo run -- --port 8080 # build debug binary and pass `--port 8080` to it
cargo test               # compile and run unit, integration, and doc tests
```
::

When a crate contains multiple binaries — `src/main.rs` plus files under `src/bin/*.rs` — select which binary to execute with `--bin`:

::code-wrapper{language="bash"}
```bash
cargo run --bin migrate -- --dry-run
```
::

## `Cargo.toml` vs `Cargo.lock` & Pre-1.0 SemVer

`Cargo.toml` declares the version **ranges** you accept; `Cargo.lock` pins the **exact** resolved graph that was built.

::code-wrapper{language="toml"}
```toml
[package]
name = "hello"
version = "0.1.0"
edition = "2024"

[dependencies]
serde = { version = "1.0", features = ["derive"] }
rand = "0.9"

[dev-dependencies]
insta = "1.42"
```
::

Cargo treats bare versions as **caret requirements (`^`)**, which shift left for `0.x` crates because minor bumps below `1.0` are treated as breaking changes:

| Written in `Cargo.toml` | Allowed Range | Breaking Bump Boundary |
|---|---|---|
| `"1.2"` | `>= 1.2.0, < 2.0.0` | `2.0.0` |
| `"0.9"` | `>= 0.9.0, < 0.10.0` | `0.10.0` (minor bump is breaking!) |
| `"0.0.4"` | `>= 0.0.4, < 0.0.5` | `0.0.5` (patch bump is breaking!) |
| `"=1.2.3"` | Exactly `1.2.3` | Any version change |

Manage dependencies from the CLI rather than hand-editing version numbers:

::code-wrapper{language="bash"}
```bash
cargo add serde --features derive
cargo tree -d            # spot duplicate versions of the same crate
cargo build --locked     # CI flag: fail if Cargo.lock doesn't match Cargo.toml
```
::

## Compile-Time vs Runtime Environment Variables

Don't confuse `env!` (baked into the binary during compilation) with `std::env::var` (read from the OS process when the binary runs):

::code-wrapper{language="rust"}
```rust
fn main() {
    const VERSION: &str = env!("CARGO_PKG_VERSION"); // read at COMPILE time
    let host = std::env::var("HOST").unwrap_or_else(|_| "127.0.0.1".into()); // RUN time
    println!("v{VERSION} listening on {host}");
}
```
::

## 💡 Tips & Tricks

- **Performance**: Map your editor or watch loop to `cargo check` instead of `cargo build` — skipping machine-code generation makes feedback 2–5× faster.
- **Debug**: Run `rustc --explain E0277` (or any error number) in your terminal for a clear explanation with minimal examples.
- **Operations**: Always pass `--locked` (`cargo test --locked`, `cargo build --release --locked`) in CI and Dockerfiles so builds never silently pull unreviewed patch releases.
- **Performance**: Locking `stdout` inside a tight loop (`let mut out = std::io::stdout().lock();`) avoids acquiring and flushing a mutex on every `println!`.
- **Tooling**: Run `cargo tree -d` periodically to catch bloated binaries linking two incompatible `0.x` majors of heavy dependencies.

## ⚠️ Edge Cases & Gotchas

- **CLI Flags**: `cargo run --release --verbose` makes *Cargo* verbose; `cargo run --release -- --verbose` sends `--verbose` to *your app*.
- **Security**: Never read secrets with `env!("API_KEY")` — that embeds the plaintext secret straight into your compiled binary! Read secrets at runtime with `std::env::var`.
- **Formatting**: Literal `{` or `}` inside a format string is a compile error unless doubled (`{{` and `}}`).
- **Multiple Binaries**: Adding a second binary in `src/bin/worker.rs` makes plain `cargo run` fail with ambiguity unless you set `default-run = "hello"` under `[package]` in `Cargo.toml`.
- **Pre-1.0 Updates**: `cargo update` will **never** upgrade `"0.8"` to `"0.9"`; you must run `cargo add crate@0.9` explicitly.

## 🧠 Quick Quiz

What are the exact three lines printed by this program?

::code-wrapper{language="rust"}
```rust
fn main() {
    let x = 7;
    println!("{{{x}}}");
    println!("[{x:0>3}]");
    println!("{:?}", "a\"b");
}
```
::

<details>
<summary>Answer</summary>

::code-wrapper{language="shell"}
```shell
{7}
[007]
"a\"b"
```
::

1. `{{` and `}}` render literal outer braces around the interpolated `{x}`.
2. `0>3` right-aligns `x` to width 3 padded with `'0'` characters.
3. `{:?}` invokes `Debug` formatting on `&str`, wrapping it in quotes and escaping the inner `\"`.

</details>
