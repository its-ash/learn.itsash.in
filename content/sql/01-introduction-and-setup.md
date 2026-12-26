---
title: "01 — Introduction & Setup"
description: "Relational model, PostgreSQL/SQLite install, `psql`/`sqlite3`."
section: "Foundations"
tags: ["introduction", "setup"]
---

# 01 — Introduction & Setup

When you send SQL to a database, you never write a `for` loop telling the engine *how* to walk files on disk — you declare *what* set of rows must be true, and the query optimizer compiles the fastest execution plan (index seeks, hash tables, memory sorts) on the fly. In real software, databases outlive application frameworks by decades, so mastering strict relational types, constraints, and logical evaluation order prevents data corruption before bad app code can ever commit it. Under the hood, a pro pictures every query passing through three strict stages — **Parse → Plan → Execute** — and inspects that plan directly rather than guessing.

**Practice goal** · Keep a fraction when dividing two counts.

## Quick prediction

What does PostgreSQL return here?

::code-wrapper{language="sql"}
```sql
SELECT 1 / 2;
```
::

<details>
<summary>Check your reasoning</summary>

Returns `0`. Both `1` and `2` are integer literals, and PostgreSQL integer division truncates toward zero. Cast one side or use a decimal literal (`SELECT 1.0 / 2;` or `SELECT 1::numeric / 2;`) to get `0.5`.

</details>

## What Makes SQL Different

- **Declarative**: You specify the shape and predicates of the result; the cost-based planner picks the physical algorithm.
- **Set-based**: Operators consume and emit whole sets (relations) of rows at once rather than mutating variables row-by-row.
- **Strongly typed & constrained**: Columns enforce types (`NUMERIC`, `TIMESTAMPTZ`, `UUID`) and invariants (`NOT NULL`, `CHECK`, `FOREIGN KEY`) at storage time.
- **Transactional (ACID)**: Multi-step writes commit atomically or roll back cleanly under concurrent traffic.

You don't even need a table to test expressions — `SELECT` can evaluate pure calculations immediately:

::code-wrapper{language="sql"}
```sql
SELECT 2 + 3 AS total, 1.0 / 2 AS ratio, CURRENT_DATE AS today;
```
::

## The Relational Model in Miniature

Data lives in **tables** made of typed **columns** and unordered **rows**. Primary keys uniquely identify rows; foreign keys link related tables without duplicating data, and `CHECK` constraints ban nonsensical states (like negative prices or floating-point rounding drift).

1. **Customers table** with a strict non-empty name check:

::code-wrapper{language="sql"}
```sql
CREATE TABLE customers (
  id         BIGSERIAL PRIMARY KEY,
  email      TEXT NOT NULL UNIQUE,
  name       TEXT NOT NULL CHECK (name <> ''),
  city       TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
);
```
::

2. **Orders table** referencing `customers(id)` and storing money in exact `NUMERIC` (never `REAL`/`FLOAT`):

::code-wrapper{language="sql"}
```sql
CREATE TABLE orders (
  id          BIGSERIAL PRIMARY KEY,
  customer_id BIGINT NOT NULL REFERENCES customers(id) ON DELETE RESTRICT,
  status      TEXT NOT NULL DEFAULT 'pending'
              CHECK (status IN ('pending', 'paid', 'shipped', 'cancelled')),
  amount      NUMERIC(12, 2) NOT NULL CHECK (amount >= 0),
  ordered_on  DATE NOT NULL DEFAULT CURRENT_DATE
);
```
::

3. **Targeted indexes** — a composite index for "customer's recent orders" and a partial index covering only active pending work:

::code-wrapper{language="sql"}
```sql
CREATE INDEX idx_orders_customer_date ON orders (customer_id, ordered_on DESC);
CREATE INDEX idx_orders_pending ON orders (ordered_on) WHERE status = 'pending';
```
::

## SQL Dialects Matter

ANSI/ISO SQL is the shared baseline, but every engine extends it differently. This track uses **PostgreSQL** by default and calls out portability differences when they bite:

| Feature | PostgreSQL | MySQL 8+ | SQLite 3.35+ | SQL Server |
|---|---|---|---|---|
| `RETURNING` on writes | ✅ | ❌ | ✅ | ✅ (`OUTPUT`) |
| Binary indexed JSON (`JSONB`) | ✅ | `JSON` | `TEXT` / JSONB | `JSON` |
| Window functions (`OVER`) | ✅ | ✅ | ✅ | ✅ |
| `FULL OUTER JOIN` | ✅ | ❌ | ✅ (3.39+) | ✅ |
| Native `BOOLEAN` type | ✅ | `TINYINT(1)` | `INTEGER` (0/1) | `BIT` |
| `LIMIT` / `OFFSET` | ✅ | ✅ | ✅ | `OFFSET ... FETCH` |

## Local Setup & CLI Workflow

Install PostgreSQL locally (macOS Homebrew, Linux `apt`, or Docker) so you can test every snippet interactively.

macOS with Homebrew:

::code-wrapper{language="bash"}
```bash
brew install postgresql@16 && brew services start postgresql@16
createdb practice && psql -d practice
```
::

Any OS via Docker:

::code-wrapper{language="bash"}
```bash
docker run --name pg -e POSTGRES_PASSWORD=secret -e POSTGRES_DB=practice -p 5432:5432 -d postgres:16
psql -h localhost -U postgres -d practice
```
::

Lightweight zero-server option with SQLite:

::code-wrapper{language="bash"}
```bash
sqlite3 practice.db
```
::

### Essential `psql` Commands

`psql` is faster than any GUI once you know six meta-commands:

| Command | What It Does |
|---|---|
| `\l` / `\c dbname` | List all databases / switch connection to `dbname`. |
| `\dt` / `\dt+` | List tables (add `+` to see on-disk table sizes). |
| `\d tablename` | Inspect columns, types, defaults, indexes, and foreign keys. |
| `\x` | Toggle expanded vertical output — essential for wide rows. |
| `\timing` | Show exact execution time in milliseconds after every query. |
| `\e` / `\i file.sql` | Edit current query in `$EDITOR` / execute a `.sql` script file. |

Scripting queries directly from your shell (`-At` outputs raw unaligned values for shell pipelines):

::code-wrapper{language="bash"}
```bash
psql -d practice -f seed.sql
psql -d practice -At -c "SELECT count(*) FROM customers;"
```
::

### Seed Data Used Across Foundations

Run this small seed once so you can experiment with Chapters 01–05 hands-on (notice Carol's `NULL` city — we will use it to expose `NULL` traps):

::code-wrapper{language="sql"}
```sql
INSERT INTO customers (email, name, city) VALUES
  ('alice@example.com', 'Alice', 'NYC'),
  ('bob@example.com',   'Bob',   'LA'),
  ('carol@example.com', 'Carol', NULL);

INSERT INTO orders (customer_id, status, amount, ordered_on) VALUES
  (1, 'paid',    99.50, '2026-01-10'),
  (1, 'shipped', 12.00, '2026-02-14'),
  (2, 'paid',   450.00, '2026-02-14'),
  (3, 'pending',  7.25, '2026-03-01');
```
::

## SQL Statement Categories

| Category | Keywords | Purpose |
|---|---|---|
| **DDL** (Data Definition) | `CREATE`, `ALTER`, `DROP`, `TRUNCATE` | Define or evolve tables, views, and indexes. |
| **DML / DQL** (Data Manipulation & Query) | `SELECT`, `INSERT`, `UPDATE`, `DELETE` | Query and mutate row sets. |
| **TCL** (Transaction Control) | `BEGIN`, `COMMIT`, `ROLLBACK`, `SAVEPOINT` | Control atomic ACID boundaries. |
| **DCL** (Data Control) | `GRANT`, `REVOKE` | Manage role permissions and access security. |

## How a Query Actually Executes

Although you write `SELECT` at the top of a query, SQL evaluates clauses in a strict **logical evaluation order**:

> **1.** `FROM` / `JOIN` → **2.** `WHERE` → **3.** `GROUP BY` → **4.** `HAVING` → **5.** `SELECT` → **6.** `DISTINCT` → **7.** `ORDER BY` → **8.** `LIMIT` / `OFFSET`

Because `WHERE` runs at step 2 and `SELECT` aliases aren't created until step 5, referencing a `SELECT` alias inside `WHERE` always fails!

**❌ Naive — using a `SELECT` alias inside `WHERE`**:

::code-wrapper{language="sql"}
```sql
SELECT amount * 1.08 AS taxed
FROM orders
WHERE taxed > 100; -- ERROR: column "taxed" does not exist
```
::

**✅ Pro — filter on the underlying expression in `WHERE`, and use the alias in `ORDER BY` (step 7)**:

::code-wrapper{language="sql"}
```sql
SELECT amount * 1.08 AS taxed
FROM orders
WHERE amount * 1.08 > 100
ORDER BY taxed DESC;
```
::

### Inspecting the Planner with `EXPLAIN`

`EXPLAIN` shows the planner's estimated tree without running the query; `EXPLAIN ANALYZE` actually executes the query (including writes if you wrap an `UPDATE`!) and prints real row counts and milliseconds:

::code-wrapper{language="sql"}
```sql
EXPLAIN ANALYZE
SELECT c.name, o.amount
FROM customers c
JOIN orders o ON o.customer_id = c.id
WHERE o.amount > 50;
```
::

Read execution plans **from the deepest indented node outward**: PostgreSQL scans and filters the inner rows first, builds a hash table or probes an index, and emits joined rows upward.

## 💡 Tips & Tricks

- **Performance**: Run `EXPLAIN (ANALYZE, BUFFERS)` *before* adding a new index — unused indexes add write overhead on every `INSERT`/`UPDATE` without speeding up reads.
- **Performance**: `SELECT count(*) FROM huge_table;` forces a full visibility scan in PostgreSQL MVCC. When a fast dashboard estimate is enough, read planner statistics instead:

::code-wrapper{language="sql"}
```sql
SELECT reltuples::bigint AS approx_rows
FROM pg_class
WHERE relname = 'orders';
```
::

- **Debug**: Turn on `\x auto` in `~/.psqlrc` so narrow results render as clean tables and wide rows automatically flip to vertical key-value cards.
- **Portability**: Prefer ANSI `CURRENT_TIMESTAMP` and `<>` when writing SQL meant to run across PostgreSQL, SQLite, and SQL Server.

## ⚠️ Edge Cases & Gotchas

- **Quoted identifier trap**: Unquoted identifiers fold to lowercase in PostgreSQL (`Users` becomes `users`), whereas `"Users"` locks in mixed case permanently:

::code-wrapper{language="sql"}
```sql
CREATE TABLE "Users" (id INT);
SELECT id FROM Users; -- ERROR: relation "users" does not exist (must quote "Users" forever!)
```
::

- **Forgotten semicolon in `psql`**: When the prompt changes from `practice=#` to `practice-#`, `psql` is still waiting for a closing `;` (or `\r` to abort the buffer).
- **SQLite type affinity**: Unlike PostgreSQL, non-`STRICT` SQLite tables accept `'hello'` inside an `INTEGER` column unless declared with `STRICT`. Learn schema discipline on PostgreSQL (or use `CREATE TABLE ... STRICT` in SQLite 3.37+).
- **Reserved-word table names**: Naming tables `user`, `order`, or `group` collides with SQL keywords (`SELECT CURRENT_USER`, `ORDER BY`, `GROUP BY`). Always use plural snake_case names like `users`, `orders`, and `groups`.
- **Sequence gaps on rollback**: `BIGSERIAL` and `IDENTITY` sequences increment outside transactions so concurrent writers never block each other. Rolled-back inserts leave ID gaps (`1, 2, 4`) — that is normal by design, never a bug.
- **Passwords in CLI flags**: Passing `psql postgresql://user:secret@host/db` leaks credentials into shell history and `ps aux`. Store credentials in `~/.pgpass` (`chmod 0600`) instead.
- **`CREATE DATABASE` inside transactions**: `CREATE DATABASE` cannot execute inside a `BEGIN ... COMMIT` block; run it standalone or via the `createdb` CLI.

## 🔍 Spot the Bug

A newcomer writes this query to find customers who have spent over `$100` in total, and hits two separate SQL errors even after fixing the first one:

::code-wrapper{language="sql"}
```sql
SELECT customer_id, SUM(amount) AS total_spent
FROM orders
WHERE total_spent > 100
GROUP BY customer_id;
```
::

What are the **two** distinct rules violated here, and what is the clean fix?

<details>
<summary>Answer</summary>

1. **Alias visibility (`WHERE` runs before `SELECT`)**: `total_spent` does not exist when `WHERE` executes (`column "total_spent" does not exist`).
2. **Aggregates cannot live in `WHERE`**: Even replacing `total_spent` with `SUM(amount)` inside `WHERE` fails (`aggregate functions are not allowed in WHERE`) because `WHERE` filters individual rows *before* `GROUP BY` collapses them.

Filter aggregated groups in `HAVING` (which executes right after `GROUP BY`) using the raw aggregate expression:

::code-wrapper{language="sql"}
```sql
SELECT customer_id, SUM(amount) AS total_spent
FROM orders
GROUP BY customer_id
HAVING SUM(amount) > 100;
```
::

</details>
