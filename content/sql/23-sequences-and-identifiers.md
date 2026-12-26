---
title: "23 — Sequences & Identifiers"
description: "`SERIAL`/`IDENTITY`/`SEQUENCE`, gaps, `currval`/`nextval`."
section: "Advanced"
tags: ["sequences", "identifiers"]
---

# 23 — Sequences & Identifiers

Every primary key choice echoes across your entire schema: every foreign key, every secondary index entry, and every join buffer stores or compares that identifier millions of times. PostgreSQL offers SQL-standard `IDENTITY` sequences for compact 8-byte monotonic integers and time-ordered `UUID`s (`uuidv7()`) for distributed client generation—while still carrying legacy `SERIAL` macros that trip teams up during migrations and failovers. Under the hood, a pro pictures a `SEQUENCE` as a **non-transactional atomic counter** intentionally decoupled from `ROLLBACK`: advancing `nextval()` outside MVCC transaction locks lets thousands of concurrent sessions insert without queuing behind one another, trading strict gapless numbering for massive write throughput.

**Practice goal** · Prefer `BIGINT ... AS IDENTITY` (or `uuidv7()`) over `SERIAL`, locate sequences dynamically without hardcoding names, and prevent post-migration duplicate-key outages.

## Quick prediction

What happens in PostgreSQL?

::code-wrapper{language="sql"}
```sql
CREATE TABLE audit_events (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid()
);
SELECT pg_get_serial_sequence('audit_events', 'id');
```
::

<details>
<summary>Check your reasoning</summary>

Returns **`NULL`**. `pg_get_serial_sequence` inspects `pg_depend` for an owned sequence attached to an `IDENTITY` or `SERIAL` column; columns using `UUID` defaults (or unowned standalone sequences) return `NULL`. Always use `pg_get_serial_sequence` instead of guessing `'<table>_<col>_seq'`, and check for `NULL` in dynamic scripts!

</details>

---

## `SEQUENCE`: Why Gaps Are a Feature, Not a Bug

A sequence is a lightweight single-row relation operated via `nextval()`, `currval()`, and `setval()`. Crucially, **`nextval()` never rolls back**:

::code-wrapper{language="sql"}
```sql
CREATE SEQUENCE order_num_seq START WITH 1000 INCREMENT BY 1 CACHE 100;

BEGIN;
SELECT nextval('order_num_seq');   -- returns 1000
ROLLBACK;

SELECT nextval('order_num_seq');   -- returns 1001! (1000 is permanently skipped)
```
::

Why doesn't `ROLLBACK` put `1000` back? If it did, Transaction A would have to hold an exclusive lock on the sequence until `COMMIT`, forcing every concurrent `INSERT` across your entire app to wait single-file! Sequences guarantee **uniqueness**, never consecutiveness.

- **`currval('seq')` is Session-Local**: It returns the most recent value *your current connection* obtained via `nextval('seq')`—unaffected by other concurrent sessions—and throws an error if your session hasn't called `nextval` yet.

---

## Legacy `SERIAL` vs Modern `GENERATED ... AS IDENTITY`

`SERIAL` is **not a real data type**—it is an old Postgres syntax macro that creates an `INTEGER` (32-bit, overflowing at ~2.14 billion!) plus a loosely attached sequence. For all new integer primary keys, use SQL-standard **`BIGINT GENERATED ALWAYS AS IDENTITY`**:

| Feature | `SERIAL` / `BIGSERIAL` (Legacy) | `BIGINT GENERATED ALWAYS AS IDENTITY` |
|---|---|---|
| SQL Standard | ❌ Postgres macro | ✅ Standard SQL (PostgreSQL 10+) |
| 32-bit overflow trap | ⚠️ `SERIAL` caps at `2,147,483,647` | ✅ Explicit `BIGINT` (`9.22 × 10^18`) |
| Manual ID injection | ⚠️ Silently allowed (causes later collisions!) | ✅ Blocked unless `OVERRIDING SYSTEM VALUE` |
| Schema management | Awkward sequence renaming / orphan risk | Clean `ALTER COLUMN id RESTART WITH ...` |

::code-wrapper{language="sql"}
```sql
-- ❌ Legacy: 32-bit SERIAL overflows at 2.1B rows and permits accidental manual IDs
CREATE TABLE legacy_users (id SERIAL PRIMARY KEY, email TEXT NOT NULL);

-- ✅ Modern Pro Default: 64-bit BIGINT IDENTITY blocks accidental manual ID collisions
CREATE TABLE users (
  id BIGINT GENERATED ALWAYS AS IDENTITY (CACHE 100) PRIMARY KEY,
  email TEXT NOT NULL
);
```
::

When a legitimate data migration needs to insert explicit IDs into a `GENERATED ALWAYS` table, use the explicit escape hatch **`OVERRIDING SYSTEM VALUE`**:

::code-wrapper{language="sql"}
```sql
INSERT INTO users (id, email)
OVERRIDING SYSTEM VALUE
VALUES (42, 'ada@example.com');
```
::

---

## Primary Key Sizing & Distributed UUIDs (`UUIDv7` vs `UUIDv4`)

| Strategy | Size | B-Tree Write Locality | Best Use Case |
|---|---|---|---|
| `BIGINT ... IDENTITY` | **8 bytes** | ✅ Sequential right-edge append | Default for 90% of single-primary OLTP tables |
| `UUID` (`uuidv7()`, PG 18+) | **16 bytes** | ✅ Time-ordered right-edge append | Distributed / client-generated IDs, opaque URLs |
| `UUID` (`gen_random_uuid()`, v4) | **16 bytes** | ❌ Random page splits & cache thrash | Unpredictable tokens where creation timestamp must stay hidden |

Random **UUIDv4** values scatter inserts across every leaf page of a B-tree index, dirtying the entire buffer pool and bloating index pages via 50/50 page splits. **UUIDv7** embeds a 48-bit millisecond timestamp in the high bits—giving you globally unique 128-bit IDs that still append sequentially like `BIGINT`! (Native `uuidv7()` ships built-in starting in PostgreSQL 18; on PG 13–17, generate UUIDv7 in your application SDK.)

::code-wrapper{language="sql"}
```sql
-- PostgreSQL 18+: native time-ordered UUIDv7 avoids random B-tree page splits
CREATE TABLE webhook_deliveries (
  id UUID PRIMARY KEY DEFAULT uuidv7(),
  payload JSONB NOT NULL
);
```
::

---

## Post-Migration Sequence Desync & `setval`

Whenever `COPY` or explicit-ID `INSERT` loads historical rows (`1..10000`), **the sequence does not advance**. The very next normal `INSERT` calls `nextval()`, gets `1`, and crashes with `duplicate key value violates unique constraint`!

### ❌ Naive vs ✅ Pro: Empty-Table-Safe Sequence Reset

Calling `setval(seq, (SELECT max(id) FROM users))` has a subtle trap on an **empty table**: `max(id)` is `NULL`, and `setval(seq, 0)` throws an out-of-bounds error when `MINVALUE` is `1`! Pass the 3rd boolean argument `is_called`:

::code-wrapper{language="sql"}
```sql
-- ❌ Fragile: returns NULL on an empty table (leaving sequence untouched or crashing on 0)
SELECT setval('users_id_seq', (SELECT max(id) FROM users));

-- ✅ Pro: dynamic sequence lookup + empty-table safe via 3-arg setval(seq, val, is_called)
SELECT setval(
  pg_get_serial_sequence('users', 'id'),
  coalesce((SELECT max(id) FROM users), 1),
  EXISTS (SELECT 1 FROM users)   -- false when empty -> next nextval() returns 1!
);
```
::

---

## When Legal Rules Require Zero Gaps (Invoice Numbers)

Never try to "fill gaps" in primary keys—reusing a deleted user's ID can associate orphaned logs with a stranger, and gap-hunting serializes inserts. When tax law demands strictly consecutive invoice numbers (`INV-2026-0001`, `0002`...), keep `id BIGINT IDENTITY` as the fast primary key and allocate human invoice numbers from a dedicated counter row locked transactionally:

::code-wrapper{language="sql"}
```sql
CREATE TABLE invoice_counters (
  tenant_id BIGINT PRIMARY KEY,
  last_num BIGINT NOT NULL DEFAULT 0
);

-- Runs inside the invoice-creation transaction; rolls back cleanly if the txn aborts!
UPDATE invoice_counters
SET last_num = last_num + 1
WHERE tenant_id = $1
RETURNING last_num;
```
::

---

## 💡 Tips & Tricks

- **Performance**: Set `CACHE 100` (or `CACHE 1000` on extreme ingest tables) on hot `IDENTITY` sequences so each backend pre-allocates a batch of IDs in memory instead of contending on the shared sequence buffer page on every single row.
- **Operations**: Never check integer exhaustion by eyeballing recent IDs—monitor `pg_sequences` (`last_value / max_value`) in production alerting so legacy 32-bit `INTEGER` / `SERIAL` columns are migrated to `BIGINT` long before hitting `2.14B`.
- **Idiom**: Use `INSERT INTO orders (...) VALUES (...) RETURNING id;` to capture newly generated IDs in a single round-trip instead of issuing a follow-up `SELECT currval(...)` query.
- **Reliability**: Logical replication (unlike physical streaming replication) did not historically synchronize sequence positions prior to newer Postgres synchronization tooling—always run an automated `setval(..., max(id))` sweep across all tables during logical-failover cutovers!
- **Portability**: `GENERATED ... AS IDENTITY` is standard SQL (PostgreSQL, Oracle, DB2). MySQL uses `BIGINT AUTO_INCREMENT`, SQLite uses `INTEGER PRIMARY KEY`, and SQL Server uses `BIGINT IDENTITY(1,1)`.

---

## ⚠️ Edge Cases & Gotchas

- **2-Arg vs 3-Arg `setval` Off-by-One**: `setval(seq, 100)` (default `is_called = true`) makes the *next* `nextval()` return **`101`**, whereas `setval(seq, 100, false)` makes the *next* `nextval()` return **`100`**. Mixing them up during migrations causes either an immediate duplicate-key collision on `100` or an unexpected skipped ID.
- **`GRANT INSERT` Does Not Grant Sequence `USAGE`**: Granting `INSERT ON TABLE orders TO app_user` on a `SERIAL` or custom-sequence table still fails with `permission denied for sequence` unless you also run:

::code-wrapper{language="sql"}
```sql
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO app_user;
```
::

- **`ON CONFLICT DO NOTHING` Burns Sequence IDs**: Every row proposed to `INSERT ... ON CONFLICT DO NOTHING` evaluates `DEFAULT nextval(...)` *before* checking uniqueness! A cron job polling 100,000 duplicate rows every 5 minutes burns **28.8 million sequence IDs per day** even when zero new rows are inserted—exhausting a 32-bit `SERIAL` in 74 days! Filter existing rows with `WHERE NOT EXISTS` before inserting, and always use `BIGINT`.
- **Never Enable `CYCLE` on Primary Key Sequences**: `ALTER SEQUENCE ... CYCLE` wraps back to `1` upon hitting `MAXVALUE`, causing catastrophic duplicate-key outages against existing rows. Leave the default `NO CYCLE` intact.

---

## 🔍 Spot the Bug

A data engineer imports 500 seed rows (`id` 1 through 500) into an `IDENTITY` table, then resets the sequence so normal app traffic can resume:

::code-wrapper{language="sql"}
```sql
COPY categories (id, name) FROM '/tmp/seed_categories.csv' WITH (FORMAT csv, HEADER true);

SELECT setval(
  pg_get_serial_sequence('categories', 'id'),
  (SELECT max(id) FROM categories),
  false
);

INSERT INTO categories (name) VALUES ('Electronics');
```
::

Why does that very first `INSERT INTO categories (name) VALUES ('Electronics')` crash with `ERROR: duplicate key value violates unique constraint "categories_pkey"`?

<details>
<summary>Answer</summary>

Passing **`false`** as the third argument (`is_called = false`) tells PostgreSQL that `max(id)` (`500`) has **not been consumed yet**—so the very next `nextval()` returns **`500`**, colliding directly with imported row `id = 500`!

Pass **`true`** (when rows exist) so `500` is marked already consumed and the next `nextval()` returns **`501`**:

::code-wrapper{language="sql"}
```sql
SELECT setval(
  pg_get_serial_sequence('categories', 'id'),
  coalesce((SELECT max(id) FROM categories), 1),
  EXISTS (SELECT 1 FROM categories)   -- true here -> next nextval() returns 501!
);
```
::

</details>
