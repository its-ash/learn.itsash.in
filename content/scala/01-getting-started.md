---
title: "01 — Toolchain, Project Layout & JVM Execution Model"
description: "Compiler phases, bytecode mapping, sbt/scala-cli, project layout. Without this, you can't debug type errors or perf."
section: "Foundations"
tags: ["getting", "started"]
---

# 01 — Toolchain, Project Layout & JVM Execution Model

Scala feels like a clean, high-level scripting language on the surface, yet every line compiles down to strict JVM `.class` bytecode. Understanding how `scalac` transforms your source—and how `scala-cli` and `sbt` manage builds—gives you X-ray vision when debugging cryptic type errors, classpath mismatches, or unexpected heap allocations. Under the hood, a pro always pictures the exact Java classes, static singletons, and methods the compiler emits.

**Practice goal** · Compare the runtime library version with the compiler pipeline and inspect generated JVM bytecode.

## Quick prediction

What happens here, and why?

::code-wrapper{language="scala"}
```scala
println(scala.util.Properties.versionNumberString)
```
::

<details>
<summary>Check your reasoning</summary>

Prints the loaded Scala standard library version at runtime (note: in Scala 3, standard library collections share the `2.13.x` binary artifact while Scala 3 adds TASTy metadata on top). Checking this catches classpath mismatches in multi-module builds.

</details>

## Compiler Pipeline: `.scala` → TASTy & JVM Bytecode

When you compile Scala 3 code, `scalac` runs a pipeline of transformations: **Parser** (source → untyped AST) → **Typer** (type inference, `given` resolution, TASTy generation) → **Erasure & Cleanup** (generics erased, lambdas desugared) → **JVM Backend** (`.class` bytecode emission).

You can inspect any compiler phase directly from your terminal instead of guessing what the compiler inferred:

::code-wrapper{language="bash"}
```bash
# Print code right after type inference & implicit resolution
scala-cli compile Hello.scala -O -Xprint:typer

# Inspect how lambdas desugar into JVM methods and invokedynamic calls
scala-cli compile Hello.scala -O -Xprint:delambdafy
```
::

## Instant Execution with `scala-cli`

For single files, prototypes, and CLI scripts, you do not need a heavy project folder. `scala-cli` reads `//> using` directives at the top of your file, fetches dependencies via Coursier, and compiles immediately:

::code-wrapper{language="scala"}
```scala
//> using scala 3.3.3
//> using dep com.lihaoyi::os-lib:0.10.0

@main def countLines(file: String): Unit =
  val lines = os.read.lines(os.pwd / file)
  println(s"$file has ${lines.size} lines")
```
::

Run, watch, or bundle the script into a standalone binary in one command:

::code-wrapper{language="bash"}
```bash
scala-cli run Count.scala -- README.md
scala-cli run Count.scala --watch -- README.md
scala-cli package Count.scala -o count-lines --assembly
```
::

## Multi-Module Production Builds with `sbt`

Once an application grows into domain, infrastructure, and API layers, `sbt` manages incremental compilation via Zinc. Always enable strict compiler flags from day one so bugs surface at compile time:

::code-wrapper{language="scala"}
```scala
ThisBuild / scalaVersion := "3.3.3"
ThisBuild / scalacOptions ++= Seq(
  "-deprecation", "-feature", "-unchecked",
  "-Wunused:all", "-Werror", "-explain"
)
```
::

Define clean module boundaries in `build.sbt` so pure domain logic never depends on database or HTTP libraries:

::code-wrapper{language="scala"}
```scala
lazy val domain = project.in(file("modules/domain"))

lazy val app = project.in(file("modules/app"))
  .dependsOn(domain)
  .settings(libraryDependencies += "org.scalameta" %% "munit" % "1.0.0" % Test)
```
::

 Notice the double `%%` operator: it automatically appends the Scala binary version (e.g., `munit_3`) to the Maven artifact name, whereas a single `%` is used for pure Java libraries.

### Standard Production Directory Layout

Keep pure Algebraic Data Types (ADTs) isolated in `domain/`, side-effecting adapters in `infra/`, and wire them together in a thin `Main.scala`:

::code-wrapper{language="shell"}
```shell
my-service/
├── build.sbt
├── project/build.properties          # Pins sbt: sbt.version=1.10.0
├── modules/domain/src/main/scala/    # Pure business logic & types
└── modules/app/src/main/scala/       # HTTP/DB wiring & @main entrypoint
```
::

## Bytecode Reality: How Scala Maps to the JVM

The JVM has no native notion of Scala `object` singletons, `case class` values, or `extension` methods. Knowing the exact bytecode translation prevents surprises during Java interop and profiling:

| Scala 3 Construct | Emitted JVM Bytecode | Runtime Cost |
|---|---|---|
| `object Config` | `final class Config$` with static `MODULE$` field | Lazy-initialized singleton on first access |
| `case class Point(x: Int)` | `final class Point` with `equals`, `hashCode`, `copy`, `unapply` | 1 heap object; structural MurmurHash3 equality |
| `extension (s: String) def slug` | Static helper method taking `String` as first argument | Zero wrapper allocation |
| `@main def run()` | Final class `run` with `public static void main(String[])` | Standard JVM entrypoint |

Here is how those constructs look side by side in Scala 3:

::code-wrapper{language="scala"}
```scala
object Config:
  val timeoutMs: Int = 5000

case class Point(x: Int, y: Int)

extension (s: String)
  def slug: String = s.trim.toLowerCase.replace(" ", "-")
```
::

You can verify the exact JVM methods generated for any class using `javap`:

::code-wrapper{language="bash"}
```bash
javap -p target/scala-3.3.3/classes/Point.class
```
::

## 💡 Tips & Tricks

- **Debug**: Pass `-explain` to `scalac` (or `scala-cli compile -O -explain`). Scala 3 prints detailed prose explaining *why* types mismatched or why a `given` instance was not found.
- **Tooling**: Bootstrap your entire team toolchain (`scala`, `scala-cli`, `sbt`, `scalafmt`) with Coursier (`cs`) rather than OS package managers so local machines and CI runners never drift.
- **Productivity**: Run `sbt ~testQuick` during development—Zinc recompiles only the affected source closure and re-runs only tests whose dependencies changed.
- **Performance**: Add a `.jvmopts` file (`-Xmx2g`, `-XX:+UseG1GC` or `-XX:+UseZGC`) to your repo root so `sbt` and forked runs share deterministic memory limits.

## ⚠️ Edge Cases & Gotchas

- **Safety**: `object` bodies initialize **lazily** on first access via a synchronized static lock. Putting blocking network or DB calls inside an `object` body risks deadlocks during concurrent startup—keep `object` fields pure and run startup I/O inside `@main`.

::code-wrapper{language="scala"}
```scala
// ❌ Naive: runs side effect unpredictably when Config is first touched
object BadConfig:
  val db = connectToDatabase()

// ✅ Pro: explicit initialization called deterministically from @main
object SafeConfig:
  def connect(): DbClient = connectToDatabase()
```
::

- **Build**: Zinc incremental compilation tracks changes using erased JVM signatures. Refactoring `def run(xs: List[Int])` to `def run(xs: List[String])` erases to the exact same `List` bytecode signature—if downstream modules throw `ClassCastException` or `NoSuchMethodError`, run `sbt clean compile`.
- **Portability**: Mixing Scala 2.13 and Scala 3 artifacts requires caution. Never hardcode `_2.13` on a macro-based library in Scala 3; always let `%%` resolve the native `_3` artifact.
- **Operations**: When `-Werror` is active, generated code or deprecations in third-party macros can break builds. Silence targeted categories cleanly with `-Wconf:cat=deprecation:ws` instead of turning off `-Werror`.

## 🔍 Spot the Bug

Why does `sbt update` fail to resolve dependencies on Maven Central for this `build.sbt` configuration?

::code-wrapper{language="scala"}
```scala
ThisBuild / scalaVersion := "3.3.3"

libraryDependencies ++= Seq(
  "org.postgresql" %% "postgresql" % "42.7.3",
  "org.scalameta"  %% "munit"      % "1.0.0" % Test
)
```
::

<details>
<summary>Answer</summary>

`org.postgresql:postgresql` is a pure **Java** library, not a cross-built Scala artifact. Using `%%` instructs `sbt` to resolve `postgresql_3:42.7.3`, which does not exist on Maven Central and fails dependency resolution.

Use a single `%` for Java libraries (`"org.postgresql" % "postgresql" % "42.7.3"`) and `%%` only for Scala libraries (`"org.scalameta" %% "munit" % "1.0.0"`).

</details>
