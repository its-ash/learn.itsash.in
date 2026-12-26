---
title: "24 — Macros"
description: "`macro_rules!`, repetition, hygiene, double-evaluation trap."
section: "Advanced"
tags: ["macros"]
---

# 24 — Macros

Functions and generics require fixed arity and concrete signatures—they can't accept variadic arguments like `println!("{x} {y}")` or generate trait implementations like `#[derive(Debug)]`. Rust macros operate on structured **token trees** during compilation, expanding before type-checking runs. Under the hood, unlike C's text-pasting `#define`, Rust's `macro_rules!` preserves AST expression boundaries and variable **hygiene**, preventing operator-precedence bugs and accidental local variable shadowing while still Type-checking every expanded line.

**Practice goal** · Compare cloning a vector element with cloning a shared pointer.

## Quick prediction

What happens here, and why?

::code-wrapper{language="rust"}
```rust
let v = vec![String::new(); 3];
```
::

<details>
<summary>Check your reasoning</summary>

Creates a `Vec<String>` containing **three independent** empty `String` values by evaluating the expression once and calling `.clone()` for the remaining slots. (If you pass `Rc::new(...)`, `.clone()` shares the same allocation across all 3 slots!)

</details>

## Declarative Macros (`macro_rules!`) & Double Evaluation

`$x:expr` captures an entire AST expression as a single unit—so `square!(1 + 2)` expands safely to `(1 + 2) * (1 + 2) == 9` (never C's broken `1 + 2 * 1 + 2 == 5`).

**❌ Naive**: Pasting `$x` twice evaluates side effects (function calls, I/O, atomics) **twice**:

::code-wrapper{language="rust"}
```rust
macro_rules! bad_square { ($x:expr) => { $x * $x }; }

let mut n = 0;
let mut step = || { n += 1; n };
assert_eq!(bad_square!(step()), 2); // Bug: step() * step() == 1 * 2!
```
::

**✅ Pro**: Wrap multi-statement macro expressions in double braces `{{ ... }}` and bind `$x` to a local variable once:

::code-wrapper{language="rust"}
```rust
macro_rules! square {
    ($x:expr) => {{
        let val = $x; // evaluated once; hygienic name cannot clash with caller!
        val * val
    }};
}
```
::

## Common Fragment Specifiers

| Specifier | What it matches | Example input |
|---|---|---|
| `$e:expr` | Any Rust expression | `a + b`, `foo()`, `if c { 1 } else { 2 }` |
| `$i:ident` | Variable, function, or type identifier | `count`, `User` |
| `$t:ty` | Type signature | `i32`, `Result<Vec<u8>, io::Error>` |
| `$p:pat` | Match pattern | `Some(x)`, `1..=5` |
| `$l:literal` | Constant literal | `42`, `"hello"`, `true` |
| `$tt:tt` | Single token or `{...}` / `(...)` / `[...]` group | Anything |

## Variadic Repetition (`$()*`, `$()+`, `$()?`)

Use `$( ... ),*` (zero or more) or `$( ... ),+` (one or more) plus `$(,)?` for optional trailing commas:

::code-wrapper{language="rust"}
```rust
macro_rules! map {
    ($($k:expr => $v:expr),* $(,)?) => {{
        let mut m = std::collections::HashMap::new();
        $( m.insert($k, $v); )*
        m
    }};
}

let scores = map! { "alice" => 10, "bob" => 20, };
assert_eq!(scores["bob"], 20);
```
::

## Arm Ordering & Hygiene

Macro arms match **top to bottom**, and greedy matchers like `$x:expr` swallow bare keywords if placed first:

::code-wrapper{language="rust"}
```rust
macro_rules! tag {
    (ping) => { "matched literal keyword ping" }; // specific arm FIRST!
    ($x:expr) => { "matched generic expression" };
}
assert_eq!(tag!(ping), "matched literal keyword ping");
```
::

Hygiene guarantees variables introduced *inside* a macro live in a distinct syntax context from caller variables of the exact same name:

::code-wrapper{language="rust"}
```rust
macro_rules! shadow_attempt { () => { let x = 999; }; }

let x = 1;
shadow_attempt!();
assert_eq!(x, 1); // caller's `x` is untouched
```
::

## Essential Built-in Compiler Macros

Rust ships compile-time introspection and control helpers you should know by heart:

::code-wrapper{language="rust"}
```rust
assert_eq!(stringify!(1 + 2), "1 + 2");          // tokens → &'static str
assert_eq!(concat!("v", 1, ".", 0), "v1.0");     // compile-time string join
assert!(matches!(Some(4), Some(1..=5)));         // boolean pattern check
let port = dbg!(4000 + 4000);                    // logs file:line & returns 8000
```
::

## 💡 Tips & Tricks

- **Idiom**: Write a plain function or generic trait first; reach for `macro_rules!` only for variadic arguments, DSL syntax, or eliminating repetitive impl boilerplate across primitive types.
- **Debug**: Run `cargo expand` (via `cargo install cargo-expand`) to inspect the exact Rust source code produced after all declarative and procedural (`#[derive]`) macros expand.
- **Idiom**: Prefix internal helper rules inside exported macros with `@` (e.g., `(@inner $x:expr) => ...`) so recursive steps don't collide with public invocation patterns.
- **Portability**: Inside `#[macro_export]` macros, reference your own crate items via `$crate::MyType` (and std via `::std::...`) so the macro works regardless of what the caller has imported.

## ⚠️ Edge Cases & Gotchas

- **Double evaluation**: Mentioning `$x` multiple times in the expansion re-executes `$x` every time—bind `let val = $x;` first.
- **Top-down file scoping**: Unlike functions, a local `macro_rules!` is only visible *below* its definition line unless exported via `pub(crate) use my_macro;`.
- **`#[macro_export]` hoists to root**: Annotating a macro deep in `src/net/http.rs` with `#[macro_export]` places it at the crate root (`my_crate::my_macro!`), not `my_crate::net::http::my_macro!`.
- **Single-expression braces**: Expanding to multiple statements without an outer `{ ... }` block (`{{ ... }}` inside the macro arm) breaks when callers write `let v = my_macro!(...);`.
- **`todo!()` vs `unimplemented!()`**: Both type-check as `!` (any return type) and panic at runtime—configure Clippy (`clippy::todo`) in CI so unfinished branches never ship.

## 🔍 Spot the Bug

Two separate bugs break `let v = log_val!(tick());`—one at compile time and one at runtime. Spot both:

::code-wrapper{language="rust"}
```rust
macro_rules! log_val {
    ($x:expr) => {
        println!("val = {}", $x);
        $x
    };
}
```
::

<details>
<summary>Answer</summary>

1. **Compile error**: Because the outer `{ ... }` belongs to the macro arm syntax itself, `let v = log_val!(tick());` expands to `let v = println!(...); tick();`—missing an enclosing block expression!
2. **Double-evaluation bug**: `$x` is expanded twice, so `tick()` runs once for `println!` and a *second* time for the returned value.

Wrap in double braces `{{ ... }}` and evaluate `$x` once into a hygienic binding:

::code-wrapper{language="rust"}
```rust
macro_rules! log_val {
    ($x:expr) => {{
        let val = $x;
        println!("val = {val}");
        val
    }};
}
```
::

</details>
