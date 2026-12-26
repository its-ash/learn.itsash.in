---
title: "21 — Triggers & Events"
description: "`BEFORE`/`AFTER`, statement vs row, audit tables."
section: "Advanced"
tags: ["triggers", "events"]
---

# 21 — Triggers & Events

Sometimes an invariant must hold no matter who touches a table—whether a row arrives from your web API, a cron batch script, or an engineer running an emergency `psql` hotfix at 2 AM. Triggers bind server-side functions directly to table write events (`INSERT`, `UPDATE`, `DELETE`, `TRUNCATE`) so cross-cutting concerns like `updated_at` timestamps and tamper-evident audit trails fire automatically inside the same ACID transaction. Under the hood, a pro pictures triggers as **invisible synchronous hooks inside the executor pipeline**: `BEFORE` row hooks intercept and mutate the incoming tuple in memory before it hits heap pages, while `AFTER` hooks run once heap and constraint checks succeed—meaning hidden logic or per-row overhead can silently stall bulk writes if misused.

**Practice goal** · Choose `BEFORE` vs `AFTER` and `ROW` vs `STATEMENT` transition tables accurately, and avoid no-op fires and timestamp ties.

## Quick prediction

What happens in PostgreSQL when two separate `UPDATE` statements run inside the **same** `BEGIN ... COMMIT` transaction?

::code-wrapper{language="sql"}
```sql
BEGIN;
SELECT now() = transaction_timestamp() AS now_is_frozen,
       now() = clock_timestamp()       AS equals_wall_clock;
COMMIT;
```
::

<details>
<summary>Check your reasoning</summary>

`now_is_frozen` is **`true`**, while `equals_wall_clock` is almost always **`false`**. In PostgreSQL, `now()` and `CURRENT_TIMESTAMP` freeze at the **start of the transaction**! Audit triggers using `now()` stamp every change in a multi-step transaction with the exact same timestamp—always order audit logs by an `IDENTITY` primary key (or pair with `clock_timestamp()`), never by `changed_at` alone.

</details>

---

## The Two-Object Model: Trigger Function + Trigger Binding

PostgreSQL separates *what* runs from *when* it runs:

1. **Trigger Function**: A zero-argument function returning pseudo-type `trigger` (accessing row context via `NEW`, `OLD`, and `TG_*` variables).
2. **Trigger Binding**: Attaches that function to a table's timing (`BEFORE` / `AFTER` / `INSTEAD OF`), events, and granularity (`FOR EACH ROW` / `FOR EACH STATEMENT`).

::code-wrapper{language="sql"}
```sql
CREATE OR REPLACE FUNCTION set_updated_at() RETURNS trigger AS $$
BEGIN
  NEW.updated_at := clock_timestamp();
  RETURN NEW;   -- returning NULL in a BEFORE row trigger silently drops the write!
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER 01_customers_set_updated_at
  BEFORE UPDATE ON customers
  FOR EACH ROW
  WHEN (NEW IS DISTINCT FROM OLD)
  EXECUTE FUNCTION set_updated_at();
```
::

Why `WHEN (NEW IS DISTINCT FROM OLD)`? In PostgreSQL's MVCC engine, `UPDATE customers SET name = name` still writes a new tuple version and fires `UPDATE` triggers. The `WHEN` guard skips the PL/pgSQL function call completely on no-op writes!

---

## `BEFORE` vs `AFTER` & `NEW` / `OLD` Matrix

| Timing & Level | Can Mutate `NEW`? | Returning `NULL` Does What? | Best Use Case |
|---|---|---|---|
| `BEFORE ... FOR EACH ROW` | ✅ Yes | **Silently cancels** the row's write! | Setting `updated_at`, normalizing fields |
| `AFTER ... FOR EACH ROW` | ❌ No (already written) | Ignored | Per-row `pg_notify` or narrow side effects |
| `AFTER ... FOR EACH STATEMENT` | ❌ No (`NEW`/`OLD` unavailable; use `REFERENCING`) | Ignored | High-speed bulk audit logging |
| `INSTEAD OF ... FOR EACH ROW` | N/A (views only) | Skips view action | Making complex multi-table views updatable |

Availability of `NEW` and `OLD` inside `FOR EACH ROW` triggers:

| Event | `NEW` | `OLD` | Safe `BEFORE` Return |
|---|---|---|---|
| `INSERT` | Incoming row | `NULL` | `RETURN NEW;` |
| `UPDATE` | Updated row | Pre-update row | `RETURN NEW;` |
| `DELETE` | `NULL` | Deleted row | `RETURN OLD;` |
| `TRUNCATE` | `NULL` (statement-only) | `NULL` (statement-only) | `RETURN NULL;` |

---

## ❌ Naive Row Audit vs ✅ Pro Statement Transition Tables

If a migration runs `UPDATE orders SET archived = true` across 500,000 rows, a `FOR EACH ROW` audit trigger invokes PL/pgSQL 500,000 times and executes 500,000 individual `INSERT` statements.

Instead, use **`FOR EACH STATEMENT`** with **`REFERENCING`** transition tables—firing the function **once** and bulk-inserting all 500,000 audit records in a single `INSERT ... SELECT`:

::code-wrapper{language="sql"}
```sql
CREATE TABLE audit_log (
  id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  table_name TEXT NOT NULL,
  op TEXT NOT NULL,
  txid BIGINT NOT NULL DEFAULT pg_current_xact_id()::text::bigint,
  old_data JSONB,
  new_data JSONB,
  changed_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp()
);
```
::

Write separate statement triggers per event (PostgreSQL requires single-event bindings when `REFERENCING` transition tables):

::code-wrapper{language="sql"}
```sql
CREATE OR REPLACE FUNCTION audit_orders_update() RETURNS trigger AS $$
BEGIN
  INSERT INTO audit_log (table_name, op, old_data, new_data)
  SELECT TG_TABLE_NAME, TG_OP, to_jsonb(o), to_jsonb(n)
  FROM old_rows o
  JOIN new_rows n USING (id);
  RETURN NULL;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER 90_orders_audit_upd
  AFTER UPDATE ON orders
  REFERENCING OLD TABLE AS old_rows NEW TABLE AS new_rows
  FOR EACH STATEMENT EXECUTE FUNCTION audit_orders_update();
```
::

---

## Closing the `TRUNCATE` Audit Blind Spot

`TRUNCATE orders` wipes every row at the file level without scanning rows—so **`DELETE` triggers never fire**. Pair every audited table with an `AFTER TRUNCATE FOR EACH STATEMENT` trigger:

::code-wrapper{language="sql"}
```sql
CREATE OR REPLACE FUNCTION audit_truncate() RETURNS trigger AS $$
BEGIN
  INSERT INTO audit_log (table_name, op) VALUES (TG_TABLE_NAME, 'TRUNCATE');
  RETURN NULL;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER 99_orders_audit_trunc
  AFTER TRUNCATE ON orders
  FOR EACH STATEMENT EXECUTE FUNCTION audit_truncate();
```
::

---

## Trigger Firing Order & Infinite Recursion Traps

PostgreSQL fires multiple same-timing triggers on a table in **alphabetical order by trigger name**—not creation order! Prefix trigger names numerically (`01_normalize`, `02_validate`, `90_audit`) so renaming a helper never scrambles execution order.

### Breaking Mutual Trigger Recursion (`A ⇄ B`)

If Trigger A updates Table B and Trigger B updates Table A, PostgreSQL loops until `stack depth limit exceeded` aborts the transaction. Guard intentional sync triggers with `pg_trigger_depth()` (or a transaction-local GUC):

::code-wrapper{language="sql"}
```sql
CREATE OR REPLACE FUNCTION sync_child_timestamp() RETURNS trigger AS $$
BEGIN
  IF pg_trigger_depth() > 1 THEN
    RETURN NEW;   -- already inside a parent trigger call; stop ping-pong loop!
  END IF;
  UPDATE parent_accounts SET touched_at = now() WHERE id = NEW.account_id;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
```
::

---

## Safe Bulk Loads & Inspecting Hidden Triggers

Never use `DISABLE TRIGGER ALL` during bulk data migrations—`ALL` disables PostgreSQL's internal **foreign-key enforcement triggers** (and requires superuser privileges), risking silent orphan rows! Use **`USER`** instead:

::code-wrapper{language="sql"}
```sql
-- ❌ Dangerous: disables internal FK constraint triggers too!
ALTER TABLE orders DISABLE TRIGGER ALL;

-- ✅ Safe: disables only user-defined triggers while keeping FK integrity active
BEGIN;
ALTER TABLE orders DISABLE TRIGGER USER;
COPY orders (customer_id, amount) FROM STDIN WITH (FORMAT csv);
ALTER TABLE orders ENABLE TRIGGER USER;
COMMIT;
```
::

When debugging *"why did this column mutate mysteriously?"*, inspect non-internal triggers in firing order:

::code-wrapper{language="sql"}
```sql
SELECT tgname, tgenabled, pg_get_triggerdef(oid) AS definition
FROM pg_trigger
WHERE tgrelid = 'orders'::regclass AND NOT tgisinternal
ORDER BY tgname;
```
::

---

## 💡 Tips & Tricks

- **Architecture**: Keep core domain business rules (pricing, state machines, external webhooks) in application code where they are unit-testable and visible in code review—reserve triggers for schema invariants, `updated_at`, and audit capture.
- **Performance**: Always filter row triggers with a `WHEN (...)` clause (`WHEN (OLD.status IS DISTINCT FROM NEW.status)`)—the executor evaluates `WHEN` in C before marshaling `NEW`/`OLD` into PL/pgSQL.
- **Idiom**: Use `pg_current_xact_id()` (`xid8`, replacing legacy 32-bit `txid_current()`) in audit tables so all row mutations from one HTTP request group cleanly under a single 64-bit transaction ID.
- **Safety**: Never perform network I/O or HTTP calls inside a trigger! Triggers run inside the caller's open transaction while holding row locks; write to an `outbox` table or emit `PERFORM pg_notify('events', payload)` for an async worker instead.
- **Portability**: PostgreSQL splits trigger function and `CREATE TRIGGER` binding; MySQL and SQLite inline the procedural body directly inside `CREATE TRIGGER` (and MySQL forbids multiple triggers on a table from updating the same table recursively).

---

## ⚠️ Edge Cases & Gotchas

- **`BEFORE DELETE` Returning `NEW` Cancels the Delete**: On a `DELETE` event, `NEW` is always `NULL`! If a shared multi-event `BEFORE INSERT OR UPDATE OR DELETE` trigger carelessly ends with `RETURN NEW;`, `INSERT` and `UPDATE` work fine—while **every `DELETE` silently turns into a no-op** without throwing an error! Always `RETURN COALESCE(NEW, OLD);` (or branch on `TG_OP`).
- **Audit Rows Roll Back With Failed Transactions**: An `AFTER` trigger inserts into `audit_log` inside the *same* transaction. If a later statement in that transaction rolls back, the audit entry rolls back too—which is right for data-change logs, but useless for logging failed security attempts.
- **Transition Tables Buffer in RAM/Disk**: `REFERENCING NEW TABLE` materializes every modified row in a tuplestore for the statement's duration. Updating 25 million rows in a single statement can spill gigabytes to temp files—chunk massive backfills into batches of 10,000–50,000 rows.
- **Logical Replication Duplicate Side Effects**: By default (`ENABLE ORIGIN`), triggers do not fire on logical replication subscribers. Marking an audit trigger `ENABLE ALWAYS` on a subscriber that *also* replicates `audit_log` from the publisher will duplicate every audit row!

---

## 🔍 Spot the Bug

A developer writes a single `BEFORE` trigger to block modifications to locked invoices and stamp `updated_at` on edits. Suddenly, QA reports that `DELETE FROM invoices WHERE id = 99` reports `DELETE 0` even on **unlocked** draft invoices:

::code-wrapper{language="sql"}
```sql
CREATE OR REPLACE FUNCTION guard_invoices() RETURNS trigger AS $$
BEGIN
  IF OLD.is_locked THEN
    RAISE EXCEPTION 'Invoice % is locked', OLD.id;
  END IF;
  NEW.updated_at := now();
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER guard_invoices_trg
  BEFORE UPDATE OR DELETE ON invoices
  FOR EACH ROW EXECUTE FUNCTION guard_invoices();
```
::

Why does `DELETE` silently delete `0` rows on unlocked invoices?

<details>
<summary>Answer</summary>

During a `DELETE`, **`NEW` is `NULL`**. Assigning `NEW.updated_at := now()` fails or leaves `NEW` unusable, and `RETURN NEW` in a `BEFORE DELETE` trigger returns `NULL`—which instructs PostgreSQL to **silently skip deleting the row**!

Branch on `TG_OP` and return `OLD` for `DELETE` operations:

::code-wrapper{language="sql"}
```sql
CREATE OR REPLACE FUNCTION guard_invoices() RETURNS trigger AS $$
BEGIN
  IF OLD.is_locked THEN
    RAISE EXCEPTION 'Invoice % is locked', OLD.id;
  END IF;
  IF TG_OP = 'DELETE' THEN
    RETURN OLD;   -- proceed with DELETE!
  END IF;
  NEW.updated_at := now();
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
```
::

</details>
