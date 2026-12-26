---
title: "15 — Transactions & Isolation"
description: "ACID, `BEGIN`/`COMMIT`/`ROLLBACK`, isolation levels, deadlocks."
section: "Intermediate"
tags: ["transactions", "isolation"]
---

# 15 — Transactions & Isolation

A transaction bundles multiple reads and writes into an all-or-nothing unit so crashes and concurrent users never leave half-finished state behind. Under the hood, PostgreSQL achieves high concurrency via **MVCC** (Multi-Version Concurrency Control): writers create new tuple versions stamped with transaction IDs (`xmin`/`xmax`) instead of overwriting rows in place, so readers never block writers and writers never block readers. A pro understands exactly which concurrency bugs slip past default `READ COMMITTED` isolation, locks rows in deterministic order to make deadlocks impossible, and never holds a transaction open across a slow network call.

**Practice goal** · Measure real wall-clock elapsed time inside a transaction.

## Quick prediction

Suppose several seconds pass between two statements inside one PostgreSQL transaction. What does this return?

::code-wrapper{language="sql"}
```sql
BEGIN;
SELECT now() AS t1, pg_sleep(0.05), now() = transaction_timestamp() AS same_instant;
ROLLBACK;
```
::

<details>
<summary>Check your reasoning</summary>

`same_instant` is **`true`**, and every call to `now()` across the entire transaction returns the exact same timestamp! PostgreSQL freezes `now()` (`transaction_timestamp()`) when the transaction starts so every row written in one unit of work shares an identical timestamp. Use `clock_timestamp()` when you need real advancing wall time.

</details>

## ACID & Transaction Boundaries

| Property | Guarantee | PostgreSQL Mechanism |
|---|---|---|
| **Atomicity** | All statements succeed or zero take effect. | Transaction status log (`pg_xact`) + `ROLLBACK`. |
| **Consistency** | Every committed state satisfies all schema invariants. | Constraints (`PK`, `FK`, `UNIQUE`, `CHECK`, `EXCLUDE`). |
| **Isolation** | Concurrent transactions don't corrupt each other's view. | MVCC snapshots, row locks, and SSI dependency tracking. |
| **Durability** | Committed data survives power loss or OS crash. | Write-Ahead Log (`WAL`) fsynced to disk before `COMMIT` returns. |

Group dependent mutations between `BEGIN` and `COMMIT`, and use `SAVEPOINT` when you need to recover from an expected sub-step error without aborting the entire outer transaction:

::code-wrapper{language="sql"}
```sql
BEGIN;
UPDATE accounts SET balance = balance - 100 WHERE id = 1;
SAVEPOINT before_bonus;
INSERT INTO ledger_bonuses (account_id, promo) VALUES (1, 'SPRING');
-- If promo fails or violates a constraint, roll back ONLY to the savepoint:
ROLLBACK TO SAVEPOINT before_bonus;
UPDATE accounts SET balance = balance + 100 WHERE id = 2;
COMMIT;
```
::

## Concurrency Anomalies & Isolation Levels

Higher isolation levels eliminate subtle race anomalies at the cost of snapshot conflicts that your application must retry:

| Anomaly | What Goes Wrong Under Concurrency | Prevented In PostgreSQL By |
|---|---|---|
| **Dirty Read** | Reading another transaction's uncommitted changes before it rolls back. | **All levels** (PG never allows dirty reads). |
| **Lost Update** | Two transactions read `balance = 100`, compute in app memory, and overwrite each other. | Atomic `SET col = col - x`, `FOR UPDATE`, or `REPEATABLE READ`+. |
| **Non-Repeatable Read** | Re-reading the same row twice in one transaction returns different committed values. | `REPEATABLE READ` & `SERIALIZABLE`. |
| **Phantom Read** | Re-running a `WHERE` range query sees newly inserted matching rows appear. | `REPEATABLE READ` (PG Snapshot Isolation) & `SERIALIZABLE`. |
| **Write Skew** | Two transactions read overlapping rows and update *disjoint* rows, breaking a cross-row rule. | **`SERIALIZABLE` only** (or explicit table/advisory lock). |

Set the isolation level immediately when opening the transaction — setting it after your first query fails because the MVCC snapshot is already frozen:

::code-wrapper{language="sql"}
```sql
BEGIN ISOLATION LEVEL REPEATABLE READ;
-- All SELECTs in this transaction see one frozen point-in-time snapshot!
SELECT sum(balance) FROM accounts;
SELECT count(*) FROM accounts WHERE balance < 0;
COMMIT;
```
::

### Understanding Write Skew (Why `REPEATABLE READ` Isn't Always Enough)

Suppose a hospital enforces **"at least 1 doctor must remain on call."** Doctors Alice (`id = 1`) and Bob (`id = 2`) are both on call and click "go off duty" at the exact same millisecond under `REPEATABLE READ`:

1. **Tx A** counts on-call doctors → sees `2`. **Tx B** counts on-call doctors → also sees `2`.
2. **Tx A** updates `id = 1` (`on_call = false`) and commits.
3. **Tx B** updates `id = 2` (`on_call = false`) and commits — **no row conflict occurs** because they touched different rows! Now **zero** doctors are on call.

Running both transactions at `BEGIN ISOLATION LEVEL SERIALIZABLE` enables **Serializable Snapshot Isolation (SSI)**, which detects the read-write dependency cycle and aborts Tx B with SQLSTATE `40001` (`serialization_failure`).

## Explicit Row Locking (`FOR UPDATE` & `SKIP LOCKED`)

When your code reads a row, evaluates business rules, and updates that row under default `READ COMMITTED`, lock it upfront with `SELECT ... FOR UPDATE` so concurrent writers wait in line:

::code-wrapper{language="sql"}
```sql
BEGIN;
SELECT balance FROM accounts WHERE id = 1 FOR UPDATE; -- blocks concurrent writers on id=1
UPDATE accounts SET balance = balance - 100 WHERE id = 1 AND balance >= 100;
COMMIT;
```
::

For background worker queues, `FOR UPDATE SKIP LOCKED` lets 50 workers claim jobs concurrently with zero lock contention:

::code-wrapper{language="sql"}
```sql
WITH next_job AS (
  SELECT id FROM jobs
  WHERE status = 'pending'
  ORDER BY created_at
  LIMIT 1
  FOR UPDATE SKIP LOCKED
)
UPDATE jobs SET status = 'processing'
WHERE id IN (SELECT id FROM next_job)
RETURNING *;
```
::

## Deadlocks & Deterministic Lock Ordering

A deadlock occurs when **Tx 1** locks account `1` and waits for account `2`, while **Tx 2** locks account `2` and waits for account `1`. PostgreSQL's deadlock detector spots the cycle after `deadlock_timeout` (default 1s) and aborts one transaction with SQLSTATE `40P01`.

**❌ Naive**: Locking accounts in caller-supplied `(from_id, to_id)` order deadlocks whenever Alice pays Bob while Bob pays Alice.

::code-wrapper{language="sql"}
```sql
-- Tx 1 locks 1 then 2; Tx 2 locks 2 then 1 → DEADLOCK (40P01)!
SELECT id FROM accounts WHERE id = $from_id FOR UPDATE;
SELECT id FROM accounts WHERE id = $to_id   FOR UPDATE;
```
::

**✅ Pro**: Lock all involved rows in one `ORDER BY id` statement so every transaction acquires locks in ascending primary-key order:

::code-wrapper{language="sql"}
```sql
BEGIN;
SELECT id, balance FROM accounts WHERE id IN (1, 2) ORDER BY id FOR UPDATE;
UPDATE accounts SET balance = balance - 100 WHERE id = 1 AND balance >= 100;
UPDATE accounts SET balance = balance + 100 WHERE id = 2;
COMMIT;
```
::

## Anti-Pattern: Holding Transactions Across External HTTP Calls

**❌ Naive**: Opening `BEGIN`, locking a user's wallet row, and calling Stripe's HTTP API inside the transaction holds row locks and blocks `VACUUM` for up to 30 seconds if the network lags, exhausting your entire connection pool.

**✅ Pro**: Split into fast millisecond database transactions around an idempotency state (`pending` → external HTTP call outside any DB transaction → `settled`):

::code-wrapper{language="sql"}
```sql
-- Step 1 (Tx 1, <2ms): Reserve funds & record pending payment intent
BEGIN;
UPDATE wallets SET balance = balance - 5000 WHERE user_id = 7 AND balance >= 5000;
INSERT INTO payouts (id, user_id, status) VALUES ('pay_99', 7, 'pending');
COMMIT;
-- Step 2 (No DB transaction open!): Call external payment HTTP API
-- Step 3 (Tx 2, <2ms): Mark settled (or refund wallet if API rejected)
UPDATE payouts SET status = 'settled' WHERE id = 'pay_99' AND status = 'pending';
```
::

### Advisory Locks for App-Level Coordination

Need to serialize a tenant cron job or schema task that doesn't map cleanly to a single row? `pg_advisory_xact_lock` acquires an ultra-fast in-memory lock that automatically vanishes on `COMMIT` or `ROLLBACK`:

::code-wrapper{language="sql"}
```sql
BEGIN;
SELECT pg_advisory_xact_lock(hashtext('billing_close_2026_03'));
-- Only one worker can execute this block at a time; auto-released at COMMIT
COMMIT;
```
::

## 💡 Tips & Tricks

- **Safety**: Prefer atomic delta updates (`SET balance = balance - $1 WHERE balance >= $1`) over reading values into application variables and writing computed numbers back.
- **Idiom**: Whenever you use `REPEATABLE READ` or `SERIALIZABLE`, wrap the **entire transaction** (from `BEGIN` to `COMMIT`) in an application retry loop catching SQLSTATE `40001` (`serialization_failure`) and `40P01` (`deadlock_detected`).
- **Operations**: Configure `idle_in_transaction_session_timeout = '15s'` and `lock_timeout = '3s'` so leaked application transactions never freeze autovacuum or pile up thousand-connection lock queues.
- **Idiom**: Use `FOR UPDATE OF o` on multi-table `JOIN` queries (`SELECT ... FROM orders o JOIN users u ... FOR UPDATE OF o`) so you don't accidentally lock parent `users` rows too.
- **Debug**: Query `pg_stat_activity` joined with `pg_blocking_pids(pid)` during an incident to pinpoint the exact session holding a blocking lock in seconds.

## ⚠️ Edge Cases & Gotchas

- **Aborted Transaction State in PostgreSQL**: Once *any* query errors inside a PostgreSQL `BEGIN` block, every subsequent command fails with `current transaction is aborted` until you issue `ROLLBACK` (or `ROLLBACK TO SAVEPOINT`).
- **Silent Lost Updates at `READ COMMITTED`**: Default `READ COMMITTED` does **not** throw an error if two transactions `SELECT` a counter and both `UPDATE` it to `11` — one write silently overwrites the other unless you use `FOR UPDATE` or atomic `col = col + 1`.
- **Snapshot Timing**: Running `SET TRANSACTION ISOLATION LEVEL SERIALIZABLE` *after* even a harmless `SELECT 1` throws an error because the transaction snapshot was already created on the first query.
- **Long Transactions Starve `VACUUM`**: An open transaction (`idle in transaction` for 2 hours) forces PostgreSQL to retain every dead tuple created across *all* tables during those 2 hours, causing severe table bloat.
- **Advisory Lock Pooler Leaks**: Session-level `pg_advisory_lock()` stays locked when a connection returns to PgBouncer in transaction-pooling mode! Always prefer transaction-scoped `pg_advisory_xact_lock()`.
- **`COMMIT` Can Throw Errors**: Deferred foreign keys (`DEFERRABLE INITIALLY DEFERRED`) and `SERIALIZABLE` dependency checks fail at `COMMIT` time, so your error handler must wrap the `COMMIT` call itself.

## 🔍 Spot the Bug

Two concurrent requests execute this promo-redemption transaction for the final remaining coupon (`remaining = 1`) at default `READ COMMITTED` isolation. What happens?

::code-wrapper{language="sql"}
```sql
BEGIN;
-- App checks that remaining > 0 before continuing:
SELECT remaining FROM coupons WHERE code = 'LAUNCH50';
-- App computes new_remaining = remaining - 1 (= 0) in memory, then runs:
UPDATE coupons SET remaining = 0 WHERE code = 'LAUNCH50';
INSERT INTO redemptions (code, user_id) VALUES ('LAUNCH50', 99);
COMMIT;
```
::

<details>
<summary>Answer</summary>

**Both users redeem the last coupon!** This is a classic **lost update**: both transactions read `remaining = 1` concurrently without a lock, compute `0` in memory, write `remaining = 0`, and insert two redemption rows.

Fix it in a single atomic statement (or lock with `FOR UPDATE`) so the database checks and decrements under a row lock, returning `0` rows to the losing request:

::code-wrapper{language="sql"}
```sql
BEGIN;
UPDATE coupons
SET remaining = remaining - 1
WHERE code = 'LAUNCH50' AND remaining > 0
RETURNING remaining;
-- Only insert into redemptions if RETURNING yielded a row!
COMMIT;
```
::

</details>
