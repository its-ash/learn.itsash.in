---
title: "12 — Enums"
description: "ADTs, `Option`, `Result`, niche optimization."
section: "Intermediate"
tags: ["enums"]
---

# 12 — Enums

Rust **enums** are full **algebraic sum types** (tagged unions): a value is guaranteed to be *exactly one* variant at any moment, and each variant can carry completely different inline data. While structs multiply possibilities (`A` *and* `B`), enums restrict them (`A` *or* `B`), letting you make illegal states unrepresentable at compile time. Under the hood, an enum sits inline in memory as a small discriminant tag plus space for its largest variant — and thanks to **niche optimization**, wrappers like `Option<&T>` or `Option<NonZeroU64>` cost zero extra tag bytes!

**Practice goal** · Distinguish an absent record from a missing field.

## Quick prediction

What happens here, and why?

::code-wrapper{language="rust"}
```rust
println!("{:?}", Some(None::<u8>).flatten());
```
::

<details>
<summary>Check your reasoning</summary>

Prints `None`. `Option::flatten()` collapses `Option<Option<T>>` into `Option<T>`, erasing whether the outer record was missing (`None`) or the record existed with an empty optional field (`Some(None)`). Keep the two layers separate (or define a 3-variant domain enum) when that distinction matters!

</details>

## Making Illegal States Unrepresentable

**❌ Naive** — Modeling mutually exclusive states with bag-of-`Option` structs allows impossible combinations (`both None` or `both Some`) that require defensive runtime panics:

::code-wrapper{language="rust"}
```rust
struct PaymentLoose {
    card_last4: Option<String>,
    wallet_id: Option<String>, // Bug waiting to happen: what if both are Some or both None?
}
```
::

**✅ Pro** — Use an enum with payload-carrying variants so invalid states cannot even be constructed:

::code-wrapper{language="rust"}
```rust
#[derive(Debug)]
enum Payment {
    Card { last4: [u8; 4], exp_month: u8 },
    Wallet(String),
    Cash,
}
```
::

Every `match` on `Payment` is checked for exhaustiveness by the compiler:

::code-wrapper{language="rust"}
```rust
fn label(p: &Payment) -> String {
    match p {
        Payment::Card { exp_month, .. } => format!("card (exp {exp_month:02})"),
        Payment::Wallet(id) => format!("wallet:{id}"),
        Payment::Cash => String::from("cash"),
    }
}
```
::

## Equality, `matches!`, and Explicit Discriminants

Without `#[derive(PartialEq)]`, comparing enum values with `==` fails to compile. When you just want a quick boolean check without deriving `PartialEq` (or when ignoring payload fields), use the `matches!` macro:

::code-wrapper{language="rust"}
```rust
enum State { Idle, Running(u32) }

let s = State::Running(42);
println!("{}", matches!(s, State::Running(n) if n > 10)); // true — no PartialEq needed!
```
::

Fieldless ("C-like") enums assign integer discriminants starting at `0` (or `prev + 1` after an explicit `= N`) and can be cast *to* integers via `as`, though casting raw integers *back* to an enum requires `TryFrom` because arbitrary integers might not match any variant:

::code-wrapper{language="rust"}
```rust
enum Code { A, B = 10, C }
println!("{} {} {}", Code::A as u8, Code::B as u8, Code::C as u8); // 0 10 11
```
::

## `Option<T>` and `Result<T, E>` Are Ordinary Enums

Rust has no `null` pointer and no hidden exceptions. Absence and recoverable errors are modeled in the standard library as regular generic enums:

::code-wrapper{language="rust"}
```rust
fn safe_div(a: i32, b: i32) -> Option<i32> {
    (b != 0).then(|| a / b)
}

println!("{:?} {}", safe_div(10, 2), safe_div(1, 0).unwrap_or(-1)); // Some(5) -1
let parsed: Result<u16, _> = "8080".parse();
println!("{:?}", parsed.map(|p| p + 1)); // Ok(8081)
```
::

## Under the Hood: Enum Sizing, Boxing, & Niche Optimization

Because Rust stores enums inline without heap indirection, **every instance of an enum occupies as much memory as its largest variant** (plus alignment and tag):

::code-wrapper{language="rust"}
```rust
enum Bloated { Tiny(u8), Giant([u8; 1024]) }
enum Lean    { Tiny(u8), Giant(Box<[u8; 1024]>) }

println!("{} vs {} bytes", size_of::<Bloated>(), size_of::<Lean>()); // 1025 vs 16 bytes
```
::

When a type has invalid bit patterns (a **niche**), Rust hides the `Option` tag inside that unused bit pattern — for example, `0x0` for references/boxes since references are never null, or values `2..=255` for `bool`:

| Type `T` | `size_of::<T>()` | `size_of::<Option<T>>()` | Why? |
|---|---|---|---|
| `&i32` / `Box<i32>` | 8 bytes | **8 bytes** | Null pointer (`0`) represents `None`! |
| `std::num::NonZeroU64` | 8 bytes | **8 bytes** | `0` is forbidden in `NonZeroU64`, so `0` encodes `None`. |
| `bool` | 1 byte | **1 byte** | `0` and `1` are `false`/`true`; `2` encodes `None`. |
| `u64` / `f64` | 8 bytes | **16 bytes** | Every 64-bit pattern is valid → needs tag + 7 padding bytes. |

### Recursive Enums Require Indirection

An enum that directly contains itself has infinite size (`error[E0072]`). Break the cycle with `Box<Self>` (8-byte pointer):

::code-wrapper{language="rust"}
```rust
enum Expr {
    Num(i32),
    Neg(Box<Expr>), // fixed 8-byte pointer breaks infinite recursion
}
```
::

## 💡 Tips & Tricks

- **Idiom**: Avoid wildcard `_ =>` fallback arms when matching over your own business enums! Listing every variant explicitly means adding a new variant six months later triggers compiler errors at every single call site that needs updating.
- **Performance**: Run Clippy (`cargo clippy`) — its `large_enum_variant` lint automatically warns you when one huge variant inflates an enum array and should be wrapped in `Box<T>`.
- **Performance**: Replace `Option<u64>` with `Option<NonZeroU64>` (or `NonZeroUsize` for 1-based IDs) in hot structs to cut field size in half from 16 bytes to 8 bytes.
- **Idiom**: Need a function to accept *only* one specific variant? Enum variants are not standalone types (`fn f(c: Shape::Circle)` won't compile); define `struct Circle { r: f64 }` and wrap it as `Shape::Circle(Circle)`.
- **Clarity**: Chain `.map()`, `.and_then()`, and `.ok_or_else()` on `Option`/`Result` instead of deeply nested 3-level `match` pyramids.

## ⚠️ Edge Cases & Gotchas

- **Variants are not types**: Writing `let c: Payment::Cash = ...` fails with `E0573: expected type, found variant`. The type is always the parent enum `Payment`.
- **Integer-to-enum casts don't exist**: `Code::B as u8` compiles, but `10 as Code` is rejected because `99 as Code` would create undefined memory. Implement `TryFrom<u8>` instead.
- **`#[non_exhaustive]` crates**: Enums from external crates marked `#[non_exhaustive]` *force* you to include a `_ =>` wildcard arm so upstream library authors can add variants without breaking semver.
- **`Option::flatten` information loss**: Flattening `Option<Option<T>>` merges "key omitted from JSON" (`None`) and "key explicitly set to `null`" (`Some(None)`) into the same `None`.

## 🔍 Spot the Bug

Months after shipping this authorization check, a teammate adds `AccountStatus::PendingEmailVerification` to the enum. What subtle production bug happens?

::code-wrapper{language="rust"}
```rust
enum AccountStatus {
    Active,
    Banned,
    PendingEmailVerification, // newly added!
}

fn should_send_onboarding_reminder(status: &AccountStatus) -> bool {
    match status {
        AccountStatus::Active => false,
        _ => true,
    }
}
```
::

<details>
<summary>Answer</summary>

The code compiles with **zero warnings**, and `_ => true` silently lumps `Banned` and `PendingEmailVerification` together — spamming banned users with onboarding reminders (or inversely, locking out users if `_ => false` was used in a login check).

Eliminate `_` on internal domain enums so the compiler forces an explicit decision whenever variants change:

::code-wrapper{language="rust"}
```rust
fn should_send_onboarding_reminder(status: &AccountStatus) -> bool {
    match status {
        AccountStatus::PendingEmailVerification => true,
        AccountStatus::Active | AccountStatus::Banned => false,
    }
}
```
::

</details>
