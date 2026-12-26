---
title: "04 — Data Types"
description: "Integers, floats, char, tuples, arrays, casts."
section: "Foundations"
tags: ["data", "types"]
---

# 04 — Data Types

Every value in Rust has a fixed, statically known byte layout on the stack — there is no hidden object header, boxing overhead, or implicit numeric coercion. When you write `[u8; 4]` or `(i32, bool)`, you are describing exact contiguous bytes in RAM. Knowing the edge behaviors of these scalar and compound primitives — truncation direction, IEEE-754 `NaN` comparisons, 4-byte Unicode `char`s, and why `as` casts silently truncate whereas `TryFrom` protects invariants — separates production-grade systems code from subtle data corruption bugs.

**Practice goal** · Convert, compare, and compute across numeric and text primitives without silent truncation or panics.

## Quick prediction

What does this print, and does it behave the same in `--release`?

::code-wrapper{language="rust"}
```rust
println!("{}", 255u8.checked_add(1).is_none());
```
::

<details>
<summary>Check your reasoning</summary>

Prints `true` in **every** build profile. `255u8.checked_add(1)` returns `Option<u8>` (`None` on overflow) instead of panicking in debug or silently wrapping to `0` in release.

</details>

## Integers, Division & Remainder Rules

Rust provides explicit bit-width integers plus pointer-sized `usize`/`isize` (used for indexing and memory sizes):

| Width | Signed | Unsigned | Notes |
|---|---|---|---|
| 8 / 16 / 32 / 64 / 128-bit | `i8`..`i128` | `u8`..`u128` | `i32` is the inferred integer default |
| Pointer-sized | `isize` | `usize` | 64-bit on `x86_64`/`aarch64`, 32-bit on `wasm32` |

Unlike Python (which floors toward $-\infty$), Rust integer division truncates **toward zero**, and `%` keeps the sign of the dividend (left operand). Use `rem_euclid` when you need a non-negative modulo index (such as wrapping ring-buffer offsets):

::code-wrapper{language="rust"}
```rust
fn main() {
    println!("{} {}", -7 / 2, -7 % 2);                 // -3 -1 (toward zero; negative remainder!)
    println!("{}", (-7i32).rem_euclid(2));             // 1     (true non-negative modulo)
    println!("{:?}", i32::MIN.checked_div(-1));        // None  (`i32::MIN / -1` overflows and PANICS!)
}
```
::

## Floating-Point Numbers (`f64`, `f32`) & The `NaN` Trap

Floats default to `f64`. Because IEEE-754 defines `NaN != NaN`, floats implement `PartialOrd` rather than total `Ord` — which means standard `.sort()` won't compile on `Vec<f64>`:

::code-wrapper{language="rust"}
```rust
fn main() {
    println!("{}", (0.1f64 + 0.2 - 0.3).abs() < 1e-12); // true (never use `==` on float sums)
    println!("{} {}", 1.0f64 / 0.0, (0.0f64 / 0.0).is_nan()); // inf true

    let mut latencies = [3.2f64, 1.1, 2.5];
    latencies.sort_by(f64::total_cmp); // total ordering (even handles NaN deterministically)
    println!("{latencies:?}");         // [1.1, 2.5, 3.2]
}
```
::

## Numeric Conversions: Dangerous `as` vs Safe `From` / `TryFrom`

Rust **never** implicitly widens or narrows numbers (`1u8 + 1u16` won't compile). However, the `as` keyword performs raw bit truncation or saturating float casts **without ever reporting an error**:

**❌ Naive**: Casting dynamic sizes or external numbers with `as`.

::code-wrapper{language="rust"}
```rust
fn main() {
    println!("{}", 300i32 as u8);    // 44         (silently drops high bits!)
    println!("{}", -1i32 as u32);    // 4294967295 (reinterprets sign bit!)
    println!("{}", -5.9f64 as u8);   // 0          (float->int saturates, NaN -> 0)
}
```
::

**✅ Pro**: Use `.into()` / `From` for guaranteed lossless widening, and `TryFrom` (`try_into()`) whenever a conversion can go out of range:

::code-wrapper{language="rust"}
```rust
fn main() {
    let port_wide: u32 = 8080u16.into();       // infallible widening
    let bad = u8::try_from(300i32);            // Err(TryFromIntError) — caught cleanly!
    println!("{port_wide} {}", bad.is_err());  // 8080 true
}
```
::

## `bool` and 4-Byte Unicode `char`

Rust has zero "truthiness" (`if 1` is a type error; only `bool` is allowed). A `char` is always a **4-byte Unicode scalar value** (`U+0000..=U+D7FF` or `U+E000..=U+10FFFF`), whereas strings (`&str`, `String`) store variable-width **UTF-8 bytes** (1 to 4 bytes per `char`):

::code-wrapper{language="rust"}
```rust
fn main() {
    let word = "hé🦀";
    println!("char size: {}", size_of::<char>()); // 4 bytes
    println!("bytes: {}", word.len());            // 7 (1 + 2 + 4 bytes in UTF-8)
    println!("chars: {}", word.chars().count());  // 3 Unicode scalar values
}
```
::

## Compound Primitives: Tuples, Arrays & Newtypes

**Tuples** group fixed heterogeneous types (including the zero-size empty tuple `()`, called **unit**). **Arrays** `[T; N]` store `N` contiguous items on the stack where the length `N` is baked into the type (`[i32; 3]` and `[i32; 4]` are distinct types!):

::code-wrapper{language="rust"}
```rust
fn main() {
    let single_tuple = (42,);      // trailing comma distinguishes `(i32,)` from `(42)`
    let buf = [0u8; 4];            // [0, 0, 0, 0] on the stack
    let idx = 9;
    println!("{} {:?}", single_tuple.0, buf.get(idx)); // 42 None (`buf[idx]` would PANIC!)
}
```
::

When modeling domain IDs or units, remember that `type` creates only a transparent nickname, while a **tuple struct (newtype)** enforces zero-cost compile-time safety:

::code-wrapper{language="rust"}
```rust
type Meters = u64;       // alias ONLY: still mixes freely with any `u64`!
struct Millis(u64);      // newtype: distinct type at compile time, identical 8 bytes at runtime

fn sleep_for(d: Millis) { println!("{}ms", d.0); }
```
::

## 💡 Tips & Tricks

- **Safety**: Enable `#![warn(clippy::cast_possible_truncation, clippy::cast_sign_loss)]` in production crates so dangerous `as` casts never slip past review.
- **Idiom**: Use `.get(i)` instead of `[i]` whenever `i` comes from user input or arithmetic — `.get(i)` returns `Option<&T>` without panicking.
- **Domain Modeling**: Wrap primitive IDs (`struct UserId(u64);`, `struct OrderId(u64);`) in newtypes so `cancel(user_id, order_id)` can never be called with swapped arguments.
- **Debug**: Inspect exact memory footprint at compile time with `std::mem::size_of::<T>()` and alignment with `std::mem::align_of::<T>()`.

## ⚠️ Edge Cases & Gotchas

- **Release Panics**: Unlike `+` or `*` (which wrap in `--release`), integer division `/ 0`, `% 0`, and `i32::MIN / -1` **panic in both debug and release builds**! Use `checked_div` for untrusted divisors.
- **Negative Modulo Indexing**: In Rust, `-1 % 8` evaluates to `-1`, not `7`. Use `(-1isize).rem_euclid(8)` for circular indexing.
- **UTF-8 Grapheme Clusters**: Even `.chars().count()` counts Unicode scalar values, not visible human glyphs — `"👨‍👩‍👧‍👦".chars().count()` is `7` (four emoji joined by three zero-width joiners), and `.len()` is `25` bytes!
- **Stack Overflow with Giant Arrays**: `let huge = [0u8; 16_000_000];` allocates 16 MB directly on the thread stack (default 2–8 MB) and crashes immediately with a stack overflow. Use `vec![0u8; 16_000_000]` for large buffers.
- **1-Tuple Syntax**: `(5)` is just the integer `5` in parentheses; a single-element tuple requires `(5,)`.

## 🧠 Quick Quiz

What are the four lines printed by this program?

::code-wrapper{language="rust"}
```rust
fn main() {
    println!("{}", 258u16 as u8);
    println!("{}", -1i8 as u8);
    println!("{}", -9 % 4);
    println!("{}", "🦀".len());
}
```
::

<details>
<summary>Answer</summary>

::code-wrapper{language="shell"}
```shell
2
255
-1
4
```
::

1. `258` is `0x0102`; `as u8` keeps the lowest 8 bits (`0x02` = `2`).
2. `-1i8` in two's-complement is `0xFF`, which reinterprets as `255u8`.
3. `%` preserves the dividend's sign (`-9 = (-2 * 4) + (-1)`).
4. `'🦀'` encodes as 4 UTF-8 bytes (`String::len` / `str::len` always returns byte length).

</details>
