---
title: "Dart — Operators, Promotion Rules & Expression Semantics"
description: "Null-aware chains, type promotion rules, cascade mechanics, overflow."
section: "Foundations"
tags: ["operators", "expressions"]
---

# Dart — Operators, Promotion Rules & Expression Semantics

Dart's operators are syntactic sugar over real instance method calls (`a + b` compiles to `a.+(b)`), combined with short-circuiting null-aware expressions (`?.`, `??`, `??=`, `?..`) and a flow-sensitive **type promoter** built directly into the front-end analyzer. Knowing *why* the compiler promotes a variable in one line and refuses three lines later — across mutable fields, closures, or `await` boundaries — separates developers who fight the compiler with `!` bangs from engineers who write crash-proof null-safe expressions.

**Practice goal** · Compare truncating division (`~/`) against floored division for negative offsets, and fix broken null promotions without reaching for `!`.

## Quick prediction

What happens here, and why?

::code-wrapper{language="dart"}
```dart
print(-5 ~/ 2);
print((-5 / 2).floor());
```
::

<details>
<summary>Check your reasoning</summary>

Prints `-2`, then `-3`. `~/` truncates toward **zero** (`-2.5` → `-2`), whereas `.floor()` rounds toward **negative infinity** (`-2.5` → `-3`). Watch this difference carefully when indexing grid coordinates or negative time offsets!

</details>

## Null-Aware Chains & Bang (`!`) Discipline

Dart's null-aware operators short-circuit cleanly: once `?.` encounters `null`, the rest of the selector chain is skipped without throwing.

| Operator | Expression | Evaluates Right Side Only When... | Result Type |
|---|---|---|---|
| Null-shorting access | `user?.profile?.city` | Receiver is non-null | Nullable (`String?`) |
| If-null fallback | `city ?? 'Unknown'` | Left operand is `null` | Non-nullable (`String`) |
| Null-aware assign | `cache[key] ??= load(key)` | Target currently holds `null` | Assigned value |
| Null-aware index | `items?[0]` | `items` list reference is non-null | Element type (`T?`) |

Combine them to traverse optional graphs in a single readable expression:

::code-wrapper{language="dart"}
```dart
String resolveLabel(User? user, Map<String, String> cache) {
  final id = user?.id;
  if (id == null) return 'GUEST';
  return (cache[id] ??= user?.nickname ?? 'User-$id').toUpperCase();
}
```
::

### Avoiding the `!` Postfix Bang Trap

The postfix `!` operator casts `T?` to `T` at runtime and throws a `TypeError` crash if the value is `null`.

**❌ Naive — Silencing the compiler with `!` on external data:**

::code-wrapper{language="dart"}
```dart
int headerLength(Map<String, String> headers) =>
    headers['x-trace-id']!.length; // Crashes whenever header is missing!
```
::

**✅ Pro Fix — Default with `??` or guard with local flow promotion:**

::code-wrapper{language="dart"}
```dart
int headerLength(Map<String, String> headers) =>
    headers['x-trace-id']?.length ?? 0;
```
::

**Why**: Reserve `!` exclusively for framework invariants where non-nullness is structurally guaranteed outside the type signature (or `Map` keys you *just* verified, though `if (map[k] case final v?)` is even safer!).

## Flow-Analysis Type Promotion — What Promotes & What Breaks

When you check `if (x != null)` or `if (x is String)`, Dart narrows `x`'s static type automatically — **provided the compiler can prove `x` cannot change between the check and the read**.

| Variable Kind | Promotes? | Why the Compiler Allows or Rejects It |
|---|---|---|
| Local variable (not mutated in closure) | **Yes** | Single stack/frame owner; no external code can overwrite it. |
| Private `final` field (`final String? _id`) | **Yes (Dart 3.2+)** | Private to the library, final, and not overridden by a getter in the library. |
| Public `final` field or mutable field | **No** | Another library subclass could override a public field with a dynamic getter returning `null` on second read! |
| Mutable local captured & written by closure | **No** | Closure or `await` resumption could mutate the variable mid-block. |

### Fixing Mutable Field & Closure Promotion Failures

**❌ Naive — Checking a mutable field or mutable local across an async/closure boundary:**

::code-wrapper{language="dart"}
```dart
class AuthStore {
  String? token; // Mutable public field — could change anytime!

  Future<int> refreshLength() async {
    if (token != null) {
      await Future<void>.delayed(Duration.zero);
      // return token.length; // ✗ Compile error: `token` is still `String?`
    }
    return 0;
  }
}
```
::

**✅ Pro Fix — Snapshot into a `final` local variable (or pattern-bind with `if-case`):**

::code-wrapper{language="dart"}
```dart
class AuthStore {
  String? token;

  Future<int> refreshLength() async {
    if (token case final currentToken?) { // Binds non-null snapshot to immutable local
      await Future<void>.delayed(Duration.zero);
      return currentToken.length; // ✓ Sound across closures and await gaps!
    }
    return 0;
  }
}
```
::

**Why**: `if (token case final currentToken?)` reads `this.token` **once**, verifies it is non-null, and binds that reference to an immutable `final String currentToken` local that no concurrent callback or subclass getter can invalidate.

## Cascades (`..` and `?..`) — Fluent Object Mutation

Unlike `.` (which evaluates to a method's return value), the cascade operator `..` invokes a method or setter and **returns the original receiver**, letting you configure builders or `void`-returning APIs in one expression.

**❌ Naive — Confusing `void` mutators with fluent chaining (or repeating receiver names):**

::code-wrapper{language="dart"}
```dart
final headers = <String, String>{};
headers['accept'] = 'application/json';
headers.putIfAbsent('x-client', () => 'cli');
// headers.clear().addAll(...); // ✗ Compile error: clear() returns void!
```
::

**✅ Pro Fix — Use `..` (or `?..` when the receiver is nullable):**

::code-wrapper{language="dart"}
```dart
final headers = <String, String>{}
  ..['accept'] = 'application/json'
  ..putIfAbsent('x-client', () => 'cli');

StringBuffer? log;
log?..write('boot ')..writeln('ok'); // Entire cascade short-circuits if `log` is null
```
::

## Equality (`==`), Identity (`identical`) & Operator Overloading

In Dart, built-in `List`, `Map`, and `Set` inherit `Object.==`, which checks **pointer identity** (`identical(a, b)`), *not* element-by-element equality! Only `const` collections (because they canonicalize to the same pointer) and Dart 3 **Records** compare equal out of the box:

::code-wrapper{language="dart"}
```dart
print([1, 2] == [1, 2]);             // false (two distinct heap lists!)
print(const [1, 2] == const [1, 2]); // true  (canonicalized to same pointer)
print((1, 2) == (1, 2));             // true  (Records have structural value equality)
```
::

When defining domain value types, override `operator ==` and `hashCode` together using `Object.hash` (or `Object.hashAll` for sequences) so `Set` and `Map` lookups never lose keys:

::code-wrapper{language="dart"}
```dart
class Money {
  final int cents;
  final String currency;
  const Money(this.cents, this.currency);

  @override
  bool operator ==(Object other) =>
      other is Money && cents == other.cents && currency == other.currency;

  @override
  int get hashCode => Object.hash(cents, currency);
}
```
::

## Bitwise Shifts: Signed (`>>`) vs Logical Unsigned (`>>>`)

Dart provides both arithmetic signed right-shift (`>>`, preserves sign bit) and logical unsigned right-shift (`>>>`, fills high bits with `0`, added in Dart 2.14+):

::code-wrapper{language="dart"}
```dart
const int mask = -1; // 0xFFFFFFFFFFFFFFFF on 64-bit native
print(mask >> 1);    // -1 (sign bit 1 is preserved)
print(mask >>> 1);   // 9223372036854775807 (0 shifted into MSB: 2^63 - 1)
```
::

## 💡 Tips & Tricks

- **Idiom**: Use `if (expr case final v?)` instead of `final v = expr; if (v != null)` — it narrows public fields, map lookups (`map[k]`), and getter calls in one crisp expression without polluting outer scope.
- **Performance**: Prefer `a ~/ b` over `(a / b).toInt()` for integer division — `~/` compiles to direct integer division without an intermediate IEEE-754 float conversion.
- **Idiom**: Use `Object.hash(a, b, c)` (up to 20 fields) and `Object.hashAll(iterable)` instead of hand-rolled prime-multiplication hashes.
- **Safety**: Compare lists and maps with `const DeepCollectionEquality().equals(a, b)` from `package:collection` (or `listEquals` in Flutter) rather than `==`.
- **Clarity**: Parenthesize nested cascades or mixed ternary/null-coalescing expressions (`(a ?? b) ? x : y`) so operator precedence is unmistakable at a glance.

## ⚠️ Edge Cases & Gotchas

- **Gotcha (Public `final` Fields Don't Promote!)**: Even `final String? label;` on a public class **cannot** promote via `if (obj.label != null)` because another file could implement `class Evil implements Foo { String? get label => randomNull(); }`. Make the field private (`_label`) or bind via `if (obj.label case final l?)`.
- **Gotcha (`/` Always Returns `double`)**: `int half = 4 / 2;` fails to compile because `/` returns `double` (`2.0`). Use `int half = 4 ~/ 2;`.
- **Gotcha (`?..` Short-Circuits the Whole Cascade)**: In `maybeUser?..reset()..save()`, `..save()` is *also* skipped when `maybeUser` is `null` — only the first cascade needs `?..`.
- **Math (`%` Is Always Non-Negative for Positive Divisors)**: Unlike C, Java, and JavaScript where `-7 % 3 == -1`, Dart's `%` uses Euclidean division so `-7 % 3 == 2`! That makes cyclic array wrap-around (`(index - 1) % length`) safe on negative steps out of the box; use `a.remainder(b)` only when you explicitly want truncated negative remainders.
- **Platform (Web Bitwise Shift Width)**: On `dart2js`, bitwise operators (`<<`, `>>>`, `&`) operate on unsigned 32-bit integers under JS rules (`1 << 32` evaluates differently on JS web vs 64-bit native VM). Use `BigInt` for 64-bit bitmasks targeting JavaScript web.
- **Precedence (`..` Binds Looser Than Almost Everything)**: In `final s = sb..write('a').toString();`, `.toString()` runs on the `void` return of `write('a')`! Wrap cascades in parentheses before calling a terminal transformation: `(sb..write('a')).toString()`.

## 🔍 Spot the Bug

An engineer writes a cache lookup that checks `containsKey` and immediately unwraps the map value with `!`, plus compares two tag lists with `==`:

::code-wrapper{language="dart"}
```dart
bool hasMatchingTags(Map<String, List<String>?> cache, String key, List<String> target) {
  if (cache.containsKey(key)) {
    return cache[key]! == target;
  }
  return false;
}
```
::

Find **both** bugs in `hasMatchingTags`.

<details>
<summary>Answer</summary>

1. **Crash on `null` map values (`cache[key]!`)**: Because the map type is `Map<String, List<String>?>`, a key can exist in the map with an explicit `null` value (`{'user1': null}`). `cache.containsKey('user1')` returns `true`, and `cache['user1']!` throws a `TypeError` crash at runtime!
2. **Broken list comparison (`==`)**: `List.==` checks reference identity (`identical`), not element equality — two separate `['dart', 'aot']` lists evaluate to `false`.

**Pro Fix** — Pattern-bind non-null `tags` in a single lookup and compare elements structurally:

::code-wrapper{language="dart"}
```dart
import 'package:collection/collection.dart';

bool hasMatchingTags(Map<String, List<String>?> cache, String key, List<String> target) {
  if (cache[key] case final tags?) {
    return const ListEquality<String>().equals(tags, target);
  }
  return false;
}
```
::

</details>
