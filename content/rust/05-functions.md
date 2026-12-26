---
title: "05 — Functions"
description: "Statements vs expressions, divergence, `impl`."
section: "Foundations"
tags: ["functions"]
---

# 05 — Functions

Rust is an **expression-oriented** language: almost every block `{ ... }`, `if`, and `match` evaluates directly to a value, and a function returns its final expression without needing a `return` keyword. At function boundaries, Rust intentionally forbids implicit type inference, default arguments, and function overloading so every signature (`fn parse(s: &str) -> Result<u16, ParseError>`) serves as a self-contained contract that neither changes silently when you edit the body nor surprises callers with hidden moves.

**Practice goal** · Write clean tail-expression functions, choose borrow vs value parameters, and avoid the closure-`return` trap.

## Quick prediction

What does `total()` return, and what happens if you add `;` right after `5`?

::code-wrapper{language="rust"}
```rust
fn total() -> i32 { 5 }
```
::

<details>
<summary>Check your reasoning</summary>

Returns `5`. Without a trailing semicolon, `5` is the block's **tail expression**. Adding `;` (`{ 5; }`) discards the value and turns the block's result into `()` (unit), failing to compile with `expected i32, found ()`.

</details>

## Signatures, Statements & Tail Expressions

Every parameter type and non-`()` return type must be written explicitly:

::code-wrapper{language="rust"}
```rust
fn add(a: i32, b: i32) -> i32 {
    a + b // tail expression (no semicolon!) -> returned
}

fn log_msg(msg: &str) { // omitted `->` means `-> ()`
    println!("[INFO] {msg}");
}
```
::

Any `{ ... }` block is itself an expression you can assign to a variable — watch what a trailing `;` does inside the block:

::code-wrapper{language="rust"}
```rust
fn main() {
    let port = {
        let base = 8000;
        base + 80       // evaluates to 8080
    };
    let empty = { 1 + 1; }; // semicolon throws `2` away -> evaluates to `()`
    println!("{port} {empty:?}"); // 8080 ()
}
```
::

## Early `return` & The Closure `return` Trap

Use explicit `return` only for **early exits** (guard clauses); leave the final happy-path value as a clean tail expression:

::code-wrapper{language="rust"}
```rust
fn classify_ms(ms: u32) -> &'static str {
    if ms == 0 {
        return "instant";
    }
    if ms < 100 { "fast" } else { "slow" }
}
```
::

**❌ Naive**: Using `.for_each(|x| { return ...; })` thinking `return` exits the outer function! In Rust, `return` inside a closure **only exits that single closure invocation**:

::code-wrapper{language="rust"}
```rust
fn contains_zero_buggy(nums: &[i32]) -> bool {
    nums.iter().for_each(|&x| {
        if x == 0 { return; } // exits ONLY this closure call!
    });
    false // ALWAYS returns false!
}
```
::

**✅ Pro**: Use iterator short-circuit methods (`any`, `all`, `find`, `try_for_each`) or a standard `for` loop when you want early function return:

::code-wrapper{language="rust"}
```rust
fn contains_zero(nums: &[i32]) -> bool {
    nums.iter().any(|&x| x == 0)
}
```
::

## Choosing Parameter Types: Borrow vs Take Ownership

Passing a non-`Copy` value (`String`, `Vec<T>`) by value **moves** ownership into the function, consuming the caller's variable. When a function only reads data, accept borrowed views (`&str`, `&[T]`) instead of `&String` or `&Vec<T>`:

::code-wrapper{language="rust"}
```rust
fn word_count(text: &str) -> usize { // accepts &str, &String, string literals, slices!
    text.split_whitespace().count()
}

fn main() {
    let owned = String::from("rust is fast");
    println!("{} {}", word_count(&owned), word_count("hi there"));
    println!("still mine: {owned}"); // `owned` was only borrowed, not moved!
}
```
::

## Diverging Functions (`-> !`)

The **never type** `!` marks a function that never returns control to its caller (it panics, exits the process, or loops forever). Because `!` never produces a value, the type checker allows it to coerce into **any** expected branch type:

::code-wrapper{language="rust"}
```rust
fn abort_startup(reason: &str) -> ! {
    eprintln!("FATAL: {reason}");
    std::process::exit(1)
}

fn load_port(raw: &str) -> u16 {
    match raw.parse() {
        Ok(p) => p,                 // arm produces u16
        Err(_) => abort_startup(raw), // `!` satisfies u16!
    }
}
```
::

## Function Pointers vs Closures

Nested `fn` items cannot capture local variables from their enclosing function — use a closure (`|x| ...`) when capturing state, and accept `impl Fn(...)` in higher-order functions so callers can pass either a plain `fn` or a capturing closure:

::code-wrapper{language="rust"}
```rust
fn apply_twice(x: i32, f: impl Fn(i32) -> i32) -> i32 {
    f(f(x))
}

fn double(n: i32) -> i32 { n * 2 }

fn main() {
    let offset = 3;
    println!("{}", apply_twice(5, double));          // 20 (fn item)
    println!("{}", apply_twice(5, |n| n + offset));  // 11 (capturing closure)
}
```
::

## 💡 Tips & Tricks

- **Safety**: Mark pure functions or builders whose return value should never be silently ignored with `#[must_use]` so unused results trigger a compiler warning.
- **Debug**: Put `#[track_caller]` on small assertion or unwrap helpers so panic stack traces report the **caller's** file and line number instead of the helper's body.
- **Idiom**: Destructure tuples or newtypes right in the signature: `fn area((w, h): (u32, u32)) -> u32 { w * h }`.
- **API Design**: Since Rust has no default or keyword arguments, use an explicit options struct with `Default` or the Builder pattern once a function exceeds 3–4 parameters.

## ⚠️ Edge Cases & Gotchas

- **Trailing Semicolon**: Ending a `-> T` function with `expr;` is Rust's #1 newcomer compile error (`expected T, found ()`). Remove the `;`.
- **Closure `return`**: `return` inside `|...| { ... }` returns from the closure, never from the enclosing `fn`.
- **No Guaranteed Tail-Call Optimization (TCO)**: Deep recursion (`1_000_000` frames) will overflow the thread stack and abort the process even in `--release`. Rewrite unbounded recursion as an explicit loop + `Vec` stack.
- **Nested `fn` Scope**: Defining `fn helper() {}` inside `main()` hides `helper`, but `helper` **cannot** read local variables of `main()` (`error[E0434]`).
- **`&String` Parameter Anti-Pattern**: Accepting `s: &String` forces callers holding a `"literal"` or `&str` slice to heap-allocate a brand-new `String` just to call your function! Always accept `&str`.

## 🔍 Spot the Bug

Why does `validate_token` fail to compile, and what single character fixes it?

::code-wrapper{language="rust"}
```rust
pub fn validate_token(tok: &str) -> bool {
    if tok.len() < 16 {
        return false;
    }
    tok.bytes().all(|b| b.is_ascii_hexdigit());
}
```
::

<details>
<summary>Answer</summary>

The trailing `;` on the last line turns the `bool` result of `.all(...)` into a discarded statement, leaving the function returning `()` instead of `bool` (`error[E0308]: mismatched types — expected bool, found ()`).

Remove the final semicolon:

::code-wrapper{language="rust"}
```rust
pub fn validate_token(tok: &str) -> bool {
    if tok.len() < 16 {
        return false;
    }
    tok.bytes().all(|b| b.is_ascii_hexdigit())
}
```
::

</details>
