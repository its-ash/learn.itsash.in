---
title: "29 — Advanced Type System"
description: "Associated types, operators, const generics, `PhantomData`, `?Sized`, `dyn` rules."
section: "Advanced"
tags: ["advanced", "type", "system"]
---

# 29 — Advanced Type System

Rust's advanced type system lets you push invariants—dimensional units, matrix sizes, trait dispatch boundaries, and unsized memory slices—straight into compile-time proofs with zero runtime overhead. In real libraries, choosing between an associated type and a generic parameter determines whether callers enjoy effortless type inference or fight turbofish annotations on every line. Under the hood, a pro knows which constructs vanish after monomorphization (`PhantomData`, const generics) and which dictate pointer layout at runtime (`?Sized` fat pointers and `dyn Trait` vtables).

**Practice goal** · Pick associated types vs generic parameters cleanly, encode zero-cost units and array dimensions, and keep traits `dyn`-compatible.

## Quick prediction

Why does `transfer` compile without a single warning even though the arguments are swapped, and how do you make it a compile error at zero runtime cost?

::code-wrapper{language="rust"}
```rust
type AccountId = u64;
type Cents = u64;

fn transfer(to: AccountId, amount: Cents) {}
// Call site bug: transfer(500_00, user_id);
```
::

<details>
<summary>Check your reasoning</summary>

A `type` alias does **not** create a distinct type—to `rustc`, `AccountId` and `Cents` are both literally `u64`, so swapping them compiles silently. Wrap each primitive in a tuple struct newtype (`struct AccountId(u64); struct Cents(u64);`), optionally with `#[repr(transparent)]`, to get distinct compile-time types with identical `u64` machine representation.

</details>

## Associated Types vs Generic Trait Parameters

When designing a trait, ask: *"Should one concrete type implement this trait **once**, or **many** times for different types?"*

| Mechanism | Cardinality | Standard Library Example | Caller Experience |
|---|---|---|---|
| **Associated Type** (`type Item;`) | **1** impl per `Self` | `Iterator` (`Counter` yields only `u32`) | Zero extra type annotations needed at call sites. |
| **Generic Parameter** (`trait From<T>`) | **Many** impls per `Self` | `From<&str>` **and** `From<char>` for `String` | Caller or context must disambiguate `T`. |

::code-wrapper{language="rust"}
```rust
struct Countdown(u8);

impl Iterator for Countdown {
    type Item = u8; // fixed output type: Countdown can only ever yield u8
    fn next(&mut self) -> Option<Self::Item> {
        (self.0 > 0).then(|| { self.0 -= 1; self.0 + 1 })
    }
}
```
::

## Operator Overloading (`std::ops`)

Arithmetic and indexing operators are ordinary traits in `std::ops` (`Add`, `Sub`, `Mul`, `Index`, `Deref`), carrying an associated `type Output`:

::code-wrapper{language="rust"}
```rust
use std::ops::Add;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct Vec2 { x: i32, y: i32 }

impl Add for Vec2 {
    type Output = Self;
    fn add(self, rhs: Self) -> Self {
        Self { x: self.x + rhs.x, y: self.y + rhs.y }
    }
}
```
::

**⚠️ Move Trap**: `Add::add(self, rhs)` takes operands **by value**. If your struct is too large for `Copy`, also implement `Add<&BigMatrix> for &BigMatrix` so `&a + &b` doesn't consume `a` and `b`.

## Const Generics

Const generics parameterize types and functions over **compile-time constant values** (`usize`, integers, `char`, `bool`), giving fixed-size buffers full type safety without heap allocation:

::code-wrapper{language="rust"}
```rust
#[derive(Debug, PartialEq, Eq)]
pub struct Ring<T, const N: usize> {
    buf: [T; N],
}

pub fn dot<const N: usize>(a: &[f64; N], b: &[f64; N]) -> f64 {
    a.iter().zip(b).map(|(x, y)| x * y).sum()
}
// dot(&[1.0, 2.0], &[3.0, 4.0, 5.0]) -> compile error: expected `[f64; 2]`, found `[f64; 3]`
```
::

## Zero-Cost Marker Types with `PhantomData`

`rustc` forbids unused generic type parameters on structs. `std::marker::PhantomData<U>` occupies **0 bytes** at runtime while tagging values with compile-time units, permissions, or variance rules:

::code-wrapper{language="rust"}
```rust
use std::{marker::PhantomData, ops::Add};

pub enum Meters {} // uninhabited zero-variant enum: impossible to instantiate at runtime
pub enum Seconds {}

#[derive(Debug, Clone, Copy)]
pub struct Qty<Unit>(pub f64, PhantomData<Unit>);

impl<U> Qty<U> { pub const fn new(v: f64) -> Self { Self(v, PhantomData) } }
impl<U> Add for Qty<U> {
    type Output = Self;
    fn add(self, rhs: Self) -> Self { Self::new(self.0 + rhs.0) }
}
```
::

`size_of::<Qty<Meters>>()` is `8` (pure `f64`), `Qty::<Meters>::new(5.0) + Qty::<Meters>::new(3.0)` compiles, and adding `Qty<Seconds>` fails immediately at compile time.

## Blanket Implementations & Coherence

A blanket implementation implements a trait for **every** type satisfying a bound (just like std's `impl<T: Display> ToString for T`):

::code-wrapper{language="rust"}
```rust
pub trait JsonLog { fn to_log_line(&self) -> String; }

impl<T: std::fmt::Debug> JsonLog for T {
    fn to_log_line(&self) -> String { format!("{{\"val\":\"{self:?}\"}}") }
}
```
::

**⚠️ Overlap Rule**: Once a blanket impl exists for `T: Debug`, you **cannot** write a custom `impl JsonLog for MyDebugStruct`—Rust rejects overlapping implementations (`error[E0119]: conflicting implementations`).

## `Sized` vs `?Sized` (Dynamically Sized Types)

Every generic type parameter `T` has an implicit **`T: Sized`** bound (its byte size is known at compile time so it can live on the stack). Unsized types (`str`, `[T]`, `dyn Trait`) only exist behind fat pointers (`&str` = pointer + length; `&dyn Trait` = pointer + vtable). Opt out of the implicit bound with `+ ?Sized`:

::code-wrapper{language="rust"}
```rust
// ❌ `fn inspect<T: Debug>(val: &T)` rejects `inspect("hello")` because `T = str` is unsized!
// ✅ `+ ?Sized` widens `&T` to accept both thin pointers (&i32) and fat pointers (&str, &[u8]):
pub fn inspect<T: std::fmt::Debug + ?Sized>(val: &T) {
    println!("{val:?}");
}
```
::

## `dyn` Compatibility (Object Safety)

To dispatch methods dynamically via `&dyn Trait` or `Box<dyn Trait>`, `rustc` must build a single fixed **vtable** of function pointers. A trait ceases to be `dyn`-compatible (`error[E0038]`) if any method:

1. Has generic type parameters (`fn parse<T>(&self)` would require infinitely many vtable slots).
2. Returns `Self` by value or takes `Self` without a pointer (caller doesn't know how many stack bytes `Self` needs).
3. Is an associated function with no `self` receiver (`fn new() -> Self`), or uses `async fn` / `-> impl Trait`.

**❌ Breaks `dyn Store`** vs **✅ Guarded with `where Self: Sized`**:

::code-wrapper{language="rust"}
```rust
pub trait Store {
    fn get_raw(&self, key: &str) -> Option<Vec<u8>>;

    // `where Self: Sized` omits this helper from the vtable so `Box<dyn Store>` still works!
    fn get_as<T: std::str::FromStr>(&self, key: &str) -> Option<T>
    where
        Self: Sized,
    {
        self.get_raw(key)?.iter().copied().collect::<Vec<_>>().try_into().ok()
            .and_then(|b: Vec<u8>| std::str::from_utf8(&b).ok()?.parse().ok())
    }
}
```
::

## The Never Type (`!`) & Uninhabited Enums

Expressions that never return normally—`return`, `break`, `continue`, `panic!()`, `loop {}`, `std::process::exit()`—have the **never type** (`!`), which coerces into *any* expected type (`std::convert::Infallible` is its stable enum twin for `Result<T, Infallible>`):

::code-wrapper{language="rust"}
```rust
fn parse_or_skip(raw: Option<&str>) -> u32 {
    let Some(text) = raw else { return 0 }; // `else` branch diverges (`!`), satisfying `let`
    text.parse().unwrap_or_else(|_| panic!("corrupt frame: {text}"))
}
```
::

## 💡 Tips & Tricks

- **Idiom**: Add `+ ?Sized` whenever a generic function only borrows `&T` or `&mut T` so callers can pass `"literal"` (`&str`) and `&[u8]` directly.
- **Safety**: Use uninhabited enums (`pub enum Meters {}`) rather than unit structs (`pub struct Meters;`) as `PhantomData` tags so nobody can accidentally construct a tag value.
- **Performance**: Prefer generics (`impl Trait`) on hot loops so LLVM monomorphizes and inlines calls; reach for `Box<dyn Trait + Send + Sync>` when you genuinely need heterogeneous collections or faster compile times.
- **Idiom**: Use `std::convert::Infallible` as the `Err` type when implementing a fallible trait (`TryFrom`) for an operation that cannot fail.
- **Debug**: Call `std::any::type_name::<T>()` in diagnostic logs to inspect the exact concrete type a deeply nested generic resolved to.

## ⚠️ Edge Cases & Gotchas

- **SemVer Hazard**: Adding a single unguarded generic method or associated constant to a public trait silently breaks every downstream user storing `Box<dyn YourTrait>`. Add a compile test `const _: fn(&dyn YourTrait) = |_| {};` to lock in `dyn` compatibility.
- **PhantomData Variance & Send/Sync**: `PhantomData<*const T>` makes your struct `!Send` and `!Sync` just like holding a raw pointer! Use `PhantomData<fn() -> T>` or `PhantomData<fn(T)>` when tagging types without inheriting `T`'s ownership or thread-safety restrictions.
- **Const Generic Distinctness**: `[u8; 16]` and `[u8; 32]` are **completely different types**; you cannot store both in one `Vec` unless you borrow them as slices (`&[u8]`) or wrap them in an enum.
- **Orphan Rule**: You can implement a trait for a type only if **either** the trait **or** the type is defined in your current crate (`impl ForeignTrait for ForeignType` is rejected; wrap `ForeignType` in a local newtype to solve it).

## 🔍 Spot the Bug

A plugin framework ships v1.0 with `pub trait Handler`. In v1.1, a maintainer adds a "convenience" default method `with_tag`, and downstream registries holding `Vec<Box<dyn Handler>>` suddenly fail to compile. Why, and how do you fix v1.1 without breaking `dyn Handler`?

::code-wrapper{language="rust"}
```rust
pub trait Handler {
    fn handle(&self, payload: &[u8]);
    fn with_tag<S: AsRef<str>>(&self, tag: S, payload: &[u8]) {
        println!("[{}]", tag.as_ref());
        self.handle(payload);
    }
}
```
::

<details>
<summary>Answer</summary>

`with_tag<S: AsRef<str>>` has a generic type parameter `S`, which cannot be placed into a finite vtable—instantly violating `dyn` compatibility (`error[E0038]: the trait Handler is not dyn compatible`) even though it has a default body!

Either replace the generic parameter with a concrete slice (`tag: &str`—the simplest, works on `dyn Handler` too!), or add `where Self: Sized` if generics are truly required on concrete types only:

::code-wrapper{language="rust"}
```rust
pub trait Handler {
    fn handle(&self, payload: &[u8]);
    fn with_tag(&self, tag: &str, payload: &[u8]) {
        println!("[{tag}]");
        self.handle(payload);
    }
}
```
::

</details>
