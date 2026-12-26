---
title: "11 — Tables, Schemas & DDL"
description: "`CREATE`/`ALTER`/`DROP`, schemas, temporary tables."
section: "Intermediate"
tags: ["tables", "ddl"]
---

# 11 — Tables, Schemas & DDL

Data Definition Language (`CREATE`, `ALTER`, `DROP`, `TRUNCATE`) builds the physical contract your application lives on — and in a live 24/7 production database, a careless `ALTER TABLE` is the fastest way to trigger a 30-minute site-wide outage. Beginners treat DDL as static setup scripts; a Principal PostgreSQL Architect pictures every DDL statement in terms of **catalog metadata updates vs full heap rewrites** and **heavy `ACCESS EXCLUSIVE` locks vs online `NOT VALID` rollouts**. Mastering schemas, identity columns, named constraints, and lock-safe migrations lets you evolve billion-row tables with zero downtime.

**Practice goal** · Author production-grade schemas and run zero-downtime `ALTER TABLE` migrations without locking live traffic.

## Quick prediction

What happens in PostgreSQL?

::code-wrapper{language="sql"}
```sql
CREATE TEMP TABLE tickets (id int PRIMARY KEY, note text DEFAULT 'open');
INSERT INTO tickets (id, note) VALUES (1, NULL);
SELECT note FROM tickets WHERE id = 1;
```
::

<details>
<summary>Check your reasoning</summary>

Returns **`NULL`**, not `'open'`. A `DEFAULT` only fires when the column is **omitted** from the `INSERT` list (or explicitly passed the `DEFAULT` keyword). Passing an explicit `NULL` overrides `DEFAULT` completely unless you also declare the column `NOT NULL`!

</details>

## Production `CREATE TABLE` Anatomy

Modern PostgreSQL favors SQL-standard `GENERATED ALWAYS AS IDENTITY` over legacy `BIGSERIAL`, explicit constraint names for clean error logs, and `TIMESTAMPTZ` audit columns:

::code-wrapper{language="sql"}
```sql
CREATE SCHEMA IF NOT EXISTS billing;

CREATE TABLE billing.invoices (
  id          bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  customer_id bigint        NOT NULL,
  invoice_num text          NOT NULL,
  subtotal    numeric(12,2) NOT NULL,
  tax         numeric(12,2) NOT NULL DEFAULT 0,
  total       numeric(12,2) GENERATED ALWAYS AS (subtotal + tax) STORED,
  issued_at   timestamptz   NOT NULL DEFAULT now(),
  CONSTRAINT invoices_customer_fk FOREIGN KEY (customer_id)
    REFERENCES billing.customers (id) ON DELETE RESTRICT,
  CONSTRAINT invoices_unique_num UNIQUE (customer_id, invoice_num),
  CONSTRAINT invoices_non_negative CHECK (subtotal >= 0 AND tax >= 0)
);
```
::

PostgreSQL **does not** automatically index foreign-key columns (only `PRIMARY KEY` and `UNIQUE` create indexes). Always index FKs manually so parent `DELETE`/`UPDATE` checks and joins don't sequential-scan child tables:

::code-wrapper{language="sql"}
```sql
CREATE INDEX invoices_customer_id_idx ON billing.invoices (customer_id);
```
::

### Generated Columns (`STORED` vs `VIRTUAL`)

`GENERATED ALWAYS AS (expr)` enforces derived values at the storage engine level (requiring an **immutable** expression on the same row — no `now()`, no subqueries):

- **`STORED`** (PG 12+): Computed on write, saved on disk, indexable at zero read CPU cost.
- **`VIRTUAL`** (added in PostgreSQL 18!): Computed on the fly during reads with zero disk bloat.

## Schemas, `TEMP`, and `UNLOGGED` Tables

Schemas namespace tables inside a single database (`billing.invoices`, `analytics.events`), resolved via `search_path`. Beyond regular WAL-logged heap tables, PostgreSQL offers two specialized persistence modes:

| Table Kind | Visibility | Crash / WAL Behavior | Best Use Case |
|---|---|---|---|
| Regular `TABLE` | All sessions | Full WAL + crash-safe + replicated | Source-of-truth business data |
| `UNLOGGED TABLE` | All sessions | **Skips WAL** (2–3x faster writes); auto-truncated on crash! | Ephemeral caches, scratch ETL staging |
| `TEMP TABLE` | Current session only (`pg_temp`) | Unlogged, session-local buffers; **not autovacuumed** | Multi-step batch pipelines (`ON COMMIT DROP`) |

::code-wrapper{language="sql"}
```sql
CREATE TEMP TABLE batch_ids (id bigint PRIMARY KEY) ON COMMIT DROP;
INSERT INTO batch_ids SELECT id FROM orders WHERE status = 'expired' LIMIT 5000;
ANALYZE batch_ids; -- Temp tables skip autovacuum; ANALYZE gives the planner accurate row stats!
```
::

## Zero-Downtime `ALTER TABLE` on Live Production Tables

In PostgreSQL, even a fast metadata DDL needs a brief `ACCESS EXCLUSIVE` lock — if a slow report holds `ACCESS SHARE` on the table, your `ALTER TABLE` queues behind it and **blocks every new `SELECT`/`INSERT` behind the queue**! Always set a lock timeout first:

::code-wrapper{language="sql"}
```sql
SET lock_timeout = '3s';
```
::

### What Is Instant vs What Rewrites the Entire Table?

| `ALTER TABLE` Operation | PG 11+ Behavior | Lock / Downtime Risk |
|---|---|---|
| `ADD COLUMN col text` (nullable) | Metadata-only (`pg_attribute`) | Instant |
| `ADD COLUMN col text NOT NULL DEFAULT 'USD'` | Metadata-only (`pg_attrdef`) for **non-volatile** defaults! | Instant |
| `ADD COLUMN id uuid DEFAULT gen_random_uuid()` | **Full table rewrite!** (`VOLATILE` default computes per row) | ❌ Multi-minute outage |
| `ALTER COLUMN col TYPE bigint` | **Full table rewrite** under `ACCESS EXCLUSIVE` | ❌ Multi-minute outage |
| `ADD CONSTRAINT ... CHECK (...)` | Full table scan under `ACCESS EXCLUSIVE` | ❌ Blocks writes during scan |
| `ADD CONSTRAINT ... NOT VALID` + `VALIDATE` | Instant metadata lock, then online background-safe scan! | ✅ Zero-downtime |

### Adding a `VOLATILE` Default or `CHECK` Safely

::code-wrapper{language="sql"}
```sql
-- ❌ Naive: VOLATILE gen_random_uuid() rewrites all 500M rows under ACCESS EXCLUSIVE lock!
ALTER TABLE billing.invoices
  ADD COLUMN public_id uuid NOT NULL DEFAULT gen_random_uuid();
```
::

::code-wrapper{language="sql"}
```sql
-- ✅ Pro Step 1: Metadata-only nullable column + default for FUTURE inserts (instant!)
SET lock_timeout = '3s';
ALTER TABLE billing.invoices ADD COLUMN public_id uuid;
ALTER TABLE billing.invoices ALTER COLUMN public_id SET DEFAULT gen_random_uuid();
```
::

After backfilling existing rows in small ID batches (`WHERE id BETWEEN ... AND public_id IS NULL`), enforce `NOT NULL` without blocking concurrent reads and writes using `NOT VALID` + `VALIDATE CONSTRAINT`:

::code-wrapper{language="sql"}
```sql
-- ✅ Pro Step 2: NOT VALID enforces new writes instantly; VALIDATE scans under SHARE UPDATE EXCLUSIVE
ALTER TABLE billing.invoices
  ADD CONSTRAINT invoices_public_id_nn CHECK (public_id IS NOT NULL) NOT VALID;

ALTER TABLE billing.invoices VALIDATE CONSTRAINT invoices_public_id_nn;
```
::

In PostgreSQL 12+, once a `CHECK (col IS NOT NULL)` constraint is validated, `ALTER TABLE ... ALTER COLUMN public_id SET NOT NULL` skips the full table scan automatically!

## `TRUNCATE` vs `DELETE` & Table Cloning

| Operation | Speed & Mechanism | WAL / MVCC | Triggers & Sequences |
|---|---|---|---|
| `DELETE FROM t` | $O(N)$ row-by-row dead tuples (needs `VACUUM`) | Heavy per-row WAL | Fires `ON DELETE` triggers; sequences untouched |
| `TRUNCATE t` | $O(1)$ unlinks heap file (transactional in PG!) | Minimal WAL | Skips row triggers; `RESTART IDENTITY` resets sequences |

When copying table structures, notice the crucial difference between `CREATE TABLE AS` and `LIKE`:

::code-wrapper{language="sql"}
```sql
-- Copies columns + data ONLY (strips PRIMARY KEY, NOT NULL defaults, CHECKs, and indexes!)
CREATE TABLE billing.invoices_2026_snap AS
SELECT * FROM billing.invoices WHERE issued_at >= '2026-01-01';

-- Copies full structure INCLUDING constraints, defaults, and indexes (zero rows)
CREATE TABLE billing.invoices_archive (LIKE billing.invoices INCLUDING ALL);
```
::

## 💡 Tips & Tricks

- **Operations**: Prefix every production migration transaction with `SET lock_timeout = '3s';` and `SET statement_timeout = '60s';` so a blocked lock fails fast and retries instead of piling up 500 app connections.
- **Idiom**: Prefer `GENERATED ALWAYS AS IDENTITY` over `BIGSERIAL` — identity sequences belong directly to the column (dropping automatically with it) and block accidental manual ID overrides unless `OVERRIDING SYSTEM VALUE` is specified.
- **Clarity**: Name every table constraint (`CONSTRAINT orders_amount_positive CHECK (...)`) so application logs show self-explanatory business failures.
- **Performance**: Always run `ANALYZE my_temp_table;` immediately after bulk-loading a `TEMP TABLE` — autovacuum cannot see session-local temp buffers, so without `ANALYZE` the planner guesses default row counts and picks terrible nested loops.
- **Safety**: Check `pg_depend` before ever running `DROP TABLE ... CASCADE` or `TRUNCATE ... CASCADE`; `CASCADE` silently drops downstream views or wipes child FK tables!

## ⚠️ Edge Cases & Gotchas

- **Lock-Queue Amplification**: A 2-millisecond `ALTER TABLE ADD COLUMN` waiting behind a 10-minute analytics `SELECT` blocks **all subsequent `SELECT`s and `UPDATE`s** on that table for 10 minutes because `ACCESS EXCLUSIVE` queues ahead of new `ACCESS SHARE` readers!
- **`DROP COLUMN` Does Not Free Disk**: `ALTER TABLE t DROP COLUMN blob_data` only hides the column in `pg_attribute`; old rows keep those bytes on disk until updated or rewritten.
- **`TEMP TABLE` Shadowing**: `pg_temp` sits **ahead** of `public` in PostgreSQL's `search_path`. Running `CREATE TEMP TABLE users (...)` silently hides `public.users` for the rest of that connection's lifetime (catastrophic with session-pooled connections!).
- **`IF NOT EXISTS` Masks Schema Drift**: `CREATE TABLE IF NOT EXISTS users (...)` succeeds with a `NOTICE` even if the existing `users` table is missing half the columns in your DDL.
- **`TRUNCATE` Transactionality Divergence**: PostgreSQL can `ROLLBACK` a `TRUNCATE` inside `BEGIN ... ROLLBACK;`, whereas MySQL and Oracle issue an **implicit `COMMIT`** that makes `TRUNCATE` irreversible!

## 🔍 Spot the Bug

A developer runs a tiny metadata-only `ALTER TABLE` during peak traffic. Even though adding a nullable column takes `< 1 ms`, every API request reading `orders` freezes and times out for 4 minutes. Why?

::code-wrapper{language="sql"}
```sql
-- Background BI job already running for 4 minutes:
-- SELECT customer_id, SUM(amount) FROM orders GROUP BY customer_id;

-- Migration runs without lock_timeout:
ALTER TABLE orders ADD COLUMN coupon_code text;
```
::

<details>
<summary>Answer</summary>

`ALTER TABLE ... ADD COLUMN` requires an **`ACCESS EXCLUSIVE` lock** for a split second to update system catalogs. Because the 4-minute BI query holds an `ACCESS SHARE` lock on `orders`, `ALTER TABLE` enters the lock wait queue. PostgreSQL's lock manager prevents starvation by blocking **every newly arriving `SELECT`, `INSERT`, and `UPDATE`** behind the waiting `ACCESS EXCLUSIVE` request — freezing the entire application for 4 minutes!

**Fix**: Always guard live DDL with a short `lock_timeout` and retry loop so it aborts immediately if a long reader is active:

::code-wrapper{language="sql"}
```sql
SET LOCAL lock_timeout = '2s';
ALTER TABLE orders ADD COLUMN coupon_code text;
```
::

</details>
