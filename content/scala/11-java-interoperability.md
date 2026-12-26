---
title: "11 — Java Interoperability: Collection Conversion, Null Safety & Bytecode Boundaries"
description: "Collection views vs copies, null safety bridges, SAM conversion, `@targetName`, Java-friendly API design, boxing overhead."
section: "Advanced"
tags: ["java", "interoperability"]
---

# 11 — Java Interoperability: Collection Conversion, Null Safety & Bytecode Boundaries

One of Scala's biggest superpowers is running directly on the JVM with zero-FFI access to the entire Java ecosystem—Netty, JDBC, Kafka, Jackson, AWS SDKs, and JDK virtual threads. Yet crossing the Scala/Java boundary hides subtle semantic mismatches: Java collections are mutable and nullable, Java generics erase primitives into boxed heap objects (`Integer`), Java enforces checked exceptions in `javac` that Scala ignores, and Scala operator names or default parameters compile into synthetic bytecode symbols (`$colon$plus`, `$default$2`) that look alien to Java callers. Mastering interop means building clean, zero-surprise **anti-corruption layers** right at the boundary.

**Practice goal** · Convert collections, nulls, lambdas, and primitives cleanly across Scala/Java boundaries without hidden mutations, `NullPointerException`s, or boxing storms.

## Quick prediction

What happens here, and why?

::code-wrapper{language="scala"}
```scala
println(Option(System.getProperty("missing.example.key")).getOrElse("fallback"))
```
::

<details>
<summary>Check your reasoning</summary>

Prints `"fallback"`. `System.getProperty` returns raw Java `null` when a property is unset; wrapping it immediately in `Option(...)` turns `null` into `None` before it can leak into pure Scala code.

</details>

## Collection Converters — Live O(1) Views vs Immutable Copies

`scala.jdk.CollectionConverters.*` provides `.asScala` and `.asJava`. Crucially, **these return O(1) wrapper views, NOT copies**—mutating one side immediately mutates the other, and wrapping an immutable Scala `List` with `.asJava` produces a `java.util.List` whose `.add()` throws `UnsupportedOperationException` at runtime!

| Expression | Allocation Cost | Mutation Behavior |
| :--- | :--- | :--- |
| `javaList.asScala` | O(1) wrapper view | **Live two-way mutation** (`mutable.Buffer`) — unsafe across threads! |
| `javaList.asScala.toVector` | O(n) copy | **Isolated immutable snapshot** — safe from concurrent Java writes |
| `scalaList.asJava` | O(1) unmodifiable view | `.add()` / `.set()` from Java throws `UnsupportedOperationException` |

**❌ Naive — assuming `.asScala` freezes a Java list handed across threads**

::code-wrapper{language="scala"}
```scala
import scala.jdk.CollectionConverters.*

def unsafeRead(jList: java.util.List[String]): scala.collection.Seq[String] =
  jList.asScala // still backed by jList! Concurrent Java .add() causes ConcurrentModificationException
```
::

**✅ Pro — copy to an immutable Scala collection at the boundary**

::code-wrapper{language="scala"}
```scala
import scala.jdk.CollectionConverters.*

def safeSnapshot(jList: java.util.List[String]): Vector[String] =
  if jList == null then Vector.empty else jList.asScala.toVector
```
::

## Nulls, `Optional`, and Scala 3 Explicit Nulls

Java APIs return `null` or `java.util.Optional[T]`. Bridge `null` with `Option(x)` and bridge `Optional` with `scala.jdk.OptionConverters.*`—watching out for **unboxing a `null` `java.lang.Integer`**, which silently unboxes to `0` in Scala `Option(jInt)` or throws `NullPointerException` on direct assignment!

::code-wrapper{language="scala"}
```scala
import scala.jdk.OptionConverters.*

val jOpt: java.util.Optional[String] = java.util.Optional.ofNullable(System.getenv("APP_ENV"))
val env: String = jOpt.toScala.map(_.trim).filter(_.nonEmpty).getOrElse("dev")
val backToJava: java.util.Optional[String] = Some(env).toJava
```
::

For nullable boxed Java primitives (`java.lang.Integer`, `java.lang.Long`), check `null` *before* unboxing:

::code-wrapper{language="scala"}
```scala
def toScalaInt(jInt: java.lang.Integer): Option[Int] =
  if jInt == null then None else Some(jInt.intValue()) // Option(jInt: Int) would coerce null -> Some(0)!
```
::

## Checked Exceptions & Resource Cleanup (`Using`)

Scala does not enforce Java's checked exceptions (`throws IOException`), so uncaught checked exceptions propagate straight up the JVM call stack. Wrap Java `AutoCloseable` resources in `scala.util.Using` (Scala's functional `try-with-resources`), which returns a `Try[A]` and guarantees `.close()` even if both body and close throw:

::code-wrapper{language="scala"}
```scala
import java.io.{BufferedReader, FileReader}
import scala.util.{Try, Using}

def firstLine(path: String): Try[String] =
  Using(new BufferedReader(new FileReader(path))) { reader =>
    Option(reader.readLine()).getOrElse("")
  } // closes reader automatically, captures IOException inside Failure(...)
```
::

*(Tip: If you implement a Java interface method in Scala that Java callers expect to declare `throws IOException` in bytecode, annotate your Scala method with `@throws[java.io.IOException]`.)*

## SAM Conversion — Passing Scala Lambdas to Java APIs

Scala automatically converts any Scala function literal into a Java **Single Abstract Method (SAM)** `@FunctionalInterface` (`Predicate`, `Function`, `Callable`, `Comparator`) with zero wrapper overhead:

::code-wrapper{language="scala"}
```scala
val map = new java.util.concurrent.ConcurrentHashMap[String, Int]()
map.computeIfAbsent("port", key => key.length * 1000) // Scala lambda -> java.util.function.Function
```
::

## Designing Java-Friendly Scala APIs (`@targetName` & Overloads)

When Java code calls your Scala library, remember how `scalac` emits JVM bytecode:

1. **Symbolic names & extension clashes**: Annotate operators with `@targetName("plus")` so Java sees `a.plus(b)` instead of `$plus`.
2. **Default arguments & `using` clauses**: Java doesn't understand Scala's `$default$1` helpers or implicit context parameters—provide clean explicit overloads.
3. **Top-level `object` methods**: A standalone `object MathOps` gets static forwarder methods (`MathOps.clamp(...)`) automatically, **unless** a companion `class MathOps` exists with a conflicting signature (forcing Java onto `MathOps$.MODULE$`).

::code-wrapper{language="scala"}
```scala
import scala.annotation.{ targetName, throws }

final class Money(val cents: Long):
  @targetName("plus")
  def +(other: Money): Money = Money(this.cents + other.cents) // Java calls: m1.plus(m2)

  def format(): String = format("$") // explicit overload for Java callers!
  def format(symbol: String): String = s"$symbol${cents / 100}.${f"${cents % 100}%02d"}"
```
::

## Primitive Boxing Across Generic Java APIs

Java generics don't specialize primitives: `java.util.ArrayList[Int]` is actually `ArrayList<java.lang.Integer>` in bytecode. Appending 1,000,000 `Int`s allocates a million 16-byte `Integer` objects on the heap (outside the tiny `-128..127` JLS cache).

::code-wrapper{language="scala"}
```scala
// Zero-boxing primitive storage on the JVM:
val rawScores: Array[Int] = Array(10, 20, 30)          // JVM `int[]` — contiguous unboxed ints!
val streamSum: Int = java.util.Arrays.stream(rawScores).sum() // IntStream — zero Integer boxing!
```
::

## 💡 Tips & Tricks

- **Performance**: Hoist `.asJava` / `.asScala` outside hot loops — even though creating a view is O(1), allocating a fresh wrapper object on every loop iteration creates avoidable young-gen GC churn.
- **Safety**: Turn on Scala 3 **Explicit Nulls** (`-Yexplicit-nulls`) in interop-heavy modules so Java return types become `String | Null`, forcing you to handle `null` before calling `.length`.
- **Portability**: Annotate Scala `var` fields exposed to Java reflection frameworks (Jackson, Spring, Hibernate) with `@scala.beans.BeanProperty` if the framework requires classic `getX()` / `setX()` JavaBeans getters.
- **Idiom**: Use `java.util.Arrays.stream(intArray)` or `IntStream` / `LongStream` when interoperating with numeric Java APIs to dodge `Integer` / `Long` boxing completely.

## ⚠️ Edge Cases & Gotchas

- **Safety — `Option(nullInteger: Int)` yields `Some(0)`!**: Because `scala.Predef.Integer2int` unboxes `null.asInstanceOf[java.lang.Integer]` to primitive `0` *before* `Option.apply` runs, passing a `java.lang.Integer` where a Scala `Int` is expected silently turns `null` into `0`! Keep the static type as `java.lang.Integer` until null-checked.
- **Safety — `scalaMap.asJava` throws on `.put()`**: Converting an immutable Scala `Map` via `.asJava` implements `java.util.Map` (because Java lacks a separate read-only `Map` interface) and throws `UnsupportedOperationException` if a Java library attempts to mutate it.
- **Gotcha — `Future[Unit]` in Java sees `BoxedUnit.INSTANCE`**: In generic positions (`CompletableFuture<BoxedUnit>` via `scala.jdk.FutureConverters`), Scala's `Unit` becomes `scala.runtime.BoxedUnit`, not `java.lang.Void`. Map `.map(_ => null: Void)` when handing a `CompletableFuture<Void>` to Java callers.

## 🔍 Spot the Bug

A Java DAO method `Integer findAge(long id)` returns `null` when a user hasn't set their age. Why does `ageOpt` below evaluate to **`Some(0)`** instead of **`None`**, corrupting analytics?

::code-wrapper{language="scala"}
```scala
def findAgeFromJava(): java.lang.Integer = null

val age: Int = findAgeFromJava()
val ageOpt: Option[Int] = Option(age)
println(ageOpt)
```
::

<details>
<summary>Answer</summary>

Assigning `java.lang.Integer` to a Scala primitive `Int` triggers Scala's implicit unboxing conversion `Integer2int(x)`, which translates `if (x == null) 0 else x.intValue()`! By the time `Option(age)` runs, `age` is already primitive `0` (non-null), so `Option(0)` produces **`Some(0)`**!

**Fix**: Check for `null` on the boxed reference *before* converting to primitive `Int`:
`val ageOpt: Option[Int] = Option(findAgeFromJava()).map(_.intValue())` — here `Option[java.lang.Integer](null)` evaluates cleanly to `None`.

</details>
