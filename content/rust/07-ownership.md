---
title: "07 — Ownership"
description: "Move semantics, `Drop`, `Copy`."
section: "Ownership & Borrowing"
tags: ["ownership"]
---

# 07 — Ownership

Ownership is Rust's core breakthrough: it achieves deterministic, zero-pause memory management without a garbage collector and without manual `free()` bugs. Picture a `String` or `Vec<T>` in memory as a tiny **24-byte stack header** (`ptr`, `len`, `capacity`) pointing to an owned **heap buffer**. Rust enforces three compile-time laws: every value has **one owner**, transferring that value **moves** the 24-byte header and invalidates the old variable (preventing double-free), and when the single owner exits scope, Rust inserts `Drop` automatically.

**Practice goal** · Distinguish `Copy`, move, and `.clone()` in memory, extract values safely from structs and collections, and predict exact `Drop` timing.

## Quick prediction

What happens if you try to print `a` on the next line, and what actually got copied in RAM during `let b = a;`?

::code-wrapper{language="rust"}
```rust
let a = String::from("id");
let b = a;
```
::

<details>
<summary>Check your reasoning</summary>

Using `a` afterward fails to compile (`error[E0382]: borrow of moved value: a`). At runtime, `let b = a;` copied **only the 24-byte stack header** (`ptr`, `len`, `cap`) into `b` — zero heap allocation occurred! Marking `a` invalid at compile time guarantees only `b` frees the heap buffer at the end of scope.

</details>

## Stack `Copy` vs Heap Move

Types whose entire representation lives in fixed stack bytes with no cleanup hook can implement `Copy` (integers, floats, `bool`, `char`, shared references `&T`, and tuples/arrays of `Copy` types). Assigning a `Copy` type duplicates its stack bits so both bindings stay valid; assigning a non-`Copy` type (`String`, `Vec`, `Box`, `File`) **moves** ownership:

::code-wrapper{language="rust"}
```rust
fn main() {
    let x = 42;
    let y = x; // i32 is Copy -> both x and y are valid
    println!("{x} {y}");

    let s1 = String::from("heap");
    let s2 = s1; // String is NOT Copy -> ownership moves to s2
    // println!("{s1}"); // error[E0382]: borrow of moved value: `s1`
    println!("{s2}");
}
```
::

**Tricky**: Custom structs are **never `Copy` automatically**, even if every single field is an `i32`! Keeping `Copy` opt-in prevents accidentally committing your API's future versions to remain cheaply bitwise-copyable:

::code-wrapper{language="rust"}
```rust
#[derive(Debug, Clone, Copy)] // explicit opt-in required!
struct Point { x: i32, y: i32 }

fn main() {
    let p1 = Point { x: 1, y: 2 };
    let p2 = p1; // copied cleanly because we derived `Copy`
    println!("{p1:?} {p2:?}");
}
```
::

## Moves Across Functions, Loops & `.clone()`

Passing a non-`Copy` value to `fn consume(s: String)` moves it into the callee, where it drops when `consume` returns. Moving an outer variable inside a loop body fails because iteration 2 would use a value already moved in iteration 1!

**❌ Naive**: Cloning a `String` on every loop iteration just to satisfy a function that only reads it. `.clone()` allocates fresh heap memory and copies every byte ($O(n)$):

::code-wrapper{language="rust"}
```rust
fn log_tag(tag: String) { println!("{tag}"); }

fn main() {
    let tag = String::from("prod-eu");
    for _ in 0..3 {
        log_tag(tag.clone()); // allocates and frees on EVERY pass!
    }
}
```
::

**✅ Pro**: Pass a lean `&str` borrow when the callee doesn't need to keep ownership (zero heap allocations):

::code-wrapper{language="rust"}
```rust
fn log_tag(tag: &str) { println!("{tag}"); }

fn main() {
    let tag = String::from("prod-eu");
    for _ in 0..3 {
        log_tag(&tag); // zero allocations; `tag` stays owned by `main`
    }
}
```
::

## Moving Out of Collections, `Option` & Structs

You **cannot** move an element out of `v[0]` by indexing (`let s = v[0];` fails with `E0507`), because doing so would leave an uninitialized hole inside `Vec`! Instead, borrow (`&v[0]`), remove (`v.swap_remove(0)` / `v.pop()`), or swap in a default value with `std::mem::take`:

::code-wrapper{language="rust"}
```rust
fn main() {
    let mut names = vec![String::from("Ada"), String::from("Grace")];
    let taken = std::mem::take(&mut names[0]); // moves "Ada" out, leaves "" (String::default) in slot 0!
    let last = names.pop();                    // moves Some("Grace") out cleanly
    println!("taken={taken}, left={names:?}, last={last:?}");
}
```
::

With structs, Rust tracks **partial moves** per field: moving `user.email` out invalidates `user` *as a whole* and `user.email`, while leaving `user.id` and other untouched fields completely usable!

::code-wrapper{language="rust"}
```rust
struct User { id: u64, email: String }

fn main() {
    let u = User { id: 7, email: String::from("a@b.io") };
    let mail = u.email;          // partial move of `u.email` only
    println!("{} {mail}", u.id); // `u.id` still works! (`u` as a whole cannot be passed now)
}
```
::

## Deterministic `Drop` Order & Reassignment

Local variables drop in **reverse declaration order** (last created, first dropped), while struct fields drop in **declaration order** (top to bottom). Also remember: reassigning a `mut` variable (`slot = new_val;`) **immediately drops the old value** sitting in `slot`!

::code-wrapper{language="rust"}
```rust
struct Guard(&'static str);
impl Drop for Guard {
    fn drop(&mut self) { println!("drop {}", self.0); }
}

fn main() {
    let mut g = Guard("old");
    g = Guard("new"); // "old" is dropped RIGHT HERE before assignment finishes!
    println!("after assign");
} // "new" drops here
```
::

## 💡 Tips & Tricks

- **Performance**: Reach for `std::mem::take(&mut x)` (replaces `x` with `T::default()`) or `std::mem::replace(&mut x, new_val)` to extract owned fields from `&mut self` without cloning!
- **Performance**: An empty `String::new()` or `Vec::new()` performs **zero heap allocations** (capacity is `0`, pointer is dangling non-null) — making `std::mem::take` on strings and vectors virtually free.
- **Idiom**: Use `opt.take()` on an `Option<T>` to move the `Some(val)` out while leaving `None` behind in place.
- **Safety**: Call `drop(lock_guard)` (which is just `pub fn drop<T>(_x: T) {}` in the prelude!) to release locks, sockets, or large buffers early before slow I/O.

## ⚠️ Edge Cases & Gotchas

- **Pattern Matching Moves**: `if let Some(s) = opt` **moves** `s` out of `opt`, rendering `opt` unusable afterward! Write `if let Some(s) = &opt` (or `opt.as_ref()`) when you only want to inspect it.
- **`&mut T` is NOT `Copy`**: Shared references `&T` implement `Copy`, so you can duplicate pointers freely, whereas mutable references `&mut T` **move** (or reborrow) so two active mutable aliases can never coexist.
- **Calling `.drop()` Directly**: `x.drop()` is a compile error (`E0040`) to prevent double-dropping when `x` exits scope — always pass by value to `drop(x)`.
- **`panic = "abort"`**: Standard unwinding runs `Drop` destructors up the call stack on panic, but setting `panic = "abort"` in `Cargo.toml` (or calling `std::process::exit`) terminates the OS process immediately **without running `Drop`**.

## 🧠 Quick Quiz

Which single `println!` line in this program fails to compile, and why do the other two succeed?

::code-wrapper{language="rust"}
```rust
fn main() {
    let arr = [10, 20, 30];
    let arr2 = arr;
    println!("{arr:?} {arr2:?}"); // Line A

    let vec1 = vec![10, 20, 30];
    let vec2 = vec1;
    println!("{vec1:?} {vec2:?}"); // Line B

    let lit = "hello";
    let lit2 = lit;
    println!("{lit} {lit2}"); // Line C
}
```
::

<details>
<summary>Answer</summary>

Only **Line B** fails (`error[E0382]: borrow of moved value: vec1`).

- **Line A succeeds** because `[i32; 3]` is a fixed-size stack array of `Copy` elements, so `[i32; 3]` is itself `Copy`.
- **Line B fails** because `Vec<i32>` owns a heap allocation and does **not** implement `Copy` — `let vec2 = vec1;` moved ownership to `vec2`.
- **Line C succeeds** because string literals have type `&'static str` (a shared reference), and **every `&T` is `Copy`**.

</details>
