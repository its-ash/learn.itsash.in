---
title: "Dart — Libraries, Visibility & Package Architecture"
description: "Library-private `_`, conditional imports, barrel files, deferred loading."
section: "Advanced"
tags: ["packages", "libraries"]
---

# Dart — Libraries, Visibility & Package Architecture

In Dart, **every `.dart` file is its own library**, and that single rule governs privacy, API boundaries, tree-shaking, and multi-platform compilation. Unlike Java or TypeScript, Dart has no `public`, `protected`, or `private` keywords — a leading underscore (`_`) makes a symbol **library-private**, not class-private. A pro designs packages around a tiny public barrel in `lib/`, hides implementation files inside `lib/src/`, swaps native vs. web backends at compile time via conditional exports, and links monorepos with native **Dart Pub Workspaces**.

**Practice goal** · Import two packages exposing the same identifier.

## Quick prediction

What happens here, and why?

::code-wrapper{language="dart"}
```dart
import 'dart:math' show min;
```
::

<details>
<summary>Check your reasoning</summary>

Brings **only** `min` into lexical scope from `dart:math`; siblings like `max`, `pi`, and `Random` remain invisible unless added to `show` or imported separately.

</details>

## Library Visibility — `_` Is File-Level, Not Class-Level

Any identifier starting with `_` (class, field, method, extension, or top-level function) is visible to **every** declaration inside the same library (the file plus any `part` files), and completely invisible outside it.

**❌ Naive — Assuming `_secret` is hidden from sibling classes in the same file**

::code-wrapper{language="dart"}
```dart
// lib/vault.dart
class Vault {
  String _pin = '1234';
}

class Auditor {
  void peek(Vault v) => v._pin = '0000'; // compiles! Same file = same library
}
```
::

**✅ Pro Fix — Isolate encapsulated state in its own file under `lib/src/`**

::code-wrapper{language="dart"}
```dart
// lib/src/vault.dart
class Vault {
  String _pin = '1234';
  bool verify(String input) => input == _pin;
}
```
::

::code-wrapper{language="dart"}
```dart
// lib/src/auditor.dart
import 'vault.dart';

void peek(Vault v) => v.verify('0000'); // `v._pin` is now a compile-time error!
```
::

**Why:** The Dart front-end scopes `_` symbols to the enclosing library URI (`package:app/src/vault.dart`); moving `Vault` into its own file puts `Auditor` in a different library URI where `_pin` cannot be resolved.

## Import Combinators — `as`, `show`, `hide`

When two packages export colliding names (for example, both `package:http` and `package:dio` define `Response`), combinators resolve the clash at the import line with zero runtime cost.

| Directive | Syntax | Effect |
| :--- | :--- | :--- |
| **Prefix (`as`)** | `import 'package:http/http.dart' as http;` | Scopes all symbols under `http.Response`, `http.get` |
| **Whitelist (`show`)** | `import 'dart:math' show min, max;` | Exposes *only* listed symbols into scope |
| **Blacklist (`hide`)** | `import 'pkg.dart' hide Client;` | Exposes everything *except* `Client` |

::code-wrapper{language="dart"}
```dart
import 'package:app_a/models.dart' show User;
import 'package:app_b/models.dart' as b show User;

(User, b.User) pair(User first, b.User second) => (first, second);
```
::

## Package Layout & Barrel Files (`lib/` vs `lib/src/`)

Every file directly under `lib/` (outside `lib/src/`) is part of your package's public semver contract. Keep implementation details inside `lib/src/` and expose a curated **barrel file** at `lib/<package_name>.dart`.

::code-wrapper{language="dart" filename="lib/payments.dart"}
```dart
export 'src/client.dart' show PaymentClient;
export 'src/models/charge.dart';
export 'src/errors.dart' hide InternalWireException;
```
::

Consumers then import `package:payments/payments.dart` and never reach into `package:payments/src/...` (the Dart analyzer triggers `implementation_imports` warnings if external packages import another package's `src/`).

## Conditional Exports — Zero-Cost Multi-Platform Switching

Importing `dart:io` breaks web/Wasm builds, while `dart:js_interop` breaks native CLI/mobile builds. Conditional `import`/`export` picks the right implementation **at compile time** and dead-code-eliminates the unused files.

Note: Always test **`dart.library.js_interop`** (not legacy `dart.library.html`, which fails under `dart2wasm`!).

::code-wrapper{language="dart" filename="lib/src/storage.dart"}
```dart
export 'storage_stub.dart'
    if (dart.library.io) 'storage_io.dart'
    if (dart.library.js_interop) 'storage_web.dart';
```
::

All three files expose the exact same top-level or class signature so callers stay 100% platform-agnostic:

::code-wrapper{language="dart" filename="lib/src/storage_stub.dart"}
```dart
String readOrigin() => throw UnsupportedError('Unsupported platform');
```
::

::code-wrapper{language="dart" filename="lib/src/storage_io.dart"}
```dart
import 'dart:io';
String readOrigin() => Platform.operatingSystem;
```
::

::code-wrapper{language="dart" filename="lib/src/storage_web.dart"}
```dart
import 'dart:js_interop';

@JS('location.origin')
external String get _origin;
String readOrigin() => _origin;
```
::

## Deferred Loading — On-Demand Code Splitting

On web (JS/Wasm) and Flutter Android deferred components, `deferred as` splits heavy, rarely visited features out of the startup bundle until `loadLibrary()` is awaited.

::code-wrapper{language="dart"}
```dart
import 'package:app/pdf_exporter.dart' deferred as pdf;

Future<void> onExportTap() async {
  await pdf.loadLibrary(); // downloads & initializes chunk once (idempotent)
  pdf.renderInvoice();
}
```
::

## Monorepos — Native Pub Workspaces (Dart 3.6+)

Modern Dart monorepos no longer require scattered relative `path:` overrides or third-party bootstrap scripts to share a lockfile: **Pub Workspaces** resolve every package in a repo together into a single root `pubspec.lock`.

::code-wrapper{language="yaml" filename="pubspec.yaml"}
```yaml
name: _repo_workspace
publish_to: none
environment:
  sdk: ^3.6.0
workspace:
  - packages/core_models
  - apps/api_server
```
::

Each member package simply opts in with `resolution: workspace` and declares normal dependency names:

::code-wrapper{language="yaml" filename="apps/api_server/pubspec.yaml"}
```yaml
name: api_server
resolution: workspace
environment:
  sdk: ^3.6.0
dependencies:
  core_models: any
```
::

## 💡 Tips & Tricks

- **Safety**: Use `if (dart.library.js_interop)` instead of `if (dart.library.html)` for web conditional imports — `dart2wasm` does not support `dart:html`, so `dart.library.html` evaluates to `false` on Wasm builds and silently falls back to your stub!
- **Performance**: Prefer `show` on barrel `export` statements (`export 'src/api.dart' show ApiClient;`) so internal helper classes added later to `src/api.dart` never leak accidentally into your public semver API.
- **Operations**: Commit `pubspec.lock` for deployable **applications** (CLI, server, Flutter app) to guarantee reproducible builds, and gitignore `pubspec.lock` for published **reusable packages** so CI tests against the latest compatible dependency range.
- **Idiom**: Use unnamed `library;` at the top of a file only when attaching library-level doc comments or `@Deprecated` annotations — named `library foo;` declarations are legacy and unnecessary.

## ⚠️ Edge Cases & Gotchas

- **Gotcha — Calling a `deferred` symbol before `loadLibrary()` throws at runtime**: You cannot reference types from a `deferred as` prefix in variable type annotations or `is` checks, and invoking functions before `await prefix.loadLibrary()` throws a `DeferredLoadException` / `NoSuchMethodError`.
- **Gotcha — `part` / `part of` merges private `_` visibility**: Files joined with `part` and `part of` share the exact same library scope (including all `_` private members); reserve `part` strictly for generated files (`*.g.dart`, `*.freezed.dart`) and Dart 3 `sealed` subclasses that must span multiple files.
- **Gotcha — Circular imports ARE legal in Dart, with one trap**: Dart allows file A and file B to `import` each other, **except** circular dependencies between `const` expressions or top-level field initializers fail at compile/init time.
- **Gotcha — `lib/src/` privacy is a lint convention, not a compiler wall**: Nothing stops a consumer from writing `import 'package:foo/src/secret.dart';` except an analyzer warning — never store actual secrets there, and mark truly internal symbols with `_` or `@internal` from `package:meta`.
- **Gotcha — Relative imports crossing `lib/` break type identity**: Mixing `import 'package:my_app/user.dart'` and `import '../lib/user.dart'` from `bin/` or `test/` could historically load two distinct library URIs; enable the `avoid_relative_lib_imports` lint and always use `package:` URIs across `lib/` boundaries.

## 🔍 Spot the Bug

A cross-platform package compiles and works in Chrome with `dart compile js`, but throws `UnsupportedError: Unsupported platform` at runtime when compiled to WebAssembly with `dart compile wasm`! Why?

::code-wrapper{language="dart" filename="lib/clock.dart"}
```dart
export 'src/clock_stub.dart'
    if (dart.library.io) 'src/clock_io.dart'
    if (dart.library.html) 'src/clock_web.dart';
```
::

<details>
<summary>Answer</summary>

`dart compile wasm` (`dart2wasm`) removes legacy `dart:html` completely in favor of `dart:js_interop` and `package:web`. Under Wasm compilation, neither `dart.library.io` nor `dart.library.html` is available, so the compiler falls back to `src/clock_stub.dart`!

Switch the web condition to `dart.library.js_interop` (which is `true` on **both** JS and Wasm web compilers) and implement `clock_web.dart` using `dart:js_interop` / `package:web`:

::code-wrapper{language="dart" filename="lib/clock.dart"}
```dart
export 'src/clock_stub.dart'
    if (dart.library.io) 'src/clock_io.dart'
    if (dart.library.js_interop) 'src/clock_web.dart';
```
::

</details>
