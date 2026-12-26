---
title: "21 — Testing"
description: "Unit/integration/doc tests, `should_panic`, parallel-test traps."
section: "Intermediate"
tags: ["testing"]
---

# 21 — Testing

Types eliminate whole classes of memory and null bugs, but they won't stop off-by-one math, float rounding drift, or broken business rules. Rust ships a first-class test harness directly in Cargo covering private unit tests, black-box integration tests, and executable documentation examples. Under the hood, `cargo test` compiles a dedicated binary that runs every `#[test]` function concurrently across a worker thread pool—failing any test that panics or returns `Err`.

**Practice goal** · Compare two measurements with an explicit tolerance.

## Quick prediction

What happens here, and why?

::code-wrapper{language="rust"}
```rust
assert_eq!(0.1f64 + 0.2, 0.3);
```
::

<details>
<summary>Check your reasoning</summary>

Panics and fails the test (`left: 0.30000000000000004, right: 0.3`). Binary IEEE-754 floats cannot represent `0.1` or `0.2` exactly—always test floating-point output against an explicit epsilon tolerance (`(a - b).abs() < 1e-9`).

</details>

## The Three Test Tiers in Cargo

| Test Tier | Location | Visibility | Purpose |
|---|---|---|---|
| **Unit tests** | `#[cfg(test)] mod tests` in `src/*.rs` | Sees **private** + `pub` items | Fast white-box checks on internal helpers & edge cases |
| **Integration tests** | `tests/*.rs` | Sees **only `pub`** library API | Black-box testing as an external crate consumer |
| **Doc tests** | `///` fenced blocks in `src/lib.rs` | Sees **only `pub`** library API | Guarantees public documentation examples compile and pass |

## Unit Tests & Assertions

`#[cfg(test)]` strips the entire `tests` module out of normal `cargo build` binaries. Because `tests` is a child module, `use super::*;` lets it test private helpers directly:

::code-wrapper{language="rust"}
```rust
pub fn add(a: i32, b: i32) -> i32 { a + b }
fn double(x: i32) -> i32 { x * 2 } // private

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn doubles_and_adds() {
        assert_eq!(double(3), 6);
        assert_eq!(add(2, 2), 4, "custom failure context");
        assert!((0.1_f64 + 0.2 - 0.3).abs() < 1e-9);
    }
}
```
::

Filter and control test execution from the CLI:

::code-wrapper{language="bash"}
```bash
cargo test                   # run unit, integration, and doc tests
cargo test doubles           # run only tests matching "doubles"
cargo test -- --nocapture    # print stdout even for passing tests
cargo test -- --ignored      # run slow tests marked #[ignore]
```
::

## `#[should_panic]` and `Result`-Returning Tests

**❌ Naive**: Bare `#[should_panic]` passes on *any* panic—even an unrelated out-of-bounds bug on line 1!

**✅ Pro**: Pin `#[should_panic(expected = "substring")]` to verify the exact invariant message:

::code-wrapper{language="rust"}
```rust
pub fn divide(a: i32, b: i32) -> i32 {
    assert!(b != 0, "divisor must be non-zero");
    a / b
}

#[test]
#[should_panic(expected = "divisor must be non-zero")]
fn rejects_zero_divisor() {
    divide(10, 0);
}
```
::

Tests can also return `Result<(), E>` so you can use `?` cleanly instead of `.unwrap()` noise:

::code-wrapper{language="rust"}
```rust
#[test]
fn parses_valid_port() -> Result<(), std::num::ParseIntError> {
    let port: u16 = "8080".parse()?;
    assert_eq!(port, 8080);
    Ok(())
}
```
::

## Integration Tests & Doc Tests

Each file in `tests/` (`tests/api.rs`) is compiled as a standalone crate linking against `src/lib.rs`:

::code-wrapper{language="rust"}
```rust
// tests/api.rs — only `pub` items from `my_crate` are reachable
#[test]
fn public_add_works() {
    assert_eq!(my_crate::add(10, 20), 30);
}
```
::

Doc comments (`///`) in library crates run automatically during `cargo test`—use `# ` inside the doc block to hide setup lines from rendered HTML while still compiling them:

::code-wrapper{language="rust"}
```rust
/// Divides `a` by `b`.
///
/// ```
/// # let numerator = 10;
/// assert_eq!(my_crate::divide(numerator, 2), 5);
/// ```
pub fn divide(a: i32, b: i32) -> i32 { a / b }
```
::

## The Parallel Shared-State Trap

Because `cargo test` runs tests concurrently in the **same OS process**, sharing hardcoded filenames, ports, globals, or env vars causes flaky race conditions:

::code-wrapper{language="rust"}
```rust
// ❌ FLAKY: both tests run on separate threads and clobber "out.txt"!
#[test]
fn writes_a() { std::fs::write("out.txt", "a").unwrap(); }
#[test]
fn writes_b() { std::fs::write("out.txt", "b").unwrap(); }
```
::

Give every test an isolated `tempfile::tempdir()`, an ephemeral OS port (`127.0.0.1:0`), or run process-isolated tests with `cargo nextest run`.

## 💡 Tips & Tricks

- **Performance**: Use `cargo nextest run` in CI—it executes every test in its own isolated OS process, eliminating env-var/cwd races and speeding up suites by up to 3x.
- **Idiom**: Prefer returning `Result<T, E>` in production functions and asserting `assert_eq!(f("bad"), Err(MyErr::Bad))` over `panic!` + `#[should_panic]`.
- **Debug**: `cargo test` captures `println!` on passing tests; pass `-- --show-output` or `-- --nocapture` when debugging print logs.
- **Safety**: Test `unsafe` code under Miri (`cargo +nightly miri test`) to catch undefined behavior that passes normal tests.

## ⚠️ Edge Cases & Gotchas

- **Binary-only crates**: `tests/*.rs` and doc tests **only** work against `src/lib.rs`. Logic living strictly inside `src/main.rs` cannot be imported by `tests/`.
- **Debug vs Release math**: `cargo test` builds in dev mode by default (integer overflow panics); `cargo test --release` wraps on overflow unless checked arithmetic is used.
- **Process-wide `env::set_var`**: In Rust Edition 2024, `std::env::set_var` is `unsafe` because mutating process environment variables while parallel test threads read them is undefined behavior in libc.
- **Helper modules in `tests/`**: Put shared test utilities in `tests/common/mod.rs` (not `tests/common.rs`), otherwise Cargo compiles `common.rs` as an empty test suite binary.

## 🔍 Spot the Bug

Both tests pass today. Why is `rejects_too_old` giving a false sense of security?

::code-wrapper{language="rust"}
```rust
pub fn parse_age(s: &str) -> u8 {
    s.parse().expect("age must be a number")
}

#[test]
#[should_panic]
fn rejects_too_old() {
    parse_age("300");
}
```
::

<details>
<summary>Answer</summary>

`parse_age` has **no human-age validation at all** (`parse_age("250")` silently returns `250`)! `"300"` only panicked because `u8::MAX` is `255`, triggering `ParseIntError(PosOverflow)`—and bare `#[should_panic]` accepted the generic `"age must be a number"` panic.

Return a typed `Result` (or assert an explicit `expected = "..."` message) and check the actual domain bound (`0..=130`):

::code-wrapper{language="rust"}
```rust
pub fn parse_age(s: &str) -> Result<u8, &'static str> {
    let age: u16 = s.trim().parse().map_err(|_| "not a number")?;
    u8::try_from(age).ok().filter(|&a| a <= 130).ok_or("age out of range")
}
```
::

</details>
