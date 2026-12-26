---
title: "02 — Value Semantics, Type Hierarchy & Memory Model"
description: "`val`/`var`/`lazy val` init semantics, primitive boxing, opaque types, `AnyVal`/`AnyRef`, IEEE 754 gotchas."
section: "Foundations"
tags: ["variables", "data", "types"]
---

# 02 — Value Semantics, Type Hierarchy & Memory Model

In Scala, there is no syntax divide between primitives like `int` and objects like `Integer`—everything belongs to one unified type hierarchy rooted at `Any`. Under the hood, the compiler stores `Int` and `Double` as fast unboxed JVM stack primitives whenever possible, boxing them onto the heap only when generic erasure or nullability forces it. Mastering binding semantics (`val`, `var`, `lazy val`) and zero-cost `opaque type` wrappers lets you write domain-safe code without paying an allocation tax.

**Practice goal** · Make both your variable bindings and the data they point to immutable, while avoiding unnecessary JVM heap boxing.

## Quick prediction

What happens here, and why?

::code-wrapper{language="scala"}
```scala
val xs = scala.collection.mutable.ArrayBuffer(1); xs += 2
```
::

<details>
<summary>Check your reasoning</summary>

It succeeds and mutates `xs` to `ArrayBuffer(1, 2)`. `val` makes the *reference binding* immutable (you cannot reassign `xs = ...`), not the object on the heap. True immutability requires pairing `val` with an immutable type like `Vector(1)`.

</details>

## `val`, `var`, and `lazy val` Initialization Semantics

Scala offers four distinct ways to bind a name, each with a very different JVM memory and concurrency footprint:

| Binding | Evaluated When? | JVM Representation | Thread Safety |
|---|---|---|---|
| `final val K = 10` | Compile time (literal) | Inlined constant at call sites | Immutable & zero-read cost |
| `val x = expr` | Immediately on construction | `final` field + getter (or stack slot) | Safe publication once constructed |
| `var y = expr` | Immediately; reassignable | Mutable field + getter & setter | **Unsafe** without `@volatile` or locks |
| `lazy val z = expr` | First read, then cached | Volatile bitmap + double-checked lock | Thread-safe init, contended on first read |

::code-wrapper{language="scala"}
```scala
final val MaxRetries = 3                  // Inlined literal 3 at every call site
val startedAt = System.nanoTime()         // Evaluated once right now
@volatile var shuttingDown = false        // Cross-thread visibility, NOT atomic +=
lazy val config = loadFromDisk()          // Computed once on first access via DCL
```
::

### Trap: Putting `lazy val` Inside a Hot Method

Beginners often reach for `lazy val` inside a frequently called method thinking it saves work, unaware that every call allocates a volatile synchronization wrapper on the heap:

::code-wrapper{language="scala"}
```scala
// ❌ Naive: allocates a lazy-init bitmap wrapper on EVERY call
def score(xs: Array[Int]): Int =
  lazy val weight = 10
  xs.foldLeft(0)(_ + _ * weight)

// ✅ Pro: plain local val lives in a CPU register / stack slot
def scoreFast(xs: Array[Int]): Int =
  val weight = 10
  xs.foldLeft(0)(_ + _ * weight)
```
::

## Unified Type Hierarchy: `Any`, `AnyVal`, and `AnyRef`

Every Scala type inherits from `Any`, which splits into two branches:
- **`AnyVal` (Value Types)**: `Int`, `Long`, `Double`, `Float`, `Boolean`, `Byte`, `Short`, `Char`, and `Unit` (`()`). Stored as raw JVM primitives unless boxed.
- **`AnyRef` (Reference Types)**: Equivalent to `java.lang.Object`—includes `String`, collections, and all classes.
- **Bottom Types**: `Null` (subtype of all `AnyRef` types unless `-Yexplicit-nulls` is enabled) and `Nothing` (subtype of *every* type, representing expressions that throw or never return, allowing `None: Option[Nothing]` to fit any `Option[T]`).

::code-wrapper{language="scala"}
```scala
val unitVal: Unit = ()                    // Sole value of Unit (void equivalent)
def abort(msg: String): Nothing =         // Subtype of all types; composes anywhere
  throw IllegalStateException(msg)

val port: Int = if isProd then 443 else abort("missing env")
```
::

## Primitive Boxing & Zero-Cost `opaque type`

JVM generics erase type parameters to `Object` at runtime. While `Array[Int]` compiles to a contiguous primitive `int[]`, a generic `List[Int]` must box every integer into a 16-byte `java.lang.Integer` on the heap:

::code-wrapper{language="scala"}
```scala
val fast: Array[Int] = Array(1, 2, 3)     // JVM int[] — contiguous, zero boxing
val boxed: List[Int] = List(1, 2, 3)      // JVM List<Integer> — 3 boxed heap ints
```
::

When you want compile-time domain safety (preventing someone from passing a `UserId` where an `OrderId` belongs) *without* allocating wrapper objects, use Scala 3 `opaque type` instead of legacy `extends AnyVal` value classes:

::code-wrapper{language="scala"}
```scala
object Domain:
  opaque type Meters = Double
  object Meters:
    def apply(d: Double): Meters = d
  extension (m: Meters) def +(other: Meters): Meters = m + other

val d = Domain.Meters(12.5)               // Runtime: raw primitive double!
// val bad: Double = d                    // Compile error outside Domain!
```
::

Unlike `extends AnyVal` classes (which still box inside `Option[Meters]` or pattern matches), an `opaque type` is strictly a compile-time alias outside its defining scope and erases cleanly to `Double`.

## Numeric Overflow & IEEE 754 Floating-Point Realities

JVM `Int` and `Long` use two's-complement arithmetic that wraps silently on overflow, and `Double` obeys IEEE 754 binary floating-point rules:

::code-wrapper{language="scala"}
```scala
val wrapped = Int.MaxValue + 1            // -2147483648 (silent wrap!)
val safe = Math.addExact(Int.MaxValue, 1) // Throws ArithmeticException

val inexact = 0.1 + 0.2 == 0.3            // false (0.30000000000000004)
val exact = BigDecimal("0.1") + BigDecimal("0.2") == BigDecimal("0.3") // true
val nanCheck = Double.NaN.isNaN           // true (Double.NaN == Double.NaN is false!)
```
::

Always pass **strings** (`BigDecimal("0.1")`), never doubles (`BigDecimal(0.1)`), when constructing decimal money values—a `Double` literal has already lost precision before `BigDecimal` sees it.

## `Option[T]` — Null Safety Without `NullPointerException`

Instead of returning `null`, represent missing values explicitly in the type signature with `Option[T]` (`Some(value)` or the zero-allocation singleton `None`). Wrap untrusted Java returns with `Option(...)`, which converts `null` into `None` automatically:

::code-wrapper{language="scala"}
```scala
def readEnv(key: String): Option[String] =
  Option(System.getenv(key)).map(_.trim).filter(_.nonEmpty)

val host: String = readEnv("API_HOST").getOrElse("localhost")
```
::

Never call `.get` on an `Option`—if it is `None`, it crashes with `NoSuchElementException`, recreating `NullPointerException` with extra steps. Use `getOrElse`, `fold`, pattern matching, or `for`-comprehensions instead.

## 💡 Tips & Tricks

- **Performance**: Mark literal constants `final val` (without an explicit widened type) so `scalac` inlines them directly into caller bytecode with zero field lookups.
- **Safety**: Enable `-Yexplicit-nulls` in Scala 3 projects so `String` and `String | Null` become distinct types, forcing compile-time handling of every nullable Java API boundary.
- **Idiom**: Destructure small ad-hoc pairs directly (`val (host, port) = ("127.0.0.1", 8080)`), or use Scala 3 indexed access (`pair(0)`), while preferring named `case class` types for public APIs.
- **Clarity**: Use underscores in large numeric literals (`val timeoutNs = 5_000_000_000L`) to eliminate zero-counting bugs.

## ⚠️ Edge Cases & Gotchas

- **Safety**: Overriding a `val` defined in a `trait` can read uninitialized `null` or `0` fields during superclass construction! Superclass initializers run *before* subclass `val` fields are assigned:

::code-wrapper{language="scala"}
```scala
trait Greeting:
  val name: String
  val msg: String = s"Hi, ${name.toUpperCase}" // NPE! name is still null here

// ✅ Pro fix: make dependent trait members `def` or `lazy val`
```
::

- **Concurrency**: Mutually recursive `lazy val` fields across two threads (or within one cycle) will **deadlock** or stack-overflow while waiting on each other's initialization locks.
- **Safety**: String interpolation (`s"id=$x"`) calls `.toString` on anything, silently turning `None` into `"None"` or `null` into `"null"`—extract `Option` values before formatting URLs or SQL parameters.
- **Performance**: Every arithmetic operation on `BigInt` or `BigDecimal` allocates a new immutable heap object. For financial hot paths, store integer minor units (e.g., `Long` cents/micros) wrapped in an `opaque type`.

## 🔍 Spot the Bug

What happens when `applyFee(BigDecimal("100.00"), Double.NaN)` or `applyFee(BigDecimal("100.00"), 0.15)` runs in this financial calculation?

::code-wrapper{language="scala"}
```scala
def applyFee(price: BigDecimal, rawFee: Double): BigDecimal =
  if rawFee == Double.NaN then price
  else price + BigDecimal(rawFee)
```
::

<details>
<summary>Answer</summary>

There are **two bugs**:
1. `rawFee == Double.NaN` is **always `false`** under IEEE 754 rules (`NaN != NaN`). Passing `Double.NaN` bypasses the `if` branch and throws `NumberFormatException` inside `BigDecimal(NaN)`. Use `rawFee.isNaN`.
2. Constructing `BigDecimal(rawFee)` from a `Double` preserves binary floating-point inaccuracy (or rounds unexpectedly). Accept a `String` or `BigDecimal` directly at API boundaries (`BigDecimal("0.15")`).

</details>
