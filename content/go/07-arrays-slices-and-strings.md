---
title: "07 — Arrays, Slices & Strings"
description: "Slice header memory layout, `append` growth strategy, aliasing traps, `slices` package, zero-allocation strings."
section: "Intermediate"
tags: ["arrays", "slices", "strings"]
---

# 07 — Arrays, Slices & Strings

In Go, slices and strings are lightweight headers—24 bytes and 16 bytes on 64-bit machines—pointing into contiguous backing arrays of raw memory. Understanding where that header ends and where shared backing memory begins prevents silent data corruption across sub-slices, accidental multi-megabyte memory leaks, and unnecessary heap churn in high-throughput APIs. A pro Go engineer always visualizes three words (`ptr`, `len`, `cap`) on the stack and tracks exactly when `append` mutates shared memory versus allocating a fresh backing array.

**Practice goal** · Compare bytes and runes in a decomposed accent.

## Quick prediction

What happens here, and why?

::code-wrapper{language="go"}
```go
fmt.Println(len("€"))
```
::

<details>
<summary>Check your reasoning</summary>

Prints `3`. A Go `string` is an immutable read-only slice of raw bytes (`len` counts bytes, and `€` is 3 bytes in UTF-8). Use `utf8.RuneCountInString("€")` when you need Unicode code point counts.

</details>

## Arrays vs Slices — Value vs Header

An array's length is baked into its static type (`[3]int` and `[4]int` are incompatible types), and assigning or passing an array copies **every element**. A slice (`[]int`) is a tiny 24-byte descriptor pointing to an underlying array.

| Feature | Array (`[N]T`) | Slice (`[]T`) |
| :--- | :--- | :--- |
| **Length in type** | Fixed at compile time (`[32]byte`) | Dynamic at runtime |
| **Assignment / Call** | Copies all `N` elements | Copies only the 24-byte header `{ptr, len, cap}` |
| **Comparable (`==`)** | Yes (if `T` is comparable; usable as map key) | No (only `s == nil` is legal; use `slices.Equal`) |
| **Primary use** | Crypto hashes (`[32]byte`), UUIDs (`[16]byte`) | General collections and buffers |

❌ **Naive (Passing a large fixed array by value)**:

::code-wrapper{language="go"}
```go
func sumBad(buf [4096]int) int { // copies 32 KB on every call!
	total := 0
	for _, v := range buf { total += v }
	return total
}
```
::

✅ **Pro Fix (Accept a slice view)**:

::code-wrapper{language="go"}
```go
func sumGood(buf []int) int { // copies only a 24-byte slice header
	total := 0
	for _, v := range buf { total += v }
	return total
}
```
::

**Why**: Passing `buf[:]` hands `sumGood` a 3-word header (`data`, `len`, `cap`) pointing at the existing memory with zero element copying.

## Slice Header Mechanics & Pass-by-Value

On 64-bit systems, a slice header holds an 8-byte `data` pointer, an 8-byte `len` (visible elements), and an 8-byte `cap` (elements from `data` to the end of the backing array).

When you pass a slice to a function, Go copies those **24 bytes by value**:
- Mutating `s[0] = 99` writes through the shared `data` pointer, so the caller sees `99`.
- Calling `s = append(s, 4)` mutates only the callee's local `len`/`data` copy, so the caller's slice header still has its old `len`!

::code-wrapper{language="go"}
```go
func mutate(s []int) {
	s[0] = 99        // visible to caller (shared backing array)
	s = append(s, 4) // invisible to caller (local header copy updated)
}
```
::

## `append` Growth & The Aliasing Trap

When `len < cap`, `append` writes directly into the spare capacity of the **existing** backing array and returns an updated header. When `len == cap`, the runtime (`runtime/slice.go`) allocates a new, larger array (~2× for small slices `< 256`, tapering smoothly toward ~1.25× for large slices), copies existing elements over, and returns a header pointing to the new memory.

Always reassign or return the result of `append`, and pre-allocate with `make([]T, 0, n)` when size `n` is known upfront:

::code-wrapper{language="go"}
```go
out := make([]int, 0, len(in)) // 1 allocation, 0 resizes
for _, v := range in {
	out = append(out, v*2)
}
```
::

### Sub-Slice Aliasing & The Full-Slice Expression (`s[low:high:max]`)

Because sub-slicing (`s[:2]`) inherits the remaining capacity of the parent array, appending to the sub-slice silently overwrites the parent slice's subsequent elements!

❌ **Naive (Sub-slice `append` clobbers parent slice)**:

::code-wrapper{language="go"}
```go
base := []int{10, 20, 30, 40}
prefix := base[:2]          // len=2, cap=4 (shares backing array with base!)
prefix = append(prefix, 99) // fits in cap=4 -> overwrites base[2]!
fmt.Println(base)           // [10 20 99 40] — silent corruption!
```
::

✅ **Pro Fix (Cap the capacity with `s[low:high:max]` or `slices.Clone`)**:

::code-wrapper{language="go"}
```go
base := []int{10, 20, 30, 40}
prefix := base[:2:2]        // len=2, cap=2 (max-low = 2-0 = 2)
prefix = append(prefix, 99) // len==cap -> forces fresh allocation!
fmt.Println(base)           // [10 20 30 40] — untouched
```
::

**Why**: The three-index full-slice expression `s[low:high:max]` sets `cap = max - low`, guaranteeing any future `append` allocates a separate backing array instead of trampling neighboring elements.

## `copy` and the `slices` Package

Built-in `copy(dst, src)` copies `min(len(dst), len(src))` elements—if `dst` has `len == 0`, nothing is copied! Since Go 1.21+, the generic `slices` package handles cloning, searching, sorting, and deletion cleanly without off-by-one bugs:

::code-wrapper{language="go"}
```go
nums := []int{3, 1, 4, 1, 5}
cp := slices.Clone(nums)                              // independent backing array
slices.Sort(cp)                                       // [1 1 3 4 5]
cp = slices.Compact(cp)                               // [1 3 4 5] (dedupes adjacent)
idx, ok := slices.BinarySearch(cp, 4)                 // idx=2, ok=true
cp = slices.DeleteFunc(cp, func(v int) bool { return v < 3 }) // [3 4 5]
```
::

Note that in Go 1.22+, `slices.Delete` and `slices.DeleteFunc` zero out the discarded tail slots automatically so pointers in deleted slots don't pin dead objects in the GC!

## Zero-Allocation String & Byte Patterns

A `string` is a 16-byte immutable header (`{ptr, len}`). Concatenating strings with `+=` inside a loop allocates and copies a brand-new buffer on every iteration ($O(n^2)$ bytes allocated).

❌ **Naive ($O(n^2)$ string concatenation in a loop)**:

::code-wrapper{language="go"}
```go
out := ""
for _, part := range parts {
	out += part // allocates + copies entire prefix every iteration!
}
```
::

✅ **Pro Fix (`strings.Builder` with `Grow`)**:

::code-wrapper{language="go"}
```go
var b strings.Builder
b.Grow(totalBytes) // single upfront allocation
for _, part := range parts {
	b.WriteString(part)
}
out := b.String() // zero-copy string view over internal buffer
```
::

**Why**: `strings.Builder` appends into a single pre-sized `[]byte` buffer and uses `unsafe.String` internally on `.String()` to return the final `string` with zero extra copy.

### `unsafe` Zero-Copy Views (Read-Only Hot Paths)

Converting `[]byte(s)` or `string(b)` normally copies memory to preserve string immutability (though the Go compiler automatically optimizes `m[string(b)]` map lookups and `for range []byte(s)` without allocating). In extreme parser hot paths, `unsafe.String` / `unsafe.Slice` avoid copying—provided you **never** mutate the bytes afterward:

::code-wrapper{language="go"}
```go
// Read-only view of string bytes (mutating view segfaults!)
view := unsafe.Slice(unsafe.StringData(s), len(s))
```
::

## 💡 Tips & Tricks

- **Performance**: Use `make([]T, 0, n)` rather than `make([]T, n)` when collecting items with `append`—the latter pre-fills `n` zero elements, so your first `append` lands at index `n` instead of `0`!
- **Safety**: Return `s[:len(s):len(s)]` (or `slices.Clip(s)`) when handing internal sub-slices to untrusted callers so their `append` calls cannot overwrite your trailing capacity.
- **Idiom**: Use `slices.Equal(a, b)` and `bytes.Equal(x, y)` instead of reflection or `string(x) == string(y)`.
- **Memory**: When returning a tiny slice from a huge buffer (e.g., 16-byte ID sliced out of a 10 MB HTTP body), call `bytes.Clone(buf[:16])` so the tiny header does not keep the entire 10 MB backing array pinned in RAM.
- **Performance**: Call `b.Grow(estimatedBytes)` on `strings.Builder` or `bytes.Buffer` before loop writes to collapse $\log_2(n)$ buffer resizes into a single heap allocation.

## ⚠️ Edge Cases & Gotchas

- **Trap (`nil` slice vs empty slice in JSON)**: `var a []int` (`a == nil`, len 0) marshals to JSON `null`, whereas `b := []int{}` (`b != nil`, len 0) marshals to JSON `[]`. Both behave identically for `len`, `range`, and `append`.
- **Trap (`copy` into zero-length slice copies 0 elements)**: `dst := make([]int, 0, 5); copy(dst, src)` copies nothing because `copy` is bounded by `len(dst)`, not `cap(dst)`. Use `slices.Clone(src)` instead.
- **Trap (`make([]T, n)` + `append` doubles length)**: `s := make([]int, 3); s = append(s, 1)` produces `[0 0 0 1]` (length 4), one of the most common beginner Go bugs.
- **Trap (Copying a `strings.Builder` by value panics)**: Once a `strings.Builder` has written data, copying it by value and calling `Write*` on the copy triggers a runtime panic (`strings: illegal use of non-zero Builder copied by value`). Pass `*strings.Builder` if shared across functions.
- **Trap (Slicing UTF-8 strings by byte index splits multi-byte runes)**: `"café"[:4]` slices mid-character (`é` spans bytes 3 and 4), producing invalid UTF-8! Slice at rune boundaries or convert to `[]rune` when indexing characters.

## 🧠 Quick Quiz

What does this program print?

::code-wrapper{language="go"}
```go
func main() {
	a := make([]int, 0, 4)
	a = append(a, 1, 2)
	b := append(a, 3)
	c := append(a, 4)
	fmt.Println(a, b, c)
}
```
::

<details>
<summary>Answer</summary>

Prints `[1 2] [1 2 4] [1 2 4]`!

1. `a` has `len=2, cap=4` with backing array `[1, 2, _, _]`.
2. `b := append(a, 3)` sees `len(a) < cap(a)` (`2 < 4`), so it writes `3` into index `2` of the **shared** backing array (`[1, 2, 3, _]`). `a`'s own `len` is still `2`!
3. `c := append(a, 4)` *also* starts from `a` (`len=2, cap=4`), writing `4` into that exact same index `2` (`[1, 2, 4, _]`), overwriting `b[2]`!

**The lesson**: Never branch multiple `append` results off the same spare-capacity slice without clipping capacity first (`slices.Clip(a)` or `a[:len(a):len(a)]`).

</details>

## 📚 What's Next

→ [08 — Maps](/go/08-maps) — hash map internals, concurrency safety, the comma-ok idiom, and the non-addressable value trap.
