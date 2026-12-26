---
title: "Dart — Classes, Sealed Hierarchies & Mixin Composition"
description: "Const canonicalization, sealed exhaustiveness, mixin linearization, factories."
section: "Intermediate"
tags: ["classes", "objects"]
---

# Dart — Classes, Sealed Hierarchies & Mixin Composition

Dart's object model blends nominal single inheritance with compile-time `const` canonicalization, algebraic `sealed` type hierarchies, linearized mixins, and zero-cost static extensions. Mastering these building blocks lets you eliminate invalid states at compile time in domain models and rebuild Flutter UI trees with near-zero heap allocation. Under the hood, a pro pictures every regular class as **an implicit interface**, every `const` instance as a deduplicated pointer in the VM's constant pool, and every `with` clause as a compiler-synthesized superclass chain resolved strictly from left to right.

**Practice goal** · Reject February 29 in a non-leap year.

## Quick prediction

What happens here, and why?

::code-wrapper{language="dart"}
```dart
print(DateTime(2025, 2, 29));
```
::

<details>
<summary>Check your reasoning</summary>

Prints `2025-03-01 00:00:00.000` without throwing! Dart's `DateTime` generative constructor normalizes out-of-range calendar fields by rolling overflow into the next month. To validate strict calendar dates in a factory constructor, compare `dt.year == y && dt.month == m && dt.day == d` after construction.

</details>

## `const` Constructors, Canonicalization & Value Equality

A `const` constructor requires every field to be `final` and has no runtime body. When invoked in a `const` context, the compiler interns identical instances into a single canonical object in read-only memory (`identical(a, b) == true`).

However, non-`const` allocations create distinct heap objects—and Dart's default `==` checks **object identity**, not field values!

**❌ Naive Beginner Snippet — Missing `==` and `hashCode` on Value Objects**

::code-wrapper{language="dart"}
```dart
class Money {
  final int cents;
  const Money(this.cents);
}

print(Money(500) == Money(500)); // false! Different heap instances
print({Money(500), Money(500)}.length); // 2! Duplicate entries in Set/Map
```
::

**✅ Pro Fix — Override `==` & `Object.hash` Together (or Use a Record)**

::code-wrapper{language="dart"}
```dart
class Money {
  final int cents;
  final String currency;
  const Money(this.cents, this.currency);

  @override
  bool operator ==(Object other) =>
      identical(this, other) ||
      (other is Money && cents == other.cents && currency == other.currency);

  @override
  int get hashCode => Object.hash(cents, currency);
}
```
::

**Why**: Hash-based collections (`Set`, `Map`) probe buckets via `hashCode` first and confirm hits via `==`. Checking `identical(this, other)` short-circuits `const` canonicalized instances in `O(1)`, while `Object.hash` mixes field hashes consistently across VM runs.

## `sealed` Hierarchies & Dart 3 Class Modifiers

Dart 3 introduced explicit class modifiers to lock down library boundaries and unlock algebraic data types:

| Modifier | Construct? | `extends` Outside Library? | `implements` Outside Library? | Exhaustive `switch`? |
|---|---|---|---|---|
| `sealed` | No (implicitly abstract) | No | No | **Yes** |
| `final` | Yes | No | No | No |
| `interface` | Yes | No | Yes | No |
| `base` | Yes | Yes (forces `base`/`final`) | No | No |

Because all direct subtypes of a `sealed` class must live in the **same library**, the compiler knows the complete closed universe of cases:

::code-wrapper{language="dart"}
```dart
sealed class AuthState { const AuthState(); }
final class SignedOut extends AuthState { const SignedOut(); }
final class SignedIn extends AuthState {
  final String userId;
  const SignedIn(this.userId);
}

String labelFor(AuthState state) => switch (state) {
  SignedOut() => 'Guest',
  SignedIn(:final userId) => 'User #$userId', // destructured, no default needed!
};
```
::

## Mixins — Left-to-Right Linearization & `on` Constraints

Dart uses single class inheritance, using `mixin` declarations applied with `with` to share behavior horizontally. Mixins cannot declare generative constructors, and multiple mixins linearize **left to right**—the **rightmost** mixin sits closest to your class and wins method collisions!

::code-wrapper{language="dart"}
```dart
class Base { String tag() => 'Base'; }
mixin A on Base { @override String tag() => '${super.tag()} -> A'; }
mixin B on Base { @override String tag() => '${super.tag()} -> B'; }

class WidgetNode extends Base with A, B {}

void main() => print(WidgetNode().tag()); // 'Base -> A -> B'
```
::

**Why**: The compiler desugars `class WidgetNode extends Base with A, B` into an anonymous superclass chain `(Base + A) + B -> WidgetNode`. Because `B` wraps `Base + A`, `super.tag()` inside `B` dispatches up to `A.tag()`, which in turn dispatches up to `Base.tag()`.

## Factory Constructors — Validation, Caching & Subtype Dispatch

Generative constructors always allocate a fresh instance of their exact class and cannot return early before initializing fields. A `factory` constructor acts like a static creator: it has no `this`, can validate inputs, return cached singletons, or return a private subtype.

::code-wrapper{language="dart"}
```dart
class StrictDate {
  final DateTime value;
  StrictDate._(this.value);

  factory StrictDate(int y, int m, int d) {
    final dt = DateTime(y, m, d);
    if (dt.year != y || dt.month != m || dt.day != d) {
      throw ArgumentError('Invalid calendar date: $y-$m-$d');
    }
    return StrictDate._(dt);
  }
}
```
::

## Enhanced Enums & Static Extension Methods / Extension Types

Enhanced `enum` declarations support `final` fields, `const` constructors, methods, interfaces, and exhaustive `switch` expressions:

::code-wrapper{language="dart"}
```dart
enum HttpStatus {
  ok(200), notFound(404), serverError(500);

  final int code;
  const HttpStatus(this.code);
  bool get isSuccess => code >= 200 && code < 300;
}
```
::

**Extension methods** add helper APIs to existing types statically, while Dart 3.3+ **`extension type`** wraps an underlying representation with **zero runtime wrapper allocation** (erased at compile time—ideal for type-safe IDs or FFI/JS interop):

::code-wrapper{language="dart"}
```dart
extension type const UserId(String raw) {
  bool get isValid => raw.startsWith('usr_');
}

void deleteUser(UserId id) => print('Deleting ${id.raw}');
// deleteUser('usr_123'); // ✗ compile error: String isn't assignable to UserId!
```
::

## 💡 Tips & Tricks

- **Performance**: Mark immutable data classes and stateless config objects with `const` constructors so repeated literals share a single canonical pointer and allow Flutter to short-circuit widget subtree rebuilds.
- **Safety**: Prefer `extension type` over raw `String` or `int` primitives for domain identifiers (`UserId`, `OrderId`)—you get compile-time type safety with zero heap wrapper overhead.
- **Idiom**: Use forwarding `super.field` parameters (`Dog(super.name);`) in subclass constructors instead of repeating types and `: super(name)` initializer boilerplate.
- **Safety**: Pair `sealed` union bases with `final` leaf classes so external callers cannot subclass your leaf variants and sneak unexpected state past your pattern matches.

## ⚠️ Edge Cases & Gotchas

- **Gotcha — `_` Privacy Is Library-Scoped, Not Class-Scoped**: Every class or top-level function inside the same `.dart` file (including `part` files) can read and mutate `_private` fields of any other class in that library.
- **Gotcha — Every Class Is an Implicit Interface**: Unless marked `base`, `final`, or `sealed`, any external user can write `class FakeRepo implements YourConcreteRepo`, bypassing your constructors and private invariants completely.
- **Gotcha — Extension Methods Dispatch Statically**: Extensions resolve using the variable's **static compile-time type**, never `runtimeType`, and never run on `dynamic` receivers (calling an extension method on `dynamic` throws `NoSuchMethodError`!).
- **Gotcha — Never Put `_` Wildcards on `sealed` Switches**: Adding `_ => ...` silences the compiler when you add a new subtype later, turning a guaranteed compile error into a silent production bug.

## 🔍 Spot the Bug

What does this snippet print—and why doesn't `DogGreet` run?

::code-wrapper{language="dart"}
```dart
class Animal {}
class Dog extends Animal {}

extension AnimalGreet on Animal { String hi() => 'generic animal'; }
extension DogGreet on Dog { String hi() => 'woof!'; }

void main() {
  final Animal pet = Dog();
  print(pet.hi());
}
```
::

<details>
<summary>Answer</summary>

It prints **`generic animal`**, not `'woof!'`.

Unlike instance methods—which dispatch virtually via the object's runtime vtable (`Dog`)—Dart **extension methods resolve purely at compile time** based on the receiver's static type (`Animal`). The compiler rewrites `pet.hi()` directly to the static call `AnimalGreet(pet).hi()`. If behavior must vary polymorphically by subtype at runtime, define a real method on `Animal` or switch exhaustively over a `sealed class Animal`.

</details>
