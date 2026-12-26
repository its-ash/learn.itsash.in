---
title: "26 — FFI (Calling C, and Being Called From C)"
description: "Calling C, `CString`/`CStr`, exporting Rust, panics across FFI."
section: "Advanced"
tags: ["ffi"]
---

# 26 — FFI (Calling C, and Being Called From C)

Rust thrives because it drops directly into existing C, C++, Python, Swift, and kernel ecosystems with zero runtime bridge or garbage-collector pause. **FFI** (Foreign Function Interface) speaks the platform's native C ABI (`extern "C"`), letting Rust call C libraries and export C-callable shared objects (`cdylib`) or static archives (`staticlib`). Under the hood, `rustc` cannot verify foreign headers, struct layouts, allocator ownership, or unwinding frames across the boundary—so every FFI seam demands explicit ABI layout (`#[repr(C)]`), matching allocators, and panic containment.

**Practice goal** · Reject a string with an embedded zero before calling C.

## Quick prediction

What happens here, and why?

::code-wrapper{language="rust"}
```rust
println!("{}", std::ffi::CString::new(b"a\0b".to_vec()).is_err());
```
::

<details>
<summary>Check your reasoning</summary>

Prints `true`. C strings have no length field—they end at the very first `\0` byte. Allowing an interior NUL would silently truncate `"a\0b"` to `"a"` inside C (a classic path-injection vulnerability), so `CString::new` rejects it with `Err(NulError)`.

</details>

## Calling C Functions (Edition 2024 `unsafe extern`)

In Rust Edition 2024, `extern` blocks themselves must be marked `unsafe extern "C"` because declaring a mismatched C signature causes UB even before you call it:

::code-wrapper{language="rust"}
```rust
use std::ffi::c_int;

unsafe extern "C" {
    fn abs(x: c_int) -> c_int; // linked automatically from libc
}

// SAFETY: `abs` matches libc's `int abs(int)` and accepts any non-MIN c_int.
let out = unsafe { abs(-42) };
assert_eq!(out, 42);
```
::

## Portable C Types (`core::ffi` / `std::ffi`)

Never hardcode `i64` for C's `long` or `i8` for `char`—their widths and signedness vary across Linux, Windows, and ARM!

| C Type | Rust `std::ffi` Alias | Portability Trap |
|---|---|---|
| `int` | `c_int` | Usually `i32` on modern targets |
| `long` | `c_long` | **32-bit** on 64-bit Windows (`LLP64`), **64-bit** on 64-bit Linux/macOS (`LP64`)! |
| `char` | `c_char` | **`u8`** (unsigned) on ARM64 Linux, **`i8`** (signed) on x86_64 Linux/macOS! |
| `size_t` | `usize` | Pointer-sized unsigned integer |
| `void*` | `*mut c_void` | Opaque untyped pointer |

## Strings Across the Boundary (`CString` & `CStr`)

Rust `&str` is `(ptr, len)` UTF-8 with **no** trailing `\0`. Convert owned Rust text to C with `CString`, and borrow C pointers in Rust with `CStr`:

::code-wrapper{language="rust"}
```rust
use std::ffi::{CStr, CString, c_char};
unsafe extern "C" { fn strlen(s: *const c_char) -> usize; }

let c_str = CString::new("héllo")?;           // appends '\0', checks no inner '\0'
let bytes = unsafe { strlen(c_str.as_ptr()) }; // 6 UTF-8 bytes
let borrowed: &CStr = c_str.as_c_str();
assert_eq!(borrowed.to_str()?, "héllo");
# Ok::<(), Box<dyn std::error::Error>>(())
```
::

### The Dangling `CString::as_ptr()` Trap

**❌ Naive**: Chaining `.as_ptr()` onto a temporary `CString` frees the heap buffer at the semicolon, handing C a **dangling pointer** (`dangling_pointers_from_temporaries`):

::code-wrapper{language="rust"}
```rust
// ❌ UB: temporary CString drops at `;` — `ptr` points to freed heap memory!
// let ptr = std::ffi::CString::new("hi").unwrap().as_ptr();
```
::

**✅ Pro**: Bind the `CString` to a named local variable that outlives the entire C call:

::code-wrapper{language="rust"}
```rust
let owned = std::ffi::CString::new("hi").unwrap();
let ptr = owned.as_ptr(); // valid for as long as `owned` stays in scope
```
::

## Struct Layout & Exporting Rust to C

Default Rust structs reorder fields to minimize padding. Add `#[repr(C)]` to lock C-compatible field layout, and use Edition 2024's `#[unsafe(no_mangle)]` + `extern "C"` to export symbols in a `crate-type = ["cdylib"]` library:

::code-wrapper{language="rust"}
```rust
#[repr(C)]
pub struct Point { pub x: f64, pub y: f64 }

#[unsafe(no_mangle)]
pub extern "C" fn point_norm(p: Point) -> f64 {
    p.x.hypot(p.y)
}
```
::

## Allocator Ownership & Stopping Panics at the Border

Memory allocated by Rust **must** be freed by Rust (never pass a `Box` pointer to C's `free()`, or C `malloc` memory to `Box::from_raw`!). Pair `Box::into_raw` with an explicit Rust `free` function:

::code-wrapper{language="rust"}
```rust
#[unsafe(no_mangle)]
pub extern "C" fn ctx_new() -> *mut u64 {
    Box::into_raw(Box::new(0))
}

/// # Safety
/// `p` must be null or returned by `ctx_new` and freed at most once.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn ctx_free(p: *mut u64) {
    if !p.is_null() { drop(unsafe { Box::from_raw(p) }); }
}
```
::

Unwinding a Rust `panic!` across `extern "C"` into C frames is impossible (`extern "C"` aborts the process on unwind). Catch unexpected panics at the FFI boundary and return a C status code:

::code-wrapper{language="rust"}
```rust
#[unsafe(no_mangle)]
pub extern "C" fn safe_double(x: std::ffi::c_int) -> std::ffi::c_int {
    std::panic::catch_unwind(|| x.checked_mul(2).expect("overflow"))
        .unwrap_or(-1)
}
```
::

## 💡 Tips & Tricks

- **Idiom**: Automate FFI headers instead of hand-typing signatures—use `bindgen` (C `.h` → Rust) or `cbindgen` (Rust → C `.h`), as a single wrong type parameter compiles cleanly and corrupts the stack at runtime.
- **Idiom**: Wrap raw `unsafe extern "C"` bindings in a thin `*-sys` crate and build a safe, idiomatic RAII Rust wrapper (`Drop` calling `ctx_free`) on top.
- **Performance**: Use `c"literal"` (C-string literals, built into Rust since 1.77) to pass static `&\0`-terminated `&CStr` constants (`c"rb".as_ptr()`) with **zero** heap allocation!
- **Portability**: Test FFI wrappers on both Linux/macOS (`LP64`) and Windows (`LLP64`), or use `std::ffi::c_*` aliases consistently.

## ⚠️ Edge Cases & Gotchas

- **Edition 2024 syntax**: Bare `extern "C" { ... }` and bare `#[no_mangle]` fail to compile in Edition 2024—write `unsafe extern "C" { ... }` and `#[unsafe(no_mangle)]`.
- **Rust enums vs C enums**: Rich Rust enums (`Option<u32>`, `Result`) are **not** C-compatible—only `Option<extern "C" fn(...)>` and `Option<NonNull<T>>` (or `&T`/`Box<T>`) have guaranteed null-pointer layout optimization across FFI!
- **Cross-allocator UB**: Freeing Rust `CString::into_raw` or `Box::into_raw` pointers with C's `free()` corrupts the heap when Rust uses jemalloc/mimalloc or Windows uses separate CRT heaps.
- **Panics abort in `extern "C"`**: Even with `catch_unwind` on the caller side, an uncaught panic reaching an `extern "C"` boundary immediately aborts the entire process (`panic = "abort"` behavior at ABI boundary).

## 🔍 Spot the Bug

Two critical FFI bugs hide in these 4 lines. What goes wrong when `print_user` runs?

::code-wrapper{language="rust"}
```rust
use std::ffi::{CString, c_char};
unsafe extern "C" { fn puts(s: *const c_char) -> i32; }

pub fn print_user(name: &str) {
    let ptr = CString::new(name).unwrap().as_ptr();
    unsafe { puts(ptr); }
}
```
::

<details>
<summary>Answer</summary>

1. **Use-after-free (UB)**: `CString::new(name).unwrap()` creates an un-bound temporary `CString` that is **dropped at the semicolon** on the `let ptr = ...;` line! `puts(ptr)` reads freed heap memory.
2. **DoS panic on NUL input**: `.unwrap()` crashes the thread if user input `name` contains `\0`.

Keep `CString` bound to a variable across `puts` and return `Result`:

::code-wrapper{language="rust"}
```rust
pub fn print_user(name: &str) -> Result<(), std::ffi::NulError> {
    let c_name = CString::new(name)?; // lives until end of function!
    // SAFETY: `c_name` is alive and NUL-terminated for the duration of `puts`.
    unsafe { puts(c_name.as_ptr()); }
    Ok(())
}
```
::

</details>
