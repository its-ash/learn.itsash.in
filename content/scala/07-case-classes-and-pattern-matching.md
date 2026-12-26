---
title: "07 — Case Classes, ADTs & Advanced Pattern Matching"
description: "Generated code, ADT design, recursive types, regex patterns, custom extractors, `copy` and lens patterns."
section: "Advanced"
tags: ["case", "classes", "pattern", "matching"]
---

# 07 — Case Classes, ADTs & Advanced Pattern Matching

In Scala, domain modeling starts with immutable **Algebraic Data Types (ADTs)** and **pattern matching**. Instead of scattering mutable getters, `instanceof` checks, and defensive nulls across classes, you define closed sets of data shapes (`enum` / `sealed trait` + `case class`) and let the compiler verify that every possible shape is handled. Under the hood, the Scala 3 compiler synthesizes structural equality, MurmurHash3 hashing, shallow `copy` helpers, and allocation-free `unapply` extractors compiled into fast JVM jump tables.

**Practice goal** · Model domain data cleanly with case classes and destructure nested shapes safely without losing exhaustiveness checks.

## Quick prediction

What happens here, and why?

::code-wrapper{language="scala"}
```scala
case class Row(id: Int)
println(Row(1) == Row(1))
println(Row(1) eq Row(1))
```
::

<details>
<summary>Check your reasoning</summary>

Prints `true` then `false`. Case classes synthesize structural `equals` comparing constructor fields (`==`), whereas `eq` checks whether both references point to the exact same heap allocation.

</details>

## What `case class` Synthesizes for You

Writing `final case class User(id: Long, role: String)` gives you an immutable value type out of the box:

| Generated Member | What It Does Under the Hood |
| :--- | :--- |
| `val` fields | Every constructor parameter defaults to `public final` (`val`). |
| `equals` & `hashCode` | Structural field-by-field equality paired with `MurmurHash3.productHash`. |
| `copy(...)` | Shallow clone with default named arguments for immutable updates. |
| `apply` & `unapply` | Companion factory and allocation-free pattern-matching extractor. |
| `Product` metadata | `productElementNames`, `productIterator`, and clean `toString`. |

**❌ Naive — putting `var` inside a case class**

::code-wrapper{language="scala"}
```scala
case class Session(var ttl: Int)
val s = Session(60)
val active = Set(s)
s.ttl = 120
println(active.contains(s)) // -> false! hashCode changed after Set insertion
```
::

**✅ Pro — immutable fields evolved via `.copy()`**

::code-wrapper{language="scala"}
```scala
final case class SafeSession(id: String, ttl: Int):
  def extend(extra: Int): SafeSession = copy(ttl = ttl + extra)

val s1 = SafeSession("abc", 60)
val s2 = s1.extend(60) // s1 is untouched; s2 is SafeSession("abc", 120)
```
::

## Algebraic Data Types (Sum + Product Types)

An **ADT** combines **Product types** (a `case class` bundling field A *and* field B) with **Sum types** (a `sealed trait` or `enum` representing variant X *or* variant Y). Adding a new variant immediately triggers compile errors at every unhandled `match` across your codebase.

::code-wrapper{language="scala"}
```scala
enum Payment:
  case Card(last4: String, cents: Long)
  case Wire(iban: String, cents: Long)
  case Refunded

def feeCents(p: Payment): Long = p match
  case Payment.Card(_, c) => (c * 29) / 1000 + 30
  case Payment.Wire(_, _) => 500L
  case Payment.Refunded   => 0L
```
::

### Recursive ADTs & Stack Safety

Recursive data structures like JSON ASTs or expression trees map naturally onto ADTs. Keep in mind that non-tail-recursive tree walks consume one JVM stack frame per nesting level:

::code-wrapper{language="scala"}
```scala
enum Expr:
  case Num(v: Int)
  case Add(l: Expr, r: Expr)

def eval(e: Expr): Int = e match
  case Expr.Num(v)    => v
  case Expr.Add(l, r) => eval(l) + eval(r) // clean for shallow trees; trampoline if depth > 5,000
```
::

## Guards, `@` Bindings, and Sequence Patterns

Pattern matching can bind an entire matched sub-tree with `@`, test boolean conditions with `if` guards, and unpack sequences seamlessly.

::code-wrapper{language="scala"}
```scala
def describe(xs: List[Int]): String = xs match
  case Nil                     => "empty"
  case single :: Nil           => s"one item: $single"
  case all @ (a :: b :: _) if a == b => s"duplicate prefix in $all"
  case first :: second :: tail => s"starts $first, $second (${tail.size} more)"
```
::

Watch the difference between exact-length `List(...)` patterns and prefix `::` patterns:

**❌ Naive — `List(a, b)` only matches lists of length 2!**

::code-wrapper{language="scala"}
```scala
// Throws MatchError on 3 elements!
val pairSum = List(10, 20, 30) match
  case List(a, b) => a + b
```
::

**✅ Pro — `a :: b :: _` or `List(a, b, _*)` matches "at least 2"**

::code-wrapper{language="scala"}
```scala
val safeSum = List(10, 20, 30) match
  case a :: b :: _ => a + b
  case _           => 0
```
::

## Custom Extractors (`unapply`) & Regex Matching

Any object with an `unapply` method (including compiled regular expressions!) works directly inside a `case` pattern, letting you parse and validate raw strings in a single step:

::code-wrapper{language="scala"}
```scala
object PortNum:
  def unapply(raw: String): Option[Int] =
    raw.toIntOption.filter(p => p >= 1 && p <= 65535)

val endpoint = """([a-z0-9.-]+):(\d+)""".r

def parseHostPort(s: String): Option[(String, Int)] = s match
  case endpoint(host, PortNum(port)) => Some((host, port)) // nested regex + custom extractor!
  case _                             => None
```
::

## Nested Updates Without Boilerplate

Deeply nested `.copy(a = x.a.copy(...))` pyramids hurt readability. Flatten domain models around IDs where practical, encapsulate updates in domain methods, or reach for an optics library (`Monocle` `focus`) for 3+ levels:

::code-wrapper{language="scala"}
```scala
final case class Addr(city: String, zip: String)
final case class Org(name: String, hq: Addr):
  def relocate(newCity: String, newZip: String): Org =
    copy(hq = hq.copy(city = newCity, zip = newZip))
```
::

## 💡 Tips & Tricks

- **Performance**: Use `case object` (or parameterless `enum` cases) for empty variants — they allocate a single shared JVM instance for the lifetime of the process.
- **Performance**: In Scala 3, custom extractors can return a value type or custom class with `isEmpty`/`get` instead of `Option[(A, B)]` for **zero-allocation** hot-loop extraction.
- **Idiom**: Use `.collect { case Payment.Card(_, c) => c }` instead of `.filter(...).map(...)` to filter and narrow an ADT collection in one traversal without unsafe casts.
- **Clarity**: Return `Boolean` from `unapply(x: T): Boolean` when writing validation-only extractors (`case Even() =>`) that capture no sub-fields.

## ⚠️ Edge Cases & Gotchas

- **Safety — Wildcard `case _` silences exhaustiveness checks**: Appending `case _ =>` to a match over a `sealed trait` or `enum` blinds the compiler — new variants added months later will silently fall into the default branch.
- **Safety — JVM type erasure in generic matches**: `case m: List[String] =>` only checks `m.isInstanceOf[List[?]]` at runtime! A `List[Int]` will match that branch and blow up later with `ClassCastException`. Always match with wildcards (`case m: List[?] =>`).
- **Safety — Shallow `.copy()` with mutable payloads**: Calling `.copy()` on a case class holding an `Array[Byte]` or `mutable.Map` shares the exact same mutable reference between old and new instances.
- **Gotcha — Backticks for existing variables in patterns**: Lowercase names in `case expectedId =>` *create a new variable binding* that matches anything! Write ``case `expectedId` =>`` (with backticks) to compare against an existing variable in scope.

## 🔍 Spot the Bug

Why does `isTarget("guest")` return `true` when `adminRole` is `"admin"`, and how do you fix it?

::code-wrapper{language="scala"}
```scala
val adminRole = "admin"

def isTarget(input: String): Boolean = input match
  case adminRole => true
  case _         => false
```
::

<details>
<summary>Answer</summary>

In Scala pattern matching, any bare identifier starting with a **lowercase letter** introduces a **fresh pattern variable** that shadows outer variables and matches *every* value! The compiler even warns `"unreachable code"` on `case _ => false`.

**Fixes**:
1. Wrap the identifier in backticks so Scala treats it as a stable value lookup: ``case `adminRole` => true``.
2. Use an uppercase constant name (`val AdminRole = "admin"`), which Scala treats as a stable identifier automatically, or use a guard (`case r if r == adminRole => true`).

</details>
