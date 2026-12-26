---
title: "10 — Testing: ScalaTest, ScalaCheck & Property-Based Testing"
description: "Fixtures, property-based testing with shrinking, mock-free design with fakes, tagged integration tests, async testing."
section: "Advanced"
tags: ["testing"]
---

# 10 — Testing: ScalaTest, ScalaCheck & Property-Based Testing

Because Scala's type system already eliminates huge classes of null, casting, and state-transition bugs at compile time, professional Scala test suites focus on **domain invariants, boundary edge cases, and real integration wiring** rather than boilerplate getter tests or brittle mock expectations. You will encounter two main test runners in the ecosystem—**MUnit** (lean, fast, zero-DSL modern favorite) and **ScalaTest** (ubiquitous enterprise standard)—often paired with **ScalaCheck** for property-based testing that generates hundreds of random edge-case inputs and shrinks any failure down to its smallest counterexample.

**Practice goal** · Write isolated deterministic tests, replace brittle mocks with in-memory fakes, and catch hidden edge cases with property-based shrinking.

## Quick prediction

What happens here, and why?

::code-wrapper{language="scala"}
```scala
val result = 0.0 / 0.0
assert(result == Double.NaN)
```
::

<details>
<summary>Check your reasoning</summary>

**The assertion fails!** Under IEEE-754 floating-point rules, `NaN != NaN` is always true (`Double.NaN == Double.NaN` evaluates to `false`). Always test `assert(result.isNaN)` (or `result.isNaN shouldBe true`).

</details>

## Choosing a Test Style — MUnit vs ScalaTest

Keep test syntax simple so failures point straight to business logic rather than DSL magic:

| Framework / Suite | Idiomatic Assertion | When Pros Choose It |
| :--- | :--- | :--- |
| **MUnit** (`munit.FunSuite`) | `assertEquals(obtained, expected)` | New Scala 3 projects; fast compile times & rich structural diffs |
| **ScalaTest** (`AnyFunSuite`) | `assert(a == b)` or `a shouldBe b` | Standard across existing enterprise & Spark/Akka codebases |
| **ScalaTest** (`AsyncFunSuite`) | Returns `Future[Assertion]` | Non-blocking `Future` pipelines without `Await.result` |

::code-wrapper{language="scala"}
```scala
class PricingSuite extends munit.FunSuite:
  test("applies percentage discount rounded down"):
    assertEquals(Pricing.discount(cents = 999L, pct = 10), 899L)

  test("rejects negative percentage"):
    intercept[IllegalArgumentException]:
      Pricing.discount(cents = 100L, pct = -5)
```
::

## Fixture Isolation — Loan Functions Over Shared `var`

ScalaTest and sbt run **different test suites in parallel by default**. Sharing mutable state across tests causes order-dependentisenbugs that pass locally and fail randomly in CI.

**❌ Naive — shared mutable `var` leaks state across test cases**

::code-wrapper{language="scala"}
```scala
class LeakySuite extends munit.FunSuite:
  var items = List.empty[String] // mutated across tests!
  test("add first"):
    items = items :+ "a"
    assertEquals(items.size, 1)
  test("starts empty"):
    assertEquals(items.size, 0) // FAILS whenever "add first" runs before it!
```
::

**✅ Pro — deterministic loan helper guarantees fresh state and `finally` cleanup**

::code-wrapper{language="scala"}
```scala
import java.nio.file.Files

def withTempDir[A](body: java.nio.file.Path => A): A =
  val dir = Files.createTempDirectory("spec-")
  try body(dir)
  finally Files.walk(dir).sorted(java.util.Comparator.reverseOrder()).forEach(Files.deleteIfExists)
```
::

## Mock-Free Testing — Prefer In-Memory Fakes Over Mocks

Mocking frameworks couple your tests to *how* methods are called internally rather than *what* state or result is produced. Define small trait boundaries and test against a 10-line in-memory **Fake**:

::code-wrapper{language="scala"}
```scala
trait LedgerRepo:
  def balance(acct: String): Long
  def credit(acct: String, cents: Long): Unit

final class FakeLedgerRepo extends LedgerRepo:
  private val mem = scala.collection.mutable.Map.empty[String, Long].withDefaultValue(0L)
  def balance(acct: String): Long = mem(acct)
  def credit(acct: String, cents: Long): Unit = mem(acct) += cents
```
::

Your service tests now execute real business branches in microseconds with zero reflection or bytecode instrumentation!

## Property-Based Testing & Shrinking with ScalaCheck

Example tests check the 3 inputs *you* thought of; **ScalaCheck** throws 100+ adversarial inputs (`0`, `Int.MinValue`, `""`, Unicode surrogates, duplicates) at invariants and **shrinks** failures to the minimal reproducer.

::code-wrapper{language="scala"}
```scala
import org.scalacheck.{Gen, Prop}

val codecRoundTrip = Prop.forAll(Gen.listOf(Gen.alphaNumStr)) { items =>
  val encoded = Csv.encodeRow(items)
  Csv.decodeRow(encoded) == items // holds for Nil, List(""), multi-item lists!
}
```
::

Beware writing **broken properties** or starving generators with `.filter`:

**❌ Naive — `.filter` discards 99% of samples and aborts after max discards**

::code-wrapper{language="scala"}
```scala
// Almost every random Int fails (n > 1000 && n % 2 == 0) -> Gave up after 500 discards!
val badEvenGen: Gen[Int] = Arbitrary.arbitrary[Int].filter(n => n > 1000 && n <= 2000 && n % 2 == 0)
```
::

**✅ Pro — construct valid values directly via `Gen.choose` and `.map`**

::code-wrapper{language="scala"}
```scala
// 100% hit rate, zero wasted discards, shrinks cleanly toward 1002!
val goodEvenGen: Gen[Int] = Gen.choose(501, 1000).map(_ * 2)
```
::

## Async Testing & Tagging Slow Integration Suites

Never call `Await.result` inside async test runners—return the `Future` directly so the runner manages timeouts and non-blocking execution contexts cleanly:

::code-wrapper{language="scala"}
```scala
import org.scalatest.Tag
import org.scalatest.funsuite.AsyncFunSuite

object DbTag extends Tag("integration")

class AccountAsyncSpec extends AsyncFunSuite:
  test("credits account asynchronously", DbTag):
    AccountClient.creditAsync("acc-1", 500L).map { updated =>
      assert(updated == 500L) // returns Future[Assertion] — no blocking Await!
    }
```
::

Run fast unit tests on every save and isolate Docker/Testcontainers runs in CI:

::code-wrapper{language="bash"}
```bash
sbt "~testOnly *Pricing* -- -l integration"   # watch unit tests, exclude integration tag
sbt "testOnly * -- -n integration"            # CI stage: run only integration tests
```
::

## 💡 Tips & Tricks

- **Clarity**: Use case class default-argument helpers (`def makeUser(role: String = "viewer", active: Boolean = true) = User(1L, role, active)`) as zero-boilerplate **test data builders** so each test specifies only the field relevant to its assertion.
- **Performance**: Share expensive Testcontainers (Postgres, Kafka) *once per suite* (or once per JVM run) and isolate individual tests by truncating tables or wrapping each test in a rolled-back transaction.
- **Safety**: Pair **round-trip properties** (`decode(encode(x)) == Right(x)`), **idempotence properties** (`normalize(normalize(x)) == normalize(x)`), and **oracle properties** (`fastAlgo(x) == simpleSlowAlgo(x)`) — these three patterns catch 90% of serialization and algorithm bugs without duplicating production code in tests.
- **Debug**: When a ScalaCheck test fails in CI, copy the printed seed (`-S <seed>`) to replay the exact failing input deterministically on your laptop.

## ⚠️ Edge Cases & Gotchas

- **Safety — ScalaTest `should equal` vs `shouldBe` with arrays**: On the JVM, `Array(1, 2) == Array(1, 2)` is `false` (reference equality!), whereas `Array(1, 2) shouldBe Array(1, 2)` in ScalaTest special-cases arrays and succeeds. Convert arrays to `.toSeq` or `.toVector` before asserting so behavior never surprises you across frameworks.
- **Gotcha — Unawaited `Future` inside a synchronous `AnyFunSuite`**: Returning a `Future` inside a regular synchronous `AnyFunSuite` (whose `test` body returns `Unit`) discards the `Future` completely — **the test passes green even when the `Future` fails 5 ms later!** Always extend `AsyncFunSuite` (or MUnit's native `Future` support).
- **Performance — Floating-point equality assertions**: `0.1 + 0.2 == 0.3` is `false` (`0.30000000000000004`). Always assert with an explicit tolerance (`assert(math.abs(actual - 0.3) < 1e-9)` or ScalaTest `0.3 +- 1e-9`).

## 🔍 Spot the Bug

Why does this test **always pass** in CI even when `AuthService.verifyToken("bad")` returns a failed `Future`?

::code-wrapper{language="scala"}
```scala
import org.scalatest.funsuite.AnyFunSuite
import scala.concurrent.ExecutionContext.Implicits.global

class AuthSpec extends AnyFunSuite:
  test("invalid token fails verification"):
    AuthService.verifyToken("bad").map { ok =>
      assert(!ok)
    }
```
::

<details>
<summary>Answer</summary>

`AnyFunSuite.test` expects a synchronous body returning `Assertion` or `Unit`. Because Scala automatically discards non-`Unit` expressions when `Unit` is expected (value discarding), `AuthService.verifyToken("bad").map(...)` spawns a background `Future`, returns `()` immediately, and marks the test **PASSED** before the `Future` even finishes—silently dropping any failure!

**Fixes**:
1. Change `AnyFunSuite` to **`AsyncFunSuite`** (where `test` expects `Future[Assertion]` and fails the test if the `Future` fails or `assert` throws).
2. Enable `-Wvalue-discard` in `scalacOptions` so the compiler flags accidentally discarded `Future`s across both main and test sources!

</details>
