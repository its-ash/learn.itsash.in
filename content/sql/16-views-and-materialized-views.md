---
title: "16 — Views & Materialized Views"
description: "Virtual tables, refresh strategies, updatable views."
section: "Intermediate"
tags: ["views", "materialized", "views"]
---

# 16 — Views & Materialized Views

A regular view is a zero-storage saved query — like a named SQL macro that the planner expands and fuses with your outer `WHERE` filters on every read. A materialized view flips that trade-off: it executes an expensive join or aggregation once, writes the result rows to physical disk pages like a real table, and serves sub-millisecond reads from that snapshot until you refresh it. A pro uses regular views to centralize business logic and security projections, and pairs materialized views with unique indexes so `REFRESH MATERIALIZED VIEW CONCURRENTLY` updates dashboards with zero reader downtime.

**Practice goal** · Compare a live view with a cached materialized result.

## Quick prediction

Suppose you query `stamp_view` twice 10 seconds apart, and `stamp_mat` twice 10 seconds apart without refreshing. Which value changes?

::code-wrapper{language="sql"}
```sql
CREATE TEMP VIEW stamp_view AS SELECT clock_timestamp() AS seen;
CREATE MATERIALIZED VIEW stamp_mat AS SELECT clock_timestamp() AS seen;
```
::

<details>
<summary>Check your reasoning</summary>

`stamp_view` returns a **new timestamp** on every `SELECT` because it re-runs `clock_timestamp()` live. `stamp_mat` returns the **exact frozen timestamp** from creation time until `REFRESH MATERIALIZED VIEW stamp_mat` is executed.

</details>

## Regular Views & Predicate Pushdown

Because a regular view stores only query text (in `pg_views`), PostgreSQL expands the view inline and pushes outer `WHERE` clauses straight down to base-table indexes:

::code-wrapper{language="sql"}
```sql
CREATE VIEW active_customers AS
  SELECT id, name, city
  FROM customers
  WHERE active = true;

-- Planner fuses both filters: WHERE active = true AND city = 'NYC'
SELECT id, name FROM active_customers WHERE city = 'NYC';
```
::

Views are also a clean security boundary — expose safe columns to reporting roles while revoking direct access to sensitive base tables:

::code-wrapper{language="sql"}
```sql
CREATE VIEW employee_directory AS
  SELECT id, name, department FROM employees; -- excludes salary & tax_id

GRANT SELECT ON employee_directory TO analyst_role;
REVOKE ALL ON employees FROM analyst_role;
```
::

> **Security note (`security_invoker`)**: By default, a PostgreSQL view accesses underlying tables using the **view owner's** permissions. In PostgreSQL 15+, add `WITH (security_invoker = true)` whenever underlying tables enforce Row-Level Security (RLS) for the querying user!

## Updatable Views & `WITH CHECK OPTION`

Single-table views without `DISTINCT`, `GROUP BY`, `JOIN`, or window functions are automatically updatable in PostgreSQL — `INSERT`, `UPDATE`, and `DELETE` pass straight through to the base table.

**❌ Naive**: Without `WITH CHECK OPTION`, a user granted write access to `active_customers` can insert or update a row with `active = false` — creating a "phantom write" that lands in the base table while vanishing from their view!

::code-wrapper{language="sql"}
```sql
CREATE VIEW active_customers AS
  SELECT id, name, active FROM customers WHERE active = true;

-- Succeeds! Row lands in customers, even though active_customers hides it:
INSERT INTO active_customers (name, active) VALUES ('Eve', false);
```
::

**✅ Pro**: Add `WITH CASCADED CHECK OPTION` so every `INSERT` or `UPDATE` must satisfy the view's `WHERE` filter (and any underlying views' filters):

::code-wrapper{language="sql"}
```sql
CREATE OR REPLACE VIEW active_customers AS
  SELECT id, name, active
  FROM customers
  WHERE active = true
  WITH CASCADED CHECK OPTION;

-- Now rejected: ERROR: new row violates check option for view "active_customers"
INSERT INTO active_customers (name, active) VALUES ('Eve', false);
```
::

| View Construct | Auto-Updatable? | How to Support Writes |
|---|---|---|
| Single table, simple `SELECT` / `WHERE` | ✅ Yes | Native pass-through (+ `WITH CHECK OPTION`). |
| `JOIN`, `UNION`, `GROUP BY`, `DISTINCT`, Window | ❌ No | Attach an `INSTEAD OF INSERT/UPDATE/DELETE` trigger. |
| `MATERIALIZED VIEW` | ❌ Never | Read-only snapshot; mutate base tables + `REFRESH`. |

## Materialized Views & Zero-Downtime Refresh

**❌ Naive**: Using a regular view over a 50-million-row aggregation recomputes the entire join and `GROUP BY` on every dashboard page load.

**✅ Pro**: Persist pre-computed aggregates in a `MATERIALIZED VIEW`, index it like a table, and refresh it with `CONCURRENTLY`:

::code-wrapper{language="sql"}
```sql
CREATE MATERIALIZED VIEW monthly_city_sales AS
  SELECT date_trunc('month', o.ordered_on) AS month,
         c.city,
         count(*)      AS order_count,
         sum(o.amount) AS revenue
  FROM orders o
  JOIN customers c ON c.id = o.customer_id
  WHERE o.status IN ('shipped', 'delivered')
  GROUP BY 1, 2;

-- REQUIRED for CONCURRENTLY: must uniquely identify every row in the MV!
CREATE UNIQUE INDEX monthly_city_sales_pk_idx ON monthly_city_sales (month, city);
```
::

Compare the two refresh modes in production:

::code-wrapper{language="sql"}
```sql
-- ❌ Takes ACCESS EXCLUSIVE lock: blocks ALL dashboard SELECTs until rebuild finishes!
REFRESH MATERIALIZED VIEW monthly_city_sales;

-- ✅ Diffs against the unique index in the background; readers NEVER block!
REFRESH MATERIALIZED VIEW CONCURRENTLY monthly_city_sales;
```
::

## Regular View vs Materialized View

| Criterion | Regular View (`CREATE VIEW`) | Materialized View (`CREATE MATERIALIZED VIEW`) |
|---|---|---|
| **Data freshness** | Real-time (always 0ms lag). | Stale snapshot until next `REFRESH`. |
| **Read latency** | Same cost as running the underlying query. | Sub-millisecond scan of pre-computed rows. |
| **Disk storage** | Zero bytes of tuple storage. | Full physical table + its own indexes. |
| **Indexing** | Index the underlying **base tables**. | Create indexes **directly on the MV**. |

### Cross-Engine Support

PostgreSQL requires explicit `REFRESH` (typically scheduled via `pg_cron` or triggered at the end of an ETL batch). Oracle supports incremental fast refresh, SQL Server calls them *Indexed Views* (auto-updated synchronously on write), and MySQL/SQLite emulate them using a physical summary table refreshed in a transaction.

## 💡 Tips & Tricks

- **Operations**: Always create a `UNIQUE` index immediately after `CREATE MATERIALIZED VIEW` so you can always use `REFRESH MATERIALIZED VIEW CONCURRENTLY` without blocking live traffic.
- **Performance**: Add secondary B-tree indexes directly onto a materialized view for columns your dashboard filters or sorts on (`WHERE city = 'NYC' ORDER BY month DESC`).
- **Debug**: Run `EXPLAIN (ANALYZE, BUFFERS)` on queries filtering a regular view; if your outer `WHERE` isn't pushed into the base-table index scan, a `GROUP BY`, `DISTINCT`, or window function inside the view is acting as an optimization fence.
- **Safety**: Add `WITH (security_invoker = true)` (PostgreSQL 15+) on views over Row-Level Security tables so callers don't accidentally bypass RLS via the view owner's privileges.
- **Idiom**: Use `CREATE MATERIALIZED VIEW ... WITH NO DATA` in schema migrations so deployments complete in milliseconds, then run `REFRESH MATERIALIZED VIEW` asynchronously in a background job.

## ⚠️ Edge Cases & Gotchas

- **`CONCURRENTLY` Fails on NULLs or Duplicates**: `REFRESH MATERIALIZED VIEW CONCURRENTLY` requires a `UNIQUE` index **without** a `WHERE` clause, and fails if the refreshed query emits duplicate keys (or multiple `NULL`s in the unique key columns).
- **Schema Freeze on `SELECT *`**: `CREATE VIEW v AS SELECT * FROM users` freezes the column list at view creation time; columns added to `users` later do **not** appear in `v` until you recreate the view.
- **`CREATE OR REPLACE VIEW` Column Rules**: You can append *new* columns to the end of an existing regular view, whereas renaming, reordering, dropping, or changing types of existing columns requires `DROP VIEW` + `CREATE VIEW`.
- **Cascading Drops**: Running `DROP TABLE orders CASCADE` silently drops every view and materialized view built on top of `orders` — always check dependent objects before using `CASCADE` in migrations!
- **`CONCURRENTLY` Cannot Run Inside a Transaction**: Like `VACUUM`, `REFRESH MATERIALIZED VIEW CONCURRENTLY` errors if called inside an explicit `BEGIN ... COMMIT` block (use non-concurrent `REFRESH` or run outside a transaction).

## 🔍 Spot the Bug

An engineer deploys this materialized view and schedules `REFRESH MATERIALIZED VIEW CONCURRENTLY` every 15 minutes, yet every single scheduled refresh crashes with an error. What are the two bugs?

::code-wrapper{language="sql"}
```sql
CREATE MATERIALIZED VIEW active_rep_totals AS
  SELECT region, sales_rep_id, sum(amount) AS total
  FROM deals
  WHERE region IS NOT NULL
  GROUP BY region, sales_rep_id;

CREATE UNIQUE INDEX active_rep_region_idx
  ON active_rep_totals (region) WHERE total > 0;

REFRESH MATERIALIZED VIEW CONCURRENTLY active_rep_totals;
```
::

<details>
<summary>Answer</summary>

Two rules of `REFRESH MATERIALIZED VIEW CONCURRENTLY` are broken:

1. **Wrong granularity**: The query groups by `(region, sales_rep_id)`, so `region` alone is **not unique** whenever two reps share a region.
2. **Partial index forbidden**: PostgreSQL forbids partial indexes (`WHERE total > 0`) from serving as the row-identity index for `CONCURRENTLY` — the unique index must cover *every* row in the materialized view. And if `sales_rep_id` can be `NULL`, coalesce or filter it because `CONCURRENTLY` cannot diff two `NULL` key rows.

::code-wrapper{language="sql"}
```sql
DROP INDEX active_rep_region_idx;

CREATE UNIQUE INDEX active_rep_totals_pk_idx
  ON active_rep_totals (region, sales_rep_id);

REFRESH MATERIALIZED VIEW CONCURRENTLY active_rep_totals;
```
::

</details>
