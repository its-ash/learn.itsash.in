---
title: "08 — Type System: Variance, Bounds, Givens & Phantom Types"
description: "Variance constraints, type classes (given/using), higher-kinded types, phantom types for state machines, match types."
section: "Advanced"
tags: ["type", "system"]
---

# 08 — Type System: Variance, Bounds, Givens & Phantom Types

Scala 3's type system is a compile-time proof engine designed to turn runtime crashes and illegal domain states into red squiggles in your editor—with zero runtime cost. Beginners often view generic annotations like `[+T]`, `given`/`using`, and `opaque type` as academic syntax, while pros recognize them as crisp answers to concrete engineering problems: *"Can a `List[Dog]` safely substitute for a `List[Animal]`?"*, *"How do I add JSON serialization to types I don't own?"*, and *"How do I prevent mixing `UserId` and `OrderId` longs without boxing overhead?"* Under the hood, most of these guarantees erase completely before JVM bytecode runs.

**Practice goal** · Encode domain invariants, zero-cost ID wrappers, and ad-hoc polymorphism so illegal states fail at compile time.

## Quick prediction

What happens here, and why?

::code-wrapper{language="scala"}
```scala
val raw: String = null
println(Option(raw))
println(Some(raw))
```
::

<details>
<summary>Check your reasoning</summary>

`Option(null)` inspects its argument and returns `None`, whereas `Some(null)` blindly wraps `null` inside a `Some[String]`, planting a delayed `NullPointerException` for downstream `.map` callers. Always use `Option(x)` at nullable boundaries!

</details>

## Variance — Producers (`+T`), Consumers (`-T`), and Mutability (`T`)

If `Dog <: Animal` (`Dog` is a subtype of `Animal`), how does a container `Box[Dog]` relate to `Box[Animal]`?

| Declaration | Name | Subtyping Rule | Allowed Positions | Classic Example |
| :--- | :--- | :--- | :--- | :--- |
| `Box[+T]` | **Covariant** | `Box[Dog] <: Box[Animal]` | **Out** (return values, immutable reads) | `List[+A]`, `Option[+A]` |
| `Sink[-T]` | **Contravariant** | `Sink[Animal] <: Sink[Dog]` | **In** (method parameters / consumers) | `Ordering[-A]`, `A => R` (in `A`) |
| `Cell[T]` | **Invariant** | Unrelated | **Both** in and out (mutable read/write) | `Array[T]`, `mutable.Buffer[T]` |

Why does a function `Animal => String` substitute cleanly where `Dog => String` is expected? Because any handler capable of accepting *any* `Animal` can safely accept a `Dog` (contravariant input `-A`, covariant output `+R`):

::code-wrapper{language="scala"}
```scala
trait Animal { def name: String }
final case class Dog(name: String) extends Animal

val describeAnimal: Animal => String = a => a.name.toUpperCase
val describeDog: Dog => String = describeAnimal // Animal => String <: Dog => String
```
::

### The Lower-Bound Trick (`[U >: T]`)

How does an immutable covariant `List[+T]` offer a `prepend` method when method parameters are contravariant ("in") positions? By widening to a supertype `U >: T`:

::code-wrapper{language="scala"}
```scala
enum Chain[+T]:
  case Empty
  case Link(head: T, tail: Chain[T])
  def prepend[U >: T](elem: U): Chain[U] = Link(elem, this) // widens Dog + Cat -> Chain[Animal]!
```
::

## Type Classes with `given` and `using`

Inheritance requires modifying a class when you define it; **type classes** let you attach new capabilities (formatting, ordering, JSON codecs) retroactively to *any* type—including `Int`, `List`, or third-party classes—resolved statically at compile time.

::code-wrapper{language="scala"}
```scala
trait JsonEncoder[A]:
  extension (a: A) def toJson: String

object JsonEncoder: // companion scope is searched automatically — zero imports needed!
  given JsonEncoder[Int] with
    extension (n: Int) def toJson: String = n.toString

  given [A: JsonEncoder]: JsonEncoder[List[A]] with
    extension (xs: List[A]) def toJson: String = xs.map(_.toJson).mkString("[", ",", "]")

println(List(1, 2, 3).toJson) // -> "[1,2,3]" (compiler synthesizes JsonEncoder[List[Int]])
```
::

Note the context-bound shorthand `[A: JsonEncoder]`: it desugars to an implicit parameter `(using JsonEncoder[A])`, which you can inspect explicitly anytime via `summon[JsonEncoder[A]]`.

## Higher-Kinded Types (`F[_]`)

While `List[Int]` is a concrete type (`*`), `List` itself is a **type constructor** (`* -> *`) waiting for a type argument. Abstracting over `F[_]` lets you write pipeline logic once that works across `Option`, `Either`, `List`, or `Future`:

::code-wrapper{language="scala"}
```scala
trait Mappable[F[_]]:
  extension [A](fa: F[A]) def fmap[B](f: A => B): F[B]

given Mappable[Option] with
  extension [A](fa: Option[A]) def fmap[B](f: A => B): Option[B] = fa.map(f)

def shout[F[_]: Mappable](in: F[String]): F[String] = in.fmap(_.toUpperCase + "!")
println(shout(Some("scala"))) // -> Some("SCALA!")
```
::

## Opaque Types — Zero-Cost Domain Safety

Wrapping `Long` inside `case class UserId(value: Long)` allocates a 16-byte JVM object header unless carefully unboxed. Scala 3 `opaque type` gives you a distinct compile-time type that erases to a raw primitive `long` at runtime:

::code-wrapper{language="scala"}
```scala
object Ids:
  opaque type UserId  = Long
  opaque type OrderId = Long
  object UserId:
    def apply(v: Long): UserId = v
  object OrderId:
    def apply(v: Long): OrderId = v

import Ids.*
val u = UserId(42L)
val o = OrderId(42L)
// val bug: UserId = o // COMPILE ERROR: Found OrderId, Required UserId (both raw `long` on JVM!)
```
::

## Phantom Types — Compile-Time State Machines

A **phantom type** is a type parameter `[S]` that never appears in any runtime field—it exists purely to lock methods behind compile-time state proofs (`=:=` or `<:<`):

::code-wrapper{language="scala"}
```scala
sealed trait DoorState
trait Locked extends DoorState
trait Open   extends DoorState

final class Door[S <: DoorState] private ():
  def unlock(using S =:= Locked): Door[Open] = new Door[Open]
  def enter(using S =:= Open): String        = "Welcome inside!"

object Door:
  def locked: Door[Locked] = new Door[Locked]

// Door.locked.enter     // COMPILE ERROR: Cannot prove Locked =:= Open
val msg = Door.locked.unlock.enter // compiles, zero extra bytes on the heap!
```
::

## Match Types — Type-Level Computation

Scala 3 **match types** let the compiler compute a return type from an input type without reflection or macros:

::code-wrapper{language="scala"}
```scala
type Elem[X] = X match
  case String      => Char
  case Array[t]    => t
  case Iterable[t] => t

summon[Elem[List[Double]] =:= Double] // verified at compile time!
```
::

## 💡 Tips & Tricks

- **Performance**: Replace Scala 2 `extends AnyVal` wrappers with Scala 3 `opaque type` — `AnyVal` still boxes whenever stored in `Option[Id]` or `List[Id]`, whereas `opaque type` inside `Array[UserId]` can stay an unboxed `long[]` inside its defining scope.
- **Idiom**: Place default `given` instances inside the **companion object** of either the type class or the target domain type so callers never need wildcard `import MyImplicits.given` statements.
- **Debug**: Use `summon[A =:= B]` or `summon[A <:< B]` as zero-runtime-cost unit tests for your type signatures and match types.
- **Clarity**: Prefer Scala 3 union types (`Int | String`) for closed, ad-hoc error or config unions before reaching for heavy type-class machinery.

## ⚠️ Edge Cases & Gotchas

- **Safety — `Array[T]` is invariant for a reason**: Java made `String[]` a subtype of `Object[]`, causing runtime `ArrayStoreException`s. Scala makes `Array[T]` strictly invariant to catch bad writes at compile time.
- **Gotcha — `opaque type` inside `List` still boxes on the JVM**: The JVM generics model (`List<Object>`) boxes *all* primitives (`List[Long]` and `List[UserId]` alike). Opaque types save the *extra* wrapper-class allocation on top of `java.lang.Long`, and eliminate boxing entirely for direct parameters and return values.
- **Clarity — Ambiguous `given` resolution**: If two matching `given` instances have equal specificity in scope, Scala 3 refuses to guess. Pass one explicitly via `fn(x)(using customEncoder)` rather than playing import-ordering games.
- **Safety — Type erasure with `ClassTag`**: To allocate a generic `Array[T]` at runtime, require `(using scala.reflect.ClassTag[T])` so the compiler passes the runtime JVM component class.

## 🧠 Quick Quiz

Does this trait compile? If not, which exact position violates variance rules and how do you fix it?

::code-wrapper{language="scala"}
```scala
trait Cache[+V]:
  def get(key: String): Option[V]
  def put(key: String, value: V): Cache[V]
```
::

<details>
<summary>Answer</summary>

**It fails to compile!** `Cache[+V]` declares `V` as **covariant** (`+`), which means `V` may only appear in *output* (return) positions. In `def put(key: String, value: V)`, `value: V` sits in a *contravariant* parameter position (if `Cache[Dog]` were treated as a `Cache[Animal]`, a caller could call `.put("k", Cat())` on a dog cache!).

**Fixes**:
1. If `Cache` is **immutable** (returns an updated `Cache`), widen with a lower bound: `def put[U >: V](key: String, value: U): Cache[U]`.
2. If `Cache` is **mutable**, make it invariant: `trait Cache[V]`.

</details>
