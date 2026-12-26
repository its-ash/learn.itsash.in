---
title: "14 — Generics"
description: "Type parameters, `~T` underlying-type matching, `cmp.Ordered`, `slices`/`maps` packages, generic type design."
section: "Intermediate"
tags: ["generics"]
---

# 14 — Generics

Before Go 1.18, writing a reusable `Filter`, `Set`, or `SyncMap` forced an ugly choice: copy-paste the function for every concrete type, or accept `any` and pay for heap boxing and runtime type assertions. Generics add compile-time **type parameters** constrained by interface type sets so one function or data structure works safely across `int`, `string`, or custom structs with zero `any` casts. Under the hood, the Go compiler uses **GCShape stenciling with dictionaries** — sharing machine code across pointer types of the same memory shape while generating specialized code for distinct value shapes like `int` vs `float64`.

**Practice goal** · Constrain a generic function with `~T` so custom domain types (`type UserID int64`) work seamlessly alongside built-in primitives.

## Quick prediction

What happens here, and why?

::code-wrapper{language="go"}
```go
func Same[T comparable](a, b T) bool { return a == b }

func main() {
	nan := math.NaN()
	fmt.Println(Same(nan, nan))
}
```
::

<details>
<summary>Check your reasoning</summary>

Prints `false`. `float64` satisfies `comparable` because `==` is syntactically valid on floats, **not** because equality is reflexive. By IEEE-754 rules, `NaN == NaN` is always `false` (and inserting `NaN` keys into a `map[T]V` creates orphaned entries you can never look up by key!).

</details>

## Generic Functions & Type Inference

Type parameters live in square brackets `[T Constraint]` right after the function or type name. At call sites, Go infers type arguments automatically whenever function arguments determine them unambiguously:

::code-wrapper{language="go"}
```go
func Filter[T any](items []T, keep func(T) bool) []T {
	var out []T
	for _, v := range items {
		if keep(v) {
			out = append(out, v)
		}
	}
	return out
}

evens := Filter([]int{1, 2, 3, 4}, func(n int) bool { return n%2 == 0 }) // T inferred as int
```
::

You only supply explicit type arguments when no parameter carries `T` (for example, `Zero[int]()`) or when passing `nil` leaves `T` ambiguous:

::code-wrapper{language="go"}
```go
func Zero[T any]() T {
	var z T
	return z
}

n := Zero[int]() // explicit [int] required — no input args to infer from
```
::

## Type Constraints, `~T`, and `cmp.Ordered`

In Go, constraints are interfaces that restrict which types `T` may take — either by requiring methods (`fmt.Stringer`), listing a **type union** (`int | int64 | float64`), or both.

Crucially, `int` in a constraint matches **only** bare `int`, rejecting domain types like `type Cents int`. Prefixing with tilde (`~int`) matches `int` **and** every defined type whose underlying type is `int`.

❌ **Naive (omits `~`, breaking named domain types)**:

::code-wrapper{language="go"}
```go
type Cents int64

func Double[T int | int64](v T) T { return v * 2 }
// Double(Cents(50)) -> COMPILE ERROR: Cents does not satisfy int | int64 (possibly missing ~ for int64)
```
::

✅ **Pro Fix (use `~` or stdlib `cmp.Ordered`)**:

::code-wrapper{language="go"}
```go
func Double[T ~int | ~int64](v T) T { return v * 2 }

func Clamp[T cmp.Ordered](v, lo, hi T) T {
	return min(max(v, lo), hi) // cmp.Ordered covers ~int*, ~uint*, ~uintptr, ~float*, ~string
}
```
::

**Why**: Production Go codebases heavily wrap primitives (`type UserID int64`, `type Duration int64`) for type safety; `~` lets generic math and ordering helpers accept them while preserving their exact return type `Cents` or `UserID`.

## `comparable` & Custom Method Constraints

| Constraint | Allowed Operations | Excludes |
|---|---|---|
| `any` | Assign, copy, pass, take address | `==`, `<`, `+`, method calls |
| `comparable` | `==`, `!=`, `map[T]V` key | Slices, maps, funcs, structs containing them |
| `cmp.Ordered` | `<`, `<=`, `>`, `>=`, `==`, `!=` | Structs, booleans, pointers, slices |
| `interface{ ~int; String() string }` | Arithmetic + `.String()` | Types lacking `int` underlying type or `String()` |

Combining `comparable` with struct containers lets you build type-safe sets without boxing keys into `any`:

::code-wrapper{language="go"}
```go
type Set[T comparable] map[T]struct{}

func NewSet[T comparable](vals ...T) Set[T] {
	s := make(Set[T], len(vals))
	for _, v := range vals {
		s[v] = struct{}{}
	}
	return s
}

func (s Set[T]) Has(v T) bool { _, ok := s[v]; return ok }
```
::

## Prefer Standard `slices` and `maps` (Go 1.21+)

Before writing your own `Contains`, `Clone`, or `Keys`, check the standard library's `slices`, `maps`, and `cmp` packages — they are optimized, handle edge cases (like `NaN` in `slices.Sort` and zeroing deleted pointer elements in `slices.Delete` to prevent memory leaks), and work with Go 1.23+ iterators.

::code-wrapper{language="go"}
```go
nums := []int{4, 1, 3, 1, 2}
slices.Sort(nums)                        // [1 1 2 3 4]
nums = slices.Compact(nums)              // [1 2 3 4] (deduplicates sorted runs)
idx, ok := slices.BinarySearch(nums, 3)  // idx=2, ok=true
```
::

::code-wrapper{language="go"}
```go
m := map[string]int{"a": 1, "b": 0, "c": 3}
maps.DeleteFunc(m, func(_ string, v int) bool { return v == 0 })
sortedKeys := slices.Sorted(maps.Keys(m)) // ["a", "c"] (Go 1.23+ iterator composition)
```
::

## When to Use Generics vs Interfaces

| Use Generics When... | Keep Concrete Types or Interfaces When... |
|---|---|
| Building data structures (`Set[T]`, `RingBuffer[T]`, `Pool[T]`) | A function is only ever called with one concrete type |
| Transforming slices/maps/channels of arbitrary element types | Different implementations run different code (`io.Reader`, `Store`) |
| Enforcing that two params or return values share exact concrete type `T` | You just want polymorphism across network/storage backends |

❌ **Anti-pattern (wrapping a single-method interface in unnecessary generics)**:

::code-wrapper{language="go"}
```go
func ReadAllGeneric[R io.Reader](r R) ([]byte, error) { return io.ReadAll(r) }
```
::

If `func ReadAll(r io.Reader)` doesn't return `R` or avoid a measurable hot-loop escape allocation, plain `io.Reader` is simpler and compiles faster.

## 💡 Tips & Tricks

- **Idiom**: Reach for `slices`, `maps`, and `cmp.Or` / `cmp.Compare` from the standard library before writing custom collection utilities.
- **Idiom**: Always add `~` (`~string`, `~int64`) on primitive type-set constraints unless you explicitly intend to forbid user-defined wrapper types.
- **Idiom**: Use `var zero T` inside generic functions whenever you need a clean zero value to return on `(zero, false)` or `(zero, err)` failure paths.
- **Performance**: Unlike `any`, generic slices `[]T` lay elements out contiguously in memory with zero per-element pointer boxing and compile-time type safety.

## ⚠️ Edge Cases & Gotchas

- **Methods cannot declare new type parameters**: A struct `Stack[T]` can have `(s *Stack[T]) Push(v T)`, but **cannot** define `(s *Stack[T]) Map[U any](fn func(T) U) []U` — Go prohibits method-level type parameters because interfaces can be satisfied dynamically at runtime. Write a package-level function `MapStack[T, U any](s *Stack[T], fn func(T) U)` instead.
- **Pointer-receiver method constraints trap**: If constraint `Setter` requires `Set(string)` implemented on pointer receiver `(*Config)`, passing `T = Config` fails compilation; `T` must be `*Config` (or use a two-parameter `type PtrSetter[T any] interface { *T; Set(string) }` pattern when generic code allocates `new(T)`).
- **Type-set interfaces cannot be used as variable types**: An interface containing `~int | ~float64` can **only** appear inside `[T MyConstraint]`, never as `var x MyConstraint` or a struct field.
- **Go 1.20+ `comparable` allows interface types**: `any` satisfies `comparable` at compile time, meaning `Same[any]([]int{1}, []int{1})` compiles — and **panics at runtime** when comparing two uncomparable dynamic values!

## 🔍 Spot the Bug

Why does this generic helper fail to compile, and what is the minimal fix?

::code-wrapper{language="go"}
```go
type Score float64

type Float interface {
	float32 | float64
}

func Average[T Float](vals []T) T {
	var sum T
	for _, v := range vals {
		sum += v
	}
	return sum / T(len(vals))
}

func main() {
	fmt.Println(Average([]Score{90.0, 95.0}))
}
```
::

<details>
<summary>Answer</summary>

Compile error: `Score does not satisfy Float (possibly missing ~ for float64 in Float)`.

`float32 | float64` without `~` matches only the built-in `float32` and `float64` types, rejecting `type Score float64`. Prefixing both terms with `~` matches any defined type whose underlying type is `float32` or `float64` (and remember to guard `len(vals) == 0` against `NaN` division by zero!):

::code-wrapper{language="go"}
```go
type Float interface {
	~float32 | ~float64
}
```
::

</details>

## 📚 What's Next

→ [15 — Error Handling](/go/15-error-handling) — `%w` wrapping chains, `errors.Is`/`errors.As`/`errors.AsType`, sentinel vs structured errors, `errors.Join`, and `panic` vs `error`.
