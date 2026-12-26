---
title: "03 — Functions, Closures & Compile-Time Desugaring"
description: "`Function1` JVM representation, closure capture, `@tailrec`, by-name vs by-need, currying, `inline def`."
section: "Foundations"
tags: ["functions"]
---

# 03 — Functions, Closures & Compile-Time Desugaring

In Scala, functions are first-class values you can pass, compose, and return just like integers or strings, yet `def` methods compile to fast JVM class methods. Under the hood, `scalac` bridges the two automatically using `invokedynamic` (the same `LambdaMetafactory` mechanism as modern Java), rewriting tail recursion into zero-overhead `while` loops, and desugaring `for`-comprehensions into `flatMap` and `map` chains. Knowing when a function allocates a closure object—and how evaluation strategies like by-name (`=> T`) work—lets you build expressive DSLs with predictable performance.

**Practice goal** · Control evaluation count with by-name parameters, guarantee constant-stack recursion with `@tailrec`, and compose clean functional pipelines.

## Quick prediction

What happens here, and why?

::code-wrapper{language="scala"}
```scala
def twice(x: => Int): Int = x + x
```
::

<details>
<summary>Check your reasoning</summary>

A by-name parameter (`=> Int`) passes an unevaluated thunk, so `x` is evaluated **twice**—once for the left operand and once for the right. If `x` performs I/O or mutates state, it runs twice! Cache it with `lazy val cached = x` inside the body when you want "evaluate at most once" (by-need) semantics.

</details>

## Methods (`def`) vs. Function Values (`A => B`)

A `def` is a method attached to a class or object (zero heap allocation). A function value like `Int => Int` is an instance of `scala.Function1[Int, Int]`, instantiated via `invokedynamic`. Scala 3 automatically converts a method into a function value (**eta-expansion**) whenever a higher-order function expects one:

::code-wrapper{language="scala"}
```scala
def double(n: Int): Int = n * 2           // JVM method on enclosing class
val fn: Int => Int = double               // Auto eta-expanded to Function1[Int, Int]

List(1, 2, 3).map(double)                 // Passes Function1; returns List(2, 4, 6)
fn.andThen(_ + 1)(5)                      // Function composition: (5 * 2) + 1 = 11
```
::

## Closures & Capture Allocation Traps

A lambda that does **not** reference external variables is hoisted into a single shared JVM singleton—zero allocations per call. A **closure** captures outer variables as fields on a newly allocated object, and captures `var` bindings *by mutable reference*:

::code-wrapper{language="scala"}
```scala
def makeCounter(start: Int): () => Int =
  var count = start                       // Heap-boxed into scala.runtime.IntRef
  () => { count += 1; count }             // Mutates shared IntRef on each call

val next = makeCounter(10)
(next(), next())                          // (11, 12)
```
::

Avoid accidentally capturing `this` or mutable loop variables when a pure function or local `val` snapshot is intended:

::code-wrapper{language="scala"}
```scala
// ❌ Naive: all closures share the SAME mutable var `i`
var i = 0
val bad = List.fill(3) { i += 1; () => i } // Calling bad.map(_()) yields List(3, 3, 3)!

// ✅ Pro: capture an immutable binding per iteration
val good = (1 to 3).map(n => () => n).toList // Yields List(1, 2, 3)
```
::

## Currying & Multiple Parameter Lists

Splitting parameters across multiple lists (`def f(a: A)(b: B)`) unlocks three superpowers in Scala 3:
1. **Left-to-right type inference**: Types resolved in the first parameter list flow automatically into lambdas in the second list.
2. **Clean partial application**: Supply configuration once to get a specialized function back.
3. **DSL trailing blocks**: Pass multi-line code blocks smoothly as the final argument.

::code-wrapper{language="scala"}
```scala
def foldItems[A, B](xs: List[A])(zero: B)(op: (B, A) => B): B =
  xs.foldLeft(zero)(op)

// Scala infers acc: Int and x: Int from xs and zero — no type annotations needed!
val sum = foldItems(List(1, 2, 3))(0)((acc, x) => acc + x)
```
::

## Evaluation Strategies: Strict vs. By-Name vs. By-Need

| Syntax | Strategy | Evaluates When? | Typical Use Case |
|---|---|---|---|
| `x: T` | **Strict (By-Value)** | Once *before* entering the function | 95% of normal arguments |
| `x: => T` | **By-Name** | Every time `x` is referenced in the body | Loggers, assertions, `retry` blocks, short-circuiting |
| `x: => T` + `lazy val v = x` | **By-Need** | At most once, on first use inside body | Expensive fallback defaults used multiple times |

::code-wrapper{language="scala"}
```scala
def logDebug(enabled: Boolean)(msg: => String): Unit =
  if enabled then println(msg)            // msg string never built when enabled == false!

def retry[A](times: Int)(op: => A): A =
  try op catch case _: Exception if times > 1 => retry(times - 1)(op)
```
::

## Tail Recursion (`@tailrec`)

Standard recursion pushes a new JVM stack frame per call and blows up with `StackOverflowError` around 5,000–10,000 frames. When the recursive call is the **very last operation** (tail position), `@tailrec` forces the compiler to rewrite it into a constant-stack `while` loop—or fail compilation if it cannot:

::code-wrapper{language="scala"}
```scala
import scala.annotation.tailrec

// ❌ Naive: `n * fact(n - 1)` multiplies AFTER returning — NOT tail-recursive!
def badFact(n: Long): BigInt = if n <= 1 then 1 else n * badFact(n - 1)

// ✅ Pro: accumulator puts recursive call in strict tail position -> JVM while loop
@tailrec
def fact(n: Long, acc: BigInt = 1): BigInt =
  if n <= 1 then acc else fact(n - 1, acc * n)
```
::

## Partial Functions & `collect`

A `PartialFunction[A, B]` is a function defined only for matching inputs, exposing both `isDefinedAt(a)` and `apply(a)`. Pairing a partial function literal with `.collect` filters and transforms a collection in a **single pass** without intermediate allocations:

::code-wrapper{language="scala"}
```scala
val rawEvents = List("200:ok", "bad-line", "503:timeout")

val errors: List[String] = rawEvents.collect:
  case s"503:$reason" => reason.toUpperCase // Matches & extracts in one pass -> List("TIMEOUT")
```
::

## `for`-Comprehensions & Zero-Cost Extension Methods

A `for`-comprehension is not a special loop—it is pure compile-time sugar for `flatMap`, `map`, `withFilter` (when `yield` is present), or `foreach` (without `yield`). That means the exact same syntax composes `List`, `Option`, `Either`, and `Future`:

::code-wrapper{language="scala"}
```scala
def totalCents(qtyOpt: Option[Int], priceOpt: Option[Int]): Option[Int] =
  for
    qty   <- qtyOpt if qty > 0            // flatMap + withFilter
    price <- priceOpt                     // map (final generator)
  yield qty * price
```
::

And when you want to add domain methods to existing types (like `String` or `List[A]`) without wrapper inheritance or Scala 2 `implicit class` allocations, use `extension`:

::code-wrapper{language="scala"}
```scala
extension [A](xs: List[A])
  def frequencies: Map[A, Int] = xs.groupMapReduce(identity)(_ => 1)(_ + _)

List("a", "b", "a").frequencies           // Map("a" -> 2, "b" -> 1)
```
::

## 💡 Tips & Tricks

- **Performance**: Mark tiny hot-path higher-order helpers `inline def` with `inline` function parameters—`scalac` splices the lambda body directly into the caller's loop with zero `Function1` allocation:

::code-wrapper{language="scala"}
```scala
inline def repeat(n: Int)(inline body: Int => Unit): Unit =
  var i = 0; while i < n do { body(i); i += 1 }
```
::

- **Idiom**: Use `_.method` placeholder syntax only when each `_` refers to a clear, single parameter (`xs.map(_.trim)`). Nested placeholders like `f(_ + g(_))` create confusing outer/inner scopes—name the lambda variable instead.
- **Safety**: Always annotate intended tail-recursive helpers with `@tailrec` so future edits cannot silently regress a `while` loop back into a stack-overflowing call chain.
- **Clarity**: Prefer `.collect` over `.filter(...).map(...)` whenever filtering narrows a type or pattern, avoiding redundant double checks or unsafe casts.

## ⚠️ Edge Cases & Gotchas

- **Compiler**: `@tailrec` cannot optimize a recursive call wrapped inside a `try / catch` block (because the JVM exception handler must keep the stack frame alive), nor can it optimize `open` / non-`final` class methods that subclasses could override. Make the method `final`, `private`, or nested inside an outer `def`.
- **Evaluation**: Default argument expressions in Scala are re-evaluated on **every call** (unlike Python, which evaluates defaults once at definition time). That prevents shared mutable list bugs, but means `def query(now: Instant = Instant.now())` hits the system clock on every omitted call.
- **Allocation**: Every by-name argument (`=> T`) compiles to a `Function0[T]` thunk object at the call site unless the method is marked `inline`. Avoid non-`inline` by-name parameters inside tight numeric loops.
- **Trap**: Passing a `PartialFunction` to `.map` instead of `.collect` compiles (since `PartialFunction[A, B]` extends `A => B`), but throws `MatchError` at runtime on the first unhandled element!

## 🔍 Spot the Bug

Why does calling `parseAll(List("10", "oops", "20"))` crash at runtime instead of returning `List(10, 20)`?

::code-wrapper{language="scala"}
```scala
def parseAll(inputs: List[String]): List[Int] =
  inputs.map:
    case s if s.forall(_.isDigit) => s.toInt
```
::

<details>
<summary>Answer</summary>

A `case ...` block passed to `.map` creates a regular `String => Int` function without checking `isDefinedAt`. When `"oops"` fails the guard, it throws `scala.MatchError: oops` at runtime!

Replace `inputs.map:` with `inputs.collect:`, which accepts a `PartialFunction[String, Int]` and safely skips elements where `isDefinedAt` returns `false`, yielding `List(10, 20)`.

</details>
