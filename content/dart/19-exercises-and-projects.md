---
title: "Dart — Production Projects & Capstone Architecture"
description: "CLI parser, stream pipeline, isolate image processor, full-stack capstone."
section: "Practice"
tags: ["exercises", "projects"]
---

# Dart — Production Projects & Capstone Architecture

Mastering language syntax is only half the journey; real production engineering happens where CLI ergonomics, zero-allocation stream backpressure, zero-copy isolate memory transfers, and full-stack monorepo contracts intersect. Beginners glue features together with eager `.toList()` copies, duplicated client/server DTOs, and deep-copied byte buffers across isolates. A pro designs tight architectural boundaries—where enhanced enums drive POSIX-compliant CLIs, `async*` generators stream gigabytes in constant RAM, `TransferableTypedData` moves pixel buffers in $O(1)$ time, and a shared Pub Workspace guarantees compile-time API parity from database to Flutter UI.

**Practice goal** · Sort a copy while preserving the original item order.

## Quick prediction

What happens here, and why?

::code-wrapper{language="dart"}
```dart
final original = [3, 1, 2];
final sorted = original..sort();
print((original, identical(original, sorted)));
```
::

<details>
<summary>Check your reasoning</summary>

Prints `([1, 2, 3], true)`. `List.sort()` mutates the list **in-place** and returns `void`; the cascade operator (`..`) discards `void` and evaluates to the *same* mutated `original` reference! To preserve the source list, spread into a fresh list literal before cascading: `final sorted = [...original]..sort();`.

</details>

## Project 1 — POSIX-Compliant CLI with Enhanced Enums

A production CLI separates pure domain conversion (modeled via an **enhanced `enum`**), flag parsing (`package:args`), and standard `sysexits.h` exit codes (`0` OK, `64` `EX_USAGE`, `70` `EX_SOFTWARE`), writing errors exclusively to `stderr`.

### 1. Domain Logic via Enhanced Enum

::code-wrapper{language="dart"}
```dart
enum TempUnit {
  celsius('°C'), fahrenheit('°F'), kelvin('K');

  final String symbol;
  const TempUnit(this.symbol);

  double toCelsius(double v) => switch (this) {
    celsius => v,
    fahrenheit => (v - 32) * 5 / 9,
    kelvin => v - 273.15,
  };

  double fromCelsius(double c) => switch (this) {
    celsius => c,
    fahrenheit => c * 9 / 5 + 32,
    kelvin => c + 273.15,
  };
}
```
::

### 2. Exhaustive Parsing & POSIX Exit Codes

Parse arguments safely with `double.tryParse` and route errors to `stderr` so Unix pipes (`tempc convert 100 c f | awk ...`) never ingest error text on `stdout`:

::code-wrapper{language="dart"}
```dart
import 'dart:io';
import 'package:args/args.dart';

void main(List<String> rawArgs) {
  final parser = ArgParser()..addCommand('convert');
  final cmd = parser.parse(rawArgs).command;
  if (cmd?.name != 'convert' || cmd!.rest.length != 3) {
    stderr.writeln('Usage: tempc convert <value> <c|f|k> <c|f|k>');
    exit(64); // EX_USAGE
  }
  final val = double.tryParse(cmd.rest[0]);
  if (val == null) exit(64);
  final from = TempUnit.values.byName(cmd.rest[1]);
  final to = TempUnit.values.byName(cmd.rest[2]);
  stdout.writeln('${to.fromCelsius(from.toCelsius(val)).toStringAsFixed(2)}${to.symbol}');
}
```
::

## Project 2 — Constant-Memory Async Stream Pipeline

Processing a 4 GB NDJSON server log with `File.readAsLines()` allocates millions of `String` instances upfront and crashes the container with Out-Of-Memory (`OOM`). Streaming chunk-by-chunk with `async*` keeps peak heap usage flat (~2 MB) regardless of file size.

**❌ Naive eager pipeline (allocates 3 full intermediate lists in RAM)**

::code-wrapper{language="dart"}
```dart
final lines = await File('app.log').readAsLines(); // OOM on multi-GB logs!
final errors = lines.map(jsonDecode).where((e) => e['level'] == 'ERROR').toList();
```
::

**✅ Pro backpressure-aware `Stream` + `async*` pipeline ($O(1)$ file-buffer memory)**

::code-wrapper{language="dart"}
```dart
import 'dart:convert';
import 'dart:io';

Stream<Map<String, Object?>> streamErrors(String path) async* {
  final lines = File(path).openRead().transform(utf8.decoder).transform(const LineSplitter());
  await for (final line in lines) {
    if (line.isEmpty) continue;
    final map = jsonDecode(line) as Map<String, Object?>;
    if (map['level'] == 'ERROR') yield map;
  }
}
```
::

Aggregate hourly counts directly from the lazy stream without ever holding more than one parsed JSON record at a time:

::code-wrapper{language="dart"}
```dart
Future<Map<int, int>> countErrorsByHour(String path) async {
  final counts = <int, int>{};
  await for (final entry in streamErrors(path)) {
    final hour = DateTime.parse(entry['timestamp']! as String).toUtc().hour;
    counts.update(hour, (n) => n + 1, ifAbsent: () => 1);
  }
  return counts;
}
```
::

## Project 3 — Zero-Copy Isolate Image Processor

Dart isolates have **isolated heaps**—sending a normal `Uint8List` across a `SendPort` deep-copies every byte ($O(N)$ latency and double memory). Wrapping byte buffers in `TransferableTypedData` detaches the underlying C++ backing store from the sender and attaches it to the receiver in **$O(1)$ pointer time**!

**❌ Naive isolate message (deep-copies 32 MB 4K RGBA buffer twice)**

::code-wrapper{language="dart"}
```dart
// Copies 32 MB into worker heap, then copies 32 MB back to main isolate!
final out = await Isolate.run(() => invertRgba(rawPixels));
```
::

**✅ Pro zero-copy transfer (`TransferableTypedData` + `Isolate.exit`)**

::code-wrapper{language="dart"}
```dart
import 'dart:isolate';
import 'dart:typed_data';

Future<Uint8List> invertZeroCopy(Uint8List pixels) async {
  final payload = TransferableTypedData.fromList([pixels]);
  final reply = ReceivePort();
  await Isolate.spawn(((SendPort, TransferableTypedData) msg) {
    final (port, transferable) = msg;
    final buf = transferable.materialize().asUint8List();
    for (var i = 0; i < buf.length; i += 4) {
      buf[i] = 255 - buf[i];
      buf[i + 1] = 255 - buf[i + 1];
      buf[i + 2] = 255 - buf[i + 2];
    }
    Isolate.exit(port, buf); // Zero-copy exit transfer when isolate terminates!
  }, (reply.sendPort, payload));
  return await reply.first as Uint8List;
}
```
::

**Why**: `TransferableTypedData` transfers ownership into the worker isolate without copying, mutates the buffer in-place, and `Isolate.exit(port, buf)` hands the worker's final heap reference directly to the parent isolate as the worker shuts down—zero byte copies in either direction! (For high-frequency micro-tasks, keep a long-lived worker pool alive to amortize ~5–20 ms isolate spawn time.)

## Project 4 — Full-Stack Monorepo Capstone

A production full-stack Dart system uses **Dart Pub Workspaces** so your `dart_frog` backend and Flutter frontend compile against the *exact same* immutable `models` package—eliminating client/server schema drift at compile time.

| Workspace Member | Role & Key Dependencies | Shared Contract |
| :--- | :--- | :--- |
| **`packages/models`** | Pure Dart DTOs (`freezed`, `json_serializable`) | Exports `Task`, `CreateTaskRequest` |
| **`server/`** | `dart_frog` REST API + `postgres` / `sqlite3` | Validates & returns `Task.toJson()` |
| **`client/`** | Flutter UI + `flutter_riverpod` + `http` | Parses `Task.fromJson()`, renders `AsyncValue` |

### 1. Root Pub Workspace (`pubspec.yaml`)

::code-wrapper{language="yaml" filename="pubspec.yaml"}
```yaml
name: task_capstone
publish_to: none
environment:
  sdk: ^3.6.0
workspace:
  - packages/models
  - server
  - client
```
::

### 2. Shared Immutable Contract (`packages/models/lib/task.dart`)

Use `String` IDs (never raw 64-bit `int` IDs, which truncate above $2^{53}$ on Flutter Web JS!) and explicit `snake_case` wire mapping:

::code-wrapper{language="dart" filename="packages/models/lib/task.dart"}
```dart
import 'package:freezed_annotation/freezed_annotation.dart';

part 'task.freezed.dart';
part 'task.g.dart';

@Freezed(fieldRename: FieldRename.snake)
class Task with _$Task {
  const factory Task({
    required String id,
    required String title,
    @Default(false) bool completed,
    required DateTime createdAt,
  }) = _Task;

  factory Task.fromJson(Map<String, Object?> json) => _$TaskFromJson(json);
}
```
::

### 3. `dart_frog` Route Handler (`server/routes/tasks/index.dart`)

::code-wrapper{language="dart" filename="server/routes/tasks/index.dart"}
```dart
import 'dart:io';
import 'package:dart_frog/dart_frog.dart';
import 'package:models/task.dart';

Future<Response> onRequest(RequestContext context) async {
  final db = context.read<TaskStore>();
  return switch (context.request.method) {
    HttpMethod.get => Response.json(body: [for (final t in await db.all()) t.toJson()]),
    HttpMethod.post => _create(context, db),
    _ => Response(statusCode: HttpStatus.methodNotAllowed),
  };
}
```
::

Validate incoming payloads before constructing the shared `Task` model:

::code-wrapper{language="dart" filename="server/routes/tasks/index.dart"}
```dart
Future<Response> _create(RequestContext ctx, TaskStore db) async {
  final body = await ctx.request.json() as Map<String, Object?>;
  final title = (body['title'] as String?)?.trim() ?? '';
  if (title.isEmpty) return Response(statusCode: 400, body: 'title required');
  final task = await db.insert(title: title);
  return Response.json(statusCode: HttpStatus.created, body: task.toJson());
}
```
::

### 4. Flutter Riverpod Client (`client/lib/state/tasks_notifier.dart`)

`AsyncNotifier` fetches typed `List<Task>` records and invalidates or optimistically updates state after mutations:

::code-wrapper{language="dart" filename="client/lib/state/tasks_notifier.dart"}
```dart
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:models/task.dart';

class TasksNotifier extends AsyncNotifier<List<Task>> {
  @override
  Future<List<Task>> build() => ref.watch(apiProvider).fetchTasks();

  Future<void> addTask(String title) async {
    await ref.read(apiProvider).createTask(title);
    ref.invalidateSelf(); // Triggers fresh background fetch & UI rebuild
  }
}

final tasksProvider = AsyncNotifierProvider<TasksNotifier, List<Task>>(TasksNotifier.new);
```
::

## Staff-Level Production Readiness Matrix

Before shipping a Dart or Flutter system to production, audit every layer against these staff-level invariants:

| Layer | Non-Negotiable Pro Invariant |
| :--- | :--- |
| **Types & Nullability** | `strict-casts`, `strict-inference`, `strict-raw-types` enabled; `Object?` preferred over `dynamic`; zero unguarded `!` bangs on external data. |
| **Control Flow & Errors** | Exhaustive `switch` expressions on `sealed` classes/enums; `on SpecificException catch` with `rethrow` to preserve original stack frames. |
| **Collections & Memory** | `[...list]..sort()` for non-destructive sorting; `fold` over `reduce` on potentially empty iterables; lazy `Iterable`/`Stream` chains materialized once. |
| **Async & Isolates** | `unawaited_futures` lint active; `TransferableTypedData` / `Isolate.exit` for large byte buffers; worker pools when spawning $>10$ jobs/sec. |
| **Web & Cross-Platform** | 64-bit IDs serialized as `String`; `if (dart.library.js_interop)` conditional exports; `package:web` + extension types instead of `dart:html`. |
| **Flutter UI** | `const` constructors everywhere; pure `build()` methods; `if (!context.mounted) return;` after every `await`; `ListView.builder` + `ValueKey` on dynamic lists. |
| **Server & CI** | Parameterized SQL (`Sql.named` / `?`); `InternetAddress.anyIPv4` + `SIGTERM` drain in Docker AOT binaries; `dart format --set-exit-if-changed` + `dart analyze --fatal-infos`. |

## 💡 Tips & Tricks

- **Performance**: Use `Isolate.exit(sendPort, result)` at the end of one-shot worker isolates (and `Isolate.run` does this automatically under the hood!)—it transfers the return object's memory page directly to the caller in $O(1)$ without copying.
- **Architecture**: Keep `packages/models` **100% pure Dart** (zero `flutter` or `dart:io` imports) so it compiles seamlessly across your `dart_frog` Linux server, Flutter mobile apps, and `dart2wasm` web builds.
- **Idiom**: Inject `http.Client` into your `ApiClient` constructor (`ApiClient({http.Client? client})`) so unit tests can pass `MockClient` from `package:http/testing.dart` without touching real sockets—and reuse one persistent `Client` in production for TCP/TLS connection pooling!
- **Monorepo**: Pair native Dart Pub Workspaces (dependency resolution) with `melos` if you want parallel filtered script execution (`melos exec -- dart test`) across dozens of packages.

## ⚠️ Edge Cases & Gotchas

- **Gotcha (`TransferableTypedData` invalidates on `.materialize()`)**: Calling `.materialize()` consumes the `TransferableTypedData` single-use buffer—calling `.materialize()` a second time throws `ArgumentError: Attempt to materialize object that was already materialized`.
- **Gotcha (New `http.get()` per request kills keep-alive)**: Top-level `http.get(uri)` opens and closes a fresh `http.Client` on every call, forcing repeated TLS handshakes under load. Instantiate a single long-lived `http.Client()` and close it on app shutdown.
- **Gotcha (Snowflake IDs in JSON across Full-Stack Dart)**: A 64-bit integer `int id` generated on your Linux `dart_frog` server works natively on iOS/Android, then **silently corrupts the last digits** when parsed by a `dart2js` Flutter Web client! Always type 64-bit IDs as `String` in shared models.
- **Gotcha (Returning `Response.json(body: listOfModels)` without `toJson`)**: Passing `List<Task>` directly to `Response.json` works *only* if `jsonEncode` invokes `.toJson()` implicitly or you map `.toJson()` explicitly; with strict custom serializers or `explicitToJson`, map `[for (final t in tasks) t.toJson()]` explicitly so nested models serialize deterministically.

## 🔍 Spot the Bug

A full-stack app shares a `Task` model between a Python/PostgreSQL service emitting `snake_case` JSON (`{"id": "1", "title": "Ship", "created_at": "2026-05-01T00:00:00Z"}`) and a Flutter client:

::code-wrapper{language="dart"}
```dart
@freezed
class Task with _$Task {
  const factory Task({
    required String id,
    required String title,
    required DateTime createdAt,
  }) = _Task;

  factory Task.fromJson(Map<String, Object?> json) => _$TaskFromJson(json);
}
```
::

At runtime, `Task.fromJson` crashes with a `TypeError` (`null` is not a subtype of `String`). Why, and what are the two clean ways to fix it?

<details>
<summary>Answer</summary>

By default, `json_serializable` (invoked by `freezed`) maps Dart's `createdAt` field to the camelCase JSON key `'createdAt'`. Because the payload sends `'created_at'`, `json['createdAt']` evaluates to `null`, crashing `DateTime.parse(json['createdAt'] as String)`!

**Fix 1 (Model-wide `snake_case` policy—best when the entire API uses `snake_case`)**:

::code-wrapper{language="dart"}
```dart
@Freezed(fieldRename: FieldRename.snake)
class Task with _$Task {
  const factory Task({
    required String id,
    required String title,
    required DateTime createdAt,
  }) = _Task;

  factory Task.fromJson(Map<String, Object?> json) => _$TaskFromJson(json);
}
```
::

**Fix 2 (Single-field override via `@JsonKey`)**:

::code-wrapper{language="dart"}
```dart
@JsonKey(name: 'created_at') required DateTime createdAt,
```
::

Re-run `dart run build_runner build --delete-conflicting-outputs` so `_$TaskFromJson` reads `json['created_at']`.

</details>
