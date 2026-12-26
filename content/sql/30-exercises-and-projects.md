---
title: "30 — Exercises & Project Ideas"
description: "From beginner to pro."
section: "Practice"
tags: ["exercises", "projects"]
---

# 30 — Exercises & Project Ideas

Reading SQL syntax builds familiarity, but wrestling with real data builds architectural instinct. Every production system eventually forces you to answer the same hard questions: how to paginate millions of rows without drifting, how to aggregate across missing dates, and how to mutate inventory under concurrent load without race conditions. A pro pictures each exercise below not just as a query that returns the right rows today, but as an execution plan with explicit row grain, lock ordering, and index boundaries.

**Practice goal** · Safely compute undefined percentages and solve 24 progressive PostgreSQL challenges from basic filtering to concurrent production patterns.

## Quick prediction

What does PostgreSQL return here instead of throwing a `division_by_zero` error?

::code-wrapper{language="sql"}
```sql
SELECT round(100.0 * 3 / NULLIF(0, 0), 2);
```
::

<details>
<summary>Check your reasoning</summary>

`NULLIF(0, 0)` evaluates to `NULL`, and dividing by `NULL` yields `NULL`. Reporting an undefined rate as `NULL` (unavailable) prevents silently disguising missing denominator traffic as `0.00%`.

</details>

## Beginner

### 1. Customer Lookup (`SELECT`, `WHERE`, `ORDER BY`)

Find all customers in `NYC` or `LA`, sorted alphabetically by name, with a boolean column `starts_with_vowel`.

| name | city | starts_with_vowel |
| :--- | :--- | :--- |
| Alice | NYC | `true` |
| Bob | LA | `false` |
| Eve | NYC | `true` |

<details>
<summary>Solution</summary>

PostgreSQL's `~*` operator runs a case-insensitive POSIX regex match directly in one expression—no `CASE WHEN` wrapper required because boolean expressions are first-class values.

::code-wrapper{language="sql"}
```sql
SELECT name, city,
  (name ~* '^[aeiou]') AS starts_with_vowel
FROM customers
WHERE city IN ('NYC', 'LA')
ORDER BY name;
```
::

</details>

### 2. Order Summary (`LEFT JOIN`, `GROUP BY`)

For every customer—including those with zero orders—show their name, order count, total spent, and average order amount, sorted by total spent descending.

| name | order_count | total_spent | avg_order |
| :--- | ---: | ---: | ---: |
| Alice | 15 | 2340.50 | 156.03 |
| Bob | 3 | 450.00 | 150.00 |
| Charlie | 0 | 0.00 | 0.00 |

<details>
<summary>Solution</summary>

**❌ Naive**: `COUNT(*)` counts the `NULL`-padded `LEFT JOIN` row and falsely reports `1` order for Charlie.
**✅ Pro**: Count the nullable right-side key `COUNT(o.id)` and wrap `SUM`/`AVG` in `COALESCE(..., 0)` while grouping by primary key `c.id`.

::code-wrapper{language="sql"}
```sql
SELECT c.name,
  COUNT(o.id) AS order_count,
  COALESCE(SUM(o.amount), 0) AS total_spent,
  ROUND(COALESCE(AVG(o.amount), 0), 2) AS avg_order
FROM customers c
LEFT JOIN orders o ON o.customer_id = c.id
GROUP BY c.id
ORDER BY total_spent DESC;
```
::

</details>

### 3. City Report (`LATERAL`, `HAVING`)

List cities with at least 2 customers, showing the customer count and the average customer's lifetime spend (treating zero-order customers as `0`).

<details>
<summary>Solution</summary>

Pre-aggregate spend per customer in a `LEFT JOIN LATERAL` subquery first so a whale with 50 orders does not skew the city-level customer average.

::code-wrapper{language="sql"}
```sql
SELECT c.city,
  COUNT(*) AS customer_count,
  ROUND(AVG(COALESCE(s.total_spent, 0)), 2) AS avg_customer_spend
FROM customers c
LEFT JOIN LATERAL (
  SELECT SUM(o.amount) AS total_spent
  FROM orders o WHERE o.customer_id = c.id
) s ON true
GROUP BY c.city
HAVING COUNT(*) >= 2
ORDER BY avg_customer_spend DESC;
```
::

</details>

### 4. Keyset Pagination (`LIMIT`, Row Constructors)

Paginate `orders` sorted by `(ordered_on DESC, id DESC)`. Write the query for page 1, then page 2 after last seen cursor `('2024-06-15', 12345)`.

<details>
<summary>Solution</summary>

`OFFSET 10000` still scans and discards 10,000 rows (`O(N)`). Row-constructor comparison `(ordered_on, id) < (...)` seeks straight to the cursor via a composite B-tree index on `(ordered_on DESC, id DESC)` in `O(log N)`.

::code-wrapper{language="sql"}
```sql
-- Page 1
SELECT id, customer_id, amount, ordered_on
FROM orders
ORDER BY ordered_on DESC, id DESC
LIMIT 20;
```
::

::code-wrapper{language="sql"}
```sql
-- Page 2 (seek strictly past the last row of Page 1)
SELECT id, customer_id, amount, ordered_on
FROM orders
WHERE (ordered_on, id) < ('2024-06-15', 12345)
ORDER BY ordered_on DESC, id DESC
LIMIT 20;
```
::

</details>

### 5. Anti-Join (Customers Without Orders)

Find customers who have never placed an order using `NOT EXISTS` and `LEFT JOIN ... IS NULL`.

<details>
<summary>Solution</summary>

Both compile to a PostgreSQL `Anti Join` plan that stops scanning `orders` at the first match per customer. Never use `NOT IN (SELECT customer_id FROM orders)`—a single `NULL` in `customer_id` makes the entire `NOT IN` filter return zero rows!

::code-wrapper{language="sql"}
```sql
-- Idiomatic Anti-Join: NULL-safe and short-circuits on first match
SELECT c.id, c.name
FROM customers c
WHERE NOT EXISTS (
  SELECT 1 FROM orders o WHERE o.customer_id = c.id
);
```
::

::code-wrapper{language="sql"}
```sql
-- Equivalent LEFT JOIN + IS NULL check on a NOT NULL right-side column
SELECT c.id, c.name
FROM customers c
LEFT JOIN orders o ON o.customer_id = c.id
WHERE o.id IS NULL;
```
::

</details>

## Intermediate

### 6. Top 3 Orders per Customer (Window Functions)

Return up to 3 highest-value orders per customer.

| customer_id | order_id | amount | rank |
| ---: | ---: | ---: | ---: |
| 1 | 245 | 500.00 | 1 |
| 1 | 189 | 350.00 | 2 |
| 1 | 412 | 280.00 | 3 |
| 2 | 567 | 900.00 | 1 |

<details>
<summary>Solution</summary>

Add `id DESC` to `ORDER BY` inside `OVER (...)` so tied dollar amounts get a deterministic order instead of arbitrary heap order.

::code-wrapper{language="sql"}
```sql
WITH ranked AS (
  SELECT customer_id, id AS order_id, amount,
    ROW_NUMBER() OVER (PARTITION BY customer_id ORDER BY amount DESC, id DESC) AS rn
  FROM orders
)
SELECT customer_id, order_id, amount, rn AS rank
FROM ranked
WHERE rn <= 3
ORDER BY customer_id, rn;
```
::

</details>

### 7. Running Total with Same-Day Ties (Window Frames)

Show every order alongside that customer's running spend ordered by `(ordered_on, id)`. Ensure two orders on the same day accumulate row-by-row rather than jumping together.

<details>
<summary>Solution</summary>

**❌ Naive**: Omitting the frame defaults to `RANGE BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW`, merging peer ties on `ordered_on` into identical jumped totals.
**✅ Pro**: Specify `ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW` with `id` as tie-breaker.

::code-wrapper{language="sql"}
```sql
SELECT customer_id, id, ordered_on, amount,
  SUM(amount) OVER (
    PARTITION BY customer_id
    ORDER BY ordered_on, id
    ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW
  ) AS running_total
FROM orders
ORDER BY customer_id, ordered_on, id;
```
::

</details>

### 8. Monthly Revenue Including Zero-Order Months (`generate_series`)

Produce a 12-row 2024 monthly revenue report where months without orders still appear with `0` revenue and `0` orders.

<details>
<summary>Solution</summary>

Generate the calendar spine first with `generate_series`, pre-aggregate `orders` by month in one pass, and `LEFT JOIN` onto the spine.

::code-wrapper{language="sql"}
```sql
WITH months AS (
  SELECT generate_series('2024-01-01'::timestamptz, '2024-12-01'::timestamptz, '1 month') AS month
),
agg AS (
  SELECT date_trunc('month', ordered_on) AS month, SUM(amount) AS rev, COUNT(*) AS cnt
  FROM orders
  WHERE ordered_on >= '2024-01-01' AND ordered_on < '2025-01-01'
  GROUP BY 1
)
SELECT m.month, COALESCE(a.rev, 0) AS revenue, COALESCE(a.cnt, 0) AS order_count
FROM months m
LEFT JOIN agg a USING (month)
ORDER BY m.month;
```
::

</details>

### 9. Gaps and Islands — Longest Active Streak

Given `activity(user_id, activity_date)`, find each user's longest streak of consecutive active days.

<details>
<summary>Solution</summary>

Deduplicate daily activity first, then subtract `ROW_NUMBER()` (as integer days) from `day`—consecutive dates advance by 1 in lockstep with `ROW_NUMBER()`, yielding a constant `grp` date per island. Finish with `DISTINCT ON (user_id)` to pick the longest streak cleanly.

::code-wrapper{language="sql"}
```sql
WITH days AS (
  SELECT DISTINCT user_id, activity_date::date AS day FROM activity
),
islands AS (
  SELECT user_id, day,
    day - (ROW_NUMBER() OVER (PARTITION BY user_id ORDER BY day))::int AS grp
  FROM days
),
streaks AS (
  SELECT user_id, COUNT(*) AS len, MIN(day) AS start_day, MAX(day) AS end_day
  FROM islands GROUP BY user_id, grp
)
SELECT DISTINCT ON (user_id) user_id, len, start_day, end_day
FROM streaks
ORDER BY user_id, len DESC, end_day DESC;
```
::

</details>

### 10. Q1 Pivot Report (`FILTER`)

Pivot Q1 2024 revenue into one row per customer with columns `jan`, `feb`, `mar`, and `total`.

<details>
<summary>Solution</summary>

`SUM(...) FILTER (WHERE ...)` pivots in a single sequential scan and stays cleaner and faster than nested `CASE WHEN` expressions.

::code-wrapper{language="sql"}
```sql
SELECT customer_id,
  COALESCE(SUM(amount) FILTER (WHERE EXTRACT(MONTH FROM ordered_on) = 1), 0) AS jan,
  COALESCE(SUM(amount) FILTER (WHERE EXTRACT(MONTH FROM ordered_on) = 2), 0) AS feb,
  COALESCE(SUM(amount) FILTER (WHERE EXTRACT(MONTH FROM ordered_on) = 3), 0) AS mar,
  SUM(amount) AS total
FROM orders
WHERE ordered_on >= '2024-01-01' AND ordered_on < '2024-04-01'
GROUP BY customer_id
ORDER BY total DESC;
```
::

</details>

### 11. Recursive CTE — Cycle-Safe Org Chart

Given `employees(id, name, manager_id)`, list employee `1` and all reports down the tree with `depth` and management chain `path`, guarding against corrupt manager cycles.

<details>
<summary>Solution</summary>

PostgreSQL 14+ provides built-in `CYCLE id SET is_cycle USING path`, or you can carry an explicit `ARRAY[id]` path and reject visited IDs with `NOT e.id = ANY(t.path)`.

::code-wrapper{language="sql"}
```sql
WITH RECURSIVE org_tree AS (
  SELECT id, name, manager_id, 0 AS depth, ARRAY[id] AS path
  FROM employees WHERE id = 1
  UNION ALL
  SELECT e.id, e.name, e.manager_id, t.depth + 1, t.path || e.id
  FROM employees e
  JOIN org_tree t ON e.manager_id = t.id
  WHERE NOT e.id = ANY(t.path)
)
SELECT id, name, depth, path FROM org_tree ORDER BY depth, id;
```
::

</details>

### 12. JSONB Events with `jsonb_path_ops` GIN Index

Store event payloads in `JSONB`, index them for fast containment lookups, and fetch all `"click"` events for `user_id = 42` with `amount > 5`.

<details>
<summary>Solution</summary>

Use `jsonb_path_ops` when your queries rely on `@>` containment—it hashes full key-value paths into a much smaller, faster GIN index than default `jsonb_ops`, then apply the numeric range filter on the matching subset.

::code-wrapper{language="sql"}
```sql
CREATE TABLE events (
  id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  payload JSONB NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX events_payload_gin ON events USING gin (payload jsonb_path_ops);
```
::

::code-wrapper{language="sql"}
```sql
SELECT id, payload
FROM events
WHERE payload @> '{"type": "click", "user_id": 42}'
  AND (payload->>'amount')::numeric > 5;
```
::

</details>

## Advanced

### 13. Atomic Inventory Reservation (Concurrency Without Overselling)

Decrement stock for `product_id = 5` and insert a reservation row only if `qty > 0`, ensuring concurrent checkouts cannot oversell stock below zero.

<details>
<summary>Solution</summary>

A single writable CTE acquires the row lock during `UPDATE ... WHERE qty > 0`, re-evaluates `qty > 0` post-lock under `READ COMMITTED`, and inserts into `reservations` only when a row was actually decremented—zero round-trip lock hold time!

::code-wrapper{language="sql"}
```sql
WITH dec AS (
  UPDATE inventory
  SET qty = qty - 1
  WHERE product_id = 5 AND qty > 0
  RETURNING product_id
)
INSERT INTO reservations (product_id, reserved_at)
SELECT product_id, now() FROM dec
RETURNING *;
```
::

If you must inspect stock in application code before deciding, lock the row explicitly inside a transaction with `SELECT qty FROM inventory WHERE product_id = 5 FOR NO KEY UPDATE;`.

</details>

### 14. Deadlock-Free `SERIALIZABLE` Transfer

Transfer `100.00` from account `2` to account `1` at `SERIALIZABLE` isolation without risking a lock-ordering deadlock against a concurrent transfer from `1` to `2`.

<details>
<summary>Solution</summary>

Lock both accounts in deterministic ascending ID order (`ORDER BY id FOR NO KEY UPDATE`) or perform both balance updates in a single atomic `UPDATE` using `CASE`. On `SQLSTATE 40001` (`serialization_failure`), `ROLLBACK` and retry the entire transaction loop in your app driver.

::code-wrapper{language="sql"}
```sql
BEGIN ISOLATION LEVEL SERIALIZABLE;

UPDATE accounts
SET balance = balance + CASE WHEN id = 1 THEN 100.00 ELSE -100.00 END
WHERE id IN (1, 2);

COMMIT;
```
::

</details>

### 15. Partitioned Row-Level Audit Trigger

Log every `UPDATE` and `DELETE` on `orders` into a monthly-partitioned `orders_audit` table storing old and new `JSONB` snapshots.

<details>
<summary>Solution</summary>

Partitioning `orders_audit` by `changed_at` lets you drop expired 12-month-old history instantaneously via `DROP TABLE` instead of generating massive `DELETE` + `VACUUM` bloat. Always pin `search_path` on trigger functions.

::code-wrapper{language="sql"}
```sql
CREATE TABLE orders_audit (
  id BIGINT GENERATED ALWAYS AS IDENTITY,
  op CHAR(1) NOT NULL,
  old_data JSONB,
  new_data JSONB,
  changed_by TEXT NOT NULL DEFAULT session_user,
  changed_at TIMESTAMPTZ NOT NULL DEFAULT now()
) PARTITION BY RANGE (changed_at);
```
::

::code-wrapper{language="sql"}
```sql
CREATE OR REPLACE FUNCTION audit_orders() RETURNS TRIGGER
LANGUAGE plpgsql SET search_path = public, pg_temp AS $$
BEGIN
  INSERT INTO orders_audit (op, old_data, new_data)
  VALUES (left(TG_OP, 1), to_jsonb(OLD), CASE WHEN TG_OP = 'UPDATE' THEN to_jsonb(NEW) END);
  RETURN COALESCE(NEW, OLD);
END;
$$;

CREATE TRIGGER orders_audit_trg AFTER UPDATE OR DELETE ON orders
FOR EACH ROW EXECUTE FUNCTION audit_orders();
```
::

</details>

### 16. Weighted Full-Text Search (`tsvector` + GIN)

Index `articles(title, body)` so title matches rank higher than body matches, and query with user-safe `websearch_to_tsquery` syntax plus `<mark>` highlighting.

<details>
<summary>Solution</summary>

Compute a `STORED` generated `tsvector` column weighting title as `'A'` and body as `'B'`, index it with GIN, and compute `websearch_to_tsquery` once in a `CROSS JOIN` / `FROM` alias so ranking, filtering, and highlighting share one parsed query.

::code-wrapper{language="sql"}
```sql
CREATE TABLE articles (
  id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  title TEXT NOT NULL,
  body TEXT NOT NULL,
  search_vec TSVECTOR GENERATED ALWAYS AS (
    setweight(to_tsvector('english', coalesce(title, '')), 'A') ||
    setweight(to_tsvector('english', coalesce(body, '')), 'B')
  ) STORED
);
CREATE INDEX articles_search_gin ON articles USING gin (search_vec);
```
::

::code-wrapper{language="sql"}
```sql
SELECT a.id, ts_rank(a.search_vec, q) AS rank,
  ts_headline('english', a.title, q, 'StartSel=<mark>, StopSel=</mark>') AS snippet
FROM articles a, websearch_to_tsquery('english', 'postgresql index -mysql') q
WHERE a.search_vec @@ q
ORDER BY rank DESC LIMIT 20;
```
::

</details>

### 17. Materialized View with Non-Blocking Refresh

Pre-aggregate monthly city sales into a materialized view and refresh it on an hourly `pg_cron` schedule without blocking dashboard `SELECT` queries.

<details>
<summary>Solution</summary>

`REFRESH MATERIALIZED VIEW CONCURRENTLY` diffs against a temporary snapshot and swaps changes without taking an `ACCESS EXCLUSIVE` read-blocking lock—which strictly requires a `UNIQUE` index covering every grouping column (with non-null values).

::code-wrapper{language="sql"}
```sql
CREATE MATERIALIZED VIEW sales_by_city_month AS
SELECT c.city, date_trunc('month', o.ordered_on) AS month,
  SUM(o.amount) AS revenue, COUNT(*) AS order_count
FROM orders o JOIN customers c ON c.id = o.customer_id
GROUP BY 1, 2;

CREATE UNIQUE INDEX sales_city_month_uq ON sales_by_city_month (city, month);
```
::

::code-wrapper{language="sql"}
```sql
REFRESH MATERIALIZED VIEW CONCURRENTLY sales_by_city_month;

SELECT cron.schedule('refresh-sales-mv', '0 * * * *',
  $$REFRESH MATERIALIZED VIEW CONCURRENTLY public.sales_by_city_month$$);
```
::

</details>

### 18. Multi-Tenant SaaS Isolation with Row-Level Security (RLS)

Enforce tenant isolation on `orders` so every query automatically filters and validates `tenant_id` against `app.tenant`, safe for PgBouncer transaction pooling.

<details>
<summary>Solution</summary>

Pass `true` to `current_setting('app.tenant', true)` (`missing_ok`) combined with `NULLIF(..., '')` so an unset session fails closed (`0` rows) instead of throwing an unhandled string-cast crash, and always scope tenant context per transaction via `SET LOCAL`.

::code-wrapper{language="sql"}
```sql
ALTER TABLE orders ENABLE ROW LEVEL SECURITY;
ALTER TABLE orders FORCE ROW LEVEL SECURITY;

CREATE POLICY tenant_isolation ON orders
  USING (tenant_id = NULLIF(current_setting('app.tenant', true), '')::bigint)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.tenant', true), '')::bigint);
```
::

::code-wrapper{language="sql"}
```sql
-- Safe with PgBouncer transaction pooling: resets automatically on COMMIT
BEGIN;
SET LOCAL app.tenant = '42';
SELECT id, amount FROM orders;
COMMIT;
```
::

</details>

### 19. Query Optimization Workflow (`EXPLAIN (ANALYZE, BUFFERS)`)

Diagnose a slow 4-table NYC revenue report since `2024-01-01` and eliminate disk-spilling scans.

<details>
<summary>Solution</summary>

Run `EXPLAIN (ANALYZE, BUFFERS)` first and check three numbers: **estimated vs. actual rows** (stale statistics), **`Buffers: shared read` / `temp written`** (missing index or `work_mem` spill), and unindexed foreign keys in joins.

::code-wrapper{language="sql"}
```sql
EXPLAIN (ANALYZE, BUFFERS)
SELECT c.name, p.name AS product, SUM(oi.quantity * oi.price) AS revenue
FROM customers c
JOIN orders o ON o.customer_id = c.id
JOIN order_items oi ON oi.order_id = o.id
JOIN products p ON p.id = oi.product_id
WHERE c.city = 'NYC' AND o.ordered_on >= '2024-01-01'
GROUP BY c.id, c.name, p.id, p.name;
```
::

::code-wrapper{language="sql"}
```sql
-- Targeted composite & FK indexes that turn Seq Scans into fast Index Scans
CREATE INDEX customers_city_idx ON customers (city);
CREATE INDEX orders_cust_date_idx ON orders (customer_id, ordered_on);
CREATE INDEX order_items_order_idx ON order_items (order_id) INCLUDE (product_id, quantity, price);
```
::

</details>

### 20. Idempotent Batch `UPSERT` Counting Inserts vs. Real Updates

Batch-upsert `staging_products` into `products`, skipping dead-tuple writes when values haven't changed, and return exact counts of inserted vs. updated rows.

<details>
<summary>Solution</summary>

Guard `DO UPDATE` with `IS DISTINCT FROM` so unchanged rows generate zero WAL or MVCC bloat, and inspect system column `(xmax = 0)` in `RETURNING` (`true` on fresh `INSERT`, `false` on `UPDATE`).

::code-wrapper{language="sql"}
```sql
WITH upserted AS (
  INSERT INTO products (id, name, price, updated_at)
  SELECT id, name, price, now() FROM staging_products
  ON CONFLICT (id) DO UPDATE
    SET name = EXCLUDED.name, price = EXCLUDED.price, updated_at = now()
    WHERE (products.name, products.price) IS DISTINCT FROM (EXCLUDED.name, EXCLUDED.price)
  RETURNING (xmax = 0) AS inserted
)
SELECT COUNT(*) FILTER (WHERE inserted) AS inserts,
       COUNT(*) FILTER (WHERE NOT inserted) AS updates
FROM upserted;
```
::

</details>

## Capstone Project Ideas

| # | Capstone Project | Core Architecture & Verification Milestones |
| :--- | :--- | :--- |
| **21** | **E-Commerce Analytics Engine** | Normalized `customers → orders → order_items → products → categories` tree; cycle-safe recursive category rollup; `pg_trgm` GIN fuzzy product search; keyset-paginated order feed. |
| **22** | **Pool-Safe Multi-Tenant SaaS** | `tenant_id` on every table with composite `(tenant_id, id)` indexes; `FORCE ROW LEVEL SECURITY`; PgBouncer transaction-pooled `SET LOCAL app.tenant`; separate `BYPASSRLS` migration/admin role. |
| **23** | **Zero-Bloat Partitioned Audit Log** | Single generic `to_jsonb(OLD/NEW)` trigger attached across core tables; monthly declarative `RANGE` partitions; automated partition pre-creation and instant `DROP TABLE` 365-day retention. |
| **24** | **Sub-50ms Live Operations Dashboard** | 5-minute `REFRESH MATERIALIZED VIEW CONCURRENTLY` rollup with embedded `now() AS refreshed_at` freshness watermark; composite index supporting keyset pagination sorted by `(revenue DESC, city, day)`. |

## 💡 Tips & Tricks

- **Grain Check**: Before joining 2+ tables in an analytical query, verify each side's row grain by reconciling `SUM(amount)` against a standalone single-table total.
- **Performance**: Pair every foreign key column with an index (`orders(customer_id)`)—PostgreSQL automatically indexes primary keys, **never** foreign keys, causing `DELETE` on parent rows and joins to trigger full table scans.
- **Idiom**: Use `IS DISTINCT FROM` inside `ON CONFLICT DO UPDATE ... WHERE` to avoid dirtying pages, firing `UPDATE` triggers, and bloating indexes when incoming staging values match existing rows.
- **Debug**: Always run `EXPLAIN (ANALYZE, BUFFERS)`, not bare `EXPLAIN`—buffer hit/read counts reveal I/O bottlenecks that wall-clock milliseconds hide when OS cache is warm.

## ⚠️ Edge Cases & Gotchas

- **Fan-Out Multiplication**: Joining two independent `1:N` child tables (e.g., `customers → orders` and `customers → support_tickets`) in the same query multiplies rows (`15 orders × 4 tickets = 60 rows`), inflating `SUM(o.amount)` 4×! Pre-aggregate each child table in its own CTE or `LATERAL` subquery before joining.
- **Connection Pool Tenant Leak**: Running session-level `SET app.tenant = '42'` behind PgBouncer in `transaction` pool mode leaks tenant `42`'s identity to the next HTTP request sharing that backend connection. Always wrap requests in a transaction and use `SET LOCAL app.tenant = '42'`.
- **Silent `NOT IN` Blackout**: `WHERE id NOT IN (SELECT customer_id FROM orders)` returns **zero rows** the moment a single `orders.customer_id` is `NULL`, because `x <> NULL` evaluates to `UNKNOWN`. Always write `NOT EXISTS` instead.
- **Blocking `REFRESH MATERIALIZED VIEW`**: Forgetting `CONCURRENTLY` acquires an `ACCESS EXCLUSIVE` lock that freezes every dashboard `SELECT` query until the entire aggregation finishes rebuilding.

## 🔍 Spot the Bug

An analytics engineer wrote this query to report each customer's total lifetime spend and total support tickets:

::code-wrapper{language="sql"}
```sql
SELECT c.id, c.name,
  COALESCE(SUM(o.amount), 0) AS lifetime_spend,
  COUNT(t.id) AS ticket_count
FROM customers c
LEFT JOIN orders o ON o.customer_id = c.id
LEFT JOIN support_tickets t ON t.customer_id = c.id
GROUP BY c.id, c.name;
```
::

Why does Alice—who spent `$100.00` across 2 orders and opened 3 support tickets—show `$300.00` in `lifetime_spend` and `6` tickets?

<details>
<summary>Answer</summary>

Joining two independent one-to-many tables (`orders` and `support_tickets`) directly to `customers` creates a per-customer Cartesian product (`2 orders × 3 tickets = 6 joined rows`). Every order amount is summed 3 times (`$100 × 3 = $300`), and every ticket ID is counted twice (`3 × 2 = 6`).

**Fix**: Pre-aggregate each `1:N` child table to the `customer_id` grain before joining, or use `LEFT JOIN LATERAL` subqueries:

::code-wrapper{language="sql"}
```sql
SELECT c.id, c.name,
  COALESCE(o.lifetime_spend, 0) AS lifetime_spend,
  COALESCE(t.ticket_count, 0) AS ticket_count
FROM customers c
LEFT JOIN (SELECT customer_id, SUM(amount) AS lifetime_spend FROM orders GROUP BY 1) o
  ON o.customer_id = c.id
LEFT JOIN (SELECT customer_id, COUNT(*) AS ticket_count FROM support_tickets GROUP BY 1) t
  ON t.customer_id = c.id;
```
::

</details>

## 📚 Further Reading

- [Use The Index, Luke](https://use-the-index-luke.com) — visual guide to B-tree indexing, keyset pagination, and join plans.
- [The Art of PostgreSQL](https://theartofpostgresql.com) — practical relational modeling and advanced SQL patterns.
- [PostgreSQL Official Documentation](https://www.postgresql.org/docs/current/) — authoritative reference for MVCC, `EXPLAIN`, RLS, and indexing.
- [PostgreSQL Exercises](https://pgexercises.com) — interactive browser drills from joins to recursive CTEs.
