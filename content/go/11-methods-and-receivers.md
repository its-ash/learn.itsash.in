---
title: "11 — Methods & Receivers"
description: "Value vs pointer semantics, consistency rule, nil receiver methods, method promotion, builder pattern."
section: "Intermediate"
tags: ["methods", "receivers"]
---

# 11 — Methods & Receivers

Go replaces classes and `this`/`self` keywords with **methods**: ordinary functions bound to an explicit receiver parameter declared right before the method name. Under the hood, the compiler compiles `c.Inc()` directly into a regular function call `(*Counter).Inc(&c)`, passing the receiver as argument zero with zero hidden dynamic dispatch unless called through an interface. A pro Go engineer chooses value vs pointer receivers deliberately across an entire type—knowing that one mismatched receiver breaks interface satisfaction, copies mutexes, or silently throws away state updates.

**Practice goal** · Update a counter through a pointer receiver.

## Quick prediction

What happens here, and why?

::code-wrapper{language="go"}
```go
func (c Counter) Inc() { c++ }
```
::

<details>
<summary>Check your reasoning</summary>

Leaves the caller's `Counter` unchanged! A value receiver `(c Counter)` passes a **copy** of the value into `Inc()`, so `c++` increments the local stack copy and discards it on return. Use a pointer receiver `(c *Counter)` to mutate the caller's variable.

</details>

## Value vs Pointer Receivers

Choosing between `(t T)` and `(t *T)` determines whether the method receives a **isolated copy** or the **address of the original value**.

| Dimension | Value Receiver `(t T)` | Pointer Receiver `(t *T)` |
| :--- | :--- | :--- |
| **Mutations** | Local to the method (caller unaffected) | Mutates caller's original instance in place |
| **Call overhead** | Copies `sizeof(T)` bytes | Copies one 8-byte memory address |
| **Concurrency** | Safe to read concurrently if `T` holds no shared pointers/slices | Requires synchronization (`sync.Mutex` / `atomic`) if shared |
| **`nil` receiver** | Panics at call site if called via `nil` `*T` | Can explicitly check `if t == nil` and handle gracefully |
| **Best for** | Small immutable values (`time.Time`, `Point`, `Celsius`) | Stateful services, mutex-bearing structs, structs > ~64 bytes |

❌ **Naive (Mutating fields on a value receiver)**:

::code-wrapper{language="go"}
```go
type Wallet struct{ cents int64 }

func (w Wallet) Deposit(amt int64) {
	w.cents += amt // mutates temporary copy — caller's Wallet stays 0!
}
```
::

✅ **Pro Fix (Pointer receiver for any state mutation)**:

::code-wrapper{language="go"}
```go
type Wallet struct{ cents int64 }

func (w *Wallet) Deposit(amt int64) {
	w.cents += amt // mutates original Wallet via pointer
}
```
::

**Why**: Go passes every receiver by value; passing `*Wallet` copies the 8-byte address so writes through `w.cents` land in the caller's `Wallet`.

## The Receiver Consistency Rule

**If any method on a type needs a pointer receiver, give ALL methods on that type pointer receivers.** Mixing value and pointer receivers splits your type's method set in half and causes confusing compile errors when assigning values to interfaces.

::code-wrapper{language="go"}
```go
type Account struct{ balance int64 }

func (a *Account) Balance() int64     { return a.balance } // pointer (consistent!)
func (a *Account) Deposit(v int64)    { a.balance += v }   // pointer
```
::

## Method Sets & Compile-Time Interface Guards

At a direct variable call site, Go provides ergonomic syntactic sugar (`c.Deposit(50)` automatically takes `(&c).Deposit(50)` if `c` is an addressable variable). **Interfaces do not get that sugar**:

- **Method set of `T`**: value-receiver `(T)` methods **only**.
- **Method set of `*T`**: **all** methods (`(T)` + `(*T)`).

Verify interface compliance at compile time with a zero-allocation blank-identifier assertion right below your type definition:

::code-wrapper{language="go"}
```go
type Saver interface{ Save() error }
type Doc struct{ ID string }
func (d *Doc) Save() error { return nil }

var _ Saver = (*Doc)(nil) // zero-cost compile-time assertion that *Doc implements Saver
```
::

### Unaddressable Values Cannot Call Pointer Methods

When a value has no stable memory address—such as a temporary struct literal, a function return value, or a `map[K]V` entry—the compiler refuses to auto-take `&v` for pointer-receiver calls:

::code-wrapper{language="go"}
```go
// Wallet{}.Deposit(100) // ❌ compile error: cannot call pointer method on Wallet literal
m := map[string]Wallet{"main": {}}
// m["main"].Deposit(100) // ❌ compile error: map entries are not addressable!

mPtr := map[string]*Wallet{"main": {}}
mPtr["main"].Deposit(100) // ✅ *Wallet stored in map is already a pointer
```
::

## Nil-Safe Pointer Receivers (The Null-Object Pattern)

Unlike Java or C# where `null.method()` immediately throws a `NullPointerException`, calling a pointer-receiver method on a `nil` `*T` in Go **enters the method normally** with `receiver == nil`! Recursive structures like trees and linked lists use this for ultra-clean traversal:

::code-wrapper{language="go"}
```go
type IntTree struct {
	Val         int
	Left, Right *IntTree
}

func (t *IntTree) Contains(target int) bool {
	if t == nil {
		return false // handles empty tree & leaf children cleanly!
	}
	if target == t.Val {
		return true
	}
	if target < t.Val {
		return t.Left.Contains(target)
	}
	return t.Right.Contains(target)
}
```
::

## Method Promotion, Shadowing & No Virtual Dispatch

Embedding a struct promotes its methods to the outer struct, and defining a method with the same name on the outer struct **shadows** the inner method. Crucially, Go has **no virtual method inheritance**: when a promoted method on `Base` runs, its receiver is still `Base`—it will **never** dynamically dispatch back into `Derived`!

::code-wrapper{language="go"}
```go
type Base struct{}
func (b Base) Role() string  { return "guest" }
func (b Base) Greet() string { return "hi " + b.Role() } // ALWAYS calls Base.Role()!

type Admin struct{ Base }
func (a Admin) Role() string { return "admin" }

// Admin{}.Greet() returns "hi guest", NOT "hi admin"!
```
::

## Methods on Non-Struct Named Types & Method Values

You can attach methods to **any named type** defined in the current package (scalars, slices, functions—like `http.HandlerFunc`!), and you can bind a method as a first-class closure (**method value**):

::code-wrapper{language="go"}
```go
type HandlerFunc func(msg string) error
func (f HandlerFunc) Handle(msg string) error { return f(msg) }

// Method value: binds receiver `w` into a `func(int64)` closure!
w := &Wallet{}
applyDeposit := w.Deposit
applyDeposit(500) // calls (*Wallet).Deposit(w, 500)
```
::

### Fluent Builder Pattern with Pointer Receivers

Chaining configuration steps cleanly mutates a builder via pointer receivers and finishes with a value or validated `(T, error)`:

::code-wrapper{language="go"}
```go
type ReqBuilder struct{ method, url string }

func (b *ReqBuilder) Method(m string) *ReqBuilder { b.method = m; return b }
func (b *ReqBuilder) URL(u string) *ReqBuilder    { b.url = u; return b }

req := (&ReqBuilder{}).Method("POST").URL("https://example.com").url
```
::

## 💡 Tips & Tricks

- **Idiom**: Keep receiver variable names 1–2 letters matching the type name (`w *Wallet`, `s *Server`), identical across every method on the type—never use `this` or `self`.
- **Safety**: Add `var _ MyInterface = (*MyType)(nil)` in the package defining `MyType` so interface signature drift breaks compilation immediately where the type lives.
- **Idiom**: Attach methods to `func` types (just like `net/http.HandlerFunc`) to let plain functions satisfy single-method interfaces without wrapper structs.
- **Performance**: Beware passing method values (`fn := svc.Process`) in tight loops—creating a bound method value closure allocates a small closure struct on the heap if `fn` escapes!
- **Safety**: If a struct contains `sync.Mutex`, **even read-only getters** must use pointer receivers `(s *Store)`—a value receiver copies the struct (and its `sync.Mutex` bytes!) on every call, triggering `go vet -copylocks` errors and data races.

## ⚠️ Edge Cases & Gotchas

- **Trap (Method values capture value receivers by snapshot at bind time!)**: If `func (c Counter) Val() int` has a **value** receiver, writing `fn := c.Val; c.Inc(); fmt.Println(fn())` prints the **old** value of `c` copied at the moment `c.Val` was evaluated!
- **Trap (No virtual override in embedded structs)**: Calling `derived.OuterTemplateMethod()` promoted from an embedded `Base` executes with `Base` as the receiver and never calls `Derived`'s shadowed helper methods. Pass an explicit interface into `Base` when you want Strategy/Template polymorphism.
- **Trap (`String() string` on pointer receiver missed when printing values)**: If you define `func (u *User) String() string` on `*User`, calling `fmt.Println(User{Name: "Ada"})` (a non-addressable value passed as `any`) does **not** invoke `String()` because `User`'s method set lacks pointer-receiver methods! Define `String()` on value receivers for value types, or pass `&u`.
- **Trap (Infinite recursion inside `String()` method)**: Calling `fmt.Sprintf("%v", u)` inside `func (u User) String() string` calls `u.String()` recursively until stack overflow! Format fields explicitly or convert `type raw User; fmt.Sprintf("%+v", raw(u))`.
- **Trap (Cannot define methods on types from another package or unnamed types)**: `func (s []string) Join()` and `func (t time.Time) Custom()` both fail to compile; declare a local named type (`type Tags []string`) first.

## 🔍 Spot the Bug

What does `fmt.Println(fn())` print here, and why?

::code-wrapper{language="go"}
```go
type Score struct{ pts int }

func (s Score) Current() int { return s.pts }
func (s *Score) Add(n int)   { s.pts += n }

func main() {
	s := Score{pts: 10}
	fn := s.Current
	s.Add(50)
	fmt.Println(fn())
}
```
::

<details>
<summary>Answer</summary>

Prints **`10`**, not `60`!

1. `Score` violates the **Receiver Consistency Rule**: `Current()` has a value receiver `(s Score)` while `Add()` has a pointer receiver `(s *Score)`.
2. Evaluating the method value expression `fn := s.Current` immediately evaluates and **copies** the value receiver `s` (`Score{pts: 10}`) into the closure's captured state.
3. `s.Add(50)` mutates `s.pts` to `60`, but `fn()` still holds its frozen `Score{pts: 10}` snapshot!

**Fix**: Follow the Receiver Consistency Rule—change `Current()` to a pointer receiver `func (s *Score) Current() int` so `s.Current` captures the pointer `&s` and observes `60`.

</details>

## 📚 What's Next

→ [12 — Interfaces](/go/12-interfaces) — implicit satisfaction, the nil interface trap, interface internals, and the "accept interfaces, return structs" idiom.
