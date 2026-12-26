---
title: "08 — References & Borrowing"
description: "`&T`/`&mut T`, NLL, borrow rules."
section: "Ownership & Borrowing"
tags: ["references", "borrowing"]
---

# 08 — References & Borrowing

Borrowing lets functions and data structures read or mutate memory without taking ownership or copying heap buffers. Under the hood, the borrow checker enforces a compile-time **Readers-Writer Lock (aliasing XOR mutability)**: at any point in execution, a piece of memory can have **any number of shared readers (`&T`) OR a single exclusive writer (`&mut T`)**, never both at once, and no reference may outlive its owner. This single rule eradicates iterator invalidation, dangling pointers, and multithreaded data races at zero runtime cost — and even lets LLVM optimize `&T` aggressively knowing its bytes cannot change behind your back.

**Practice goal** · Navigate Non-Lexical Lifetimes (NLL), prevent reallocation aliasing bugs, and split mutable borrows cleanly across struct fields and slices.

## Quick prediction

Does this compile, and what happens if you move `println!("{r}");` down to the very end after `s.clear()`?

::code-wrapper{language="rust"}
```rust
let mut s = String::from("x");
let r = &s;
println!("{r}");
s.clear();
```
::

<details>
<summary>Check your reasoning</summary>

Compiles cleanly as written! Thanks to **Non-Lexical Lifetimes (NLL)**, a borrow ends at its **last actual use** (`println!("{r}");`), not at the closing `}` of the block — freeing `s` to be mutably borrowed by `s.clear()`. Moving `println!("{r}");` below `s.clear()` extends `r`'s lifetime across `s.clear()`, triggering `error[E0502]: cannot borrow s as mutable because it is also borrowed as immutable`.

</details>

## Shared (`&T`) vs Exclusive Mutable (`&mut T`) References

Shared borrows `&T` allow unlimited concurrent readers; `&mut T` grants **exclusive** write access (and requires the underlying variable binding to be declared `let mut`):

::code-wrapper{language="rust"}
```rust
fn append_bang(s: &mut String) {
    s.push('!');
}

fn main() {
    let mut msg = String::from("rust");
    let (r1, r2) = (&msg, &msg); // multiple `&T` readers OK
    println!("{r1} {r2}");       // readers finish here (NLL)!

    append_bang(&mut msg);       // exclusive `&mut T` writer OK now
    println!("{msg}");           // rust!
}
```
::

When mutating a primitive or replacing an entire value behind `&mut T`, dereference the pointer with `*`:

::code-wrapper{language="rust"}
```rust
fn bump(counter: &mut u32) {
    *counter += 1; // `*` writes through the pointer to the target `u32`
}
```
::

## Why Aliasing + Mutation Is a Real Memory Crash (Not Pedantry)

Look at a bug that routinely crashes C++ programs in production: holding a reference to `v[0]` while pushing onto `v`:

::code-wrapper{language="rust"}
```rust
fn main() {
    let mut v = vec![10, 20, 30];
    let first = &v[0]; // borrows `v` immutably
    // v.push(40);     // error[E0502]! `push` may reallocate `v` to a brand-new heap address,
    println!("{first}"); // leaving `first` pointing at freed memory!
}
```
::

** Subtle twist (Two-Phase Borrows)**: Why does `v.push(v.len())` compile, whereas `let r = &v[0]; v.push(*r);` fails? Because in `v.push(v.len())`, Rust reserves the mutable borrow of `v` in two phases — allowing `v.len()` to finish reading and return an owned `usize` **before** `push` activates exclusive mutation!

::code-wrapper{language="rust"}
```rust
fn main() {
    let mut v = vec![10, 20];
    v.push(v.len()); // OK: `v.len()` finishes producing `2` before `push` mutates `v`
    println!("{v:?}"); // [10, 20, 2]
}
```
::

## Disjoint Field Borrows vs Slice Splitting & Method Traps

The compiler understands that **distinct struct fields** occupy non-overlapping memory, so you can hold `&mut` to two fields simultaneously:

::code-wrapper{language="rust"}
```rust
struct Engine { cache: Vec<u8>, hits: u64 }

fn main() {
    let mut eng = Engine { cache: vec![1], hits: 0 };
    let c = &mut eng.cache;
    let h = &mut eng.hits; // OK! Compiler sees `eng.cache` and `eng.hits` don't overlap
    c.push(2);
    *h += 1;
}
```
::

However, two boundaries stop automatic borrow splitting:

1. **Getter methods (`&mut self`) lock the entire struct**: Calling `let c = eng.cache_mut();` borrows **all of `eng`** for as long as `c` lives, blocking access to `eng.hits` because the signature `fn cache_mut(&mut self) -> &mut Vec<u8>` hides which fields were touched.
2. **Slice indexing (`&mut v[0]` and `&mut v[1]`)**: The compiler doesn't prove runtime indices `i != j`. Use `split_at_mut` (or `get_disjoint_mut` in modern Rust) instead:

::code-wrapper{language="rust"}
```rust
fn main() {
    let mut buf = [1, 2, 3, 4];
    let (head, tail) = buf.split_at_mut(2); // proves non-overlapping sub-slices!
    head[0] += 10;
    tail[0] += 20;
    println!("{buf:?}"); // [11, 2, 23, 4]
}
```
::

## Deref Coercion: Always Accept `&str` and `&[T]`

Thanks to `Deref` coercion, `&String` automatically coerces to `&str`, and `&Vec<T>` (or `&[T; N]`) automatically coerces to `&[T]`. Writing parameters with `&str` and `&[T]` makes your API strictly more flexible at zero cost:

::code-wrapper{language="rust"}
```rust
fn sum_all(xs: &[i32]) -> i32 { xs.iter().sum() }

fn main() {
    let vec = vec![1, 2, 3];
    println!("{} {}", sum_all(&vec), sum_all(&[4, 5])); // works for Vec AND arrays/slices!
}
```
::

## No Dangling References Ever

Returning a reference to a local variable fails at compile time because the stack frame is destroyed on return — return the **owned value** instead (moves only copy the 24-byte stack header):

::code-wrapper{language="rust"}
```rust
// fn bad() -> &String { let s = String::from("hi"); &s } // error[E0106] / `s` dropped at `}`!
fn good() -> String {
    String::from("hi") // moves 24-byte header to caller cleanly
}
```
::

## 💡 Tips & Tricks

- **Architecture**: When `&mut self` helper methods fight with borrows of sibling fields, pass only the specific fields into an associated function (`Self::flush_cache(&mut self.cache, &self.config)`) or borrow fields directly inside the method.
- **Idiom**: Copy tiny `Copy` values out (`let first = v[0];`) *before* mutating `v` rather than holding `let first = &v[0];` across mutations.
- **Modern Stdlib**: To mutably borrow arbitrary distinct indices of a slice like `0` and `3`, use `slice.get_disjoint_mut([0, 3])` (stabilized in Rust 1.86) instead of chaining `split_at_mut`.
- **Debug**: When `rustc` reports `cannot borrow x as mutable`, read the **last note** (`immutable borrow later used here`) first — moving or finishing that later read is almost always the real fix.

## ⚠️ Edge Cases & Gotchas

- **Getter Lockout**: Returning `&mut Field` from `fn field_mut(&mut self)` locks **every** field on `self` until the returned reference is dropped.
- **Reborrowing vs Moving `&mut T`**: Passing `r: &mut String` into `helper(r)` performs an implicit **reborrow** (`helper(&mut *r)`), freezing `r` only during the call so `r` stays usable afterward!
- **Temporary Lifetime Drop**: `let r = &String::from("tmp").to_uppercase();` fails (`temporary value dropped while borrowed`) unless bound (`let tmp = ...; let r = &tmp;`) because the intermediate `String` drops at the semicolon.
- **`RefCell` Moves Checks to Runtime**: Never reach for `RefCell` just to dodge a normal borrow error unless you genuinely need shared interior mutability — `RefCell` turns compile-time `E0502` errors into runtime panics!

## 🔍 Spot the Bug

Why does this three-line operation reject compilation, and how do you fix it cleanly in two lines without cloning `names`?

::code-wrapper{language="rust"}
```rust
fn main() {
    let mut names = vec![String::from("ada")];
    let first = &names[0];
    names.push(first.to_uppercase());
}
```
::

<details>
<summary>Answer</summary>

`let first = &names[0];` holds an active shared borrow `&names` across `names.push(...)`, which tries to take `&mut names` before evaluating/consuming `first` (`error[E0502]`).

Fix: compute the owned `String` (`to_uppercase()` allocates the new uppercase string anyway) **before** calling `push`, so the temporary borrow of `names[0]` ends on line 3:

::code-wrapper{language="rust"}
```rust
fn main() {
    let mut names = vec![String::from("ada")];
    let upper = names[0].to_uppercase(); // borrow starts and ends right on this line!
    names.push(upper);
    println!("{names:?}");               // ["ada", "ADA"]
}
```
::

</details>
