---
title: "Dart — Sound Null Safety, Promotion & Flow Analysis"
description: "Promotion rules (fields/closures/await), `late` semantics, nullable algebra."
section: "Intermediate"
tags: ["null", "safety"]
---

# Dart — Sound Null Safety, Promotion & Flow Analysis

Dart's null safety is **sound**, not merely advisory like TypeScript's erased annotations: if a variable's static type is `String`, the runtime guarantees it can never hold `null`, enabling the AOT compiler to strip redundant null checks and emit smaller, faster machine code. Understanding how Dart's Definite Assignment and Flow Analysis promote types—and exactly why promotion stops at mutable fields, closures, and `await` boundaries—separates clean, bang-free (`!`-free) production code from fragile crash traps. Under the hood, a pro pictures every type promotion as a proof the compiler maintains only while no external code or suspension point can invalidate the variable's storage cell.

**Practice goal** · Distinguish a missing name from a whitespace-only name.

## Quick prediction

What happens here, and why?

::code-wrapper{language="dart"}
```dart
String? label;
print(label?.trim().isEmpty);
```
::

<details>
<summary>Check your reasoning</summary>

Prints `null` (not `false`, and no crash!). Dart's null-aware access `?.` **short-circuits the entire remaining selector chain**: as soon as `label` evaluates to `null`, neither `.trim()` nor `.isEmpty` executes, and the whole chain evaluates to `null` (of static type `bool?`).

</details>

## Flow Analysis & Type Promotion Rules

When you check a local variable (`!= null`, `is T`, guard `return` / `throw`, or Dart 3 `if-case`), the compiler narrows its static type for all reachable dominated branches:

::code-wrapper{language="dart"}
```dart
String normalizeName(String? raw) {
  if (raw == null) return 'Missing'; // early exit promotes `raw` below to String!
  final trimmed = raw.trim();
  return trimmed.isEmpty ? 'Blank' : trimmed;
}
```
::

When does promotion **refuse** to fire (or get cancelled), and why?

| Construct | Promotes? | Why the Compiler Rejects or Cancels It |
|---|---|---|
| Local variable (`final` or unmutated `var`) | **Yes** | Stack/local binding controlled strictly by current flow |
| Public or mutable instance field (`_user?.id`) | **No** | Subclass getter override or side-effecting call could return `null` on second read |
| Private `final` field (`_token`) | **Yes (Dart 3.2+)** | Guaranteed immutable, non-overridable within the same library |
| Local `var` mutated inside a closure or after `await` | **No** | Closure or interleaved async turn could reassign `null` mid-flight |

**❌ Naive Beginner Snippet — Fighting Non-Promotable Fields with `!`**

::code-wrapper{language="dart"}
```dart
class Session {
  String? currentToken; // mutable public field -> cannot promote!
  int get tokenLength => currentToken != null ? currentToken!.length : 0;
}
```
::

**✅ Pro Fix — Snapshot into an Immutable Local (or Use `if-case`)**

::code-wrapper{language="dart"}
```dart
class Session {
  String? currentToken;

  int get tokenLength {
    if (currentToken case final token?) return token.length; // safe local binding!
    return 0;
  }
}
```
::

**Why**: If a subclass overrode `get currentToken` to compute a value dynamically (or another method cleared `currentToken`), two consecutive reads of `this.currentToken` could yield non-null first and `null` second (`currentToken!` would crash). Pattern-matching `case final token?` reads the getter **exactly once** into an immutable local register that remains non-null even across `await` gaps and closures!

## `late` — Deferred Initialization vs Lazy Memoization

`late` shifts definite-assignment verification from compile time to a hidden runtime sentinel check on every read/write—with two radically different behaviors depending on whether an initializer expression is attached:

**❌ Naive Beginner Snippet — Bare `late` Without Guaranteed Initialization**

::code-wrapper{language="dart"}
```dart
class ProfileState {
  late String bio; // dangerous: reading before assignment throws LateInitializationError!
  void init(bool loaded) { if (loaded) bio = 'Hello'; }
}
```
::

**✅ Pro Fix — `late final` With an Initializer for Safe Lazy Memoization**

::code-wrapper{language="dart"}
```dart
class Config {
  // Runs _parseExpensiveEnv() lazily on first read, caches result forever:
  late final Map<String, String> values = _parseExpensiveEnv();
  Map<String, String> _parseExpensiveEnv() => {'env': 'prod'};
}
```
::

**Why**: A bare `late T x;` trades compile-time null safety for runtime `LateInitializationError` risk (reserve it strictly for framework lifecycle hooks like Flutter `State.initState`). Attaching an initializer (`late final x = expr;`) turns the field into a thread-local-style lazy thunk: zero cost if never accessed, evaluated once on first read, and memoized thereafter.

## Nullable Collection Algebra — Four Distinct Types

Where you place `?` completely changes the contract of a generic container:

| Type | Container Nullable? | Elements Nullable? | Safe Idiom |
|---|---|---|---|
| `List<int>` | No | No | `nums.fold(0, (a, b) => a + b)` |
| `List<int>?` | **Yes** | No | `(nums ?? const []).length` or `[...?nums]` |
| `List<int?>` | No | **Yes** | `nums.nonNulls.toList()` (Dart 3 `dart:core`) |
| `List<int?>?` | **Yes** | **Yes** | `nums?.nonNulls.toList() ?? const []` |

::code-wrapper{language="dart"}
```dart
int sumPresent(List<int?>? readings) =>
    readings?.nonNulls.fold(0, (a, b) => a + b) ?? 0;
```
::

## Safe JSON Parsing & `Object?` vs `dynamic`

`jsonDecode` returns `dynamic`, which **disables all static checking** and turns missing keys or unexpected JSON `null`s into runtime `TypeError` or `NoSuchMethodError` crashes. At system boundaries, cast immediately to `Object?` and use Dart 3 pattern matching or nullable `as T?` casts.

**❌ Naive Beginner Snippet — Hard `as T` Casts on Untrusted JSON**

::code-wrapper{language="dart"}
```dart
// Throws TypeError if 'age' is missing (null) or arrives as 30.0 (double)!
int parseAge(Map<String, dynamic> json) => json['age'] as int;
```
::

**✅ Pro Fix — `Object?` Map + Pattern Matching / `num?` Coercion**

::code-wrapper{language="dart"}
```dart
({String name, int? age}) parseUser(Map<String, Object?> json) => switch (json) {
  {'name': final String name, 'age': final num? age} when name.trim().isNotEmpty =>
    (name: name.trim(), age: age?.toInt()),
  _ => throw const FormatException('Invalid user payload'),
};
```
::

**Why**: Typing decoded payloads as `Map<String, Object?>` instead of `Map<String, dynamic>` keeps static type checking active (you cannot accidentally call `.foo()` on `Object?` without narrowing first), while matching `num?` safely handles APIs that serialize `30` or `30.0` interchangeably.

## 💡 Tips & Tricks

- **Idiom**: Use Dart 3's null-check pattern `if (user.nickname case final nick?)` instead of `final nick = user.nickname; if (nick != null)`—it binds and promotes a non-null local in one expression.
- **Idiom**: Strip `null` elements from `Iterable<T?>` using Dart 3's built-in `.nonNulls` getter (`items.nonNulls`) rather than `.where((e) => e != null).cast<T>()` or `.whereType<T>()`.
- **Performance**: Use `cache[key] ??= compute(key)` for lazy map memoization—the right-hand side evaluates only when `cache[key]` is `null`.
- **Safety**: Never use `dynamic` to mean "any object"—use `Object?` (any value including `null`) or `Object` (any non-null value) so the compiler enforces explicit narrowing before method dispatch.

## ⚠️ Edge Cases & Gotchas

- **Gotcha — `bool?` in `if` Conditions**: Dart has **no truthy/falsy coercion**. `if (user?.isActive)` is a compile error because `user?.isActive` has type `bool?`, not `bool`. Always compare explicitly: `if (user?.isActive ?? false)` or `if (user?.isActive == true)`.
- **Gotcha — `??` Tests Strictly for `null`**: `'' ?? 'Fallback'` evaluates to `''`, and `0 ?? 42` evaluates to `0`. Unlike JS `||`, `??` never treats empty strings, `0`, or `false` as missing.
- **Gotcha — Throwing Inside a `late` Initializer Retries**: If `late final x = load();` throws an exception during `load()`, `x` remains uninitialized—a second read of `x` will execute `load()` **again** rather than caching the failure!
- **Gotcha — Private `final` Field Promotion Breaks on Public Subtypes**: Dart 3.2+ promotes private `final` fields (`_x`), **unless** another class in the same library implements that class with a getter or `noSuchMethod`, which silently disables promotion across the whole file!

## 🔍 Spot the Bug

Why does this guard throw a `TypeError` on certain valid JSON responses even though it checks `isNotEmpty`?

::code-wrapper{language="dart"}
```dart
bool hasBio(Map<String, dynamic> json) {
  final bio = json['bio'] as String?;
  if (bio?.trim().isNotEmpty) {
    return true;
  }
  return false;
}
```
::

<details>
<summary>Answer</summary>

It fails to compile under sound null safety (and if `bio` were `dynamic`, `if (null)` would throw `TypeError: null: type 'Null' is not a subtype of type 'bool'` at runtime)!

Because `bio?.trim().isNotEmpty` short-circuits when `bio == null`, its static type is **`bool?`**, not `bool`, and Dart `if (...)` conditions strictly require a non-nullable `bool`. Compare explicitly against `true` (or coalesce with `?? false`):

::code-wrapper{language="dart"}
```dart
bool hasBio(Map<String, Object?> json) => switch (json['bio']) {
  final String s => s.trim().isNotEmpty,
  _ => false,
};
```
::

</details>
