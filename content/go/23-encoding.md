---
title: "23 — Encoding: JSON, CSV, gob"
description: "Struct tags, `omitempty` traps, streaming JSON, `json.Number` precision, custom marshalers, `gob`."
section: "Advanced"
tags: ["encoding"]
---

# 23 — Encoding: JSON, CSV, gob

Serialization sits on the outer boundary of every Go service, translating strongly typed structs into wire formats like JSON, CSV, or compact binary `gob` streams. That boundary is full of subtle mismatches: JSON lacks 64-bit integers, treats `null` differently from `[]`, and blurs "field omitted" with "field set to `0`". Under the hood, Go's `encoding/*` packages inspect exported struct fields and backtick metadata tags via cached type reflection encoders, streaming directly over `io.Reader` and `io.Writer` pipelines.

**Practice goal** · Serialize and parse API payloads without silent precision loss, zero-value drops, or `null` slice surprises.

## Quick prediction

What happens here, and why?

::code-wrapper{language="go"}
```go
b, _ := json.Marshal([]int(nil)); fmt.Println(string(b))
```
::

<details>
<summary>Check your reasoning</summary>

Prints `null`, not `[]`! `encoding/json` serializes a `nil` slice as JSON `null` and a non-nil zero-length slice (`[]int{}` or `make([]int, 0)`) as `[]`. Always initialize API response slices (`items := []Item{}`) when frontend clients expect an array.

</details>

## JSON Struct Tags: `omitempty` vs `omitzero` (Go 1.24+)

Struct tags control how **exported** fields serialize (unexported fields are always invisible to `encoding/json`):

| Tag / Type Pattern | Behavior on Zero Value | Best Used For |
|---|---|---|
| `` `json:"count"` `` | Always serialized (`"count":0`) | Required response fields |
| `` `json:"email,omitempty"` `` | Omitted for `""`, `0`, `false`, `nil`, `len==0` (NOT `time.Time{}`!) | Strings, slices, maps where empty == absent |
| `` `json:"born_at,omitzero"` `` (Go 1.24+) | Omitted for **any** zero value or `IsZero() == true` | `time.Time`, structs, custom value types |
| `*int` with `omitempty`/`omitzero` | `nil` → omitted; `&0` → `"count":0` | PATCH payloads & nullable scalars where `0`/`false` is meaningful |
| `` `json:"-"` `` | Always ignored (`json:"-,"` encodes literal key `"-"`) | Secrets, password hashes, internal caches |
| `` `json:"id,string"` `` | Wraps scalar in JSON quotes (`"id":"9007199254740993"`) | 64-bit Snowflake IDs consumed by JavaScript clients |

**❌ Naive `omitempty` (Drops Valid `0` and Keeps Zero `time.Time`)**

::code-wrapper{language="go"}
```go
type PatchReq struct {
	Retries   int       `json:"retries,omitempty"`    // ❌ Retries: 0 is silently dropped!
	ExpiresAt time.Time `json:"expires_at,omitempty"` // ❌ emits "0001-01-01T00:00:00Z"!
}
```
::

**✅ Pro Fix (Pointer for Tri-State Scalar + `omitzero` for Structs/`time.Time`)**

::code-wrapper{language="go"}
```go
type PatchReq struct {
	Retries   *int      `json:"retries,omitzero"`    // nil = omit, new(0) = "retries":0
	ExpiresAt time.Time `json:"expires_at,omitzero"` // Go 1.24+: calls ExpiresAt.IsZero()!
}
```
::

**Why**: `omitempty` checks reflection emptiness (which treats all structs like `time.Time` as non-empty!), whereas Go 1.24's `omitzero` checks `v == zero` and `IsZero() bool`, and `*int` separates `nil` (unset) from `0` (set to zero).

## The `float64` Precision Trap (> $2^{53}$)

Unmarshaling JSON numbers into `any` (`map[string]any`) converts every number to IEEE-754 `float64`, silently corrupting integers above $2^{53}$ (`9,007,199,254,740,992`):

**❌ Naive Untyped Unmarshal (Silent ID Corruption)**

::code-wrapper{language="go"}
```go
var m map[string]any
_ = json.Unmarshal([]byte(`{"id": 1234567890123456789}`), &m)
fmt.Println(int64(m["id"].(float64))) // 1234567890123456768 — CORRUPTED!
```
::

**✅ Pro Fix (Typed `int64` Struct or `dec.UseNumber()`)**

::code-wrapper{language="go"}
```go
dec := json.NewDecoder(strings.NewReader(`{"id": 1234567890123456789}`))
dec.UseNumber() // keeps raw digits as string-backed json.Number
var m map[string]any
_ = dec.Decode(&m)
id, err := m["id"].(json.Number).Int64() // 1234567890123456789 — exact!
```
::

**Why**: `float64` only has 53 bits of mantissa precision; decoding directly into a typed `int64` struct field or enabling `UseNumber()` parses all 64 bits directly from the decimal digits.

## Strict HTTP Decoding & Trailing-Junk Protection

For HTTP request bodies, combine `http.MaxBytesReader`, `DisallowUnknownFields()`, and a second EOF check so malformed or oversized payloads fail explicitly:

::code-wrapper{language="go"}
```go
func decodeJSON(w http.ResponseWriter, r *http.Request, dst any) error {
	dec := json.NewDecoder(http.MaxBytesReader(w, r.Body, 1<<20)) // 1 MiB cap
	dec.DisallowUnknownFields()
	if err := dec.Decode(dst); err != nil {
		return err
	}
	if dec.More() || dec.Decode(&struct{}{}) != io.EOF {
		return errors.New("body must contain a single JSON value")
	}
	return nil
}
```
::

Why the second `Decode` check matters: `json.Decoder` is built for concatenated JSON streams (NDJSON), so a single `dec.Decode(dst)` happily ignores trailing garbage like `{"role":"user"}{"role":"admin"}` unless you verify `io.EOF`!

## Custom Marshalers (`TextMarshaler` & `Marshaler`)

For domain scalars like `Money` (stored in integer cents to avoid float rounding) or enums, implementing `encoding.TextMarshaler` / `TextUnmarshaler` works automatically across JSON (including as **JSON map keys**!), XML, and flags:

::code-wrapper{language="go"}
```go
type Cents int64

func (c Cents) MarshalText() ([]byte, error) {
	neg := ""; if c < 0 { neg = "-"; c = -c }
	return fmt.Appendf(nil, "%s%d.%02d", neg, c/100, c%100), nil
}

func (c *Cents) UnmarshalText(b []byte) error {
	f, err := strconv.ParseFloat(string(b), 64) // or exact fixed-point split
	if err != nil { return err }
	*c = Cents(math.Round(f * 100))
	return nil
}
```
::

Notice the receiver split: **value receiver** `(c Cents) MarshalText` so both `Cents` and `*Cents` serialize cleanly, and **pointer receiver** `(c *Cents) UnmarshalText` so decoding mutates the target.

## CSV Streaming & The `Flush` Error Trap

`csv.Writer` wraps an internal `bufio.Writer` — calling `defer w.Flush()` alone silently discards disk-full errors! Always check `w.Error()` after `w.Flush()`:

::code-wrapper{language="go"}
```go
func writeCSV(out io.Writer, rows [][]string) error {
	w := csv.NewWriter(out)
	for _, row := range rows {
		if err := w.Write(row); err != nil {
			return err
		}
	}
	w.Flush()
	return w.Error() // returns any I/O error encountered during Write or Flush
}
```
::

When reading huge CSV files, loop `rec, err := r.Read()` instead of `r.ReadAll()`, and optionally set `r.ReuseRecord = true` to reuse a single `[]string` backing slice across rows with zero per-row slice allocations.

## `gob` — Stateful Go-to-Go Binary Streams

`encoding/gob` transmits self-describing Go structs in compact binary form (great for internal caches or Go RPCs, not cross-language APIs). A `gob.Encoder` writes each type's schema **once per stream**, so reuse one encoder across records instead of creating a new encoder per item:

::code-wrapper{language="go"}
```go
func encodeBatch(w io.Writer, items []CacheEntry) error {
	enc := gob.NewEncoder(w) // sends CacheEntry type descriptor once on first Encode
	for _, it := range items {
		if err := enc.Encode(it); err != nil { return err }
	}
	return nil
}
```
::

## 💡 Tips & Tricks

- **Idiom**: Use `omitzero` (Go 1.24+) instead of `omitempty` for `time.Time`, UUID structs, and custom value types with an `IsZero() bool` method.
- **Idiom**: Prefer `encoding.TextMarshaler` / `TextUnmarshaler` over `json.Marshaler` for string-like custom types — `encoding/json` uses it automatically *and* allows the type to serve as a `map[MyType]V` JSON key!
- **Performance**: Set `r.ReuseRecord = true` on `csv.Reader` when streaming million-row CSVs (just don't retain the returned `[]string` slice past the next `Read()`).
- **Idiom**: Add `,string` (`json:"id,string"`) to 64-bit integer IDs exposed to browser/JavaScript frontends where `JSON.parse` uses 53-bit `Number` floats.
- **Forward-look**: Go 1.25+ ships experimental `encoding/json/v2` (`GOEXPERIMENT=jsonv2`), which makes `nil` slices serialize as `[]` by default and upgrades case matching to strict exact match!

## ⚠️ Edge Cases & Gotchas

- **Gotcha (Pointer receiver on `MarshalJSON`)**: Defining `func (m *Money) MarshalJSON()` on a **pointer receiver** means a non-pointer struct field `Price Money` serialized by value (`json.Marshal(product)`) will **not** satisfy `json.Marshaler` and will serialize as `{}`! Always put `MarshalJSON` / `MarshalText` on a **value receiver**.
- **Gotcha (Infinite recursion inside `MarshalJSON`)**: Calling `json.Marshal(m)` inside `(m MyStruct) MarshalJSON()` calls `MarshalJSON()` again recursively until the goroutine stack overflows! Define a local alias type `type alias MyStruct; return json.Marshal(alias(m))` to strip methods when delegating.
- **Gotcha (`[]byte` encodes as Base64)**: `encoding/json` serializes `[]byte` fields as Base64 strings (`"aGVsbG8="`), whereas `[N]byte` or `[]uint16` serializes as a JSON number array `[104,101,...]`. Use `json.RawMessage` when embedding pre-encoded raw JSON bytes!
- **Gotcha (`json.Encoder.Encode` appends `\n`)**: `enc.Encode(v)` appends a trailing newline character (`\n`), while `json.Marshal(v)` does not — keep this in mind when computing HMAC signatures over encoded JSON payloads.
- **Gotcha (Unexported struct fields silently ignored)**: `type User struct { id int ` + "`json:\"id\"`" + ` }` marshals to `{}` and unmarshals to `0` with **zero compiler or runtime errors** because `id` starts with a lowercase letter.

## 🔍 Spot the Bug

Why does `json.Marshal(Order{Total: Money{1999}})` output `{"total":{}}` instead of `{"total":"$19.99"}`?

::code-wrapper{language="go"}
```go
type Money struct{ cents int64 }

func (m *Money) MarshalJSON() ([]byte, error) {
	return fmt.Appendf(nil, `"$%d.%02d"`, m.cents/100, m.cents%100), nil
}

type Order struct {
	Total Money `json:"total"`
}
```
::

<details>
<summary>Answer</summary>

`MarshalJSON` was defined on a **pointer receiver** `(m *Money)`, and `json.Marshal(Order{...})` passed `Order` **by value**!

Because a non-addressable value `Order{...}.Total` has type `Money` (whose method set does NOT include pointer-receiver methods), `encoding/json` sees that `Money` does not implement `json.Marshaler`, falls back to struct reflection, sees only the unexported `cents` field, and emits `{}`!

Always define `MarshalJSON` (and `MarshalText`) on a **value receiver** so both `Money` and `*Money` implement the interface:

::code-wrapper{language="go"}
```go
func (m Money) MarshalJSON() ([]byte, error) {
	return fmt.Appendf(nil, `"$%d.%02d"`, m.cents/100, m.cents%100), nil
}
```
::

</details>

## 📚 What's Next

→ [24 — Time & Dates](/go/24-time-and-dates) — monotonic vs wall clocks, the `2006-01-02` reference layout, time zones, and the `==` vs `Equal` trap.
