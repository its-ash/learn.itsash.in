---
title: "05 — Aggregation & GROUP BY"
description: "`COUNT`/`SUM`/`AVG`/`MIN`/`MAX`, `HAVING`, grouping quirks."
section: "Foundations"
tags: ["aggregation", "group", "by"]
---

# 05 — Aggregation & GROUP BY

Aggregation collapses thousands of raw detail rows into compact business answers — revenue per city, error rate per endpoint, or active buyers per cohort. In production analytics, small misunderstandings around `NULL` handling (`COUNT(*)` vs `COUNT(col)`, `AVG` skipping `NULL`s, `SUM` returning `NULL` on empty sets) and grouping granularity (averaging joined order rows instead of customer totals) silently skew financial reports. Under the hood, a pro pictures `GROUP BY` partitioning filtered rows into buckets (via an in-memory **HashAggregate** or sorted **GroupAggregate**), collapsing each bucket into **one single summary row**, and then passing those summary rows to `HAVING`.

**Practice goal** · Distinguish total rows in a group from non-null values in a specific column.

## Quick prediction

What two numbers does PostgreSQL return here?

::code-wrapper{language="sql"}
```sql
SELECT count(*), count(v)
FROM (VALUES (0), (NULL)) AS t(v);
```
::

<details>
<summary>Check your reasoning</summary>

Returns `2` and `1`. `count(*)` counts every row in the group (`(0)` and `(NULL)`), whereas `count(v)` counts only rows where `v IS NOT NULL` (`0` is a real value and is counted; `NULL` is skipped).

</details>

## Core Aggregate Functions & `NULL` Rules

Every standard aggregate **ignores `NULL` inputs** — except `COUNT(*)`, which counts rows rather than column values:

| Function | Empty Set (`0` rows) | `[10, 20, NULL]` | Key Nuance |
|---|---|---|---|
| `COUNT(*)` | `0` | `3` | Counts rows (`COUNT(1)` is optimized identically — neither is faster). |
| `COUNT(col)` | `0` | `2` | Counts non-`NULL` values of `col`. |
| `COUNT(DISTINCT col)` | `0` | `2` | Deduplicates non-`NULL` values (higher memory/sort cost). |
| `SUM(col)` | `NULL` (not `0`!) | `30` | Wrap in `COALESCE(SUM(col), 0)` if UI expects `0` on empty input. |
| `AVG(col)` | `NULL` | `15` (not `10`!) | Divides `30 / 2`, **not** `30 / 3` (`NULL` is skipped, never treated as `0`). |
| `MIN(col)` / `MAX(col)` | `NULL` | `10` / `20` | Works on numbers, dates, timestamps, and text. |
| `string_agg(col, ', ')` | `NULL` | `'10, 20'` | Concatenates strings (`GROUP_CONCAT` in MySQL/SQLite). |
| `bool_or(p)` / `bool_and(p)` | `NULL` | `TRUE` / `FALSE` | Logical `ANY` / `EVERY` across boolean expressions per group. |

::code-wrapper{language="sql"}
```sql
SELECT
  COUNT(*) AS orders_count,
  COUNT(DISTINCT customer_id) AS unique_buyers,
  COALESCE(SUM(amount), 0) AS revenue,
  ROUND(AVG(amount), 2) AS avg_ticket
FROM orders;
```
::

## `GROUP BY` & The Single-Value-Per-Bucket Rule

Once `GROUP BY` collapses 50 order rows for customer `1` into **one** output row, every selected expression must have a single well-defined value for that bucket — meaning it must either appear in `GROUP BY` or be wrapped in an aggregate function.

**❌ Naive — selecting raw `amount` alongside `GROUP BY customer_id` is undefined**:

::code-wrapper{language="sql"}
```sql
SELECT customer_id, amount
FROM orders
GROUP BY customer_id; -- ERROR: column "orders.amount" must appear in the GROUP BY clause...
```
::

**✅ Pro — aggregate `amount` (and rely on primary-key functional dependency when grouping joined parent rows)**:

::code-wrapper{language="sql"}
```sql
SELECT c.id, c.name, COUNT(o.id) AS order_count, COALESCE(SUM(o.amount), 0) AS total_spent
FROM customers c
LEFT JOIN orders o ON o.customer_id = c.id
GROUP BY c.id; -- c.id is PRIMARY KEY, so PostgreSQL knows c.name is uniquely determined!
```
::

*(Note: Grouping by `c.id` alone while selecting `c.name` is ANSI SQL standard T301 and works in PostgreSQL and MySQL 8+; SQLite and SQL Server require `GROUP BY c.id, c.name`.)*

## `WHERE` vs `HAVING`

- **`WHERE` filters raw rows *before* grouping** — shrinks the dataset entering the hash table and can use B-tree indexes.
- **`HAVING` filters collapsed buckets *after* grouping** — reserved for aggregate conditions (`HAVING COUNT(*) >= 3`).

::code-wrapper{language="sql"}
```sql
SELECT customer_id, COUNT(*) AS paid_orders, SUM(amount) AS total_paid
FROM orders
WHERE status = 'paid'             -- step 2: drop non-paid rows early using index/scan filter
GROUP BY customer_id              -- step 3: bucket remaining rows by customer
HAVING SUM(amount) >= 100;        -- step 4: keep only high-value customer buckets
```
::

## Conditional Aggregation with `FILTER`

Instead of running four separate subqueries to count paid, pending, and cancelled orders side by side, scan the table **once** with ANSI/PostgreSQL `FILTER (WHERE ...)`:

::code-wrapper{language="sql"}
```sql
SELECT
  customer_id,
  COUNT(*) AS all_orders,
  COUNT(*) FILTER (WHERE status = 'paid') AS paid_orders,
  COALESCE(SUM(amount) FILTER (WHERE status = 'paid'), 0) AS paid_revenue
FROM orders
GROUP BY customer_id;
```
::

*(On engines without `FILTER`, use `SUM(CASE WHEN status = 'paid' THEN amount ELSE 0 END)`.)*

## Subtotals & Grand Totals in One Pass: `GROUPING SETS`

Need per-city, per-status metrics **plus** city subtotals and a grand total without `UNION ALL` scanning the table three times? `GROUPING SETS` (along with shorthand `ROLLUP` for hierarchies and `CUBE` for all combinations) computes them in one pass. Use `GROUPING(col) = 1` to tell synthetic subtotal `NULL`s apart from real data `NULL`s (like Carol's unknown city!):

::code-wrapper{language="sql"}
```sql
SELECT
  CASE WHEN GROUPING(c.city) = 1 THEN '[ALL CITIES]' ELSE COALESCE(c.city, '<unknown>') END AS city,
  CASE WHEN GROUPING(o.status) = 1 THEN '[ALL STATUSES]' ELSE o.status END AS status,
  SUM(o.amount) AS revenue
FROM customers c
JOIN orders o ON o.customer_id = c.id
GROUP BY GROUPING SETS ((c.city, o.status), (c.city), ())
ORDER BY GROUPING(c.city), city, GROUPING(o.status), status;
```
::

- `ROLLUP (a, b)` expands to `GROUPING SETS ((a, b), (a), ())` — ideal for `year → month → grand total`.
- `CUBE (a, b)` expands to `GROUPING SETS ((a, b), (a), (b), ())` — full cross-tab subtotals.

## 💡 Tips & Tricks

- **Performance**: Push every non-aggregate predicate (`status = 'paid'`, `ordered_on >= '2026-01-01'`) into `WHERE`, never `HAVING`. Filtering `WHERE city = 'NYC'` before `GROUP BY city` hashes 1 city instead of 10,000 cities!
- **Performance**: `string_agg(name, ', ' ORDER BY name)` lets you sort items *inside* each concatenated list deterministically without changing outer row order:

::code-wrapper{language="sql"}
```sql
SELECT COALESCE(city, 'Unknown') AS city, string_agg(name, ', ' ORDER BY name) AS residents
FROM customers
GROUP BY city;
```
::

- **Idiom**: All `NULL` values in a `GROUP BY` column are placed into **one shared `NULL` group** (even though `NULL = NULL` is `UNKNOWN` in `WHERE`, `GROUP BY` treats `NULL`s as not distinct from each other).
- **Portability**: PostgreSQL allows `SELECT` aliases inside `GROUP BY` and `ORDER BY`, though ANSI SQL requires the full expression in `GROUP BY` and `HAVING`. Write `HAVING SUM(amount) > 100` rather than `HAVING total_spent > 100` for universal compatibility.

## ⚠️ Edge Cases & Gotchas

- **Aggregating without `GROUP BY` always returns 1 row — even on an empty table**: `SELECT SUM(amount), COUNT(*) FROM orders WHERE FALSE;` returns **1 row** `(NULL, 0)`, not 0 rows! Add `HAVING COUNT(*) > 0` if you genuinely want 0 rows back when no inputs match.
- **Floating-point drift in `SUM`/`AVG`**: Summing IEEE-754 `DOUBLE PRECISION` / `REAL` amounts accumulates binary rounding error (`0.30000000000000004`) and can even change slightly depending on parallel worker row order! Always store and sum currency as `NUMERIC`.
- **`AVG` skips `NULL` instead of dividing by total entities**: If 3 customers spend `$100`, `$200`, and `NULL` (0 orders via `LEFT JOIN`), `AVG(o.amount)` computes `(100 + 200) / 2 = $150`, ignoring the inactive customer completely! Write `AVG(COALESCE(o.amount, 0))` when missing values represent `$0`.
- **Ordinal `GROUP BY 1, 2` fragility**: Reordering `SELECT` columns later silently changes grouping semantics without a syntax error — prefer explicit column names in production code.

## 🔍 Spot the Bug

Product leadership asks for the **average total spend per customer in each city**. A developer runs this query, and for NYC — where Alice placed 1 order for `$100` and Dan placed 9 small orders totaling `$200` (`$300` across 2 customers, so average customer spend should be `$150`) — the query reports `$30.00`:

::code-wrapper{language="sql"}
```sql
SELECT c.city, AVG(o.amount) AS avg_customer_spend
FROM customers c
JOIN orders o ON o.customer_id = c.id
GROUP BY c.city;
```
::

Why did it report `$30.00` instead of `$150.00` (and also drop zero-order customers), and how do you fix it?

<details>
<summary>Answer</summary>

**Granularity mismatch (per-order vs per-customer)**: Joining `customers` to `orders` produces **10 order rows** for NYC (`1 + 9`), so `AVG(o.amount)` computes `$300 / 10 orders = $30/order` instead of `$300 / 2 customers = $150/customer` — and `INNER JOIN` drops customers who spent `$0`!

Because SQL forbids nested aggregates like `AVG(SUM(o.amount))` directly, aggregate in two clean stages — first sum spend per customer (with `LEFT JOIN` + `COALESCE` so `$0` customers count), then average by city:

::code-wrapper{language="sql"}
```sql
WITH per_customer AS (
  SELECT c.id, c.city, COALESCE(SUM(o.amount), 0) AS customer_spend
  FROM customers c
  LEFT JOIN orders o ON o.customer_id = c.id
  GROUP BY c.id, c.city
)
SELECT city, ROUND(AVG(customer_spend), 2) AS avg_customer_spend
FROM per_customer
GROUP BY city;
```
::

</details>
