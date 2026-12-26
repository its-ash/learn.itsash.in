---
title: "07 — Common Table Expressions (CTEs)"
description: "`WITH`, readability, chaining, materialization hints."
section: "Intermediate"
tags: ["common", "table", "expressions"]
---

# 07 — Common Table Expressions (CTEs)

Deeply nested subqueries read inside-out, forcing your brain to jump to the bottom of a query just to see where the data starts. A Common Table Expression (`WITH`) flips SQL right-side up into a clean, top-to-bottom pipeline of named stages — and in PostgreSQL, even lets you chain `INSERT`, `UPDATE`, and `DELETE` into a single atomic statement. Under the hood, PostgreSQL 12+ treats single-reference non-recursive CTEs like zero-cost macros (inlining predicates directly into base indexes) while giving you explicit `MATERIALIZED` control when an expensive intermediate result should be computed once and cached in memory.

**Practice goal** · Reuse a computed intermediate dataset multiple times and chain atomic data modifications safely.

## Quick prediction

What happens in PostgreSQL?

::code-wrapper{language="sql"}
```sql
WITH x AS (SELECT 1 AS n)
SELECT a.n + b.n FROM x a CROSS JOIN x b;
```
::

<details>
<summary>Check your reasoning</summary>

Returns **`2`**. A CTE can be referenced multiple times within the single SQL statement that defines it, unlike an inline `FROM (...)` derived table. Once the semicolon ends the statement, `x` ceases to exist.

</details>

## Turning Inside-Out Subqueries into Flat Pipelines

Compare three levels of nested subqueries against a flat CTE pipeline:

::code-wrapper{language="sql"}
```sql
-- ❌ Naive: Inside-out nesting — hard to read and impossible to reuse per_customer
SELECT city, AVG(customer_total) AS avg_spend
FROM (
  SELECT c.city, c.id, SUM(o.amount) AS customer_total
  FROM (SELECT id, city FROM customers WHERE status = 'active') c
  JOIN orders o ON o.customer_id = c.id
  GROUP BY c.city, c.id
) per_customer
GROUP BY city;
```
::

::code-wrapper{language="sql"}
```sql
-- ✅ Pro: Top-to-bottom pipeline where each stage reads the previous one
WITH active_customers AS (
  SELECT id, city FROM customers WHERE status = 'active'
),
customer_totals AS (
  SELECT c.city, c.id, SUM(o.amount) AS customer_total
  FROM active_customers c
  JOIN orders o ON o.customer_id = c.id
  GROUP BY c.city, c.id
)
SELECT city, AVG(customer_total) AS avg_spend
FROM customer_totals
GROUP BY city;
```
::

Later CTEs can reference any CTE defined **above** them (separated by commas, using only a single `WITH` keyword at the top). To debug stage 2, simply swap the final `SELECT` for `SELECT * FROM customer_totals LIMIT 10;`.

## Reusing a CTE Multiple Times

Unlike a derived table, a CTE can be queried several times in the same statement — ideal for comparing individual rows against summary statistics:

::code-wrapper{language="sql"}
```sql
WITH totals AS (
  SELECT customer_id, SUM(amount) AS total
  FROM orders
  GROUP BY customer_id
)
SELECT t.customer_id,
       t.total,
       t.total - (SELECT AVG(total) FROM totals) AS diff_from_mean
FROM totals t
ORDER BY t.total DESC;
```
::

When a non-recursive CTE is referenced **more than once**, PostgreSQL materializes it automatically if it contains side effects or expensive volatile work, or folds/evaluates it based on cost.

## `MATERIALIZED` vs `NOT MATERIALIZED` (PostgreSQL 12+)

Before PostgreSQL 12, every CTE acted as an **optimization fence** (always materialized into a scratch buffer, blocking index predicate pushdown). Today, PostgreSQL inlines single-use CTEs by default, and gives you explicit override keywords:

| Mode | Planner Behavior | Best Used When |
|---|---|---|
| Default (PG 12+) | Inlined if referenced once; planner decides if referenced 2+ times | 95% of everyday queries |
| `AS MATERIALIZED` | Computed once into a tuple store (`work_mem` / disk); blocks pushdown | Heavy CPU/regex/JSON parsing referenced multiple times |
| `AS NOT MATERIALIZED` | Forced inline expansion into each caller so outer `WHERE` hits indexes | Multi-referenced CTE where each caller filters a tiny indexed slice |

::code-wrapper{language="sql"}
```sql
-- ❌ Naive: MATERIALIZED blocks WHERE customer_id = 42 from using orders' index!
WITH all_orders AS MATERIALIZED (
  SELECT id, customer_id, amount FROM orders
)
SELECT * FROM all_orders WHERE customer_id = 42;
```
::

::code-wrapper{language="sql"}
```sql
-- ✅ Pro: Force single evaluation ONLY when an expensive function is reused
WITH parsed AS MATERIALIZED (
  SELECT id, expensive_json_extract(payload) AS meta
  FROM webhook_events
  WHERE received_at >= CURRENT_DATE
)
SELECT p1.id, p2.id
FROM parsed p1 JOIN parsed p2 ON p1.meta = p2.meta AND p1.id < p2.id;
```
::

## Data-Modifying CTEs (`INSERT` / `UPDATE` / `DELETE` + `RETURNING`)

PostgreSQL allows DML statements inside `WITH`, piping affected rows straight into downstream steps via `RETURNING` inside one atomic transaction:

### Atomic Archive-and-Delete ("Move Rows")

::code-wrapper{language="sql"}
```sql
WITH moved AS (
  DELETE FROM orders
  WHERE ordered_on < '2024-01-01'
  RETURNING *
)
INSERT INTO orders_archive
SELECT * FROM moved;
```
::

If the `INSERT` fails a constraint, the `DELETE` rolls back automatically — zero chance of lost or duplicated rows.

### Parent + Child Insert Without Round-Trips

::code-wrapper{language="sql"}
```sql
WITH new_customer AS (
  INSERT INTO customers (name, email)
  VALUES ('Alice', 'alice@example.com')
  RETURNING id
)
INSERT INTO orders (customer_id, amount, ordered_on)
SELECT id, 100.00, CURRENT_DATE FROM new_customer;
```
::

### Deduplicate & Upsert Pipeline

Chain a window-function dedup stage directly into an `ON CONFLICT` upsert:

::code-wrapper{language="sql"}
```sql
WITH ranked AS (
  SELECT event_id, customer_id, amount,
         ROW_NUMBER() OVER (PARTITION BY event_id ORDER BY event_ts DESC) AS rn
  FROM raw_events_staging
  WHERE customer_id IS NOT NULL AND amount > 0
)
INSERT INTO fact_orders (event_id, customer_id, amount)
SELECT event_id, customer_id, amount FROM ranked WHERE rn = 1
ON CONFLICT (event_id) DO UPDATE SET amount = EXCLUDED.amount;
```
::

## CTEs vs Derived Tables vs Temp Tables

| Feature | CTE (`WITH`) | Derived Table (`FROM (...)`) | `TEMP TABLE` |
|---|---|---|---|
| Scope | Single SQL statement | Single `FROM` clause | Current DB session / transaction |
| Multiple references | ✅ Yes | ❌ No | ✅ Yes (across statements) |
| Custom indexes & stats | ❌ No | ❌ No | ✅ `CREATE INDEX` + `ANALYZE` |
| Recursion | ✅ `WITH RECURSIVE` | ❌ No | ❌ Procedural loops only |
| Atomic DML piping | ✅ PostgreSQL `RETURNING` | ❌ No | ❌ Separate statements |

## 💡 Tips & Tricks

- **Clarity**: Name CTEs after **what the data represents** (`active_subscribers`, `deduped_events`, `monthly_mrr`), never `cte1`, `tmp`, or `data`.
- **Debug**: Build complex reports stage by stage — end with `SELECT * FROM stage_2 LIMIT 20` to verify row counts before writing `stage_3`.
- **Performance**: When a massive intermediate result is reused across 3+ joins and spills `work_mem`, promote the CTE to a `CREATE TEMP TABLE ... ON COMMIT DROP`, index its join key, and run `ANALYZE`.
- **Safety**: Never name a CTE the exact same name as a real table (`WITH orders AS (...)`) — the CTE shadows the real table for the rest of the statement and confuses reviewers.
- **Portability**: `WITH` works in PostgreSQL, MySQL 8.0+, SQLite 3.8.3+, SQL Server, and Oracle, whereas `MATERIALIZED` hints and data-modifying CTEs (`WITH d AS (DELETE ... RETURNING *)`) are PostgreSQL superpowers.

## ⚠️ Edge Cases & Gotchas

- **Snapshot Isolation Inside Data-Modifying CTEs**: All CTEs in a single `WITH` statement share the **exact same pre-statement snapshot**. A second CTE reading `SELECT * FROM customers` will **not** see rows just inserted by an earlier CTE in the same `WITH` — you *must* read from the earlier CTE's `RETURNING` alias!
- **Unreferenced Data-Modifying CTEs Still Execute**: In PostgreSQL, every `INSERT`/`UPDATE`/`DELETE` CTE inside `WITH` is guaranteed to run to completion even if the outer `SELECT` never queries it (or has `LIMIT 1`).
- **Execution Order of Multiple DML CTEs**: Sibling DML CTEs modifying the *same* row in one `WITH` block execute in an unspecified interleaved order and can miss each other's updates. Never mutate the same target table twice in one `WITH`.
- **Single `WITH` Keyword**: Chaining CTEs uses commas (`WITH a AS (...), b AS (...)`), **not** `WITH a AS (...) WITH b AS (...)` — repeating `WITH` is a syntax error.
- **Anonymous Expression Columns**: Always alias computed columns (`SUM(amount) AS total`) inside a CTE; otherwise downstream stages have no clean column name to reference.

## 🔍 Spot the Bug

A developer inserts a customer in the first CTE and tries to verify the row by querying `customers` in the second CTE, but `audit_check` returns **zero rows**. Why?

::code-wrapper{language="sql"}
```sql
WITH inserted AS (
  INSERT INTO customers (name, email)
  VALUES ('Bob', 'bob@example.com')
  RETURNING id, name
),
audit_check AS (
  SELECT id, name FROM customers WHERE email = 'bob@example.com'
)
SELECT * FROM audit_check;
```
::

<details>
<summary>Answer</summary>

Every sub-statement inside a `WITH` clause executes against the **same MVCC snapshot taken before the statement began**. `audit_check` scans the `customers` base table as it existed *before* `inserted` wrote `'Bob'`, so `'bob@example.com'` is invisible to it.

**Fix**: Read directly from the `inserted` CTE, which streams its `RETURNING` tuples to downstream clauses:

::code-wrapper{language="sql"}
```sql
WITH inserted AS (
  INSERT INTO customers (name, email)
  VALUES ('Bob', 'bob@example.com')
  RETURNING id, name
)
SELECT id, name FROM inserted;
```
::

</details>
