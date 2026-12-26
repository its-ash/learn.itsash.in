---
title: "17 — Closures"
description: "`Fn`/`FnMut`/`FnOnce`, capture, `move`."
section: "Intermediate"
tags: ["closures"]
---

# 17 — Closures

A **closure** (`|x| x + offset`) is an anonymous function that captures variables from its enclosing scope. Under the hood, there is zero magic or hidden garbage-collected heap frame: `rustc` desugars every closure into a bespoke, unnameable **anonymous struct** holding only the captured fields, plus an implementation of `Fn`, `FnMut`, or `FnOnce`. That means non-capturing closures coerce directly to bare `fn` pointers, and capturing closures sit right on the stack and inline just like hand-written structs!

**Practice goal** · Call a closure twice after moving a string into it.

## Quick prediction

What happens here, and why?

::code-wrapper{language="rust"}
```rust
let s = String::from("id"); let f = move || s.len(); println!("{}", f() + f());
```
::

<details>
<summary>Check your reasoning</summary>

Prints `4`. A common myth is that `move` makes a closure `FnOnce` (callable only once). In reality, `move` dictates **how `s` enters** the closure's struct (by value), while `Fn` / `FnMut` / `FnOnce` depends on **what the body does** with `s`. Because `s.len()` only reads `&self.s`, `f` implements `Fn` and can be called any number of times!

</details>

## Syntax & One-Shot Type Inference

Closures infer parameter and return types from usage, locking onto the **first** concrete type they are called with (closures cannot be polymorphic like `fn id<T>(x: T) -> T`):

::code-wrapper{language="rust"}
```rust
let factor = 3;
let scale = |x| x * factor; // captures `&factor` from enclosing scope
println!("{}", scale(5));   // 15 — locks `scale` to `i32 -> i32`
// scale(5.0);              // error[E0308]: expected integer, found floating-point
```
::

Non-capturing closures (`|a, b| a + b`) hold zero state (`size_of == 0`) and coerce automatically to raw function pointers `fn(i32, i32) -> i32`.

## Capture Modes & the `Fn` Trait Hierarchy

By default, the compiler inspects the closure body and captures each variable (or individual struct field, since Edition 2021 **disjoint field capture**) using the *least restrictive* mode possible:

| What the Closure Body Does | Default Capture Field | Highest Trait Implemented | Who Can Call It? |
|---|---|---|---|
| **Only reads** captured state | `&T` (shared borrow) | **`Fn`** (also `FnMut` + `FnOnce`) | Concurrent `&f` callers, any number of times |
| **Mutates** captured state | `&mut T` (exclusive borrow) | **`FnMut`** (also `FnOnce`) | Sequential `&mut f` callers (closure binding needs `let mut`) |
| **Moves/drops** captured value out | `T` (by value) | **`FnOnce`** only | Single consuming `f()` call |

::code-wrapper{language="rust"}
```rust
struct Account { owner: String, balance: i64 }
let mut acc = Account { owner: "Ada".into(), balance: 100 };

let mut deposit = |amt| acc.balance += amt; // captures ONLY `&mut acc.balance`!
println!("owner={}", acc.owner);            // OK: `acc.owner` is completely unborrowed!
deposit(50);                                // `let mut deposit` required for `FnMut`
println!("bal={}", acc.balance);            // 150 (borrow ends after last `deposit` call)
```
::

If the body moves an owned value *out* of the closure (e.g., `drop(s)` or returning `s`), calling it twice would double-free or duplicate `s`, so it implements **only** `FnOnce`:

::code-wrapper{language="rust"}
```rust
let token = String::from("secret");
let consume = || token; // returns `token` by value -> `FnOnce` only
println!("{}", consume());
// consume();           // error[E0382]: use of moved value: `consume`
```
::

## `move` Closures & the `Copy` Detachment Trap

Adding `move` forces the closure struct to take **ownership** of every variable it touches — mandatory whenever a closure escapes the current stack frame (returned via `-> impl Fn(...)`, spawned onto a thread, or pushed into an async task):

::code-wrapper{language="rust"}
```rust
fn make_prefixer(prefix: String) -> impl Fn(&str) -> String {
    move |name| format!("{prefix}:{name}") // owns `prefix`, yet implements `Fn`!
}

let tag = make_prefixer("svc".into());
println!("{} {}", tag("auth"), tag("pay")); // svc:auth svc:pay
```
::

Watch the **`move` + `Copy` trap**: moving an `i32` copies its bits into the closure's struct. Mutating it inside the closure mutates the closure's private copy, leaving the outer variable untouched:

::code-wrapper{language="rust"}
```rust
let mut n = 10;
let mut bump = move || { n += 1; n }; // copies `10` into `bump`'s own field!
println!("{} {} | outer={n}", bump(), bump()); // 11 12 | outer=10
```
::

## Accepting & Storing Closures in APIs

When writing a higher-order function, ask for the **weakest** trait bound you actually need so callers can pass more kinds of closures (`FnOnce` accepts everything; `FnMut` accepts `Fn` and `FnMut`; `Fn` accepts only `Fn`):

::code-wrapper{language="rust"}
```rust
fn retry_twice<T, E>(mut op: impl FnMut() -> Result<T, E>) -> Result<T, E> {
    op().or_else(|_| op())
}

// Every closure expression has a unique anonymous type -> box as `dyn Fn` to mix them:
let ops: [Box<dyn Fn(i32) -> i32>; 2] = [Box::new(|x| x + 1), Box::new(|x| x * 10)];
println!("{} {}", ops[0](3), ops[1](3)); // 4 30
```
::

## 💡 Tips & Tricks

- **Performance**: Always prefer `.unwrap_or_else(|| expensive())` and `.ok_or_else(|| BuildErr::new())` over `.unwrap_or(expensive())` — eager arguments evaluate **even on `Some`/`Ok`**, whereas the closure runs lazily only on `None`/`Err`!
- **Idiom**: Pass existing method/function names directly without wrapping them in redundant closures: `.map(str::trim)`, `.filter_map(|s| s.parse().ok())`, `.map(Box::new)`.
- **API Design**: Bound one-shot callbacks (like `thread::spawn`, `Option::map`, or transaction wrappers) with `FnOnce`, stateful loop callbacks with `FnMut`, and concurrent/reentrant callbacks with `Fn`.
- **Clarity**: Remember the golden rule — **`move` controls how data enters the closure; `Fn`/`FnMut`/`FnOnce` controls how data leaves or mutates when called.**
- **Debug**: Compiler error `E0373: closure may outlive the current function, but it borrows x` almost always means a returned or spawned closure needs the `move` keyword (or `let x = Arc::clone(&x); move || ...` if the caller also still needs `x`).

## ⚠️ Edge Cases & Gotchas

- **Unique unnameable types**: Even two identical closures `let a = |x: i32| x; let b = |x: i32| x;` have **distinct types**! You cannot assign `b` to `a` unless coerced to a `fn(i32) -> i32` pointer or boxed behind `dyn Fn(i32) -> i32`.
- **Forgotten `let mut` on `FnMut`**: Calling a closure that mutates a captured counter requires `let mut f = || count += 1;` because `FnMut::call_mut(&mut self)` mutates the closure's internal state struct.
- **Accidental whole-struct move with `move`**: While normal closures do disjoint field capture (`|| println!("{}", u.name)` borrows only `u.name`), adding `move` (`move || println!("{}", u.name)`) still moves `u.name` — and if `u` implements `Drop`, `u` cannot be partially moved so the **entire** `u` struct is moved! Bind `let name = &u.name;` or clone the field before `move ||`.
- **Held `&mut` lockouts**: Between creating `let mut push = || v.push(1);` and the *final* call to `push()`, you cannot even read `v.len()` because `push` holds an active `&mut Vec`.

## 🔍 Spot the Bug

Why does storing these button click handlers fail to compile, and what single keyword fixes it?

::code-wrapper{language="rust"}
```rust
fn build_handlers() -> Vec<Box<dyn Fn()>> {
    let mut handlers: Vec<Box<dyn Fn()>> = Vec::new();
    for id in 0..3 {
        let label = format!("btn-{id}");
        handlers.push(Box::new(|| println!("{label}")));
    }
    handlers
}
```
::

<details>
<summary>Answer</summary>

Without `move`, the closure borrows `&label`, which is dropped at the end of each `for` iteration (`error[E0597]: label does not live long enough`), and `Box<dyn Fn()>` requires `'static` (no short-lived stack borrows).

Add `move` so each boxed closure struct takes ownership of its own `label` `String`:

::code-wrapper{language="rust"}
```rust
handlers.push(Box::new(move || println!("{label}")));
```
::

Bonus win over JavaScript/Python loop-capture bugs: each iteration creates a fresh `label` moved into its own closure struct, printing `btn-0`, `btn-1`, `btn-2` cleanly!

</details>
