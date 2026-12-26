---
title: "15 — Iterators"
description: "Zero-cost iteration, `collect`, custom `Iterator`."
section: "Intermediate"
tags: ["iterators"]
---

# 15 — Iterators

Rust **iterators** are lazy, zero-cost state machines built around a single method: `fn next(&mut self) -> Option<Self::Item>`. Unlike JavaScript or Python chains that allocate intermediate arrays at every `.map()` or `.filter()`, Rust composes adapters into one nested struct on the stack (`Take<Filter<Map<...>>>`). When a consumer finally pulls items, LLVM inlines the entire chain into a single tight machine loop — often auto-vectorizing with SIMD and eliding bounds checks that hand-written `v[i]` loops pay for.

**Practice goal** · Stop an iterator at its third successful match.

## Quick prediction

What happens here, and why?

::code-wrapper{language="rust"}
```rust
println!("{}", (0..5).take(2).last().unwrap_or(99));
```
::

<details>
<summary>Check your reasoning</summary>

Prints `1`. The half-open range `0..5` starts at `0`, `.take(2)` yields only `0` and `1` before returning `None`, and `.last()` returns `Some(1)`. The remaining values (`2, 3, 4`) are never generated.

</details>

## Three Ways to Iterate: Borrow, Mutate, or Consume

Every standard collection offers three entry points matching Rust's three ownership modes (`for x in &v`, `&mut v`, and `v` desugar directly to these):

::code-wrapper{language="rust"}
```rust
let mut v = vec![1, 2, 3];
let sum_ref: i32 = v.iter().sum();                 // yields `&i32` (read-only borrow)
for x in v.iter_mut() { *x *= 10; }                // yields `&mut i32` (in-place mutation)
let moved: Vec<i32> = v.into_iter().collect();     // yields `i32` (consumes `v`!)
println!("{sum_ref} {moved:?}");                   // 6 [10, 20, 30]
```
::

## Laziness & Short-Circuiting

**❌ Naive** — Calling an adapter like `.map()` without a consumer executes **zero** times (`#[must_use]` warns you):

::code-wrapper{language="rust"}
```rust
let v = [1, 2, 3];
let _unused = v.iter().map(|x| println!("{x}")); // Prints NOTHING! Lazy state machine never polled.
```
::

**✅ Pro** — Drive pipelines with a consumer (`collect`, `sum`, `fold`, `find`, `any`, `all`, `for_each`, or a `for` loop). Because items are pulled on demand, `.take(2)` or `.find(...)` stops upstream computation immediately:

::code-wrapper{language="rust"}
```rust
let mut work = 0;
let hit = (1..=1_000_000).map(|n| { work += 1; n * n }).find(|&sq| sq > 20);
println!("{hit:?} after {work} steps"); // Some(25) after 5 steps — not 1,000,000!
```
::

## Adapter Ordering & the `&&T` Filter Quirk

Why do you sometimes see `|&&x|` inside `.filter()`? Because `v.iter()` already yields `&T`, and `filter(&self.Item)` borrows the item *without consuming it* so surviving items can continue downstream — handing your closure `&&T`! Use `.copied()` earlier in the chain on `Copy` types to work with plain values:

::code-wrapper{language="rust"}
```rust
let v = [1, 5, 2, 6];
let filtered: Vec<i32> = v.iter().copied().filter(|&x| x < 4).collect();     // [1, 2] (checks all)
let prefix: Vec<i32>   = v.iter().copied().take_while(|&x| x < 4).collect(); // [1] (stops at 5!)
println!("{filtered:?} {prefix:?}");
```
::

Pay close attention to adapter order — swapping `enumerate()` and `skip(1)` changes the indices, and `zip()` silently stops as soon as the **shorter** iterator ends:

::code-wrapper{language="rust"}
```rust
let a: Vec<_> = ["x", "y", "z"].iter().enumerate().skip(1).map(|(i, _)| i).collect(); // [1, 2]
let b: Vec<_> = ["x", "y", "z"].iter().skip(1).enumerate().map(|(i, _)| i).collect(); // [0, 1]
let zipped: Vec<_> = [10, 20, 30].into_iter().zip(["a", "b"]).collect();              // [(10, "a"), (20, "b")]
println!("{a:?} {b:?} {zipped:?}");
```
::

## Fail-Fast `Result` Collection vs Silent Dropping

`FromIterator` is implemented for `Result<Vec<T>, E>`! Collecting an iterator of `Result<T, E>` into `Result<Vec<T>, E>` short-circuits on the **first** `Err` without allocating the rest:

::code-wrapper{language="rust"}
```rust
let inputs = ["10", "20", "oops", "40"];

// ✅ Fail-fast: returns Err on "oops"
let strict: Result<Vec<i32>, _> = inputs.iter().map(|s| s.parse::<i32>()).collect();

// ⚠️ Lossy: filter_map(.ok()) silently discards parse failures -> [10, 20, 40]
let lossy: Vec<i32> = inputs.iter().filter_map(|s| s.parse().ok()).collect();
println!("strict_ok={} lossy={lossy:?}", strict.is_ok());
```
::

## Implementing a Custom `Iterator`

Implement just `type Item` and `fn next(&mut self)` on any struct, and you unlock 70+ standard adapter methods (`map`, `filter`, `zip`, `sum`, `peekable`) automatically:

::code-wrapper{language="rust"}
```rust
struct Fib { curr: u64, next: u64 }

impl Iterator for Fib {
    type Item = u64;
    fn next(&mut self) -> Option<u64> {
        let out = self.curr;
        (self.curr, self.next) = (self.next, self.curr + self.next);
        Some(out)
    }
}

let first_six: Vec<u64> = (Fib { curr: 0, next: 1 }).take(6).collect();
println!("{first_six:?}"); // [0, 1, 1, 2, 3, 5]
```
::

## 💡 Tips & Tricks

- **Idiom**: Insert `.copied()` (for cheap `Copy` primitives) right after `.iter()` so downstream `map`/`filter`/`sum` closures receive clean `T` values instead of `&T` / `&&T`.
- **Idiom**: Collect `Iterator<Item = Result<T, E>>` directly into `Result<Vec<T>, E>` (or `Result<HashSet<T>, E>`) instead of writing a manual `for` loop with `push(x?)`.
- **Debug**: Drop `.inspect(|x| eprintln!("stage: {x:?}"))` anywhere mid-chain to trace values flowing lazily through a pipeline without breaking the chain.
- **Performance**: When implementing a custom `Iterator` with a known length bound, also override `fn size_hint(&self) -> (usize, Option<usize>)` so `.collect::<Vec<_>>()` pre-allocates in one shot!
- **Clarity**: Annotate the variable binding (`let ids: Vec<_> = ...collect();`) or use turbofish (`.collect::<Vec<_>>()`) — `collect()` and `sum()` are polymorphic over the return type.

## ⚠️ Edge Cases & Gotchas

- **Silent error swallowing**: Calling `.flatten()` on an iterator of `Result<T, E>` (because `Result` implements `IntoIterator` yielding 1 item for `Ok` and 0 for `Err`!) silently throws away every `Err`.
- **Narrow integer `.sum()` overflow**: `vec![200u8, 100u8].into_iter().sum::<u8>()` overflows `u8` (`300 > 255`) and panics in debug / wraps to `44` in release! Upcast first: `.map(u32::from).sum::<u32>()`.
- **`zip` silent truncation**: `a.zip(b)` drops trailing items whenever `a.len() != b.len()` with zero warning. Check lengths first if mismatched sizes indicate a bug.
- **`f64` has no `.max()`**: `[1.5f64, 3.2].into_iter().max()` fails to compile because `f64` isn't `Ord` (`NaN`); use `.reduce(f64::max)`.
- **Unbounded ranges hang `collect()`**: `(0..).filter(...).collect::<Vec<_>>()` loops until out-of-memory panic unless bounded by `.take(n)` or `.take_while(...)`.

## 🔍 Spot the Bug

This billing aggregator silently undercharges customers whenever an invoice line has a formatting typo. Why, and how do you make it fail loudly?

::code-wrapper{language="rust"}
```rust
fn sum_invoices(lines: &[&str]) -> f64 {
    lines.iter().map(|s| s.parse::<f64>()).flatten().sum()
}

fn main() {
    println!("{}", sum_invoices(&["10.00", "25,50", "5.00"]));
}
```
::

<details>
<summary>Answer</summary>

`"25,50"` uses a comma instead of a decimal point, producing `Err(ParseFloatError)`. Because `Result<T, E>` implements `IntoIterator` (yielding `Ok(v)` once and `Err(_)` zero times), `.flatten()` **silently drops every failed parse** and prints `15` instead of `40.50` or returning an error!

Take advantage of `Sum` being implemented directly for `Result<T, E>` so the pipeline short-circuits on the first malformed line:

::code-wrapper{language="rust"}
```rust
fn sum_invoices(lines: &[&str]) -> Result<f64, std::num::ParseFloatError> {
    lines.iter().map(|s| s.parse::<f64>()).sum()
}
```
::

</details>
