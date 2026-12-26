---
title: "27 — Advanced SQL Patterns"
description: "Pivots, gaps-and-islands, running medians, histograms."
section: "Advanced"
tags: ["advanced", "patterns"]
---

# 27 — Advanced SQL Patterns

Pulling millions of rows over the network into Python or Node.js just to group user sessions, compute streak lengths, or pivot monthly totals burns memory and adds seconds of serialization latency. Modern PostgreSQL gives you declarative set-based primitives—`FILTER`, window offsets (`LAG`/`LEAD`), `LATERAL` joins, and writeable CTEs—that turn 80-line procedural loops into a single streaming engine pass. A pro pictures every advanced pattern as labeling rows with a smart invariant (like `date - row_number()`) and letting `GROUP BY` collapse them cleanly.

**Practice goal** · Select one latest dated order per customer with deterministic ties.

## Quick prediction

What happens in PostgreSQL?

::code-wrapper{language="sql"}
```sql
SELECT DISTINCT ON (customer_id) id, customer_id, created_at
FROM orders
ORDER BY customer_id, created_at DESC NULLS LAST, id DESC;
```
::

<details>
<summary>Check your reasoning</summary>

`DISTINCT ON (customer_id)` keeps the very first row emitted per `customer_id` according to `ORDER BY`. Adding `NULLS LAST` prevents missing dates from winning in `DESC` order (where `NULL` sorts first by default in PostgreSQL!), and `id DESC` breaks ties deterministically.

</details>

## Pivoting Rows into Columns (`FILTER` vs `CASE`)

**❌ Naive**: Using `AVG(CASE WHEN month = 1 THEN amount ELSE 0 END)` injects `0` for other months, dividing the sum by *all* orders and destroying the average.

**✅ Pro**: Use SQL-standard `FILTER (WHERE ...)` so non-matching rows are excluded cleanly in a single table scan:

::code-wrapper{language="sql"}
```sql
SELECT customer_id,
  COALESCE(SUM(amount) FILTER (WHERE EXTRACT(MONTH FROM ordered_on) = 1), 0) AS jan_sum,
  AVG(amount) FILTER (WHERE EXTRACT(MONTH FROM ordered_on) = 1)              AS jan_avg,
  COUNT(*)    FILTER (WHERE status = 'refunded')                             AS refunds
FROM orders
WHERE ordered_on >= '2026-01-01' AND ordered_on < '2026-04-01'
GROUP BY customer_id;
```
::

*(On engines without `FILTER`, omit `ELSE 0` so `CASE` defaults to `NULL`, which `AVG` and `COUNT` ignore: `AVG(CASE WHEN ... THEN amount END)`.)*

## Gaps and Islands (Consecutive Streaks)

How do you find consecutive-day login streaks? Within an unbroken daily streak, both `day` and `ROW_NUMBER()` advance by `+1` together—meaning **`day - ROW_NUMBER()` stays constant** across the island and jumps whenever a gap occurs!

| `day` | `rn` | `day - rn::int` (`grp`) | Island |
|---|---|---|---|
| `2026-01-01` | `1` | `2025-12-31` | Streak 1 |
| `2026-01-02` | `2` | `2025-12-31` | Streak 1 |
| `2026-01-05` | `3` | `2026-01-02` | Streak 2 (gap of 2 days!) |

Always deduplicate `(user_id, day)` first so multiple events on the same day don't increment `rn` and fracture the streak:

::code-wrapper{language="sql"}
```sql
WITH daily AS (
  SELECT DISTINCT user_id, activity_at::date AS day
  FROM events WHERE activity_at IS NOT NULL
),
islands AS (
  SELECT user_id, day,
    day - ROW_NUMBER() OVER (PARTITION BY user_id ORDER BY day)::int AS grp
  FROM daily
)
SELECT user_id, MIN(day) AS streak_start, MAX(day) AS streak_end, COUNT(*) AS days
FROM islands
GROUP BY user_id, grp ORDER BY user_id, streak_start;
```
::

## Temporal Sessionization & State Transitions

### 30-Minute Inactivity Sessionization

Compute the time gap from `LAG(event_at)`, emit `1` whenever the gap exceeds 1800 seconds (or is `NULL` on the first event), and take a cumulative `SUM(...) OVER` to assign each event a `session_num`:

::code-wrapper{language="sql"}
```sql
WITH gaps AS (
  SELECT user_id, event_at,
    event_at - LAG(event_at) OVER (PARTITION BY user_id ORDER BY event_at) AS gap
  FROM events
),
tagged AS (
  SELECT user_id, event_at,
    SUM(CASE WHEN gap > interval '30 minutes' OR gap IS NULL THEN 1 ELSE 0 END)
      OVER (PARTITION BY user_id ORDER BY event_at) AS session_num
  FROM gaps
)
SELECT user_id, session_num, MIN(event_at) AS started_at,
       MAX(event_at) - MIN(event_at) AS duration, COUNT(*) AS events
FROM tagged GROUP BY user_id, session_num;
```
::

### State-Change Detection & Time-in-State

Use `IS DISTINCT FROM` with `LAG` to keep only true status transitions (including the initial `NULL → first_status` row), and `LEAD` to measure how long each state lasted:

::code-wrapper{language="sql"}
```sql
WITH transitions AS (
  SELECT entity_id, status, changed_at,
    LAG(status) OVER (PARTITION BY entity_id ORDER BY changed_at) AS prev_status
  FROM status_history
)
SELECT entity_id, status, changed_at AS entered_at,
  COALESCE(LEAD(changed_at) OVER (PARTITION BY entity_id ORDER BY changed_at), now())
    - changed_at AS time_in_state
FROM transitions
WHERE status IS DISTINCT FROM prev_status;
```
::

## Histograms & Percentiles

### Fixed-Width (`width_bucket`) vs Log-Scale (`CASE`) Histograms

`width_bucket(val, min, max, n)` assigns values into `1..n` half-open `[low, high)` buckets (`0` for underflow `< min`, `n+1` for overflow `> max`):

::code-wrapper{language="sql"}
```sql
SELECT width_bucket(amount, 0, 500, 10) AS bucket,
       COUNT(*) AS orders, ROUND(AVG(amount), 2) AS avg_amt
FROM orders
WHERE amount >= 0
GROUP BY bucket ORDER BY bucket;
```
::

### Medians & Interquartile Range (`PERCENTILE_CONT`)

`PERCENTILE_CONT` interpolates between middle values on even counts (`PERCENTILE_DISC` picks an actual row value without interpolating):

::code-wrapper{language="sql"}
```sql
SELECT customer_id,
  PERCENTILE_CONT(0.50) WITHIN GROUP (ORDER BY amount) AS median_amt,
  PERCENTILE_CONT(0.95) WITHIN GROUP (ORDER BY amount) AS p95_amt
FROM orders
GROUP BY customer_id;
```
::

## `LATERAL` Joins vs Correlated Scalar Subqueries

**❌ Naive**: Writing three separate correlated subqueries in `SELECT` scans the `orders` index three independent times per customer.

::code-wrapper{language="sql"}
```sql
SELECT c.id,
  (SELECT COUNT(*) FROM orders o WHERE o.customer_id = c.id) AS cnt,
  (SELECT MAX(amount) FROM orders o WHERE o.customer_id = c.id) AS max_amt
FROM customers c;
```
::

**✅ Pro**: Use `LEFT JOIN LATERAL` to compute multiple columns or fetch the top-*N* rows per parent in a single index probe per customer:

::code-wrapper{language="sql"}
```sql
SELECT c.id, c.name, recent.id AS order_id, recent.amount
FROM customers c
LEFT JOIN LATERAL (
  SELECT id, amount FROM orders o
  WHERE o.customer_id = c.id
  ORDER BY o.ordered_on DESC, o.id DESC LIMIT 3
) recent ON true;
```
::

## Atomic Chained Writes & Bloat-Free Upserts

### Chaining Parent + Child Inserts (`WITH ... RETURNING`)

Insert parent rows and pipe their generated `id`s directly into child tables in one atomic statement—zero round-trips:

::code-wrapper{language="sql"}
```sql
WITH new_order AS (
  INSERT INTO orders (customer_id, amount)
  VALUES (42, 129.00)
  RETURNING id
)
INSERT INTO audit_events (entity_type, entity_id, action)
SELECT 'order', id, 'created' FROM new_order;
```
::

### Conditional `ON CONFLICT` (Preventing Empty MVCC Bloat)

Without a `WHERE` guard on `DO UPDATE`, re-upserting identical values still writes a brand-new MVCC tuple, WAL record, and index entry! Guard with `IS DISTINCT FROM`:

::code-wrapper{language="sql"}
```sql
INSERT INTO product_prices (product_id, price, updated_at)
VALUES (42, 19.99, now())
ON CONFLICT (product_id) DO UPDATE
SET price = EXCLUDED.price, updated_at = EXCLUDED.updated_at
WHERE product_prices.price IS DISTINCT FROM EXCLUDED.price;
```
::

### Safe Dynamic DDL (`format('%I', ...)`)

When generating partition names dynamically inside PL/pgSQL, **never** concatenate raw strings—use `format()` with `%I` (quoted identifier) and `%L` (quoted literal):

::code-wrapper{language="sql"}
```sql
DO $$
DECLARE part_name TEXT := 'orders_' || to_char(now(), 'YYYY_MM');
BEGIN
  EXECUTE format('CREATE TABLE IF NOT EXISTS public.%I (LIKE public.orders INCLUDING ALL)', part_name);
END $$;
```
::

## 💡 Tips & Tricks

- **Performance**: `DISTINCT ON (group_col) ... ORDER BY group_col, sort_col DESC` is often faster and shorter than a `ROW_NUMBER() OVER (...) = 1` subquery when you only need the top-1 row per group—especially with a `(group_col, sort_col DESC)` B-tree index.
- **Idiom**: Always place an explicit `ORDER BY` inside `array_agg(tag ORDER BY tag)` or `string_agg(name, ', ' ORDER BY id)`. Without it, aggregate element order is undefined and shifts whenever query plans change.
- **Performance**: Adding `WHERE existing.col IS DISTINCT FROM EXCLUDED.col` to bulk `ON CONFLICT DO UPDATE` sync jobs eliminates 90%+ of dead tuples and replication traffic when most rows are unchanged.
- **Portability**: When sorting custom `CASE` histogram labels (`'0-10'`, `'10-50'`, `'100+'`), sort by `ORDER BY MIN(amount)` so `'100+'` never sorts alphabetically before `'10-50'`.

## ⚠️ Edge Cases & Gotchas

- **`width_bucket` Upper Boundary**: Intervals are `[low, high)` except `val == max`, which lands in bucket `n` (`val > max` lands in `n + 1`). A value right on an internal boundary like `50.00` in `width_bucket(50, 0, 500, 10)` goes into bucket `2`, not `1`.
- **First-Row `NULL` in Sessionization**: On every user's very first event, `LAG(event_at)` returns `NULL`, so `gap > interval '30 minutes'` evaluates to `UNKNOWN`. Always include `OR gap IS NULL` so session #1 starts at `1`, not `0`.
- **`tablefunc` `crosstab()` Column Shifting**: PostgreSQL's 1-argument `crosstab(sql)` shifts values into the wrong month column if a customer is missing February! Always prefer `SUM(...) FILTER (WHERE ...)` or the 2-argument `crosstab(source_sql, category_sql)`.
- **No Native Windowed `PERCENTILE_CONT`**: PostgreSQL does not support `PERCENTILE_CONT(...) OVER (...)`. A self-join workaround is `O(N²)`; for millions of rows, use `pg_Hint`/binned histograms or an approximate sketch extension like `tdigest`.

## 🔍 Spot the Bug

This gaps-and-islands query aims to calculate consecutive daily login streaks per user, yet users who log in 5 times on Monday and twice on Tuesday have their streak shattered into multiple islands:

::code-wrapper{language="sql"}
```sql
WITH numbered AS (
  SELECT user_id, login_at::date AS login_day,
    login_at::date - ROW_NUMBER() OVER (PARTITION BY user_id ORDER BY login_at::date)::int AS grp
  FROM user_logins
)
SELECT user_id, MIN(login_day) AS start_day, MAX(login_day) AS end_day, COUNT(*) AS streak_days
FROM numbered GROUP BY user_id, grp;
```
::

<details>
<summary>Answer</summary>

`user_logins` was not deduplicated by `(user_id, login_at::date)` before numbering! Multiple logins on the same calendar day keep `login_day` identical while `ROW_NUMBER()` increments (`1, 2, 3...`), producing a different `login_day - rn` group key for every duplicate login on Monday and overcounting `COUNT(*)`.

Fix: Deduplicate unique days in a CTE first (`SELECT DISTINCT user_id, login_at::date AS login_day FROM user_logins WHERE login_at IS NOT NULL`)—or use `DENSE_RANK()` instead of `ROW_NUMBER()` paired with `COUNT(DISTINCT login_day)`.

</details>
