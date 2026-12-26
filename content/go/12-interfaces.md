---
title: "12 — Interfaces"
description: "Interface internals `(type, value)`, the nil interface trap, consumer-side definition, accept-interfaces-return-structs."
section: "Intermediate"
tags: ["interfaces"]
---

# 12 — Interfaces

Interfaces decouple *what* your code needs from *who* provides it — letting the same HTTP handler, cache, or parser talk to Postgres in production and an in-memory map in unit tests without knowing the difference. Under the hood, a Go interface is not a mysterious abstract base class: it is a concrete two-word `(type, value)` header (`iface` or `eface`) where `type` points to a method dispatch table (`itab`) and `value` holds or points to the underlying data. Once you picture those two words clearly, Go's implicit satisfaction, zero-dependency mocking, and infamous nil-interface trap all become obvious.

**Practice goal** · Return a genuinely nil error from a success path without wrapping a typed nil pointer.

## Quick prediction

What happens here, and why?

::code-wrapper{language="go"}
```go
var p *int
var x any = p
fmt.Println(x == nil)
```
::

<details>
<summary>Check your reasoning</summary>

Prints `false`. An interface equals `nil` only when **both** its dynamic type and dynamic value are `nil`. Assigning `p` sets `x` to `(type=*int, value=nil)`, which has a non-nil type slot.

</details>

## Interface Internals — The `(type, value)` Header

Every non-empty interface value (`runtime.iface`) occupies 16 bytes on 64-bit machines:

| Slot | Size | What It Stores |
|---|---|---|
| `tab` (`type`) | 8 bytes | Pointer to `itab` holding concrete type metadata and resolved method pointers |
| `data` (`value`) | 8 bytes | Pointer to concrete value (often heap-allocated via escape analysis; direct pointer when Concrete is `*T`) |

Calling `s.Speak()` performs a single indirect jump through `s.tab.fun[0]` — fast enough for almost every boundary, though slightly slower than a direct static call because it inhibits inlining unless the compiler can devirtualize it.

::code-wrapper{language="go"}
```go
type Speaker interface{ Speak() string }

type Dog struct{ Name string }
func (d Dog) Speak() string { return d.Name + " barks" }

func greet(s Speaker) string {
	return s.Speak() // dispatches via s.tab -> Dog.Speak
}
```
::

## Implicit Satisfaction — No `implements` Keyword

Go checks interface satisfaction structurally at compile time. A type never declares `implements Speaker`; if the required methods exist on its method set, it satisfies the interface automatically — even across third-party packages or standard library types that know nothing about your code.

::code-wrapper{language="go"}
```go
type Celsius float64

func (c Celsius) String() string { return fmt.Sprintf("%.1f°C", c) }

// Compile-time assertion (zero runtime allocation):
var _ fmt.Stringer = Celsius(0)
```
::

If `Celsius` ever drops or changes `String()`, `var _ fmt.Stringer = Celsius(0)` fails compilation immediately rather than breaking distant callers later.

## The Nil Interface Trap — Go's #1 Gotcha

An interface is `nil` **only** when both `type == nil` and `value == nil`. Wrapping a typed `nil` pointer inside an interface populates the `type` word and produces a **non-nil** interface whose method calls risk a nil-pointer dereference.

| Expression | Internal `(type, value)` | `x == nil` |
|---|---|---|
| `var s Logger` | `(nil, nil)` | `true` |
| `var l *fileLogger = nil; var s Logger = l` | `(*fileLogger, nil)` | `false` |

❌ **Naive (returns typed nil pointer as interface)**:

::code-wrapper{language="go"}
```go
func getLogger(enabled bool) Logger {
	var l *fileLogger // nil *fileLogger
	if enabled {
		l = &fileLogger{}
	}
	return l // BUG: returns (type=*fileLogger, value=nil) when !enabled!
}
```
::

✅ **Pro Fix (return literal `nil` directly)**:

::code-wrapper{language="go"}
```go
func getLogger(enabled bool) Logger {
	if !enabled {
		return nil // true nil interface: (type=nil, value=nil)
	}
	return &fileLogger{}
}
```
::

**Why**: Returning `l` boxes `*fileLogger` into the `Logger` interface header's `tab` field, making `if logger != nil` evaluate to `true` in every caller.

## Consumer-Side Small Interfaces

In Java or C#, producers export 20-method `UserRepository` interfaces alongside their classes. In Go, **consumers** define tiny 1–3 method interfaces right where they are needed. Rob Pike's rule holds: *"The bigger the interface, the weaker the abstraction."*

❌ **Naive (producer exports bloated kitchen-sink interface)**:

::code-wrapper{language="go"}
```go
type Storage interface {
	Get(ctx context.Context, k string) (string, error)
	Set(ctx context.Context, k, v string) error
	Delete(ctx context.Context, k string) error
	Watch(ctx context.Context, prefix string) (<-chan string, error)
}
```
::

✅ **Pro Fix (consumer declares only the methods it calls)**:

::code-wrapper{language="go"}
```go
package cache

type GetterSetter interface {
	Get(ctx context.Context, key string) (string, error)
	Set(ctx context.Context, key, val string) error
}

type Cache struct{ store GetterSetter }
```
::

**Why**: Any Redis client, SQL store, or 5-line test fake that implements `Get` and `Set` now plugs into `Cache` with zero shared imports or unused stub methods.

## Accept Interfaces, Return Concrete Structs

Accepting narrow interfaces makes functions easy to call and test; returning concrete structs gives callers direct field access and lets you add new methods later without breaking existing implementations.

❌ **Naive (accepts concrete `*os.File`, returns opaque interface)**:

::code-wrapper{language="go"}
```go
func ParseReport(f *os.File) ReportReader {
	data, _ := io.ReadAll(f) // untestable without touching disk!
	return &Report{Raw: data}
}
```
::

✅ **Pro Fix (accept `io.Reader`, return `*Report`)**:

::code-wrapper{language="go"}
```go
func ParseReport(r io.Reader) (*Report, error) {
	data, err := io.ReadAll(r) // accepts *os.File, *bytes.Buffer, strings.Reader, net.Conn
	if err != nil {
		return nil, err
	}
	return &Report{Raw: data}, nil
}
```
::

## Interface Composition & `any`

Small single-method interfaces snap together via embedding, exactly how `io` builds `ReadWriteCloser`:

::code-wrapper{language="go"}
```go
type ReadWriteCloser interface {
	io.Reader
	io.Writer
	io.Closer
}
```
::

The predeclared `any` alias (`interface{}`) requires **zero** methods, so every value satisfies it (`runtime.eface`). Reserve `any` for genuine serialization or formatting boundaries (`json.Marshal`, `fmt.Printf`) — when you know the behavior or shape you need, use a narrow interface or generics instead so the compiler keeps type-checking your code.

## Production Pattern — Minimal Fakes Over Mocking Frameworks

Because consumer interfaces have 1–2 methods, unit tests use tiny inline structs or function types instead of reflection-heavy mocking libraries:

::code-wrapper{language="go"}
```go
type UserFinder interface {
	FindUser(ctx context.Context, id int64) (*User, error)
}

type fakeFinder map[int64]*User

func (f fakeFinder) FindUser(_ context.Context, id int64) (*User, error) {
	if u, ok := f[id]; ok {
		return u, nil
	}
	return nil, errors.New("not found")
}
```
::

## 💡 Tips & Tricks

- **Idiom**: Define interfaces in the **consumer** package with 1–3 methods (`io.Reader`, `http.Handler`), and compose larger capabilities by embedding smaller interfaces.
- **Idiom**: Accept interfaces in parameters (`io.Reader`) and return concrete types (`*Report`, `error`) so callers never have to type-assert your return values.
- **Safety**: Add `var _ MyInterface = (*MyStruct)(nil)` near concrete implementations to catch signature drift at compile time with zero runtime cost.
- **Debug**: Whenever a function returns an interface (`error`, `io.Closer`), return literal `nil` on empty/no-error branches — never return a typed pointer variable that might be `nil`.
- **Performance**: Boxing a concrete value into an interface often causes it to escape to the heap; keep hot inner loops on concrete types or generics.

## ⚠️ Edge Cases & Gotchas

- **Pointer vs value method sets**: Value `T` only has `(T)` value-receiver methods, whereas `*T` has both `(T)` and `(*T)` methods. If `Speak()` has receiver `(d *Dog)`, `var s Speaker = Dog{}` fails to compile — pass `&Dog{}`.
- **Uncomparable dynamic types panic on `==`**: Comparing two interface values with `==` works when both hold ints or pointers, but **panics at runtime** if both hold the same uncomparable dynamic type (`slice`, `map`, or `func`):

::code-wrapper{language="go"}
```go
var a, b any = []int{1}, []int{1}
_ = (a == b) // PANIC: runtime error: comparing uncomparable type []int
```
::

- **Nil pointer receiver calls**: Calling `s.Speak()` when `s` holds `(*Dog, nil)` does **not** panic at dispatch if `Speak` has a pointer receiver `(d *Dog)` — `d` simply arrives as `nil` inside the method. If `Speak` has a value receiver `(d Dog)`, the runtime auto-dereferences the nil pointer and panics immediately.
- **Struct-embedded interfaces**: `type Wrapper struct { io.Reader }` satisfies `io.Reader` at compile time even when the `Reader` field is left uninitialized (`nil`), panicking as soon as `Wrapper.Read` is called.

## 🔍 Spot the Bug

What does this program print, and why is it dangerous?

::code-wrapper{language="go"}
```go
type AppErr struct{ Msg string }
func (e *AppErr) Error() string { return e.Msg }

func validate(age int) error {
	var err *AppErr
	if age < 0 {
		err = &AppErr{Msg: "negative age"}
	}
	return err
}

func main() {
	fmt.Println(validate(25) != nil)
}
```
::

<details>
<summary>Answer</summary>

It prints `true`!

Even though `age` is `25` (valid), `validate` returns `err` (a `nil` pointer of concrete type `*AppErr`) into an `error` interface return slot. That produces `(type=*AppErr, value=nil)`, which is **not** equal to `nil`. Any caller checking `if err := validate(25); err != nil` treats valid input as a failure — and calling `err.Error()` crashes with a nil-pointer dereference when `e.Msg` is read.

Fix: return `nil` directly on the happy path, and construct `&AppErr{...}` only when failing:

::code-wrapper{language="go"}
```go
func validate(age int) error {
	if age < 0 {
		return &AppErr{Msg: "negative age"}
	}
	return nil
}
```
::

</details>

## 📚 What's Next

→ [13 — Type Assertions & Type Switches](/go/13-type-assertions-and-switches) — comma-ok assertions, type switch dispatch, interface-to-interface capability checks, and JSON's `float64` trap.
