---
title: "Dart — Functions, Closures & Generator Semantics"
description: "Parameter semantics, closure capture, `sync*`/`async*`, callable classes."
section: "Foundations"
tags: ["functions", "scope"]
---

# Dart — Functions, Closures & Generator Semantics

Functions in Dart are first-class heap objects with statically verified signatures, lexical variable capture, and built-in state-machine compilation for lazy streams and iterables. Designing clear parameter boundaries prevents brittle positional call sites in large Flutter widget trees, while understanding how the Dart VM boxes captured variables protects long-running isolates from subtle loop bugs and memory leaks. Under the hood, a pro pictures every closure as an object pairing a code pointer with a heap-allocated `Context` frame, and every generator (`sync*` / `async*`) as a compiler-synthesized state machine that suspends at `yield`.

**Practice goal** · Keep three callback indices stable after a loop.

## Quick prediction

What happens here, and why?

::code-wrapper{language="dart"}
```dart
final readers = [for (var i = 0; i < 3; i++) () => i];
print(readers.map((fn) => fn()).toList());
```
::

<details>
<summary>Check your reasoning</summary>

Prints `[0, 1, 2]`. In Dart, a standard C-style `for (var i = 0; ...)` loop creates a **fresh variable binding per iteration** whenever the loop body captures `i` in a closure, so each callback closes over its own iteration's `Context` slot (unless `i` is mutated outside the header or declared before the loop).

</details>

## Parameter Architecture — Positional, Named & Defaults

Dart enforces a strict three-zone parameter order: required positional first, then optional positional (`[...]`) **or** named (`{...}`)—you cannot mix `[...]` and `{...}` in the same signature.

| Category | Syntax | Call-Site Form | Best Used For |
|---|---|---|---|
| Required positional | `String host` | `connect('0.0.0.0')` | 1–2 obvious primary inputs |
| Optional positional | `[int port = 80]` | `connect('0.0.0.0', 8080)` | Rare trailing overrides |
| Named (optional / `required`) | `{required String name, bool tls = true}` | `connect('0.0.0.0', name: 'api')` | Flags, options, Flutter widgets |

**❌ Naive Beginner Snippet — Mystery Boolean Flags**

::code-wrapper{language="dart"}
```dart
void init(bool debug, bool verbose, bool color) {}
init(true, false, true); // opaque at the call site; easy to transpose
```
::

**✅ Pro Fix — Named Parameters with Compile-Time Defaults**

::code-wrapper{language="dart"}
```dart
void init({
  required String appName,
  bool debug = false,
  Duration timeout = const Duration(seconds: 30),
}) {}

init(appName: 'billing', debug: true);
```
::

**Why**: Named arguments compile to fixed call-site descriptors verified statically regardless of argument order. Default parameter expressions must be compile-time constants (`const`) because the compiler embeds default values directly in the function metadata rather than re-evaluating arbitrary expressions before entering the body.

For runtime defaults (such as reading environment variables or timestamps), accept a nullable parameter and resolve inside the body with `??`:

::code-wrapper{language="dart"}
```dart
void configure({DateTime? startedAt}) {
  final effectiveStart = startedAt ?? DateTime.now(); // evaluated per call
  print(effectiveStart);
}
```
::

## Closures — Capture by Reference & Heap Contexts

Dart closures capture variables **by reference**, not by value. Whenever an inner function references a local variable, the Dart compiler lifts ("boxes") that variable off the stack into a heap-allocated `Context` object shared by every closure in that lexical scope.

**❌ Naive Beginner Snippet — Mutating an Outer Variable Across Callbacks**

::code-wrapper{language="dart"}
```dart
var handlers = <int Function()>[];
var i = 0; // declared OUTSIDE the for-loop header -> single shared Context slot!
for (; i < 3; i++) {
  handlers.add(() => i);
}
print([for (final h in handlers) h()]); // [3, 3, 3]
```
::

**✅ Pro Fix — Scope the Loop Variable Inside `for` or Snapshot into `final`**

::code-wrapper{language="dart"}
```dart
var handlers = <int Function()>[];
for (var i = 0; i < 3; i++) {
  final snapshot = i; // explicit immutable binding per iteration
  handlers.add(() => snapshot);
}
print([for (final h in handlers) h()]); // [0, 1, 2]
```
::

**Why**: Declaring `var i` outside the `for` header allocates a single heap cell mutated across iterations, so all closures read `3` when invoked later. Declaring `var i` inside `for (var i = ...)` (or binding `final snapshot = i`) forces the compiler to allocate a distinct `Context` cell per iteration.

## Typedefs & First-Class Function Types

Raw `Function` disables static parameter and return-type checking, deferring arity mismatches to runtime `NoSuchMethodError` crashes.

**❌ Naive Beginner Snippet — Untyped `Function`**

::code-wrapper{language="dart"}
```dart
void onRetry(Function cb) => cb(1, 'extra'); // compiles, crashes if cb takes 0 args
```
::

**✅ Pro Fix — Explicit Function Types & Generic `typedef` Aliases**

::code-wrapper{language="dart"}
```dart
typedef Validator<T> = String? Function(T value);

class Field<T> {
  final Validator<T> validate;
  const Field(this.validate);
}

final emailField = Field<String>((s) => s.contains('@') ? null : 'Invalid');
```
::

**Why**: `String? Function(T)` encodes full contravariant parameter types and covariant return types into the static type graph, allowing the analyzer and AOT compiler to inline or devirtualize call sites safely.

## Generators — `sync*` and `async*` State Machines

Dart compiles generator functions into lazy state machines:
- **`sync*` returns `Iterable<T>` (pull-based)**: Suspends at `yield` until the caller's `Iterator.moveNext()` asks for the next item. Zero intermediate list allocation.
- **`async*` returns `Stream<T>` (push/demand-driven)**: Emits values asynchronously over time and pauses automatically when a single-subscription listener pauses.
- **`yield*` delegates without manual loops**: Flattens another `Iterable` or `Stream` directly into the active generator output.

::code-wrapper{language="dart"}
```dart
Iterable<int> fibonacci() sync* {
  var (a, b) = (0, 1);
  while (true) {
    yield a; // suspends execution until next pull
    (a, b) = (b, a + b);
  }
}

final firstSix = fibonacci().take(6).toList(); // [0, 1, 1, 2, 3, 5]
```
::

Async generators (`async*`) compose time-delayed or paged I/O streams cleanly using `yield` and `yield*`:

::code-wrapper{language="dart"}
```dart
Stream<int> ticks(int count, Duration step) async* {
  for (var i = 1; i <= count; i++) {
    await Future.delayed(step);
    yield i;
  }
}

Stream<int> twoPhases() async* {
  yield* ticks(2, const Duration(milliseconds: 50)); // emits 1, 2
  yield* ticks(2, const Duration(milliseconds: 200)); // then emits 1, 2
}
```
::

## Callable Classes — Stateful Functions via `call()`

Implementing a `call()` method lets an object instance behave syntactically like a function—ideal for validators, policies, or comparators that carry configuration or state.

::code-wrapper{language="dart"}
```dart
class MinLengthRule {
  final int min;
  const MinLengthRule(this.min);

  String? call(String input) =>
      input.length >= min ? null : 'Need at least $min chars';
}

const checkPassword = MinLengthRule(12);
print(checkPassword('short')); // 'Need at least 12 chars'
```
::

## 💡 Tips & Tricks

- **Idiom**: Use `{required T param}` for mandatory named arguments so call sites remain self-documenting and compile-time checked without forcing nullable types.
- **Performance**: Tear off methods (`items.forEach(logger.info)`) instead of wrapping in lambdas (`(x) => logger.info(x)`). Note that two method tear-offs on the same instance compare equal (`a.foo == a.foo`), whereas two fresh anonymous lambdas never do.
- **Performance**: Reach for `sync*` when transforming or generating large sequences that downstream consumers might short-circuit with `.take(n)` or `.firstWhere(...)`.
- **Clarity**: Export `typedef` aliases for recurring callback shapes in public APIs so users get clear autocomplete hints instead of nested `Future<bool> Function(Map<String, Object?>)` signatures.
- **Memory**: Avoid capturing `this` (or a large `BuildContext` / controller) inside a long-lived closure when you only need one primitive field—extract `final id = widget.id;` outside the closure so the shared heap `Context` retains only `id`.

## ⚠️ Edge Cases & Gotchas

- **Gotcha — Cannot Mix `[]` and `{}`**: A Dart function can declare optional positional `[int? a]` **or** named `{int? a}` parameters, never both in the same declaration.
- **Gotcha — Default Values Must Be `const`**: `void f({List<int> ids = []})` fails to compile because `[]` allocates a mutable list. Use `const []` (and beware mutating it!) or `List<int>? ids` resolved via `ids ?? <int>[]`.
- **Gotcha — `sync*` Re-Executes on Every Pass**: Iterating the returned `Iterable` twice runs the generator body twice from the start. Materialize once with `.toList()` if you need multi-pass access.
- **Gotcha — `async*` Streams Are Single-Subscription**: Calling `.listen()` a second time throws `StateError: Stream has already been listened to`.
- **Safety — Dynamic Call Contravariance Trap**: Assigning `void Function(String)` to `void Function(Object)` fails statically, yet storing callbacks in `Function` or covariant generics (`List<void Function(T)>`) can trigger runtime `TypeError` checks on invocation.

## 🔍 Spot the Bug

What happens when `addTag('dart')` runs twice using this default parameter?

::code-wrapper{language="dart"}
```dart
List<String> addTag(String tag, {List<String> target = const []}) {
  target.add(tag);
  return target;
}
```
::

<details>
<summary>Answer</summary>

It throws **`UnsupportedError: Cannot add to an unmodifiable list`** at runtime whenever the caller omits `target`.

Because default parameter values must be compile-time constants, `const []` points to a canonicalized, deeply immutable list in read-only constant memory. Fix it by defaulting to `null` and allocating a fresh growable list per call:

::code-wrapper{language="dart"}
```dart
List<String> addTag(String tag, {List<String>? target}) =>
    (target ?? <String>[])..add(tag);
```
::

</details>
