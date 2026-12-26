---
title: "04 — Joins"
description: "`INNER`/`LEFT`/`RIGHT`/`FULL`/`CROSS`, join mechanics."
section: "Foundations"
tags: ["joins"]
---

# 04 — Joins

Normalized databases store each fact in one place — customer profiles in `customers`, purchases in `orders` — and **joins** stitch those related sets back together at query time without data duplication. In production software, joins are where relational databases shine, yet subtle misunderstandings cause two notorious bugs: accidentally multiplying rows across one-to-many boundaries, and placing a `WHERE` filter on a `LEFT JOIN`'s right table (which silently destroys the outer join!). Logically, a pro pictures every join as pairing rows across two sets according to an `ON` match rule, while physically watching the planner choose between **Nested Loop**, **Hash Join**, and **Merge Join**.

**Practice goal** · Show a customer with zero orders and count only matched rows.

## Quick prediction

What number does PostgreSQL return here?

::code-wrapper{language="sql"}
```sql
SELECT count(*)
FROM (VALUES (1)) a(id)
LEFT JOIN (VALUES (2)) b(id) USING (id);
```
::

<details>
<summary>Check your reasoning</summary>

Returns `1`, not `0`! `LEFT JOIN` preserves the unmatched left row `(1)` and pads `b`'s columns with `NULL`. `count(*)` counts every output row regardless of `NULL`s; to count actual matches on the right side, write `count(b.id)` (which returns `0`).

</details>

## The Five Core Join Types at a Glance

| Join Type | Matched Pairs Kept? | Unmatched Left Kept? | Unmatched Right Kept? | Primary Use Case |
|---|---|---|---|---|
| `INNER JOIN` (or `JOIN`) | ✅ | ❌ | ❌ | Only entities that exist on both sides (e.g., orders with their customer). |
| `LEFT JOIN` | ✅ | ✅ (`NULL`-padded right) | ❌ | Keep all primary entities even when child records are missing (0 orders). |
| `RIGHT JOIN` | ✅ | ❌ | ✅ (`NULL`-padded left) | Mirror of `LEFT JOIN` — pros swap table order and write `LEFT JOIN` instead. |
| `FULL JOIN` | ✅ | ✅ | ✅ | Reconciliation between two independent sources (e.g., Stripe vs ledger). |
| `CROSS JOIN` | All `N × M` pairs (no `ON`) | N/A | N/A | Generating dense grids (every store × every calendar day). |

### `INNER JOIN` vs `LEFT JOIN`

`INNER JOIN` drops customers who have never placed an order:

::code-wrapper{language="sql"}
```sql
SELECT c.name, o.id AS order_id, o.amount
FROM customers c
INNER JOIN orders o ON o.customer_id = c.id;
```
::

`LEFT JOIN` preserves every customer, filling `order_id` and `amount` with `NULL` when no order matches:

::code-wrapper{language="sql"}
```sql
SELECT c.name, o.id AS order_id, o.amount
FROM customers c
LEFT JOIN orders o ON o.customer_id = c.id;
```
::

### The Anti-Join Pattern (Finding Missing Relationships)

To find customers with **zero orders**, `LEFT JOIN` to `orders` and filter where the right table's **primary key** (`o.id`) is `NULL`:

::code-wrapper{language="sql"}
```sql
SELECT c.id, c.name
FROM customers c
LEFT JOIN orders o ON o.customer_id = c.id
WHERE o.id IS NULL; -- always test a NOT NULL key like o.id, never a nullable column!
```
::

### `FULL JOIN` and `CROSS JOIN`

`FULL JOIN` keeps unmatched rows from *both* tables (handy for spotting orphaned records or ledger mismatches), while `CROSS JOIN` takes every combination of `N × M` rows:

::code-wrapper{language="sql"}
```sql
SELECT s.tx_id, l.tx_id
FROM stripe_payouts s
FULL JOIN internal_ledger l ON l.tx_id = s.tx_id
WHERE s.tx_id IS NULL OR l.tx_id IS NULL; -- surfaces mismatches on either side
```
::

::code-wrapper{language="sql"}
```sql
SELECT c.name, d.day::date
FROM customers c
CROSS JOIN generate_series('2026-01-01'::date, '2026-01-07'::date, '1 day') AS d(day);
```
::

## `ON` vs `USING` vs `NATURAL JOIN`

- **`ON a.id = b.a_id`**: Explicit, handles different column names, and supports non-equi conditions (`AND o.amount > c.credit_limit`).
- **`USING (customer_id)`**: Clean shorthand when both tables share the exact foreign-key name (`customer_id` is emitted once in the output instead of duplicated).
- **`NATURAL JOIN`**: **Never use in production.** It silently joins on *every* column sharing a name (`id`, `created_at`, `status`), breaking existing queries the day someone adds an `updated_at` column to a second table!

::code-wrapper{language="sql"}
```sql
-- ❌ Dangerous: joins on BOTH customer_id AND status AND created_at if names collide!
SELECT * FROM customers NATURAL JOIN orders;

-- ✅ Explicit & safe
SELECT o.id, c.name, o.amount FROM orders o JOIN customers c USING (customer_id);
```
::

## Multi-Table Chains & Self-Joins

Chaining four tables works step by step — each `JOIN` extends the intermediate virtual row set, and table aliases (`c`, `o`, `oi`, `p`) disambiguate every column:

::code-wrapper{language="sql"}
```sql
SELECT c.name, o.id AS order_id, p.name AS product, oi.qty * oi.unit_price AS line_total
FROM customers c
JOIN orders o       ON o.customer_id = c.id
JOIN order_items oi ON oi.order_id = o.id
JOIN products p     ON p.id = oi.product_id
WHERE c.city = 'NYC' AND o.status = 'paid';
```
::

A table can also join to **itself** whenever rows reference other rows in the same table (e.g., employees and their managers). Distinct table aliases (`e` vs `m`) treat one physical table as two logical roles:

::code-wrapper{language="sql"}
```sql
SELECT e.name AS employee, m.name AS manager
FROM employees e
LEFT JOIN employees m ON m.id = e.manager_id; -- LEFT JOIN keeps the CEO (manager_id IS NULL)
```
::

## The #1 Outer-Join Trap: `ON` vs `WHERE`

Filtering a `LEFT JOIN`'s right table inside `WHERE` discards the `NULL`-padded rows, **silently demoting your `LEFT JOIN` into an `INNER JOIN`**!

**❌ Naive — `WHERE o.ordered_on >= '2026-01-01'` evaluates to `UNKNOWN` when `o.ordered_on` is `NULL`, dropping customers with zero 2026 orders**:

::code-wrapper{language="sql"}
```sql
SELECT c.name, COALESCE(SUM(o.amount), 0) AS spend_2026
FROM customers c
LEFT JOIN orders o ON o.customer_id = c.id
WHERE o.ordered_on >= '2026-01-01'
GROUP BY c.id, c.name;
```
::

**✅ Pro — put right-table match rules inside `ON` so unmatched customers survive with `0`**:

::code-wrapper{language="sql"}
```sql
SELECT c.name, COALESCE(SUM(o.amount), 0) AS spend_2026
FROM customers c
LEFT JOIN orders o
  ON o.customer_id = c.id
 AND o.ordered_on >= '2026-01-01'
GROUP BY c.id, c.name;
```
::

## Physical Join Algorithms (What `EXPLAIN` Shows)

PostgreSQL doesn't materialize giant Cartesian products — the optimizer picks one of three algorithms per join node:

| Planner Node | How It Works | When It Wins | Watch Out For |
|---|---|---|---|
| **Nested Loop** | For each outer row, probe the inner table's B-tree index. | Small outer set + indexed inner foreign key. | Missing inner index turns this into O(N × M) disaster. |
| **Hash Join** | Hashes the smaller input in memory (`work_mem`), streams the larger input across it. | Large equality joins reading big chunks of both tables. | Low `work_mem` spills hash batches to temp disk files. |
| **Merge Join** | Zips two inputs already sorted on the join key in a single linear pass. | Both sides pre-sorted by B-tree indexes on the join column. | Requires an expensive sort step if inputs aren't indexed. |

## 💡 Tips & Tricks

- **Performance**: PostgreSQL does **not** automatically index foreign-key columns! Always create an index on `orders(customer_id)` yourself — without it, joins from `customers` and `DELETE FROM customers` force full sequential scans of `orders`.
- **Performance**: When a large analytical `Hash Join` spills to disk (`Batches: 16` in `EXPLAIN ANALYZE`), raise `work_mem` locally inside that session/transaction rather than globally:

::code-wrapper{language="sql"}
```sql
SET LOCAL work_mem = '128MB';
```
::

- **Idiom**: Standardize on `LEFT JOIN` over `RIGHT JOIN` across your codebase. Reading top-to-bottom as "start from this base population, optionally attach these details" prevents mental inversions in 6-table queries.
- **Debug**: Whenever a query unexpectedly returns 3× or 10× too many rows (or inflated `SUM` totals), check for **fan-out** — joining two independent one-to-many child tables (`customers → orders` AND `customers → support_tickets`) in the same query multiplies `orders × tickets` per customer! Aggregate each child table in its own CTE first, then join the 1-row-per-customer summaries.

## ⚠️ Edge Cases & Gotchas

- **`COUNT(*)` vs `COUNT(right.id)` after `LEFT JOIN`**: `COUNT(*)` returns `1` for a customer with zero orders because the `NULL`-padded customer row still exists! Always count the right table's non-null primary key (`COUNT(o.id)`).
- **Joining on nullable keys**: `ON a.code = b.code` never matches rows where both `a.code` and `b.code` are `NULL` (`NULL = NULL` is `UNKNOWN`). If `NULL` must match `NULL`, write `ON a.code IS NOT DISTINCT FROM b.code` (note: often limits planner hash/merge optimizations).
- **Comma joins (`FROM a, b`)**: Legacy SQL-89 syntax `SELECT * FROM customers c, orders o;` without a `WHERE c.id = o.customer_id` silently executes a full `CROSS JOIN`. Always write explicit `JOIN ... ON` or `CROSS JOIN`.
- **Unqualified column names in multi-table queries**: Writing `SELECT id, status` across joined tables either throws `column reference "id" is ambiguous` immediately, or breaks in production months later when the second table adds a `status` column. Always prefix columns with table aliases (`c.id`, `o.status`).

## 🔍 Spot the Bug

A finance dashboard needs **every customer's total spend and total support ticket count**. A developer joins both child tables directly and sees Alice's `$100` order counted **three times** (`$300`) because she opened 3 support tickets:

::code-wrapper{language="sql"}
```sql
SELECT c.id, c.name, COALESCE(SUM(o.amount), 0) AS spend, COUNT(t.id) AS tickets
FROM customers c
LEFT JOIN orders o  ON o.customer_id = c.id
LEFT JOIN tickets t ON t.customer_id = c.id
GROUP BY c.id, c.name;
```
::

Why did Alice's spend triple, and what is the clean relational fix?

<details>
<summary>Answer</summary>

**Chasm / Fan-out trap**: Joining two independent one-to-many child tables (`orders` and `tickets`) directly to `customers` creates a local Cartesian product per customer (`2 orders × 3 tickets = 6 rows`), multiplying `SUM(o.amount)` by the ticket count and `COUNT(t.id)` by the order count!

Pre-aggregate each child table to `1 row per customer_id` before joining them to `customers` (or use `COUNT(DISTINCT t.id)` only for counts — pre-aggregating fixes `SUM` as well):

::code-wrapper{language="sql"}
```sql
WITH order_totals AS (
  SELECT customer_id, SUM(amount) AS spend FROM orders GROUP BY customer_id
),
ticket_counts AS (
  SELECT customer_id, COUNT(*) AS tickets FROM tickets GROUP BY customer_id
)
SELECT c.id, c.name, COALESCE(o.spend, 0) AS spend, COALESCE(t.tickets, 0) AS tickets
FROM customers c
LEFT JOIN order_totals o  ON o.customer_id = c.id
LEFT JOIN ticket_counts t ON t.customer_id = c.id;
```
::

</details>
