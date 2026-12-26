---
title: "Dart — Tooling, Code Generation & CI/CD Pipeline"
description: "Strict analysis, `build_runner`, `freezed`/`json_serializable`, CI pipeline."
section: "Advanced"
tags: ["tooling", "ecosystem"]
---

# Dart — Tooling, Code Generation & CI/CD Pipeline

Because Dart forbids runtime reflection (`dart:mirrors`) on Flutter AOT and web targets to keep tree-shaken binaries tiny, production Dart moves metaprogramming to **compile-time static analysis and AST code generation**. Beginners fight mysterious `dynamic` runtime crashes and manual JSON boilerplate; pros lock down the analyzer's three strict type-inference gates, let `build_runner` synthesize immutable `freezed` / `json_serializable` `part` files, manage monorepos with native Dart Pub Workspaces, and enforce zero-warning gates in CI.

**Practice goal** · Check formatting without touching the working tree.

## Quick prediction

What happens here, and why?

::code-wrapper{language="bash"}
```bash
dart format --output=none --set-exit-if-changed .
```
::

<details>
<summary>Check your reasoning</summary>

Scans every `.dart` file without writing changes to disk (`--output=none`) and exits with code `1` if any file differs from canonical Dart formatting (`--set-exit-if-changed`). Use this exact one-liner as your first CI check so unformatted PRs fail fast without dirtying the runner's git tree.

</details>

## Strict Static Analysis — `analysis_options.yaml`

By default, the Dart analyzer still permits subtle `dynamic` leaks—such as declaring `List items = []` (raw type defaults to `List<dynamic>`) or omitting return types on callbacks. Professionals enable all three strict language modes and exclude generated `*.g.dart` / `*.freezed.dart` artifacts:

| Language Flag | What Naive Code It Blocks | Runtime Failure Prevented |
| :--- | :--- | :--- |
| **`strict-casts: true`** | Implicit downcasts from `Object?` / `dynamic` without explicit `as` or `is` | Silent runtime `TypeError` on unchecked JSON values |
| **`strict-inference: true`** | Unconstrained `var x;` or generic calls where type falls back to `dynamic` | Accidental `NoSuchMethodError` on inferred `dynamic` |
| **`strict-raw-types: true`** | Bare `List` or `Map` annotations without `<T>` type arguments | Erased `List<dynamic>` bypassing collection type safety |

Configure `analysis_options.yaml` at your workspace root:

::code-wrapper{language="yaml" filename="analysis_options.yaml"}
```yaml
include: package:lints/recommended.yaml

analyzer:
  exclude:
    - "build/**"
    - "**/*.g.dart"
    - "**/*.freezed.dart"
  language:
    strict-casts: true
    strict-inference: true
    strict-raw-types: true
```
::

Layer high-signal safety and performance lints directly below `analyzer:`:

::code-wrapper{language="yaml" filename="analysis_options.yaml"}
```yaml
linter:
  rules:
    - avoid_dynamic_calls
    - unawaited_futures
    - cancel_subscriptions
    - close_sinks
    - prefer_const_constructors
    - prefer_final_locals
```
::

> **Legacy cleanup**: Remove `strong-mode: implicit-casts: false` if you see it in older repos—it was deprecated in Dart 3 in favor of `analyzer.language.strict-*`.

## Code Generation — `build_runner`, `json_serializable`, & `freezed`

`build_runner` reads source AST annotations (`@JsonSerializable`, `@freezed`, `@riverpod`) and emits companion `part` files compiled straight into the same library scope—giving AOT binaries full reflection-like power with zero runtime overhead.

::code-wrapper{language="bash"}
```bash
dart run build_runner build --delete-conflicting-outputs
dart run build_runner watch -d
```
::

### Typed JSON with `json_serializable`

Link the generated file with `part 'user.g.dart';` and map wire-format keys via `@JsonKey`:

::code-wrapper{language="dart" filename="lib/user.dart"}
```dart
import 'package:json_annotation/json_annotation.dart';

part 'user.g.dart';

@JsonSerializable(fieldRename: FieldRename.snake)
class User {
  final int id;
  final String displayName;
  const User({required this.id, required this.displayName});

  factory User.fromJson(Map<String, Object?> json) => _$UserFromJson(json);
  Map<String, Object?> toJson() => _$UserToJson(this);
}
```
::

For non-standard wire formats (like Unix epoch milliseconds), attach a reusable `JsonConverter<DartType, JsonType>`:

::code-wrapper{language="dart"}
```dart
class EpochConverter implements JsonConverter<DateTime, int> {
  const EpochConverter();
  @override
  DateTime fromJson(int ms) => DateTime.fromMillisecondsSinceEpoch(ms, isUtc: true);
  @override
  int toJson(DateTime dt) => dt.millisecondsSinceEpoch;
}
```
::

### Immutable Models & Sealed Unions with `freezed`

`freezed` eliminates boilerplate for value equality (`==` / `hashCode`), deep `copyWith`, and exhaustive sealed union types:

::code-wrapper{language="dart" filename="lib/load_state.dart"}
```dart
import 'package:freezed_annotation/freezed_annotation.dart';

part 'load_state.freezed.dart';

@freezed
sealed class LoadState<T> with _$LoadState<T> {
  const factory LoadState.idle() = Idle<T>;
  const factory LoadState.ready(T data) = Ready<T>;
  const factory LoadState.failed(String reason) = Failed<T>;
}
```
::

Because `LoadState<T>` is `sealed`, the Dart 3 compiler verifies exhaustive pattern matching across every variant without a fallback `_` branch:

::code-wrapper{language="dart"}
```dart
String render<T>(LoadState<T> state) => switch (state) {
  Idle() => 'Waiting',
  Ready(:final data) => 'Loaded: $data',
  Failed(:final reason) => 'Error: $reason',
};
```
::

## Formatting, Fixing & Profiling CLI

Dart ships a batteries-included CLI toolchain (`dart format`, `dart fix`, `dart analyze`, `dart devtools`) so teams never bikeshed Prettier configs or manual lint migrations:

| Command | What It Does Under the Hood |
| :--- | :--- |
| `dart format .` | AST-aware deterministic formatter (Dart 3.7+ auto-manages trailing commas & tall style!) |
| `dart fix --dry-run` / `--apply` | Automatically rewrites deprecated SDK APIs and mechanical lint violations across the repo |
| `dart analyze --fatal-infos` | Runs full type-checking + lint rules; fails exit code on warnings *and* info-level lints |
| `dart run --observe bin/app.dart` | Starts VM Service observatory endpoint for CPU flame charts & heap snapshots in `dart devtools` |

Apply automated lint & SDK migrations in two seconds before opening a PR:

::code-wrapper{language="bash"}
```bash
dart fix --apply && dart format . && dart analyze --fatal-infos
```
::

## Native Monorepos (Pub Workspaces) & CI Pipeline

Dart 3.6+ introduces native **Pub Workspaces**, resolving all sub-packages (`packages/models`, `server`, `client`) into a **single shared `pubspec.lock`** at the repository root:

::code-wrapper{language="yaml" filename="pubspec.yaml"}
```yaml
name: my_workspace
publish_to: none
environment:
  sdk: ^3.6.0
workspace:
  - packages/models
  - server
  - client
```
::

Each member package opts in by adding `resolution: workspace` to its own `pubspec.yaml`.

### Production GitHub Actions CI Pipeline

Verify formatting, generated code freshness, strict static analysis, and test coverage in CI:

::code-wrapper{language="yaml" filename=".github/workflows/ci.yml"}
```yaml
name: Dart CI
on: [push, pull_request]
jobs:
  verify:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: dart-lang/setup-dart@v1
      - run: dart pub get
      - run: dart format --output=none --set-exit-if-changed .
      - run: dart run build_runner build --delete-conflicting-outputs
      - run: dart analyze --fatal-infos
      - run: dart test --coverage=coverage
```
::

Format raw VM coverage JSON into standard `lcov.info` using `package:coverage`:

::code-wrapper{language="bash"}
```bash
dart run coverage:test_with_coverage
```
::

## Go-To Ecosystem Reference

| Domain | Standard Choice | Why Pros Pick It |
| :--- | :--- | :--- |
| **HTTP Client** | `http` / `dio` | `http` for lightweight cross-platform requests; `dio` for interceptors, retries & cancel tokens |
| **Server / API** | `shelf` / `dart_frog` | Composable functional middleware (`shelf`) or file-based routing + DI (`dart_frog`) |
| **Database** | `drift` / `postgres` | Type-safe reactive SQLite (`drift`) and binary-protocol PostgreSQL v3 (`postgres`) |
| **Models & Mocking** | `freezed` / `mocktail` | `freezed` for immutable unions; `mocktail` for type-safe mocks **without** `build_runner` overhead |
| **Flutter State & Nav** | `flutter_riverpod` / `go_router` | Compile-safe reactive providers and declarative deep-link URL routing |

## 💡 Tips & Tricks

- **Build Speed**: Scope `build_runner` in `build.yaml` using `generate_for: ['lib/models/**.dart']`! By default, builders scan *every* `.dart` file in `lib/` and `test/`, cutting large-project codegen times by 5–10x when restricted to model folders.

::code-wrapper{language="yaml" filename="build.yaml"}
```yaml
targets:
  $default:
    builders:
      json_serializable:
        generate_for:
          - lib/models/**.dart
```
::

- **Testing Speed**: Prefer `package:mocktail` over `package:mockito`—`mocktail` uses standard Dart class inheritance with zero `build_runner` `.mocks.dart` generation steps.
- **Monorepo**: Use native Dart **Pub Workspaces** (`workspace:` + `resolution: workspace`) so `dart pub get` runs once at the root and every package shares identical dependency versions.
- **CI Safety**: If your team commits `*.g.dart` files to Git, run `git diff --exit-code` right after `build_runner build` in CI to catch PRs where someone edited a model class without regenerating its `.g.dart` file!

## ⚠️ Edge Cases & Gotchas

- **Gotcha (Manual edits in `.g.dart` vanish)**: Files ending in `.g.dart` or `.freezed.dart` are completely overwritten on every `build_runner` pass. Fix nullability, defaults (`@JsonKey(defaultValue: 0)`), or custom parsing on the source class annotation—never inside the generated `part` file.
- **Gotcha (Nested object `toJson()` yields instance instead of `Map`)**: By default, `json_serializable` calls `toJson()` on top-level fields, **not** nested model classes inside lists or fields, causing `JsonUnsupportedObjectError` when passing the map to `jsonEncode`! Enable `explicit_to_json: true` in `build.yaml` or `@JsonSerializable(explicitToJson: true)`.
- **Gotcha (`pubspec.lock` in apps vs packages)**: Always **commit** `pubspec.lock` for deployable applications (servers, CLIs, Flutter apps) to guarantee reproducible builds, while omitting it from published `pub.dev` libraries so you test against the newest compatible semver range.
- **Gotcha (`part` filename mismatch)**: `part 'user.g.dart';` inside `user_model.dart` silently fails to generate anything because `build_runner` derives `<source_basename>.g.dart` (`user_model.g.dart`). The `part` prefix must match the source filename character-for-character.

## 🔍 Spot the Bug

A developer nests an `Address` model inside `Customer`, runs `build_runner`, and calls `jsonEncode(customer.toJson())`—which crashes at runtime with `Converting object to an encodable object failed: Instance of 'Address'`:

::code-wrapper{language="dart"}
```dart
@JsonSerializable()
class Customer {
  final String name;
  final Address billingAddress;
  const Customer({required this.name, required this.billingAddress});
  Map<String, Object?> toJson() => _$CustomerToJson(this);
}
```
::

Why did `_$CustomerToJson` fail to serialize `billingAddress`, and how do you fix it?

<details>
<summary>Answer</summary>

By default, `json_serializable` generates `'billingAddress': instance.billingAddress` (leaving the raw `Address` Dart object inside the returned `Map`) rather than calling `instance.billingAddress.toJson()`. When `jsonEncode` traverses the map, it encounters an unknown `Address` instance and throws `JsonUnsupportedObjectError`.

Enable `explicitToJson: true` on the annotation (or globally under `json_serializable` options in `build.yaml`) and re-run `build_runner`:

::code-wrapper{language="dart"}
```dart
@JsonSerializable(explicitToJson: true)
class Customer {
  final String name;
  final Address billingAddress;
  const Customer({required this.name, required this.billingAddress});
  Map<String, Object?> toJson() => _$CustomerToJson(this);
}
```
::

Now `_$CustomerToJson` emits `'billingAddress': instance.billingAddress.toJson()`, producing pure JSON-encodable maps and primitives all the way down.

</details>
