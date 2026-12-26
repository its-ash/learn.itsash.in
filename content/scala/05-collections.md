---
title: "05 — Collections: Persistent Data Structures & Fusion"
description: "Vector RRB-trees, structural sharing, lazy views, fusion, performance characteristics, streaming patterns."
section: "Foundations"
tags: ["collections"]
---

# 05 — Collections: Persistent Data Structures & Fusion

Beginners hearing "immutable collections" often worry that adding one element copies a million-element list in memory. Scala solves this with **persistent data structures and structural sharing**: updating an immutable `Vector` or `Map` copies only a tiny root-to-leaf tree path (3–5 small nodes) while safely sharing 99.9% of existing memory across threads without locks. Pairing the right collection layout with lazy `.view` or `Iterator` fusion gives you functional safety at near-mutable throughput.

**Practice goal** · Pick the optimal collection for your access pattern and fuse multi-step pipelines so large workloads run in a single pass.

## Quick prediction

What happens here, and why?

::code-wrapper{language="scala"}
```scala
println(List(1, 1, 2).toSet.size)
```
::

<details>
<summary>Check your reasoning</summary>

Prints `2`. Converting to a `Set` deduplicates elements via structural `hashCode` and `equals`, discarding multiplicity. If you need counts before deduplicating, aggregate first with `.groupMapReduce(identity)(_ => 1)(_ + _)`.

</details>

## Persistent Data Structures & Structural Sharing

By default (`scala.collection.immutable`), "modifying" a collection returns a new collection header sharing unmodified nodes with the original:

- **`List[A]`**: Singly-linked cons (`::`) cells. Prepending (`x :: xs`) and taking `head`/`tail` are exact **O(1)** (1 new cell pointing to `xs`). Random indexing `xs(i)` and appending `xs :+ x` walk the whole chain in **O(n)**.
- **`Vector[A]`**: 32-way Relaxed Radix Balanced (RRB) tree where leaves hold 32-element arrays. Random access, append, prepend, and `updated(i, v)` all take **O(log₃₂ n)** ("effectively O(1)"—at most 4 hops for 1,000,000 items!).
- **`Map[K, V]` / `Set[A]`**: Compressed 32-way Hash Array Mapped Trie (CHAMP tree), giving **O(log₃₂ n)** lookup, insertion, and removal with compact cache locality.

::code-wrapper{language="scala"}
```scala
val v1 = Vector(10, 20, 30)
val v2 = v1.updated(1, 99) :+ 40          // Shares unmodified nodes; v1 stays Vector(10, 20, 30)

val m1 = Map("api" -> 1, "db" -> 2)
val m2 = m1.updatedWith("api")(_.map(_ + 1)) // Map("api" -> 2, "db" -> 2)
```
::

## Complexity Cheat Sheet

| Collection | Index `c(i)` | Head / Tail | Prepend `+:` | Append `:+` | Update | Best Default For |
|---|---|---|---|---|---|---|
| `Vector` | eC (~O(1)) | eC | eC | eC | eC | General-purpose immutable sequences |
| `List` | O(n) | **O(1)** | **O(1)** | O(n) | O(n) | Recursive `head :: tail` pattern matching |
| `HashMap` / `Set` | eC (by key) | — | — | eC (`+`) | eC | Key-value lookups & membership tests |
| `ArrayBuffer` *(mut)* | **O(1)** | O(1) / O(n) | O(n) | **O(1)** amort | **O(1)** | Local mutable builders inside a method |
| `ArrayDeque` *(mut)* | **O(1)** | **O(1)** | **O(1)** amort | **O(1)** amort | **O(1)** | Local FIFO queues & sliding windows |
| `Array` *(mut)* | **O(1)** | O(1) / O(n) | — | — | **O(1)** | Unboxed primitive (`Int`, `Double`) math |

*(eC = effectively constant **O(log₃₂ n)**, ≤ 5 pointer hops up to 33 million items.)*

### Trap: Appending to `List` in a Loop (`O(n²)`)

Appending (`:+`) to a singly-linked `List` copies every preceding cons cell on every step, turning a 50,000-element loop into 1.25 billion pointer copies:

::code-wrapper{language="scala"}
```scala
// ❌ Naive: list :+ i is O(n) per step -> O(n^2) total catastrophe!
def buildSlow(n: Int): List[Int] =
  (1 to n).foldLeft(List.empty[Int])((acc, i) => acc :+ i)

// ✅ Pro: Vector.newBuilder (or List prepend + .reverse) runs in strict O(n)
def buildFast(n: Int): Vector[Int] =
  val b = Vector.newBuilder[Int]; b.sizeHint(n)
  var i = 1; while i <= n do { b += i; i += 1 }
  b.result()
```
::

## Lazy `.view` & `Iterator` Fusion

Strict collection calls (`xs.map(f).filter(p).take(k)`) materialize a brand-new full collection after **every single step**. Calling `.view` switches to a lazy pipeline that fuses transformations element-by-element and stops immediately once `.take(k)` is satisfied:

::code-wrapper{language="scala"}
```scala
// ❌ Naive: allocates two 1,000,000-element Vectors just to keep 5 items!
val wasteful = (1 to 1_000_000).toVector.map(_ * 3).filter(_ % 2 == 0).take(5)

// ✅ Pro: .view fuses steps lazily; inspects only 10 numbers and allocates ONE 5-item Vector!
val fused = (1 to 1_000_000).view.map(_ * 3).filter(_ % 2 == 0).take(5).toVector
```
::

For multi-gigabyte files or network streams, use `Iterator` wrapped in `Using.resource` so lines stream in **O(1) memory** and file descriptors always close:

::code-wrapper{language="scala"}
```scala
import scala.io.Source
import scala.util.Using

def countErrors(path: String): Int =
  Using.resource(Source.fromFile(path)): src =>
    src.getLines().count(_.contains("ERROR")) // Lazy Iterator: holds 1 line in RAM at a time
```
::

## Single-Pass Grouping & Partitioning

Scala's standard library includes fused combinators (`groupMap`, `groupMapReduce`, `partitionMap`) that eliminate multi-pass intermediate maps:

::code-wrapper{language="scala"}
```scala
case class Order(user: String, cents: Long)
val orders = List(Order("u1", 500), Order("u2", -10), Order("u1", 300))

// ❌ Naive: 2 passes + allocates intermediate List[Order] per user
val slowTotals = orders.groupBy(_.user).view.mapValues(_.map(_.cents).sum).toMap

// ✅ Pro: single pass, accumulates totals directly in place!
val totals: Map[String, Long] = orders.groupMapReduce(_.user)(_.cents)(_ + _)
```
::

Use `partitionMap` to validate and split successes from errors in a single traversal:

::code-wrapper{language="scala"}
```scala
val (errors, valid) = orders.partitionMap: o =>
  Either.cond(o.cents > 0, o, s"Bad order for ${o.user}")
```
::

## Local Mutability with Immutable Boundaries

Pro Scala engineers are pragmatic: mutating a local `ArrayBuffer` or `mutable.HashMap` *inside* a pure function is completely thread-safe and ultra-fast, provided you freeze it before returning:

::code-wrapper{language="scala"}
```scala
def dedupPreserveOrder[A](xs: Iterable[A]): Vector[A] =
  val seen = scala.collection.mutable.HashSet.empty[A]
  val out  = Vector.newBuilder[A]
  for x <- xs if seen.add(x) do out += x
  out.result()                            // Callers receive an immutable Vector!
```
::

## 💡 Tips & Tricks

- **Performance**: Default to `Vector` for indexed sequences and reserve `List` specifically for stack-like prepend (`::`) and recursive `case h :: t =>` destructuring.
- **Safety**: Never call `xs.head`, `xs.last`, `xs.reduce`, or `map(key)` on untrusted runtime data—they throw `NoSuchElementException` / `UnsupportedOperationException` when empty. Use `headOption`, `lastOption`, `reduceOption`, and `map.get(key)`.
- **Performance**: Prefer `xs.nonEmpty` or `xs.lengthCompare(10) > 0` over `xs.size > 10` on `List` or `LazyList`—`.size` walks the entire linked list (`O(n)`), whereas `lengthCompare(10)` stops after 11 nodes!
- **Idiom**: Always prefer `foldLeft` over `foldRight` on strict sequences—`foldLeft` runs in a tight constant-stack loop, whereas non-specialized `foldRight` can recurse across stack frames.

## ⚠️ Edge Cases & Gotchas

- **Trap**: `Iterator` is **single-use and stateful**! Calling a terminal operation like `.size`, `.count(...)`, or `.foreach(...)` consumes the `Iterator`, leaving subsequent `.map` or `.toList` calls silently empty:

::code-wrapper{language="scala"}
```scala
val it = Iterator(1, 2, 3)
val count = it.size                       // 3 — drains the iterator!
val items = it.toList                     // Nil (empty!)
```
::

- **Trap**: `.view` and `.view.mapValues` are **not memoized**—every time you iterate or look up keys on an unforced view, the transformation function runs all over again! Always materialize the end of a view pipeline with `.toVector` or `.toMap`.
- **Safety**: Passing a mutable object (or `Array[Byte]`) as a `Map` key or `Set` element corrupts hash lookups—`Array` uses reference identity (`Object.hashCode`), so `Set(Array(1)).contains(Array(1))` is **`false`**! Wrap byte arrays in `Vector[Byte]` or an immutable `ByteString`.
- **Memory**: `LazyList` memoizes every computed element reachable from a head reference. Holding a `val all = LazyList.from(1)` variable while traversing millions of items pins the entire stream in heap memory (`OutOfMemoryError`). Use `def` or `Iterator` when you don't need memoization.

## 🔍 Spot the Bug

Why does `processBatch` return an empty `List()` in production even when the input stream contains thousands of valid user IDs?

::code-wrapper{language="scala"}
```scala
def processBatch(lines: Iterator[String]): List[Long] =
  val valid = lines.flatMap(_.trim.toLongOption)
  println(s"Processing ${valid.size} valid IDs")
  valid.toList
```
::

<details>
<summary>Answer</summary>

`valid` is an `Iterator[Long]`, which can only be traversed **once**. Calling `valid.size` inside `println` consumes the entire iterator to count its elements, leaving `valid` completely exhausted so `valid.toList` always returns `Nil`!

Materialize the collection first (`val valid = lines.flatMap(_.trim.toLongOption).toList`) if it fits in memory, or count elements inside a single `foldLeft` pass while streaming.

</details>
