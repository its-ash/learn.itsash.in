---
title: "02 — SELECT Basics & Filtering"
description: "Projection, `WHERE`, comparison & logical operators."
section: "Foundations"
tags: ["select", "basics", "filtering"]
---

# 02 — SELECT Basics & Filtering

Every `SELECT` query performs two fundamental relational operations: **projection** (choosing and computing the exact columns to emit) and **selection** (filtering rows with `WHERE` predicates). In real production systems, careless projection (`SELECT *`) bloats network I/O and defeats index-only scans, while naive `WHERE` predicates (`!=`, `NOT IN`) silently drop rows whenever `NULL` enters the table. A pro visualizes `WHERE` as a strict bouncer running **three-valued logic** (`TRUE`, `FALSE`, `UNKNOWN`): only rows that evaluate to `TRUE` walk through the door, and both `FALSE` and `UNKNOWN` get tossed out.

**Practice goal** · Return null and nonzero readings while excluding zero.

## Quick prediction

How many rows does PostgreSQL return?

::code-wrapper{language="sql"}
```sql
SELECT 1 WHERE NULL <> 0;
```
::

<details>
<summary>Check your reasoning</summary>

Returns **0 rows**. Comparing `NULL` to `0` with `<>` does not yield `TRUE` — it yields `UNKNOWN`, and `WHERE` discards everything except `TRUE`. To keep `NULL` alongside nonzero values, write `WHERE col IS DISTINCT FROM 0`.

</details>

## Explicit Projection vs `SELECT *`

List only the columns your query actually consumes, plus any computed expressions and explicit `AS` aliases:

::code-wrapper{language="sql"}
```sql
SELECT
  id,
  name,
  upper(city) AS city_code,
  'US' AS market
FROM customers;
```
::

**❌ Naive — shipping `SELECT *` in application code**:

::code-wrapper{language="sql"}
```sql
SELECT * FROM customers WHERE city = 'NYC';
```
::

**✅ Pro — listing explicit columns**:

::code-wrapper{language="sql"}
```sql
SELECT id, name, email FROM customers WHERE city = 'NYC';
```
::

Why pros ban `SELECT *` in services:
- **Kills index-only scans**: If an index covers `(city, id, name, email)`, explicit columns read straight from the B-tree without touching heap pages; `SELECT *` forces heap fetches for every row.
- **Breaks payload contracts & leaks columns**: Adding a `password_hash` or 2 MB `raw_payload` column later silently ships it over the wire or breaks positional ORM deserializers.

## Deduplicating with `DISTINCT` and `DISTINCT ON`

`DISTINCT` applies to the **entire projected row tuple**, not just the first column after the keyword:

::code-wrapper{language="sql"}
```sql
SELECT DISTINCT city FROM customers;       -- unique cities (including one NULL row if present)
SELECT DISTINCT city, name FROM customers; -- unique (city, name) pairs
```
::

PostgreSQL also provides `DISTINCT ON (...)`, one of the cleanest ways to solve **"greatest-1-per-group"** (e.g., each customer's single largest order). The `ORDER BY` clause must begin with the exact `DISTINCT ON` columns, followed by the tie-breaker that picks the winning row:

::code-wrapper{language="sql"}
```sql
SELECT DISTINCT ON (customer_id)
  customer_id, id AS order_id, amount
FROM orders
ORDER BY customer_id, amount DESC, id DESC;
```
::

## Filtering Rows with `WHERE`

### Core Comparison Operators

| Operator | Behaviour & Gotchas |
|---|---|
| `=`, `<>` (or `!=`) | Exact equality / inequality (`NULL` on either side yields `UNKNOWN`). |
| `<`, `<=`, `>`, `>=` | Standard ordering comparisons on numbers, dates, and text collations. |
| `BETWEEN x AND y` | **Inclusive on both ends**: equivalent to `col >= x AND col <= y`. |
| `IN (a, b, c)` | Matches any listed value (`col = a OR col = b OR col = c`). |
| `LIKE` / `ILIKE` | Pattern match (`%` = 0+ chars, `_` = 1 char); `ILIKE` is PostgreSQL case-insensitive. |
| `IS NULL` / `IS NOT NULL` | The only valid way to check for missing values. |
| `IS [NOT] DISTINCT FROM` | `NULL`-safe inequality/equality (`NULL IS DISTINCT FROM 'NYC'` is `TRUE`). |

::code-wrapper{language="sql"}
```sql
SELECT id, amount FROM orders WHERE amount BETWEEN 10 AND 100;
SELECT id, name FROM customers WHERE city IS DISTINCT FROM 'NYC';
```
::

### Operator Precedence: `AND` Binds Tighter Than `OR`

`A OR B AND C` always parses as `A OR (B AND C)` — a classic source of billing and permission bugs when left unparenthesized.

**❌ Naive — ambiguous precedence leaks every order from customer 1 regardless of amount**:

::code-wrapper{language="sql"}
```sql
SELECT id, customer_id, amount FROM orders
WHERE customer_id = 1 OR customer_id = 2 AND amount > 100;
```
::

**✅ Pro — explicit parentheses lock in the intended rule**:

::code-wrapper{language="sql"}
```sql
SELECT id, customer_id, amount FROM orders
WHERE (customer_id = 1 OR customer_id = 2)
  AND amount > 100;
```
::

## Pattern Matching & Index Reality

Prefix patterns (`'Ali%'`) can range-scan a standard B-tree index (with `text_pattern_ops` / `C` locale), whereas leading wildcards (`'%alice%'`) force a full sequential scan across every row.

Escape literal `%` or `_` characters when searching user input, and create a `pg_trgm` GIN index when substring `%term%` search must run fast at scale:

::code-wrapper{language="sql"}
```sql
SELECT id, email FROM customers WHERE email LIKE '%\_admin%' ESCAPE '\';
```
::

::code-wrapper{language="sql"}
```sql
CREATE EXTENSION IF NOT EXISTS pg_trgm;
CREATE INDEX idx_customers_name_trgm ON customers USING gin (name gin_trgm_ops);
SELECT id, name FROM customers WHERE name ILIKE '%ali%'; -- uses GIN trigram index
```
::

## Three-Valued `NULL` Logic & The `NOT IN` Poison Trap

In SQL, `NULL` means "unknown/missing", not zero or empty string. Every standard comparison against `NULL` yields `UNKNOWN`:

| Expression | Evaluates To | Passed by `WHERE`? |
|---|---|---|
| `NULL = NULL` | `UNKNOWN` | ❌ Dropped |
| `NULL <> 'NYC'` | `UNKNOWN` | ❌ Dropped |
| `NULL IS NULL` | `TRUE` | ✅ Kept |
| `NULL IS DISTINCT FROM 'NYC'` | `TRUE` | ✅ Kept |
| `UNKNOWN AND FALSE` / `UNKNOWN OR TRUE` | `FALSE` / `TRUE` | ❌ Dropped / ✅ Kept |

This produces the deadliest beginner bug in SQL: **`NOT IN` with a nullable subquery**. Because `id NOT IN (1, 2, NULL)` expands to `id <> 1 AND id <> 2 AND id <> NULL` (which simplifies to `UNKNOWN`), the **entire query returns zero rows** whenever a single `NULL` slips into the subquery!

**❌ Naive — returns 0 rows globally if `archived_orders.customer_id` ever contains one `NULL`**:

::code-wrapper{language="sql"}
```sql
SELECT id, name FROM customers
WHERE id NOT IN (SELECT customer_id FROM archived_orders);
```
::

**✅ Pro — `NOT EXISTS` short-circuits on first match and is 100% immune to `NULL` poisoning**:

::code-wrapper{language="sql"}
```sql
SELECT c.id, c.name
FROM customers c
WHERE NOT EXISTS (
  SELECT 1 FROM archived_orders a WHERE a.customer_id = c.id
);
```
::

## Filtering on Computed Expressions

Because `WHERE` runs before `SELECT`, wrap complex formulas in a CTE (`WITH`) when you want to reference an alias cleanly in both projection and `WHERE` without copy-pasting the math:

::code-wrapper{language="sql"}
```sql
WITH priced AS (
  SELECT id, customer_id, round(amount * 1.08, 2) AS total_with_tax
  FROM orders
)
SELECT id, customer_id, total_with_tax
FROM priced
WHERE total_with_tax > 100;
```
::

## 💡 Tips & Tricks

- **Performance**: When passing dynamic lists of hundreds or thousands of IDs from application parameters in PostgreSQL, prefer `= ANY($1::bigint[])` over giant `IN ($1, $2, ...)` clauses so the query plan caches cleanly:

::code-wrapper{language="sql"}
```sql
SELECT id, amount FROM orders WHERE customer_id = ANY(ARRAY[1, 2, 3]::bigint[]);
```
::

- **Performance**: Never wrap an indexed column in `COALESCE` or `LOWER` inside `WHERE` (e.g., `WHERE COALESCE(status, 'pending') = 'pending'`) unless you created a matching expression index — wrapping the column hides its B-tree index and forces a sequential scan. Write `WHERE status = 'pending' OR status IS NULL` instead.
- **Idiom**: Use `SELECT 1` inside `EXISTS (SELECT 1 FROM ...)` to signal clearly that only row existence matters, not projected columns.
- **Portability**: PostgreSQL `=` and `LIKE` are case-sensitive (`'alice' = 'Alice'` is `FALSE`), whereas MySQL's default collation is case-insensitive. Use `CITEXT`, a deterministic case-insensitive ICU collation, or an indexed `LOWER(email)` expression when case-insensitivity is required.

## ⚠️ Edge Cases & Gotchas

- **Single `=` for equality**: SQL has no `==` operator; `WHERE status == 'paid'` throws a syntax error.
- **`BETWEEN` timestamp boundary trap**: `BETWEEN '2026-01-01' AND '2026-01-31'` against a `TIMESTAMPTZ` column casts `'2026-01-31'` to midnight `2026-01-31 00:00:00`, **dropping the entire last day** after midnight! Always filter timestamps with half-open ranges:

::code-wrapper{language="sql"}
```sql
SELECT id FROM customers
WHERE created_at >= '2026-01-01'
  AND created_at <  '2026-02-01'; -- captures every microsecond of Jan 31
```
::

- **Implicit type casts defeat indexes**: Comparing an integer or UUID column against string literals or mismatched types can prevent index usage or fail outright in PostgreSQL. Match parameter types to column definitions.
- **`IS DISTINCT FROM` index caveat**: `IS DISTINCT FROM` is crystal clear for `NULL`-safe inequality, though older planners or certain selectivity patterns may optimize `WHERE (city <> 'NYC' OR city IS NULL)` slightly differently — verify critical hot paths with `EXPLAIN`.

## 🔍 Spot the Bug

Using our seed data (`Alice` in `'NYC'`, `Bob` in `'LA'`, `Carol` with `city = NULL`), a teammate writes this query to email every customer living outside New York City — and Carol never gets the email:

::code-wrapper{language="sql"}
```sql
SELECT id, name, email
FROM customers
WHERE city != 'NYC';
```
::

Why was Carol dropped, and how do you fix it cleanly?

<details>
<summary>Answer</summary>

For Carol, `city` is `NULL`, so `NULL != 'NYC'` evaluates to `UNKNOWN` rather than `TRUE`. `WHERE` discards `UNKNOWN` rows, silently excluding every customer whose city hasn't been recorded yet.

Use `IS DISTINCT FROM` (or an explicit `OR city IS NULL`) when "not NYC" should include unknown cities:

::code-wrapper{language="sql"}
```sql
SELECT id, name, email
FROM customers
WHERE city IS DISTINCT FROM 'NYC';
```
::

</details>
