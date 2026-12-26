---
title: "10 — Lifetimes"
description: "`'a`, elision rules, `'static`, `T: 'static`."
section: "Intermediate"
tags: ["lifetimes"]
---

# 10 — Lifetimes

A **lifetime** (`'a`) is the compile-time region of code during which a reference is guaranteed to point to live memory. In C or C++, returning a pointer to a freed stack variable or mutated buffer silently corrupts memory; in Rust, lifetimes let the compiler prove across function and struct boundaries that no reference ever outlives its owner. Under the hood, lifetimes erase completely before code generation — they add zero bytes and zero runtime instructions.

**Practice goal** · Allow a temporary second argument without shortening the result lifetime.

## Quick prediction

What happens here, and why?

::code-wrapper{language="rust"}
```rust
fn first<'a>(x: &'a str, _: &str) -> &'a str { x }
```
::

<details>
<summary>Check your reasoning</summary>

Ties the returned `&str` **only** to `x`'s lifetime. Leaving the second parameter with its own independent (elided) lifetime lets callers pass a short-lived temporary as the second argument while keeping the return value alive as long as `x`.

</details>

## Dangling References & Lifetime Annotations

Every borrow has a lifetime, even when you don't write it. If data dies before its reference is used, compilation stops:

::code-wrapper{language="rust"}
```rust
let r;
{
    let x = 5;
    r = &x;
} // `x` is dropped here
// println!("{r}"); // error[E0597]: `x` does not live long enough
```
::

Inside a single function, the compiler sees every scope directly. Across function signatures, however, Rust checks callers and callees **independently** using only the signature. When a returned reference could come from multiple inputs, you must state the contract with `'a`:

::code-wrapper{language="rust"}
```rust
fn longest<'a>(x: &'a str, y: &'a str) -> &'a str {
    if x.len() > y.len() { x } else { y }
}

let (a, b) = (String::from("rustacean"), String::from(" crab"));
println!("{}", longest(&a, &b)); // rustacean
```
::

Read `<'a>` as: *"for any lifetime `'a` where **both** `x` and `y` are alive, the returned slice is also alive for `'a`."*

### The Three Elision Rules

You omit `'a` in ~90% of Rust functions because the compiler applies three deterministic elision rules:

| Signature | Compiler Elision Rule Applied |
|---|---|
| `fn trim(x: &str) -> &str` | **Rule 1 & 2**: One input reference → output borrows `'a` from `x`. |
| `fn name(&self, prefix: &str) -> &str` | **Rule 3**: Method with `&self` / `&mut self` → output borrows from `self`. |
| `fn pick(x: &str, y: &str) -> &str` | **Ambiguous**: Two inputs, no `self` → compile error `E0106` until annotated. |
| `fn empty() -> &str` | **No input**: Cannot invent a borrow → must return `&'static str` or owned `String`. |

## Lifetimes Describe Contracts — They Never Extend Memory

**❌ Naive** — Sharing `'a` across inputs that don't actually flow into the return value artificially shrinks `'a` to the **shortest** input's scope:

::code-wrapper{language="rust"}
```rust
fn header<'a>(doc: &'a str, _delim: &'a str) -> &'a str { doc }

let doc = String::from("Title\nBody");
let out;
{
    let delim = String::from("\n");
    out = header(&doc, &delim); // `'a` shrinks to `delim`'s inner block!
}
// println!("{out}"); // error[E0597]: `delim` does not live long enough
```
::

**✅ Pro** — Only bind `'a` to parameters that can actually be returned:

::code-wrapper{language="rust"}
```rust
fn header<'a>(doc: &'a str, delim: &str) -> &'a str {
    doc.split(delim).next().unwrap_or(doc)
}
```
::

Because `delim` has an independent lifetime, `delim` can be dropped right after `header` returns while the returned slice into `doc` stays valid!

## Zero-Copy Structs Holding References

When a struct stores a reference instead of owning a `String` or `Vec`, it must declare `<'a>` so the compiler can prevent the struct from outliving its backing buffer:

::code-wrapper{language="rust"}
```rust
struct Excerpt<'a> {
    part: &'a str,
}

impl Excerpt<'_> {
    fn first_char(&self) -> Option<char> { self.part.chars().next() }
}

let novel = String::from("Call me Ishmael. Some years ago...");
let e = Excerpt { part: novel.split('.').next().unwrap() };
println!("{:?}", e.first_char()); // Some('C')
```
::

Notice `impl Excerpt<'_>`: the anonymous lifetime `'_` tells Rust *"keep the struct's lifetime parameter without making me invent a unused name."* If zero-copy borrowing infects too many parent structs, switch to owned data (`part: String`) until profiling proves the allocation matters.

## `'static` Reference vs `T: 'static` Bound

Beginners constantly confuse `&'static T` (a reference) with `T: 'static` (a trait bound):

| Syntax | Exact Meaning | Qualifies? |
|---|---|---|
| `x: &'static str` | A **reference** pointing to data valid for the rest of the process (e.g., string literals in binary `rodata` or leaked heap memory). | `"literal"` ✅, `&local_string` ❌ |
| `T: 'static` | The type `T` **contains no non-`'static` borrows** — owned heap types qualify even if dropped 1 millisecond later! | `String`, `Vec<u8>`, `i32`, `&'static str` ✅; `&'a str` ❌ |

::code-wrapper{language="rust"}
```rust
fn spawn_printable<T: 'static + Send + std::fmt::Display>(val: T) {
    std::thread::spawn(move || println!("{val}")).join().unwrap();
}

spawn_printable(String::from("owned heap string")); // OK: String owns its buffer (T: 'static)
spawn_printable("rodata literal");                  // OK: &'static str
```
::

`std::thread::spawn` requires `F: 'static` because a spawned OS thread could outlive the stack frame that launched it, making stack borrows unsafe.

## 💡 Tips & Tricks

- **Idiom**: When lifetime annotations start cascading across your domain models, store owned types (`String`, `Vec<T>`, `Arc<str>`) first; introduce `Struct<'a>` specifically for zero-copy parsers and short-lived views.
- **Clarity**: Use the anonymous lifetime `'_` in signatures like `fn parse(input: &str) -> Parser<'_>` so readers immediately see `Parser` borrows from `input` without visual `<'a>` noise.
- **Idiom**: Give each input reference its own lifetime unless the return value genuinely might alias either input.
- **Debug**: When `rustc` suggests `help: consider changing this to &'static`, treat it as a red flag — it almost always means you are trying to return a reference to a local variable that should be returned as an owned `String` or `T` instead.
- **Performance**: Need conditional borrowing (borrow when unchanged, own when modified)? Return `std::borrow::Cow<'a, str>`.

## ⚠️ Edge Cases & Gotchas

- **Signature is law**: The borrow checker never peeks inside a callee's body to forgive an overly strict signature. If `fn f<'a>(x: &'a str, y: &'a str) -> &'a str` always returns `x`, callers are still penalized by `y`'s lifetime.
- **Self-referential structs**: A safe Rust struct cannot hold both an owned `String` and a `&'a str` pointing into that *same* struct's field, because moving the struct would invalidate the pointer. Store byte offsets (`Range<usize>`) instead.
- **`&mut T` invariance**: Mutable references `&'a mut T` are *invariant* over `T`, meaning the compiler cannot shrink `T`'s inner lifetimes — a common surprise when writing mutable iterators or arenas.
- **Default `'static` on trait objects**: `Box<dyn Trait>` silently defaults to `Box<dyn Trait + 'static>`. To box a trait implementation that holds a temporary borrow, write `Box<dyn Trait + 'a>` (or `'_`).

## 🔍 Spot the Bug

Why does adding `'static` fail to rescue this config loader, and what is the idiomatic fix?

::code-wrapper{language="rust"}
```rust
struct Config<'a> {
    host: &'a str,
}

fn load_config() -> Config<'static> {
    let raw = String::from("  127.0.0.1:8080  ");
    Config { host: raw.trim() }
}
```
::

<details>
<summary>Answer</summary>

`raw` is a local `String` dropped at the closing brace of `load_config`. `raw.trim()` borrows a `&str` slice inside `raw`'s heap buffer, triggering `error[E0515]: cannot return value referencing local variable raw`. Writing `'static` never extends when values are freed — it just makes an impossible promise.

Own the trimmed string inside `Config` (or pass `&raw` in from the caller):

::code-wrapper{language="rust"}
```rust
struct Config {
    host: String,
}

fn load_config() -> Config {
    let raw = String::from("  127.0.0.1:8080  ");
    Config { host: raw.trim().to_owned() }
}
```
::

</details>
