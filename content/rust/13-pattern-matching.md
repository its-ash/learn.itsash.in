---
title: "13 — Pattern Matching"
description: "All pattern forms, binding modes, guards."
section: "Intermediate"
tags: ["pattern", "matching"]
---

# 13 — Pattern Matching

**Pattern matching** lets you test a value's structural shape and extract its inner fields in one atomic, compiler-verified step. Instead of chaining fragile `if/else` checks followed by `.unwrap()` getters that can drift out of sync, Rust compiles `match` arms into an optimal decision tree and statically proves no case was forgotten. Under the hood, patterns also obey ownership: matching a value directly moves its fields, while matching a reference automatically borrows them ("match ergonomics").

**Practice goal** · Handle both range endpoints and one outside value.

## Quick prediction

What happens here, and why?

::code-wrapper{language="rust"}
```rust
println!("{}", matches!(Some(0), Some(1..=9)));
```
::

<details>
<summary>Check your reasoning</summary>

Prints `false`. The inclusive range pattern `1..=9` matches `1` through `9` (including both endpoints), so `0` falls outside the range even though the outer `Some(...)` wrapper matched.

</details>

## Literals, `|` Alternation, Ranges, & `@` Bindings

A single `match` arm can combine alternatives (`|`), inclusive ranges (`..=`), `@` sub-pattern bindings (test a range *and* keep the matched value), and `if` boolean guards:

::code-wrapper{language="rust"}
```rust
fn classify_http(code: u16) -> String {
    match code {
        200 | 204 => String::from("ok"),
        c @ 201..=299 => format!("2xx success ({c})"), // `@` binds `c` while testing range
        c @ 400..=599 if c != 418 => format!("error {c}"),
        418 => String::from("teapot"),
        _ => String::from("other"),
    }
}
```
::

Notice how `if` guards apply to the **entire** `|` group: `4 | 5 | 6 if ready` parses as `(4 | 5 | 6) if ready`, never `4 | 5 | (6 if ready)`.

## Structural Destructuring: Structs, Tuples, & Slices

Patterns mirror construction syntax in reverse — destructuring nested structs, tuples, and dynamically sized slices `&[T]` cleanly:

::code-wrapper{language="rust"}
```rust
struct Event { id: u64, coords: (i32, i32), urgent: bool }

let ev = Event { id: 9, coords: (0, -4), urgent: true };
match ev {
    Event { coords: (0, y), urgent: true, .. } => println!("urgent on Y-axis: {y}"),
    Event { id, .. } => println!("normal event #{id}"), // `..` skips remaining fields
}
```
::

Slice patterns work on arrays *and* variable-length slices `&[T]`, letting you peel off prefixes, suffixes, and middle sub-slices (`rest @ ..`):

::code-wrapper{language="rust"}
```rust
fn parse_cmd(tokens: &[&str]) -> String {
    match tokens {
        [] => "empty".into(),
        ["ping"] => "pong".into(),
        ["set", key, vals @ ..] if !vals.is_empty() => format!("{key}={vals:?}"),
        [head, .., tail] => format!("{head}..{tail}"),
    }
}
```
::

## The Bare-Identifier Shadowing Trap

**❌ Naive** — Putting a lowercase variable name inside a `match` arm does **not** compare against that variable! It creates a brand-new catch-all binding that shadows the outer variable and matches *everything*:

::code-wrapper{language="rust"}
```rust
let expected = 200;
let status = 500;
match status {
    expected => println!("matched {expected}!"), // BUG: binds new `expected = 500`!
}
```
::

**✅ Pro** — Use an `if` guard to compare against a runtime variable, or use an `UPPER_CASE` `const` item (which Rust treats as a constant pattern):

::code-wrapper{language="rust"}
```rust
const OK: u16 = 200;
let expected = 204;
match 500u16 {
    OK => println!("const 200"),
    c if c == expected => println!("runtime match {c}"),
    other => println!("failed: {other}"),
}
```
::

## Ownership in Patterns & `let ... else`

Matching on an owned `Option<String>` **moves** the `String` out, whereas matching on `&opt` or `&mut opt` automatically binds `s: &String` or `s: &mut String` via match ergonomics:

::code-wrapper{language="rust"}
```rust
let mut opt = Some(String::from("hello"));
if let Some(s) = &mut opt { s.push('!'); } // borrows mutably (`s: &mut String`)
println!("{opt:?}");                       // Some("hello!") — `opt` still alive!
```
::

For early-return extraction ("unwrap or bail") and multi-condition unpacking (Edition 2024 `let` chains), prefer `let ... else` and `if let &&` over rightward-drifting nested `match` blocks:

::code-wrapper{language="rust"}
```rust
fn parse_port(raw: Option<&str>) -> Option<u16> {
    let Some(text) = raw else { return None }; // refutable pattern + diverging `else`
    if let Ok(port) = text.trim().parse::<u16>() && port >= 1024 {
        return Some(port);
    }
    None
}
```
::

To match a heap `String` against string literals, borrow it first with `match cmd.as_str() { "quit" => ... }` because string literals are `&str` patterns.

## 💡 Tips & Tricks

- **Idiom**: Use `let Some(val) = expr else { return Err(...) };` to keep the happy path unindented at column 4 instead of nesting `match` arms.
- **Idiom**: In Rust 2024+, combine pattern checks and boolean conditions cleanly with `let` chains: `if let Some(user) = req.user && user.is_admin && let Some(tok) = req.token { ... }`.
- **Clarity**: Use `n @ 1..=10` whenever you want to verify a number or char sits inside a range *and* bind `n` for formatting or arithmetic on the right-hand side.
- **Idiom**: Match `cmd.as_str()` (or `&*cmd`) to test an owned `String` against `"start" | "stop"` literals without allocating.
- **Lint**: Never ignore `warning: unreachable pattern` — nine times out of ten it means a typoed variant name turned into a lowercase variable binding that swallows every case below it!

## ⚠️ Edge Cases & Gotchas

- **Lowercase names always bind**: `match code { target_code => ... }` silently matches `500` even when `target_code == 200`. Only `const` items, unit structs, and enum paths compare by value.
- **Guard precedence**: In `A | B | C if cond => ...`, `cond` gates all three patterns `A`, `B`, and `C`.
- **Guards don't prove exhaustiveness**: Even if you write `Some(n) if n >= 0` followed by `Some(n) if n < 0`, the compiler still requires a guardless `Some(_)` or `_` fallback arm because arbitrary guard expressions aren't solved by the exhaustiveness checker.
- **Accidental partial move**: Writing `match opt { Some(s) => ..., None => ... }` consumes `opt` if `s` is `String`. Match `&opt` when you only need to inspect it.
- **Exclusive numeric ranges**: Exclusive range patterns (`0..10`) were historically unstable/restricted compared to inclusive ranges (`0..=9`); always prefer explicit inclusive endpoints `lo..=hi` in patterns so boundary coverage is unmistakable.

## 🔍 Spot the Bug

Why does `verify_pin(9999, 1234)` print `"Access granted"`?

::code-wrapper{language="rust"}
```rust
fn verify_pin(entered: u16, actual_pin: u16) -> &'static str {
    match entered {
        actual_pin => "Access granted",
        _ => "Access denied",
    }
}

fn main() {
    println!("{}", verify_pin(9999, 1234));
}
```
::

<details>
<summary>Answer</summary>

`actual_pin` in the first `match` arm is a **bare identifier pattern**, so instead of comparing `entered == actual_pin`, it creates a new local variable `actual_pin` bound to `9999` and matches unconditionally! (`rustc` also emits an `unreachable pattern` + `unused variable` warning.)

Compare runtime variables with a match guard (or a simple `if entered == actual_pin`):

::code-wrapper{language="rust"}
```rust
fn verify_pin(entered: u16, actual_pin: u16) -> &'static str {
    match entered {
        pin if pin == actual_pin => "Access granted",
        _ => "Access denied",
    }
}
```
::

</details>
