---
title: "09 — Window Functions"
description: "`OVER`, `PARTITION BY`, frames, ranking, running totals."
section: "Intermediate"
tags: ["window", "functions"]
---

# 09 — Window Functions

`GROUP BY` crushes twenty orders for a customer down into a single summary line — great for totals, fatal when you still need each individual order alongside its running balance, rank, or day-over-day delta. Window functions (`OVER (...)`) let you look across neighboring rows **without collapsing a single row of output**. Under the hood, PostgreSQL executes window functions *after* `WHERE` and `GROUP BY`, sorting or scanning each `PARTITION BY` group and sliding a precisely bounded **window frame** (`ROWS`, `RANGE`, or `GROUPS`) over the ordered stream.

**Practice goal** · Rank groups, compute deterministic running totals and moving averages, and avoid default-frame traps.

## Quick prediction

What happens in PostgreSQL?

::code-wrapper{language="sql"}
```sql
SELECT SUM(v) OVER (ORDER BY v) FROM (VALUES (1), (1)) t(v);
```
::

<details>
<summary>Check your reasoning</summary>

Returns **`2` on both rows** (`2`, `2`), **not** `1`, `2`! Whenever `ORDER BY` is present without an explicit frame, SQL defaults to `RANGE BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW`. In `RANGE` mode, `CURRENT ROW` includes **all peer rows tied on the `ORDER BY` key**. For strict row-by-row accumulation, specify `ROWS` and a unique tie-breaker.

</details>

## Anatomy of a Window Call

Every window expression pairs a function with an `OVER` specification:

| Clause inside `OVER (...)` | Role | What Happens If Omitted |
|---|---|---|
| `PARTITION BY col1, ...` | Splits rows into independent buckets (resetting the window per bucket) | Entire result set is treated as one big partition |
| `ORDER BY col2 DESC, ...` | Sorts rows within each partition for ranking, `LAG`/`LEAD`, and frames | Frame spans the **entire partition** at once |
| `ROWS \| RANGE \| GROUPS ...` | Slides a sub-window relative to the current row | With `ORDER BY`: `RANGE UNBOUNDED PRECEDING TO CURRENT ROW` |

Compare partition-wide context (no `ORDER BY`) against a running total:

::code-wrapper{language="sql"}
```sql
SELECT id, customer_id, amount,
       SUM(amount) OVER (PARTITION BY customer_id) AS customer_lifetime_total,
       AVG(amount) OVER ()                         AS grand_avg_all_orders
FROM orders;
```
::

Because `OVER` has no `ORDER BY`, every order sees its customer's full lifetime spend and the global average on the same row in a single table scan.

## Ranking Functions & Top-N Per Group

| Function | How Ties (`[450, 100, 100, 50]`) Are Numbered | Typical Use Case |
|---|---|---|
| `ROW_NUMBER()` | `1, 2, 3, 4` (unique; arbitrary tie order unless tie-broken) | Paginating or picking **at most $N$ rows** per group |
| `RANK()` | `1, 2, 2, 4` (ties share rank; skips `3`) | Olympic-style leaderboards |
| `DENSE_RANK()` | `1, 2, 2, 3` (ties share rank; **no** gap) | Top $N$ distinct price tiers |
| `NTILE(k)` | Splits partition into `k` roughly equal count buckets | Quartiles / deciles (note: ties can split across buckets!) |

### Canonical Top-N Per Group

Because window functions run **after** `WHERE`, filter the rank in an outer query or CTE and include a unique tie-breaker (`id`):

::code-wrapper{language="sql"}
```sql
WITH ranked AS (
  SELECT id, customer_id, amount,
         ROW_NUMBER() OVER (PARTITION BY customer_id ORDER BY amount DESC, id DESC) AS rn
  FROM orders
)
SELECT id, customer_id, amount
FROM ranked
WHERE rn <= 3;
```
::

## Window Frames — `ROWS` vs `RANGE` vs `GROUPS`

Frame bounds control which rows feed aggregate or `FIRST_VALUE`/`LAST_VALUE` calculations:

| Frame Mode | What `6 PRECEDING` Means | Behavior on Ties / Date Gaps |
|---|---|---|
| `ROWS` | Exactly 6 **physical rows** earlier | Deterministic $O(1)$ step; ignores missing calendar days |
| `RANGE` | Rows whose `ORDER BY` value is within `6` (or `INTERVAL '6 days'`) | Groups all ties together; handles missing calendar days accurately! |
| `GROUPS` | All rows in the 6 preceding **peer tie-groups** | Steps by distinct `ORDER BY` values |

### Deterministic Running Total vs Calendar Moving Average

::code-wrapper{language="sql"}
```sql
-- Strict row-by-row running total (never jumps ahead on same-day orders)
SELECT customer_id, ordered_on, amount,
       SUM(amount) OVER (
         PARTITION BY customer_id
         ORDER BY ordered_on, id
         ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW
       ) AS running_total
FROM orders;
```
::

::code-wrapper{language="sql"}
```sql
-- True 7-calendar-day moving average (handles missing days with zero orders cleanly!)
SELECT day, daily_revenue,
       AVG(daily_revenue) OVER (
         ORDER BY day
         RANGE BETWEEN INTERVAL '6 days' PRECEDING AND CURRENT ROW
       ) AS moving_avg_7d
FROM daily_sales;
```
::

If Wednesday had no sales row, `ROWS BETWEEN 6 PRECEDING` would silently reach 8 calendar days back, whereas `RANGE BETWEEN INTERVAL '6 days' PRECEDING` stays strictly within the 7-day calendar window.

## Row-to-Row Comparisons (`LAG`, `LEAD`) & The `LAST_VALUE` Trap

`LAG(col, offset, default)` peeks backward within the current partition without a self-join:

::code-wrapper{language="sql"}
```sql
SELECT customer_id, ordered_on, amount,
       amount - LAG(amount, 1, 0) OVER (
         PARTITION BY customer_id ORDER BY ordered_on, id
       ) AS delta_from_prev_order
FROM orders;
```
::

### The Infamous `LAST_VALUE` Trap

::code-wrapper{language="sql"}
```sql
-- ❌ Naive: Default frame ends at CURRENT ROW, so LAST_VALUE just echoes the current row's amount!
SELECT customer_id, ordered_on, amount,
       LAST_VALUE(amount) OVER (PARTITION BY customer_id ORDER BY ordered_on) AS latest_amount
FROM orders;
```
::

::code-wrapper{language="sql"}
```sql
-- ✅ Pro: Flip the sort and use FIRST_VALUE (cleanest), or extend the frame to UNBOUNDED FOLLOWING
SELECT customer_id, ordered_on, amount,
       FIRST_VALUE(amount) OVER (
         PARTITION BY customer_id ORDER BY ordered_on DESC, id DESC
       ) AS latest_amount
FROM orders;
```
::

## Reusable `WINDOW` Definitions & `FILTER`

Avoid copy-pasting identical `OVER (...)` clauses by naming the window once at the bottom of `SELECT`:

::code-wrapper{language="sql"}
```sql
SELECT customer_id, ordered_on, amount,
       ROW_NUMBER() OVER w AS seq,
       SUM(amount)  OVER w AS running_total,
       SUM(amount) FILTER (WHERE status = 'refunded') OVER w AS running_refunds
FROM orders
WINDOW w AS (
  PARTITION BY customer_id
  ORDER BY ordered_on, id
  ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW
);
```
::

## 💡 Tips & Tricks

- **Performance**: An index on `(partition_col, order_col, tie_breaker)` lets PostgreSQL stream window partitions straight from a B-tree scan with **zero in-memory or disk sort**!
- **Performance**: Group identical `PARTITION BY` / `ORDER BY` specs together — each incompatible `OVER (...)` ordering forces an extra `Sort` node in the query plan.
- **Idiom**: Use `FIRST_VALUE(col) OVER (... ORDER BY ts DESC)` instead of `LAST_VALUE(col)` so you never get burned by `CURRENT ROW` frame truncation.
- **Idiom**: Attach `COUNT(*) OVER () AS total_matches` to paginated queries when total counts fit cleanly, avoiding a second round-trip (though note PostgreSQL still scans all matching rows before `LIMIT`).
- **Clarity**: Always add a unique tie-breaker (`ORDER BY created_at, id`) to `ROW_NUMBER()` and `ROWS` frames so results never shuffle randomly across runs.

## ⚠️ Edge Cases & Gotchas

- **Illegal in `WHERE` / `GROUP BY` / `HAVING`**: SQL evaluates `WHERE` → `GROUP BY` → `HAVING` *before* window functions. Always filter window outputs in a wrapping CTE (DuckDB and Snowflake offer `QUALIFY`, PostgreSQL does not).
- **Default `RANGE` Frame Sums Peers**: `SUM(amount) OVER (ORDER BY day)` gives every order placed on Tuesday the combined sum of *all* Tuesday orders. Use `ROWS` + a unique tie-breaker for step-by-step balances.
- **`LAG` / `LEAD` Partition Boundaries**: `LAG(amount)` on the first row of each customer's partition returns `NULL` (or your 3rd-argument default), never leaking data from the previous customer.
- **`NTILE(4)` Splits Ties Arbitrarily**: Two customers with the exact same `$500` spend can land in quartile 2 and quartile 3 so bucket counts stay equal. Use `CUME_DIST()` or `PERCENT_RANK()` when ties must stay together.
- **Window Over `GROUP BY`**: When `GROUP BY` and window functions share a `SELECT`, the window sees the **post-grouped rows** — e.g., `RANK() OVER (ORDER BY SUM(amount) DESC)` ranks customers by their aggregated spend!

## 🔍 Spot the Bug

A backend engineer wants each customer's **most recent** order status attached to every row of their order history, yet `latest_status` always equals the row's own `status`. Why?

::code-wrapper{language="sql"}
```sql
SELECT customer_id, ordered_on, status,
       LAST_VALUE(status) OVER (
         PARTITION BY customer_id
         ORDER BY ordered_on, id
       ) AS latest_status
FROM orders;
```
::

<details>
<summary>Answer</summary>

Adding `ORDER BY` inside `OVER` activates the default window frame: `RANGE BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW`. Because the frame **stops at `CURRENT ROW`**, the "last" row visible inside the frame is always the current row itself!

**Fix**: Either extend the frame to `ROWS BETWEEN UNBOUNDED PRECEDING AND UNBOUNDED FOLLOWING` or — much cleaner — reverse the sort and call `FIRST_VALUE`:

::code-wrapper{language="sql"}
```sql
SELECT customer_id, ordered_on, status,
       FIRST_VALUE(status) OVER (
         PARTITION BY customer_id
         ORDER BY ordered_on DESC, id DESC
       ) AS latest_status
FROM orders;
```
::

</details>
