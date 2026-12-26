---
title: "Dart — Architecture, Compilation Pipeline & Toolchain"
description: "AOT/JIT/kernel pipeline, platform conditionals, `pubspec.yaml`, native compilation."
section: "Foundations"
tags: ["introduction", "setup"]
---

# Dart — Architecture, Compilation Pipeline & Toolchain

When you run a Dart program, you aren't using a one-mode scripting interpreter or a rigid slow-rebuilding C++ compiler — Dart splits compilation through a shared Common Front-End (`CFE`) that emits portable Kernel `.dill` AST binaries. In development, the Dart VM JIT-compiles those kernel deltas in milliseconds for stateful hot reload; in production, an Ahead-of-Time (`AOT`) pipeline runs whole-program Type Flow Analysis (`TFA`) to strip unused classes and emit standalone native machine code or WebAssembly. Mastering where compile-time ends and runtime begins prevents silent production bugs when code moves from debug JIT to stripped AOT binaries.

**Practice goal** · Compare `identical()` reference identity against `==` equality for `const` vs runtime lists, and trace what survives AOT compilation.

## Quick prediction

What happens here, and why?

::code-wrapper{language="dart"}
```dart
print(identical(const [1], const [1]));
print(identical([1], [1]));
```
::

<details>
<summary>Check your reasoning</summary>

Prints `true`, then `false`. The compiler canonicalizes identical `const` objects into a single shared instance in the read-only snapshot, whereas non-const `[1]` allocates a fresh heap `List` every time it evaluates.

</details>

## Your Entry Point & Compilation Modes

Every Dart executable begins at a top-level `main` function (`void main()` or `void main(List<String> args)`). From that single entry point, Dart targets three primary execution pipelines:

| Pipeline | How It Runs | Startup & Throughput | Key Behavioral Difference |
|---|---|---|---|
| **VM JIT** (`dart run`) | Source → Kernel `.dill` → VM interpreter + optimizing JIT | Slower warm-up, peak adaptive speed, sub-second incremental reload | Evaluates `assert()` statements; supports live VM Service debugging. |
| **Native AOT** (`dart compile exe`) | Source → Kernel `.dill` → TFA tree-shaking → ARM64/x64 machine code | ~50ms instant cold start, predictable latency, small binary | **Strips all `assert()` bodies**; forbids `dart:mirrors` runtime reflection. |
| **Web** (`dart2js` / `dart2wasm`) | Source → Kernel `.dill` → optimized JS or WebAssembly GC | Browser-native execution | On JS targets, `int` compiles to IEEE-754 `Number` (53-bit exact integer limit). |

Because AOT completely erases `assert()` calls during tree-shaking, putting side effects inside an assertion is a classic beginner trap.

**❌ Naive — Putting required logic inside `assert()`:**

::code-wrapper{language="dart"}
```dart
void startServer(Map<String, String> env) {
  assert(env.putIfAbsent('PORT', () => '8080').isNotEmpty);
  print('Listening on ${env['PORT']}'); // null in AOT release!
}
```
::

**✅ Pro Fix — Reserve `assert()` strictly for side-effect-free debug invariants:**

::code-wrapper{language="dart"}
```dart
void startServer(Map<String, String> env) {
  final port = env.putIfAbsent('PORT', () => '8080');
  assert(int.tryParse(port) != null, 'Invalid debug port: $port');
  print('Listening on $port');
}
```
::

**Why**: In `dart compile exe` or `flutter build --release`, the AOT compiler eliminates the entire `assert(...)` AST node without evaluating its arguments, while `const bool.fromEnvironment('dart.vm.product')` resolves to `true` at compile time so dead branches disappear cleanly.

## Platform Conditionals & Multi-Target Imports

You cannot import `dart:io` in a browser bundle — even inside an `if (!isWeb)` check — because the compiler resolves all static imports before running a single line of code. Instead, pro Dart packages use **conditional exports/imports** resolved by the front-end compiler at zero runtime cost.

First, expose a clean platform-agnostic barrel (`lib/platform.dart`):

::code-wrapper{language="dart" filename="lib/platform.dart"}
```dart
export 'src/platform_stub.dart'
    if (dart.library.io) 'src/platform_io.dart'
    if (dart.library.js_interop) 'src/platform_web.dart';
```
::

Then implement identical function signatures in each target file:

::code-wrapper{language="dart" filename="lib/src/platform_io.dart"}
```dart
import 'dart:io';

String get hostPlatform => Platform.operatingSystem;
int get logicalCores => Platform.numberOfProcessors;
```
::

::code-wrapper{language="dart" filename="lib/src/platform_web.dart"}
```dart
String get hostPlatform => 'web';
int get logicalCores => 1; // Single isolate on web main thread
```
::

**Why**: The `CFE` checks which core libraries exist on the target (`dart.library.io` on native VM/AOT, `dart.library.js_interop` on JS/Wasm) and compiles *only* the matching file into the kernel snapshot.

## Package Configuration (`pubspec.yaml` & `pubspec.lock`)

`pubspec.yaml` defines your SDK floor (which unlocks language features like Dart 3 patterns or macros) and caret version ranges (`^1.2.0` means `>=1.2.0 <2.0.0`):

::code-wrapper{language="yaml" filename="pubspec.yaml"}
```yaml
name: order_service
version: 1.0.0
publish_to: none # Blocks accidental `dart pub publish` for private apps

environment:
  sdk: ^3.5.0

dependencies:
  http: ^1.2.2
  shelf: ^1.4.2

dev_dependencies:
  lints: ^5.0.0
  test: ^1.25.8
```
::

Manage your dependency graph and lockfile with `dart pub`:

::code-wrapper{language="bash"}
```bash
dart pub get                 # Resolves constraints & writes exact versions to pubspec.lock
dart pub outdated            # Audits upgradable minor/major dependencies
dart pub deps --style=compact # Inspects transitive dependency bloat
```
::

Commit `pubspec.lock` for **applications and servers** so CI builds the exact same dependency SHA; omit `pubspec.lock` for **reusable libraries** so downstream apps can solve version ranges freely.

## Project Anatomy & Strict Static Analysis

Dart enforces package boundaries by directory convention: entry executables live in `bin/`, public exports sit directly in `lib/<pkg>.dart`, and implementation details belong under `lib/src/` (importing another package's `lib/src/` triggers a linter warning).

Keep `bin/` entry points razor-thin so all logic under `lib/` can be imported by `test/`:

::code-wrapper{language="dart" filename="bin/server.dart"}
```dart
import 'package:order_service/order_service.dart';

Future<void> main(List<String> args) async => runOrderServer(args);
```
::

Turn on Dart's strictest type-safety checks on day one via `analysis_options.yaml` so implicit `dynamic` leaks never sneak past code review:

::code-wrapper{language="yaml" filename="analysis_options.yaml"}
```yaml
include: package:lints/recommended.yaml

analyzer:
  exclude: ["build/**", "**/*.g.dart"]
  language:
    strict-casts: true     # Forbids implicit downcasts from dynamic
    strict-inference: true # Flags untyped variables when inference falls back to dynamic
    strict-raw-types: true # Flags bare `List` instead of `List<String>`
```
::

## Compiling Standalone Binaries

When deploying to production containers or distributing CLI utilities, compile straight to an AOT executable:

::code-wrapper{language="bash"}
```bash
dart compile exe bin/server.dart -o build/server
./build/server --port=8080
```
::

`dart compile exe` bundles your tree-shaken machine code with a minimal ~5MB Dart runtime (garbage collector + event loop, zero compiler) that boots in tens of milliseconds inside minimal Linux containers. Note that `dart compile exe` compiles for your **host OS/CPU** — build Linux binaries inside a `dart:stable` Docker build stage.

## 💡 Tips & Tricks

- **Performance**: Prefer `dart compile exe` over `dart run` in Docker production containers — you drop image size from ~700MB (full SDK) to ~20MB and slash cold start from seconds to ~50ms.
- **Idiom**: Use `const bool.fromEnvironment('dart.vm.product')` for compile-time release checks; because it is `const`, TFA completely erases debug-only branches from the AOT binary.
- **Safety**: Always add `publish_to: none` in `pubspec.yaml` for proprietary apps and services so `dart pub publish` refuses to upload your code.
- **Debug**: Run `dart run --observe=8181 bin/server.dart` to attach Dart DevTools for live CPU flame charts, heap allocation snapshots, and isolate inspection.
- **Tooling**: Chain `dart format --output=none --set-exit-if-changed . && dart analyze --fatal-infos` in CI so formatting drift and type warnings fail fast.

## ⚠️ Edge Cases & Gotchas

- **Gotcha (`assert` Stripping)**: Everything inside `assert(...)` is dead-code-eliminated in AOT release builds. Never mutate state, send network calls, or validate untrusted user input inside `assert`.
- **Platform (`dart compile exe` Cross-Compilation)**: Native AOT compilation targets the host OS and architecture (`macOS arm64` cannot directly emit `linux x64`). Use multi-stage Docker builds (`FROM dart:stable AS build`) for Linux server deploys.
- **Web (`dart.library.html` Deprecation)**: Modern Dart 3.4+ Wasm targets do not expose legacy `dart:html` — branch conditional imports on `if (dart.library.js_interop)` instead so your web code works on both JS and WebAssembly.
- **Tooling (`dart file.dart` vs `dart run`)**: Running `dart lib/foo.dart` bypasses `bin/` discovery, whereas `dart run` resolves package executables (`bin/<package_name>.dart`) and precompiles faster cached kernel snapshots.
- **Packaging (`pubspec.lock` in Libraries)**: Committing `pubspec.lock` in a shared library hides breakage when newer minor versions of dependencies release; only lock executables and apps.
- **SDK Floor Drift**: Using Dart 3.5 syntax (like digit separators or updated type inference) when `pubspec.yaml` still declares `sdk: '>=3.0.0 <4.0.0'` causes immediate analyzer failures even if your installed SDK is 3.7.

## 🔍 Spot the Bug

A backend engineer writes an order processor that works locally under `dart run --enable-asserts`, then silently drops audit logs in the Docker AOT production binary:

::code-wrapper{language="dart"}
```dart
Future<void> processOrder(String orderId) async {
  assert(await recordAuditLog(orderId), 'Audit log failed for $orderId');
  await chargeCard(orderId);
}
```
::

Why does this fail in production, and how do you fix it?

<details>
<summary>Answer</summary>

Besides `await` not being valid inside `assert` if synchronous, any expression placed inside `assert(...)` is **completely stripped out by the AOT compiler** in release builds (`dart compile exe`). In production, `recordAuditLog(orderId)` is never called at all, while `chargeCard(orderId)` still executes.

**Fix** — Use explicit runtime control flow (`if` + `throw`) for operational requirements and side effects:

::code-wrapper{language="dart"}
```dart
Future<void> processOrder(String orderId) async {
  if (!await recordAuditLog(orderId)) {
    throw StateError('Audit log failed for $orderId');
  }
  await chargeCard(orderId);
}
```
::

Use `assert` exclusively for internal programmer invariants that have zero side effects.

</details>
