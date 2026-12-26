---
title: "Dart — Server Architecture, Middleware & Database Patterns"
description: "`shelf` pipelines, `dart_frog` routing, streaming I/O, parameterized SQL, AOT deploy."
section: "Advanced"
tags: ["server", "side", "dart"]
---

# Dart — Server Architecture, Middleware & Database Patterns

A Dart backend runs inside a single-threaded event-loop isolate by default, capable of multiplexing thousands of concurrent HTTP sockets—until one synchronous file call or unstreamed 500 MB upload freezes the entire loop. Beyond sharing data models directly with a Flutter client, server-side Dart compiles ahead-of-time (`dart compile exe`) into tiny, self-contained native binaries with millisecond cold starts. A pro composes immutable `shelf` middleware pipelines, streams byte chunks with backpressure, enforces parameterized SQL boundaries, and drains active connections gracefully on `SIGTERM`.

**Practice goal** · Read repeated query keys without losing a value.

## Quick prediction

What happens here, and why?

::code-wrapper{language="dart"}
```dart
final uri = Uri.parse('/items?tag=dart&tag=backend&q=a+b');
print((uri.queryParameters['tag'], uri.queryParameters['q']));
```
::

<details>
<summary>Check your reasoning</summary>

Prints `(backend, a b)`. First, `queryParameters` is a `Map<String, String>` that silently **overwrites** duplicate keys, keeping only the last value (`'backend'`)—use `uri.queryParametersAll['tag']` (`['dart', 'backend']`) whenever keys can repeat! Second, query string decoding converts `+` into a space (`'a b'`); encode literal plus signs as `%2B`.

</details>

## `shelf` — Immutable Middleware Pipeline Architecture

`package:shelf` models every HTTP endpoint as a pure function `FutureOr<Response> Function(Request)` and every `Middleware` as a higher-order wrapper `(Handler inner) => Handler`. Because `Request` and `Response` are immutable, middlewares forward context or attach headers via `.change(...)`:

::code-wrapper{language="dart"}
```dart
import 'package:shelf/shelf.dart';

Middleware authGuard() => (Handler inner) {
  return (Request req) async {
    final header = req.headers['authorization'];
    if (header == null || !header.startsWith('Bearer ')) {
      return Response.unauthorized('Missing bearer token');
    }
    final authedReq = req.change(context: {'userId': verifyJwt(header.substring(7))});
    final res = await inner(authedReq);
    return res.change(headers: {'X-Frame-Options': 'DENY'});
  };
};
```
::

Compose cross-cutting concerns (`logRequests`, CORS, auth, rate limits) with `Pipeline` and mount typed routes via `shelf_router`:

::code-wrapper{language="dart"}
```dart
import 'dart:io';
import 'package:shelf/shelf.dart';
import 'package:shelf/shelf_io.dart' as io;
import 'package:shelf_router/shelf_router.dart';

Future<void> main() async {
  final router = Router()
    ..get('/health', (Request _) => Response.ok('ok'))
    ..get('/users/<id>', (Request req, String id) =>
        Response.ok('User $id for ${req.context['userId']}'));

  final handler = const Pipeline()
      .addMiddleware(logRequests())
      .addMiddleware(authGuard())
      .addHandler(router.call);
  await io.serve(handler, InternetAddress.anyIPv4, 8080);
}
```
::

## `dart_frog` — File-System Routing & Scoped DI

When building REST APIs in full-stack Dart monorepos, `dart_frog` compiles a `routes/` directory tree directly into `shelf` handlers while adding `RequestContext` dependency injection:

| Route File Path | HTTP Endpoint | Dynamic Params Injected |
| :--- | :--- | :--- |
| `routes/index.dart` | `/` | `onRequest(RequestContext context)` |
| `routes/users/index.dart` | `/users` | `onRequest(RequestContext context)` |
| `routes/users/[id].dart` | `/users/:id` | `onRequest(RequestContext context, String id)` |
| `routes/_middleware.dart` | Wraps current folder & subroutes | `Handler middleware(Handler handler)` |

Dispatch HTTP verbs exhaustively with a `switch` expression in `routes/users/[id].dart`:

::code-wrapper{language="dart"}
```dart
import 'dart:io';
import 'package:dart_frog/dart_frog.dart';

Future<Response> onRequest(RequestContext context, String id) async {
  final repo = context.read<UserRepository>();
  return switch (context.request.method) {
    HttpMethod.get => Response.json(body: await repo.findById(id)),
    HttpMethod.delete => await repo.delete(id)
        ? Response(statusCode: HttpStatus.noContent)
        : Response(statusCode: HttpStatus.notFound),
    _ => Response(statusCode: HttpStatus.methodNotAllowed),
  };
}
```
::

Inject request-scoped or singleton services in `routes/_middleware.dart` using `provider<T>`:

::code-wrapper{language="dart"}
```dart
import 'package:dart_frog/dart_frog.dart';

Handler middleware(Handler handler) {
  return handler.use(provider<String>((context) => 'req-correlation-id'));
}
```
::

## Non-Blocking & Streaming I/O

Calling `File.readAsStringSync()` or loading a multi-gigabyte log into memory with `readAsString()` stalls every concurrent client sharing the server isolate.

**❌ Naive synchronous / whole-file read in an HTTP handler (blocks event loop + OOM risk)**

::code-wrapper{language="dart"}
```dart
final allLines = File('access.log').readAsLinesSync(); // Freezes ALL requests!
```
::

**✅ Pro streaming pipeline (constant $O(1)$ memory, yields between chunks)**

::code-wrapper{language="dart"}
```dart
import 'dart:convert';
import 'dart:io';

Future<int> countServerErrors(String path) async {
  var errors = 0;
  final lines = File(path).openRead().transform(utf8.decoder).transform(const LineSplitter());
  await for (final line in lines) {
    if (line.contains(' 500 ')) errors++;
  }
  return errors;
}
```
::

When writing streamed output via `openWrite()`, always `await sink.flush()` and `await sink.close()`—dropping an `IOSink` without awaiting `close()` loses buffered trailing bytes and leaks file descriptors:

::code-wrapper{language="dart"}
```dart
Future<void> appendAudit(String entry) async {
  final sink = File('audit.log').openWrite(mode: FileMode.append);
  sink.writeln(entry);
  await sink.flush();
  await sink.close();
}
```
::

## Databases — Parameterized SQL & Atomic Transactions

Never interpolate user strings into SQL queries. Drivers separate the parsed SQL AST from bound parameter values over the wire protocol so user input can never alter query structure.

**❌ Naive SQL string interpolation (critical SQL injection vulnerability)**

::code-wrapper{language="dart"}
```dart
await session.execute("SELECT id FROM users WHERE email = '$email'");
```
::

**✅ Pro parameterized query & transactional rollback (`package:postgres` v3)**

::code-wrapper{language="dart"}
```dart
import 'package:postgres/postgres.dart';

Future<void> transfer(Connection conn, int fromId, int toId, int cents) async {
  await conn.runTx((tx) async {
    await tx.execute(
      Sql.named('UPDATE accounts SET balance = balance - @amt WHERE id = @id'),
      parameters: {'amt': cents, 'id': fromId},
    );
    await tx.execute(
      Sql.named('UPDATE accounts SET balance = balance + @amt WHERE id = @id'),
      parameters: {'amt': cents, 'id': toId},
    );
  });
}
```
::

**Why**: Inside `runTx`, throwing any exception automatically issues `ROLLBACK` before rethrowing, guaranteeing neither balance changes if a constraint or overdraft check fails.

For embedded native persistence with `package:sqlite3`, always `.dispose()` prepared statements to free C-heap memory via FFI:

::code-wrapper{language="dart"}
```dart
import 'package:sqlite3/sqlite3.dart';

void insertUser(Database db, String email) {
  final stmt = db.prepare('INSERT INTO users (email) VALUES (?)');
  try {
    stmt.execute([email]);
  } finally {
    stmt.dispose(); // Releases native sqlite3_stmt pointer immediately
  }
}
```
::

## WebSockets & Native AOT Container Deployment

### Bidirectional WebSockets

Upgrade HTTP connections using `WebSocketTransformer.upgrade` (or `package:shelf_web_socket` inside a `shelf` router) and clean up disconnected clients in `onDone` / `onError`:

::code-wrapper{language="dart"}
```dart
import 'dart:io';

Future<void> handleUpgrade(HttpRequest req, Set<WebSocket> peers) async {
  if (!WebSocketTransformer.isUpgradeRequest(req)) return;
  final ws = await WebSocketTransformer.upgrade(req);
  peers.add(ws);
  ws.listen(
    (msg) => peers.where((p) => p != ws).forEach((p) => p.add(msg)),
    onDone: () => peers.remove(ws),
    onError: (_) => peers.remove(ws),
  );
}
```
::

### Native AOT Binary & Graceful Shutdown

Compile your server into a standalone machine-code executable (~5–15 MB) so production containers don't ship the Dart SDK or pay JIT warmup costs:

::code-wrapper{language="dockerfile"}
```dockerfile
FROM dart:stable AS build
WORKDIR /app
COPY pubspec.* ./
RUN dart pub get
COPY . .
RUN dart compile exe bin/server.dart -o /app/server

FROM debian:bookworm-slim
COPY --from=build /app/server /server
EXPOSE 8080
CMD ["/server"]
```
::

Bind `InternetAddress.anyIPv4` (`0.0.0.0`)—binding `loopbackIPv4` (`127.0.0.1`) inside Docker makes the container unreachable from the host/ingress—and trap `SIGTERM` for zero-downtime deploys:

::code-wrapper{language="dart"}
```dart
import 'dart:io';

Future<void> serveWithShutdown(HttpServer server) async {
  ProcessSignal.sigterm.watch().listen((_) async {
    await server.close(force: false); // Finishes in-flight requests before exit!
    exit(0);
  });
}
```
::

## 💡 Tips & Tricks

- **Throughput**: Spawn multiple server isolates bound to the same port with `shared: true` (`HttpServer.bind(InternetAddress.anyIPv4, port, shared: true)`) to scale across all CPU cores on multi-vCPU hosts!
- **Security**: Cap request body sizes before calling `await request.readAsString()`—an unbounded `readAsString()` lets an attacker OOM your isolate with a multi-gigabyte POST stream.
- **Deployment**: Use `debian:bookworm-slim` or `gcr.io/distroless/cc-debian12` rather than `FROM scratch` unless you also copy `/lib` `glibc` and `/etc/ssl/certs/ca-certificates.crt` (Dart AOT binaries dynamically link `libc` and need CA certs for outbound HTTPS).
- **Idiom**: Read `Platform.environment['PORT']` with a fallback (`int.tryParse(Platform.environment['PORT'] ?? '') ?? 8080`) so Cloud Run, Fly.io, and Kubernetes probes succeed automatically.
- **Testing**: Test `shelf` handlers directly in memory by calling `await handler(Request('GET', Uri.parse('http://localhost/health')))`—no socket port binding needed in unit tests!

## ⚠️ Edge Cases & Gotchas

- **Gotcha (`request.read()` is single-subscription)**: A `shelf` `Request` body stream can only be read **once**. If a logging middleware calls `await request.readAsString()`, downstream handlers crash with `"Bad state: Stream has already been listened to"` unless the middleware reconstructs the request via `request.change(body: bodyString)`!
- **Gotcha (`loopbackIPv4` inside Docker)**: `InternetAddress.loopbackIPv4` listens only on the container's internal loopback interface, causing `Connection reset by peer` from Docker port mappings or Kubernetes services. Always bind `InternetAddress.anyIPv4` in containers.
- **Gotcha (`readAsString` crashes on malformed UTF-8)**: `File.readAsString()` and `request.readAsString()` throw a `FormatException` / `FileSystemException` if any byte sequence is invalid UTF-8. Use `utf8.decode(bytes, allowMalformed: true)` when ingesting untrusted external logs.
- **Gotcha (Cross-architecture `dart compile exe`)**: `dart compile exe` targets the **host OS and CPU architecture** (e.g., macOS `arm64` cannot directly emit a Linux `x86_64` ELF binary without running inside a Linux build container). Always run `dart compile exe` inside your multi-stage `Dockerfile`.

## 🔍 Spot the Bug

A developer writes a `shelf` audit middleware that logs every incoming JSON payload before passing the `Request` to the route handler:

::code-wrapper{language="dart"}
```dart
Middleware auditBody() => (Handler inner) {
  return (Request req) async {
    print('Payload: ${await req.readAsString()}');
    return inner(req);
  };
};
```
::

Every `POST` endpoint behind this middleware crashes with `Bad state: Stream has already been listened to`. Why, and what is the fix?

<details>
<summary>Answer</summary>

`Request` wraps the underlying socket byte stream as a **single-subscription `Stream<List<int>>`**. Consuming `await req.readAsString()` drains that stream, leaving nothing for `inner(req)` when the route handler tries to parse the body!

Forward a **new** `Request` copy carrying the buffered string (or stream data asynchronously without buffering if large) via `req.change(body: rawBody)`:

::code-wrapper{language="dart"}
```dart
Middleware auditBody() => (Handler inner) {
  return (Request req) async {
    final rawBody = await req.readAsString();
    print('Payload: $rawBody');
    return inner(req.change(body: rawBody));
  };
};
```
::

`req.change(body: rawBody)` creates a fresh `Request` backed by a new byte stream over `rawBody`, allowing downstream handlers to read the body normally.

</details>
