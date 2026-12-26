---
title: "25 — Unsafe Rust"
description: "Raw pointers, safe wrappers, soundness, `Miri`."
section: "Advanced"
tags: ["unsafe", "rust"]
---

# 25 — Unsafe Rust

Operating systems, memory allocators, SIMD kernels, and `Vec<T>` itself require low-level pointer operations whose safety depends on runtime math the borrow checker cannot prove statically. `unsafe` is not an escape hatch that turns off Rust's rules—it is a surgical contract where *you* verify invariants the compiler cannot see, and wrap them behind a 100% safe public API. Under the hood, violating an `unsafe` invariant causes **Undefined Behavior (UB)**: LLVM assumes UB never happens and may silently delete branches, corrupt memory, or miscompile your binary under `--release`.

**Practice goal** · Handle an index exactly equal to the slice length.

## Quick prediction

What happens here, and why?

::code-wrapper{language="rust"}
```rust
println!("{:?}", [1, 2].get(2));
```
::

<details>
<summary>Check your reasoning</summary>

Prints `None`. Index `2` is one past the end of a 2-element array (`0` and `1`). Checked `.get()` handles the boundary cleanly, whereas `get_unchecked(2)` would silently read out-of-bounds stack memory (**Undefined Behavior**, not a panic!).

</details>

## The Only Five Superpowers `unsafe` Unlocks

`unsafe` does **not** disable the borrow checker on `&T` / `&mut T`, lifetimes, or type checking. It unlocks strictly five operations:

| Superpower | Primary Use Case | Core Invariant You Must Uphold |
|---|---|---|
| Dereference `*const T` / `*mut T` | Custom data structures, FFI | Non-null, aligned, initialized, valid lifetime, no `&mut` aliasing |
| Call `unsafe fn` | `get_unchecked`, `from_raw_parts`, C FFI | Every precondition in the callee's `# Safety` docs |
| Implement `unsafe trait` | `Send`, `Sync`, `GlobalAlloc` | Thread-safety or allocator contracts hold for all safe callers |
| Access `static mut` | Legacy globals (prefer `Atomic*` / `Mutex`) | Zero concurrent reads/writes or shared aliasing references |
| Read `union` fields | C ABI tagged/untagged unions | Active bit pattern is valid for the read field's type |

## Raw Pointers (`*const T` and `*mut T`)

Creating raw pointers is completely **safe**; only **dereferencing** them requires `unsafe`:

::code-wrapper{language="rust"}
```rust
let mut x = 10_i32;
let r_const: *const i32 = &raw const x; // safe: no dereference yet
let r_mut: *mut i32 = &raw mut x;       // safe: raw pointers may alias!

// SAFETY: `x` is alive, aligned, and no active `&x`/`&mut x` references coexist.
unsafe {
    *r_mut += 5;
    assert_eq!(*r_const, 15);
}
```
::

Meanwhile, normal Rust references inside an `unsafe` block are **still** strictly borrow-checked:

::code-wrapper{language="rust"}
```rust
let mut x = 5;
unsafe {
    let a = &mut x;
    // let b = &mut x; // ❌ STILL E0499! `unsafe` never disables `&mut` rules.
    *a += 1;
}
```
::

## Soundness: Building a Safe Wrapper

A safe function is **sound** if *no possible input* from safe code can ever trigger UB. Notice how `split_at_mut` validates `mid <= len` **before** entering `unsafe`:

::code-wrapper{language="rust"}
```rust
pub fn split_at_mut(slice: &mut [i32], mid: usize) -> (&mut [i32], &mut [i32]) {
    let len = slice.len();
    assert!(mid <= len, "mid > len"); // runtime check enforces soundness!
    let ptr = slice.as_mut_ptr();
    // SAFETY: `mid <= len` guarantees both ranges are in-bounds and disjoint.
    unsafe {
        (std::slice::from_raw_parts_mut(ptr, mid),
         std::slice::from_raw_parts_mut(ptr.add(mid), len - mid))
    }
}
```
::

Without `assert!(mid <= len)`, a safe caller passing `mid = 999` would manufacture an out-of-bounds slice without ever typing `unsafe`—making `split_at_mut` **unsound**.

## `unsafe fn` in Edition 2024

In Rust Edition 2024 (`unsafe_op_in_unsafe_fn`), writing `unsafe fn` declares that **callers** have preconditions to uphold, while the function body itself stays checked—requiring an explicit inner `unsafe { ... }` block on the exact dangerous line:

::code-wrapper{language="rust"}
```rust
/// # Safety
/// `p` must be non-null, aligned, and point to an initialized `i32`.
pub unsafe fn read_int(p: *const i32) -> i32 {
    // SAFETY: caller upholds `read_int` preconditions.
    unsafe { *p }
}
```
::

## Avoid `transmute` and `static mut`

**❌ Naive**: Using `std::mem::transmute` for bit casts or `static mut` for global counters invites instant UB (`transmute::<u8, bool>(2)` is immediate UB; `static mut` makes creating `&` UB under `static_mut_refs`).

**✅ Pro**: Use safe stdlib conversions (`f32::to_bits`, `u32::from_le_bytes`, `ptr.cast::<U>()`) and `AtomicUsize` / `LazyLock<Mutex<T>>`:

::code-wrapper{language="rust"}
```rust
assert_eq!(1.0_f32.to_bits(), 0x3f80_0000); // 100% safe replacement for transmute!
```
::

## 💡 Tips & Tricks

- **Debug**: Run `cargo +nightly miri test` on every crate containing `unsafe`—**Miri** interprets MIR and catches out-of-bounds pointer arithmetic, use-after-free, uninitialized reads, and Stacked/Tree Borrows aliasing UB red-handed.
- **Idiom**: Precede every `unsafe { ... }` block with a `// SAFETY:` comment proving why each precondition holds, and document every `unsafe fn` with a `/// # Safety` section.
- **Safety**: Add `#![forbid(unsafe_code)]` (or `[workspace.lints.rust] unsafe_code = "deny"`) to business-logic crates that have no reason to touch raw memory.
- **Idiom**: Use `std::mem::MaybeUninit<T>` instead of `mem::zeroed()` when initializing buffers—zero bytes are instant UB for references (`&T`), `NonNull<T>`, and `Box<T>`!

## ⚠️ Edge Cases & Gotchas

- **Aliasing `&mut T` is instant UB**: Even if you never write through them, merely *constructing* two live `&mut T` (or `&T` + `&mut T`) to the same address simultaneously violates LLVM `noalias` and triggers UB.
- **"It passed my tests"**: UB is a time bomb, not a deterministic crash—code that appears to work in `cargo test` routinely miscompiles under `-O3` (`--release`) or the next `rustc` upgrade.
- **`slice::from_raw_parts` with `len == 0`**: Even for an empty slice (`len == 0`), passing `std::ptr::null()` is **UB**! Empty raw slice pointers must still be non-null and aligned (`NonNull::dangling().as_ptr()`).
- **`ptr.add(n)` bounds**: `ptr.add(offset)` is UB if either the start or end pointer leaves the single allocated object (even if you never dereference it); use `wrapping_add` if computing sentinel addresses out of bounds.

## 🔍 Spot the Bug

Why is this public function **unsound** even though `first_two(&[7, 8, 9])` passes tests?

::code-wrapper{language="rust"}
```rust
pub fn first_two(v: &[u8]) -> (u8, u8) {
    unsafe { (*v.get_unchecked(0), *v.get_unchecked(1)) }
}
```
::

<details>
<summary>Answer</summary>

`first_two` is a **safe** `pub fn` (callers don't write `unsafe`), yet calling `first_two(&[])` or `first_two(&[7])` executes `get_unchecked` out of bounds—triggering **Undefined Behavior from 100% safe caller code**!

Furthermore, slice pattern matching generates a single length check (`v.len() >= 2`) with zero need for `unsafe`:

::code-wrapper{language="rust"}
```rust
pub fn first_two(v: &[u8]) -> Option<(u8, u8)> {
    match *v {
        [a, b, ..] => Some((a, b)),
        _ => None,
    }
}
```
::

</details>
