---
title: "Dart — Collections, Iterables & Allocation Patterns"
description: "Lazy chain evaluation, spread/collection-if, immutable views vs copies."
section: "Intermediate"
tags: ["collections"]
---

# Dart — Collections, Iterables & Allocation Patterns

Collections sit directly on the hot path of every Dart backend and 120fps Flutter frame build. Knowing when a transformation stays lazy versus allocating a backing array—and knowing the difference between an unmodifiable view, a defensive copy, and a canonical `const` literal—prevents GC churn and silent state corruption. Under the hood, a pro pictures `Iterable` pipelines (`map`, `where`, `expand`) as zero-buffer wrapper objects pulling one element at a time, and `List` / `LinkedHashMap` / `LinkedHashSet` as contiguous or compact hash-indexed buffers whose `==` checks pointer identity rather than contents.

**Practice goal** · Preserve duplicate events while deduplicating their IDs.

## Quick prediction

What happens here, and why?

::code-wrapper{language="dart"}
```dart
final empty = {};
print(empty.runtimeType);
```
::

<details>
<summary>Check your reasoning</summary>

Prints `_Map<dynamic, dynamic>` (a `Map`, **not** a `Set`!). Because `{}` syntax existed for maps before Dart added set literals, an untyped `{}` without type context always defaults to a `Map`. Write `<int>{}` or `final Set<int> empty = {};` to create an empty `Set`.

</details>

## Lazy `Iterable` Chains vs Premature Allocation

Methods like `.map()`, `.where()`, `.take()`, and `.expand()` return lazy `Iterable` decorators—zero elements are processed and zero lists are allocated until a terminal operation (`.toList()`, `for-in`, `.fold()`) pulls values through the chain.

**❌ Naive Beginner Snippet — `.toList()` After Every Step**

::code-wrapper{language="dart"}
```dart
final out = nums
    .map((n) => n * 2).toList() // allocates List #1
    .where((n) => n > 5).toList() // allocates List #2
    .map((n) => '#$n').toList(); // allocates List #3
```
::

**✅ Pro Fix — Fuse Lazy Decorators, Materialize Once**

::code-wrapper{language="dart"}
```dart
final out = nums
    .map((n) => n * 2)
    .where((n) => n > 5)
    .map((n) => '#$n')
    .toList(); // 1 pass, 1 List allocation
```
::

**Why**: Chaining lazy `Iterable` adapters fuses traversal into a single `moveNext()` pull loop without intermediate heap arrays. Conversely, remember that an unmaterialized `Iterable` **does not cache**—iterating it twice runs every callback twice!

## `sort()` Mutates In-Place and Returns `void`

Dart intentionally returns `void` from mutating methods like `List.sort()` and `List.shuffle()` so callers never mistake an in-place mutation for a fresh copy.

**❌ Naive Beginner Snippet — Assigning `sort()` or Mutating Input**

::code-wrapper{language="dart"}
```dart
List<int> rank(List<int> scores) {
  scores.sort(); // silently mutates caller's list!
  return scores;
}
```
::

**✅ Pro Fix — Spread Copy + Cascade (`..sort()`)**

::code-wrapper{language="dart"}
```dart
List<int> rank(List<int> scores) => [...scores]..sort();

// Multi-key sort using Dart 3 records: name asc, age desc
users.sort((a, b) {
  final c = a.name.compareTo(b.name);
  return c != 0 ? c : b.age.compareTo(a.age);
});
```
::

**Why**: `[...scores]` allocates a shallow copy in one contiguous pre-sized buffer, and the cascade operator `..sort()` invokes `sort()` on that new list while evaluating to the list receiver itself rather than `sort()`'s `void` return.

## Declarative Literals — Spread, `...?`, Collection-`if` & `for`

Dart compiles collection-control-flow elements (`if`, `for`, `...`, `...?`) directly into fast buffer writes during literal construction, eliminating imperative `add` / `addAll` ceremony in UI trees and JSON payloads.

::code-wrapper{language="dart"}
```dart
List<String> buildMenu({required bool isAdmin, List<String>? plugins}) => [
  'Home',
  if (isAdmin) ...['Users', 'Audit'],
  ...?plugins, // null-aware spread: safe no-op when plugins == null
  for (var i = 1; i <= 2; i++) 'Slot $i',
];
```
::

## Immutability Spectrum — `const` vs Views vs Defensive Copies

Not all "read-only" collections offer the same isolation guarantee:

| Mechanism | Allocated When | Reflects Source Mutations? | Mutation Attempt |
|---|---|---|---|
| `const [1, 2]` | Compile time (canonicalized) | Never (deeply immutable) | Throws `UnsupportedError` |
| `UnmodifiableListView(src)` | Runtime (`O(1)` wrapper) | **Yes** — live window over `src` | Throws `UnsupportedError` |
| `List.unmodifiable(src)` | Runtime (`O(n)` shallow copy) | **No** — copies elements into fixed buffer | Throws `UnsupportedError` |

**❌ Naive Beginner Snippet — Exposing a Live View Over Mutable State**

::code-wrapper{language="dart"}
```dart
import 'dart:collection';

final _items = [1, 2];
List<int> get snapshot => UnmodifiableListView(_items);
// Caller can't call snapshot.add(3), BUT _items.clear() empties snapshot!
```
::

**✅ Pro Fix — Copy with `List.unmodifiable` When True Snapshot Semantics Matter**

::code-wrapper{language="dart"}
```dart
final _items = [1, 2];
List<int> get snapshot => List.unmodifiable(_items); // copies elements once
```
::

**Why**: `UnmodifiableListView` (from `dart:collection`) wraps the existing list reference in `O(1)`—great for zero-copy read getters, dangerous if callers expect an immutable point-in-time snapshot. `List.unmodifiable` copies the elements into an internal fixed-length unmodifiable array so subsequent mutations to `_items` cannot leak into `snapshot`.

## Safe Reductions & Lookups on Empty Collections

Methods without a fallback (`reduce`, `first`, `last`, `single`, `firstWhere` without `orElse`) throw `StateError` on empty iterables.

**❌ Naive Beginner Snippet — `reduce` on Dynamic Input**

::code-wrapper{language="dart"}
```dart
int total(List<int> prices) => prices.reduce((a, b) => a + b); // throws on []!
```
::

**✅ Pro Fix — `fold` and `.firstOrNull` / `.firstWhereOrNull`**

::code-wrapper{language="dart"}
```dart
int total(List<int> prices) => prices.fold(0, (sum, p) => sum + p);
final head = <int>[].firstOrNull; // null (built into Dart 3 dart:core!)
```
::

**Why**: `fold` seeds an explicit accumulator (returning `0` immediately on `[]` and allowing an output type different from the element type), while Dart 3's built-in `.firstOrNull`, `.lastOrNull`, `.singleOrNull`, and `.elementAtOrNull(i)` avoid exception-driven control flow.

## Equality — Identity vs Structural Value Equality

Built-in `List`, `Set`, and `Map` inherit `Object.==` (pointer identity). Two distinct lists with identical elements are **not** `==` and hash to different buckets as `Map` keys!

::code-wrapper{language="dart"}
```dart
print([1, 2] == [1, 2]); // false (two distinct heap allocations)
print(const [1, 2] == const [1, 2]); // true (canonicalized to same pointer!)
print((1, 2) == (1, 2)); // true (Dart 3 Records compare structurally by value!)
```
::

When comparing runtime collections in state management or tests, use `listEquals` / `mapEquals` (`package:flutter/foundation.dart`) or `const ListEquality().equals(a, b)` / `DeepCollectionEquality` (`package:collection`).

## 💡 Tips & Tricks

- **Performance**: Prefer `for (final x in list)` over `.forEach((x) => ...)` in hot paths—it avoids closure allocation, plays cleanly with `await` / `break` / `return`, and lets the compiler promote local variables inside the loop body.
- **Performance**: Pre-size known-capacity buffers with `List.filled(n, 0)` or `List.generate(n, fn, growable: false)` so the VM allocates a tight non-growable array without capacity-doubling copies.
- **Idiom**: Deduplicate objects by key while preserving original order using an inline `Set` capture in `.where()`:
::code-wrapper{language="dart"}
```dart
final seen = <String>{};
final uniqueEvents = events.where((e) => seen.add(e.id)).toList();
```
::
- **Safety**: Use `map.putIfAbsent(key, () => compute())` or `map.update(key, (v) => v + 1, ifAbsent: () => 1)` to perform single-lookup atomic read-modify-write updates on Dart's compact `LinkedHashMap`.

## ⚠️ Edge Cases & Gotchas

- **Gotcha — `Iterable.length` Can Be `O(n)`**: On a filtered `where(...)` iterable, `.length` walks every single element to count matches, and `.isEmpty` is `O(1)` up to the first match. Never write `if (iter.length == 0)`—always use `iter.isEmpty` or `iter.isNotEmpty`!
- **Gotcha — `List.filled` Shares Object References**: `List.filled(3, <int>[])` puts the **exact same list instance** in all 3 slots; mutating `grid[0].add(1)` mutates `grid[1]` and `grid[2]`. Use `List.generate(3, (_) => <int>[])` for independent mutable elements.
- **Gotcha — Concurrent Modification**: Adding or removing keys from a `List`, `Set`, or `Map` while iterating it throws `ConcurrentModificationError`. Iterate over a snapshot (`for (final k in map.keys.toList())`) or use `.removeWhere(...)`.
- **Gotcha — `const` Equality Trap**: `const [1, 2] == const [1, 2]` returns `true` only because compile-time canonicalization merged them into one address—switching either side to runtime `[1, 2]` silently flips `==` to `false`.

## 🔍 Spot the Bug

A developer builds a 3×3 tic-tac-toe board and marks only the top-left cell, yet three cells change. Why?

::code-wrapper{language="dart"}
```dart
void main() {
  final board = List.filled(3, List.filled(3, '.'));
  board[0][0] = 'X';
  print(board); // [[X, ., .], [X, ., .], [X, ., .]]
}
```
::

<details>
<summary>Answer</summary>

The inner `List.filled(3, '.')` expression is evaluated **once** before calling the outer `List.filled`, so all three rows of `board` hold references to the **exact same inner `List<String>` instance**. Writing `board[0][0] = 'X'` mutates index `0` of that shared row.

Allocate a fresh inner list per row using `List.generate`:

::code-wrapper{language="dart"}
```dart
final board = List.generate(3, (_) => List.filled(3, '.'));
board[0][0] = 'X'; // [[X, ., .], [., ., .], [., ., .]]
```
::

</details>
