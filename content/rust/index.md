---
name: Rust
category: Languages
icon: "ph:gear-six"
order: 3
title: Learn Rust — From Zero to Pro
description: A practical, edge-case-driven Rust curriculum. 35 chapters covering ownership, borrowing, lifetimes, traits, generics, closures, async, macros, FFI, and production engineering — taught with punchy examples from beginner to pro.
---

# 🦀 Learn Rust — From Zero to Pro

Welcome to the complete Rust track. Whether you are coming from Python, JavaScript, Go, or C++, this course takes you from your very first compile to designing zero-cost, fearless concurrent systems in Rust (Edition 2024).

Every chapter teaches with **short, punchy examples**, clear mental models, and **real-world edge cases** — no giant boilerplate walls, no hand-wavy magic.

## What Rust Really Is

Rust gives you **C/C++-level control over memory and CPU layout** with **compile-time proof against memory corruption and data races**. There is no garbage collector pausing your service at p99, and no runtime roulette with dangling pointers or iterator invalidation.

Instead, the Rust compiler acts as an automated staff engineer reviewing every line you write: it tracks who owns every byte of memory, when it gets freed, and who is allowed to read or mutate it at any instant. Once your program compiles, entire categories of production outages simply cannot exist.

## What Separates a Beginner from a Pro in Rust

- **Beginners fight the borrow checker; pros design data flow around ownership.** Instead of sprinkling `.clone()` everywhere to silence errors, pros pass lean borrows (`&str`, `&[T]`), split struct borrows cleanly, and keep ownership trees flat.
- **Beginners translate OOP patterns; pros encode invariants in types.** Pros use algebraic `enum` states, newtypes (`struct UserId(u64)`), and exhaustive `match` arms so illegal states cannot even compile.
- **Beginners trust defaults blindly; pros know profile & target boundaries.** Pros know where debug panics become silent release wraps, why `as` casts truncate without warning, why `Drop` order matters for locks, and how to hold nothing across `.await` points.

## How Will I Learn This? (The Beginner-to-Pro Roadmap)

1. **Predict before you read**: Every chapter opens with a 1-line **Quick Prediction** to test your intuition, followed by small **❌ Naive → ✅ Pro** comparisons.
2. **Master the core mental model first (Parts I–III)**: Read Chapters `01` through `14` sequentially. Ownership, borrowing, slices, lifetimes, structs, and enums are the foundation of every crate in the ecosystem.
3. **Level up abstraction & concurrency (Parts IV–VI)**: Learn zero-cost iterators, traits, idiomatic error handling (`Result` + `?`), smart pointers, multithreading (`Send`/`Sync`), and `async`/`await`.
4. **Go deep into systems & production mastery (Parts VII–VIII)**: Conquer macros, sound `unsafe` boundaries, C FFI, Cargo release profiles, profiling, and common pitfalls — then test yourself in Chapter `35`.

## Prerequisites

- **Basic programming comfort** in any language (variables, loops, functions). No prior systems, C, or memory-management experience is required — we build stack-vs-heap intuition from scratch.
- **A Rust toolchain (`rustup`)** — Chapter 01 walks through setup in two minutes.
- **A code editor** — VS Code or Zed with `rust-analyzer` gives instant inline type hints and compiler diagnostics.

## Curriculum

### Part I — Foundations

| # | Topic | Why It Matters |
|---|---|---|
| 01 | [Introduction & Setup](/rust/01-introduction-and-setup) | Toolchain, `rustc` vs `cargo`, debug vs release overflow behavior, editions. |
| 02 | [Hello World & Cargo](/rust/02-hello-world-and-cargo) | Compile-checked formatting, `Cargo.toml` vs `Cargo.lock`, semver traps, argument forwarding. |
| 03 | [Variables & Mutability](/rust/03-variables-and-mutability) | Binding mutability, type-changing shadowing, drop order traps, `const` vs `OnceLock`/atomics. |
| 04 | [Data Types](/rust/04-data-types) | Integer overflow modes, float `NaN` ordering, UTF-8 `char` sizing, silent `as` casts vs `TryFrom`. |
| 05 | [Functions](/rust/05-functions) | Expression tails vs `;`, closure `return` traps, diverging `-> !`, value vs borrow arguments. |
| 06 | [Control Flow](/rust/06-control-flow) | Strict `bool` conditions, value-returning `loop`, range traps, exhaustive `match` & guard rules. |

### Part II — Ownership & Borrowing (The Heart of Rust)

| # | Topic | Why It Matters |
|---|---|---|
| 07 | [Ownership](/rust/07-ownership) | Stack headers vs heap buffers, move vs `Copy` vs `.clone()`, partial moves, deterministic `Drop`. |
| 08 | [References & Borrowing](/rust/08-references-and-borrowing) | `&T` vs `&mut T` aliasing rules, Non-Lexical Lifetimes (NLL), field splitting vs `split_at_mut`. |
| 09 | [Slices](/rust/09-slices) | `&[T]` and `&str` fat pointers, UTF-8 boundary panics, zero-copy views into memory. |
| 10 | [Lifetimes](/rust/10-lifetimes) | `'a` annotations, lifetime elision rules, `'static` borrows vs `T: 'static` bounds. |

### Part III — Modeling Data

| # | Topic | Why It Matters |
|---|---|---|
| 11 | [Structs](/rust/11-structs) | Named, tuple, and unit structs, `impl` blocks, field init shorthand, struct update moves. |
| 12 | [Enums](/rust/12-enums) | Algebraic data types, `Option` & `Result`, memory layout and niche optimization. |
| 13 | [Pattern Matching](/rust/13-pattern-matching) | Destructuring, match ergonomics (binding modes), `@` bindings, `if let` & `let else`. |
| 14 | [Collections](/rust/14-collections) | `Vec`, `String`, `HashMap` growth, entry API, hashing costs, capacity pre-allocation. |

### Part IV — Abstraction & Reuse

| # | Topic | Why It Matters |
|---|---|---|
| 15 | [Iterators & Combinators](/rust/15-iterators) | Zero-cost lazy pipelines, `iter()` vs `into_iter()`, fallible `collect::<Result<Vec<_>, _>>()`. |
| 16 | [Traits & Generics](/rust/16-traits-and-generics) | Monomorphization vs `dyn Trait` vtables, orphan rules, `impl Trait`, dyn compatibility. |
| 17 | [Closures](/rust/17-closures) | `Fn` / `FnMut` / `FnOnce` capture modes, `move` closures, lifetimes in returned closures. |
| 18 | [Error Handling](/rust/18-error-handling) | `Result` & `?` propagation, `From` conversions, `thiserror` for libraries vs `anyhow` for apps. |

### Part V — Memory & Organization

| # | Topic | Why It Matters |
|---|---|---|
| 19 | [Smart Pointers](/rust/19-smart-pointers) | `Box`, `Rc`, `Arc`, interior mutability (`Cell`/`RefCell`), breaking reference cycles with `Weak`. |
| 20 | [Modules & Crates](/rust/20-modules-and-crates) | Module trees, `pub(crate)` visibility boundaries, re-exports, multi-crate workspaces. |
| 21 | [Testing](/rust/21-testing) | Unit, integration, and doc tests, `#[should_panic]`, test isolation and parallel traps. |

### Part VI — Concurrency & Async

| # | Topic | Why It Matters |
|---|---|---|
| 22 | [Concurrency & Multithreading](/rust/22-concurrency) | `Send` and `Sync` markers, `thread::scope`, `Mutex` poisoning, channels, lock-free atomics. |
| 23 | [Async / Await](/rust/23-async-await) | State-machine futures, `tokio::spawn`, cancellation safety, blocking traps, `MutexGuard` across `.await`. |

### Part VII — Metaprogramming & Low-Level Interop

| # | Topic | Why It Matters |
|---|---|---|
| 24 | [Macros](/rust/24-macros) | Declarative `macro_rules!`, token fragment specifiers, hygiene, double-evaluation traps. |
| 25 | [Unsafe Rust](/rust/25-unsafe-rust) | Raw pointers, the 5 `unsafe` superpowers, aliasing UB, building safe abstractions, `Miri`. |
| 26 | [FFI](/rust/26-ffi) | `#[repr(C)]`, `unsafe extern "C"`, `CStr`/`CString`, catching panics across C boundaries. |

### Part VIII — Production Engineering

| # | Topic | Why It Matters |
|---|---|---|
| 27 | [Attributes & Conditional Compilation](/rust/27-attributes-and-cfg) | `#[cfg]`, target gates, `#[must_use]`, `#[expect]`, `#[non_exhaustive]` API evolution. |
| 28 | [Cargo Features & Release Engineering](/rust/28-cargo-features) | Additive Cargo features, optional deps, LTO/codegen-units profiles, `build.rs` scripts. |
| 29 | [Advanced Type System](/rust/29-advanced-type-system) | Associated types vs generics, const generics, `PhantomData`, `?Sized`, `Cow<'_, T>`. |
| 30 | [Design Patterns & Idiomatic Rust](/rust/30-design-patterns) | Typestate compile-time state machines, builders, newtypes, RAII guards, extension traits. |
| 31 | [Performance, Profiling & Optimization](/rust/31-performance) | Allocation reduction, cache locality, `std::hint::black_box`, flamegraphs, avoiding accidental O(n²). |
| 32 | [Documentation](/rust/32-documentation) | `rustdoc`, executable doc examples, intra-doc links, documenting `# Errors` and `# Safety`. |
| 33 | [Ecosystem Tour](/rust/33-ecosystem) | Battle-tested crates (`serde`, `tokio`, `clap`, `tracing`, `axum`) and dependency auditing. |
| 34 | [Common Pitfalls & Idiomatic Fixes](/rust/34-common-pitfalls) | 26 rapid-fire Rust traps and their clean, idiomatic fixes on a single reference page. |
| 35 | [Exercises & Project Ideas](/rust/35-exercises-and-projects) | Output-prediction drills, hands-on coding challenges with solutions, and capstone project specs. |

## Recommended Pro Tooling

Install the core compiler components first, then add Cargo subcommands as you reach testing, auditing, and profiling chapters:

::code-wrapper{language="bash"}
```bash
rustup component add rustfmt clippy rust-src rust-analyzer
cargo install cargo-nextest cargo-deny cargo-audit cargo-expand samply
```
::

## Companion Resources

- [The Rust Programming Language (The Book)](https://doc.rust-lang.org/book/) — official narrative guide.
- [Rust Standard Library Docs](https://doc.rust-lang.org/std/) — searchable API reference (`rustup doc --std` offline).
- [Rust Reference](https://doc.rust-lang.org/reference/) & [The Rustonomicon](https://doc.rust-lang.org/nomicon/) — exact language rules and `unsafe` invariants.
