---
title: "34 — Common Pitfalls"
description: "26 short traps with fixes, in one page."
section: "Advanced"
tags: ["common", "pitfalls"]
---

# 34 — Common Pitfalls

Rust's borrow checker eliminates data races, null-pointer crashes, and use-after-free bugs before your program ever runs—which means the bugs that *do* ship in Rust come from logic and semantic traps that type-check cleanly. In production postmortems, the culprits repeat with uncanny regularity: silent `as` truncation, release-mode integer wrapping, UTF-8 byte slicing, swallowed `Result` errors, and deadlocked channel senders or async mutexes. Under the hood, a pro memorizes these exact failure signatures so they jump off the screen during code review.

**Practice goal** · Recognize and fix the 26 most common post-compile traps across numbers, strings, ownership, patterns, collections, and async/concurrency.

## Quick prediction

You want to step backward 2 slots in a 5-slot ring buffer starting from index `1`: `(1 - 2) % 5`. What does Rust print here, and what happens if you index `ring[idx as usize]`?

::code-wrapper{language="rust"}
```rust
let idx: i32 = (1 - 2) % 5;
println!("{idx}");
```
::

<details>
<summary>Check your reasoning</summary>

It prints **`-1`**! In Rust (like C), `%` is **remainder after truncation toward zero**, taking the sign of the dividend (`-1 % 5 == -1`), **not** mathematical modulo. Casting `-1i32 as usize` wraps to `usize::MAX` (`18446744073709551615`), immediately panicking on `ring[idx as usize]`! Always use `(1i32 - 2).rem_euclid(5)` (which returns `4`) for cyclic indices.

</details>

## Numbers & Casts (Traps 1–5)

| # | Trap | What Actually Happens | Pro Fix |
|---|---|---|---|
| **1** | `u8` overflow (`250u8 + 10`) | Panics in `dev`/`test`; **wraps silently to `4`** in `--release`! | Explicit intent: `.checked_add(10)`, `.saturating_add(10)`, or `.wrapping_add(10)`. |
| **2** | `x as u8` / `-1i32 as usize` | Never fails—truncates high bits, wraps negatives, saturates floats. | `u8::try_from(x)?` for fallible narrowing; `From::from` for lossless widening. |
| **3** | `v.len() - 1` on empty slice | `0usize - 1` panics (debug) or wraps to `usize::MAX` (release). | Use `v.last()`, `v.len().checked_sub(1)`, or `v.len().saturating_sub(1)`. |
| **4** | `i32::MIN.abs()` | `+2_147_483_648` cannot fit in `i32` (`MAX` is `...647`) → overflow! | `x.unsigned_abs()` (returns `u32`, always safe!) or `x.checked_abs()`. |
| **5** | `-7 % 2` / `-7 / 2` | Truncates toward zero (`-1` and `-3`), breaking negative grid/ring math. | `(-7i32).rem_euclid(2)` (`1`) and `(-7i32).div_euclid(2)` (`-4`). |

::code-wrapper{language="rust"}
```rust
// ❌ Silent corruption: `300i32 as u8` -> 44, `-1i32 as u32` -> 4_294_967_295
let bad = 300i32 as u8;

// ✅ Explicit checked conversion: returns Err(TryFromIntError)
let good = u8::try_from(300i32);
assert_eq!((bad, good.is_err()), (44, true));
```
::

## Strings & UTF-8 (Traps 6–8)

**6. `s.len()` counts UTF-8 bytes, and `&s[0..2]` panics mid-character**: `"héllo".len()` is `6` (because `'é'` is 2 bytes), and slicing `&"héllo"[0..2]` panics at runtime (`byte index 2 is not a char boundary`).

::code-wrapper{language="rust"}
```rust
let s = "héllo";
assert_eq!(s.get(0..2), None); // ✅ `.get()` returns `None` instead of panicking!
let preview: String = s.chars().take(2).collect(); // ✅ char-aware prefix -> "hé"
```
::

**7. `.parse()` does NOT trim trailing newlines**: `std::io::Stdin::read_line` keeps `"\n"` (or `"\r\n"` on Windows), so `"42\n".parse::<i32>()` returns `Err(InvalidDigit)`. Always call `input.trim().parse()`.

**8. Lexicographical `<` sorts by Unicode code point**: `"Zebra" < "apple"` is `true` (`'Z' == 90 < 'a' == 97`). Sort case-insensitively via `v.sort_by_cached_key(|s| s.to_lowercase())`.

## Ownership & Borrowing (Traps 9–12)

**9. `for x in vec` consumes `vec`**: Iterating without `&` invokes `IntoIterator::into_iter(vec)`, moving ownership out. Iterate over `&vec` (or `&mut vec`) when you still need the collection afterward.

**10. Two-phase borrow clash (`v.push(v[0])` vs references)**: Holding `&v[0]` across `v.push(...)` fails because `push` may reallocate and dangle the reference:

::code-wrapper{language="rust"}
```rust
let mut v = vec![String::from("seed")];
// let first = &v[0]; v.push(first.clone()); // ❌ E0502: `v` borrowed as immutable & mutable!
let copy = v[0].clone();                     // ✅ finish reading before mutating `v`
v.push(copy);
```
::

**11. Reflexive `.clone()` on function arguments**: Taking `name: String` when a function only reads `name` forces callers to heap-clone. Accept `&str` / `&[T]` whenever you don't store ownership.

**12. Struct update `..base` partially moves non-`Copy` fields**: `Cfg { port: 8080, ..base }` **moves** `base.host: String` into the new struct, making `base` unusable afterward unless `base` is cloned or `host` is explicitly provided.

## Pattern Matching & Control Flow (Traps 13–15)

**13. Bare variable names in `match` arms shadow—they do NOT compare!**

::code-wrapper{language="rust"}
```rust
let target = 200;
match 404 {
    // target => println!("ok"),     // ❌ BUG: matches 404 by binding a brand-new `target = 404`!
    code if code == target => println!("ok"), // ✅ match guard compares against outer variable
    other => println!("failed: {other}"),
}
```
::

**14. Catch-all `_ =>` hides newly added enum variants**: On your own domain enums, list every variant explicitly so adding `OrderState::Refunded` triggers a compiler error at every unhandled `match`.

**15. `return` inside `.for_each(|x| { return; })`**: Only exits that **single closure invocation** (acting like `continue`!), *not* the enclosing function. Use a plain `for` loop or `.try_for_each(...)` when you need early `return` or `?`.

## Collections & Iterators (Traps 16–19)

| # | Trap | Why It Bites | Pro Fix |
|---|---|---|---|
| **16** | Unused lazy adapter `v.iter().map(f);` | Iterators do **nothing** until consumed (`#[must_use]` warns!). | Drive with `for x in ...`, `.collect()`, `.count()`, or `.try_for_each()`. |
| **17** | `vec.dedup()` & `a.zip(b)` | `dedup` only removes **adjacent** duplicates; `zip` silently drops extra tail items if lengths differ! | `vec.sort_unstable(); vec.dedup();` and assert `a.len() == b.len()` before `zip`. |
| **18** | Assuming `HashMap` iteration order | Randomized per-process hash seed breaks snapshot tests & deterministic hashes. | Sort output keys, or use `BTreeMap` / `IndexMap`. |
| **19** | `.filter_map(\|s\| s.parse().ok())` | Silently drops malformed rows instead of reporting corrupt data! | Fail fast with `.map(\|s\| s.parse()).collect::<Result<Vec<_>, _>>()?`. |

## Smart Pointers, Threads & Async (Traps 20–24)

**20. `RefCell` overlapping borrows panic at runtime**: Keeping a `Ref` from `cell.borrow()` alive on the same line or block as `cell.borrow_mut()` panics (`already borrowed`). Drop or scope borrows tightly.

**21. `Rc` / `Arc` reference cycles leak memory forever**: Parent `Rc` → Child `Rc` → Parent `Rc` never hits strong count `0`. Downgrade back-pointers/parent links to `Weak<T>`.

**22. Unbound guard `let _ = lock.lock().unwrap();`**: Drops and unlocks **immediately** at the semicolon! Always bind to a named variable: `let _guard = lock.lock().unwrap();`.

**23. Hanging `for msg in rx` channel receiver**: Blocks forever until **every** `Sender` clone drops—including the original `tx` cloned into worker threads! Call `drop(tx);` right after spawning workers.

**24. The Three Async Sins** (sequential `.await`, blocking the executor, and `std::sync::MutexGuard` across `.await`):

::code-wrapper{language="rust"}
```rust
// ❌ `let a = fetch_a().await; let b = fetch_b().await;` runs sequentially (sum of latencies)
// ✅ Run independent futures concurrently: `let (a, b) = tokio::join!(fetch_a(), fetch_b());`

// ❌ Holding `std::sync::MutexGuard` across `.await` fails `Send` or deadlocks worker threads!
fn extract_next(q: &std::sync::Mutex<Vec<u64>>) -> Option<u64> {
    q.lock().unwrap().pop() // ✅ guard drops BEFORE caller hits any `.await`!
}
```
::

## Build & Tooling (Traps 25–26)

**25. `if cfg!(windows)` still type-checks both branches** on Linux and macOS—use `#[cfg(windows)]` when calling symbols that only exist on Windows (Chapter 27).

**26. Benchmarking without `--release` and `std::hint::black_box`** measures either 50× slower unoptimized code or 0-ns dead-code-eliminated loops (Chapter 31).

## 💡 Tips & Tricks

- **Lint**: Turn on Clippy pedantic casts (`clippy::cast_lossless`, `clippy::cast_possible_truncation`, `clippy::cast_sign_loss`, `clippy::let_underscore_must_use`) in `[lints.clippy]` to catch silent `as` bugs and dropped guards automatically.
- **Testing**: Run `cargo test --release` in CI alongside normal debug tests so integer wrapping and `#[cfg(debug_assertions)]` behavioral differences surface before production.
- **Debug**: Read `rustc` diagnostics from top to bottom—especially the `note:` and `help:` lines, which point directly to the still-alive borrow or shadowed pattern binding.
- **Safety**: Never use `.unwrap_or_default()` on parsed security settings or financial amounts where a parse error turning into `0` or `false` changes authorization or money math.

## ⚠️ Edge Cases & Gotchas

- **Silent Wrong Values Beat Crashes for Severity**: A panic pages on-call immediately; `300 as u8 == 44` or release-mode `0u32 - 1 == 4_294_967_295` silently writes corrupt state to your database.
- **`swap_remove` Scrambles Order**: `Vec::swap_remove(i)` is $O(1)$ by moving the *last* element into slot `i`—fast when order doesn't matter, subtle bug if UI or pagination assumes sorted order.
- **`split(',')` on Empty String**: `"".split(',').collect::<Vec<_>>()` returns **`vec![""]`** (1 empty element, **not** an empty `Vec`!). Use `s.split(',').filter(|p| !p.is_empty())` or check `s.is_empty()` first.

## 🔍 Spot the Bug

Four classic pitfalls from this chapter hide inside these 6 lines. Find all four before opening the answer!

::code-wrapper{language="rust"}
```rust
pub fn mean_score(csv_line: &str) -> u8 {
    let scores: Vec<u8> = csv_line.split(',')
        .filter_map(|raw| raw.parse().ok())
        .collect();
    let sum: u8 = scores.iter().sum();
    sum / scores.len() as u8
}
```
::

<details>
<summary>Answer</summary>

1. **Untrimmed parse + swallowed errors (Traps 7 & 19)**: `"90, 80\n"` fails to parse `" 80\n"` because `.parse()` doesn't `.trim()`, and `.filter_map(...ok())` silently drops `" 80\n"`, returning `90` instead of `85`!
2. **`u8` accumulator overflow (Trap 1)**: Summing just three valid scores like `"90,90,90"` (`270`) overflows `sum: u8`—panicking in tests and wrapping to `14 / 3 = 4` in `--release`!
3. **Truncating `as u8` cast (Trap 2)**: If `scores.len()` reaches `256`, `scores.len() as u8` wraps to `0`!
4. **Empty slice division by zero**: `""` or all-invalid input leaves `scores` empty and panics on `/ 0`.

Fix all four cleanly with `trim()`, fail-fast `Result` collection, wider `u64` accumulation, and `checked_div`:

::code-wrapper{language="rust"}
```rust
pub fn mean_score(csv_line: &str) -> Result<Option<u8>, std::num::ParseIntError> {
    if csv_line.trim().is_empty() { return Ok(None); }
    let scores: Vec<u8> = csv_line.split(',').map(|s| s.trim().parse()).collect::<Result<_, _>>()?;
    let sum: u64 = scores.iter().map(|&n| u64::from(n)).sum();
    Ok(u64::try_from(scores.len()).ok().and_then(|n| sum.checked_div(n)).map(|m| m as u8))
}
```
::

</details>
