---
title: "11 — Structs"
description: "Named/tuple/unit, `impl`, derives."
section: "Intermediate"
tags: ["structs"]
---

# 11 — Structs

A **struct** packs related fields into a single contiguous block of memory with zero object-header overhead — no hidden vtable pointer, no boxed fields unless you explicitly ask for `Box<T>`. Under the hood, the Rust compiler even reorders your fields to eliminate alignment padding bytes, while `impl` blocks attach methods whose receiver (`&self`, `&mut self`, or `self`) makes borrowing vs consuming explicit at every call site.

**Practice goal** · Reject an order ID where a user ID is required.

## Quick prediction

What happens here, and why?

::code-wrapper{language="rust"}
```rust
struct Id(u64);
```
::

<details>
<summary>Check your reasoning</summary>

Creates a distinct **newtype** with the exact same runtime representation as a raw `u64` (8 bytes, zero pointer indirection), but the type checker rejects passing a plain `u64` or another ID wrapper in its place. Unlike `type Id = u64` (a transparent alias), a tuple struct enforces type safety at compile time.

</details>

## Three Struct Flavors & Shorthand Construction

Rust gives you named-field structs for domain records, tuple structs for positional/newtype wrappers, and zero-sized unit structs for marker types:

::code-wrapper{language="rust"}
```rust
struct User { name: String, age: u32 } // named fields
struct Point(i32, i32);                // tuple struct (fields .0, .1)
struct Utc;                            // unit struct (0 bytes at runtime!)

fn build_user(name: String, age: u32) -> User {
    User { name, age } // field init shorthand when variable matches field name
}
```
::

### Zero-Cost Domain Safety with Newtypes

**❌ Naive** — Passing primitive `u64` IDs or `type UserId = u64` aliases lets callers silently swap arguments:

::code-wrapper{language="rust"}
```rust
fn cancel_naive(user_id: u64, order_id: u64) {}
// cancel_naive(order_id, user_id); // Compiles silently — catastrophic production bug!
```
::

**✅ Pro** — Wrap primitives in single-field tuple structs (newtypes) so the compiler catches transposed IDs at zero runtime cost:

::code-wrapper{language="rust"}
```rust
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
struct UserId(u64);
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
struct OrderId(u64);

fn cancel(user: UserId, order: OrderId) {}
// cancel(OrderId(42), UserId(7)); // error[E0308]: mismatched types
```
::

## Opt-In Capabilities via `#[derive(...)]`

Fresh structs do not implement printing, cloning, or equality automatically — Rust makes heap-cloning and comparison semantics explicit:

::code-wrapper{language="rust"}
```rust
#[derive(Debug, Clone, PartialEq, Eq, Default)]
struct Endpoint {
    host: String,
    port: u16,
}

let ep = Endpoint { port: 8080, ..Default::default() };
println!("{ep:?} | eq={}", ep == ep.clone()); // Endpoint { host: "", port: 8080 } | eq=true
```
::

## Struct Update Syntax & Partial Moves

Struct update syntax (`..base`) copies or **moves** remaining fields from an existing struct into a new one.

::code-wrapper{language="rust"}
```rust
#[derive(Debug)]
struct Config { host: String, port: u16, tls: bool }

let base = Config { host: "api.local".into(), port: 80, tls: false };
let prod = Config { port: 443, tls: true, ..base }; // `base.host` MOVES into `prod`!
println!("{}", base.port); // OK: `port` is Copy (`u16`)
// println!("{base:?}");   // error[E0382]: borrow of partially moved value: `base`
```
::

If `..base` only touches `Copy` fields (because you supplied a new `host: String` yourself), `base` remains completely valid and unmoved.

## Methods & Ownership Receivers (`&self`, `&mut self`, `self`)

Inside an `impl` block, the first parameter dictates how a method interacts with ownership:

| Receiver | Desugared Form | When to Use It |
|---|---|---|
| *(none)* | `Rect::new(w, h)` | Constructors and associated factory functions (`Self` aliases the type). |
| `&self` | `self: &Self` | Read-only inspection (default choice — callers keep full access). |
| `&mut self` | `self: &mut Self` | In-place mutation (caller's variable binding must be `let mut`). |
| `self` | `self: Self` | Consuming transformations (`into_inner`, fluent builders, closing handles). |

::code-wrapper{language="rust"}
```rust
#[derive(Debug)]
struct Rect { w: u32, h: u32 }

impl Rect {
    fn square(size: u32) -> Self { Self { w: size, h: size } }
    fn area(&self) -> u32 { self.w * self.h }
    fn scale(&mut self, k: u32) { self.w *= k; self.h *= k; }
    fn into_pair(self) -> (u32, u32) { (self.w, self.h) } // consumes `self`
}

let mut r = Rect::square(3);
r.scale(2);                     // auto-borrows `&mut r`
let dims = r.into_pair();       // moves `r`; using `r` afterward fails to compile
println!("{dims:?}");           // (6, 6)
```
::

## Under the Hood: Field Reordering & Drop Order

Unlike C, Rust's default `repr(Rust)` automatically reorders struct fields to pack alignment holes. Use `#[repr(C)]` only when passing structs across C FFI boundaries or mapping binary wire headers:

::code-wrapper{language="rust"}
```rust
struct PackedByRust { a: u8, b: u64, c: u8 }
#[repr(C)]
struct CLayout { a: u8, b: u64, c: u8 }

println!("{} vs {}", size_of::<PackedByRust>(), size_of::<CLayout>()); // 16 vs 24
```
::

Also watch **drop order**: local variables in a block drop in **reverse** order (LIFO), whereas fields inside a struct drop in **top-to-bottom declaration** order!

## 💡 Tips & Tricks

- **Debug**: Put `#[derive(Debug)]` on almost every struct, and use `{:#?}` or `dbg!(&val)` to pretty-print deeply nested trees.
- **Security**: Never derive `Debug` on structs containing API keys, passwords, or session tokens — implement `std::fmt::Debug` manually and print `"[REDACTED]"` so secrets never leak into logs.
- **Idiom**: Combine `#[derive(Default)]` with `Config { timeout: 30, ..Default::default() }` for clean partial configuration without writing 10 constructor overloads.
- **Idiom**: Prefer `&self` unless you actually mutate (`&mut self`) or intentionally invalidate the old state (`self`, as in typestate builders).
- **Performance**: Unit structs (`struct Marker;`) have `size_of::<Marker>() == 0` — the compiler eliminates them completely from registers and heap allocations.

## ⚠️ Edge Cases & Gotchas

- **No per-field `mut`**: Mutability belongs to the variable binding (`let mut user = ...`), never individual fields. If one field needs mutation behind `&self`, wrap that specific field in `Cell<T>` or `RefCell<T>`.
- **Partial move trap**: Using `..base` when an omitted field is `String` or `Vec<T>` partially moves `base` — individual `Copy` fields on `base` still work, but passing `&base` as a whole fails with `E0382`.
- **Auto-ref convenience**: Rust automatically inserts `&`, `&mut`, or `*` on the method receiver (`r.area()` works whether `r` is `Rect`, `&Rect`, or `Box<Rect>`), which can occasionally surprise you if a consuming `self` method is called on a `Copy` struct (it consumes a silent copy!).
- **`PartialEq` on floats**: A struct holding an `f64` can derive `PartialEq`, not `Eq`, because `f64::NAN != f64::NAN`.

## 🔍 Spot the Bug

Why does creating `staging` and `prod` from the same `base` struct fail to compile?

::code-wrapper{language="rust"}
```rust
#[derive(Debug, Clone)]
struct ServerConfig {
    region: String,
    port: u16,
}

fn main() {
    let base = ServerConfig { region: "us-east-1".into(), port: 80 };
    let staging = ServerConfig { port: 8080, ..base };
    let prod = ServerConfig { port: 443, ..base };
    println!("{staging:?} {prod:?}");
}
```
::

<details>
<summary>Answer</summary>

`..base` in `staging` **moves** `base.region` (`String` is not `Copy`) into `staging`. When `prod` tries `..base` on the next line, `base.region` is already gone (`error[E0382]: use of partially moved value: base`).

Clone `base` (or clone just the `String` field) for the earlier struct, then move `base` on the final use:

::code-wrapper{language="rust"}
```rust
let staging = ServerConfig { port: 8080, ..base.clone() };
let prod = ServerConfig { port: 443, ..base };
```
::

</details>
