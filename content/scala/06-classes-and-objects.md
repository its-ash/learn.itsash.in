---
title: "06 — Classes, Traits & the Object Model"
description: "Trait linearization, self types, `open`/`sealed`, universal equality, companion objects, path-dependent types."
section: "Intermediate"
tags: ["classes", "objects"]
---

# 06 — Classes, Traits & the Object Model

Scala unifies classes, singletons, and composable mixins into a clean object model that compiles down to standard JVM classes and interfaces. Instead of fragile deep inheritance trees, Scala 3 steers you toward closed-by-default classes, stackable traits with deterministic linearization, and companion objects that guard construction invariants. Under the hood, a `class` becomes a JVM class, an `object` becomes a lazy singleton instance (`MODULE$`), and traits compile to JVM interfaces with default methods or synthetic backing fields.

**Practice goal** · Keep two carts independent of each other while controlling how state is constructed and shared.

## Quick prediction

What happens here, and why?

::code-wrapper{language="scala"}
```scala
class Cart:
  val items = scala.collection.mutable.ArrayBuffer.empty[Int]
```
::

<details>
<summary>Check your reasoning</summary>

Each `Cart()` call allocates a fresh `ArrayBuffer` per instance. Had you declared `object Cart` instead of `class Cart`, every caller in the JVM would mutate the exact same shared singleton buffer.

</details>

## Primary Constructors & Field Visibility

In Scala 3, the class header *is* the primary constructor, and the class body *is* the constructor body. How you prefix each parameter controls whether the compiler emits a JVM field and getter:

| Parameter Syntax | JVM Field? | Public Getter / Setter? | Best For |
| :--- | :--- | :--- | :--- |
| `host: String` (bare) | Only if captured by a method | None (`private[this]`) | Temporary init inputs (`config`) |
| `val host: String` | Yes (`final`) | Public getter | Immutable properties |
| `var count: Long` | Yes | Public getter + setter | Avoid — keep `private var` internally |

::code-wrapper{language="scala"}
```scala
final class Server(val host: String, val port: Int, timeoutMs: Int):
  require(port > 0 && port <= 65535, s"invalid port: $port")
  private val startedAt = System.nanoTime()

  def uptimeMs: Long = (System.nanoTime() - startedAt) / 1_000_000
  def isSlow(elapsedMs: Int): Boolean = elapsedMs > timeoutMs // captures timeoutMs privately

val srv = Server("api.example.com", 443, 2000) // Scala 3 universal apply — no `new` needed!
```
::

## Traits & Linearization — Resolving the Diamond

Scala traits can hold concrete methods and state. When you mix in multiple traits, Scala flattens the hierarchy right-to-left (removing duplicates while keeping the rightmost ancestor) so `super` forms a clean, stackable pipeline rather than an ambiguous diamond.

For `class App extends Logger with Timestamped with JsonFormatted`, the dispatch chain is `App → JsonFormatted → Timestamped → Logger → AnyRef → Any`:

::code-wrapper{language="scala"}
```scala
trait Logger:
  def log(msg: String): String = msg

trait Timestamped extends Logger:
  override def log(msg: String): String = super.log(s"t=100|$msg")

trait JsonFormatted extends Logger:
  override def log(msg: String): String = super.log(s"""{"m":"$msg"}""")

class App extends Logger with Timestamped with JsonFormatted
println(App().log("boot")) // -> t=100|{"m":"boot"} (rightmost trait runs first!)
```
::

Watch out for **trait `val` initialization order**: base traits initialize *before* subclasses, so reading an overridden `val` eagerly yields `0` or `null`.

**❌ Naive — eager `val` reads uninitialized subclass field**

::code-wrapper{language="scala"}
```scala
trait Base:
  val factor: Int
  val scaled: Int = factor * 10 // factor is still 0 during Base.<init>!

class Worker extends Base:
  val factor: Int = 5
println(Worker().scaled) // -> 0 (wat!)
```
::

**✅ Pro — trait parameters (Scala 3) or `lazy val` / `def`**

::code-wrapper{language="scala"}
```scala
trait SafeBase(val factor: Int): // evaluated BEFORE SafeBase body runs
  val scaled: Int = factor * 10

class SafeWorker extends SafeBase(5)
println(SafeWorker().scaled) // -> 50
```
::

## Self Types — Dependencies Without `IS-A`

A self type (`this: Req =>`) declares *"any class mixing me in must also mix in `Req`"* without exposing `Req` in your public supertypes.

::code-wrapper{language="scala"}
```scala
trait Clock:
  def now(): Long

trait AuditService:
  this: Clock => // requires Clock at mixin site, but AuditService is NOT a subtype of Clock
  def stamp(action: String): String = s"${now()}:$action"

final class SystemAudit extends AuditService with Clock:
  def now(): Long = 1_700_000_000L
```
::

## `open`, `final`, and `sealed` — Controlling Subtyping

Scala 3 flips Java's dangerous open-by-default inheritance rule: regular classes cannot be extended in other files unless you opt in with `open`.

- **`final class`**: No subclasses anywhere; lets the JVM JIT devirtualize calls.
- **`open class`**: Explicitly designed and documented for external extension.
- **`sealed trait` / `enum`**: All subtypes live in **this exact file**, giving the compiler complete exhaustiveness checks.

::code-wrapper{language="scala"}
```scala
open class BaseRepo(val table: String):
  def queryById(id: Long): String = s"SELECT * FROM $table WHERE id = $id"

enum Result[+T]: // Scala 3 shorthand for sealed trait + case classes
  case Ok(value: T)
  case Err(reason: String)
```
::

## Universal Equality, `hashCode` & `derives CanEqual`

In Scala, `==` delegates to null-safe value equality (`equals`), while `eq` checks JVM reference identity. If you write a non-case class with custom equality, **always** match `hashCode` to `equals`, and opt into Scala 3 `CanEqual` (`strictEquality`) so comparing unrelated types fails at compile time.

::code-wrapper{language="scala"}
```scala
import scala.language.strictEquality

final class Cents(val amount: Long) derives CanEqual:
  override def equals(other: Any): Boolean = other match
    case that: Cents => this.amount == that.amount
    case _           => false
  override def hashCode(): Int = amount.hashCode()

// Cents(50) == "50" // COMPILE ERROR with strictEquality! Caught before runtime.
```
::

## Companion Objects & Smart Constructors

A `class` and an `object` sharing the same name in the same file are **companions** — they can access each other's `private` members. Marking the primary constructor `private` forces all callers through a validated factory method.

::code-wrapper{language="scala"}
```scala
final class Port private (val number: Int)

object Port:
  def fromInt(n: Int): Either[String, Port] =
    if n >= 1 && n <= 65535 then Right(new Port(n))
    else Left(s"Port out of range: $n")

// new Port(-1) // COMPILE ERROR: constructor Port cannot be accessed
val apiPort = Port.fromInt(8080) // -> Right(Port)
```
::

## Abstract Type Members & Path-Dependent Types

When a trait declares `type Handle`, every concrete *instance* carries its own distinct type `db.Handle`. The compiler rejects mixing handles across instances!

::code-wrapper{language="scala"}
```scala
trait KeyStore:
  type Key
  def issue(id: String): Key
  def verify(k: Key): Boolean

class InMemoryStore extends KeyStore:
  type Key = String
  def issue(id: String): Key = s"key:$id"
  def verify(k: Key): Boolean = k.startsWith("key:")

val s1, s2 = InMemoryStore()
def check(store: KeyStore)(k: store.Key): Boolean = store.verify(k)
// check(s1)(s2.issue("a")) // if typed as KeyStore, s2.Key != s1.Key!
```
::

## 💡 Tips & Tricks

- **Performance**: Mark leaf classes `final class` so the HotSpot C2 compiler can inline method calls without polymorphic vtable checks.
- **Idiom**: Prefer Scala 3 `enum` over boilerplate `sealed trait` + `case class` hierarchies whenever variants share the same return type structure.
- **Safety**: Enable `-language:strictEquality` (or `import scala.language.strictEquality`) in new builds so accidental `Option[Int] == Int` comparisons never silently return `false`.
- **Clarity**: Use Scala 3 **trait parameters** (`trait Configurable(val env: String)`) instead of abstract `val` members to eliminate null/zero initialization traps.

## ⚠️ Edge Cases & Gotchas

- **Safety — Mutating fields inside a `HashSet` or `Map` key**: If `equals`/`hashCode` read a `var`, mutating that `var` after inserting the instance into a `Set` orphans it in the wrong hash bucket (`set.contains(obj)` returns `false`!).
- **Operations — Lazy `object` initialization deadlocks**: A Scala `object` initializes lazily on first access under a JVM class-init lock (`<clinit>`). Two objects referencing each other across threads during startup can permanently deadlock the JVM.
- **Idiom — `private` Constructor + Universal Apply**: In Scala 3, `final class Port private (val n: Int)` also makes the compiler-synthesized `Port.apply` private, so external callers cannot bypass your `Port.fromInt` smart constructor.

## 🔍 Spot the Bug

Why does `BearerAuth().header` evaluate to `"Bearer null"`, and what is the cleanest 1-line Scala 3 fix?

::code-wrapper{language="scala"}
```scala
trait AuthHeader:
  val token: String
  val header: String = s"Bearer $token"

final class BearerAuth extends AuthHeader:
  val token: String = "secret-xyz"
```
::

<details>
<summary>Answer</summary>

During `new BearerAuth()`, JVM initialization runs top-down in linearization order: `AuthHeader` initializes first, evaluating `s"Bearer $token"` while `BearerAuth.token` is still uninitialized (`null` on the JVM).

**Fixes** (pick one):
1. Pass a **Scala 3 trait parameter**: `trait AuthHeader(val token: String)` and `extends AuthHeader("secret-xyz")`.
2. Change `val header` in `AuthHeader` to `def header: String` (zero memory footprint, always reads live `token`) or `lazy val header: String` (computed once on first read).

</details>
