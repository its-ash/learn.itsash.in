---
title: "04 — Basic Types & Conversions"
description: "Integer overflow, IEEE 754 float traps, UTF-8 string internals, `[]byte`↔`string` allocation cost."
section: "Foundations"
tags: ["basic", "types", "conversions"]
---

# 04 — Basic Types & Conversions

Go refuses to perform a single implicit numeric conversion — not even widening an `int32` into an `int64` — because implicit casts hide truncation, sign flips, and heap allocations in systems code. Every basic value has an explicit hardware footprint: integers wrap silently in two's-complement registers, floats obey IEEE 754 binary rounding, and a `string` is just an immutable 16-byte `{ptr, len}` view over raw UTF-8 bytes. A pro pictures conversions by asking two questions at every cast: *can the target bit width overflow or lose precision*, and *does this conversion copy backing bytes onto the heap*?

**Practice goal** · Guard narrow integer conversions against wraparound, represent currency without `float64` drift, navigate UTF-8 byte vs rune boundaries, and build strings without `O(n²)` heap churn.

## Quick prediction

What does this one-liner print?

::code-wrapper{language="go"}
```go
b := uint8(255)
fmt.Println(int8(b), b+1)
```
::

<details>
<summary>Check your reasoning</summary>

It prints **`-1 0`** — with zero runtime panic! Converting `uint8(255)` (`0b11111111`) to `int8` reinterprets the exact same 8 bits in two's complement (`-1`), while adding `1` to `uint8(255)` silently wraps around modulo 256 back to `0`.

</details>

## Numeric Types & Architecture Widths

Go separates explicitly sized hardware integers from platform-word integers:

| Family | Types | Memory & Range Notes |
|---|---|---|
| **Signed Integers** | `int8`, `int16`, `int32` (`rune`), `int64`, `int` | `int` matches CPU word size (64-bit on `amd64`/`arm64`, 32-bit on `386`/`wasm32`) |
| **Unsigned Integers** | `uint8` (`byte`), `uint16`, `uint32`, `uint64`, `uint`, `uintptr` | Prefer signed `int`/`int64` for counts and sizes unless doing bitwise/protocol work |
| **Floating-Point** | `float32`, `float64` | IEEE 754 binary floats (`float64` has a 53-bit significand: ~15–17 decimal digits) |
| **Complex** | `complex64`, `complex128` | Pairs of `float32` or `float64` (`real(c)`, `imag(c)`) |

## Silent Integer Overflow & Safe Guards

Runtime integer arithmetic in Go **never panics on overflow** (except division/modulo by zero). Signed integers wrap from `MaxInt` to `MinInt`, which can turn a large buffer size or balance calculation negative and bypass `< maxLimit` security checks!

**❌ Naive Beginner Check** — Checking `a + b < 0` *after* overflow has already wrapped or assuming `int8(v)` validates bounds:

::code-wrapper{language="go"}
```go
func toSignedByteBad(v uint8) int8 {
	return int8(v) // silently turns 128..255 into -128..-1!
}
```
::

**✅ Pro Fix** — Validate bounds *before* narrowing, and use `math/bits` carry detection or pre-addition subtraction checks for 64-bit sums:

::code-wrapper{language="go"}
```go
func toSignedByte(v uint8) (int8, error) {
	if v > math.MaxInt8 {
		return 0, fmt.Errorf("value %d overflows int8", v)
	}
	return int8(v), nil
}
```
::

For unsigned 64-bit addition or multiplication on untrusted inputs (like `count * elemSize`), `math/bits` exposes single-instruction CPU carry/overflow flags:

::code-wrapper{language="go"}
```go
hi, lo := bits.Mul64(count, elemSize)
if hi != 0 {
	return errors.New("allocation size overflow")
}
```
::

## IEEE 754 `float64` Traps & Exact Money Math

Binary floating-point cannot represent base-10 fractions like `0.1` (`1/10`) in finite binary bits any more than base-10 can write `1/3` finitely (`0.3333...`). Furthermore, `float64` only has 53 bits of integer precision (`9,007,199,254,740,992`):

::code-wrapper{language="go"}
```go
fmt.Println(0.1+0.2 == 0.3)                  // false (0.30000000000000004)
fmt.Println(math.NaN() == math.NaN())        // false (always use math.IsNaN(x))
fmt.Println(float64(1<<53) == float64(1<<53+1)) // true! Snowflake/int64 IDs lose low bits!
```
::

**❌ Naive Beginner Mistake** — Storing currency balances or prices in `float64`:

::code-wrapper{language="go"}
```go
total := 0.10 + 0.20 + 0.30 // 0.6000000000000001 -> fails ledger reconciliation!
```
::

**✅ Pro Fix** — Represent money in minor integer units (`int64` cents/paise) or an exact base-10 decimal package (`shopspring/decimal`):

::code-wrapper{language="go"}
```go
type Cents int64

func (c Cents) String() string {
	sign := ""
	if c < 0 {
		sign, c = "-", -c
	}
	return fmt.Sprintf("%s$%d.%02d", sign, c/100, c%100)
}
```
::

**Why**: Integer addition on `int64` cents is exact down to the penny up to `$92,233,720,368,547,758.07` and executes in a single CPU cycle with zero heap allocation.

## UTF-8 String Internals: Bytes vs Runes

In memory, a Go `string` is a 16-byte struct (`{ptr *byte, len int}`) pointing to immutable UTF-8 bytes. Because UTF-8 encodes ASCII in 1 byte (`'A'`), European/accented scripts in 2 bytes (`'é'`), CJK characters in 3 bytes (`'世'`), and emoji in 4 bytes (`'🚀'`), **`len(s)` counts bytes, not characters**, and **`s[i]` returns a single raw `byte` (`uint8`)**:

::code-wrapper{language="go"}
```go
s := "Go🚀"
fmt.Println(len(s), utf8.RuneCountInString(s)) // 6 bytes, 3 runes ('G'=1, 'o'=1, '🚀'=4)
fmt.Printf("0x%X\n", s[2])                     // 0xF0 (only the 1st of 4 UTF-8 bytes of 🚀!)
```
::

Slicing mid-character (`s[:3]`) silently produces broken UTF-8 bytes! To iterate Unicode code points (`rune`, alias for `int32`) cleanly, use `for range`, which decodes one UTF-8 rune per step and sets the index to its **starting byte offset**:

::code-wrapper{language="go"}
```go
for byteOffset, r := range "Go🚀!" {
	fmt.Printf("at byte %d: %c\n", byteOffset, r) // offsets: 0 ('G'), 1 ('o'), 2 ('🚀'), 6 ('!')
}
```
::

## Conversion Allocation Costs & Traps

Not all `T(x)` conversions cost the same at runtime:

| Conversion | Heap Allocation? | What Actually Happens Under the Hood |
|---|---|---|
| `int64(x)`, `float64(n)` | **No** | Single CPU register instruction (truncates floats toward zero: `int(-3.9) == -3`) |
| `[]byte(s)` / `string(b)` | **Yes (usually)** | Copies every byte onto a new buffer so mutating `[]byte` cannot corrupt immutable `string` memory |
| `[]rune(s)` / `string(runes)` | **Yes** | Allocates a new slice/string and decodes or encodes every UTF-8 sequence |
| `string(65)` | **Trap!** | Converts integer `65` to its Unicode code point **`"A"`**, NOT `"65"`! |

### The `string(int)` Trap

**❌ Naive Beginner Cast** — Trying to turn an integer ID into text with `string(id)`:

::code-wrapper{language="go"}
```go
id := 65
label := "user-" + string(id) // produces "user-A" (ASCII 65), NOT "user-65"! (`go vet` flags this)
```
::

**✅ Pro Fix** — Use `strconv.Itoa` or `strconv.FormatInt` for fast, low-allocation base-10 formatting:

::code-wrapper{language="go"}
```go
label := "user-" + strconv.Itoa(65) // "user-65" (much faster than fmt.Sprintf)
```
::

**Why**: `string(integer)` is defined by the Go spec to encode a single Unicode `rune` code point as UTF-8, whereas `strconv` formats numeric digits into ASCII characters.

## Building Strings Without `O(n²)` Allocations

**❌ Naive Beginner Loop** — Concatenating strings with `+=` inside a loop:

::code-wrapper{language="go"}
```go
out := ""
for _, part := range parts {
	out += part // allocates and copies ALL previous bytes on every single iteration: O(n²)!
}
```
::

**✅ Pro Fix** — Pre-size a `strings.Builder` (or use `strings.Join(parts, "")`) for a single linear pass:

::code-wrapper{language="go"}
```go
var b strings.Builder
b.Grow(totalBytes) // 1 upfront allocation
for _, part := range parts {
	b.WriteString(part)
}
out := b.String()  // zero-copy return of the built string!
```
::

**Why**: Because Go strings are immutable, `out += part` must allocate a brand-new byte buffer and copy the entire growing prefix on every step; `strings.Builder` appends into one mutable `[]byte` and converts its header directly to `string` at the end without copying.

## 💡 Tips & Tricks

- **Performance**: The Go compiler automatically optimizes `string(byteSlice)` to **zero allocations** in three specific places: map lookups (`m[string(b)]`), comparisons (`string(b) == "ok"`), and `for range string(b)`. Don't reach for `unsafe` in those idioms!
- **Idiom**: Prefer `strconv.Atoi` / `strconv.ParseInt(s, 10, 64)` / `strconv.AppendInt` over `fmt.Sscanf` and `fmt.Sprintf` on hot paths — `strconv` avoids reflection and format-string parsing.
- **Safety**: Avoid `uint` for loop counters or subtraction (`len(a) - len(b)`): in Go `len()` returns signed `int`, and unsigned `uint(2) - uint(5)` wraps to `18,446,744,073,709,551,613` instead of `-3`!
- **Debug**: Print mysterious string bugs with `%q` (`fmt.Printf("%q\n", s)`), which reveals invisible carriage returns (`\r`), zero-width spaces (`\u200b`), and invalid UTF-8 bytes (`\xff`).

## ⚠️ Edge Cases & Gotchas

- **Gotcha (`rune` ≠ user-perceived grapheme cluster)**: Emoji with skin tones or ZWJ sequences like `"👨‍👩‍👧‍👦"` consist of **7 runes** (25 UTF-8 bytes), so even `[]rune(s)` splits compound emoji apart! Use a Unicode grapheme segmenter (`rivo/uniseg`) when truncating user display text.
- **Gotcha (Float-to-int overflow is CPU-dependent)**: Converting `math.NaN()`, `+Inf`, or `1e30` to `int64` produces architecture-dependent garbage values (`-9223372036854775808` on x86-64, different bounds on ARM64) without panicking. Always check `!math.IsNaN(f)` and range limits first.
- **Gotcha (`json.Marshal` rejects `NaN` and `Inf`)**: Passing a struct containing `math.NaN()` or `math.Inf(1)` to `encoding/json.Marshal` returns `json: unsupported value: NaN` at runtime because RFC 8259 JSON has no representation for them.
- **Gotcha (`uintptr` does not keep memory alive)**: Converting a pointer to the integer type `uintptr` hides it from the garbage collector — if a GC cycle runs or the goroutine stack grows, the target object can move or be freed under you. Never store `uintptr` in local variables across calls.

## 🔍 Spot the Bug

A colleague wrote `truncateUTF8` to cap user bios at 5 characters. What goes wrong when `bio` is `"café!"`?

::code-wrapper{language="go"}
```go
func truncateBio(bio string) string {
	if len(bio) > 5 {
		return bio[:5]
	}
	return bio
}
```
::

<details>
<summary>Answer</summary>

`"café!"` is **5 characters (runes)**, so it should not be truncated at all — yet `len("café!")` is **6 bytes** because `'é'` takes 2 UTF-8 bytes (`0xC3 0xA9`)!

`bio[:5]` slices after byte 5 (`'c'`, `'a'`, `'f'`, `0xC3`, `0xA9`), needlessly chopping off `'!'`. Even worse, for `"café"` + another multi-byte rune at byte 4 (`"a🚀b"`), `bio[:5]` slices **right through the middle of a multi-byte UTF-8 sequence**, emitting corrupted replacement characters (``)!

To truncate cleanly by `n` runes without allocating a full `[]rune` copy of a giant string, walk `n` runes via `for range`:

::code-wrapper{language="go"}
```go
func truncateRunes(s string, maxRunes int) string {
	count := 0
	for byteIdx := range s {
		if count == maxRunes {
			return s[:byteIdx]
		}
		count++
	}
	return s
}
```
::

</details>

## 📚 What's Next

→ [05 — Functions](/go/05-functions) — multiple return values, named return decoration, functional options, closure reference capture, and the LIFO `defer` execution model.
