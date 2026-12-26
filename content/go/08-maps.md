---
title: "08 — Maps"
description: "Hash map bucket layout, the non-addressable value trap, concurrent map fatal error, ordered map impl."
section: "Intermediate"
tags: ["maps"]
---

# 08 — Maps

Go's built-in `map[K]V` gives you fast $O(1)$ average hash lookups, per-instance randomized hash seeds against hash-flooding DoS attacks, and zero-boilerplate syntax. At the same time, maps enforce two unforgiving runtime invariants: map slots move in memory as tables grow (making values unaddressable), and unsynchronized concurrent writes crash the entire process without recovery. A senior Go engineer pictures a `map` variable as an 8-byte pointer to a dynamic runtime hash table (`SwissTable` in Go 1.24+, bucketed `hmap` in earlier releases) whose entries may relocate on any insert.

**Practice goal** · Separate absent inventory from zero inventory.

## Quick prediction

What happens here, and why?

::code-wrapper{language="go"}
```go
v, ok := map[string]int{"used": 0}["used"]
```
::

<details>
<summary>Check your reasoning</summary>

Sets `v = 0` and `ok = true`. Indexing a missing key also returns the value type's zero value (`0`), so the two-value "comma-ok" lookup is the only way to tell a stored `0` apart from an absent key.

</details>

## Hash Table Internals & Pre-Sizing

Under the hood, a `map[K]V` variable is a pointer to a runtime hash table header:
- **Randomized Seed**: Every map gets a fresh random hash seed at creation so attackers cannot craft collision-heavy payloads—and iteration order is randomized intentionally on every loop.
- **SIMD Metadata & Rehashing**: Go 1.24+ uses a **SwissTable** design (groups of 8 slots with 1-byte control metadata matched in parallel via SIMD/bitwise instructions; pre-1.24 used 8-slot `hmap` buckets with `tophash` arrays and overflow chains). When load thresholds are crossed, table capacity grows and entries migrate to new memory addresses.

Because rehashing allocates and copies slots repeatedly as a map grows from empty, pass a capacity hint whenever you know the approximate entry count:

::code-wrapper{language="go"}
```go
index := make(map[string]int64, len(records)) // pre-allocates table space upfront
for _, r := range records {
	index[r.ID] = r.Offset
}
```
::

## Nil Maps vs Empty Maps & Comma-OK

Reading or deleting from a `nil` map is completely safe, **writing** to a `nil` map panics immediately.

| Declaration | `m == nil` | Read (`m[k]`) / `delete` | Write (`m[k] = v`) |
| :--- | :--- | :--- | :--- |
| `var m map[string]int` | `true` | Returns `0` / no-op (safe) | ❌ **Runtime panic!** |
| `m := map[string]int{}` | `false` | Returns `0` / safe | ✅ Works |
| `m := make(map[string]int, 64)` | `false` | Returns `0` / safe | ✅ Works (pre-sized) |

❌ **Naive (Writing into an uninitialized `nil` map field)**:

::code-wrapper{language="go"}
```go
var counts map[string]int
counts["hits"]++ // panic: assignment to entry in nil map!
```
::

✅ **Pro Fix (Initialize with literal or `make`, check presence with `v, ok`)**:

::code-wrapper{language="go"}
```go
counts := make(map[string]int)
counts["hits"]++
if hits, ok := counts["misses"]; !ok {
	fmt.Println("no misses recorded:", hits) // hits=0, ok=false
}
```
::

**Why**: `var m map[K]V` allocates only a `nil` pointer with no backing table; `make` or `{}` allocates the runtime map header so writes have storage.

## The Non-Addressable Value Trap

Map entries are **not addressable**: you cannot write `&m[k]` or mutate a struct field in place (`m[k].Field = x`) because a subsequent map insert could rehash the table and relocate that slot, leaving a dangling pointer!

❌ **Naive (Mutating a struct field directly inside a map)**:

::code-wrapper{language="go"}
```go
type User struct{ Name string; Active bool }
users := map[int]User{1: {Name: "Ada"}}
users[1].Active = true // ❌ compile error: cannot assign to struct field in map
```
::

✅ **Pro Fix A (Read-modify-write for value maps — zero extra heap pointers)**:

::code-wrapper{language="go"}
```go
u := users[1]
u.Active = true
users[1] = u
```
::

✅ **Pro Fix B (Store `*User` pointers when mutating fields frequently)**:

::code-wrapper{language="go"}
```go
usersPtr := map[int]*User{1: {Name: "Ada"}}
if u, ok := usersPtr[1]; ok && u != nil {
	u.Active = true // ✅ dereferences *User on the heap
}
```
::

**Why**: In `map[int]*User`, the map value is an 8-byte pointer; reading `usersPtr[1]` returns that pointer value, allowing direct mutation of the heap-allocated `User` struct.

## Concurrent Map Access — Unrecoverable Fatal Crash

Go's map runtime sets an internal write flag during mutations. If another goroutine reads or writes concurrently, the runtime triggers a **fatal crash** (`fatal error: concurrent map read and map write`) that **cannot be caught by `recover()`**!

| Concurrency Pattern | Best Fit | Trade-off |
| :--- | :--- | :--- |
| **`sync.RWMutex` + `map[K]V`** | General concurrent workloads | Full compile-time type safety; write lock contends under heavy writes |
| **`sync.Map`** | Write-once/rarely, read-many across many cores | Lock-free read cache, but values are `any` (requires type assertions) |
| **Sharded `RWMutex` maps** | High-write multi-core caches | Splits lock contention across $N$ shards (e.g., 64 buckets) |

::code-wrapper{language="go"}
```go
type SafeStore[K comparable, V any] struct {
	mu sync.RWMutex
	m  map[K]V
}

func (s *SafeStore[K, V]) Get(k K) (V, bool) {
	s.mu.RLock()
	defer s.mu.RUnlock()
	v, ok := s.m[k]
	return v, ok
}

func (s *SafeStore[K, V]) Set(k K, v V) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.m[k] = v
}
```
::

## Map Key Rules — Compound Struct Keys Over Nested Maps

Any **comparable** type (`bool`, numbers, `string`, pointers, channels, fixed arrays `[N]T`, and structs whose fields are all comparable) can be a map key. Slices, maps, and functions are not comparable.

❌ **Naive (Nested maps requiring nil checks and double hashing)**:

::code-wrapper{language="go"}
```go
grid := map[int]map[int]string{}
if grid[x] == nil { grid[x] = map[int]string{} }
grid[x][y] = "target" // 2 map allocations, 2 hash lookups
```
::

✅ **Pro Fix (Flat comparable struct key)**:

::code-wrapper{language="go"}
```go
type Cell struct{ X, Y int }
grid := map[Cell]string{{X: x, Y: y}: "target"} // 1 map, 1 hash lookup!
```
::

**Why**: The compiler hashes `Cell{X, Y}` as a single contiguous value in one table lookup with zero inner-map `nil` boilerplate.

## Ordered Maps & Safe Iteration Mutations

Deleting keys while ranging over a map is explicitly guaranteed safe by the Go specification:

::code-wrapper{language="go"}
```go
for k, v := range sessions {
	if v.Expired() { delete(sessions, k) } // ✅ 100% safe during range
}
```
::

When you need deterministic **insertion-order** iteration, pair a lookup map with a key slice:

::code-wrapper{language="go"}
```go
type OrderedMap[K comparable, V any] struct {
	keys []K
	data map[K]V
}

func (m *OrderedMap[K, V]) Set(k K, v V) {
	if _, exists := m.data[k]; !exists {
		m.keys = append(m.keys, k)
	}
	m.data[k] = v
}
```
::

## 💡 Tips & Tricks

- **Performance**: Pre-size maps with `make(map[K]V, expectedCount)` to avoid repeated table allocations and rehashing spikes on hot paths.
- **Memory (`clear` vs `make`)**: `clear(m)` (Go 1.21+) removes all entries while **keeping** the allocated bucket memory for fast reuse; reassigning `m = make(map[K]V)` lets the GC reclaim massive shrunk maps!
- **Performance (Compiler Zero-Alloc Lookup)**: Writing `v := m[string(byteSlice)]` does **not** allocate a string on the heap—the Go compiler recognizes `m[string(b)]` and hashes the `[]byte` directly!
- **Idiom**: Use the standard library `maps` package (`maps.Clone`, `maps.Equal`, `maps.Copy`, `maps.Keys`, `maps.DeleteFunc`) instead of writing manual copy/compare loops.
- **Performance (GC Scanning)**: Maps whose keys and values contain **no pointers** (e.g., `map[[16]byte]int64` instead of `map[string]*Item`) are marked `noscan` by the GC, eliminating garbage collection pause overhead on multi-million-entry caches.

## ⚠️ Edge Cases & Gotchas

- **Trap (Maps never shrink their bucket arrays after `delete`)**: Inserting 5 million keys into a map and calling `delete` on all 5 million leaves the underlying multi-megabyte bucket array allocated forever! Fix: periodically copy remaining live keys into a freshly allocated `make(map[K]V, len(old))` and replace the old map reference.
- **Trap (`NaN` float keys become unretrievable ghosts)**: Because IEEE-754 defines `math.NaN() != math.NaN()`, inserting `m[math.NaN()] = 1` creates an entry that can **never** be fetched (`m[math.NaN()]` misses) or deleted with `delete(m, math.NaN())`—only `clear(m)` removes it! Never use unsanitized `float64` values as map keys.
- **Trap (Pointer keys compare memory addresses, not values)**: In `map[*string]int`, two distinct `*string` pointers holding `"admin"` are **two different keys**. Use value keys (`map[string]int`).
- **Trap (Inserting new keys during `range` has unspecified visibility)**: Unlike `delete` (which guarantees deleted keys won't appear later in the loop), keys inserted during `for k := range m` may or may not be visited during that pass.
- **Trap (Concurrent read + write crashes even if keys don't overlap)**: Goroutine A reading `m["a"]` while Goroutine B writes `m["b"]` is still a fatal data race because B's write can trigger a table rehash underneath A's read!

## 🔍 Spot the Bug

This cache worker periodically purges expired items, yet production memory usage climbs monotonically after traffic spikes and never drops back down. Why?

::code-wrapper{language="go"}
```go
var spikeCache = make(map[string][4096]byte)

func purgeExpired(expiredKeys []string) {
	for _, k := range expiredKeys {
		delete(spikeCache, k)
	}
}
```
::

<details>
<summary>Answer</summary>

Go maps **never shrink** their allocated hash table backing storage after `delete` (or `clear`)!

When a traffic spike inserts hundreds of thousands of 4 KB entries into `spikeCache`, the runtime allocates a massive backing table to hold them. Calling `delete(spikeCache, k)` zeroes the slots so referenced heap objects can be GC'd, **but the table's own bucket array (holding inline `[4096]byte` slots!) stays permanently allocated at peak watermark**.

**Fix**: Store pointers for large values (`map[string]*[4096]byte`) or rebuild the map when `len(spikeCache)` drops far below peak size by copying remaining live entries via `maps.Clone` into a newly sized map.

</details>

## 📚 What's Next

→ [09 — Structs](/go/09-structs) — field layout, embedding vs inheritance, struct tags, and the zero-value-is-useful idiom.
