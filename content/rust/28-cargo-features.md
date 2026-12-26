---
title: "28 — Cargo Features & Build Profiles"
description: "Features, optional deps, profiles, build scripts."
section: "Advanced"
tags: ["cargo", "features"]
---

# 28 — Cargo Features & Build Profiles

Cargo features and build profiles control *what* gets compiled into your dependency graph and *how aggressively* LLVM optimizes the resulting machine code. In real libraries and services, features let users opt into heavy capabilities (like TLS, JSON, or async runtimes) without bloating lightweight consumers, while profiles tune compile times versus binary speed and size. Under the hood, a pro pictures Cargo performing **feature unification**: every dependency is compiled once per target graph using the *union* of all features requested anywhere in the workspace.

**Practice goal** · Design strictly additive Cargo features, trace unexpected feature activations in your dependency tree, and tune `[profile.*]` and `build.rs` cleanly.

## Quick prediction

Crate `app` depends on `auth` (with `default-features = false`) and `metrics` (which depends on `auth` with default features). What happens when `app` compiles, and how do you inspect why?

::code-wrapper{language="bash"}
```bash
cargo tree -e features -i auth
```
::

<details>
<summary>Check your reasoning</summary>

`auth` is compiled **once** with its default features **enabled** for both `metrics` and `app`. Setting `default-features = false` in one `Cargo.toml` only drops your own vote—if any other crate in the dependency graph enables a feature on `auth`, Cargo unifies them and turns it on everywhere. `cargo tree -e features -i auth` prints the exact reverse dependency chain that activated each feature.

</details>

## Declaring & Toggling Features

Features are named switches under `[features]` in `Cargo.toml` that expose `#[cfg(feature = "...")]` predicates to `rustc`.

::code-wrapper{language="toml"}
```toml
[features]
default = ["color"]   # enabled automatically unless caller sets default-features = false
color = []
metrics = []
```
::

Gate code paths cleanly with `#[cfg(feature = "...")]`:

::code-wrapper{language="rust"}
```rust
pub fn banner() -> &'static str {
    #[cfg(feature = "color")]
    { "\x1b[32mREADY\x1b[0m" }
    #[cfg(not(feature = "color"))]
    { "READY" }
}
```
::

Toggle features from the CLI during development and CI runs:

::code-wrapper{language="bash"}
```bash
cargo build                                       # enables `default` ("color")
cargo build --features metrics                    # enables "color" + "metrics"
cargo build --no-default-features --features metrics # enables ONLY "metrics"
cargo check --all-features                        # turns on every declared feature
```
::

## Optional Dependencies & Explicit `dep:` Syntax

Marking a dependency `optional = true` keeps Cargo from downloading or compiling it unless activated. Always use `dep:<crate>` (Rust 1.60+) so Cargo doesn't silently create an implicit feature with the same name as the dependency:

::code-wrapper{language="toml"}
```toml
[dependencies]
serde = { version = "1", optional = true, default-features = false }
serde_json = { version = "1", optional = true }

[features]
json = ["dep:serde", "dep:serde_json", "serde/derive"]
```
::

Notice `"serde/derive"` (or `"serde?/derive"` to enable `"derive"` *only if* another feature already turned on `serde`):

| Syntax in `[features]` | Meaning |
|---|---|
| `"dep:serde_json"` | Pulls in optional crate `serde_json` without exposing a separate `serde_json` feature flag. |
| `"serde/derive"` | Enables `serde` **and** activates `serde`'s `derive` feature. |
| `"serde?/derive"` | Weak dependency feature: activates `serde/derive` **only when** `serde` is already enabled elsewhere. |

## The Golden Rule: Features Must Be Additive

Because Cargo merges features across the entire dependency tree, enabling a feature must **only add** items or trait impls—never remove APIs, change function signatures, or pick between mutually exclusive backends.

**❌ Naive (Mutually Exclusive Features)**:

::code-wrapper{language="rust"}
```rust
#[cfg(feature = "backend-ring")]
pub fn digest() -> &'static str { "ring" }

#[cfg(feature = "backend-aws-lc")]
pub fn digest() -> &'static str { "aws-lc" }
// error[E0428]: `digest` defined multiple times when `--all-features` or two deps enable one each!
```
::

**✅ Pro (Precedence Fallback or Separate Adapter Crates)**: Either split backends into separate crates (`mycrate-ring`, `mycrate-aws-lc`) implementing a shared trait, or establish a deterministic priority order so `--all-features` still compiles:

::code-wrapper{language="rust"}
```rust
pub fn digest() -> &'static str {
    #[cfg(feature = "backend-aws-lc")]
    { "aws-lc" }
    #[cfg(all(feature = "backend-ring", not(feature = "backend-aws-lc")))]
    { "ring" }
}
```
::

## Build Profiles (`dev` vs `release`)

Cargo profiles configure optimization level, debug info, LTO, and integer overflow checks:

| Setting | `[profile.dev]` Default | `[profile.release]` Default | Impact |
|---|---|---|---|
| `opt-level` | `0` | `3` | `0` compiles fast; `3` runs 10–100× faster (`"z"`/`"s"` shrink size). |
| `debug` | `true` | `false` | DWARF/PDB symbols for debuggers, backtraces, and flamegraphs. |
| `overflow-checks` | `true` | `false` | Panics on `u8::MAX + 1` in dev, **wraps silently** in release! |
| `lto` | `false` | `false` | `"thin"` or `"fat"` enables whole-program Link-Time Optimization. |

Speed up sluggish debug tests (like image codecs or crypto dependencies) while keeping your own crate fast to recompile:

::code-wrapper{language="toml"}
```toml
[profile.dev.package."*"]
opt-level = 2             # optimize third-party dependencies even during `cargo test`

[profile.release]
lto = "thin"
strip = "symbols"         # smaller production binary
overflow-checks = true    # optional: prevent silent integer wrap bugs in financial/security code
```
::

## Build Scripts (`build.rs`)

A `build.rs` file at your crate root compiles and runs on the **host** machine right before your crate compiles—ideal for embedding Git hashes, generating protobufs, or linking C libraries. It talks to Cargo via `cargo::` stdout directives (Rust 1.77+ syntax):

::code-wrapper{language="rust"}
```rust
fn main() {
    println!("cargo::rerun-if-changed=proto/api.proto");
    println!("cargo::rustc-env=BUILD_SCHEMA_VER=v2"); // read in src/ via env!("BUILD_SCHEMA_VER")
}
```
::

**⚠️ Rebuild Trap**: If `build.rs` emits **zero** `rerun-if-changed` lines, Cargo conservatively re-runs `build.rs` whenever **any** file in your package changes, killing incremental build speed.

## 💡 Tips & Tricks

- **CI**: Test `--no-default-features`, default features, and `--all-features` (or run `cargo hack check --feature-powerset`) so hidden feature combinations never break consumers.
- **Idiom**: Keep `default` features minimal (`std` or lightweight ergonomics); let users opt into heavy dependencies like `tokio` or `reqwest`.
- **Debug**: Run `cargo tree -e features` to audit your active feature graph and `cargo tree -e features -i <crate>` to find who enabled an unwanted feature.
- **Performance**: Setting `codegen-units = 1` and `lto = "thin"` under `[profile.release]` gives LLVM cross-crate inlining wins at the cost of a slower release build.
- **Documentation**: Annotate feature-gated public items with `#[doc(cfg(feature = "..."))]` under `#![feature(doc_cfg)]` on docs.rs so readers see purple `"Available on crate feature json only"` badges.

## ⚠️ Edge Cases & Gotchas

- **Unification**: `dev-dependencies` features unify with normal `dependencies` during `cargo test` unless your workspace uses `resolver = "2"` or `"3"` (default in Edition 2021/2024). Always keep `edition = "2024"` in workspace members.
- **Hyphen vs Underscore**: Crate names normalize `-` to `_` in Rust imports, **but feature names do NOT**. `fast-math` and `fast_math` are two completely distinct strings in `#[cfg(feature = "...")]`!
- **Implicit Features**: Without `dep:`, writing `serde_json = { version = "1", optional = true }` automatically exposes a public feature named `serde_json` to callers. Use `dep:serde_json` to keep internal dependencies private.
- **Host vs Target in `build.rs`**: Inside `build.rs`, `#[cfg(target_os = "...")]` checks the **build host**, not the cross-compilation target! Read `std::env::var("CARGO_CFG_TARGET_OS")` at runtime inside `build.rs` instead.
- **Generated Files**: A `build.rs` script must **only** write generated files into `std::env::var("OUT_DIR")`—writing into `src/` violates Cargo's immutable-source rule and breaks `cargo publish`.

## 🔍 Spot the Bug

The user runs `cargo test --features fast-hash`, all tests pass, and `rustc` emits a compiler warning they scroll past. Why is production still running the slow fallback?

::code-wrapper{language="toml"}
```toml
[features]
default = []
fast-hash = []
```
::

::code-wrapper{language="rust"}
```rust
pub fn checksum(bytes: &[u8]) -> u64 {
    #[cfg(feature = "fast_hash")]
    return bytes.iter().fold(0xcbf29ce484222325, |h, &b| (h ^ b as u64).wrapping_mul(0x100000001b3));

    bytes.iter().map(|&b| u64::from(b)).sum()
}
```
::

<details>
<summary>Answer</summary>

`Cargo.toml` defines `fast-hash` (with a hyphen), while `src/lib.rs` checks `#[cfg(feature = "fast_hash")]` (with an underscore). Unlike crate names, Cargo **never** converts hyphens to underscores in feature names! The `#[cfg]` is permanently `false`, and `rustc`'s `check-cfg` lint prints:

`warning: unexpected cfg condition value: fast_hash — help: there is an expected value with a similar name: "fast-hash"`

Match the string verbatim (`#[cfg(feature = "fast-hash")]`) and gate the fallback under `#[cfg(not(feature = "fast-hash"))]` so you don't get unreachable-code warnings when the feature is enabled.

</details>
