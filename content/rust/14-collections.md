---
title: "14 — Collections"
description: "`Vec`, `String`, `HashMap`, and friends."
section: "Intermediate"
tags: ["collections"]
---

# 14 — Collections

Rust's standard **collections** manage growable heap allocations with deterministic, RAII-driven cleanup and cache-friendly layouts. Unlike pointer-heavy languages where every list element is a separate heap object, `Vec<T>` stores `T` values **contiguously inline**, and `HashMap<K, V>` uses SIMD-accelerated SwissTable probing (`hashbrown`) under the hood. Knowing how capacity, reallocation invalidation, and the `entry` API work lets you write high-throughput code without unnecessary allocations or double lookups.

**Practice goal** · Reserve room for ten records without creating any.

## Quick prediction

What happens here, and why?

::code-wrapper{language="rust"}
```rust
let mut v = Vec::<u8>::with_capacity(8); v.push(1); println!("{}", v.len());
```
::

<details>
<summary>Check your reasoning</summary>

Prints `1`. `Vec::with_capacity(8)` pre-allocates an 8-byte heap buffer (`v.capacity() == 8`) so the first 8 pushes won't reallocate, while `v.len()` tracks only initialized elements (`1`).

</details>

## Choosing the Right Standard Collection

Reach for `Vec<T>` 90% of the time — modern CPU caches make contiguous scans faster than hash or tree lookups for surprisingly small `N`:

| Collection | Heap Layout | Best For | Key Lookup / Push Cost |
|---|---|---|---|
| `Vec<T>` | Contiguous `[T]` (`ptr`, `len`, `cap`) | Default sequence, stack | Index $O(1)$, tail push amortized $O(1)$ |
| `String` | `Vec<u8>` guaranteed valid UTF-8 | Owned, growable text | Append `&str`/`char` amortized $O(1)$ |
| `VecDeque<T>` | Contiguous ring buffer | FIFO queues, sliding buffers | `push_front` & `push_back` both $O(1)$ |
| `HashMap<K, V>` | SIMD SwissTable flat buckets | Fast unordered key → value | Average $O(1)$ (SipHash DoS-resistant) |
| `BTreeMap<K, V>` | Cache-friendly B-Tree nodes | Sorted keys, range queries (`range(a..b)`) | $O(\log n)$, deterministic order |
| `HashSet<T>` | `HashMap<T, ()>` wrapper | Membership & deduplication | Average $O(1)$ |

## `Vec<T>`: Removal, Capacity, & Deduplication

Removing from the middle of a `Vec` shifts every trailing item ($O(n)$). When element order doesn't matter, `swap_remove(i)` plugs the hole with the last element in $O(1)$:

::code-wrapper{language="rust"}
```rust
let mut a = vec![10, 20, 30, 40];
let x = a.swap_remove(0);          // O(1): swaps 40 into index 0!
a.retain(|&n| n >= 30);            // in-place filter: keeps [40, 30]
println!("{x} {a:?}");             // 10 [40, 30]
```
::

Watch two classic `Vec` surprises — `dedup()` only collapses **adjacent** equals, and `clear()` resets `len` to `0` while keeping the allocated heap capacity for reuse:

::code-wrapper{language="rust"}
```rust
let mut v = vec![3, 1, 3, 1];
v.dedup();                         // still [3, 1, 3, 1] — no adjacent duplicates!
v.sort_unstable();
v.dedup();                         // now [1, 3]
v.clear();
println!("len={} cap={}", v.len(), v.capacity()); // len=0 cap=4 (use shrink_to_fit to free)
```
::

## `String`: UTF-8 Bytes, Ownership of `+`, & `format!`

A `String` is a UTF-8 wrapper over `Vec<u8>`. Because UTF-8 characters take 1 to 4 bytes, `s[i]` indexing is forbidden at compile time (`s.len()` returns **bytes**, not chars):

::code-wrapper{language="rust"}
```rust
let mut s = String::from("hé");
s.push('!');
println!("bytes={} chars={}", s.len(), s.chars().count()); // bytes=4 chars=3
```
::

Note how the `+` operator **consumes** its left operand (`fn add(self, rhs: &str) -> String`) to reuse its heap buffer, whereas `format!` borrows everything cleanly:

::code-wrapper{language="rust"}
```rust
let (a, b) = (String::from("hi"), String::from("rust"));
let msg = format!("{a} {b}"); // `a` and `b` are only borrowed — still usable!
let moved = a + " " + &b;     // `a` is MOVED into `moved`; `b` is borrowed
println!("{msg} | {moved}");
```
::

## `HashMap<K, V>` & the Single-Lookup `entry` API

**❌ Naive** — Checking `contains_key`, inserting, and calling `get_mut().unwrap()` hashes the key up to **three times** and forces an unnecessary `.clone()`:

::code-wrapper{language="rust"}
```rust
use std::collections::HashMap;
let mut counts: HashMap<String, u32> = HashMap::new();
let k = String::from("hit");
if !counts.contains_key(&k) { counts.insert(k.clone(), 0); }
*counts.get_mut(&k).unwrap() += 1;
```
::

**✅ Pro** — Use `.entry(key)` to hash once and mutate or initialize in place:

::code-wrapper{language="rust"}
```rust
use std::collections::HashMap;
let mut counts: HashMap<&str, u32> = HashMap::new();
for word in "go rust go zig go".split_whitespace() {
    *counts.entry(word).or_insert(0) += 1; // 1 hash lookup total per word!
}
println!("{:?} {:?}", counts.get("go"), counts.get("java")); // Some(3) None
```
::

### Ordering & Key Constraints

`HashMap` randomizes its per-process hash seed to defeat HashDoS attacks, so iteration order changes on every run! When tests, UI output, or range queries need sorted keys, collect into a `BTreeMap`:

::code-wrapper{language="rust"}
```rust
use std::collections::BTreeMap;
let sorted: BTreeMap<&str, i32> = [("z", 1), ("a", 2), ("m", 3)].into();
println!("{:?}", sorted.keys().collect::<Vec<_>>()); // ["a", "m", "z"] — deterministic!
```
::

## 💡 Tips & Tricks

- **Performance**: Call `Vec::with_capacity(n)` or `HashMap::with_capacity(n)` before hot loops when size is known or estimable to eliminate geometric reallocation copies.
- **Idiom**: Use `map.entry(k).or_default()` when values implement `Default` (`0`, `""`, `Vec::new()`) — grouping items into `HashMap<K, Vec<V>>` becomes a one-liner: `groups.entry(k).or_default().push(v);`.
- **Performance**: Use `VecDeque` instead of `Vec::insert(0, x)` / `Vec::remove(0)` for queues; front insertion on a `Vec` shifts every element ($O(n)$), turning loops quadratic.
- **Performance**: `sort_unstable()` on `Vec` is noticeably faster and allocates zero auxiliary RAM compared to `sort()` whenever equal elements don't need relative order preserved.
- **Safety**: Prefer `v.get(i)` and `map.get(&k)` over `v[i]` and `map[&k]`, which panic immediately on missing entries.

## ⚠️ Edge Cases & Gotchas

- **Reallocation invalidates borrows**: Holding `let first = &v[0];` and calling `v.push(x);` is rejected (`E0502`) because `push` may reallocate `v`'s buffer to a new heap address, leaving `first` dangling!
- **Floats cannot be `HashMap` keys**: `f32` and `f64` do not implement `Eq` or `Hash` because IEEE-754 says `NaN != NaN`. Store integer minor units (cents/basis points) or wrap `OrderedFloat` / `f64::to_bits()`.
- **Non-deterministic `HashMap` tests**: Asserting `format!("{hashmap:?}")` in unit tests will flake randomly across runs. Compare `HashMap` equality directly (`assert_eq!(map1, map2)`) or use `BTreeMap`.
- **`clear()` retains peak RAM**: Calling `.clear()` inside a worker loop after a temporary 100 MB spike holds that 100 MB allocation forever unless you call `.shrink_to(cap)` or `.shrink_to_fit()`.
- **`String::len()` vs characters**: `"🦀".len()` is `4` (UTF-8 bytes), while `"🦀".chars().count()` is `1`.

## 🔍 Spot the Bug

Why does this sliding log buffer grind the CPU to a halt at 100,000 events, and what two-word type switch makes it $O(1)$?

::code-wrapper{language="rust"}
```rust
fn push_log(buf: &mut Vec<String>, line: String, cap: usize) {
    if buf.len() == cap {
        buf.remove(0); // evict oldest
    }
    buf.push(line);
}
```
::

<details>
<summary>Answer</summary>

`buf.remove(0)` on a `Vec` shifts all `cap - 1` `String` headers (24 bytes each!) left by one slot on **every single log line** once full — turning `N` appends into $O(N \times \text{cap})$ memory traffic.

Use `std::collections::VecDeque<String>`, a contiguous ring buffer where both `pop_front()` and `push_back()` run in $O(1)$ time without shifting memory:

::code-wrapper{language="rust"}
```rust
use std::collections::VecDeque;

fn push_log(buf: &mut VecDeque<String>, line: String, cap: usize) {
    if buf.len() == cap { buf.pop_front(); }
    buf.push_back(line);
}
```
::

</details>
