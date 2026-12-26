---
title: "06 — Control Flow"
description: "`if`/`while`/`for`/`loop`/`match` as expressions."
section: "Foundations"
tags: ["control", "flow"]
---

# 06 — Control Flow

In Rust, branching and looping constructs do more than steer execution — `if`, `match`, and `loop` are **typed expressions** that hand values directly into immutable bindings, eliminating uninitialized "result" variables. At the same time, the compiler enforces **strict boolean conditions** (no truthy `0` or `""`), **exhaustive `match` coverage** (you cannot forget an edge state), and **iterator ownership rules** (`for x in &v` vs `for x in v`) so loops can never mutate and invalidate a collection mid-pass.

**Practice goal** · Return values directly from `if`, `loop`, and `match` expressions while avoiding range, ownership, and match-guard pitfalls.

## Quick prediction

What value is bound to `retries`, and would this compile with `while` instead of `loop`?

::code-wrapper{language="rust"}
```rust
let retries = loop { break 3; };
```
::

<details>
<summary>Check your reasoning</summary>

Binds `3` (`i32`) to `retries`. Only `loop` can `break` with a value! A `while` or `for` loop might exit naturally when its condition or iterator finishes without ever hitting `break`, so `while` and `for` always evaluate to `()`.

</details>

## `if` Expressions & Strict `bool` Conditions

Rust rejects "truthy" integers, pointers, or collections (`if count` and `if items` fail to compile) — conditions must evaluate to `bool`. When used as an expression, every branch of `if / else` must produce the **exact same type**:

::code-wrapper{language="rust"}
```rust
fn main() {
    let items = [10, 20];
    let status = if !items.is_empty() { "ready" } else { "empty" };
    println!("{status}"); // ready
    // let bad = if items.len() > 0 { 1 }; // error: `if` without `else` evaluates to `()`
}
```
::

In Rust Edition 2024, **let-chains** let you combine pattern matching and boolean checks cleanly in one flat `if` without nested pyramids:

::code-wrapper{language="rust"}
```rust
fn check(raw: Option<&str>) -> bool {
    if let Some(s) = raw && !s.is_empty() && let Ok(n) = s.parse::<u16>() {
        n >= 1024
    } else {
        false
    }
}
```
::

## `loop`, Labeled Breaks & `while let`

Use `loop { ... break val; }` for retry loops or searches that compute a result, and use **loop labels** (`'outer:`) to break or continue an enclosing loop directly — even carrying a value out of nested loops:

::code-wrapper{language="rust"}
```rust
fn first_pair_summing_to(grid: &[[i32; 2]], target: i32) -> Option<(usize, i32)> {
    let mut r = 0;
    'rows: loop {
        if r >= grid.len() { break None; }
        for &val in &grid[r] {
            if val == target { break 'rows Some((r, val)); }
        }
        r += 1;
    }
}
```
::

`while let` repeats as long as a pattern continues to match (ideal for draining queues or iterators):

::code-wrapper{language="rust"}
```rust
fn main() {
    let mut jobs = vec!["build", "test"];
    while let Some(job) = jobs.pop() {
        println!("running {job}"); // test, then build
    }
}
```
::

## `for` Loops, Range Traps & Collection Ownership

`a..b` excludes `b`; `a..=b` includes `b`. Watch out for descending ranges:

**❌ Naive**: Writing `5..0` expecting to count down. In Rust, any `start..end` where `start >= end` is simply **an empty range** (zero iterations, zero warnings!):

::code-wrapper{language="rust"}
```rust
fn main() {
    println!("count: {}", (5..0).count());       // 0! Never runs!
    let countdown: Vec<_> = (0..5).rev().collect(); // ✅ [4, 3, 2, 1, 0]
    println!("{countdown:?}");
}
```
::

How you pass a collection to `for` determines whether you **borrow**, **mutate**, or **consume** it:

| Loop Form | Calls Under the Hood | Element Type | Collection Afterward |
|---|---|---|---|
| `for x in &v` | `v.iter()` | `&T` (shared borrow) | Still usable! |
| `for x in &mut v` | `v.iter_mut()` | `&mut T` (mutable borrow) | Still usable (modified)! |
| `for x in v` | `v.into_iter()` | `T` (moved ownership) | **Moved & unusable!** |

::code-wrapper{language="rust"}
```rust
fn main() {
    let mut tags = vec![String::from("v1"), String::from("v2")];
    for t in &mut tags { t.push_str(".0"); } // mutate in place
    tags.retain(|t| t != "v1.0");            // safe removal (mutating `tags` inside `for` won't compile!)
    println!("{tags:?}");                    // ["v2.0"]
}
```
::

## Exhaustive `match` & The Match-Guard Rule

`match` checks patterns top-to-bottom and **must cover every possible value** of the input type at compile time:

::code-wrapper{language="rust"}
```rust
fn http_class(code: u16) -> &'static str {
    match code {
        200 | 201 | 204 => "success",
        300..=399 => "redirect",
        400..=499 => "client_err",
        500..=599 => "server_err",
        _ => "other",
    }
}
```
::

**Tricky**: Match guards (`if cond`) can execute arbitrary logic, so the compiler **never counts a guarded arm toward exhaustiveness** — even if `x > 0` and `x <= 0` look mathematically complete! Prefer range patterns (`i32::MIN..=0` and `1..=i32::MAX`) so the compiler proves full coverage without a dummy `_` fallback:

::code-wrapper{language="rust"}
```rust
fn sign(n: i32) -> i8 {
    match n {
        i32::MIN..=-1 => -1,
        0 => 0,
        1..=i32::MAX => 1, // 100% of i32 covered — compiles with NO `_` arm!
    }
}
```
::

## 💡 Tips & Tricks

- **Idiom**: Use the `matches!(val, Ok(1..=10))` macro whenever you want a clean `bool` pattern check without writing a full `match` block.
- **Safety**: Avoid catch-all `_ => ...` arms when matching your own domain `enum`s — if you add a new variant six months later, an exhaustive `match` immediately flags every call site you need to update!
- **Performance**: To remove elements from a `Vec` conditionally, use `v.retain(|x| keep(x))` instead of index loops — it runs in single-pass $O(n)$ time with zero borrow conflicts.
- **Clarity**: Turn `#![deny(unreachable_patterns)]` on so shadowed/overlapping `match` arms fail the build instead of emitting an easy-to-miss warning.

## ⚠️ Edge Cases & Gotchas

- **Accidental Move in `for`**: `for item in items` consumes `items` via `IntoIterator`. Default to `for item in &items` unless you purposefully want to dismantle the vector.
- **Backwards Ranges**: `10..1` produces zero items. Always write `(1..10).rev()` (or `(1..=10).rev()`) to count downward.
- **Inclusive `..= MAX` Loops**: Writing `for i in 0u8..255` skips `255`! Use `0u8..=255` when iterating the full domain of an integer type (and never write `while i <= 255` on a `u8`, which overflows or loops infinitely!).
- **Top-Down Shadowing in `match`**: Putting `0..=100 => "ok"` above `50 => "half"` makes the `50` arm completely dead code because arms match top to bottom.
- **Variable Catch-All Typo**: Matching against a misspelled identifier (`match status { Ok => ... }`) binds a **brand-new variable named `Ok`** that matches *everything* instead of checking a constant or enum path! Watch compiler `unreachable pattern` and `non_snake_case` warnings closely.

## 🔍 Spot the Bug

A security filter categorizes transaction amounts (`i64` cents). What dangerous input slips into `"low"` because of how the developer silenced the exhaustiveness error?

::code-wrapper{language="rust"}
```rust
pub fn risk_tier(cents: i64) -> &'static str {
    match cents {
        n if n >= 0 && n < 10_000 => "low",
        n if n >= 10_000 && n < 500_000 => "medium",
        n if n >= 500_000 => "high",
        _ => "low", // added to silence E0004 non-exhaustive match
    }
}
```
::

<details>
<summary>Answer</summary>

Because guarded `if` arms don't prove exhaustiveness, the developer added `_ => "low"`. Any **negative** `cents` value (e.g., `-9_000_000` from a refund bug or signed overflow exploit) fails all three `n >= 0` guards and silently falls through to `"low"` risk!

Fix: replace guards with compiler-verified exhaustive ranges so zero gaps can hide:

::code-wrapper{language="rust"}
```rust
pub fn risk_tier(cents: i64) -> &'static str {
    match cents {
        i64::MIN..=-1 => "invalid_high",
        0..=9_999 => "low",
        10_000..=499_999 => "medium",
        500_000..=i64::MAX => "high",
    }
}
```
::

</details>
