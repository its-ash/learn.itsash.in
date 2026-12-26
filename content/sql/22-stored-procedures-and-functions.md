---
title: "22 — Stored Procedures & Functions"
description: "`FUNCTION` vs `PROCEDURE`, PL/pgSQL, volatility."
section: "Advanced"
tags: ["stored", "procedures", "functions"]
---

# 22 — Stored Procedures & Functions

Pushing reusable expressions or multi-batch maintenance loops into PostgreSQL eliminates network round-trips, but picking the wrong routine type or lying to the query planner can silently corrupt indexes or stall query plans. PostgreSQL draws a crisp line between **functions** (evaluated inside SQL expressions, returning scalars or tables inside the caller's snapshot) and **procedures** (invoked standalone via `CALL`, able to `COMMIT` or `ROLLBACK` between batches). Under the hood, a pro pictures `LANGUAGE sql` functions as **transparent macros** the query planner can inline directly into an outer join plan, whereas `LANGUAGE plpgsql` functions execute as **opaque procedural black boxes**—and every `EXCEPTION` block inside a loop allocates a heavyweight subtransaction savepoint.

**Practice goal** · Pick `FUNCTION` vs `PROCEDURE`, label volatility (`IMMUTABLE` / `STABLE` / `VOLATILE`) honestly, and eliminate variable shadowing, planner opacity, and `search_path` hijacks.

## Quick prediction

What happens in PostgreSQL?

::code-wrapper{language="sql"}
```sql
SELECT greatest(NULL::int, 2, 5)          AS pg_greatest,
       coalesce(NULL::int, NULL::int, -1) AS fallback;
```
::

<details>
<summary>Check your reasoning</summary>

`pg_greatest` returns **`5`**! Unlike the SQL standard (and MySQL/Oracle, where `GREATEST(NULL, 2)` returns `NULL`), PostgreSQL's `greatest()` and `least()` ignore `NULL` inputs and return `NULL` **only** when every argument is `NULL`. When authoring custom functions, declare `STRICT` (`RETURNS NULL ON NULL INPUT`) explicitly whenever `NULL` in must guarantee `NULL` out.

</details>

---

## `FUNCTION` vs `PROCEDURE`

| Capability | `FUNCTION` | `PROCEDURE` (PostgreSQL 11+) |
|---|---|---|
| Invocation | Inside SQL (`SELECT f(x)`, `FROM f()`, `WHERE`, indexes) | Standalone `CALL p(x);` only |
| Return value | Scalar, composite, `SETOF`, or `RETURNS TABLE(...)` | No rowset return (`INOUT` arguments only) |
| Transaction control | ❌ Forbidden (runs inside caller's transaction) | ✅ Can `COMMIT;` and `ROLLBACK;` mid-loop |
| Best fit | Pure transforms, parameterized views, trigger hooks | Chunked archival/backfills that commit every $N$ rows |

---

## `LANGUAGE sql` Inlining vs `LANGUAGE plpgsql` Black Boxes

Whenever a function wraps a single query or pure expression, write it in **`LANGUAGE sql`** (or SQL-standard `BEGIN ATOMIC ... END` in PostgreSQL 14+), **not** `LANGUAGE plpgsql`. The optimizer can inline `LANGUAGE sql` bodies straight into the calling query, pushing predicates into indexes!

::code-wrapper{language="sql"}
```sql
-- ❌ Naive: plpgsql + omitted volatility (defaults to VOLATILE!) blocks inlining
CREATE OR REPLACE FUNCTION norm_email(raw TEXT) RETURNS TEXT AS $$
BEGIN
  RETURN lower(trim(raw));
END;
$$ LANGUAGE plpgsql;

-- ✅ Pro: LANGUAGE sql + IMMUTABLE + STRICT inlines at zero call overhead
CREATE OR REPLACE FUNCTION norm_email(raw TEXT)
RETURNS TEXT LANGUAGE sql IMMUTABLE STRICT PARALLEL SAFE
RETURN lower(trim(raw));
```
::

Use `RETURNS TABLE` in `LANGUAGE sql` to build parameterized views that still inline cleanly into outer `JOIN` and `WHERE` clauses:

::code-wrapper{language="sql"}
```sql
CREATE OR REPLACE FUNCTION active_orders_for(p_customer_id BIGINT)
RETURNS TABLE (order_id BIGINT, amount NUMERIC, created_at TIMESTAMPTZ)
LANGUAGE sql STABLE
AS $$
  SELECT o.id, o.amount, o.created_at
  FROM orders o
  WHERE o.customer_id = p_customer_id AND o.status = 'active';
$$;
```
::

---

## Volatility Contracts: Lying Corrupts Indexes

PostgreSQL **trusts** your volatility label without verifying it. Mislabeling a table-reading function as `IMMUTABLE` causes silent index corruption!

| Volatility | Contract | Reads Tables? | Allowed in Indexes? |
|---|---|---|---|
| `IMMUTABLE` | Same inputs yield identical output **forever** (`lower(x)`, math) | ❌ Never | ✅ Yes |
| `STABLE` | Consistent within a single SQL statement (`now()`, `SELECT` lookups) | ✅ Read-only | ❌ No (can use in index scan *filter* argument) |
| `VOLATILE` *(default)* | Can change on every call or mutate state (`random()`, `nextval()`, `INSERT`) | ✅ Reads & writes | ❌ No (re-evaluated per row!) |

### ❌ Naive vs ✅ Pro: Indexing Computed Values

::code-wrapper{language="sql"}
```sql
-- ❌ Broken: reads a table yet lies with IMMUTABLE -> index goes silently STALE on updates!
CREATE FUNCTION tier_label(uid BIGINT) RETURNS TEXT LANGUAGE sql IMMUTABLE AS $$
  SELECT tier FROM memberships WHERE user_id = uid;
$$;
```
::

Mark table-reading functions **`STABLE`**, and for single-table computed columns that need indexing, use a **`GENERATED` column** instead of a function:

::code-wrapper{language="sql"}
```sql
-- ✅ Pro: generated column stays 100% synchronized with B-tree indexes automatically
ALTER TABLE users
  ADD COLUMN full_name TEXT GENERATED ALWAYS AS (first_name || ' ' || last_name) STORED;
CREATE INDEX users_full_name_idx ON users (full_name);
```
::

---

## PL/pgSQL Essentials & `SELECT ... INTO STRICT`

When you genuinely need variables, branching, or loops, use `plpgsql`. Plain `SELECT ... INTO` silently assigns `NULL` on zero rows and silently discards extra rows when multiple match—use **`INTO STRICT`** when expecting exactly one row:

::code-wrapper{language="sql"}
```sql
CREATE OR REPLACE FUNCTION get_order_owner(p_order_id BIGINT)
RETURNS BIGINT LANGUAGE plpgsql STABLE AS $$
DECLARE
  v_owner_id orders.customer_id%TYPE;   -- %TYPE tracks future column type migrations!
BEGIN
  SELECT o.customer_id INTO STRICT v_owner_id
  FROM orders o
  WHERE o.id = p_order_id;              -- throws NO_DATA_FOUND or TOO_MANY_ROWS if != 1 row
  RETURN v_owner_id;
END;
$$;
```
::

---

## Procedures: Batched Maintenance With `COMMIT`

Deleting 20 million expired rows inside a single function holds row locks for minutes and bloats WAL/autovacuum. A **`PROCEDURE`** commits small batches iteratively so locks release every few milliseconds:

::code-wrapper{language="sql"}
```sql
CREATE OR REPLACE PROCEDURE purge_expired_sessions(p_batch_size INT DEFAULT 5000)
LANGUAGE plpgsql AS $$
DECLARE
  v_deleted INT;
BEGIN
  LOOP
    DELETE FROM sessions
    WHERE id IN (
      SELECT id FROM sessions WHERE expires_at < now() LIMIT p_batch_size FOR UPDATE SKIP LOCKED
    );
    GET DIAGNOSTICS v_deleted = ROW_COUNT;
    COMMIT;                             -- commits batch & releases locks immediately!
    EXIT WHEN v_deleted < p_batch_size;
  END LOOP;
END;
$$;

CALL purge_expired_sessions(5000);
```
::

---

## The Hidden Subtransaction Tax of `EXCEPTION` Blocks

Every `BEGIN ... EXCEPTION WHEN ... END` block in PL/pgSQL allocates an internal **subtransaction (savepoint)** on entry—even when no error occurs! Under high concurrency, calling a subtransaction-wrapped function thousands of times per second causes severe `SubtransSLRU` lock contention across the entire database.

::code-wrapper{language="sql"}
```sql
-- ❌ Slow & dangerous at scale: allocates a subtransaction savepoint on EVERY row!
BEGIN
  INSERT INTO user_tags (user_id, tag) VALUES (p_uid, p_tag);
EXCEPTION WHEN unique_violation THEN
  NULL;
END;

-- ✅ Pro: zero-subtransaction conflict handling in pure SQL
INSERT INTO user_tags (user_id, tag) VALUES (p_uid, p_tag)
ON CONFLICT (user_id, tag) DO NOTHING;
```
::

Reserve `EXCEPTION` blocks strictly for coarse batch boundaries or rare outer error logging where SQL `CASE` / `NULLIF` / `ON CONFLICT` cannot express the check.

---

## `SECURITY DEFINER` & `search_path` Hijacking

By default, routines run as `SECURITY INVOKER` (caller's permissions). `SECURITY DEFINER` runs with the **function owner's** elevated permissions—which lets an attacker hijack unqualified function or table calls via `pg_temp` unless you lock `search_path`!

::code-wrapper{language="sql"}
```sql
CREATE OR REPLACE FUNCTION read_masked_ssn(p_emp_id BIGINT)
RETURNS TEXT
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = hr_private, pg_temp   -- CRITICAL: pins schema & puts pg_temp LAST!
AS $$
  SELECT right(ssn, 4) FROM hr_private.employees
  WHERE id = p_emp_id AND id = current_setting('app.user_id', true)::bigint;
$$;

REVOKE ALL ON FUNCTION read_masked_ssn(BIGINT) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION read_masked_ssn(BIGINT) TO app_authenticated;
```
::

---

## 💡 Tips & Tricks

- **Safety**: Prefix all PL/pgSQL parameters with `p_` (`p_user_id`) and local variables with `v_` (`v_total`)—otherwise a parameter named `user_id` collides with column `user_id` inside `WHERE user_id = user_id`, causing an ambiguous-reference error (or silently matching every row!).
- **Performance**: Always annotate pure helper functions with `PARALLEL SAFE` alongside `IMMUTABLE` or `STABLE`. Functions default to `PARALLEL UNSAFE`, which silently disables parallel query workers across the entire query!
- **Schema Evolution**: Remember that `CREATE OR REPLACE FUNCTION f(INT)` followed by `CREATE OR REPLACE FUNCTION f(BIGINT)` does **not** replace the old function—it creates a second overloaded function! Explicitly `DROP FUNCTION` old signatures in migrations.
- **Idiom**: Use PostgreSQL 14+ SQL-standard `RETURN expr;` / `BEGIN ATOMIC ... END;` bodies instead of string-quoted `$$ ... $$` when possible—PostgreSQL tracks table/column dependencies at creation time instead of letting dropped columns break functions silently at runtime.
- **Portability**: Procedures with internal `COMMIT` work in PostgreSQL 11+, Oracle, and DB2; in SQL Server and MySQL, transactions inside procedures behave differently when nested inside an outer caller transaction.

---

## ⚠️ Edge Cases & Gotchas

- **Default `VOLATILE` Kills Index Scans in `WHERE`**: If you write `WHERE created_at >= start_of_fiscal_year()` and forget to mark `start_of_fiscal_year()` as `STABLE`, Postgres treats it as `VOLATILE`, re-executes it on every single row, and refuses to use a B-tree index range scan on `created_at`!
- **`PERFORM` vs `SELECT` in PL/pgSQL**: Running a bare `SELECT pg_notify('ch', 'hi');` inside `plpgsql` throws `ERROR: query has no destination for result data`. Replace `SELECT` with **`PERFORM`** whenever discarding a query's return value:

::code-wrapper{language="sql"}
```sql
PERFORM pg_notify('order_events', p_order_id::text);
```
::

- **Time-Zone Dependence Breaks `IMMUTABLE`**: Extracting a date from a `TIMESTAMPTZ` (`ts::date` or `date_trunc('day', ts)`) depends on the session's `TimeZone` setting, making it **`STABLE`**, not `IMMUTABLE`! Pass an explicit zone (`date_trunc('day', ts AT TIME ZONE 'UTC')`) when you need a genuinely `IMMUTABLE` expression.
- **`CALL` Inside an Outer Transaction Cannot `COMMIT`**: If your application ORM wraps `CALL purge_expired_sessions()` inside an explicit `BEGIN ... COMMIT` block, the procedure's internal `COMMIT;` immediately throws `ERROR: invalid transaction termination`! Run transaction-controlling procedures in autocommit mode.

---

## 🔍 Spot the Bug

An engineer writes a cleanup function to delete all orders for a single cancelled customer, tests it, and horrifiedly discovers it **wiped every row in the `orders` table** (under `#variable_conflict use_variable` or legacy configs) or crashed with an ambiguity error:

::code-wrapper{language="sql"}
```sql
CREATE OR REPLACE FUNCTION delete_customer_orders(customer_id BIGINT)
RETURNS INT LANGUAGE plpgsql AS $$
DECLARE
  deleted_count INT;
BEGIN
  DELETE FROM orders WHERE customer_id = customer_id;
  GET DIAGNOSTICS deleted_count = ROW_COUNT;
  RETURN deleted_count;
END;
$$;
```
::

Spot the bug in `WHERE customer_id = customer_id` and show the watertight fix.

<details>
<summary>Answer</summary>

The parameter name **`customer_id` matches the table column `orders.customer_id`**! Depending on `plpgsql.variable_conflict`, PostgreSQL either raises `column reference "customer_id" is ambiguous` (default) or—if `use_variable` / `use_column` was configured—evaluates `customer_id = customer_id` as `TRUE` for every non-null row and **deletes the entire table**!

Prefix parameters (`p_customer_id`) and table-qualify column names (`o.customer_id`):

::code-wrapper{language="sql"}
```sql
CREATE OR REPLACE FUNCTION delete_customer_orders(p_customer_id BIGINT)
RETURNS INT LANGUAGE plpgsql AS $$
DECLARE
  v_deleted_count INT;
BEGIN
  DELETE FROM orders o WHERE o.customer_id = p_customer_id;
  GET DIAGNOSTICS v_deleted_count = ROW_COUNT;
  RETURN v_deleted_count;
END;
$$;
```
::

</details>
