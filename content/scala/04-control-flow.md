---
title: "04 — Pattern Matching, Exhaustiveness & Branch Elimination"
description: "Sealed exhaustiveness, type erasure traps, custom extractors, match types, `Either`/`Try`/`Option` as error values."
section: "Foundations"
tags: ["control", "flow"]
---

# 04 — Pattern Matching, Exhaustiveness & Branch Elimination

In Scala, control flow constructs (`if`, `match`, `try`) are **expressions that return values**, not statements that mutate temporary variables from afar. Paired with `sealed` hierarchies and `enum` types, `match` turns branching into a compile-time proof: if you add a new domain state six months from now, the compiler immediately flags every unhandled branch across your entire codebase. Under the hood, `scalac` compiles pattern matches into tight JVM `tableswitch` jumps, type tests, and zero-exception `unapply` extractors.

**Practice goal** · Model branching and failures as exhaustive, composable values while avoiding JVM type-erasure traps.

## Quick prediction

What happens here, and why?

::code-wrapper{language="scala"}
```scala
println(for i <- 1 until 3 yield i)
```
::

<details>
<summary>Check your reasoning</summary>

Prints `Vector(1, 2)`. `until` creates a half-open range (`[1, 3)`) that excludes the upper bound—ideal for 0-based array indexing (`0 until arr.length`). Use `1 to 3` when you need an inclusive upper bound (`Vector(1, 2, 3)`).

</details>

## `if` / `then` / `else` as Pure Expressions

Because `if` evaluates to a value, you never need an uninitialized mutable `var` before a branch. Note that an `if` *without* an `else` implicitly has `else ()`, forcing the expression's Least Upper Bound (LUB) type to `Unit` or `Any`:

::code-wrapper{language="scala"}
```scala
// ❌ Naive: imperative mutation risks forgotten branches
var tier = ""
if spend >= 1000 then tier = "gold" else tier = "standard"

// ✅ Pro: single immutable expression
val tierPro = if spend >= 1000 then "gold" else "standard"
```
::

## `match` & Exhaustive `sealed` / `enum` Hierarchies

When a `trait` is `sealed` (or defined as a Scala 3 `enum`), all direct subtypes must live in the same source file. That closed world lets the compiler verify exhaustiveness—and warns or fails the build (`-Werror`) if any case is missing:

::code-wrapper{language="scala"}
```scala
enum PaymentResult:
  case Captured(txId: String, cents: Long)
  case Declined(reason: String)
  case PendingReview

def render(res: PaymentResult): String = res match
  case PaymentResult.Captured(id, c) if c > 100_00 => s"VIP charge $id"
  case PaymentResult.Captured(id, _)               => s"Paid $id"
  case PaymentResult.Declined(why)                 => s"Failed: $why"
  case PaymentResult.PendingReview                 => "Hold for review"
```
::

Avoid slapping a wildcard `case _ =>` onto a `sealed` match—doing so silences the compiler's exhaustiveness check and turns future enum additions into silent runtime bugs!

## Rich Patterns: Destructuring, `@` Bindings & Guards

A single `match` arm can destructure nested product types, bind the outer instance via `alias @`, match string patterns via `s"..."`, and filter via `if` guards:

::code-wrapper{language="scala"}
```scala
case class Request(method: String, path: String)

def route(req: Request): Int = req match
  case r @ Request("GET", s"/users/$id") if id.forall(_.isDigit) =>
    log(r); 200
  case Request("GET" | "HEAD", "/health") => 204
  case _                                  => 404
```
::

## The JVM Type Erasure Trap in Pattern Matching

JVM generics erase type arguments at runtime: `List[Int]` and `List[String]` both look like raw `List` to `instanceof`. Matching on a generic type parameter is **unchecked** and silently enters the wrong branch!

::code-wrapper{language="scala"}
```scala
// ❌ Naive: List[Int] erases to List — matches List("oops") and crashes later!
def badSum(x: Any): Int = x match
  case xs: List[Int] => xs.sum            // Compiler warning: unchecked by erasure!
  case _             => 0

// ✅ Pro: match the container with wildcards (`List[?]`) and test elements
def safeFirstInt(x: Any): Option[Int] = x match
  case (head: Int) :: _ => Some(head)     // Element runtime class IS preserved!
  case _                => None
```
::

*(Exception: `Array[T]` does **not** erase on the JVM—`Array[Int]` is `int[]` and `Array[String]` is `String[]`, so matching `case a: Array[Int]` is 100% safe at runtime.)*

## Custom Extractors (`unapply`)

Pattern matching is not hardwired to `case class` types. Any object implementing `unapply` (returning `Option[T]` or `Boolean`) becomes a first-class pattern extractor:

::code-wrapper{language="scala"}
```scala
object ValidPort:
  def unapply(raw: String): Option[Int] =
    raw.toIntOption.filter(p => p >= 1 && p <= 65535)

"8080" match
  case ValidPort(p) => s"Listening on $p"
  case other        => s"Invalid port: $other"
```
::

## Errors as Values: `Option`, `Try`, and `Either`

Throwing exceptions aborts control flow invisibly and pays a steep JVM cost to capture stack traces. Pros model expected failures explicitly in return types:

| Type | Carries Error Detail? | Best For |
|---|---|---|
| `Option[A]` | No (`None`) | Key lookup, optional config, non-error absence |
| `Try[A]` | `Throwable` (`Failure(e)`) | Wrapping exception-throwing Java I/O or parsing boundaries |
| `Either[E, A]` | Typed domain error `E` (`Left(e)`) | Business validation pipelines where callers inspect typed errors |

Because `Either` is right-biased, `for`-comprehensions short-circuit cleanly on the first `Left`:

::code-wrapper{language="scala"}
```scala
def parseHost(s: String): Either[String, String] =
  Either.cond(s.nonEmpty, s.trim, "empty host")

def parsePort(s: String): Either[String, Int] =
  s.toIntOption.filter(p => p > 0 && p <= 65535).toRight(s"bad port: $s")

def parseEndpoint(h: String, p: String): Either[String, (String, Int)] =
  for host <- parseHost(h); port <- parsePort(p) yield (host, port)
```
::

When you *do* catch JVM exceptions at system boundaries, never catch `Throwable` blindly—`OutOfMemoryError` and `InterruptedException` are fatal JVM signals. Match `scala.util.control.NonFatal(e)` instead:

::code-wrapper{language="scala"}
```scala
import scala.util.control.NonFatal

def safeRun[A](op: => A): Either[String, A] =
  try Right(op)
  catch case NonFatal(e) => Left(Option(e.getMessage).getOrElse("error"))
```
::

## Compile-Time Match Types

Scala 3 extends pattern matching to the **type level** itself, letting the compiler compute return types with zero runtime branching or erasure issues:

::code-wrapper{language="scala"}
```scala
type Elem[X] = X match
  case String      => Char
  case Array[t]    => t
  case Iterable[t] => t

val c: Elem[String] = 's'                 // Compiler reduces Elem[String] to Char!
val n: Elem[List[Int]] = 42               // Compiler reduces Elem[List[Int]] to Int!
```
::

## 💡 Tips & Tricks

- **Safety**: Turn on `-Werror` so non-exhaustive pattern match warnings become hard compile errors across your CI pipeline.
- **Idiom**: Use `Option.when(cond)(value)` and `Either.cond(cond, right, left)` for concise one-liners instead of verbose `if cond then Some(x) else None`.
- **Performance**: String and integer literal `match` blocks compile directly to O(1) JVM `tableswitch` / `lookupswitch` jump tables rather than linear `if-else` chains.
- **Clarity**: Replace C-style `break` / `continue` loops with `takeWhile`, `dropWhile`, `collectFirst`, or a small `@tailrec` function—cleaner and bug-free.

## ⚠️ Edge Cases & Gotchas

- **Trap**: In pattern matching, **lowercase identifiers bind a new variable** (matching *anything*!), whereas uppercase names or backticked `` `name` `` identifiers match an existing constant's value:

::code-wrapper{language="scala"}
```scala
val targetPort = 8080

// ❌ Naive: `targetPort` starts lowercase -> creates a new variable matching ANY int!
def isTargetBad(p: Int): Boolean = p match { case targetPort => true; case _ => false }

// ✅ Pro: backticks force value equality against the outer `val targetPort`
def isTarget(p: Int): Boolean = p match { case `targetPort` => true; case _ => false }
```
::

- **Safety**: Never put `return` inside a `finally` block—it silently discards any uncaught exception thrown inside the `try` block!
- **Performance**: Guards inside `for`-comprehensions call `.withFilter` (lazy). Never call strict `.filter` before `.flatMap` on large collections when a `for` `if`-guard avoids intermediate allocation.
- **Nullability**: Unless `-Yexplicit-nulls` is enabled, a `null` reference never matches `case s: String =>` (because `null instanceof String` is `false` on the JVM) and falls through to `case _` or throws `MatchError`. Handle `Option(input)` first!

## 🔍 Spot the Bug

A developer wrote this endpoint validator expecting `checkRole("guest")` to return `"Denied"`. What does `checkRole("guest")` actually return, and why?

::code-wrapper{language="scala"}
```scala
val adminRole = "admin"

def checkRole(input: String): String = input match
  case adminRole => "Granted"
  case _         => "Denied"
```
::

<details>
<summary>Answer</summary>

It returns **`"Granted"`** for every possible input—including `"guest"`!

Because `adminRole` starts with a lowercase letter, Scala treats `case adminRole =>` as a **variable binding pattern** that shadows the outer `val adminRole` and matches everything (making `case _` unreachable). Fix it by wrapping with backticks (`case `adminRole` => "Granted"`) or naming constants in PascalCase (`val AdminRole = "admin"`).

</details>
