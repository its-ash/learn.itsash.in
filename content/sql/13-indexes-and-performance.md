---
title: "13 — Indexes & Performance"
description: "B-tree, partial, expression, composite, when indexes hurt."
section: "Intermediate"
tags: ["indexes", "performance"]
---

# 13 — Indexes & Performance

An index is a sorted auxiliary lookup structure that lets the database jump directly to matching rows in $O(\log N)$ page reads instead of dragging an entire multi-gigabyte table off disk. In production, a missing or mismatched index is the #1 reason an API endpoint spikes from 2 milliseconds to 20 seconds once traffic grows. A pro doesn't guess at indexes — they picture physical B-tree leaf pages pointing to heap tuple addresses (`ctid`), design columns to eliminate heap fetches, and verify every hypothesis with `EXPLAIN (ANALYZE, BUFFERS)`.

**Practice goal** · Compare plans for raw and normalized email lookup.

## Quick prediction

Suppose `users(email)` has a standard B-tree index. What scan will PostgreSQL choose here?

::code-wrapper{language="sql"}
```sql
CREATE INDEX users_email_idx ON users (email);
EXPLAIN SELECT id FROM users WHERE lower(email) = 'a@example.org';
```
::

<details>
<summary>Check your reasoning</summary>

PostgreSQL falls back to a full **Seq Scan**. `users_email_idx` is sorted by raw `email` bytes (`'A...'` before `'a...'`), not by `lower(email)`. To make case-insensitive lookups use a B-tree, you must index the exact expression `lower(email)`.

</details>

## Sequential Scan vs B-Tree Index Scan

Without an index, PostgreSQL reads every 8 KB page in the heap (`Seq Scan`). Adding a B-tree index lets the engine descend 3–4 tree levels to find the exact physical tuple locations:

::code-wrapper{language="sql"}
```sql
-- Before index: Seq Scan reads 180,000+ pages across 10M rows
EXPLAIN SELECT id, amount FROM orders WHERE customer_id = 42;

CREATE INDEX CONCURRENTLY orders_customer_id_idx ON orders (customer_id);

-- After index: Index Scan touches ~4 tree pages + matching heap pages
EXPLAIN (ANALYZE, BUFFERS) SELECT id, amount FROM orders WHERE customer_id = 42;
```
::

PostgreSQL's default **B-tree** supports equality (`=`), ranges (`<`, `<=`, `>`, `>=`, `BETWEEN`), `IS NULL`, pre-sorted `ORDER BY`, and fixed-prefix strings (`LIKE 'inv_%'`).

## Composite Indexes & The ESR Rule

Multi-column B-trees sort by the first column, then break ties by the second, like a phone book sorted by `(last_name, first_name)`. Order composite index columns using **ESR**: **E**quality first, **S**ort/Order second, **R**ange last.

**❌ Naive**: Putting a range column (`ordered_on`) first prevents PostgreSQL from seeking directly to `customer_id` within that range.

::code-wrapper{language="sql"}
```sql
-- Poor column order for equality + range queries:
CREATE INDEX bad_orders_idx ON orders (ordered_on, customer_id);
SELECT id FROM orders WHERE customer_id = 42 AND ordered_on >= '2026-01-01';
```
::

**✅ Pro**: Lead with equality (`customer_id`), follow with range/sort (`ordered_on`).

::code-wrapper{language="sql"}
```sql
-- Serves customer_id = 42, customer_id + date range, AND ORDER BY ordered_on!
CREATE INDEX orders_cust_date_idx ON orders (customer_id, ordered_on);

SELECT id FROM orders
WHERE customer_id = 42 AND ordered_on >= '2026-01-01'
ORDER BY ordered_on DESC;
```
::

Remember the **leftmost-prefix rule**: `(customer_id, ordered_on)` accelerates filters on `customer_id` alone, or `customer_id` + `ordered_on`, while queries filtering *only* on `ordered_on` cannot seek the tree's root efficiently.

## Covering Indexes (`INCLUDE`) & Index-Only Scans

Even with a fast B-tree lookup, fetching non-indexed columns from random heap pages dominates I/O latency. Appending payload columns with `INCLUDE` stores them in leaf pages without bloating intermediate tree branches:

::code-wrapper{language="sql"}
```sql
CREATE INDEX orders_cust_date_cover_idx
  ON orders (customer_id, ordered_on) INCLUDE (amount, status);

-- Answered 100% from the index leaf pages (zero heap fetches if pages are vacuumed)
EXPLAIN (ANALYZE, BUFFERS)
SELECT ordered_on, amount FROM orders WHERE customer_id = 42;
```
::

Look for `Index Only Scan` and `Heap Fetches: 0` in `EXPLAIN (ANALYZE, BUFFERS)`.

## Partial & Expression Indexes

Why index 100 million historical rows when your workers only ever poll the 5,000 `pending` rows? A **partial index** indexes only rows matching a `WHERE` predicate, staying tiny and hot in RAM:

::code-wrapper{language="sql"}
```sql
CREATE INDEX orders_pending_idx
  ON orders (created_at) WHERE status = 'pending';

-- Matches the index predicate → tiny, ultra-fast index scan
SELECT id FROM orders WHERE status = 'pending' ORDER BY created_at LIMIT 50;
```
::

An **expression index** pre-computes an `IMMUTABLE` function or JSON extraction so queries filtering on that exact expression fly:

::code-wrapper{language="sql"}
```sql
CREATE INDEX users_lower_email_idx ON users (lower(email));
CREATE INDEX events_type_idx ON events ((payload->>'type')); -- extra parens required!

SELECT id FROM events WHERE payload->>'type' = 'checkout';
```
::

## Choosing the Right PostgreSQL Index Type

| Index Type | Best Use Case | Operators Supported | Storage & Write Cost |
|---|---|---|---|
| **B-tree** (default) | Equality, ranges, `ORDER BY`, prefix `LIKE 'abc%'`. | `=`, `<`, `<=`, `>`, `>=` | Medium size, fast writes |
| **GIN** | Multi-value containers: `JSONB`, arrays, full-text `tsvector`. | `@>`, `?`, `?&`, `@@` | Large size, heavier writes |
| **GiST** | Overlapping ranges (`TSTZRANGE`), PostGIS geometry, trigrams. | `&&`, `@>`, `<->` | Medium size, medium writes |
| **BRIN** | Billion-row append-only logs physically ordered on disk. | `=`, `<`, `>` (block skip) | Tiny (KBs!), near-zero write cost |

Use `GIN` with `jsonb_path_ops` for compact, high-speed JSONB containment (`@>`), and `BRIN` for naturally chronological time-series tables:

::code-wrapper{language="sql"}
```sql
CREATE INDEX events_payload_gin ON events USING gin (payload jsonb_path_ops);
SELECT id FROM events WHERE payload @> '{"plan": "enterprise"}';

CREATE INDEX audit_logs_ts_brin ON audit_logs USING brin (created_at);
```
::

## Reading `EXPLAIN` & Finding Unused Indexes

Every extra index slows down `INSERT`, `UPDATE`, and `DELETE` (write amplification) and prevents PostgreSQL **HOT** (Heap-Only Tuple) updates when indexed columns change. Audit unused indexes regularly in production:

::code-wrapper{language="sql"}
```sql
SELECT relname AS table_name, indexrelname AS index_name,
       pg_size_pretty(pg_relation_size(indexrelid)) AS size
FROM pg_stat_user_indexes
JOIN pg_index USING (indexrelid)
WHERE idx_scan = 0 AND NOT indisunique AND NOT indisprimary
ORDER BY pg_relation_size(indexrelid) DESC;
```
::

When reading `EXPLAIN (ANALYZE, BUFFERS)`, compare these four scan nodes:

| Plan Node | What the Engine Actually Does |
|---|---|
| `Seq Scan` | Reads every table page sequentially; fastest for tiny tables or queries matching >10–20% of rows. |
| `Index Scan` | Walks the index and fetches matching heap pages one by one; ideal for selective point/range queries. |
| `Index Only Scan` | Reads everything from index leaf pages using the visibility map; fastest possible path. |
| `Bitmap Heap Scan` | Combines one or more index bitmaps and reads heap pages in physical disk order for medium selectivity. |

## 💡 Tips & Tricks

- **Operations**: Always run `CREATE INDEX CONCURRENTLY` and `DROP INDEX CONCURRENTLY` on live production tables so writes aren't blocked while the tree builds.
- **Performance**: Always inspect `EXPLAIN (ANALYZE, BUFFERS)`, not bare `EXPLAIN`; `shared hit` vs `read` page counts tell you far more truth than synthetic planner cost units.
- **Idiom**: Use the **ESR rule** (Equality → Sort → Range) when ordering composite index columns so a single index handles filtering and sorting without an extra in-memory `Sort` node.
- **Performance**: Run `VACUUM` after large bulk loads so PostgreSQL updates the **visibility map**; without all-visible pages, an `Index Only Scan` silently degrades into expensive heap fetches.
- **Idiom**: Enable `pg_trgm` with a `GIN` index (`USING gin (name gin_trgm_ops)`) when users search with leading wildcards like `ILIKE '%widget%'`, which defeat standard B-trees.

## ⚠️ Edge Cases & Gotchas

- **Leading Wildcards**: `LIKE '%smith'` cannot use a standard B-tree because the prefix is unknown; only fixed prefixes (`LIKE 'smith%'` under `C` / `text_pattern_ops` locale) can range-scan a B-tree.
- **Implicit Cast Mismatches**: Querying `WHERE phone_varchar = 9876543210` forces PostgreSQL to cast every row's `varchar` column to numeric, bypassing the string index completely.
- **Failed Concurrent Builds**: If `CREATE INDEX CONCURRENTLY` fails mid-build (e.g., deadlock or unique violation), it leaves behind an `INVALID` index that slows writes without helping reads. Check `pg_index WHERE NOT indisvalid` and drop it.
- **Expression Immutability**: Expression indexes reject `STABLE` functions like `created_at::date` (which depends on session `TimeZone`). Specify the zone explicitly: `((created_at AT TIME ZONE 'UTC')::date)`.
- **BRIN on Shuffled Data**: BRIN stores only `[min, max]` per block range; if rows are inserted with random UUIDs or out-of-order timestamps, every block's range spans the entire domain and BRIN skips zero blocks.
- **GIN Operator Mismatch**: A `GIN` index on `payload` accelerates `payload @> '{"type":"click"}'`, **not** `payload->>'type' = 'click'` (which extracts text and requires a B-tree expression index).

## 🔍 Spot the Bug

An engineer creates a partial index for fast worker polling and a JSONB GIN index for event filtering, yet *both* production queries still run slow sequential scans. Why?

::code-wrapper{language="sql"}
```sql
CREATE INDEX jobs_open_idx ON jobs (created_at) WHERE status = 'queued';
CREATE INDEX events_gin_idx ON events USING gin (payload);

-- Query 1
SELECT id FROM jobs WHERE status IN ('queued', 'retrying') ORDER BY created_at LIMIT 10;
-- Query 2
SELECT id FROM events WHERE payload->>'source' = 'stripe';
```
::

<details>
<summary>Answer</summary>

Both queries mismatch their index definitions:

1. **Query 1 (`jobs`)**: A partial index is only usable when the query predicate is logically contained within the index's `WHERE` clause. Because Query 1 asks for `'retrying'` rows too, `WHERE status = 'queued'` is missing those rows, so the planner cannot use `jobs_open_idx`.
2. **Query 2 (`events`)**: `GIN` indexes support JSONB containment (`@>`) and key-existence (`?`) operators, not text extraction (`->>`). Rewrite Query 2 to use `@>` (or build a B-tree expression index on `(payload->>'source')`):

::code-wrapper{language="sql"}
```sql
CREATE INDEX jobs_poll_idx ON jobs (created_at) WHERE status IN ('queued', 'retrying');
SELECT id FROM jobs WHERE status IN ('queued', 'retrying') ORDER BY created_at LIMIT 10;

SELECT id FROM events WHERE payload @> '{"source": "stripe"}';
```
::

</details>
