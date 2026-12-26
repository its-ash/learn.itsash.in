---
title: "19 — Smart Pointers"
description: "`Box`/`Rc`/`Cell`/`RefCell`/`Weak`, cycles."
section: "Intermediate"
tags: ["smart", "pointers"]
---

# 19 — Smart Pointers

Stack values have one owner and die at the closing brace—great for speed, too rigid for recursive trees, graphs, or shared caches. Smart pointers are small structs implementing `Deref` (act like a reference) and `Drop` (clean up automatically) to give you heap allocation, shared reference counting, or interior mutability. Under the hood, they are explicit 1-to-3-word stack handles managing a heap control block without a tracing garbage collector.

**Practice goal** · Observe the reference count after dropping a clone.

## Quick prediction

What happens here, and why?

::code-wrapper{language="rust"}
```rust
let x = std::rc::Rc::new(1); let y = x.clone(); println!("{}", std::rc::Rc::strong_count(&y));
```
::

<details>
<summary>Check your reasoning</summary>

Prints `2`. Cloning an `Rc` does not copy the `1` on the heap—it copies the pointer and bumps the shared strong reference count to `2`.

</details>

## Choosing the Right Smart Pointer

| Type | Ownership | Mutability | Thread-Safe? |
|---|---|---|---|
| `Box<T>` | Single owner | Via `mut Box<T>` | Yes (if `T: Send`) |
| `Rc<T>` | Shared (ref-counted) | Immutable `&T` only | No (non-atomic count) |
| `Arc<T>` | Shared (atomic count) | Immutable `&T` only | Yes (`T: Send + Sync`) |
| `Cell<T>` | Single (wrap in `Rc`) | Copy/move in & out via `&self` | No |
| `RefCell<T>` | Single (wrap in `Rc`) | Runtime-checked `&` / `&mut` | No |
| `Weak<T>` | Non-owning observer | Must `.upgrade()` first | Matches `Rc` or `Arc` |

## `Box<T>` — Single Heap Owner

`Box<T>` puts `T` on the heap while leaving a single `usize` pointer on the stack—essential for recursive types, `Box<dyn Trait>`, or keeping huge arrays off tiny thread stacks:

::code-wrapper{language="rust"}
```rust
let b = Box::new([0u8; 4096]);
println!("stack ptr = {} bytes, first = {}", size_of_val(&b), b[0]); // 8, 0
```
::

## `Rc<T>` — Shared Single-Thread Ownership

`Rc<T>` frees its heap allocation only when the last strong handle drops:

::code-wrapper{language="rust"}
```rust
use std::rc::Rc;

let a = Rc::new(String::from("shared"));
let b = Rc::clone(&a);                // cheap pointer copy + count++
println!("{}", Rc::strong_count(&a)); // 2
drop(b);
println!("{}", Rc::strong_count(&a)); // 1
```
::

Because multiple owners exist simultaneously, `Rc<T>` only hands out shared `&T` references (unless `Rc::get_mut` sees `strong_count == 1`), and the compiler rejects sending `Rc` across threads (`!Send`).

## `Cell<T>` and `RefCell<T>` — Interior Mutability

When a trait signature or shared graph only gives you `&self`, interior mutability lets you mutate safely.

For `Copy` types (counters, flags), `Cell<T>` swaps values directly with **zero** runtime borrow checks or panics:

::code-wrapper{language="rust"}
```rust
use std::cell::Cell;

let hits = Cell::new(0u32);
hits.set(hits.get() + 1);
assert_eq!(hits.get(), 1);
```
::

For non-`Copy` types (`Vec`, `String`, structs), `RefCell<T>` moves Rust's borrow checker from **compile time** to **runtime** using a borrow counter:

::code-wrapper{language="rust"}
```rust
use std::{cell::RefCell, rc::Rc};

let shared = Rc::new(RefCell::new(vec![1]));
let alias = Rc::clone(&shared);
alias.borrow_mut().push(2);
assert_eq!(*shared.borrow(), [1, 2]);
```
::

### The `RefCell` Runtime Panic Trap

**❌ Naive**: Holding a `Ref` guard alive in a variable while asking for `borrow_mut()` panics at runtime (`RefCell already borrowed`):

::code-wrapper{language="rust"}
```rust
let cell = std::cell::RefCell::new(vec![1, 2]);
let guard = cell.borrow();
assert!(cell.try_borrow_mut().is_err()); // borrow_mut() would PANIC here!
drop(guard);
```
::

**✅ Pro**: Extract what you need so temporary borrows drop before the semicolon, or use `try_borrow_mut()` when re-entrancy is possible:

::code-wrapper{language="rust"}
```rust
let cell = std::cell::RefCell::new(vec![1, 2]);
let len = cell.borrow().len(); // temporary Ref guard drops at `;`
cell.borrow_mut().push(len as i32);
```
::

## `Weak<T>` — Breaking Reference Cycles

If node `A` holds an `Rc` to `B` and `B` holds an `Rc` to `A`, neither `strong_count` ever reaches `0`, silently leaking memory. Parent-to-child links own (`Rc`), while child-to-parent back-links observe without owning (`Weak`):

::code-wrapper{language="rust"}
```rust
use std::{cell::RefCell, rc::{Rc, Weak}};

struct Node {
    name: &'static str,
    parent: RefCell<Weak<Node>>,
    children: RefCell<Vec<Rc<Node>>>,
}
```
::

Create a `Weak` via `Rc::downgrade(&rc)` and read it safely via `.upgrade()`, which returns `Option<Rc<T>>` (`None` once the target is dropped):

::code-wrapper{language="rust"}
```rust
let weak = {
    let temp = Rc::new("ephemeral");
    let w = Rc::downgrade(&temp);
    assert_eq!(w.upgrade().as_deref(), Some(&"ephemeral"));
    w
}; // `temp` drops here (strong_count == 0)
assert!(weak.upgrade().is_none());
```
::

## 💡 Tips & Tricks

- **Idiom**: Write `Rc::clone(&x)` (and `Arc::clone(&x)`) instead of `x.clone()` so code reviewers immediately see an $O(1)$ ref-count bump rather than a deep heap copy.
- **Performance**: Prefer `Cell<T>` over `RefCell<T>` for integers, booleans, and small `Copy` types—`Cell` has zero borrow-flag overhead and can never panic.
- **Safety**: Keep `RefCell::borrow()` and `borrow_mut()` guards scoped to a single statement or `{ ... }` block, especially before calling callbacks.
- **Idiom**: Use `Cow<'a, str>` (Clone-on-Write smart pointer) when a function usually borrows `&str` and only allocates a `String` on rare edits.

## ⚠️ Edge Cases & Gotchas

- **Runtime borrow panics**: Calling a helper method on `&self` while holding `self.field.borrow_mut()` panics if that helper also borrows `self.field`.
- **Silent cycle leaks**: Leaking memory via an `Rc` cycle is memory-safe in Rust (no dangling pointers), so the compiler will **not** stop you—design ownership as a DAG and use `Weak` for back-edges.
- **`Rc` across threads**: `Rc` uses plain integer increments; passing it to `thread::spawn` fails to compile. Swap `Rc<RefCell<T>>` for `Arc<Mutex<T>>` across threads.
- **Deep vs shallow clone**: `Rc::clone(&rc)` clones the pointer; `(*rc).clone()` (or `rc.as_ref().clone()`) deep-clones the inner `T`.

## 🔍 Spot the Bug

Why does `b.deposit(50)` compile cleanly and then crash at runtime?

::code-wrapper{language="rust"}
```rust
use std::cell::RefCell;

struct Bank { balance: RefCell<i64> }

impl Bank {
    fn deposit(&self, amount: i64) {
        let current = self.balance.borrow();
        *self.balance.borrow_mut() = *current + amount;
    }
}
```
::

<details>
<summary>Answer</summary>

`current` holds an active `Ref<i64>` shared guard until the end of `deposit()`. Calling `self.balance.borrow_mut()` on the very next line violates exclusive mutability at runtime and panics with `RefCell already borrowed`.

Mutate directly through a single `RefMut` guard (or use `Cell<i64>` since `i64: Copy`):

::code-wrapper{language="rust"}
```rust
fn deposit(&self, amount: i64) {
    *self.balance.borrow_mut() += amount;
}
```
::

</details>
