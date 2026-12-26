---
title: "Dart — Variables, Type System & Memory Semantics"
description: "`const` canonicalization, `late` lazy init, platform-dependent `int`, records."
section: "Foundations"
tags: ["variables", "data", "types"]
---

# Dart — Variables, Type System & Memory Semantics

In Dart, every variable holds an **object reference** (even numbers and booleans conceptually inherit from `Object`), while the compiler unboxes primitives into raw CPU registers whenever nullability and control flow allow. Choosing between `var`, `final`, `const`, and `late` isn't mere style — it tells the compiler whether an object lives once in the read-only binary snapshot (`const`), allocates on the garbage-collected heap (`final`/`var`), or defers execution behind a hidden lazy initialization sentinel (`late`). Understanding these memory and platform guarantees eliminates mutation leaks, Web 53-bit integer corruption, and UTF-16 emoji slicing bugs.

**Practice goal** · Represent three prices in integer cents to sum them without floating-point drift, and distinguish reference locking (`final`) from deep compile-time canonicalization (`const`).

## Quick prediction

What happens here, and why?

::code-wrapper{language="dart"}
```dart
print(0.1 + 0.2 == 0.3);
print((10 + 20) == 30);
```
::

<details>
<summary>Check your reasoning</summary>

Prints `false`, then `true`. `0.1` and `0.2` are IEEE-754 binary64 `double` values whose base-2 fractions round to `0.30000000000000004`. Always store financial amounts in minor integer units (cents/paise) rather than `double`.

</details>

## `var`, `final`, `const` & `late` — What Lives Where

Dart separates **type inference**, **reference reassignment**, **deep compile-time immutability**, and **deferred evaluation** into four orthogonal modifiers:

| Modifier | Reassignable? | Deeply Immutable? | Evaluated When? | Memory Footprint |
|---|---|---|---|---|
| `var x = [1];` | Yes (same static type `List<int>`) | No | Runtime | Fresh heap allocation |
| `final x = [1];` | No (reference locked) | **No** (`x.add(2)` works!) | Runtime | Fresh heap allocation |
| `const x = [1];` | No | **Yes** (`x.add(2)` throws) | Compile time | **Zero runtime alloc** (shared canonical snapshot instance) |
| `late final x = load();` | No | Depends on value | **First read** at runtime | Heap slot + lazy sentinel flag |

### `const` Canonicalization vs Heap Allocation

Every `const` object with identical fields is deduplicated by the compiler across your entire application — critical in Flutter where `const` widgets skip rebuild allocations completely:

::code-wrapper{language="dart"}
```dart
class Rgb {
  final int r, g, b;
  const Rgb(this.r, this.g, this.b);
}

void main() {
  print(identical(const Rgb(255, 0, 0), const Rgb(255, 0, 0))); // true (1 shared instance)
  print(identical(Rgb(255, 0, 0), Rgb(255, 0, 0)));             // false (2 heap objects)
}
```
::

### The `final` Collection Mutation Trap

Beginners routinely mark a `List` or `Map` as `final` expecting nobody can mutate its elements.

**❌ Naive — Assuming `final` freezes a collection (or wrapping a still-mutable source):**

::code-wrapper{language="dart"}
```dart
final source = [1, 2];
final view = List.unmodifiable(source); // Note: in Dart 3, List.unmodifiable copies elements!
final roles = ['viewer'];
roles.add('admin'); // Compiles and mutates! `final` only blocks `roles = [...]`
```
::

**✅ Pro Fix — Use `const` for static literals or `List.unmodifiable` for runtime snapshots:**

::code-wrapper{language="dart"}
```dart
const staticRoles = ['viewer']; // Compile-time immutable & canonicalized
final runtimeRoles = List<String>.unmodifiable(['viewer']); // Runtime copy; .add() throws
```
::

**Why**: `final` binds the variable slot once, not the object's internal heap memory. Watch out for `UnmodifiableListView(source)` from `dart:collection`, which wraps `source` as a live view (mutating `source` mutates the view), whereas `List.unmodifiable(elements)` copies elements into a fixed internal array that throws `UnsupportedError` on mutation.

### Lazy Caching with `late final`

Adding an initializer directly to a `late final` declaration turns it into a zero-boilerplate lazy memoizer:

::code-wrapper{language="dart"}
```dart
late final RegExp emailPattern = RegExp(r'^[^@]+@[^@]+\.[^@]+$');
```
::

If `emailPattern` is never read during a CLI invocation, `RegExp(...)` never compiles. On first read, Dart evaluates the initializer once and caches the reference.

## Numbers Across Native 64-Bit vs Web JavaScript

Dart's `num` has two subtypes (`int` and `double`), and their runtime representation depends on your compilation target:

- **Native VM / AOT / `dart2wasm`**: `int` is a 64-bit signed two's-complement integer (`-2^63` to `2^63 - 1`), and `double` is 64-bit IEEE-754.
- **JavaScript Web (`dart2js` / DDC)**: **Both `int` and `double` compile to JS `Number` (IEEE-754 float64)**, losing integer precision above `2^53` (`9,007,199,254,740,992`).

**❌ Naive — Parsing 64-bit Snowflake/Twitter IDs into `int` on Web:**

::code-wrapper{language="dart"}
```dart
final id = int.parse('9007199254740993');
print(id); // Native: 9007199254740993 | JS Web: 9007199254740992 (corrupted!)
```
::

**✅ Pro Fix — Keep 64-bit external IDs as `String` or compute with `BigInt`:**

::code-wrapper{language="dart"}
```dart
final exactId = BigInt.parse('9007199254740993');
print(exactId + BigInt.one); // 9007199254740994 on EVERY platform
```
::

**Why**: JS floats have only 53 bits of significand precision, so `2^53 + 1` rounds silently to `2^53` when compiled with `dart2js`.

Also remember Dart's division and remainder rules: `/` **always** produces a `double` (`4 / 2 == 2.0`), `~/` truncates toward zero (`-7 ~/ 2 == -3`), and `%` in Dart is Euclidean (non-negative when the divisor is positive: `-7 % 3 == 2`!).

::code-wrapper{language="dart"}
```dart
print(4 / 2);          // 2.0 (double)
print(-7 ~/ 2);        // -3  (truncates toward zero, unlike floor -4)
print(-7 % 3);         // 2   (Dart Euclidean modulo is ALWAYS >= 0!)
print((-7).remainder(3)); // -1 (C-style truncated remainder with dividend's sign)
```
::

## Strings, UTF-16 Surrogates & Safe Parsing

Dart `String` values are immutable sequences of **UTF-16 code units**. Any Unicode character outside the Basic Multilingual Plane (like emojis or complex scripts) spans **two** UTF-16 surrogate code units — and composite emojis (like family or skin-tone sequences) span multiple Unicode code points!

**❌ Naive — Slicing a string by UTF-16 index:**

::code-wrapper{language="dart"}
```dart
const badge = '🎉Pro';
print(badge.length); // 5 (2 UTF-16 surrogates for 🎉 + 3 ASCII chars)
print(badge[0]);     // Broken lone UTF-16 high surrogate!
```
::

**✅ Pro Fix — Iterate `.runes` for code points (or `package:characters` for user-visible graphemes):**

::code-wrapper{language="dart"}
```dart
const badge = '🎉Pro';
print(badge.runes.length);                   // 4 Unicode code points
print(String.fromCharCode(badge.runes.first)); // 🎉
```
::

When parsing external strings into numbers, avoid `int.parse` on untrusted user input so malformed text doesn't throw exceptions in control flow:

::code-wrapper{language="dart"}
```dart
int parsePort(String raw) {
  final port = int.tryParse(raw.trim());
  if (port == null || port < 1 || port > 65535) {
    throw FormatException('Expected port 1..65535', raw);
  }
  return port;
}
```
::

## `Object?` vs `Object` vs `dynamic`

Beginners coming from dynamic languages reach for `dynamic` when a parameter can accept multiple types, accidentally turning off the compiler.

| Type | Accepts `null`? | Static Type Checking | Method Calls Without Check |
|---|---|---|---|
| `Object` | No | **Strict** | Forbidden until promoted (`if (v is String)`) |
| `Object?` | Yes (top type) | **Strict** | Forbidden until promoted |
| `dynamic` | Yes | **Disabled!** | Compiles anything; crashes at runtime with `NoSuchMethodError` |

**❌ Naive — Accepting `dynamic` for heterogeneous values:**

::code-wrapper{language="dart"}
```dart
int textLength(dynamic v) => v.length; // Compiles! Crashes at runtime if v is 42
```
::

**✅ Pro Fix — Accept `Object?` and narrow with type checks or patterns:**

::code-wrapper{language="dart"}
```dart
int textLength(Object? v) => v is String ? v.length : 0;
```
::

**Why**: `Object?` is Dart's sound top type — it accepts every value including `null` while forcing the compiler to verify narrowing before any member lookup. Reserve `dynamic` strictly for raw `jsonDecode` maps before validation.

## Records (Dart 3) — Zero-Boilerplate Value Tuples

When you need to return or group 2–3 values without writing a custom class, `==`, and `hashCode`, use a **Record** — an immutable anonymous aggregate with structural value equality built in:

::code-wrapper{language="dart"}
```dart
({int min, int max}) bounds(List<int> xs) =>
    (min: xs.reduce((a, b) => a < b ? a : b), max: xs.reduce((a, b) => a > b ? a : b));

void main() {
  final (:min, :max) = bounds([8, 2, 14]); // Destructures named fields directly
  print('$min..$max | equal: ${(min: 2, max: 14) == (min: 2, max: 14)}'); // 2..14 | equal: true
}
```
::

## 💡 Tips & Tricks

- **Performance**: Mark immutable data classes with `const` constructors and invoke them in `const` contexts whenever arguments are literals — repeated instances share a single canonical pointer with zero GC cost.
- **Idiom**: Prefer `Object?` over `dynamic` in generic helper APIs and logging functions so callers get compile-time safety instead of runtime `NoSuchMethodError` crashes.
- **Idiom**: Return named records like `({User user, bool fromCache})` instead of positional `(User, bool)` whenever field types could be confused at the call site.
- **Portability**: Use `1_000_000` digit separators (Dart 3.6+) for readable numeric constants like timeouts, byte limits, and cents.
- **Debug**: Override `toString()` on custom domain models — Dart's string interpolation (`'$user'`) invokes `toString()`, which otherwise prints `'Instance of User'`.

## ⚠️ Edge Cases & Gotchas

- **Gotcha (No Truthy/Falsy Coercion)**: Only `bool` (`true`/`false`) is legal inside `if (...)` or `while (...)`. Writing `if (count)` or `if (name)` is a compile error; write `if (count != 0)` or `if (name != null && name.isNotEmpty)`.
- **Gotcha (`{}` Is an Empty `Map`, Not a `Set`)**: Writing `final seen = {};` infers `Map<dynamic, dynamic>`! Write `final seen = <String>{};` to create an empty `Set<String>`.
- **Gotcha (Unassigned `late` Crash)**: Declaring `late String token;` without an initializer shifts definite-assignment verification to runtime — reading `token` early throws `LateInitializationError`. Prefer nullable `String?` unless a framework lifecycle (like Flutter's `initState`) guarantees initialization.
- **Math (`%` vs `.remainder()`)**: Dart's `%` operator implements Euclidean modulo (`-7 % 3 == 2`, always non-negative for positive divisor), *not* C/JS truncated remainder! If you need the dividend's sign (`-1`), call `(-7).remainder(3)`.
- **Platform (Native Integer Overflow Wraps Silently)**: On 64-bit native VM/AOT, `9223372036854775807 + 1` silently wraps around to `-9223372036854775808` with zero exception thrown.
- **Unicode (Grapheme Clusters vs `.runes`)**: Family emojis like `'👨‍👩‍👧‍👦'` combine multiple code points with Zero-Width Joiners (`runes.length == 7`, `length == 11`). Use `badge.characters.length` from `package:characters` whenever counting user-perceived characters.

## 🔍 Spot the Bug

A developer writes a caching helper using an uninitialized `late` field and an empty set literal:

::code-wrapper{language="dart"}
```dart
class SessionTracker {
  late String activeUser;
  final visitedIds = {};

  bool hasVisited(String id) => activeUser.isNotEmpty && visitedIds.contains(id);
}
```
::

Find **both** bugs in `SessionTracker` (one compile-time bug, one runtime crash waiting to happen).

<details>
<summary>Answer</summary>

1. **Compile-time bug (`{}` is a `Map`, not a `Set`)**: `final visitedIds = {};` infers `Map<dynamic, dynamic>`, which does **not** even have a `.contains(id)` method (maps use `.containsKey()`). Initialize a typed set literal instead: `final visitedIds = <String>{};`.
2. **Runtime bomb (`late String activeUser`)**: Calling `hasVisited()` before `activeUser` is assigned throws `LateInitializationError` at runtime, bypassing null safety. Unless assigned in a guaranteed lifecycle hook, model optional state explicitly as `String? activeUser`.

**Pro Fix**:

::code-wrapper{language="dart"}
```dart
class SessionTracker {
  String? activeUser;
  final visitedIds = <String>{};

  bool hasVisited(String id) => (activeUser?.isNotEmpty ?? false) && visitedIds.contains(id);
}
```
::

</details>
