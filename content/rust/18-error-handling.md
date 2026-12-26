---
title: "18 — Error Handling"
description: "`Result`/`Option`, `?`, `thiserror`/`anyhow`."
section: "Intermediate"
tags: ["error", "handling"]
---

# 18 — Error Handling

Real software faces bad user input, missing config files, and dropped sockets constantly—and hidden exceptions make control flow impossible to audit. Rust treats recoverable failures as ordinary return values (`Result<T, E>`) and reserves `panic!` strictly for programmer bugs. Under the hood, `Result` is just a zero-cost stack enum—there is no exception table unwinding on the error path, and the compiler forces you to explicitly handle or propagate every failure.

**Practice goal** · Preserve the invalid character error from a parse.

## Quick prediction

What happens here, and why?

::code-wrapper{language="rust"}
```rust
println!("{:?}", "bad".parse::<u32>().ok());
```
::

<details>
<summary>Check your reasoning</summary>

Prints `None`. Calling `.ok()` converts `Result<T, E>` into `Option<T>`, permanently discarding *why* the parse failed (`InvalidDigit` vs `Empty` vs `PosOverflow`). Keep `Result` whenever a human or log needs diagnostics.

</details>

## `panic!` vs `Result<T, E>`

| Mechanism | When to use it | What happens at runtime |
|---|---|---|
| `panic!` | Broken internal invariants (bugs that should be impossible) | Unwinds the thread stack (or aborts) |
| `Result<T, E>` | Expected failures (network, files, user input, parsing) | Returns a normal stack value for the caller to inspect |

Triggering a panic crashes the active thread immediately:

::code-wrapper{language="rust"}
```rust
let v = vec![1, 2, 3];
// v[10];                    // panic: index out of bounds
// None::<i32>.unwrap();     // panic: unwrap on None
assert_eq!(v.get(10), None); // safe alternative: returns Option
```
::

For recoverable I/O, match on `Result` to handle both branches cleanly:

::code-wrapper{language="rust"}
```rust
match std::fs::read_to_string("config.toml") {
    Ok(text) => println!("loaded {} bytes", text.len()),
    Err(e) => eprintln!("could not read config: {e}"),
}
```
::

### Parsing Surprises

Rust's `.parse()` never guesses or trims whitespace automatically:

::code-wrapper{language="rust"}
```rust
println!("{:?}", " 42".parse::<i32>());        // Err(InvalidDigit) — leading space!
println!("{:?}", "3.0".parse::<i32>());        // Err(InvalidDigit) — float dot
println!("{:?}", "256".parse::<u8>());         // Err(PosOverflow)  — max u8 is 255
println!("{:?}", " 42".trim().parse::<i32>()); // Ok(42)
```
::

## `Result` and `Option` Combinators

Avoid deep `match` pyramids by chaining combinators:

::code-wrapper{language="rust"}
```rust
let good: Result<i32, &str> = Ok(3);
let bad: Result<i32, &str> = Err("boom");

println!("{}", good.expect("config validated at startup")); // 3
println!("{}", bad.unwrap_or(0));                           // 0
println!("{}", bad.unwrap_or_else(|e| e.len() as i32));     // 4
println!("{:?}", None::<i32>.ok_or("missing key"));         // Err("missing key")
```
::

## The `?` Operator

`?` unwraps `Ok(val)` (or `Some(val)`) and returns `Err(From::from(e))` (or `None`) from the current function immediately:

::code-wrapper{language="rust"}
```rust
use std::num::ParseIntError;

fn add_strings(a: &str, b: &str) -> Result<i32, ParseIntError> {
    let x: i32 = a.trim().parse()?;
    let y: i32 = b.trim().parse()?;
    Ok(x + y)
}
```
::

It works identically on `Option` inside functions returning `Option`:

::code-wrapper{language="rust"}
```rust
fn first_upper(s: &str) -> Option<char> {
    Some(s.chars().next()?.to_ascii_uppercase())
}
```
::

### Mixing `Option` and `Result` with `?`

**❌ Naive**: Using `?` directly on an `Option` inside a `Result`-returning function fails to compile (`E0277`), because the compiler has no error value `E` to manufacture from `None`.

**✅ Pro**: Bridge `Option` → `Result` explicitly with `.ok_or()` or `.ok_or_else()` right before `?`:

::code-wrapper{language="rust"}
```rust
fn first_num(v: &[&str]) -> Result<i32, String> {
    let raw = v.first().ok_or("empty slice")?;
    raw.trim().parse().map_err(|e| format!("bad int {raw:?}: {e}"))
}
```
::

`main` itself can return `Result`—on `Err`, Rust prints the `Debug` representation and exits with non-zero status:

::code-wrapper{language="rust"}
```rust
fn main() -> Result<(), std::num::ParseIntError> {
    let n: i32 = "42".parse()?;
    println!("{n}");
    Ok(())
}
```
::

## Custom Errors vs `thiserror` and `anyhow`

Libraries define typed error enums so callers can match specific failure modes. Implement `Display`, `Error`, and `From` so `?` converts automatically:

::code-wrapper{language="rust"}
```rust
use std::{fmt, num::ParseIntError};

#[derive(Debug)]
pub enum AppError { Parse(ParseIntError), Negative(i32) }

impl fmt::Display for AppError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Parse(e) => write!(f, "invalid number: {e}"),
            Self::Negative(n) => write!(f, "must be >= 0, got {n}"),
        }
    }
}
impl std::error::Error for AppError {}
impl From<ParseIntError> for AppError {
    fn from(e: ParseIntError) -> Self { Self::Parse(e) }
}
```
::

Once `From<ParseIntError>` exists, `?` upgrades `ParseIntError` into `AppError` seamlessly:

::code-wrapper{language="rust"}
```rust
pub fn parse_positive(s: &str) -> Result<i32, AppError> {
    let n: i32 = s.trim().parse()?; // auto-converts via From
    if n < 0 { return Err(AppError::Negative(n)); }
    Ok(n)
}
```
::

In production crates:
- **Libraries**: Use `thiserror` (`#[derive(thiserror::Error)]` + `#[from]`) to generate `Display`, `Error`, and `From` without boilerplate.
- **Applications / CLIs**: Use `anyhow::Result<T>` (or `Box<dyn std::error::Error>` in std-only scripts) with `.with_context(|| ...)` when callers only log or report errors rather than matching variants:

::code-wrapper{language="rust"}
```rust
fn run() -> Result<usize, Box<dyn std::error::Error>> {
    let limit: usize = "10".parse()?;
    let text = std::fs::read_to_string("notes.txt")?; // different error type!
    Ok(text.len().min(limit))
}
```
::

## 💡 Tips & Tricks

- **Idiom**: Prefer `.expect("invariant: socket just bound")` over bare `.unwrap()` so any panic documents the broken assumption.
- **Idiom**: Bridge `Option` to `Result` lazily with `.ok_or_else(|| format!(...))` so error strings allocate only on the failure path.
- **Performance**: Collect an iterator of `Result<T, E>` directly into `Result<Vec<T>, E>`—iteration short-circuits on the first `Err`:

::code-wrapper{language="rust"}
```rust
let nums: Result<Vec<i32>, _> = ["1", "2", "x"].into_iter().map(str::parse).collect();
assert!(nums.is_err());
```
::

- **Safety**: Mark critical custom functions or types with `#[must_use]` so callers cannot accidentally ignore a returned error.
- **Debug**: Run `RUST_BACKTRACE=1 cargo run` to inspect the full stack trace of a panic or `anyhow` error chain.

## ⚠️ Edge Cases & Gotchas

- **Whitespace**: `" 42\n".parse::<i32>()` returns `Err(InvalidDigit)`. Always `.trim()` raw lines from stdin, env vars, or files before `.parse()`.
- **Swallowed diagnostics**: `.ok()`, `unwrap_or_default()`, and `let _ = fallible()` silently erase errors, turning misconfigurations into mysterious downstream bugs.
- **`?` type mismatch**: `?` cannot mix `Option` and `Result` in the same function without `.ok_or(...)` or `.transpose()`.
- **Eager allocation**: `opt.ok_or(format!("missing {id}"))` runs `format!` even when `opt` is `Some`—use `.ok_or_else(|| format!(...))` instead.
- **`main` formatting**: Returning `Err(e)` from `fn main() -> Result<(), E>` prints `e` using `Debug` (`{:?}`), not `Display` (`{}`).

## 🔍 Spot the Bug

The ops team sets `PORT="80 "` (with an accidental trailing space). What port does this server bind to?

::code-wrapper{language="rust"}
```rust
fn read_port() -> u16 {
    std::env::var("PORT").ok()
        .and_then(|p| p.parse().ok())
        .unwrap_or(8080)
}
```
::

<details>
<summary>Answer</summary>

`"80 ".parse::<u16>()` fails on the trailing space, `.ok()` converts that `Err` into `None`, and `unwrap_or(8080)` silently starts the server on **8080** with zero warning! Conflating *unset* with *malformed* hides config typos in production.

Distinguish missing env vars from invalid values, and `.trim()` before parsing:

::code-wrapper{language="rust"}
```rust
fn read_port() -> Result<u16, String> {
    match std::env::var("PORT") {
        Err(std::env::VarError::NotPresent) => Ok(8080),
        Err(e) => Err(format!("PORT unreadable: {e}")),
        Ok(p) => p.trim().parse().map_err(|e| format!("invalid PORT {p:?}: {e}")),
    }
}
```
::

</details>
