---
title: "06 — Subqueries"
description: "Scalar, correlated, `EXISTS`/`IN`, semi/anti-joins."
section: "Intermediate"
tags: ["subqueries"]
---

# 06 — Subqueries

A subquery lets you ask a preliminary question inside a larger query — like looking up today's average order size before filtering for high-value checkouts. In real software, subqueries power everything from "customers who never bought product X" to "top 3 orders per account" without shuffling intermediate lists through application memory. Under the hood, a database architect classifies every subquery along two axes: its **return shape** (scalar, row, or table) and whether it is **uncorrelated** (evaluated once and cached as an `InitPlan`) or **correlated** (re-evaluated per outer row unless the planner decorrelates it into a hash semi-join or anti-join).

**Practice goal** · Exclude matched IDs safely even when the lookup column contains `NULL`.

## Quick prediction

What happens in PostgreSQL?

::code-wrapper{language="sql"}
```sql
SELECT 1 WHERE 1 NOT IN (2, NULL);
```
::

<details>
<summary>Check your reasoning</summary>

Returns **zero rows**. `1 NOT IN (2, NULL)` expands to `1 <> 2 AND 1 <> NULL`, which evaluates to `TRUE AND UNKNOWN` → `UNKNOWN`. Because `WHERE` only keeps `TRUE`, a single `NULL` in a `NOT IN` subquery silently wipes out the entire result set. Use `NOT EXISTS` instead.

</details>

## Subquery Classification — Two Axes

**Return shape** controls where a subquery is legal and which operators accept it:

| Shape | Rows | Columns | Valid Clauses | Operators |
|---|---|---|---|---|
| **Scalar** | `<= 1` | `1` | `SELECT`, `WHERE`, `HAVING`, `VALUES` | `=`, `<>`, `<`, `>`, arithmetic |
| **Row** | `<= 1` | `N` | `WHERE` (row constructor) | `=`, `<>`, `IN`, `IS DISTINCT FROM` |
| **Table** | `N` | `M` | `WHERE`, `FROM` (derived table), `JOIN LATERAL` | `IN`, `NOT IN`, `ANY`, `ALL`, `EXISTS` |

**Correlation** controls execution cost:

- **Uncorrelated**: References no outer columns. PostgreSQL executes it once (`InitPlan`) and caches the result.
- **Correlated**: References outer columns. Logically re-executes per outer row (`SubPlan`), though the planner often decorrelates `EXISTS` into fast hash semi/anti-joins.

## Scalar Subqueries — One Row, One Column

An uncorrelated scalar subquery runs once and acts like a runtime constant:

::code-wrapper{language="sql"}
```sql
SELECT id, amount, (SELECT AVG(amount) FROM orders) AS overall_avg
FROM orders
WHERE amount > (SELECT AVG(amount) FROM orders);
```
::

- **Zero rows returned**: Evaluates to `NULL` (not an error).
- **More than one row returned**: Fails at runtime with `ERROR: more than one row returned by a subquery used as an expression`.

### Correlated Scalar Subqueries in `SELECT`

Referencing an outer column forces per-row evaluation when the planner cannot decorrelate it:

::code-wrapper{language="sql"}
```sql
-- ❌ Naive: 1M customers = up to 1M separate index probes
SELECT c.name,
       (SELECT COUNT(*) FROM orders o WHERE o.customer_id = c.id) AS order_count
FROM customers c;
```
::

::code-wrapper{language="sql"}
```sql
-- ✅ Pro: Single pass over orders + hash join
SELECT c.name, COALESCE(o.order_count, 0) AS order_count
FROM customers c
LEFT JOIN (
  SELECT customer_id, COUNT(*) AS order_count FROM orders GROUP BY customer_id
) o ON o.customer_id = c.id;
```
::

Aggregating once in a derived table turns $O(N \times \text{lookup})$ repeated probes into a single sequential scan and hash aggregate, while `COALESCE` preserves `0` for customers without orders.

## Row Subqueries — One Row, Multiple Columns

Compare multiple columns atomically against a single-row subquery using a row constructor:

::code-wrapper{language="sql"}
```sql
SELECT id, customer_id, amount
FROM orders
WHERE (customer_id, amount) = (
  SELECT customer_id, amount FROM orders WHERE id = 1
);
```
::

Row equality `(a, b) = (x, y)` expands to `a = x AND b = y`. Under three-valued logic, any `NULL` field makes equality evaluate to `UNKNOWN`.

## Table Subqueries — `IN`, `EXISTS`, `ANY`, `ALL`

### The `NOT IN` NULL-Poisoning Trap

`NOT IN` is the single most common cause of mysterious zero-row bugs in production SQL:

::code-wrapper{language="sql"}
```sql
-- ❌ Naive: If ANY order has customer_id IS NULL (e.g. guest checkout), returns 0 rows!
SELECT id, name FROM customers
WHERE id NOT IN (SELECT customer_id FROM orders);
```
::

::code-wrapper{language="sql"}
```sql
-- ✅ Pro: NOT EXISTS executes a NULL-safe hash anti-join and short-circuits on match
SELECT c.id, c.name FROM customers c
WHERE NOT EXISTS (
  SELECT 1 FROM orders o WHERE o.customer_id = c.id
);
```
::

`NOT EXISTS` checks whether the correlated lookup returns an empty set (`TRUE`) or at least one row (`FALSE`). Unmatched `NULL` keys in `orders` never match `c.id`, so they never poison the outer filter.

### `EXISTS` vs `IN` Decision Matrix

| Scenario | Prefer `EXISTS` / `NOT EXISTS` | Prefer `IN` |
|---|---|---|
| Exclusion ("not in other table") | ✅ Mandatory (`NOT IN` poisons on `NULL`) | ❌ Never with subqueries |
| Short literal list `IN ('paid', 'shipped')` | — | ✅ Crisp and readable |
| Large target table with index | ✅ Short-circuits on first match | May hash/materialize full list |
| Checking existence across multiple columns | ✅ Natural `WHERE` predicates | Requires row constructors |

### `ANY` and `ALL` — Quantified Comparisons

`ANY` (`SOME`) succeeds if the comparison holds for **at least one** subquery row; `ALL` requires **every** row:

::code-wrapper{language="sql"}
```sql
-- Larger than customer 1's smallest order (equivalent to > MIN)
SELECT id, amount FROM orders
WHERE amount > ANY (SELECT amount FROM orders WHERE customer_id = 1);
```
::

::code-wrapper{language="sql"}
```sql
-- Larger than customer 1's biggest order (equivalent to > MAX)
SELECT id, amount FROM orders
WHERE amount > ALL (SELECT amount FROM orders WHERE customer_id = 1);
```
::

Watch empty subqueries: `amount > ALL (empty)` is **TRUE** (vacuously true!), whereas `amount > (SELECT MAX(...))` compares `amount > NULL`, returning **no rows**.

## Derived Tables (`FROM`) and `LATERAL` Joins

SQL forbids nested aggregates like `AVG(SUM(amount))`. Stage the inner aggregation in an aliased derived table inside `FROM`:

::code-wrapper{language="sql"}
```sql
SELECT city, AVG(customer_total) AS avg_customer_spend
FROM (
  SELECT c.city, c.id, SUM(o.amount) AS customer_total
  FROM customers c
  JOIN orders o ON o.customer_id = c.id
  GROUP BY c.city, c.id
) per_customer
GROUP BY city;
```
::

### `LATERAL` — Top-N Per Group via Index Lookup

Normally, tables in `FROM` cannot reference sibling tables to their left. `LATERAL` unlocks correlated joins so you can run a bounded `ORDER BY ... LIMIT N` lookup per outer row:

::code-wrapper{language="sql"}
```sql
SELECT c.name, top.id AS order_id, top.amount
FROM customers c
LEFT JOIN LATERAL (
  SELECT o.id, o.amount FROM orders o
  WHERE o.customer_id = c.id
  ORDER BY o.amount DESC, o.id DESC
  LIMIT 3
) top ON TRUE;
```
::

With a composite B-tree index on `orders (customer_id, amount DESC, id DESC)`, PostgreSQL performs one tiny 3-row index probe per customer instead of sorting the entire `orders` table.

## 💡 Tips & Tricks

- **Safety**: Ban `NOT IN (SELECT ...)` in code reviews. Always write `NOT EXISTS (SELECT 1 ...)` so a nullable column migration never silently zeroes out production reports.
- **Idiom**: Write `SELECT 1` inside `EXISTS (...)` to signal that projected values are discarded — only row presence matters.
- **Performance**: Prefer `LEFT JOIN LATERAL (... LIMIT N) ON TRUE` over `ROW_NUMBER()` window functions when `customers` is small or filtered and `orders` has a `(customer_id, sort_col DESC)` index.
- **Performance**: Inspect `EXPLAIN` output for `SubPlan` inside loops. An `InitPlan` runs once per query; a `SubPlan` runs once per outer row and signals an un-decorrelated performance cliff.
- **Clarity**: Prefer `> (SELECT MAX(x) ...)` over `> ALL (SELECT x ...)` unless you intentionally want an empty subquery to match every outer row.

## ⚠️ Edge Cases & Gotchas

- **NULL Poisoning**: `x NOT IN (1, 2, NULL)` evaluates to `UNKNOWN` for every `x` other than `1` or `2` (which are `FALSE`), returning zero rows.
- **Vacuous `ALL`**: `WHERE price > ALL (SELECT price FROM promos WHERE active)` returns **every product** when no promos are active!
- **Multi-Row Scalar Crash**: A scalar subquery (`WHERE x = (SELECT ...)`) passes QA with 1 test row and crashes in production the moment duplicate data returns 2 rows. Enforce uniqueness or add `ORDER BY ... LIMIT 1`.
- **Missing Derived-Table Alias**: PostgreSQL and MySQL require an alias on every `FROM (SELECT ...) alias` subquery (PostgreSQL 16+ made the alias optional, while MySQL still errors without it).
- **Accidental Outer Column Capture**: If you misspell a column inside `IN (SELECT customer_id FROM products)` and `products` lacks `customer_id` while the outer table has it, SQL silently resolves `customer_id` from the outer table — turning a broken query into an always-true correlated scan! Always qualify subquery columns (`p.customer_id`).

## 🔍 Spot the Bug

`orders` has columns `(id, customer_id, total)` and `archived_customers` has columns `(customer_id, archived_at)` — note it has `customer_id`, **not** `id`. Why does this query delete **every** order in the database instead of throwing a "column `id` does not exist" error?

::code-wrapper{language="sql"}
```sql
DELETE FROM orders
WHERE customer_id IN (
  SELECT id FROM archived_customers
);
```
::

<details>
<summary>Answer</summary>

Because `archived_customers` has no `id` column, SQL's lexical scoping rules search outward and resolve `id` to `orders.id`! The subquery silently becomes correlated: `SELECT orders.id FROM archived_customers`. As long as `archived_customers` has at least one row, it echoes back `orders.id`, so every row where `orders.customer_id = orders.id` (or in `id IN (SELECT id ...)`, literally **every single row**) matches and gets deleted.

**Fix**: Always table-qualify columns inside subqueries so typos fail at parse time:

::code-wrapper{language="sql"}
```sql
DELETE FROM orders o
WHERE EXISTS (
  SELECT 1 FROM archived_customers ac WHERE ac.customer_id = o.customer_id
);
```
::

</details>
