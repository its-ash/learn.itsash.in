---
title: "09 — Slices"
description: "`&[T]`, `&str`, fat pointers."
section: "Intermediate"
tags: ["slices"]
---

# 09 — Slices

A **slice** is a zero-copy borrowed window into contiguous memory — like an array, `Vec`, or `String`. Under the hood, a pro pictures a slice as a two-word **fat pointer** (`ptr`, `len`) sitting on the stack: it never allocates or copies elements, yet the borrow checker freezes the backing buffer so your window can never dangle. Writing functions that accept `&[T]` and `&str` makes your APIs work seamlessly across heap vectors, stack arrays, and static literals.

**Practice goal** · Read the first complete Unicode scalar without slicing a partial byte sequence.

## Quick prediction

What happens here, and why?

::code-wrapper{language="rust"}
```rust
println!("{:?}", "é".get(0..1));
```
::

<details>
<summary>Check your reasoning</summary>

Prints `None`. In UTF-8, `"é"` takes two bytes (`[0xC3, 0xA9]`), so byte range `0..1` splits a code point in half. `.get()` returns `None` safely, whereas direct indexing (`&"é"[0..1]`) panics at runtime.

</details>

## Range Syntax & Bounds Checking

Range indexing creates a borrowed view (`&[T]`) using start-inclusive, end-exclusive bounds by default.

::code-wrapper{language="rust"}
```rust
let a = [10, 20, 30, 40, 50];
println!("{:?} {:?}", &a[1..3], &a[..2]);   // [20, 30] [10, 20]
println!("{:?} {:?}", &a[3..], &a[..=1]);   // [40, 50] [10, 20]
println!("{:?} {:?}", &a[..], &a[5..]);     // [10..50] [] (start == len is valid empty)
```
::

**❌ Naive** — Indexing with dynamic bounds panics if out of range or inverted (`start > end`):

::code-wrapper{language="rust"}
```rust
let a = [1, 2, 3];
let end = 5;
// let bad = &a[..end];  // PANIC: range end index 5 out of range for slice of length 3
// let rev = &a[2..1];   // PANIC: slice index starts at 2 but ends at 1
```
::

**✅ Pro** — Use `.get()` whenever indices come from external input or arithmetic:

::code-wrapper{language="rust"}
```rust
let a = [1, 2, 3];
println!("{:?} {:?}", a.get(..5), a.get(2..1)); // None None — zero panics
```
::

## `&[T]` — Universal Sequence Views

Because `Vec<T>` and `[T; N]` both coerce to `&[T]` via `Deref`, taking a slice parameter avoids forcing callers to heap-allocate a `Vec`.

::code-wrapper{language="rust"}
```rust
fn sum(values: &[i32]) -> i32 {
    values.iter().sum()
}

let (arr, v) = ([1, 2, 3], vec![4, 5, 6]);
println!("{} {} {}", sum(&arr), sum(&v[1..]), sum(&[])); // 6 11 0
```
::

Slices ship with high-level iteration and decomposition methods that eliminate manual index loops and off-by-one bugs:

::code-wrapper{language="rust"}
```rust
let a = [1, 2, 3, 4, 5];
println!("{:?} {:?}", a.first(), a.split_first()); // Some(1) Some((1, [2, 3, 4, 5]))
println!("{:?}", a.chunks(2).collect::<Vec<_>>()); // [[1, 2], [3, 4], [5]]
println!("{:?}", a.windows(3).collect::<Vec<_>>()); // [[1, 2, 3], [2, 3, 4], [3, 4, 5]]
println!("{}", a.windows(9).count());              // 0 — oversized window yields empty, no panic
```
::

### Mutable slices & disjoint splitting

A `&mut [T]` lets you mutate elements in place, sort, swap, or reverse a sub-window without reallocating:

::code-wrapper{language="rust"}
```rust
let mut v = vec![1, 2, 3, 4];
for x in &mut v[1..3] { *x *= 10; }
v.swap(0, 3);
println!("{v:?}"); // [4, 20, 30, 1]
```
::

The borrow checker rejects taking two `&mut` slices of the same buffer via indexing because it doesn't prove index disjointness. Use `split_at_mut` to safely divide a mutable buffer into two non-overlapping halves:

::code-wrapper{language="rust"}
```rust
let mut buf = [1, 2, 3, 4];
let (left, right) = buf.split_at_mut(2); // safe disjoint (&mut [1, 2], &mut [3, 4])
left[0] = 10;
right[0] = 30;
println!("{buf:?}"); // [10, 2, 30, 4]
```
::

## `&str` — UTF-8 String Slices

A `&str` is a fat pointer (`ptr`, `byte_len`) guaranteed at the type level to point to valid UTF-8 bytes. String literals (`"hi"`) are `&'static str` baked directly into the binary's read-only data segment.

::code-wrapper{language="rust"}
```rust
let s = String::from("hello world");
let (hello, world): (&str, &str) = (&s[..5], &s[6..]);
let lit: &'static str = "baked into rodata";
println!("{hello}-{world} ({lit})");
```
::

**❌ Naive** — String slice ranges index **bytes**, not characters. Slicing inside a multi-byte UTF-8 scalar panics immediately:

::code-wrapper{language="rust"}
```rust
let s = "héllo"; // 'h' is byte 0; 'é' spans bytes 1..3
// let bad = &s[0..2]; // PANIC: byte index 2 is not a char boundary
```
::

**✅ Pro** — Use `.get()` for untrusted byte offsets, or `char_indices()` to slice cleanly on scalar boundaries without allocating:

::code-wrapper{language="rust"}
```rust
let s = "héllo";
let end = s.char_indices().nth(2).map_or(s.len(), |(i, _)| i);
println!("{} {:?}", &s[..end], s.get(0..2)); // hé None
```
::

## How Slices Prevent Iterator & Index Invalidation

If `first_word` returned a raw byte index (`usize`), clearing the string afterward would silently leave you with a stale index. Returning `&str` ties the slice's lifetime to the source buffer:

::code-wrapper{language="rust"}
```rust
fn first_word(s: &str) -> &str {
    s.split_whitespace().next().unwrap_or("")
}

let mut s = String::from("hello world");
let w = first_word(&s);
// s.clear();       // error[E0502]: cannot borrow `s` as mutable while `w` is alive
println!("{w}");    // hello
s.clear();          // OK — `w` is no longer used after println!
```
::

Watch the subtle difference between `split(' ')` and `split_whitespace()` on repeated delimiters:

::code-wrapper{language="rust"}
```rust
println!("{:?}", "a,,b".split(',').collect::<Vec<_>>());          // ["a", "", "b"]
println!("{:?}", "  a  b ".split_whitespace().collect::<Vec<_>>()); // ["a", "b"]
```
::

## 💡 Tips & Tricks

- **Idiom**: Accept `&[T]` and `&str` in function parameters instead of `&Vec<T>` or `&String` so callers can pass arrays, sub-slices, literals, or vectors without cloning.
- **Safety**: Reach for `.get(i)` and `.get(a..b)` whenever indices are computed or untrusted — they return `Option` instead of crashing the thread.
- **Idiom**: Replace manual `for i in 0..v.len() - 1` loops with `.windows(2)` or `.chunks_exact(n)` to eliminate bounds checks and off-by-one bugs.
- **Performance**: Slice pattern matching (`if let [first, rest @ ..] = slice`) compiles down to a single length check and pointer offset.
- **Debug**: A runtime panic saying `"byte index N is not a char boundary"` always means byte-based slicing hit the middle of a 2-, 3-, or 4-byte UTF-8 character.

## ⚠️ Edge Cases & Gotchas

- **Underflow**: Writing `&v[v.len() - 3..]` panics (or wraps in release mode and panics on bounds) whenever `v.len() < 3`. Always use `v.len().saturating_sub(3)`.
- **Boundary quirk**: `&a[a.len()..]` is completely valid and returns an empty slice `&[]`, whereas `&a[a.len() + 1..]` panics.
- **Reversed ranges**: `&a[3..1]` panics at runtime — Rust ranges never auto-reverse or clamp to empty.
- **Trailing & consecutive delimiters**: `"a,b,".split(',')` yields `["a", "b", ""]` (three items); use `split_terminator(',')` if trailing delimiters shouldn't produce a trailing `""`.
- **Oversized windows vs chunks**: `[1, 2].windows(5)` yields `0` items safely, while `chunks(0)` or `windows(0)` panics immediately because step size cannot be zero.

## 🔍 Spot the Bug

Why does this helper crash on short inputs, and how do you fix it cleanly?

::code-wrapper{language="rust"}
```rust
fn tail_three(data: &[i32]) -> &[i32] {
    &data[data.len() - 3..]
}

fn main() {
    println!("{:?}", tail_three(&[10, 20]));
}
```
::

<details>
<summary>Answer</summary>

`data.len()` is a `usize` (`2`), so `2 - 3` underflows! In debug builds it panics with `attempt to subtract with overflow`; in release builds it wraps to `usize::MAX` and panics on the slice bounds check.

Use `saturating_sub` so inputs shorter than 3 clamp cleanly to index `0`:

::code-wrapper{language="rust"}
```rust
fn tail_three(data: &[i32]) -> &[i32] {
    &data[data.len().saturating_sub(3)..]
}
```
::

</details>
