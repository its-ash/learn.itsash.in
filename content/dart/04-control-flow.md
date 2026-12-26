---
title: "Dart — Control Flow, Exhaustiveness & Pattern Matching"
description: "Dart 3 exhaustive switches, sealed patterns, record destructuring, guards."
section: "Foundations"
tags: ["control", "flow"]
---

# Dart — Control Flow, Exhaustiveness & Pattern Matching

In Dart 3, control flow upgraded from C-style procedural branching into an algebraic, **compiler-verified pattern engine**. When you match over a `sealed` class hierarchy, `enum`, or tuple record using a `switch` expression, the analyzer constructs a mathematical space of every possible value shape and refuses to compile if a single case goes unhandled. Mastering exhaustive `switch` expressions, `if-case` destructuring, `when` guards, and per-iteration loop bindings turns fragile runtime type casts into compile-time proofs.

**Practice goal** · Distinguish valid `0` from malformed `null` input using `if-case` patterns, and enforce exhaustive branching over sealed states without a wildcard `_`.

## Quick prediction

What happens here, and why?

::code-wrapper{language="dart"}
```dart
if (int.tryParse('0') case final int n) {
  print('Parsed: $n');
}
```
::

<details>
<summary>Check your reasoning</summary>

Prints `Parsed: 0`. Unlike JavaScript where `if (0)` is falsy, Dart's `case final int n` pattern matches **any** non-null `int` (including `0`), binds it to an immutable `n`, and cleanly rejects `null` when `tryParse` fails.

</details>

## Exhaustive `switch` Expressions & Sealed Hierarchies

A `sealed` class cannot be extended or implemented outside its defining library, allowing the compiler to know **every possible subtype** at compile time:

::code-wrapper{language="dart"}
```dart
sealed class AuthState { const AuthState(); }
final class SignedOut extends AuthState { const SignedOut(); }
final class SignedIn extends AuthState {
  final String userId;
  const SignedIn(this.userId);
}
final class Locked extends AuthState {
  final Duration retryAfter;
  const Locked(this.retryAfter);
}
```
::

Match over `AuthState` with a **`switch` expression** (uses `=>`, requires no `break`, and produces a value directly):

::code-wrapper{language="dart"}
```dart
String bannerText(AuthState state) => switch (state) {
  SignedOut() => 'Please sign in',
  SignedIn(:final userId) => 'Welcome back, $userId',
  Locked(:final retryAfter) => 'Retry in ${retryAfter.inSeconds}s',
};
```
::

### The Wildcard (`_` / `default`) Anti-Pattern

Adding a fallback `_ =>` or `default:` arm on an `enum` or `sealed` type silently disables your best refactoring safety net.

**❌ Naive — Adding `_ =>` "just in case" on an enum:**

::code-wrapper{language="dart"}
```dart
enum OrderStatus { pending, paid, shipped, refunded }

bool canCancel(OrderStatus s) => switch (s) {
  OrderStatus.pending || OrderStatus.paid => true,
  _ => false, // Silently swallows newly added `OrderStatus.onHold`!
};
```
::

**✅ Pro Fix — Enumerate every state explicitly so new variants fail to compile until reviewed:**

::code-wrapper{language="dart"}
```dart
bool canCancel(OrderStatus s) => switch (s) {
  OrderStatus.pending || OrderStatus.paid => true,
  OrderStatus.shipped || OrderStatus.refunded => false,
};
```
::

**Why**: Without `_`, adding `OrderStatus.onHold` immediately flags every `switch` across your codebase at compile time instead of silently misrouting orders in production.

## Destructuring Patterns, Relational Arms & `when` Guards

Dart 3 patterns let you match **shape**, **type**, **constant ranges**, and **arbitrary boolean guards (`when`)** simultaneously without nested `if` pyramids.

### Record, Relational & Logical-OR Patterns

::code-wrapper{language="dart"}
```dart
String classifyHttp((int status, int retryCount) res) => switch (res) {
  (200 || 201, _) => 'ok',
  (429, < 3) => 'rate-limited: retry',
  (>= 500 && < 600, final tries) when tries < 2 => 'server-err: retry #${tries + 1}',
  (final code, _) => 'fatal: $code',
};
```
::

Notice the difference between a pattern and a `when` guard: if a `when` guard evaluates to `false`, execution **does not throw** — it cleanly continues testing the remaining arms below it!

### Validating Untrusted JSON Maps Without `dynamic` Crashes

Map and list patterns validate structure and types in a single `if-case` check — zero manual `containsKey` or `as` casts needed:

**❌ Naive — Chaining unsafe `as` casts on decoded JSON:**

::code-wrapper{language="dart"}
```dart
void handleEvent(Map<String, Object?> json) {
  final x = (json['coords'] as List)[0] as int; // Crashes if missing, null, or double!
  print(x);
}
```
::

**✅ Pro Fix — Match exact schema shape with a Map + List pattern:**

::code-wrapper{language="dart"}
```dart
void handleEvent(Object? json) {
  if (json case {'type': 'move', 'coords': [final int x, final int y, ...]}) {
    print('Valid move to ($x, $y)');
  } else {
    throw const FormatException('Malformed move payload');
  }
}
```
::

**Why**: The pattern checks that `json` is a `Map`, `'type'` equals `'move'`, and `'coords'` is a `List` starting with at least two `int` elements (`...` ignores trailing elements) before binding `x` and `y`.

## Loop Semantics: Closure Capture & `for-in` vs `.forEach()`

Unlike JavaScript's `for (let i = 0; ...)` only in subtle ways, **Dart actually creates a fresh loop variable binding per iteration** in standard `for (var i = 0; ...)` loops! However, mutating an *outer* variable inside a loop or misusing `.forEach()` still trips engineers up.

| Construct | Supports `break` / `continue`? | Supports `await` Inside Body? | Allocation Overhead |
|---|---|---|---|
| `for (final x in items)` | **Yes** | **Yes** (awaits sequentially!) | Zero closure allocation |
| `items.forEach((x) { ... })` | **No** (`return` only skips one call) | **Danger!** Fires unawaited futures! | Allocates closure object |

**❌ Naive — Using `.forEach` with `async` callbacks (fire-and-forget race condition!):**

::code-wrapper{language="dart"}
```dart
Future<void> saveAll(List<String> ids) async {
  ids.forEach((id) async => await persist(id)); // Returns BEFORE any persist() finishes!
}
```
::

**✅ Pro Fix — Use `for-in` for sequential `await` (or `Future.wait` for parallel):**

::code-wrapper{language="dart"}
```dart
Future<void> saveAll(List<String> ids) async {
  for (final id in ids) {
    await persist(id); // Properly awaits each item in order & allows break/continue
  }
}
```
::

**Why**: `Iterable.forEach` has signature `void forEach(void Function(E) action)` — it ignores the `Future` returned by your `async` callback and returns immediately while your async tasks race in the background!

### Destructuring Directly in `for-in` Loops

Combine patterns with `for-in` to unpack `MapEntry` objects or record lists cleanly:

::code-wrapper{language="dart"}
```dart
final latencies = {'auth': 12, 'db': 48};
for (final MapEntry(:key, :value) in latencies.entries) {
  print('$key took ${value}ms');
}
```
::

## 💡 Tips & Tricks

- **Idiom**: Prefer `switch` **expressions** over `switch` statements whenever every branch computes a value — they guarantee definite return, forbid accidental fallthrough, and compose inside `=>` arrows and Flutter widget trees.
- **Safety**: Omit `_` / `default` on every `enum`, `bool`, `(bool, bool)` record, and `sealed` hierarchy so the compiler enforces 100% branch coverage as your domain evolves.
- **Idiom**: Use `if (json case {'id': final String id, 'active': final bool active})` at API boundaries to parse and type-check JSON payloads without `dynamic` errors.
- **Clarity**: Follow Effective Dart's `avoid_function_literals_in_foreach_calls` lint — prefer `for (final item in items)` over `items.forEach(...)` unless passing an existing function tear-off like `items.forEach(print)`.
- **Performance**: Wrap expensive debug-only loop invariants in `assert(() { ...; return true; }())` so the entire check is zero-cost in AOT release builds.

## ⚠️ Edge Cases & Gotchas

- **Gotcha (`case constant` vs Variable Capture Trap!)**: In `switch (x) { case expected: ... }`, if `expected` is **not** a `const`, Dart 3 treats bare `case expected:` as a **new variable pattern binding named `expected`** that matches *everything* and shadows your outer variable! Always mark matched constants `const`, or write `case == expected:` (relational equality pattern) to compare against a runtime variable!

::code-wrapper{language="dart"}
```dart
String checkPin(int input, int savedPin) => switch (input) {
  == savedPin => 'Unlocked!', // ✓ Compares against runtime `savedPin`!
  _ => 'Denied',              // (`case savedPin =>` would bind a new var and unlock ANY pin!)
};
```
::

- **Gotcha (`.forEach` Ignores `async`)**: Passing an `async` closure to `.forEach(...)` silently drops the returned `Future`s, causing unhandled exceptions and premature function completion.
- **Gotcha (Guard `when` Does Not Contribute to Exhaustiveness)**: If all arms of a `switch` over `bool` have `when` guards, the compiler treats them as potentially false and demands an unguarded fallback arm.
- **Gotcha (No Non-Empty Fallthrough in `switch` Statements)**: Unlike C or JS, non-empty `case` blocks in Dart `switch` statements never fall through implicitly; use logical-OR patterns (`case 200 || 201:`) instead of stacked `case` labels.
- **Gotcha (`Map` Is Not Directly `Iterable`)**: You cannot write `for (final x in myMap)`. Iterate `myMap.entries` (with `MapEntry(:key, :value)`), `myMap.keys`, or `myMap.values`.

## 🔍 Spot the Bug

A security engineer writes a token verifier using Dart 3 `switch` expression syntax to match an incoming header against a runtime `expectedToken`:

::code-wrapper{language="dart"}
```dart
bool isAuthorized(String? incomingHeader, String expectedToken) =>
    switch (incomingHeader) {
      expectedToken => true,
      _ => false,
    };
```
::

What catastrophic security bug happens at runtime for **every** request (even `null`), and what 2-character fix resolves it?

<details>
<summary>Answer</summary>

Because `expectedToken` is a runtime parameter (not a `const`), `expectedToken => true` is parsed as an **untyped variable declaration pattern** (`var expectedToken`)! It matches **every possible value of `incomingHeader` — including `'hacker'` and `null`** — shadows the parameter `expectedToken`, and returns `true` 100% of the time! (Notice the Dart analyzer also warns about an unreachable `_ => false` arm and an unused `expectedToken` parameter!)

**Pro Fix** — Prefix with the relational equality operator `==` so Dart compares `incomingHeader == expectedToken`:

::code-wrapper{language="dart"}
```dart
bool isAuthorized(String? incomingHeader, String expectedToken) =>
    switch (incomingHeader) {
      == expectedToken => true,
      _ => false,
    };
```
::

</details>
