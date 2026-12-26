---
title: "Dart — Web Compilation, JS Interop & Cross-Platform Patterns"
description: "dart2js/DDC/Wasm, extension types, conditional imports, web limitations."
section: "Advanced"
tags: ["dart", "for", "the", "web"]
---

# Dart — Web Compilation, JS Interop & Cross-Platform Patterns

Running Dart in a browser means trading the Dart VM for JavaScript V8 engines or WebAssembly GC modules. In production web apps, ignoring that compiler boundary causes silent 64-bit integer truncation, broken `dart:io` builds, and runtime `NoSuchMethodError` crashes across JS boundaries. A pro treats web targets as distinct runtime representations—using zero-cost extension types (`dart:js_interop`), `package:web` for typed DOM APIs, and compile-time conditional exports to bridge platforms cleanly.

**Practice goal** · Round-trip a 17-digit account identifier as text.

## Quick prediction

What happens here, and why?

::code-wrapper{language="dart"}
```dart
print(9007199254740992 + 1 == 9007199254740992);
```
::

<details>
<summary>Check your reasoning</summary>

Prints `true` when compiled to JavaScript (`dart2js` / DDC), and `false` on native or WebAssembly. In JavaScript, every Dart `int` is represented as an IEEE-754 64-bit `double`, losing integer precision above $2^{53}$ (`9007199254740992`). Always transport large external IDs (Snowflake IDs, 64-bit database keys) as `String` or `BigInt`.

</details>

## Compilation Targets — DDC, `dart2js`, and `dart2wasm`

Dart compiles to the browser through three distinct pipelines depending on whether you optimize for sub-second reload or production throughput:

| Compiler | Target Output | `int` Representation | Asserts & Tree-Shaking | Best Use Case |
| :--- | :--- | :--- | :--- | :--- |
| **DDC (`dartdevc`)** | Modular ES6 JS | JS `Number` (53-bit exact) | Asserts ON, no tree-shaking | Local development & fast hot-restart |
| **`dart2js`** | Minified single-bundle JS | JS `Number` (53-bit exact) | Asserts OFF (`-O2`), aggressive whole-program tree-shaking | Universal browser compatibility |
| **`dart2wasm`** | WebAssembly GC (`.wasm`) | True 64-bit `i64` | Asserts OFF, Wasm-GC static typing | High-frame-rate Flutter Web (`Skwasm`) & compute |

Compile production bundles explicitly to verify optimizations that DDC skips in local development:

::code-wrapper{language="bash"}
```bash
dart run build_runner serve web:8080
dart compile js -O2 -o build/web/main.js lib/main.dart
dart compile wasm -o build/web/main.wasm lib/main.dart
```
::

> **Compiler caveat**: Avoid `-O4` in `dart2js` unless you audit every cast—`-O4` strips implicit array bounds checks and runtime type assertions, turning safe `TypeError` failures into corrupted JS object state.

## JS Interop — `dart:js_interop` & Extension Types (Dart 3.3+)

Legacy `dart:js` and `dart:html` relied on dynamic wrapper objects with heavy boxing overhead and incompatible Wasm semantics. Modern Dart uses `dart:js_interop` with **extension types**—zero-cost compile-time views erased directly to the underlying JS reference (`JSObject`, `JSString`, `JSNumber`).

**❌ Naive dynamic JS call (compiles cleanly, crashes at runtime, incompatible with Wasm)**

::code-wrapper{language="dart"}
```dart
void logChart(dynamic chart) {
  chart.drawNow(); // No static check; crashes if JS method is actually draw()
}
```
::

**✅ Pro static interop with `@JS()` and zero-cost `extension type`**

::code-wrapper{language="dart"}
```dart
import 'dart:js_interop';

@JS('console.log')
external void jsLog(JSString message);

@JS('Chart')
extension type JSChart._(JSObject _) implements JSObject {
  external factory JSChart(JSString selector, JSChartConfig config);
  external void draw();
}

extension type JSChartConfig._(JSObject _) implements JSObject {
  external factory JSChartConfig({JSString type});
}
```
::

**Why**: The `extension type` exists purely in the Dart analyzer and front-end (`CFE`). At runtime in `dart2js` or `dart2wasm`, no Dart wrapper object is allocated—method calls emit direct property accesses on the host JS object.

### Explicit Dart ↔ JS Type Conversions

Primitive and collection types require explicit `.toJS` and `.toDart` boundary conversions so you know exactly where copying or boxing occurs:

::code-wrapper{language="dart"}
```dart
import 'dart:js_interop';

void bridgeValues() {
  final JSString jsText = 'hello'.toJS;
  final String dartText = jsText.toDart;

  final JSArray<JSNumber> jsNums = [1, 2, 3].map((n) => n.toJS).toList().toJS;
  final List<int> dartNums = jsNums.toDart.map((n) => n.toDartInt).toList();

  final JSObject jsMap = {'id': '9007199254740993'}.jsify()! as JSObject;
  final Object? dartMap = jsMap.dartify();
}
```
::

## Typed DOM Access with `package:web`

Instead of the deprecated `dart:html` library (which blocks `dart2wasm` compilation), `package:web` exposes browser IDL APIs built directly atop `dart:js_interop`:

::code-wrapper{language="dart"}
```dart
import 'dart:js_interop';
import 'package:web/web.dart' as web;

void mountBanner() {
  final btn = web.document.querySelector('#save-btn') as web.HTMLButtonElement?;
  if (btn == null) return;

  final div = web.HTMLDivElement()
    ..textContent = 'Saved!'
    ..classList.add('toast');
  btn.addEventListener('click', ((web.MouseEvent e) {
    web.document.body?.append(div);
  }).toJS);
}
```
::

Notice `.toJS` on the Dart closure: Dart functions cannot be handed directly to browser APIs without converting them into a `JSFunction` trampoline.

## Conditional Exports — Zero-Cost Platform Abstraction

Importing `dart:io` anywhere in a transitive dependency graph breaks web builds immediately. Isolate platform-specific implementations behind a shared barrel file using conditional exports.

**1. Shared public barrel (`lib/storage.dart`)**

::code-wrapper{language="dart" filename="lib/storage.dart"}
```dart
export 'storage_stub.dart'
    if (dart.library.io) 'storage_io.dart'
    if (dart.library.js_interop) 'storage_web.dart';
```
::

**2. Native `dart:io` implementation (`lib/storage_io.dart`)**

::code-wrapper{language="dart" filename="lib/storage_io.dart"}
```dart
import 'dart:io';

class Storage {
  final String name;
  Storage(this.name);
  Future<String> read() => File(name).readAsString();
  Future<void> write(String data) => File(name).writeAsString(data);
}
```
::

**3. Browser `localStorage` implementation (`lib/storage_web.dart`)**

::code-wrapper{language="dart" filename="lib/storage_web.dart"}
```dart
import 'package:web/web.dart' as web;

class Storage {
  final String name;
  Storage(this.name);
  Future<String> read() async => web.window.localStorage.getItem(name) ?? '';
  Future<void> write(String data) async => web.window.localStorage.setItem(name, data);
}
```
::

Both files expose the exact same `Storage` class signature. The compiler tree-shakes the unselected branch at compile time with zero runtime overhead—and prefers `dart.library.js_interop` over legacy `dart.library.html` so both JS and Wasm targets resolve the web branch!

### Cross-Platform HTTP Without Boilerplate

For standard networking, `package:http` already wraps `HttpClient` on native and `fetch` / `XMLHttpRequest` on web behind conditional exports:

::code-wrapper{language="dart"}
```dart
import 'dart:convert';
import 'package:http/http.dart' as http;

Future<Map<String, Object?>> fetchProfile(Uri url) async {
  final res = await http.get(url);
  if (res.statusCode != 200) throw StateError('HTTP ${res.statusCode}');
  return jsonDecode(res.body) as Map<String, Object?>;
}
```
::

## Web Platform Semantics & Runtime Differences

Even when code compiles across targets, four core runtime differences separate browser builds from native VM/AOT builds:

| Mechanism | Native VM / AOT | JS (`dart2js` / DDC) | Wasm (`dart2wasm`) | Pro Mitigation |
| :--- | :--- | :--- | :--- | :--- |
| **`int` & `double`** | Separate 64-bit `int` & IEEE `double` | Unified JS `Number` (`1 is double` is `true`!) | True 64-bit `i64` & `f64` | Use `String` or `BigInt` for $>53$-bit IDs |
| **Concurrency** | Multi-heap `Isolate.run` threads | Single-threaded (`Isolate` unsupported) | Single-threaded main module | Offload heavy web compute via Web Workers |
| **Filesystem / Sockets** | Full `dart:io` access | Compile error on `dart:io` | Compile error on `dart:io` | Use `package:http` or conditional exports |
| **Reflection** | `dart:mirrors` (JIT only, not AOT) | Unsupported | Unsupported | Use `build_runner` codegen (`json_serializable`) |

**❌ Naive 64-bit Snowflake ID parsing on JS web**

::code-wrapper{language="dart"}
```dart
final accountId = int.parse('9007199254740993'); // Rounds to 9007199254740992 in JS!
```
::

**✅ Pro cross-platform identifier handling**

::code-wrapper{language="dart"}
```dart
final accountId = BigInt.parse('9007199254740993'); // Exact across VM, JS, and Wasm
```
::

## 💡 Tips & Tricks

- **Portability**: Condition on `if (dart.library.js_interop)` rather than `if (dart.library.html)`—`dart2wasm` does not expose `dart:html`, so `dart.library.html` silently falls back to your stub or native branch on Wasm builds!
- **Performance**: Prefer `dart2wasm` (with Flutter's `Skwasm` renderer) for modern browsers supporting WasmGC; it restores true 64-bit `int` math and eliminates JS boxing overhead.
- **Idiom**: Use `package:web` + `dart:js_interop` for all new browser code; `dart:html`, `dart:js`, and `package:js` are deprecated and block Wasm migration.
- **Safety**: Decode untrusted JSON payloads into `Map<String, Object?>` instead of `Map<String, dynamic>` so the analyzer forces explicit narrowing before field use.
- **Performance**: Use `deferred as` imports (`import 'heavy_chart.dart' deferred as chart;`) on large web features so `dart2js` splits them into lazy-loaded `.part.js` chunks.

## ⚠️ Edge Cases & Gotchas

- **Gotcha (`1.0 is int` on JS)**: Because JavaScript represents all numbers as IEEE-754 floats, `1.0 is int` and `1 is double` both evaluate to `true` in `dart2js`! Never rely on `x is int` vs `x is double` branches to distinguish JSON numeric types on the web.

::code-wrapper{language="dart"}
```dart
Object n = 1.0;
print(n is int); // false on Native/Wasm, TRUE on dart2js!
```
::

- **Gotcha (`Isolate.run` crashes on web)**: Calling `Isolate.run` in a browser throws an `UnsupportedError` because JS/Wasm targets lack shared-nothing Dart isolates. Guard background compute behind a conditional export that dispatches to a JS Web Worker on web.
- **Memory Leak (DOM Listeners)**: Browser event listeners attached via `addEventListener` stay alive until explicitly removed with the *exact same* `JSFunction` reference, or until the node is detached. Store the `.toJS` closure reference if you need to call `removeEventListener` later.
- **Gotcha (DDC hides production failures)**: DDC runs with `assert()` enabled and loose module boundaries, whereas `dart2js -O2` strips `assert()` side effects and minifies class names (`obj.runtimeType.toString()` becomes mangled like `'minified:aB'`). Never use `.runtimeType.toString()` as a serialization key!

## 🔍 Spot the Bug

A cross-platform package conditionally exports a web storage adapter, and works in Chrome via `dart2js`—but fails to compile when targeting `dart2wasm`:

::code-wrapper{language="dart"}
```dart
// storage.dart
export 'storage_io.dart'
    if (dart.library.html) 'storage_web.dart';
```
::

Why does `dart2wasm` break here, and what is the 1-line fix?

<details>
<summary>Answer</summary>

`dart2wasm` does **not** support the legacy `dart:html` library, so `dart.library.html` evaluates to `false` during Wasm compilation! The compiler falls back to `storage_io.dart`, pulls in `dart:io`, and aborts the Wasm build.

Switch the conditional guard to `dart.library.js_interop` (and migrate `storage_web.dart` from `dart:html` to `package:web`):

::code-wrapper{language="dart"}
```dart
export 'storage_io.dart'
    if (dart.library.js_interop) 'storage_web.dart';
```
::

`dart.library.js_interop` is `true` on **both** `dart2js`/DDC and `dart2wasm`, ensuring every browser target selects the web implementation cleanly.

</details>
