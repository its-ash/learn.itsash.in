---
title: "Dart — Testing, Mocking & Async Test Patterns"
description: "Matcher composition, async test semantics, `mocktail`, parameterized tests."
section: "Advanced"
tags: ["testing"]
---

# Dart — Testing, Mocking & Async Test Patterns

A test suite is only valuable when a broken invariant guarantees a red build — and in async Dart, the easiest mistake to make is writing a green test whose assertions never actually finished running before `test()` returned. Under the hood, `package:test` executes each test case inside its own guarded async `Zone` that tracks returned `Future`s, registered callbacks, and stream matchers. A pro writes deterministic, isolated tests using per-test `setUp`, type-safe `having(...)` matchers, `await expectLater(...)` for futures and streams, and lightweight fakes or zero-codegen `mocktail` stubs.

**Practice goal** · Test positive infinity separately from NaN.

## Quick prediction

What happens here, and why?

::code-wrapper{language="dart"}
```dart
expect(double.nan, isNaN);
```
::

<details>
<summary>Check your reasoning</summary>

Passes! Under IEEE 754 floating-point rules, `double.nan == double.nan` evaluates to `false`, so `expect(val, double.nan)` caution-worthy traps beginners unless a dedicated `isNaN` (or `equals(double.nan)`, which special-cases NaN in `package:matcher`) is used, separate from `double.infinity`.

</details>

## Test Lifecycle & Isolation — `setUp` vs `setUpAll`

Shared mutable state across tests causes flaky failures that only reproduce when tests run in a specific order. Allocate fresh state before **every** test in `setUp`, and reserve `setUpAll` strictly for expensive read-only resources.

| Hook | Runs | Best For | Trap |
| :--- | :--- | :--- | :--- |
| `setUp` / `tearDown` | Before / after **every** `test()` in the `group` | Fresh repositories, mocks, temp directories | Mutating outer variables declared outside `setUp` |
| `setUpAll` / `tearDownAll` | **Once** per `group` | Starting a local SQLite/HTTP test container | Shared state leaks from test A into test B |

::code-wrapper{language="dart"}
```dart
void main() {
  group('Cart', () {
    late Cart cart;
    setUp(() => cart = Cart()); // brand-new instance before EVERY test
    tearDown(() => cart.clear());

    test('starts empty', () => expect(cart.totalCents, 0));
    test('adds line item', () {
      cart.add(priceCents: 499);
      expect(cart.totalCents, 499);
    });
  });
}
```
::

## High-Signal Matchers — `isA<T>().having(...)`

Instead of unpacking fields manually or writing brittle `predicate` lambdas that print `false` on failure, chain `.having(selector, label, matcher)` onto `isA<T>()` for crystal-clear failure diffs on objects and exceptions.

**❌ Naive — `try`/`catch` boilerplate that silently passes if nothing throws!**

::code-wrapper{language="dart"}
```dart
test('rejects negative deposit', () {
  try {
    deposit(-10); // BUG: if deposit(-10) forgets to throw, test STILL PASSES!
  } on ArgumentError catch (e) {
    expect(e.name, 'amount');
  }
});
```
::

**✅ Pro Fix — Closure + `throwsA` + `isA<T>().having(...)`**

::code-wrapper{language="dart"}
```dart
test('rejects negative deposit', () {
  expect(
    () => deposit(-10), // pass a tear-off/closure so expect catches the throw
    throwsA(isA<ArgumentError>().having((e) => e.name, 'name', 'amount')),
  );
});
```
::

**Why:** Wrapping synchronous throwing code in `() => ...` lets `throwsA` invoke it inside `expect` and fail immediately if it returns normally, while `.having(...)` reports the exact mismatched property name and actual value on failure.

Other essential matchers pros reach for daily:

::code-wrapper{language="dart"}
```dart
expect(0.1 + 0.2, closeTo(0.3, 1e-9)); // float tolerance (never exact ==)
expect(['b', 'a'], unorderedEquals(['a', 'b'])); // order-independent match
expect(user, isA<User>().having((u) => u.age, 'age', inInclusiveRange(18, 65)));
```
::

## Async & Stream Testing — `await expectLater`

When testing futures or streams with async matchers (`completion`, `throwsA`, `emitsInOrder`), always mark the test callback `async` and **`await expectLater(...)`** so execution ordering is deterministic.

**❌ Naive — Calling an async function directly inside synchronous `expect`**

::code-wrapper{language="dart"}
```dart
test('throws 404 on missing user', () {
  expect(fetchUser(999), throwsA(isA<NotFoundException>())); // unawaited async matcher!
  verifyCleanupRan(); // runs BEFORE fetchUser(999) even finishes!
});
```
::

**✅ Pro Fix — `await expectLater` sequences assertions deterministically**

::code-wrapper{language="dart"}
```dart
test('throws 404 on missing user', () async {
  await expectLater(fetchUser(999), throwsA(isA<NotFoundException>()));
  verifyCleanupRan(); // guaranteed to run AFTER fetchUser rejects
});
```
::

**Why:** `expectLater` returns a `Future` that completes only after the target `Future` or `Stream` resolves against the matcher, ensuring subsequent teardown checks or mocks aren't verified prematurely.

For `Stream`s, compose `emitsInOrder`, `emitsError`, and `emitsDone`:

::code-wrapper{language="dart"}
```dart
test('countdown emits ticks then closes', () async {
  await expectLater(
    countdown(from: 2),
    emitsInOrder([2, 1, 0, emitsDone]),
  );
});
```
::

## Fakes vs Mocks (`mocktail`)

Prefer a lightweight in-memory **Fake** for stateful collaborators (repositories, clocks, storage), and use **`package:mocktail`** (zero `build_runner` codegen!) when verifying exact outbound interactions with external gateways.

**Stubbing and verifying an external gateway with `mocktail`**

::code-wrapper{language="dart"}
```dart
class MockBillingApi extends Mock implements BillingApi {}

test('charges card once and caches receipt', () async {
  final api = MockBillingApi();
  when(() => api.charge(cents: any(named: 'cents'))).thenAnswer((_) async => 'rcpt_1');

  final svc = CheckoutService(api);
  expect(await svc.pay(500), 'rcpt_1');
  verify(() => api.charge(cents: 500)).called(1);
  verifyNoMoreInteractions(api);
});
```
::

## Table-Driven Parameterized Tests with Records

Dart loops inside `group(...)` register real individual test cases at startup — combine Dart 3 records with destructuring for zero-boilerplate table-driven tests:

::code-wrapper{language="dart"}
```dart
group('slugify', () {
  for (final (input, expected) in [
    ('Hello World!', 'hello-world'),
    ('  Dart   3.6 ', 'dart-3-6'),
    ('', ''),
  ]) {
    test('"$input" -> "$expected"', () => expect(slugify(input), expected));
  }
});
```
::

## 💡 Tips & Tricks

- **Performance**: Prefer in-memory `Fake` implementations (`class FakeRepo implements UserRepo`) or `package:mocktail` over `package:mockito` so running `dart test` never blocks on a 20-second `build_runner` codegen step.
- **Determinism**: Control timers and `Future.delayed` instantly without sleeping wall-clock milliseconds by running timer-heavy logic inside `FakeAsync` from `package:fake_async`:

::code-wrapper{language="dart"}
```dart
fakeAsync((async) {
  var fired = false;
  Timer(const Duration(minutes: 5), () => fired = true);
  async.elapse(const Duration(minutes: 5)); // 0ms real time!
  expect(fired, isTrue);
});
```
::

- **Idiom**: Check out `package:checks` (the Dart team's modern type-safe replacement for `package:matcher`) for IDE-autocompleted expectations like `check(items).length.equals(3)`.
- **Debug**: Run a single failing test fast from the CLI with `dart test test/cart_test.dart --plain-name "rejects negative deposit"`.

## ⚠️ Edge Cases & Gotchas

- **Gotcha — Test filenames MUST end in `_test.dart`**: `dart test` silently ignores `test/auth_spec.dart` or `test/helpers.dart` during directory discovery; every executable test suite must match `*_test.dart`.
- **Gotcha — Calling `syncFn()` instead of `() => syncFn()` in `expect` crashes early**: Writing `expect(parse('bad'), throwsFormatException)` evaluates `parse('bad')` *before* `expect` is even entered, aborting the test with an uncaught exception instead of matching it! (Async functions returning a `Future`, by contrast, *can* be passed directly to `await expectLater(asyncFn(), throwsA(...))`).
- **Gotcha — `mocktail` requires `registerFallbackValue` for custom types with `any()`**: Under sound null safety, `any()` must return a dummy value of parameter type `T`; register custom types once in `setUpAll(() => registerFallbackValue(DummyUser()))`.
- **Gotcha — Stubbing unawaited `Future<void>` methods in `mocktail`**: An unstubbed method on a `Mock` returns `null` at runtime, which throws a `TypeError` when the production signature returns non-nullable `Future<void>` — always stub `when(() => mock.log(any())).thenAnswer((_) async {})`.
- **Gotcha — Stream matchers hang if the stream never closes and you assert `emitsDone`**: Broadcast `StreamController`s stay open until `.close()` is called; either close the controller during the test or omit `emitsDone`.

## 🔍 Spot the Bug

The developer expects `expect` to catch `ArgumentError`, yet running `dart test` fails the test with an **uncaught** `Invalid argument(s): Must be positive` stack trace! Why?

::code-wrapper{language="dart"}
```dart
int sqrtFloor(int n) {
  if (n < 0) throw ArgumentError('Must be positive');
  return n;
}

void main() {
  test('throws on negative input', () {
    expect(sqrtFloor(-4), throwsArgumentError);
  });
}
```
::

<details>
<summary>Answer</summary>

Dart evaluates function arguments eagerly before calling `expect(...)`. Because `sqrtFloor(-4)` is synchronous, it throws `ArgumentError` **before `expect` is ever invoked**, crashing the test immediately!

Wrap synchronous throwing calls in a zero-argument closure `() => ...` so `expect` can invoke it inside its internal `try`/`catch`:

::code-wrapper{language="dart"}
```dart
test('throws on negative input', () {
  expect(() => sqrtFloor(-4), throwsArgumentError);
});
```
::

</details>
