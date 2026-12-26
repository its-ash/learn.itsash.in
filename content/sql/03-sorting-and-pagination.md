---
title: "03 — Sorting, Pagination & LIMIT"
description: "`ORDER BY`, `LIMIT`/`OFFSET`, keyset pagination."
section: "Foundations"
tags: ["sorting", "pagination"]
---

# 03 — Sorting, Pagination & LIMIT

Relational tables are mathematically unordered sets — without an explicit `ORDER BY`, the database is free to return rows in whatever physical heap page order happens to sit in RAM today, and shuffle them tomorrow after an `UPDATE` or `VACUUM`. In production APIs, two sorting mistakes cause endless bugs and outages: sorting on a non-unique timestamp (which makes records randomly duplicate or vanish across pages) and paginating deep feeds with `OFFSET` (which forces the engine to scan and throw away millions of rows per request). A pro always enforces a **total order** by appending a unique tie-breaker key, and uses **keyset (seek) cursors** so page 50,000 seeks an index in the same 0.5 ms as page 1.

**Practice goal** · Page through three rows with identical timestamps without duplicates or skips.

## Quick prediction

Why does a pro append `id DESC` after `ordered_on DESC` here?

::code-wrapper{language="sql"}
```sql
SELECT id, customer_id, ordered_on
FROM orders
ORDER BY ordered_on DESC, id DESC
LIMIT 5;
```
::

<details>
<summary>Check your reasoning</summary>

Multiple orders often share the exact same `ordered_on` date (or even microsecond `created_at` timestamp in batch imports). Without the unique primary key `id DESC` as a tie-breaker, tied rows have no guaranteed order and can swap positions between page 1 and page 2.

</details>

## Sorting with `ORDER BY`

`ORDER BY` executes after `SELECT` (step 7 in logical evaluation), so `SELECT` aliases, expressions, and multi-column directions (`ASC` default, `DESC`) all work naturally:

::code-wrapper{language="sql"}
```sql
SELECT id, name, city, length(name) AS name_len
FROM customers
ORDER BY city ASC, name_len DESC, id ASC;
```
::

When business rules require a custom priority order (like pinning `'pending'` orders above `'paid'`), sort on a `CASE` expression:

::code-wrapper{language="sql"}
```sql
SELECT id, status, amount
FROM orders
ORDER BY
  CASE status WHEN 'pending' THEN 1 WHEN 'paid' THEN 2 ELSE 3 END,
  id DESC;
```
::

**❌ Naive — positional `ORDER BY 2` silently breaks when someone inserts a column into `SELECT`**:

::code-wrapper{language="sql"}
```sql
SELECT id, name FROM customers ORDER BY 2;
```
::

**✅ Pro — always name the column or alias explicitly**:

::code-wrapper{language="sql"}
```sql
SELECT id, name FROM customers ORDER BY name ASC;
```
::

## Controlling `NULL` Placement Across Engines

SQL engines disagree on whether `NULL` is "larger" or "smaller" than real values by default:

| Engine | Default `ORDER BY col ASC` | Default `ORDER BY col DESC` |
|---|---|---|
| **PostgreSQL / Oracle** | `NULL`s **last** (treated as largest) | `NULL`s **first** |
| **MySQL / SQLite / SQL Server** | `NULL`s **first** (treated as smallest) | `NULL`s **last** |

Notice the PostgreSQL trap: sorting `ORDER BY last_login_at DESC` puts users who have **never logged in (`NULL`) at the very top** unless you specify `NULLS LAST`!

Explicit PostgreSQL / standard `NULLS LAST` control:

::code-wrapper{language="sql"}
```sql
SELECT id, name, city
FROM customers
ORDER BY city DESC NULLS LAST, id ASC;
```
::

Portable fallback for engines without `NULLS LAST` (`city IS NULL` yields `FALSE`/`0` before `TRUE`/`1`):

::code-wrapper{language="sql"}
```sql
SELECT id, name, city
FROM customers
ORDER BY (city IS NULL) ASC, city DESC, id ASC;
```
::

## Limiting Rows: `LIMIT` vs ANSI `FETCH`

Always pair `LIMIT` with a deterministic `ORDER BY`. PostgreSQL supports both `LIMIT / OFFSET` and ANSI SQL `FETCH FIRST ... ROWS`:

::code-wrapper{language="sql"}
```sql
SELECT id, amount FROM orders ORDER BY amount DESC, id DESC LIMIT 10;

SELECT id, amount FROM orders ORDER BY amount DESC, id DESC
OFFSET 20 ROWS FETCH NEXT 10 ROWS ONLY;
```
::

Need the top 3 order amounts **including any ties for 3rd place**? Use `WITH TIES` (PostgreSQL 13+), which omits the unique tie-breaker intentionally so tied scores aren't arbitrarily cut off:

::code-wrapper{language="sql"}
```sql
SELECT id, amount
FROM orders
ORDER BY amount DESC
FETCH FIRST 3 ROWS WITH TIES;
```
::

## Pagination: Why `OFFSET` Collapses at Scale

| Strategy | Query Complexity at Page 5,000 (20/page) | Data Drift When New Row Inserted | Jump straight to "Page 42"? |
|---|---|---|---|
| **`LIMIT 20 OFFSET 100000`** | **O(offset + limit)** — scans & discards 100,000 rows! | Shifts every row down, duplicating boundary item on next page. | ✅ Yes |
| **Keyset (`WHERE (ts, id) < ...`)** | **O(log N + limit)** — direct B-tree seek + 20 rows. | Stable cursor; never re-shows rows before the cursor. | ❌ Cursor-based (Next/Prev) |

**❌ Naive — `OFFSET` pagination degrades linearly until deep pages time out**:

::code-wrapper{language="sql"}
```sql
SELECT id, ordered_on, amount
FROM orders
ORDER BY ordered_on DESC, id DESC
LIMIT 20 OFFSET 100000;
```
::

**✅ Pro — Keyset (Seek) pagination using an indexed composite row comparison**:

First, back the sort order with a matching composite B-tree index:

::code-wrapper{language="sql"}
```sql
CREATE INDEX idx_orders_seek ON orders (ordered_on DESC, id DESC);
```
::

Fetch Page 1 normally (`LIMIT 20`), record the last row's `(ordered_on, id)` — say `('2026-02-14', 3)` — and fetch Page 2 in constant time using SQL's lexicographic row-value `<` operator:

::code-wrapper{language="sql"}
```sql
SELECT id, ordered_on, amount
FROM orders
WHERE (ordered_on, id) < ('2026-02-14', 3)
ORDER BY ordered_on DESC, id DESC
LIMIT 20;
```
::

`(ordered_on, id) < ('2026-02-14', 3)` means `ordered_on < '2026-02-14' OR (ordered_on = '2026-02-14' AND id < 3)` — and PostgreSQL maps that single tuple comparison directly onto `idx_orders_seek` in one clean B-tree jump!

## 💡 Tips & Tricks

- **Performance**: When sorting with `NULLS LAST` on a nullable indexed column (`ORDER BY shipped_at DESC NULLS LAST LIMIT 20`), match the exact `NULL` order in your index definition or PostgreSQL cannot read the index in order without an explicit sort:

::code-wrapper{language="sql"}
```sql
CREATE INDEX idx_orders_shipped ON orders (shipped_at DESC NULLS LAST, id DESC);
```
::

- **Performance**: Sorting an unindexed 10-million-row table just to take `LIMIT 10` still scans all 10 million rows (using a bounded top-N heapsort in memory). An index on the `ORDER BY` key turns those 10 million reads into 10 index entries.
- **Debug**: Use `SELECT col1, col2 FROM some_view LIMIT 0;` when you want a driver or client tool to inspect result column names and types instantaneously without executing expensive scans.
- **Idiom**: Stick to `OFFSET` only for small admin tables (< 5,000 rows) that require numbered page buttons (`1 | 2 | 3 ... 42`); use keyset cursors for feeds, APIs, infinite scroll, and background batch workers.

## ⚠️ Edge Cases & Gotchas

- **`LIMIT` without `ORDER BY` is non-deterministic**: Even if `SELECT id FROM customers LIMIT 1;` returned `1` ten times in dev, a single `UPDATE` moves that row to a later heap page in PostgreSQL MVCC, changing the result in production.
- **Keyset pagination on nullable sort columns**: Row-value comparisons like `(city, id) > ('LA', 2)` return `UNKNOWN` when `city IS NULL`, silently skipping `NULL` rows! Keep keyset cursor columns `NOT NULL` (or coalesce/handle the `NULL` partition explicitly).
- **Mixed `ASC`/`DESC` in tuple comparisons**: `(a, b) < (x, y)` requires **both** `a` and `b` to sort `DESC` (and `>` requires both `ASC`). If you sort `ORDER BY score DESC, id ASC`, write the expanded condition `(score < $1 OR (score = $1 AND id > $2))` instead of `(score, id) < ($1, $2)`.
- **`WITH TIES` returns more than `N` rows**: `FETCH FIRST 10 ROWS WITH TIES` can return 15 or 500 rows if all tied records match the 10th value — make sure fixed-size UI buffers don't assume a hard ceiling of 10.
- **`ORDER BY` inside views or subqueries**: An outer query joining or filtering a view is free to reorder rows unless the **outermost** `SELECT` has its own `ORDER BY`.

## 🔍 Spot the Bug

An engineer ships a mobile orders feed that sorts newest-first with a cursor, but users complain that whenever two orders happen on the same date, older orders get skipped or shown wrong:

::code-wrapper{language="sql"}
```sql
SELECT id, ordered_on, amount
FROM orders
WHERE (ordered_on, id) < ('2026-02-14', 2)
ORDER BY ordered_on DESC, id ASC
LIMIT 20;
```
::

Look closely at the `WHERE` tuple comparison vs `ORDER BY`. What is broken?

<details>
<summary>Answer</summary>

**Mismatched directions in row-value comparison**: `(ordered_on, id) < ('2026-02-14', 2)` checks `ordered_on < '2026-02-14' OR (ordered_on = '2026-02-14' AND id < 2)`, which assumes **both** columns are sorted `DESC`. However, `ORDER BY` sorts `id ASC`!

Either align both columns to `DESC` (simplest and directly indexable with `(ordered_on DESC, id DESC)`):

::code-wrapper{language="sql"}
```sql
SELECT id, ordered_on, amount
FROM orders
WHERE (ordered_on, id) < ('2026-02-14', 2)
ORDER BY ordered_on DESC, id DESC
LIMIT 20;
```
::

Or, if `id ASC` is strictly required, expand the mixed-direction predicate explicitly (`ordered_on < '2026-02-14' OR (ordered_on = '2026-02-14' AND id > 2)`).

</details>
