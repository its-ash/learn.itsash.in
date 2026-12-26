---
title: "Dart — Reified Generics, Bounds & Covariance"
description: "Runtime type info, bounded params, covariance soundness, `is T` vs `as T`."
section: "Advanced"
tags: ["generics"]
---

# Dart — Reified Generics, Bounds & Covariance

In Java or TypeScript, generic type arguments like `<int>` or `<User>` evaporate before the code runs — at runtime a `List<int>` is indistinguishable from a `List<String>`. Dart takes the opposite engineering path: generics are **reified**, meaning every object carries its exact concrete type arguments in memory at runtime. That gives you real runtime checks like `value is List<int>`, but Dart also makes generic classes **covariant by default** (`List<int>` counts as a `List<num>`), which means the compiler trades away write-soundness and inserts hidden runtime type checks on mutations that every pro knows how to spot and avoid.

**Practice goal** · Reject an invalid list write at compile time.

## Quick prediction

What happens here, and why?

::code-wrapper{language="dart"}
```dart
print(<int>[] is List<num>);
```
::

<details>
<summary>Check your reasoning</summary>

Prints `true`. Dart generics are reified and covariant: `<int>[]` remembers it is a `List<int>` at runtime, and because `int` is a subtype of `num`, `List<int>` is a subtype of `List<num>` (though trying to `.add(1.5)` through a `List<num>` reference will throw a runtime `TypeError`).

</details>

## Reified Generics — Types Survive at Runtime

Because the Dart VM and web compilers store a type-argument vector on every generic instance, `is`, `as`, and `.runtimeType` inspect the actual parameterized type — not an erased raw container.

| Capability | Erased Generics (Java / TS) | Reified Generics (Dart) |
| :--- | :--- | :--- |
| `items is List<int>` | Compile error — element type erased | **Works at runtime** ($O(1)$ type-vector check) |
| `<int>[].runtimeType` | `ArrayList` / `Array` | `List<int>` |
| `obj is T` inside `Box<T>` | Impossible without passing `Class<T>` token | **Works directly** against `T` |

::code-wrapper{language="dart"}
```dart
String describe(Object payload) => switch (payload) {
  List<int> xs => 'ints (sum=${xs.fold(0, (a, b) => a + b)})',
  List<String> ss => 'strings (${ss.join(", ")})',
  _ => 'other (${payload.runtimeType})',
};
```
::

Even inside a generic method or class, `T` is a live runtime type you can test with `is T` — eliminating unsafe blind casts:

**❌ Naive — Blind `as T` cast crashes on cache type mismatch**

::code-wrapper{language="dart"}
```dart
class BadCache {
  final _map = <String, Object>{'port': 8080};
  T read<T>(String key) => _map[key] as T; // read<String>('port') throws TypeError!
}
```
::

**✅ Pro Fix — Reified `is T` check with non-nullable bound**

::code-wrapper{language="dart"}
```dart
class SafeCache {
  final _map = <String, Object>{'port': 8080};
  T? read<T extends Object>(String key) =>
      _map[key] case final T hit ? hit : null; // returns null cleanly on mismatch
}
```
::

**Why:** Because `T` is reified in the method's type-argument register, pattern-matching `case final T hit` verifies the stored object's runtime type against `T` without throwing `TypeError`, while `T extends Object` prevents callers from passing nullable `String?` and confusing a missing key with a `null` value.

## Bounded Type Parameters — `extends Object` & F-Bounds

An unconstrained `<T>` implicitly defaults to `<T extends Object?>`, meaning `T` **can be `Null`**. Adding explicit upper bounds unlocks methods on `T` and tightens nullability.

::code-wrapper{language="dart"}
```dart
abstract interface class Identifiable {
  String get id;
}

Map<String, T> indexById<T extends Identifiable>(Iterable<T> items) =>
    {for (final item in items) item.id: item}; // `.id` is statically guaranteed on T
```
::

For self-referential comparisons (F-bounded polymorphism), constrain `T` to `Comparable<T>` so items can only compare against their own type:

::code-wrapper{language="dart"}
```dart
T maxOf<T extends Comparable<T>>(T a, T b) => a.compareTo(b) >= 0 ? a : b;
```
::

## The Covariance Soundness Trap — Safe to Read, Unsafe to Write

Dart makes class type parameters covariant: if `Dog extends Animal`, then `List<Dog>` is accepted wherever `List<Animal>` is expected. Reading `Animal`s out of a `List<Dog>` is completely safe, so read-only APIs work naturally — **writing** into a covariant view is a runtime time bomb.

**❌ Naive — Mutating through a widened `List<num>` parameter**

::code-wrapper{language="dart"}
```dart
void appendHalf(List<num> scores) => scores.add(0.5); // compiles cleanly!

final ints = <int>[1, 2];
appendHalf(ints); // 💥 Runtime TypeError: 'double' is not a subtype of 'int'
```
::

**✅ Pro Fix — Accept read-only `Iterable<num>` and return a new typed list**

::code-wrapper{language="dart"}
```dart
List<num> withHalf(Iterable<num> scores) => [...scores, 0.5];

final ints = <int>[1, 2];
final updated = withHalf(ints); // List<num> [1, 2, 0.5] — zero runtime crash
```
::

**Why:** To preserve heap integrity despite unsound covariance, the Dart compiler emits a hidden **caller/callee covariant parameter check** inside `List<T>.add(T value)` that tests the incoming `double` against the list's reified `int` type argument at runtime.

## Casting JSON Collections — `as List<int>` vs `.cast<int>()`

`jsonDecode('[1, 2, 3]')` always allocates a reified `List<dynamic>`, even when every element inside it is an `int`.

**❌ Naive — Direct generic cast on decoded JSON**

::code-wrapper{language="dart"}
```dart
final raw = jsonDecode('[1, 2, 3]'); // runtimeType is List<dynamic>
final ids = raw as List<int>; // 💥 TypeError: List<dynamic> is not a subtype of List<int>
```
::

**✅ Pro Fix — Eagerly validate elements into a fresh `List<int>`**

::code-wrapper{language="dart"}
```dart
final raw = jsonDecode('[1, 2, 3]') as List<dynamic>;
final ids = [for (final e in raw) e as int]; // reified List<int>, validated upfront!
```
::

**Why:** In reified Dart, a `List<dynamic>` container object has `dynamic` baked into its header's type vector and can never satisfy `is List<int>`, whereas a collection-`for` allocates a genuine `List<int>` and validates every element immediately (unlike `raw.cast<int>()`, which wraps a lazy proxy that defers `TypeError` crashes until later reads).

## 💡 Tips & Tricks

- **Safety**: Default to `<T extends Object>` instead of bare `<T>` on caches, repositories, and DI containers so `T?` unambiguously means *"absent"* rather than *"present with value `null`"*.
- **Performance**: Prefer `[for (final x in dynamicList) x as int]` or `List<int>.from(dynamicList)` over `dynamicList.cast<int>()`; `.cast<T>()` wraps the list in a `CastList` adapter that re-runs a runtime type check on **every** `list[i]` read.
- **Idiom**: Use `.whereType<T>()` to simultaneously filter and narrow a mixed collection into a strongly typed `Iterable<T>`:

::code-wrapper{language="dart"}
```dart
final mixed = <Object?>[1, 'skip', 2, null, 3];
final ints = mixed.whereType<int>().toList(); // List<int> [1, 2, 3]
```
::

- **Clarity**: Let Dart's bidirectional type inference fill in generic arguments from the left-hand side (`final ids = <int>[];` or `List<int> parse() => [];`) instead of repeating `<int>` on both sides.

## ⚠️ Edge Cases & Gotchas

- **Gotcha — Unannotated empty literals infer `dynamic` when untyped**: Writing `var items = [];` creates a `List<dynamic>`, disabling static type checks on every subsequent `.add(...)`; always write `final items = <String>[];`.
- **Gotcha — Contravariant function fields inside generic classes crash at runtime**: Storing or returning a callback like `void Function(T)` on a class `Box<T>` triggers a runtime `TypeError` when `Box<int>` is cast to `Box<num>`, because a `void Function(int)` is **not** a valid `void Function(num)`!

::code-wrapper{language="dart"}
```dart
class Handler<T> {
  final void Function(T) run;
  Handler(this.run);
}
Handler<num> h = Handler<int>((int x) => print(x.isEven));
// h.run; // 💥 Runtime TypeError on getter access!
```
::

- **Gotcha — Static members cannot see class type parameter `T`**: Each specialization (`Box<int>`, `Box<String>`) shares static fields across the class, so static factories must declare their own method type parameter (`static Box<U> of<U>(U v) => Box<U>(v)`).
- **Gotcha — Cannot instantiate `T()` directly**: Even with reified generics, `T` is a type argument, not a constructor tear-off; pass a factory function `T Function() create` when a generic class needs to construct instances.
- **Gotcha — No lower bounds (`super`) or declaration-site variance in stable Dart**: Dart does not currently enable `in`/`out` variance modifiers by default, so protect mutable generic containers behind `Iterable<T>` or read-only views at API boundaries.

## 🔍 Spot the Bug

This code compiles with zero analyzer warnings, yet crashes on the very last line when reading `sink.consume` — before the callback is even invoked! Why?

::code-wrapper{language="dart"}
```dart
class Sink<T> {
  void consume(T value) => print(value);
}

void main() {
  final Sink<Object> sink = Sink<String>();
  final fn = sink.consume; // 💥 TypeError right here!
  fn(42);
}
```
::

<details>
<summary>Answer</summary>

`Sink<String>` is covariantly assigned to `Sink<Object>`. Statically, tearing off `sink.consume` on a `Sink<Object>` promises a function of type `void Function(Object)`. At runtime, however, `Sink<String>.consume` has the reified signature `void Function(String)` — and function parameter types are **contravariant** (`void Function(String)` cannot accept any `Object`, so it is **not** a subtype of `void Function(Object)`). The VM rejects the tear-off immediately with a `TypeError`.

Avoid widening mutable/consumer generic classes (`Sink<Object> sink = Sink<String>()`), or accept `void Function(String)` directly instead of relying on class covariance for consumer types.

</details>
