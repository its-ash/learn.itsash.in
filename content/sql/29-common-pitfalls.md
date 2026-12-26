---
title: "29 — Common Pitfalls & Idiomatic Fixes"
description: "40+ traps and their fixes."
section: "Advanced"
tags: ["common", "pitfalls"]
---

# 29 — Common Pitfalls & Idiomatic Fixes

Most production SQL bugs are not syntax errors—they are **silent wrong answers** and **invisible table locks** that pass unit tests on 10 rows and fail on 10 million. Three-valued `NULL` logic quietly empties `NOT IN` queries, misplaced `WHERE` filters turn `LEFT JOIN`s into `INNER JOIN`s, and naive `ALTER TABLE` commands freeze checkout traffic behind `ACCESS EXCLUSIVE` locks. Keep this field guide of 45 real-world traps and pro fixes in your muscle memory so you catch every one during code review.

**Practice goal** · Distinguish an empty report from a genuine zero total.

## Quick prediction

What happens in PostgreSQL?

::code-wrapper{language="sql"}
```sql
SELECT sum(v), count(v), count(*) FROM (SELECT 1 AS v WHERE false) t;
```
::

<details>
<summary>Check your reasoning</summary>

Returns `(NULL, 0, 0)`. `COUNT` over zero rows returns `0`, whereas `SUM`, `AVG`, `MIN`, and `MAX` over zero rows return `NULL`. Wrap reporting totals in `COALESCE(SUM(v), 0)` when downstream callers expect a numeric `0`.

</details>

## 1. Three-Valued `NULL` Traps (1–8)

In SQL, `NULL` means *unknown*, not empty. Any `=` or `!=` comparison with `NULL` yields `UNKNOWN`, and `WHERE` keeps only rows where the predicate is strictly `TRUE` (`CHECK` constraints do the opposite—they reject only strictly `FALSE`, letting `UNKNOWN` pass!).

| # | Trap | Broken Pattern | Idiomatic Pro Fix |
|---|---|---|---|
| **1** | `= NULL` matches 0 rows | `WHERE city = NULL` | `WHERE city IS NULL` |
| **2** | `NOT IN` + one `NULL` returns 0 rows | `WHERE id NOT IN (SELECT cust_id FROM orders)` | `WHERE NOT EXISTS (SELECT 1 FROM orders o WHERE o.cust_id = c.id)` |
| **3** | `!=` silently drops `NULL` rows | `WHERE city != 'NYC'` | `WHERE city IS DISTINCT FROM 'NYC'` |
| **4** | `COUNT(*)` counts unmatched `LEFT JOIN` as `1` | `LEFT JOIN orders o ... SELECT COUNT(*)` | `SELECT COUNT(o.id)` (counts matched non-null PKs) |
| **5** | `AVG(col)` skips `NULL`s from denominator | `AVG(discount)` (biases high if `NULL` = 0) | `AVG(COALESCE(discount, 0))` *only* when `NULL` means `0` |
| **6** | `SUM` of empty set returns `NULL` | `SELECT SUM(amount)` → `NULL` | `SELECT COALESCE(SUM(amount), 0)` |
| **7** | `'a' \|\| NULL` wipes whole string to `NULL` | `first \|\| ' ' \|\| middle \|\| ' ' \|\| last` | `concat_ws(' ', first, middle, last)` |
| **8** | `CHECK (price > 0)` allows `NULL` | `price NUMERIC CHECK (price > 0)` | `price NUMERIC NOT NULL CHECK (price > 0)` |

### Trap #2 & #7 in Action — `NOT IN` Poisoning & `concat_ws`

One single guest order with `customer_id IS NULL` causes `NOT IN` to evaluate `id != NULL` (`UNKNOWN`), returning **zero customers**:

::code-wrapper{language="sql"}
```sql
-- ❌ Returns 0 rows if ANY orders.customer_id is NULL!
SELECT id FROM customers WHERE id NOT IN (SELECT customer_id FROM orders);

-- ✅ NULL-safe anti-join (stops at first match per customer)
SELECT c.id FROM customers c
WHERE NOT EXISTS (SELECT 1 FROM orders o WHERE o.customer_id = c.id);
```
::

And for strings with optional middle names, `concat_ws` skips `NULL` arguments *and* omits extra separator spaces automatically:

::code-wrapper{language="sql"}
```sql
-- ❌ Returns NULL whenever middle_name is NULL
SELECT first_name || ' ' || middle_name || ' ' || last_name FROM users;

-- ✅ Returns 'Ada Lovelace' cleanly when middle_name is NULL
SELECT concat_ws(' ', first_name, middle_name, last_name) FROM users;
```
::

## 2. JOIN Traps (9–13)

| # | Trap | What Breaks | Idiomatic Pro Fix |
|---|---|---|---|
| **9** | Filtering right table in `WHERE` | Demotes `LEFT JOIN` to `INNER JOIN` | Move right-table filter into `ON (... AND o.amount > 100)` |
| **10** | Joining on nullable columns (`a.k = b.k`) | `NULL = NULL` never matches | Avoid nullable join keys, or `ON a.k IS NOT DISTINCT FROM b.k` |
| **11** | Fan-out row multiplication | Joining two `1:N` child tables multiplies sums (`orders × refunds`) | Pre-aggregate each child table in a CTE/`LATERAL` before joining |
| **12** | `NATURAL JOIN` | Silently joins on `id` + `updated_at` simultaneously! | Never use `NATURAL JOIN`; write explicit `ON a.id = b.a_id` |
| **13** | Accidental `CROSS JOIN` | `FROM customers, orders` produces `N × M` rows | Always use explicit `JOIN ... ON` syntax |

### Trap #9 & #11 in Action — Outer Join Demotion & Multi-Child Fan-Out

::code-wrapper{language="sql"}
```sql
-- ❌ Trap #9: WHERE o.status = 'paid' discards customers with 0 paid orders!
SELECT c.id, COUNT(o.id) FROM customers c
LEFT JOIN orders o ON o.customer_id = c.id
WHERE o.status = 'paid' GROUP BY c.id;

-- ✅ Keep right-side filter inside ON so 0-order customers survive with count = 0
SELECT c.id, COUNT(o.id) FROM customers c
LEFT JOIN orders o ON o.customer_id = c.id AND o.status = 'paid'
GROUP BY c.id;
```
::

## 3. Query Performance & Index Traps (14–20, 39–40, 45)

| # | Trap | Why the Engine Slows Down | Idiomatic Pro Fix |
|---|---|---|---|
| **14** | `SELECT *` on wide tables | Fetches TOAST/JSONB blobs; blocks `Index Only Scan` | Select explicit columns + covering `INCLUDE` index |
| **15** | Leading wildcard `LIKE '%foo%'` | B-tree is prefix-sorted; forces full scan | `CREATE EXTENSION pg_trgm` + `GIN (col gin_trgm_ops)` |
| **16** | Deep `OFFSET 100000` pagination | Reads & discards 100,000 rows (`O(N)`) | Keyset cursor: `WHERE (created_at, id) < ($1, $2) LIMIT 20` |
| **17** | `NOT IN (subquery)` on large sets | Hashed list scan + NULL trap | `NOT EXISTS` (uses fast `Hash Anti Join`) |
| **18** | Scalar subqueries in `SELECT` list | Re-probes inner index N times per column | Single `LEFT JOIN` + `GROUP BY` or `LEFT JOIN LATERAL` |
| **19** | Unindexed foreign keys | Parent `DELETE` or `JOIN` scans entire child table! | PostgreSQL auto-indexes PKs, **never** FKs—index every FK! |
| **20** | Function-wrapped indexed column | `WHERE lower(email) = $1` hides raw `email` B-tree | Expression index `CREATE INDEX ON users (lower(email))` |
| **39** | Skipping leftmost composite prefix | Index `(a, b)` is slow/unused for `WHERE b = 5` | Lead composite indexes with equality filter columns |
| **40** | High-match `status != 'cancelled'` | Fetching 98% of rows via index costs more than `Seq Scan` | Partial index `WHERE status = 'pending'` for hot minority |
| **45** | `WITH x AS MATERIALIZED (...)` | Computes all 50M rows before outer `WHERE` | Omit `MATERIALIZED` so PG 12+ inlines and pushes predicates |

::code-wrapper{language="sql"}
```sql
-- ❌ Trap #16: O(N) deep offset scans and throws away 100,000 rows
SELECT id, created_at FROM orders ORDER BY created_at DESC, id DESC LIMIT 20 OFFSET 100000;

-- ✅ O(log N) keyset pagination seeks straight to the cursor tuple
SELECT id, created_at FROM orders
WHERE (created_at, id) < ('2026-06-15 10:00:00+00', 849201)
ORDER BY created_at DESC, id DESC LIMIT 20;
```
::

## 4. Data Type & Schema Traps (21–24, 29–32)

| # | Trap | Hidden Bug | Idiomatic Pro Fix |
|---|---|---|---|
| **21** | `FLOAT` / `REAL` for money | `0.1 + 0.2 = 0.30000000000000004` | `NUMERIC(12,2)` (or integer minor units / cents) |
| **22** | `CHAR(n)` fixed-width strings | Pads trailing spaces; `length()` & comparisons surprise | Use `TEXT` (with `CHECK (length(col) <= n)` if bounded) |
| **23** | Implicit type coercion | Comparing `varchar_col = 42` casts column, breaking index | Match parameter types strictly to column types |
| **24** | `TIMESTAMP` (without time zone) | Drops UTC offset; breaks across DST / server TZ changes | Always use `TIMESTAMPTZ` for instants in time |
| **29** | Constraint-free "flexible" tables | Negative prices, orphaned FKs, `'pinding'` typos | Enforce `NOT NULL`, `REFERENCES`, and `CHECK` in DB |
| **30** | Over-indexing every column | 8 indexes = 8× write amplification & cache eviction | Profile with `EXPLAIN (ANALYZE, BUFFERS)`; drop unused indexes |
| **31** | Premature denormalization | Copying `user_email` onto `orders` creates stale data | Keep 3NF; denormalize only measured bottlenecks |
| **32** | Legacy `SERIAL` primary keys | Unowned sequence quirks; allows accidental manual IDs | `BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY` |

::code-wrapper{language="sql"}
```sql
CREATE TABLE payments (
  id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY, -- #32 modern SQL standard
  order_id BIGINT NOT NULL REFERENCES orders(id),     -- #29 referential integrity
  amount NUMERIC(12,2) NOT NULL CHECK (amount > 0),   -- #21 exact decimal + #8 NOT NULL
  paid_at TIMESTAMPTZ NOT NULL DEFAULT now()          -- #24 UTC-aware instant
);
CREATE INDEX payments_order_id_idx ON payments (order_id); -- #19 index every FK!
```
::

## 5. Concurrency & Transaction Traps (25–28)

| # | Trap | Concurrency Bug | Idiomatic Pro Fix |
|---|---|---|---|
| **25** | Read-modify-write in app at `READ COMMITTED` | Two workers read `100`, subtract `10` & `20` → `80` (lost update!) | Atomic SQL `SET balance = balance - 10 WHERE balance >= 10` or `FOR UPDATE` |
| **26** | Inconsistent multi-row lock order | Tx1 locks row 1→2 while Tx2 locks row 2→1 → Deadlock (`40P01`) | Sort IDs ascending before locking (`ORDER BY id FOR UPDATE`) |
| **27** | Holding transaction open across HTTP calls | Pins MVCC vacuum horizon + starves connection pool | Run Stripe/HTTP call **outside** `BEGIN ... COMMIT` |
| **28** | `SERIALIZABLE` / `REPEATABLE READ` without retry | Concurrent conflict raises SQLSTATE `40001` and crashes request | Wrap `40001` / `40P01` in an exponential-backoff retry loop |

::code-wrapper{language="sql"}
```sql
-- ❌ Trap #25: App reads balance=100, computes 90 in JS, writes SET balance = 90 (overwrites concurrent debit!)
-- ✅ Atomic guarded decrement in a single row-locked statement:
UPDATE wallets
SET balance = balance - 10.00
WHERE id = 42 AND balance >= 10.00
RETURNING balance;
```
::

## 6. `GROUP BY`, Ordering, DDL & Security Traps (33–38, 41–44)

SQL evaluates clauses in logical order: **`FROM` → `WHERE` → `GROUP BY` → `HAVING` → `SELECT` → `ORDER BY` → `LIMIT`**.

| # | Trap | Failure Mode | Idiomatic Pro Fix |
|---|---|---|---|
| **33** | Unaggregated column in `SELECT` | `ERROR: must appear in GROUP BY or aggregate` | Group by primary key `c.id` (functionally determines `c.name`!) or aggregate |
| **34** | Aggregate inside `WHERE` | `WHERE SUM(amount) > 100` fails (`WHERE` runs pre-group) | Put group predicates in `HAVING SUM(amount) > 100` |
| **35** | Referencing `SELECT` alias in `WHERE` | `WHERE` runs before `SELECT` defines the alias | Repeat expression, use a CTE, or wrap in `CROSS JOIN LATERAL` |
| **36** | `LIMIT 10` without `ORDER BY` | Returns arbitrary physical heap order (shifts after `VACUUM`) | Always pair `LIMIT` with deterministic `ORDER BY` |
| **37** | Pagination on non-unique sort key | Tied `created_at` rows duplicate or vanish across pages | Append unique tie-breaker: `ORDER BY created_at DESC, id DESC` |
| **38** | Implicit `NULL` sort position | `DESC` puts `NULL`s **first** in PostgreSQL! | Specify `ORDER BY score DESC NULLS LAST` explicitly |
| **41** | Blocking live `ALTER TABLE` / DDL | Type rewrite or unbatched `NOT NULL` takes `ACCESS EXCLUSIVE` | `SET lock_timeout = '3s'`; expand-backfill-contract + `NOT VALID` → `VALIDATE` |
| **42** | `TRUNCATE` leaves sequences high | Next `INSERT` continues at `1000001` in test/staging | `TRUNCATE orders RESTART IDENTITY` |
| **43** | Connecting app as table owner with RLS | Table owner bypasses RLS policies silently! | Dedicated non-owner app role + `FORCE ROW LEVEL SECURITY` |
| **44** | `SECURITY DEFINER` without `search_path` | Attacker shadows table via `pg_temp` privilege escalation | Add `SET search_path = pg_catalog, public` to function header |

### Trap #41 in Action — Zero-Downtime Constraint Rollout

Adding a `FOREIGN KEY` or `CHECK` constraint normally scans the entire table under a write-blocking lock. Split creation (`NOT VALID`) from validation (`SHARE UPDATE EXCLUSIVE`, allowing concurrent reads and writes!):

::code-wrapper{language="sql"}
```sql
SET LOCAL lock_timeout = '3s';
ALTER TABLE orders
  ADD CONSTRAINT orders_amount_pos_chk CHECK (amount > 0) NOT VALID;

ALTER TABLE orders VALIDATE CONSTRAINT orders_amount_pos_chk; -- non-blocking scan!
```
::

## 💡 Tips & Tricks

- **Debug**: Whenever a multi-table `JOIN` returns surprising sums or counts, strip the query down to 2 test rows per table (including one `NULL` row and one `0`-child row) and verify row counts before aggregating.
- **Idiom**: Use `CROSS JOIN LATERAL (SELECT amount * 1.08 AS taxed) calc` when you want to define a complex calculated alias once and reference `calc.taxed` cleanly across `SELECT`, `WHERE`, and `ORDER BY` without repeating formulas.
- **Safety**: Enforce a CI migration linter rule requiring `SET lock_timeout = '3s'` and `CREATE INDEX CONCURRENTLY` on every production migration file.
- **Performance**: Periodically query `pg_stat_user_indexes WHERE idx_scan = 0` to find and drop dead indexes that slow down every `INSERT` and `UPDATE` for zero read benefit.

## ⚠️ Edge Cases & Gotchas

- **HOT Updates Broken by Over-Indexing**: PostgreSQL's **Heap-Only Tuple (HOT)** optimization skips updating *all* indexes on an `UPDATE`—**only if zero indexed columns changed**. Indexing a frequently updated column like `updated_at` or `last_seen_at` disables HOT updates across every index on that table!
- **Grouping by Non-Unique Names**: `GROUP BY c.name` merges two different customers named `"Alex Smith"` into one row! Always `GROUP BY c.id` (once `c.id` is in `GROUP BY`, PostgreSQL allows `c.name` in `SELECT` automatically via functional dependency).
- **`DATE` vs `TIMESTAMPTZ` Upper Bounds**: `WHERE created_at BETWEEN '2026-01-01' AND '2026-01-31'` expands `'2026-01-31'` to `'2026-01-31 00:00:00'`, dropping 23 hours and 59 minutes of January 31st! Always write half-open ranges: `created_at >= '2026-01-01' AND created_at < '2026-02-01'`.

## 🔍 Spot the Bug

A developer writes a leaderboard query to list the top 10 customers (including `0` for new customers with no orders > $50), but the query crashes on parse—and even after adding `GROUP BY`, drops 0-order customers, merges same-named users, and drifts on ties:

::code-wrapper{language="sql"}
```sql
SELECT c.name, AVG(o.amount) AS avg_order
FROM customers c
LEFT JOIN orders o ON c.id = o.customer_id
WHERE o.amount > 50
ORDER BY avg_order DESC
LIMIT 10;
```
::

<details>
<summary>Answer</summary>

Five stacked traps are hiding in these 6 lines:

1. **Missing `GROUP BY`** (#33): `c.name` paired with `AVG(...)` fails immediately without `GROUP BY`—and grouping by `c.name` alone merges distinct customers sharing a name! Group by `c.id` (`c.name` is functionally dependent on PK `c.id`).
2. **`LEFT JOIN` demoted to `INNER JOIN`** (#9): `WHERE o.amount > 50` discards unmatched `NULL` rows. Move `AND o.amount > 50` into the `ON` clause.
3. **`NULL` vs `0` reporting & `DESC` sort order** (#6 & #38): Customers with zero qualifying orders have `AVG(o.amount) = NULL`, which sorts **above** paying customers in `ORDER BY ... DESC` unless wrapped in `COALESCE(..., 0)` or `NULLS LAST`!
4. **Non-deterministic pagination** (#37): Ties on `avg_order` drift across runs without a unique tie-breaker (`c.id ASC`).

::code-wrapper{language="sql"}
```sql
SELECT c.id, c.name, COALESCE(ROUND(AVG(o.amount), 2), 0) AS avg_order
FROM customers c
LEFT JOIN orders o ON c.id = o.customer_id AND o.amount > 50
GROUP BY c.id
ORDER BY avg_order DESC, c.id ASC
LIMIT 10;
```
::

</details>
