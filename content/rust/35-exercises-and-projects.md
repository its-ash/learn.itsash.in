---
title: "35 — Exercises & Projects"
description: "Predict-the-output warm-up, exercises with solutions, projects."
section: "Practice"
tags: ["exercises", "projects"]
---

# 35 — Exercises & Projects

Reading Rust chapters teaches you why the borrow checker and type system exist; writing small, unforgiving exercises under `cargo test` and `cargo clippy` rewires your instincts until idiomatic Rust flows on the first try. Every drill and project below targets real engineering boundaries—ownership handoffs, fallible parsing without silent data loss, zero-cost state machines, and deadlock-free concurrency. Approach each challenge like a pro: write the edge-case tests first (empty input, non-ASCII UTF-8, `u64::MAX` boundaries), make them compile without `.unwrap()`, and compare your solution against the idiomatic reference.

**Practice goal** · Lock in beginner-to-pro fluency through output-prediction drills, progressive coding exercises, and portfolio-grade systems projects.

## Quick prediction

Suppose row `"x"` arrives in a batch of numeric strings. Compare what `collect::<Result<Vec<u8>, _>>()` returns here versus `.filter_map(|s| s.parse::<u8>().ok()).collect::<Vec<_>>()`:

::code-wrapper{language="rust"}
```rust
let res: Result<Vec<u8>, _> = ["10", "x", "30"].iter().map(|s| s.parse()).collect();
println!("{res:?}");
```
::

<details>
<summary>Check your reasoning</summary>

It short-circuits on `"x"` and prints **`Err(ParseIntError { kind: InvalidDigit })`** without even parsing `"30"`. `Result` implements `FromIterator`, turning an iterator of `Result<T, E>` into a single `Result<Vec<T>, E>`—giving you fail-fast validation instead of `filter_map`'s silent data drop.

</details>

## Warm-Up: Predict the Exact Output (or Compiler Error)

Write down your prediction for each snippet before expanding the answers.

### Drill A — Numbers, UTF-8 & Iterators

::code-wrapper{language="rust"}
```rust
fn main() {
    println!("{}", 200u8.wrapping_add(100));                     // 1
    println!("{} {}", "naïve".len(), "naïve".chars().count());   // 2
    println!("{} {}", -17i32 % 5, (-17i32).rem_euclid(5));       // 3
    println!("{:?}", "a,b,".split(',').collect::<Vec<_>>());     // 4
}
```
::

<details>
<summary>Answers for Drill A</summary>

1. **`44`** — `300 mod 256 == 44`.
2. **`6 5`** — `'ï'` takes 2 UTF-8 bytes, so byte length is `6` while Unicode scalar count is `5`.
3. **`-2 3`** — `%` keeps the dividend's negative sign (`-2`); `rem_euclid` produces a non-negative cyclic index (`3`).
4. **`["a", "b", ""]`** — a trailing delimiter produces a trailing empty slice `""` (use `split_terminator(',')` if trailing delimiters shouldn't!).

</details>

### Drill B — Shadowing, Options & Two-Phase Evaluation

::code-wrapper{language="rust"}
```rust
fn main() {
    let mut x = 5;
    { let x = x + 10; assert_eq!(x, 15); } // inner shadow
    x += 1;
    let opt: Option<i32> = None;
    println!("{x} {}", opt.map(|n| n + 1).unwrap_or(-1));
}
```
::

<details>
<summary>Answer for Drill B</summary>

Prints **`6 -1`**. `let x = x + 10;` inside `{ ... }` shadows `x` with a distinct local binding rather than mutating the outer `x`, so outer `x` goes `5 -> 6`. `.map(...)` on `None` is a no-op returning `None`, which `.unwrap_or(-1)` resolves to `-1`.

</details>

## Core Coding Exercises

Implement each function cleanly with zero `.unwrap()` calls before opening the pro solution.

### 1. Tuple-Match FizzBuzz

Write `fn fizzbuzz(n: u32) -> String` using a single exhaustive `match` on `(n % 3, n % 5)`.

<details>
<summary>Solution</summary>

::code-wrapper{language="rust"}
```rust
pub fn fizzbuzz(n: u32) -> String {
    match (n % 3, n % 5) {
        (0, 0) => String::from("FizzBuzz"),
        (0, _) => String::from("Fizz"),
        (_, 0) => String::from("Buzz"),
        _ => n.to_string(),
    }
}
```
::

</details>

### 2. Zero-Allocation Unicode Palindrome

Write `fn is_palindrome(s: &str) -> bool` ignoring punctuation and ASCII case (`"A man, a plan, a canal: Panama"` → `true`) **without** allocating a `Vec<char>` or `String`! *(Hint: `DoubleEndedIterator` works from both ends simultaneously.)*

<details>
<summary>Solution</summary>

::code-wrapper{language="rust"}
```rust
pub fn is_palindrome(s: &str) -> bool {
    let clean = || s.chars().filter(|c| c.is_alphanumeric()).map(|c| c.to_ascii_lowercase());
    clean().eq(clean().rev()) // compares from both ends lazily with 0 heap allocations!
}
```
::

</details>

### 3. Deterministic Word Frequency

Count case-insensitive alphanumeric words in `text` and return `Vec<(String, usize)>` sorted by **descending count**, breaking ties **alphabetically**.

<details>
<summary>Solution</summary>

::code-wrapper{language="rust"}
```rust
use std::{cmp::Reverse, collections::HashMap};

pub fn word_freq(text: &str) -> Vec<(String, usize)> {
    let mut counts: HashMap<String, usize> = HashMap::new();
    for raw in text.split_whitespace() {
        let w = raw.trim_matches(|c: char| !c.is_alphanumeric()).to_lowercase();
        if !w.is_empty() { *counts.entry(w).or_default() += 1; }
    }
    let mut out: Vec<_> = counts.into_iter().collect();
    out.sort_unstable_by(|a, b| (Reverse(a.1), &a.0).cmp(&(Reverse(b.1), &b.0)));
    out
}
```
::

</details>

### 4. Overflow-Safe Fibonacci Iterator

Implement `Iterator<Item = u64>` for `struct Fib(u64, u64)` so it yields `0, 1, 1, 2, 3, ...` and cleanly stops (`None`) right after the largest `u64` Fibonacci number instead of panicking or wrapping!

<details>
<summary>Solution</summary>

::code-wrapper{language="rust"}
```rust
pub struct Fib(Option<(u64, u64)>);

impl Fib { pub const fn new() -> Self { Self(Some((0, 1))) } }

impl Iterator for Fib {
    type Item = u64;
    fn next(&mut self) -> Option<u64> {
        let (curr, next) = self.0?;
        self.0 = curr.checked_add(next).map(|sum| (next, sum));
        Some(curr)
    }
}
```
::

</details>

### 5. Balanced Delimiters (`()`, `[]`, `{}`)

Write `fn is_balanced(s: &str) -> bool` handling nested brackets, mismatched closers (`"(]"` → `false`), and unclosed openers (`"(("` → `false`).

<details>
<summary>Solution</summary>

::code-wrapper{language="rust"}
```rust
pub fn is_balanced(s: &str) -> bool {
    let mut expected = Vec::new();
    for ch in s.chars() {
        match ch {
            '(' => expected.push(')'),
            '[' => expected.push(']'),
            '{' => expected.push('}'),
            ')' | ']' | '}' if expected.pop() != Some(ch) => return false,
            _ => {}
        }
    }
    expected.is_empty()
}
```
::

</details>

### 6. Line-Aware Key-Value Parser

Parse `"host=db;port=5432"` into `HashMap<String, i32>`, returning `Err((row_idx, reason))` on the **first** malformed pair, bad integer, or duplicate key.

<details>
<summary>Solution</summary>

::code-wrapper{language="rust"}
```rust
use std::collections::HashMap;

pub fn parse_kv(raw: &str) -> Result<HashMap<String, i32>, (usize, &'static str)> {
    let mut map = HashMap::new();
    for (idx, pair) in raw.split(';').filter(|s| !s.trim().is_empty()).enumerate() {
        let (k, v) = pair.split_once('=').ok_or((idx, "missing '='"))?;
        let num: i32 = v.trim().parse().map_err(|_| (idx, "invalid i32"))?;
        if map.insert(k.trim().to_string(), num).is_some() {
            return Err((idx, "duplicate key"));
        }
    }
    Ok(map)
}
```
::

</details>

## Intermediate & Systems Challenges

| # | Challenge | Key Rust Concepts Practiced |
|---|---|---|
| **7** | **Const-Generic Matrix** (`Matrix<const R: usize, const C: usize>`) | Implement `transpose(self) -> Matrix<C, R>` and `std::ops::Add` so mismatched dimensions fail to compile (Chapter 29). |
| **8** | **Typestate TCP Session** (`Session<Closed>` → `Connected` → `TlsReady`) | Consume `self` on transitions so `.send_bytes()` does not even exist on unencrypted sessions (Chapter 30). |
| **9** | **Scoped Parallel Map-Reduce** | Split a 10M-element slice across `std::thread::scope` chunks without `Arc` or `.clone()`, then benchmark against `rayon` (Chapters 22 & 31). |
| **10** | **Bounded Worker Pool with Graceful Drain** | Fan out 1,000 jobs over `std::sync::mpsc::sync_channel(32)` to 4 workers and guarantee clean termination by dropping every `Sender` (Chapter 22). |

## Portfolio Projects (Beginner → Systems Pro)

1. **Crash-Safe CLI Task Manager (Beginner)** — Build `todo add/list/done` with `clap` + `serde_json`. Write atomically via temp-file + `std::fs::rename` so power loss mid-save never corrupts the JSON store.
2. **Streaming Multi-GB Log Profiler (Intermediate)** — Stream access logs with `BufRead::read_line` buffer reuse (zero per-line heap allocs), compute top-K endpoints via `BinaryHeap<Reverse<_>>`, and output latencies.
3. **Async Redis-Lite TCP Server (Intermediate)** — Build a `tokio` TCP server supporting `GET`, `SET px <ms>`, and `DEL` with `Arc<RwLock<HashMap<...>>>` sharded across 16 buckets, `CancellationToken` graceful shutdown, and per-client timeouts.
4. **Expression Compiler & Bytecode VM (Advanced)** — Lex and parse arithmetic + `let` bindings into an enum AST, compile to a compact stack-VM bytecode array, and fuzz the parser with `proptest` to prove zero panics on arbitrary byte inputs.
5. **C-ABI Plugin Library (Advanced)** — Export a safe Rust parser over a `cdylib` C header (`#[repr(C)]`, `#[unsafe(no_mangle)]`), catch unwinding panics at the boundary with `std::panic::catch_unwind`, and verify pointer safety under `cargo +nightly miri test`.

## 💡 Tips & Tricks

- **Workflow**: Keep `cargo clippy --all-targets` and `cargo test` wired to save/pre-commit; treat every Clippy suggestion on an exercise as a mini code review from a compiler engineer.
- **Testing**: Test five boundary inputs on every exercise: `""` (empty), `"a"` (1 item), multi-byte UTF-8 (`"🦀é"`), duplicate values, and `MIN`/`MAX` integer limits.
- **Performance**: After passing tests, check whether you allocated an intermediate `Vec` just to iterate over it once—if so, replace `.collect::<Vec<_>>().into_iter()` with a direct iterator adapter chain.
- **Reading Source**: Jump to standard library definitions in `rust-analyzer` (`Go to Definition` on `Vec::retain`, `Option::and_then`, or `str::split_once`)—`std` is remarkably readable Rust.

## ⚠️ Edge Cases & Gotchas

- **Test Flakiness**: Never assert `assert_eq!(format!("{hashmap:?}"), ...)` in exercise tests—`HashMap` randomizes key order on every run. Assert against `HashMap` equality directly or sort into a `Vec` first.
- **Windows Line Endings**: When testing CLI tools interactively on Windows, `read_line` appends `"\r\n"`, not `"\n"`. `.trim_end_matches(['\r', '\n'])` or `.trim()` handles both cleanly.
- **Channel Deadlocks**: If Challenge 10 hangs forever after processing all 1,000 jobs, you kept the original `tx` alive in `main` after cloning `tx.clone()` for workers—`rx.recv()` waits until **zero** senders exist!

## 🔍 Spot the Bug

Why does this single-line debug print refuse to compile (`error[E0502]`), even though `stack.last()` only reads and doesn't hold a variable across statements?

::code-wrapper{language="rust"}
```rust
fn main() {
    let mut stack = vec![10, 20, 30];
    println!("top={:?} popped={:?}", stack.last(), stack.pop());
}
```
::

<details>
<summary>Answer</summary>

`println!` expands to a macro expression that evaluates **all** format arguments left-to-right into temporaries (`match (&stack.last(), &stack.pop()) { ... }`) *before* formatting! While evaluating argument 1, `stack.last()` creates an `Option<&i32>` holding an **immutable borrow** of `stack` that stays alive until the end of `println!`—so argument 2 (`stack.pop()`, requiring `&mut stack`) collides with it (`cannot borrow stack as mutable because it is also borrowed as immutable`).

Copy the `i32` (`stack.last().copied()`) or bind `pop()` on the previous line first:

::code-wrapper{language="rust"}
```rust
fn main() {
    let mut stack = vec![10, 20, 30];
    let top = stack.last().copied(); // `Option<i32>` owns a copy—borrow of `stack` ends immediately!
    println!("top={top:?} popped={:?}", stack.pop());
}
```
::

</details>

## Where to Go Next

- [The Rust Standard Library Docs](https://doc.rust-lang.org/std/) — search every method on `Option`, `Result`, `Iterator`, and `slice`.
- [The Rust Reference](https://doc.rust-lang.org/reference/) & [The Rustonomicon](https://doc.rust-lang.org/nomicon/) — deep memory-model and `unsafe` soundness rules.
- [Tokio Tutorial](https://tokio.rs/tokio/tutorial) — production async networking patterns, framing, and backpressure.
- [Rustlings](https://github.com/rust-lang/rustlings) & [Exercism Rust Track](https://exercism.org/tracks/rust) — extra compiler-guided drills.
