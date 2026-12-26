---
title: "26 — Query Optimization & EXPLAIN"
description: "`EXPLAIN ANALYZE`, seq vs index scans, join strategies."
section: "Advanced"
tags: ["query", "optimization"]
---

# 26 — Query Optimization & EXPLAIN

SQL is declarative: you ask for *what* rows you want, and PostgreSQL's cost-based planner writes the physical execution program (*how* to fetch and join pages). When a 5-millisecond query suddenly takes 45 seconds in production, guessing indexes blindly makes writes slower without fixing the bottleneck. A pro runs `EXPLAIN (ANALYZE, BUFFERS)`, reads the plan tree **inside-out**, and pinpoints whether the engine is starving on disk reads, spilling sorts to disk, or tricked by stale row-count statistics.

**Practice goal** · Compare startup and total cost for a small result.

## Quick prediction

What happens in PostgreSQL?

::code-wrapper{language="sql"}
```sql
EXPLAIN SELECT * FROM orders LIMIT 1;
```
::

<details>
<summary>Check your reasoning</summary>

The planner usually picks a bare `Seq Scan` with near-zero startup cost (`0.00..0.03`) because grabbing the very first tuple on heap page 0 is cheaper than traversing a B-tree root-to-leaf when no `ORDER BY` or `WHERE` exists.

</details>

## EXPLAIN Variants — Estimate vs Reality

Plain `EXPLAIN` only prints planner estimates without running the query. `EXPLAIN (ANALYZE, BUFFERS)` **executes** the query and measures real wall-clock milliseconds, row counts, and 8 KB page hits vs disk reads:

::code-wrapper{language="sql"}
```sql
EXPLAIN SELECT * FROM orders WHERE customer_id = 42; -- estimates only

EXPLAIN (ANALYZE, BUFFERS)
SELECT id, amount FROM orders WHERE customer_id = 42; -- real time + I/O pages
```
::

Because `EXPLAIN ANALYZE` genuinely runs the statement, **always** wrap `INSERT`, `UPDATE`, or `DELETE` inside a rolled-back transaction:

::code-wrapper{language="sql"}
```sql
BEGIN;
EXPLAIN (ANALYZE, BUFFERS)
UPDATE orders SET amount = amount * 1.1 WHERE customer_id = 42;
ROLLBACK;
```
::

## Reading a Plan Tree — Inside-Out

Read execution plans from the **most-indented child node outward** to the root:

::code-wrapper{language="shell"}
```shell
Hash Join  (cost=12.50..420.00 rows=85 width=44) (actual time=0.42..3.15 rows=82 loops=1)
  Hash Cond: (o.customer_id = c.id)
  -> Seq Scan on orders o  (cost=0.00..380.00 rows=10000 width=16) (actual time=0.01..1.80 rows=10000 loops=1)
  -> Hash  (cost=12.00..12.00 rows=40 width=36) (actual time=0.38..0.38 rows=38 loops=1)
       -> Seq Scan on customers c  (cost=0.00..12.00 rows=40 width=36) (actual time=0.02..0.31 rows=38 loops=1)
            Filter: (city = 'NYC')
```
::

| Plan Metric | What It Means | Pro Diagnostic Signal |
|---|---|---|
| `cost=startup..total` | Arbitrary planner cost units (**not** ms) | High `startup` = blocking op (Sort, Hash build) before row 1 |
| `rows` vs `actual rows` | Planner estimate vs real row count | >10× gap = stale or skewed stats (`ANALYZE` needed) |
| `actual time=first..all` | Real milliseconds *per loop invocation* | **Multiply by `loops`** to get total wall time spent in that node! |
| `Buffers: shared hit / read` | 8 KB pages served from RAM cache vs OS/disk | High `read` = I/O-bound; 99%+ `hit` + slow time = CPU-bound |

## Scan & Join Algorithms Compared

### How PostgreSQL Scans Tables

| Scan Node | When Chosen | Watch Out For |
|---|---|---|
| **Seq Scan** | Small table, unindexed filter, or >10–20% of table matches | `Rows Removed by Filter: 49,999,000` → missing selective index |
| **Index Scan** | High selectivity (few rows); traverses B-tree + fetches heap pages | Thousands of random heap fetches when many rows match |
| **Index Only Scan** | All queried columns live in index (`INCLUDE`) + pages are all-visible | `Heap Fetches: N` > 0 → stale visibility map, run `VACUUM` |
| **Bitmap Index → Heap Scan** | Moderate selectivity or combining two indexes via `BitmapAnd`/`Or` | `Heap Blocks: lossy=N` → bitmap overflowed `work_mem`, rechecking rows |

### How PostgreSQL Joins Tables

| Join Strategy | Mechanism | Complexity | Sweet Spot & Failure Mode |
|---|---|---|---|
| **Nested Loop** | For each outer row, probe inner | `O(N × log M)` indexed, `O(N × M)` seq | Fastest for tiny outer sets + indexed inner; **explodes** if outer `rows=1` estimate is actually `10,000` |
| **Hash Join** | Build hash table on smaller input, stream larger | `O(N + M)` | Workhorse for large equality joins; `Batches > 1` means it spilled `work_mem` to disk |
| **Merge Join** | Zip two pre-sorted streams on join key | `O(N + M)` | Great for huge pre-indexed or sorted range/equality joins |

## Case Study: 45 Seconds → 0.34 Seconds

Suppose we want the top 10 Q1 customers by spend across 50M `orders`:

::code-wrapper{language="sql"}
```sql
SELECT c.id, c.email, SUM(o.amount) AS total_spend
FROM customers c
JOIN orders o ON c.id = o.customer_id
WHERE o.ordered_on >= '2026-01-01' AND o.ordered_on < '2026-04-01'
GROUP BY c.id, c.email
ORDER BY total_spend DESC LIMIT 10;
```
::

`EXPLAIN (ANALYZE, BUFFERS)` exposes two red flags:

::code-wrapper{language="shell"}
```shell
-> Sort  (actual time=45100.2..45150.8 rows=3263072 loops=1)
     Sort Method: external merge  Disk: 198456kB
     -> Hash Join  (actual time=12.3..44000.5 rows=3263072 loops=1)
          -> Seq Scan on orders o  (actual time=0.1..42000.0 rows=3263072 loops=1)
               Rows Removed by Filter: 46736928
               Buffers: shared read=984321
```
::

1. `Seq Scan on orders` read `984,321` pages (~7.5 GB) from disk just to discard 46.7M rows.
2. `Sort Method: external merge Disk: 198456kB` spilled 198 MB to temporary disk files because default `work_mem` (4 MB) was too small.

**The Pro Fix**: Create a covering composite index (range filter + join key + `INCLUDE (amount)`) and raise `work_mem` **for this session only**:

::code-wrapper{language="sql"}
```sql
CREATE INDEX CONCURRENTLY orders_ordered_customer_inc_idx
  ON orders (ordered_on, customer_id) INCLUDE (amount);

SET LOCAL work_mem = '256MB';
```
::

Re-running `EXPLAIN (ANALYZE, BUFFERS)` shows `Index Only Scan` (`Heap Fetches: 0`, `read=0`) and `Sort Method: quicksort Memory: 2845kB`—dropping runtime from **45.2 s to 0.34 s**.

## Core Optimization Patterns

### 1. Covering Indexes & SARGable Filters

**❌ Naive**: Wrapping an indexed column in a function (`WHERE EXTRACT(YEAR FROM ordered_on) = 2026`) hides the column from B-tree range lookups.

**✅ Pro**: Keep the bare column on one side of a range predicate so the B-tree seeks directly to `'2026-01-01'`:

::code-wrapper{language="sql"}
```sql
-- ❌ Non-SARGable: forces full scan unless an expression index exists
SELECT id, amount FROM orders WHERE EXTRACT(YEAR FROM ordered_on) = 2026;

-- ✅ SARGable: clean B-tree range scan
SELECT id, amount FROM orders
WHERE ordered_on >= '2026-01-01' AND ordered_on < '2027-01-01';
```
::

### 2. Fixing Skewed Statistics & Multi-Column Correlation

When two columns are correlated (e.g., `city = 'Austin'` and `state = 'TX'`), PostgreSQL multiplies their selectivities independently and underestimates rows unless you create extended statistics:

::code-wrapper{language="sql"}
```sql
ALTER TABLE orders ALTER COLUMN customer_id SET STATISTICS 1000;
CREATE STATISTICS customers_city_state_stats (dependencies, ndistinct)
  ON city, state FROM customers;
ANALYZE orders, customers;
```
::

### 3. Planner Settings That Matter on Modern SSDs

| Setting | Default | Modern Production Value | Why |
|---|---|---|---|
| `random_page_cost` | `4.0` (HDD era) | `1.1` on NVMe/SSD | Default `4.0` makes planner avoid good indexes! |
| `effective_cache_size` | `4GB` | `50%–75%` of host RAM | Tells planner OS + PG cache holds hot indexes |
| `work_mem` | `4MB` | `16MB–64MB` (boost per query) | Allocated *per sort/hash node per connection* |
| `jit` | `on` | `off` for fast OLTP | Saves 5–15 ms LLVM startup overhead if cost spikes |

## 💡 Tips & Tricks

- **Debug**: Always run `EXPLAIN (ANALYZE, BUFFERS)`, never `EXPLAIN ANALYZE` alone. Milliseconds fluctuate with noisy neighbors; page counts (`shared hit` + `shared read`) are deterministic proof of how much work your query actually did.
- **Performance**: Order composite B-tree columns as **Equality first → Range / Sort second → `INCLUDE` payload last** (the ESR rule).
- **Debug**: Test whether an index *can* legally satisfy a query in staging with `BEGIN; SET LOCAL enable_seqscan = off; EXPLAIN ...; ROLLBACK;`. If it still picks `Seq Scan`, your query has a type mismatch, collation mismatch, or non-SARGable expression.
- **Performance**: Never set `work_mem = '512MB'` globally on a server with 200 connections—200 connections × 4 hash/sort nodes × 512 MB can OOM-kill the host. Use `SET LOCAL work_mem` on heavy reporting transactions.

## ⚠️ Edge Cases & Gotchas

- **`loops` Multiplier Trap**: `actual time=0.05..1.20 loops=20000` does **not** mean the node took 1.2 ms total—it took `1.20 × 20,000 = 24,000 ms` (24 seconds)!
- **Post-Bulk-Load Blindness**: Right after `COPY` or a large batch `INSERT`, planner stats still think the table has 0 rows and choose catastrophic `Nested Loop` plans. Run `ANALYZE table_name;` immediately after bulk loads.
- **Stale Visibility Map Breaks `Index Only Scan`**: If `Heap Fetches` equals `actual rows` on an `Index Only Scan`, you are paying full random heap I/O because `VACUUM` hasn't marked pages all-visible yet.
- **Prepared Statement Generic Plan Skew**: If a prepared query's first 5 executions see rare tenants (1 row) and execution 6 hits a whale tenant (500,000 rows), a cached `Nested Loop` plan can stall. Run `ANALYZE` and tune `SET STATISTICS` on skewed foreign keys.

## 🔍 Spot the Bug

This query is sub-millisecond for 99% of users, yet stalls for 87 seconds when `vip@enterprise.com` logs in—even though both indexes exist and are used:

::code-wrapper{language="shell"}
```shell
Nested Loop  (cost=0.58..12.87 rows=1 width=52) (actual time=0.05..87000.0 rows=50000 loops=1)
  -> Index Scan using users_email_idx on users  (rows=1) (actual time=0.03..0.04 rows=1 loops=1)
       Index Cond: (email = 'vip@enterprise.com')
  -> Index Scan using orders_customer_id_idx on orders  (rows=1) (actual time=0.02..86990.0 rows=50000 loops=1)
       Index Cond: (customer_id = users.id)
```
::

<details>
<summary>Answer</summary>

Look at `rows=1` vs `actual rows=50000` on `orders`. The index is working, but **skewed/stale statistics** led the planner to expect 1 order instead of 50,000, causing 50,000 random uncached heap page fetches (and if joined further downstream, cascading `Nested Loop` blowups).

1. **Refresh & deepen skew histograms**: `ALTER TABLE orders ALTER COLUMN customer_id SET STATISTICS 1000; ANALYZE orders;` so `most_common_vals` records high-volume whale `customer_id`s and switches to a `Bitmap Heap Scan` (sequential page order) or `Hash Join` downstream.
2. **Eliminate random heap I/O**: If only a couple columns are needed (or sort order matters), make the index covering (`CREATE INDEX ON orders (customer_id, created_at DESC) INCLUDE (amount)`) and ensure autovacuum keeps the visibility map fresh.

</details>
