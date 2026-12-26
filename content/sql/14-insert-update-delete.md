---
title: "14 — INSERT, UPDATE, DELETE"
description: "DML, `RETURNING`, upsert, cascading deletes."
section: "Intermediate"
tags: ["insert", "update", "delete"]
---

# 14 — INSERT, UPDATE, DELETE

Data Manipulation Language (DML) is how your application mutates state: writing rows, resolving duplicate conflicts atomically, and pruning stale records. Under PostgreSQL's hood, every `UPDATE` and `DELETE` actually writes a brand-new tuple version (or marks the old one dead for `VACUUM`) while holding row-level locks until commit. A pro replaces chatty application loops with single set-based statements, uses `RETURNING` to avoid extra round-trips, and batches multi-million-row cleanups so production tables never lock up or bloat.

**Practice goal** · Restrict an update to one open order and return its ID.

## Quick prediction

Suppose 500 orders currently have `status = 'open'`. What does this statement update and return?

::code-wrapper{language="sql"}
```sql
UPDATE orders SET status = 'paid' WHERE status = 'open' RETURNING id;
```
::

<details>
<summary>Check your reasoning</summary>

It updates **all 500 open orders** to `'paid'` and returns 500 IDs! SQL operates on entire matching sets by default — always include the primary key (`WHERE id = $1 AND status = 'open'`) when processing a single order.

</details>

## INSERT & High-Speed Bulk Loading

Always list target columns explicitly in `INSERT` so future schema column additions never break your queries silently. Batching multiple tuples in one `INSERT` amortizes network round-trips, parsing, and WAL commits:

::code-wrapper{language="sql"}
```sql
INSERT INTO customers (name, city) VALUES
  ('Alice', 'NYC'),
  ('Bob',   'LA'),
  ('Carol', 'Chicago');

-- Archive or migrate millions of rows inside the engine with zero app round-trips:
INSERT INTO orders_archive (id, customer_id, amount, ordered_on)
SELECT id, customer_id, amount, ordered_on FROM orders WHERE ordered_on < '2025-01-01';
```
::

When loading 100,000+ rows from files or ETL streams, `COPY` streams tuples straight into heap pages 10–50× faster than `INSERT`:

::code-wrapper{language="sql"}
```sql
COPY customers (name, city) FROM '/tmp/customers.csv' WITH (FORMAT csv, HEADER true);
```
::

## Atomic Upserts (`INSERT ... ON CONFLICT`)

Retries, webhooks, and concurrent ingestion pipelines inevitably deliver duplicate keys. PostgreSQL's `ON CONFLICT` turns "insert or update" into a single atomic, race-free operation.

Inside `DO UPDATE`, **`EXCLUDED`** refers to the new row proposed by `INSERT`, while the **table name** refers to the existing row already on disk:

::code-wrapper{language="sql"}
```sql
INSERT INTO daily_stats (day, metric, count, sum_value)
VALUES ('2026-03-15', 'sales', 1, 150.00)
ON CONFLICT (day, metric)
DO UPDATE SET
  count      = daily_stats.count + EXCLUDED.count,
  sum_value  = daily_stats.sum_value + EXCLUDED.sum_value,
  updated_at = now()
WHERE EXCLUDED.count > 0;
```
::

When syncing profile or metadata records where most retries carry identical payloads, guard `DO UPDATE` with `IS DISTINCT FROM` to avoid writing dead MVCC tuples and useless WAL records:

::code-wrapper{language="sql"}
```sql
INSERT INTO users (email, name) VALUES ('a@x.com', 'Alice')
ON CONFLICT (email)
DO UPDATE SET name = EXCLUDED.name
WHERE users.name IS DISTINCT FROM EXCLUDED.name; -- skips write if unchanged (NULL-safe!)
```
::

## `RETURNING`: Read What You Mutated in One Trip

`RETURNING` hands back generated IDs, timestamps, or deleted rows directly from `INSERT`, `UPDATE`, or `DELETE` — eliminating follow-up `SELECT` queries and `currval()` race conditions:

::code-wrapper{language="sql"}
```sql
-- Atomic ID retrieval for newly inserted rows:
INSERT INTO customers (name, city) VALUES ('Frank', 'Boston')
RETURNING id, created_at;

-- Prune expired sessions and stream deleted rows straight into an audit log CTE:
WITH purged AS (
  DELETE FROM sessions WHERE expires_at < now() RETURNING id, user_id
)
INSERT INTO session_audit (session_id, user_id) SELECT id, user_id FROM purged;
```
::

## Set-Based `UPDATE` vs Row-by-Row Loops

**❌ Naive**: Looping over 10,000 items in application code to run 10,000 individual `UPDATE` statements burns seconds on network latency and lock churn.

::code-wrapper{language="sql"}
```sql
-- Executed 10,000 times in a Python/Node loop (10,000 round-trips!):
UPDATE products SET price = 10.99 WHERE id = 1;
UPDATE products SET price = 25.50 WHERE id = 2;
```
::

**✅ Pro**: Pass heterogeneous updates as an inline `VALUES` table in a single join-based `UPDATE ... FROM`:

::code-wrapper{language="sql"}
```sql
UPDATE products p
SET price = v.new_price
FROM (VALUES
  (1::bigint, 10.99::numeric),
  (2::bigint, 25.50::numeric)
) AS v(id, new_price)
WHERE p.id = v.id;
```
::

Notice PostgreSQL's `UPDATE ... FROM` syntax: do **not** repeat the target table (`products`) inside `FROM`, or you will accidentally create a self-join Cartesian product!

## Safe `DELETE` & Join-Based `USING`

For multi-table deletes, PostgreSQL provides `DELETE ... USING` (the `DELETE` counterpart to `UPDATE ... FROM`):

::code-wrapper{language="sql"}
```sql
DELETE FROM orders o
USING customers c
WHERE o.customer_id = c.id AND c.status = 'fraud_banned';
```
::

| Dialect | Join-Based `UPDATE` | Join-Based `DELETE` | Whole-Table Wipe |
|---|---|---|---|
| **PostgreSQL** | `UPDATE t SET ... FROM other WHERE ...` | `DELETE FROM t USING other WHERE ...` | `TRUNCATE TABLE t;` |
| **MySQL** | `UPDATE t JOIN other ON ... SET ...` | `DELETE t FROM t JOIN other ON ...` | `TRUNCATE TABLE t;` |
| **Portable SQL** | `WHERE EXISTS (...)` + correlated `SET` | `WHERE fk_id IN (SELECT id FROM ...)` | `DELETE FROM t;` |

## Batching Large Mutations Without Locking Production

Deleting or updating 20 million old log rows in a single transaction holds millions of row locks, bloats indexes, and starves `VACUUM`. Because PostgreSQL lacks `DELETE ... LIMIT`, batch mutations using a CTE with `FOR UPDATE SKIP LOCKED`:

::code-wrapper{language="sql"}
```sql
WITH batch AS (
  SELECT id FROM logs
  WHERE created_at < '2025-01-01'
  ORDER BY id
  LIMIT 5000
  FOR UPDATE SKIP LOCKED
)
DELETE FROM logs l
USING batch b
WHERE l.id = b.id
RETURNING l.id;
```
::

Run that short transaction in an application loop until `RETURNING` yields `0` rows — locks release every few milliseconds and concurrent traffic never stalls.

## 💡 Tips & Tricks

- **Safety**: Always run `SELECT count(*)` with your exact `WHERE` clause (or test inside `BEGIN; ... ROLLBACK;`) before executing an ad-hoc `UPDATE` or `DELETE` in production.
- **Idiom**: Use `INSERT ... RETURNING id` instead of `LASTVAL()` or `currval()`; `RETURNING` handles multi-row inserts cleanly and cannot be corrupted by `AFTER INSERT` triggers inserting into audit tables.
- **Performance**: Guard `ON CONFLICT DO UPDATE` with `WHERE tbl.col IS DISTINCT FROM EXCLUDED.col` so unchanged upserts don't generate dead tuples and index churn.
- **Performance**: Use `TRUNCATE TABLE` instead of an unfiltered `DELETE FROM` when emptying a staging table — `TRUNCATE` unlinks physical storage files in $O(1)$ time without generating millions of dead tuples.
- **Operations**: Keep batch `UPDATE`/`DELETE` chunks between `1,000` and `10,000` rows per commit so autovacuum can continuously recycle dead heap space between batches.

## ⚠️ Edge Cases & Gotchas

- **Missing `WHERE` Clause**: `UPDATE orders SET status = 'cancelled';` without `WHERE` rewrites every single row in the table and doubles table disk usage instantaneously via MVCC dead tuples.
- **`ON CONFLICT` Needs a Matching Unique Index**: `ON CONFLICT (a, b)` fails at parse time unless a `UNIQUE` constraint or index exists on `(a, b)`. If the unique index is *partial* (`WHERE active`), `ON CONFLICT (email) WHERE active` must repeat the predicate!
- **`DO NOTHING` Suppresses `RETURNING`**: `ON CONFLICT DO NOTHING RETURNING id` returns **zero rows** when a conflict happens. If you always need the row's `id` back, check via `SELECT` on empty return or use a minimal `DO UPDATE` when write amplification is low.
- **Target Table Repeated in `UPDATE ... FROM`**: Writing `UPDATE orders SET ... FROM orders o JOIN customers c ...` joins `orders` against *itself* without a key, updating rows unpredictably. Only list *additional* joined tables in `FROM`.
- **Multiple Matches in `UPDATE ... FROM`**: If two rows in the `FROM` table match a single target row in PostgreSQL, only one arbitrary match wins within that statement — deduplicate the `FROM` subquery first!
- **Explicit Casts in `VALUES` Joins**: Untyped literals inside `FROM (VALUES (1, 10.99))` default to `integer`/`numeric` or `text`; explicitly cast the first tuple (`1::bigint`, `'paid'::order_status`) to avoid type-mismatch planner traps.

## 🔍 Spot the Bug

An engineer writes an idempotent webhook handler to accumulate total payment cents per merchant, yet high-volume merchants constantly report their `total_cents` being reset back down to a single payment! Why?

::code-wrapper{language="sql"}
```sql
INSERT INTO merchant_totals (merchant_id, total_cents)
VALUES (42, 2500)
ON CONFLICT (merchant_id)
DO UPDATE SET total_cents = EXCLUDED.total_cents;
```
::

<details>
<summary>Answer</summary>

`EXCLUDED.total_cents` is the **incoming** value (`2500`) proposed by the `INSERT`, so `SET total_cents = EXCLUDED.total_cents` overwrites the merchant's running total instead of adding to it!

Add the existing table column (`merchant_totals.total_cents`) to `EXCLUDED.total_cents`:

::code-wrapper{language="sql"}
```sql
INSERT INTO merchant_totals (merchant_id, total_cents)
VALUES (42, 2500)
ON CONFLICT (merchant_id)
DO UPDATE SET total_cents = merchant_totals.total_cents + EXCLUDED.total_cents;
```
::

</details>
