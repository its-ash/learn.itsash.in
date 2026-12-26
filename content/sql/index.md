---
name: SQL
category: Languages
icon: "ph:database"
order: 8
title: Learn SQL — From Zero to Pro
description: A practical, beginner-to-pro SQL curriculum anchored in PostgreSQL. Master relational thinking, joins, aggregations, window functions, CTEs, transactions, indexing, JSONB, and query optimization through short, punchy examples and real production edge cases.
---

# 🗄️ Learn SQL — From Zero to Pro

## What `sql` Really Is & Who You Become

SQL is not just a string you paste inside an ORM when a query gets complicated — it is a declarative, set-based language for reasoning about truth, relationships, and invariants across millions of rows at once. Instead of writing `for` loops that fetch records one by one, you describe the exact shape of the answer you want, and an industrial query planner chooses the fastest physical execution strategy (hash joins, B-tree index seeks, bitmap scans) to deliver it safely under concurrent load.

By completing this track, you grow from someone who copies `SELECT *` snippets until errors stop into a **relational database specialist** who thinks in sets, anticipates three-valued `NULL` logic before it silently drops rows, designs schemas that make invalid states unrepresentable, and reads `EXPLAIN ANALYZE` plans to turn 8-second timeouts into 2-millisecond index seeks.

## How Will I Learn This? (The Beginner-to-Pro Roadmap)

Every chapter teaches through **short, punchy 1–15 line queries**, side-by-side **❌ Naive → ✅ Pro** comparisons, and concrete ** Spot the Bug** challenges — zero giant boilerplate walls:

1. **Phase 1 — Foundations (01–05)**: Think in sets, understand logical evaluation order (`FROM` before `WHERE` before `SELECT`), filter safely around `NULL`, paginate without `OFFSET` slowdowns, join tables cleanly, and aggregate without row-multiplication bugs.
2. **Phase 2 — Query Composition (06–10)**: Break hard questions into subqueries, CTEs (`WITH`), set operations, and window functions (`OVER`), while mastering data types and three-valued `NULL` logic.
3. **Phase 3 — Schema, Integrity & Transactions (11–15)**: Design tables, keys, and `CHECK` constraints that protect data at rest, build B-tree/partial/covering indexes that actually get used, and control concurrency with ACID isolation levels.
4. **Phase 4 — Modern PostgreSQL Capabilities (16–24)**: Query time zones, `JSONB` documents, arrays, recursive trees, full-text search vectors, triggers, stored functions, sequences, and row-level security.
5. **Phase 5 — Production Engineering (25–30)**: Normalize (and selectively denormalize) models, diagnose plans with `EXPLAIN (ANALYZE, BUFFERS)`, apply advanced analytical patterns, operate `VACUUM`/pooling, and practice on real schemas.

## What Separates a Beginner from a Pro in `sql`

| Dimension | Beginner Habit | Pro Mental Model |
|---|---|---|
| **Thinking style** | Loops over query results in application code (`N+1` queries). | Pushes joins, filters, and conditional aggregates into a single set-based query. |
| **`NULL` handling** | Writes `= NULL`, `!= 'NYC'`, or `NOT IN (subquery)` and loses rows silently. | Treats `NULL` as `UNKNOWN`; uses `IS NULL`, `IS DISTINCT FROM`, and `NOT EXISTS`. |
| **Pagination & sorting** | Uses `ORDER BY created_at LIMIT 20 OFFSET 50000` with unstable ties. | Adds a unique tie-breaker (`created_at DESC, id DESC`) and uses keyset cursors. |
| **Outer joins** | Filters the right table in `WHERE`, accidentally demoting `LEFT JOIN` to `INNER JOIN`. | Places right-table match rules in `ON` and reserves `WHERE` for final row filtering. |
| **Performance** | Sprinkles random single-column indexes when an endpoint feels slow. | Checks `EXPLAIN ANALYZE`, designs composite/partial/covering indexes matching predicates and sort order. |
| **Data integrity** | Validates money in floats (`REAL`) and enforces uniqueness only in app code. | Uses `NUMERIC`, foreign keys, `CHECK` constraints, and partial unique indexes in the database. |

## Prerequisites

- **No prior SQL experience required** — Chapter 01 starts from `SELECT 1 + 1;` and walks through local setup.
- **Database engine**: PostgreSQL 15+ is recommended (the gold-standard open-source engine used throughout this track); SQLite 3.35+ works for most foundational query chapters.
- **Basic terminal familiarity**: Running a CLI client (`psql` or `sqlite3`) or a local Docker container.

### Quick Local Setup

Install and start PostgreSQL on macOS with Homebrew:

::code-wrapper{language="bash"}
```bash
brew install postgresql@16 && brew services start postgresql@16
psql postgres
```
::

Or run an isolated PostgreSQL 16 instance anywhere via Docker:

::code-wrapper{language="bash"}
```bash
docker run --name pg -e POSTGRES_PASSWORD=secret -p 5432:5432 -d postgres:16
psql -h localhost -U postgres
```
::

## Curriculum

### Part I — Foundations

| # | Topic | Why It Matters |
|---|---|---|
| 01 | [Introduction & Setup](/sql/01-introduction-and-setup) | Relational mental model, `psql` power commands, and logical query evaluation order. |
| 02 | [SELECT Basics & Filtering](/sql/02-select-basics-and-filtering) | Explicit projection, `WHERE` predicates, `DISTINCT ON`, and avoiding `NULL` filter traps. |
| 03 | [Sorting, Pagination & LIMIT](/sql/03-sorting-and-pagination) | Deterministic `ORDER BY`, `NULLS LAST`, tie-breakers, and fast O(log N) keyset pagination. |
| 04 | [Joins](/sql/04-joins) | `INNER`, `LEFT`, `FULL`, `CROSS`, anti-joins, join algorithms, and `ON` vs `WHERE` semantics. |
| 05 | [Aggregation & GROUP BY](/sql/05-aggregation-and-group-by) | `COUNT(*)` vs `COUNT(col)`, `HAVING`, `FILTER`, `GROUPING SETS`, and per-entity vs per-row averages. |

### Part II — Query Composition

| # | Topic | Why It Matters |
|---|---|---|
| 06 | [Subqueries](/sql/06-subqueries) | Scalar and correlated subqueries, `EXISTS` vs `IN`, and `LATERAL` joins. |
| 07 | [Common Table Expressions](/sql/07-common-table-expressions) | Readable multi-step pipelines with `WITH`, data-modifying CTEs, and materialization boundaries. |
| 08 | [Set Operations](/sql/08-set-operations) | Combining result sets cleanly with `UNION ALL`, `UNION`, `INTERSECT`, and `EXCEPT`. |
| 09 | [Window Functions](/sql/09-window-functions) | Ranking, running totals, `LAG`/`LEAD`, and custom frames via `OVER (PARTITION BY ...)`. |
| 10 | [Data Types & NULL Handling](/sql/10-data-types-and-null) | Choosing exact types (`NUMERIC`, `TIMESTAMPTZ`, `UUID`), three-valued logic, `COALESCE`, and `NULLIF`. |

### Part III — Schema & Data Definition

| # | Topic | Why It Matters |
|---|---|---|
| 11 | [Tables, Schemas & DDL](/sql/11-tables-and-ddl) | Safe `CREATE`/`ALTER`/`DROP` workflows, namespaces, and temporary vs unlogged tables. |
| 12 | [Constraints & Keys](/sql/12-constraints-and-keys) | Enforcing truth with `PRIMARY KEY`, `FOREIGN KEY`, `UNIQUE`, `CHECK`, and `EXCLUDE`. |
| 13 | [Indexes & Performance](/sql/13-indexes-and-performance) | B-tree, composite column order, partial indexes, expression indexes, and covering `INCLUDE` scans. |
| 14 | [INSERT, UPDATE, DELETE](/sql/14-insert-update-delete) | Batch writes, `RETURNING`, idempotent upserts (`ON CONFLICT`), and safe updates/deletes. |
| 15 | [Transactions & Isolation](/sql/15-transactions-and-isolation) | ACID guarantees, MVCC snapshots, `READ COMMITTED` vs `SERIALIZABLE`, locking, and deadlock prevention. |

### Part IV — Advanced Querying

| # | Topic | Why It Matters |
|---|---|---|
| 16 | [Views & Materialized Views](/sql/16-views-and-materialized-views) | Reusable virtual tables, precomputed reporting snapshots, and `REFRESH CONCURRENTLY`. |
| 17 | [Date & Time Handling](/sql/17-date-and-time) | `TIMESTAMPTZ` vs `TIMESTAMP`, `INTERVAL` arithmetic, `date_trunc`, and DST boundary traps. |
| 18 | [JSON & Array Columns](/sql/18-json-and-arrays) | Querying and GIN-indexing `JSONB` payloads and typed PostgreSQL arrays without losing relational rigor. |
| 19 | [Recursive Queries](/sql/19-recursive-queries) | Walking org charts, category trees, and bill-of-materials graphs with `WITH RECURSIVE` and cycle guards. |
| 20 | [Full-Text Search](/sql/20-full-text-search) | `tsvector`, `tsquery`, relevance ranking, and `pg_trgm` fuzzy search without external search clusters. |

### Part V — Programming in the Database

| # | Topic | Why It Matters |
|---|---|---|
| 21 | [Triggers & Events](/sql/21-triggers-and-events) | `BEFORE`/`AFTER` row and statement triggers, audit trails, and keeping trigger logic predictable. |
| 22 | [Stored Procedures & Functions](/sql/22-stored-procedures-and-functions) | SQL and PL/pgSQL functions, `IMMUTABLE`/`STABLE`/`VOLATILE` planner contracts, and procedures. |
| 23 | [Sequences & Identifiers](/sql/23-sequences-and-identifiers) | `GENERATED ALWAYS AS IDENTITY`, UUIDv4/UUIDv7 trade-offs, and why sequence gaps are normal. |
| 24 | [Security, Roles & Permissions](/sql/24-security-and-roles) | Least-privilege roles, `GRANT`/`REVOKE`, `SECURITY DEFINER` hazards, and Row-Level Security (RLS). |

### Part VI — Production Engineering

| # | Topic | Why It Matters |
|---|---|---|
| 25 | [Normalization & Data Modeling](/sql/25-normalization) | 1NF through BCNF, eliminating update anomalies, and knowing when controlled denormalization pays off. |
| 26 | [Query Optimization & EXPLAIN](/sql/26-query-optimization) | Reading `EXPLAIN (ANALYZE, BUFFERS)`, spotting bad row estimates, and tuning joins and scans. |
| 27 | [Advanced SQL Patterns](/sql/27-advanced-patterns) | Gaps-and-islands, conditional pivots, top-N per group, histograms, and queue claiming (`SKIP LOCKED`). |
| 28 | [Database Administration](/sql/28-database-administration) | Backups, autovacuum & bloat control, replication, and transaction-mode connection pooling. |
| 29 | [Common Pitfalls & Idiomatic Fixes](/sql/29-common-pitfalls) | Rapid-fire catalog of production SQL bugs and their clean, idiomatic replacements. |
| 30 | [Exercises & Project Ideas](/sql/30-exercises-and-projects) | Hands-on drills and end-to-end schema & query challenges from beginner to staff level. |

## Companion References

- [PostgreSQL Official Documentation](https://www.postgresql.org/docs/current/) — accurate, readable reference for the default dialect in this track.
- [SQLite Documentation](https://www.sqlite.org/docs.html) — helpful when contrasting embedded type affinity with strict server types.
- [Use The Index, Luke](https://use-the-index-luke.com/) — visual deep dive into B-tree mechanics and keyset pagination.
- [PostgreSQL Exercises](https://pgexercises.com/) — interactive browser drills to pair with Parts I–IV.
