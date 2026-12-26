---
title: "09 — Structs"
description: "Field alignment/padding, embedding composition, struct tags, zero-value-is-useful idiom, `struct{}` sets."
section: "Intermediate"
tags: ["structs"]
---

# 09 — Structs

Structs are Go's concrete building blocks for memory layout, domain modeling, and composition—with zero hidden object headers, vtables, or inheritance hierarchies. How you order fields, embed types, and design zero values directly dictates CPU cache utilization, allocation size, and API ergonomics. A staff Go engineer looks at a `struct` and immediately calculates its byte alignment, checks whether its zero value works without a constructor, and verifies whether any slice or map field breaks `==` comparability.

**Practice goal** · Design a comparable key for a record with tags.

## Quick prediction

What happens here, and why?

::code-wrapper{language="go"}
```go
type Record struct{ Tags []string }
```
::

<details>
<summary>Check your reasoning</summary>

`Record` cannot be compared with `==` or used as a `map` key. A struct is comparable if and only if **every** field is comparable, and `[]string` (a slice) is not comparable.

</details>

## Field Layout, Alignment & Padding

The Go compiler lays out struct fields sequentially in declaration order, inserting invisible **padding bytes** so 2-, 4-, and 8-byte fields start at aligned memory addresses. Ordering fields from largest to smallest eliminates wasted padding.

❌ **Naive (Alternating 1-byte and 8-byte fields — 24 bytes total)**:

::code-wrapper{language="go"}
```go
type MetricBad struct {
	Active bool  // 1 byte + 7 bytes padding
	Count  int64 // 8 bytes
	Pinned bool  // 1 byte + 7 bytes padding
} // unsafe.Sizeof(MetricBad{}) == 24
```
::

✅ **Pro Fix (Group fields largest-to-smallest — 16 bytes total, 33% smaller)**:

::code-wrapper{language="go"}
```go
type MetricGood struct {
	Count  int64 // 8 bytes
	Active bool  // 1 byte
	Pinned bool  // 1 byte + 6 bytes trailing padding
} // unsafe.Sizeof(MetricGood{}) == 16
```
::

**Why**: On 64-bit architectures, `int64` requires an 8-byte boundary; packing both `bool` fields after `Count` shares a single 8-byte word instead of burning two separate padded words.

## Struct Literals — Always Name Your Fields

Positional literals (`User{1, "Ada", true}`) silently break or misassign values whenever someone inserts or reorders a field. Named literals are order-independent and default omitted fields to their zero values:

::code-wrapper{language="go"}
```go
type User struct {
	ID       int64
	Name     string
	IsActive bool
}

u := User{ID: 42, Name: "Ada"} // IsActive defaults cleanly to false
```
::

## Embedding — Composition, Not Inheritance

Go has no subclassing. Embedding an unnamed field inside a struct **promotes** the inner type's fields and methods onto the outer struct while keeping the inner receiver completely independent (no virtual dispatch!).

::code-wrapper{language="go"}
```go
type AuditMeta struct{ CreatedBy string }
func (a AuditMeta) Author() string { return a.CreatedBy }

type Invoice struct {
	AuditMeta // embedded value: promotes CreatedBy and Author()
	AmountCents int64
}

inv := Invoice{AuditMeta: AuditMeta{CreatedBy: "billing-svc"}, AmountCents: 9900}
fmt.Println(inv.CreatedBy, inv.Author()) // promoted access!
```
::

### Embedding Interfaces — The Decorator Pattern

Embedding an interface inside a struct lets you intercept one method while automatically delegating every other interface method to an inner implementation:

::code-wrapper{language="go"}
```go
type ReadOnlyWriter struct {
	http.ResponseWriter // promotes Header() and WriteHeader() automatically
}

func (w ReadOnlyWriter) Write(b []byte) (int, error) {
	return len(b), nil // intercepts Write(), drops body bytes (e.g., for HEAD)
}
```
::

### Ambiguous Selectors (Diamond Embedding)

If two embedded types at the same depth both define a field or method `X`, accessing `outer.X` fails at compile time (`ambiguous selector`) unless you disambiguate explicitly (`outer.TypeA.X` or shadow `X` on `outer`).

## Struct Tags — Reflection Metadata

Struct tags are raw backtick string literals parsed at runtime by `encoding/json`, ORMs, and validators. Note that **only exported (Capitalized) fields** are visible to reflection packages!

| JSON Tag Option | Effect During `json.Marshal` |
| :--- | :--- |
| `` `json:"user_id"` `` | Renames JSON key to `"user_id"` |
| `` `json:"bio,omitempty"` `` | Omits key if value is empty (`""`, `0`, `false`, `nil`, empty slice/map) |
| `` `json:"born_at,omitzero"` `` | Go 1.24+: omits key if value is zero **or** `v.IsZero() == true` (fixes `time.Time{}!`) |
| `` `json:"-"` `` | Never marshals or unmarshals (use for secrets/passwords) |
| `` `json:"id,string"` `` | Wraps numbers/booleans in JSON quotes (`"9007199254740993"` for JS `int64` safety) |

::code-wrapper{language="go"}
```go
type Account struct {
	ID           int64     `json:"id,string"`
	Email        string    `json:"email"`
	PasswordHash string    `json:"-"`
	LastLoginAt  time.Time `json:"last_login_at,omitzero"` // Go 1.24+: omits zero time.Time!
}
```
::

## The Zero-Value-Is-Useful Idiom

In idiomatic Go, declaring `var x T` without calling a constructor should yield a valid, ready-to-use value whenever possible (just like `sync.Mutex`, `bytes.Buffer`, and `strings.Builder`).

::code-wrapper{language="go"}
```go
type HitCounter struct {
	mu   sync.Mutex // zero value is an unlocked mutex!
	hits int        // zero value is 0
}

func (c *HitCounter) Add() {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.hits++
}
```
::

Reserve `NewT(...)` constructors for types requiring external resources, background goroutines, mandatory credentials, or initialized maps/channels.

## `struct{}` — Zero-Byte Sets & Signal Channels

An empty struct `struct{}` occupies **0 bytes** of RAM (`unsafe.Sizeof(struct{}{}) == 0`). That makes `map[T]struct{}` Go's zero-overhead hash set and `chan struct{}` the standard zero-payload broadcast channel:

::code-wrapper{language="go"}
```go
seen := make(map[string]struct{}, 128)
seen["req-42"] = struct{}{} // 0 bytes stored for the value slot
if _, ok := seen["req-42"]; ok {
	// duplicate request detected
}
```
::

## Struct Comparability vs Custom `Equal`

Comparable structs work directly with `==` and as `map` keys. Once a struct contains a slice, map, or function field, `==` fails to compile. Avoid `reflect.DeepEqual` in production hot paths—it is ~50× slower and inspects unexported internal fields!

::code-wrapper{language="go"}
```go
type TagGroup struct {
	Name string
	Tags []string
}

func (g TagGroup) Equal(other TagGroup) bool {
	return g.Name == other.Name && slices.Equal(g.Tags, other.Tags)
}
```
::

## 💡 Tips & Tricks

- **Performance**: Run `fieldalignment ./…` on high-allocation request/row structs to pack fields and shrink heap footprint automatically.
- **Idiom (Go 1.24+ `omitzero`)**: Prefer `json:"ts,omitzero"` over `omitempty` for `time.Time` and custom value structs—`omitempty` historically failed to omit `time.Time{}` because structs had no "empty" definition in `encoding/json`!
- **Safety (No-Copy Guard)**: Embed `_ [0]sync.Mutex` (or a `noCopy` marker) in structs containing mutexes or state handles so `go vet -copylocks` flags accidental pass-by-value copies at compile time.
- **Idiom**: Use `map[T]struct{}` instead of `map[T]bool` for large sets—it saves 1 byte + alignment per bucket and clearly communicates "membership only, boolean value has no meaning."
- **Security**: Always tag credential/token fields with `` `json:"-"` `` and implement `LogValue() slog.Value` so accidental struct logging never leaks secrets.

## ⚠️ Edge Cases & Gotchas

- **Trap (Unexported fields silently vanish in `encoding/json`)**: `type Resp struct { status int }` marshals to `{}` with zero compiler warnings! Struct fields read via reflection (`json`, `yaml`, `sqlx`) **must** start with an uppercase letter.
- **Trap (Embedding `sync.Mutex` exposes `.Lock()` on your public API!)**: Writing `type Cache struct { sync.Mutex; ... }` promotes `Lock()` and `Unlock()` as exported methods on `Cache`. Always make mutexes named unexported fields (`mu sync.Mutex`).
- **Trap (Embedded `*T` pointer defaults to `nil`)**: `type Service struct { *Logger }` leaves `Service{}.Logger == nil`, causing promoted method calls to panic unless `Logger` is initialized or nil-safe.
- **Trap (Embedding a type with `MarshalJSON` hijacks the outer struct's JSON!)**: If you embed `time.Time` (or any type implementing `json.Marshaler`) directly inside an outer struct, `time.Time.MarshalJSON` is **promoted**, so `json.Marshal(outer)` serializes *only* the timestamp string and drops all your outer fields! Make `CreatedAt time.Time` a named field.
- **Trap (Zero-sized `struct{}` field at the END of a struct costs padding!)**: Placing `_ struct{}` as the **last** field of a non-empty struct adds 1–8 bytes of trailing padding so `&s.lastField` doesn't point past the allocation boundary! Place zero-sized marker fields **first** in the struct (`_ [0]sync.Mutex`).
- **Trap (`omitempty` drops valid `0` or `false` inputs)**: In PATCH/update payloads, `Count int `json:"count,omitempty"`` drops `count: 0`. Use `*int` (`nil` = omitted, `&0` = explicit zero).

## 🔍 Spot the Bug

Why does marshaling `OrderEvent` discard both `OrderID` and `Amount` and output only `"2026-05-01T12:00:00Z"`?

::code-wrapper{language="go"}
```go
type OrderEvent struct {
	OrderID string `json:"order_id"`
	Amount  int64  `json:"amount"`
	time.Time
}

func main() {
	ev := OrderEvent{OrderID: "ord_1", Amount: 500, Time: time.Date(2026, 5, 1, 12, 0, 0, 0, time.UTC)}
	b, _ := json.Marshal(ev)
	fmt.Println(string(b))
}
```
::

<details>
<summary>Answer</summary>

Embedding `time.Time` anonymously **promotes `time.Time.MarshalJSON()`** onto `OrderEvent`!

When `json.Marshal(ev)` checks whether `OrderEvent` implements `json.Marshaler`, it finds the promoted `MarshalJSON` method from `time.Time` and calls it—which serializes only the embedded `time.Time` as an RFC-3339 string and completely ignores `OrderID` and `Amount`.

**Fix**: Give `time.Time` an explicit field name (`Timestamp time.Time `json:"timestamp"``) instead of embedding it anonymously.

</details>

## 📚 What's Next

→ [10 — Pointers](/go/10-pointers) — escape analysis, value vs pointer receivers, nil pointer semantics, and when pointers help vs hurt performance.
