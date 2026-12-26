---
title: "31 — Performance"
description: "Release-mode timing, `black_box`, hidden O(n²) loops, profiling."
section: "Advanced"
tags: ["performance"]
---

# 31 — Performance

Rust compiles to tight native machine code without garbage-collection pauses, yet unmeasured Rust can still burn CPU on accidental $O(n^2)$ scans, per-iteration heap reallocations, or per-line stdout mutex locks. In production systems, real 10×–100× wins almost always come from profiling a `--release` binary and fixing data-structure and allocation patterns—not sprinkling `#[inline(always)]` or `unsafe` by guesswork. Under the hood, a pro thinks in cache lines, amortized capacity, lazy iterator fusion, and LLVM dead-code elimination.

**Practice goal** · Benchmark honestly without getting fooled by debug builds or LLVM dead-code elimination, eliminate hidden $O(n^2)$ loops, and cut heap/syscall churn.

## Quick prediction

How many times does the `filter` closure actually run here, and how many heap allocations occur?

::code-wrapper{language="rust"}
```rust
let first_three: Vec<u32> = (0..1_000_000).filter(|n| n % 2 == 0).take(3).collect();
```
::

<details>
<summary>Check your reasoning</summary>

`filter` runs **only 5 times** (for `0, 1, 2, 3, 4`—hitting three evens `0, 2, 4` and stopping immediately), with **at most 1 tiny heap allocation** for the 3-element `Vec`! Rust iterators are pull-based state machines: nothing allocates an intermediate 1,000,000-element array, and `.take(3)` short-circuits the pipeline on the third match.

</details>

## Rule 1: Measure `--release` + `black_box`

Timing `cargo run` (dev profile, `opt-level = 0`) measures unoptimized debug scaffolding—often 20×–100× slower than production. Conversely, timing `cargo run --release` on a pure calculation whose output goes unused lets LLVM delete the loop completely (`0 ns`!). Wrap inputs and outputs in `std::hint::black_box` so LLVM optimizes *inside* the work without constant-folding or deleting it:

::code-wrapper{language="rust"}
```rust
use std::{hint::black_box, time::Instant};

fn main() {
    let data: Vec<u64> = (0..1_000_000).collect();
    let start = Instant::now();
    let total: u64 = black_box(&data).iter().copied().sum();
    println!("sum={} in {:?}", black_box(total), start.elapsed());
}
```
::

For statistically sound regression checks (warm-up, outlier detection, variance), use `divan` or `criterion` (`benches/*.rs`) with `cargo bench`.

## Rule 2: Data Structure Complexity Wins First

No compiler flag can rescue an $O(n)$ linear scan inside an outer $O(n)$ loop. Match your collection to the access pattern:

| Operation in a Loop | ❌ Wrong Structure & Cost | ✅ Pro Structure & Cost |
|---|---|---|
| Membership check (`contains`) | `Vec<T>` — $O(n)$ linear scan | `HashSet<T>` — $O(1)$ average hash lookup |
| FIFO queue pop from front | `Vec::remove(0)` — $O(n)$ memmove shift | `VecDeque::pop_front()` — $O(1)$ ring pointer bump |
| Key-value lookup (sorted range) | `Vec<(K, V)>` unsorted scan | `BTreeMap<K, V>` — $O(\log n)$ cache-friendly B-tree |
| Small fixed-cap local scratch | `Vec<T>` heap alloc per call | `[T; N]` stack array or `SmallVec<[T; 8]>` |

## Hidden $O(n^2)$ Traps in Innocent Loops

UTF-8 strings are variable-width (1–4 bytes per `char`), so indexing the $i$-th character requires walking from byte `0`. Calling `.chars().nth(i)` inside a `0..len` loop walks the string from the beginning on *every* step!

**❌ Naive ($O(n^2)$ — ~35 ms on 40 KB)** vs **✅ Pro ($O(n)$ — ~0.03 ms, 1,000× faster)**:

::code-wrapper{language="rust"}
```rust
fn count_ascii_a_bad(s: &str) -> usize {
    (0..s.len()).filter(|&i| s.chars().nth(i) == Some('a')).count() // ❌ re-scans 0..i each step!
}

fn count_ascii_a_pro(s: &str) -> usize {
    s.bytes().filter(|&b| b == b'a').count() // ✅ single contiguous byte pass (auto-vectorizes to SIMD)
}
```
::

## Amortizing & Reusing Heap Allocations

Heap allocation (`malloc`/`free`) and `memcpy` growth pauses add up fast inside hot loops. Pre-size containers when you know the bound, and `.clear()` scratch buffers to reuse their allocated capacity:

::code-wrapper{language="rust"}
```rust
use std::io::BufRead;

pub fn count_non_empty(mut reader: impl BufRead) -> std::io::Result<usize> {
    let mut buf = String::with_capacity(256); // 1 allocation total, reused across 10M lines!
    let mut count = 0;
    while reader.read_line(&mut buf)? > 0 {
        if !buf.trim().is_empty() { count += 1; }
        buf.clear(); // sets len = 0 while keeping heap capacity intact
    }
    Ok(count)
}
```
::

By contrast, `for line in reader.lines()` allocates a brand-new `String` on the heap for **every single line** in the file.

## Buffering Syscalls & Locking `stdout`

Every `println!` acquires a global mutex on `stdout` and flushes on newlines; every unbuffered `File::write` issues an OS syscall. Lock and wrap with `BufWriter` once outside hot loops:

::code-wrapper{language="rust"}
```rust
use std::io::{self, BufWriter, Write};

pub fn dump_ids(ids: &[u64]) -> io::Result<()> {
    let mut out = BufWriter::new(io::stdout().lock()); // 1 lock, 8 KB batched syscalls
    for id in ids {
        writeln!(out, "{id}")?;
    }
    out.flush()
}
```
::

## Profiling: Find the Real Bottleneck

Never guess where CPU or allocations go—record a sampling profile with debug line tables enabled on your release binary:

::code-wrapper{language="toml"}
```toml
[profile.release]
debug = "line-tables-only" # accurate function + line names in profilers without huge DWARF bloat
```
::

::code-wrapper{language="bash"}
```bash
cargo install samply
samply record ./target/release/myapp   # opens interactive Firefox Profiler flamegraph
```
::

## 💡 Tips & Tricks

- **Performance**: Prefer `.iter().copied()` / `&[T]` slices over `.clone()` on `String` and `Vec`; borrowing passes a 16-byte `(ptr, len)` register pair instead of hitting the allocator.
- **Performance**: Iterator chains (`slice.iter().map(...).sum()`) allow `rustc` to elide per-element bounds checks that `for i in 0..slice.len() { slice[i] }` often retains.
- **Performance**: Swap the default DoS-resistant SipHash in `HashMap` for `rustc-hash` (`FxHashMap`) or `ahash` when hashing trusted internal integer/short-string keys—often 2×–4× faster.
- **Sizing**: Shrink hot structs (`size_of::<MyNode>()`) so more elements fit into a 64-byte L1 CPU cache line; box large cold `Err` variants so `Result<SmallOk, Box<HugeErr>>` stays tiny.
- **Debug**: Run `dhat` or `bytehound` when flamegraphs show significant time inside `_malloc` / `__GI___libc_free`—reducing allocation count beats tweaking arithmetic every time.

## ⚠️ Edge Cases & Gotchas

- **Benchmark Illusion**: `std::hint::black_box` must wrap *inputs* as well as outputs—if inputs are compile-time literals, LLVM can still constant-fold the entire function before `black_box(result)` is reached.
- **Unflushed `BufWriter` Errors**: `BufWriter` flushes automatically in `Drop`, **but `Drop` silently ignores I/O errors** (e.g., broken pipe or full disk)! Always call `out.flush()?` explicitly before returning `Ok(())`.
- **Capacity Retention Leak**: `vec.clear()` and `string.clear()` keep their peak heap allocation forever. If a worker buffer occasionally spikes to 200 MB, call `buf.shrink_to(4096)` afterward so idle workers don't hoard RAM.
- **`collect()` Size Hint**: `Iterator::filter` sets its lower `size_hint` bound to `0`, so `.filter(...).collect::<Vec<_>>()` may reallocate several times as it grows. Use `Vec::with_capacity` + `extend` if you know the approximate hit rate.

## 🔍 Spot the Bug

This log deduplicator finishes in 1 millisecond on 500 user IDs in unit tests, then locks up a production worker CPU at 100% for 4 minutes when fed a batch of 500,000 IDs. Why, and how do you make it $O(n)$ while preserving first-seen order?

::code-wrapper{language="rust"}
```rust
pub fn unique_in_order(ids: &[String]) -> Vec<String> {
    let mut out = Vec::new();
    for id in ids {
        if !out.contains(id) {
            out.push(id.clone());
        }
    }
    out
}
```
::

<details>
<summary>Answer</summary>

`out.contains(id)` performs an $O(n)$ linear string comparison over every previously kept ID for each of the 500,000 inputs—up to $\approx 1.25 \times 10^{11}$ comparisons ($O(n^2)$), plus repeated `Vec` reallocations!

Track seen borrowed `&str` slices in a pre-allocated `HashSet<&str>` (`HashSet::insert` returns `true` only the first time an item is inserted) and clone **only** unique winners:

::code-wrapper{language="rust"}
```rust
use std::collections::HashSet;

pub fn unique_in_order(ids: &[String]) -> Vec<String> {
    let mut seen = HashSet::with_capacity(ids.len());
    ids.iter()
        .filter(|id| seen.insert(id.as_str()))
        .cloned()
        .collect()
}
```
::

</details>
