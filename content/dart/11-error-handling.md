---
title: "Dart — Exceptions, Error Hierarchy & Async Error Propagation"
description: "`Exception` vs `Error`, `rethrow` stack preservation, `runZonedGuarded`, swallow traps."
section: "Intermediate"
tags: ["error", "handling"]
---

# Dart — Exceptions, Error Hierarchy & Async Error Propagation

Every production Dart app faces two fundamentally different failures: external world hiccups you must recover from (dropped Wi-Fi, malformed JSON, 429 rate limits) and internal programmer mistakes that mean your invariants are broken (out-of-bounds indices, uninitialized `late` fields). Dart splits these cleanly at the type level into **`Exception`** (expected, recoverable) and **`Error`** (bugs that must crash loud and fast). Under the hood, a pro treats stack traces and async `Zone` boundaries as forensic evidence — preserving original throw sites with `rethrow` and never letting unawaited futures or broad `catch (e)` blocks swallow fatal bugs.

**Practice goal** · Report invalid decimals without turning them into zero.

## Quick prediction

What happens here, and why?

::code-wrapper{language="dart"}
```dart
print(int.tryParse('3.5') ?? 0);
```
::

<details>
<summary>Check your reasoning</summary>

Prints `0`. `int.tryParse` returns `null` for `'3.5'`, and `?? 0` silently turns malformed input into a valid `0` — erasing the difference between `"0"` and `"3.5"`. Use `int.parse` to throw `FormatException` or handle `null` explicitly before defaulting.

</details>

## `Exception` vs `Error` — The Semantic Boundary

Dart allows throwing any non-null object, so a naked `catch (e)` catches *everything* — including `Error` subclasses that signal corrupt program state.

| Base Type | Common Subtypes | Meaning | Pro Action |
| :--- | :--- | :--- | :--- |
| **`Exception`** | `FormatException`, `HttpException`, `TimeoutException`, custom domain exceptions | Expected external/input failure | Catch specifically with `on Type catch (e)` and recover (retry, prompt user, return 4xx) |
| **`Error`** | `RangeError`, `StateError`, `ArgumentError`, `LateInitializationError`, `TypeError` | Contract violation / code bug | **Do not catch** in business logic; let it crash to your top-level crash reporter and fix the bug |

**❌ Naive — Naked `catch (e)` swallows programmer bugs**

::code-wrapper{language="dart"}
```dart
try {
  final first = users[0]; // throws RangeError when `users` is empty!
  await syncUser(first);
} catch (e) {
  showToast('Offline, will retry later'); // lies to the user, hides RangeError!
}
```
::

**✅ Pro Fix — Filter with `on` for expected `Exception`s only**

::code-wrapper{language="dart"}
```dart
if (users.isEmpty) return;
try {
  await syncUser(users.first);
} on SocketException catch (e) {
  showToast('Offline (${e.message}), will retry later');
}
```
::

**Why:** `on SocketException` matches only network `Exception` instances at the VM exception-dispatch table, allowing unexpected `RangeError` or `StateError` bugs to unwind the stack immediately with an intact trace.

## Custom Sealed Exceptions — Exhaustive Domain Recovery

Implement `Exception` on a `sealed class` hierarchy so callers can catch specific failures or pattern-match exhaustively over every domain error your layer can produce.

::code-wrapper{language="dart"}
```dart
sealed class AuthException implements Exception {
  final String message;
  const AuthException(this.message);
}

final class RateLimitedException extends AuthException {
  final Duration retryAfter;
  const RateLimitedException(this.retryAfter) : super('Too many attempts');
}

final class InvalidTokenException extends AuthException {
  const InvalidTokenException() : super('Token expired or revoked');
}
```
::

When matching `on` clauses, order them **from most specific to broadest** — Dart evaluates `on` blocks top-to-bottom and executes only the first match:

::code-wrapper{language="dart"}
```dart
try {
  await refreshSession();
} on RateLimitedException catch (e) {
  await Future<void>.delayed(e.retryAfter);
} on AuthException catch (e) {
  redirectToLogin(e.message); // catches InvalidTokenException & other subtypes
}
```
::

## `rethrow` vs `throw e` — Preserving Stack Traces

When you catch an error to log metrics or roll back a transaction before passing it up, `throw e` overwrites the stack trace while `rethrow` keeps the exact line where the failure began.

**❌ Naive — `throw e` destroys the original crash site**

::code-wrapper{language="dart"}
```dart
try {
  await chargeCard();
} catch (e) {
  metrics.increment('charge_failed');
  throw e; // resets stackTrace to THIS line — root cause inside chargeCard() is lost!
}
```
::

**✅ Pro Fix — Capture `(e, st)` and `rethrow`**

::code-wrapper{language="dart"}
```dart
try {
  await chargeCard();
} catch (e, st) {
  logger.error('Charge failed', error: e, stackTrace: st);
  rethrow; // preserves original stack frames from deep inside chargeCard()
}
```
::

**Why:** `throw e` executes a fresh throw instruction that records a brand-new stack trace starting at the `catch` block, whereas `rethrow` instructs the Dart runtime to resume unwinding with the existing exception object and its original `StackTrace`.

## Async Error Propagation & `Zone` Boundaries

`try`/`catch` only catches errors from futures that are **`await`ed** inside the `try` block. Returning a `Future` without `await`, or firing an unawaited future, lets its error escape the lexical `try`/`catch` into the active async `Zone`.

**❌ Naive — Returning an unawaited `Future` inside `try`**

::code-wrapper{language="dart"}
```dart
Future<String> loadConfig() {
  try {
    return File('missing.json').readAsString(); // escapes try/catch!
  } on FileSystemException {
    return Future.value('{}'); // NEVER reached when readAsString rejects!
  }
}
```
::

**✅ Pro Fix — Mark `async` and `await` inside `try`**

::code-wrapper{language="dart"}
```dart
Future<String> loadConfig() async {
  try {
    return await File('missing.json').readAsString();
  } on FileSystemException {
    return '{}';
  }
}
```
::

**Why:** Without `await`, the `try` block succeeds synchronously as soon as the pending `Future` object is created and returned; the `FileSystemException` fires ticks later on the event loop after the `try` frame has already popped.

For top-level crash reporting of stray unawaited futures, use `PlatformDispatcher.instance.onError` (Flutter) or `runZonedGuarded` (CLI/server):

::code-wrapper{language="dart"}
```dart
void main() {
  runZonedGuarded(() async {
    await startServer();
  }, (Object error, StackTrace stack) {
    stderr.writeln('Uncaught zone error: $error\n$stack');
  });
}
```
::

## `finally` Masking Trap

`finally` runs on normal return, `throw`, and `rethrow` — but if code inside `finally` throws, it **completely replaces** the original exception that was unwinding.

**❌ Naive — Throwing during cleanup masks the real failure**

::code-wrapper{language="dart"}
```dart
try {
  await queryDb(conn); // throws SqlSyntaxException
} finally {
  await conn.close(); // if socket already died, close() throws and erases SqlSyntaxException!
}
```
::

**✅ Pro Fix — Guard fallible cleanup inside `finally`**

::code-wrapper{language="dart"}
```dart
try {
  await queryDb(conn);
} finally {
  try {
    await conn.close();
  } on Exception catch (cleanupErr) {
    logger.warn('Close failed: $cleanupErr'); // original exception continues unwinding
  }
}
```
::

**Why:** A stack frame can only propagate one active exception at a time; an unhandled throw inside `finally` aborts propagation of the pending exception in favor of the new one.

## 💡 Tips & Tricks

- **Safety**: Override `toString()` on every custom `Exception` class to include structured context (`statusCode`, `endpoint`, `field`); otherwise `print(e)` logs the useless string `Instance of 'ApiException'`.
- **Idiom**: Use `Error.throwWithStackTrace(DomainException(e), st)` when wrapping a low-level exception in a domain exception so crash tools still point to the original failure line:

::code-wrapper{language="dart"}
```dart
try {
  return jsonDecode(raw) as Map<String, dynamic>;
} on FormatException catch (e, st) {
  Error.throwWithStackTrace(PayloadException('Bad JSON: ${e.message}'), st);
}
```
::

- **Clarity**: Enable the `unawaited_futures` and `only_throw_errors` lint rules in `analysis_options.yaml` so the analyzer flags forgotten `await`s and stray `throw 'string'` literals at compile time.
- **Debug**: When intentionally firing a background future, wrap it in `unawaited(task().catchError(...))` from `dart:async` to document intent and attach an explicit error handler.

## ⚠️ Edge Cases & Gotchas

- **Gotcha — `assert()` disappears in release builds**: `assert(amount > 0)` is completely stripped by the AOT/web production compilers; validate runtime inputs with `if (amount <= 0) throw ArgumentError.value(amount, 'amount')`.
- **Gotcha — `on Exception` does NOT catch `Error` or thrown strings**: `on Exception catch (e)` only catches types implementing `Exception`; only a bare `catch (e, st)` (or `on Object catch (e, st)`) catches `Error` subtypes at top-level logging boundaries.
- **Gotcha — `return` inside `finally` hijacks exceptions**: Placing a `return` statement inside a `finally` block silently cancels any exception thrown in `try` or `catch` — never `return` from `finally`.
- **Gotcha — Zone mismatch when crossing `runZonedGuarded`**: Creating a `Completer` or binding callbacks outside `runZonedGuarded` and completing them inside can trigger zone-mismatch warnings in Flutter if `WidgetsFlutterBinding.ensureInitialized()` wasn't initialized in the same zone.
- **Gotcha — `Future.wait` drops sibling errors by default**: If two parallel futures fail in `Future.wait([a(), b()])`, the first error rejects immediately and later errors can go unhandled or discard cleanup unless you handle per-future cleanup carefully.

## 🔍 Spot the Bug

Why does `parsePort('abc')` crash the entire server with an unhandled `FormatException` despite being wrapped in `try`/`on FormatException`?

::code-wrapper{language="dart"}
```dart
Future<int> parsePort(String raw) {
  try {
    return Future.delayed(
      const Duration(milliseconds: 10),
      () => int.parse(raw),
    );
  } on FormatException {
    return Future.value(8080);
  }
}
```
::

<details>
<summary>Answer</summary>

`parsePort` is **not `async`** and does not `await` `Future.delayed(...)`. The `try` block simply constructs the `Future`, returns it synchronously without throwing, and exits. Ten milliseconds later, `int.parse('abc')` throws `FormatException` inside the timer callback after the `try`/`on FormatException` frame is already gone.

Mark the function `async` and `await` the future inside `try`:

::code-wrapper{language="dart"}
```dart
Future<int> parsePort(String raw) async {
  try {
    return await Future.delayed(
      const Duration(milliseconds: 10),
      () => int.parse(raw),
    );
  } on FormatException {
    return 8080;
  }
}
```
::

</details>
