---
title: "16 — Traits & Generics"
description: "Trait bounds, object safety, `impl Trait`."
section: "Intermediate"
tags: ["traits", "generics"]
---

# 16 — Traits & Generics

**Traits** define shared behavior contracts across types, while **generics** let you write algorithms polymorphic over any type satisfying those contracts. Under the hood, Rust gives you deterministic control over how polymorphism compiles: **static dispatch** (`<T: Trait>` / `impl Trait`) **monomorphizes** a specialized, inlineable copy of your function for each concrete type at zero runtime cost, whereas **dynamic dispatch** (`&dyn Trait` / `Box<dyn Trait>`) pairs a data pointer with a **vtable pointer** so heterogeneous types can live together in one collection.

**Practice goal** · Accept a printable value without requiring a copy.

## Quick prediction

What happens here, and why?

::code-wrapper{language="rust"}
```rust
fn print_id<T: std::fmt::Display>(id: T) { println!("{id}"); }
```
::

<details>
<summary>Check your reasoning</summary>

Accepts any type implementing `std::fmt::Display` (like `&str`, `String`, `u64`), without requiring `Clone` or `Copy`. A struct that only has `#[derive(Debug)]` is rejected at compile time because `Debug` (`{:?}`) does not satisfy `Display` (`{}`).

</details>

## Defining Traits, Default Methods, & `Display`

A trait declares required method signatures and optional default methods that call into the required ones:

::code-wrapper{language="rust"}
```rust
trait Summarize {
    fn title(&self) -> &str;
    fn preview(&self) -> String { format!("[{}]", self.title()) } // default method
}

struct Post(String);
impl Summarize for Post {
    fn title(&self) -> &str { &self.0 }
}
```
::

Implementing standard traits unlocks ecosystem superpowers — implementing `std::fmt::Display` gives your type `{}` formatting *and* `.to_string()` automatically (via a blanket `ToString` impl):

::code-wrapper{language="rust"}
```rust
use std::fmt;
struct Port(u16);

impl fmt::Display for Port {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result { write!(f, ":{}", self.0) }
}
println!("listen{} | {}", Port(8080), Port(443).to_string()); // listen:8080 | :443
```
::

## Generic Bounds: Checked Before Monomorphization

Unlike C++ templates (which type-check *after* text substitution), Rust checks a generic function **once against its trait bounds**. Inside `fn f<T>(x: T)`, you cannot use `+`, `>`, or `println!("{x}")` unless `T`'s bounds explicitly promise them:

::code-wrapper{language="rust"}
```rust
fn clamp_min<T: PartialOrd>(val: T, floor: T) -> T {
    if val < floor { floor } else { val } // `<` requires `T: PartialOrd`
}

println!("{} {}", clamp_min(3, 10), clamp_min(9.5, 2.0)); // 10 9.5
```
::

You can write trait bounds in three equivalent styles depending on complexity:

::code-wrapper{language="rust"}
```rust
use std::fmt::{Debug, Display};

fn short(x: impl Display) { println!("{x}"); }                       // concise single arg
fn paired<T: Display>(a: T, b: T) { println!("{a} {b}"); }           // enforces SAME type T!
fn rich<T>(x: T) where T: Display + Debug { println!("{x} {x:?}"); } // clean multi-bound
```
::

Notice a subtle distinction: `fn f(a: impl Display, b: impl Display)` allows `f(42, "hi")` (two independent generic parameters), while `fn f<T: Display>(a: T, b: T)` forces `a` and `b` to be the **exact same** concrete type!

## Static Dispatch (`impl Trait`) vs Dynamic Dispatch (`dyn Trait`)

| Mechanism | Syntax | Runtime Representation | Trade-offs |
|---|---|---|---|
| **Static Dispatch** | `<T: Trait>` or `impl Trait` | Specialized machine code per concrete type `T` | **Zero vtable overhead**, full LLVM inlining; slightly larger binary; single concrete type per collection. |
| **Dynamic Dispatch** | `&dyn Trait` or `Box<dyn Trait>` | 2-word **fat pointer** `(data_ptr, vtable_ptr)` | Indirect vtable call, blocks inlining; required for **heterogeneous collections** (`Vec<Box<dyn Trait>>`); trait must be *dyn-compatible*. |

::code-wrapper{language="rust"}
```rust
trait Codec { fn name(&self) -> &'static str; }
struct Json;
struct MsgPack;
impl Codec for Json    { fn name(&self) -> &'static str { "json" } }
impl Codec for MsgPack { fn name(&self) -> &'static str { "msgpack" } }

// Heterogeneous list requires `dyn Codec` behind a pointer (`&` or `Box`):
let pipeline: Vec<Box<dyn Codec>> = vec![Box::new(Json), Box::new(MsgPack)];
for c in &pipeline { println!("{}", c.name()); }
```
::

**❌ Naive** — Returning `-> impl Display` when `if/else` branches return *different* concrete types fails because return-position `impl Trait` still resolves to **one** fixed concrete type:

::code-wrapper{language="rust"}
```rust
// fn label(ok: bool) -> impl std::fmt::Display {
//     if ok { 200 } else { "err" } // error[E0308]: `if` and `else` have incompatible types
// }
```
::

**✅ Pro** — Return `Box<dyn Display>` (or a 2-variant enum / `Cow<'static, str>`) when runtime branches produce genuinely different types:

::code-wrapper{language="rust"}
```rust
fn label(ok: bool) -> Box<dyn std::fmt::Display> {
    if ok { Box::new(200) } else { Box::new("err") }
}
```
::

## Coherence (The Orphan Rule) & Disambiguation

To guarantee two dependencies in Cargo can never introduce conflicting trait implementations, Rust enforces the **Orphan Rule**: you may implement `Trait` for `Type` **only if either `Trait` or `Type` is defined in your crate**. Wrap foreign types in a local newtype to bypass it cleanly:

::code-wrapper{language="rust"}
```rust
struct CsvInts(Vec<i32>); // local newtype wrapping foreign `Vec<i32>`

impl std::fmt::Display for CsvInts { // foreign `Display` on local `CsvInts` -> legal!
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "len={}", self.0.len())
    }
}
```
::

Also remember two lookup rules: a trait must be **in scope** (`use std::io::Write;`) to call its methods, and colliding method names across two traits are resolved with Universal Function Call Syntax (`Pilot::fly(&human)` or `<Human as Pilot>::fly(&human)`).

## 💡 Tips & Tricks

- **Performance**: Default to generics / `impl Trait` on hot paths so the compiler monomorphizes and inlines calls; reach for `Box<dyn Trait>` when storing open-ended plugin lists or cutting compile times on cold paths.
- **Idiom**: Implement `From<A> for B` instead of `Into<B> for A` — the standard library's blanket impl automatically gives you `Into` for free!
- **Idiom**: Implement `std::fmt::Display` rather than inventing a custom `.as_string()` method; you get `{}` formatting, `format!`, and `.to_string()` in one stroke.
- **Clarity**: Move multi-trait bounds (`T: Clone + Send + Sync + 'static`) into a `where` clause so parameter and return types stay scannable on one line.
- **Debug**: When `rustc` says `no method named read_to_string found` on `std::fs::File`, check the `help:` note — you almost certainly forgot `use std::io::Read;` to bring the trait into scope.

## ⚠️ Edge Cases & Gotchas

- **Dyn-compatibility (Object Safety)**: A trait **cannot** be turned into `dyn Trait` if any non-`Self: Sized` method returns `Self` (like `Clone`), uses generic type parameters (`fn run<U>(&self, u: U)`), or has no receiver (`fn new() -> Self`), because a fixed-layout vtable can't know `Self`'s stack size or generate infinite vtable slots for `<U>`.
- **Single concrete return for `-> impl Trait`**: Every `return` path in `fn f() -> impl Iterator<Item = i32>` must return the exact same iterator struct type.
- **Implicit `T: Sized` bound**: Every generic parameter `<T>` silently defaults to `<T: Sized>`, excluding unsized types like `str` and `[u8]`! Write `<T: ?Sized>` so `fn hash<T: Hash + ?Sized>(x: &T)` accepts `&str` as well as `&String`.
- **Derived bounds quirk**: `#[derive(Clone)]` on `struct Wrap<T>(Rc<T>)` adds a `T: Clone` bound even though `Rc<T>` is cloneable for *any* `T` — implement `Clone` manually in generic pointer wrappers when `T` isn't `Clone`.

## 🔍 Spot the Bug

Why does the third `log_all` call fail to compile even though both `404` and `"not found"` implement `Display`?

::code-wrapper{language="rust"}
```rust
use std::fmt::Display;

fn log_all<T: Display>(items: &[T]) {
    for item in items { println!("{item}"); }
}

fn main() {
    log_all(&[200, 201]);
    log_all(&["ok", "created"]);
    log_all(&[404, "not found"]);
}
```
::

<details>
<summary>Answer</summary>

`&[T]` is a contiguous slice of **one single concrete type `T`** (`error[E0308]: mismatched types — expected integer, found &str`). Monomorphization specializes `log_all::<i32>` and `log_all::<&str>`, but `[404, "not found"]` mixes two different types of different sizes in one array.

Accept a slice of trait object references `&[&dyn Display]` when mixing heterogeneous types in one call:

::code-wrapper{language="rust"}
```rust
use std::fmt::Display;

fn log_all(items: &[&dyn Display]) {
    for item in items { println!("{item}"); }
}

fn main() {
    log_all(&[&404, &"not found"]);
}
```
::

</details>
