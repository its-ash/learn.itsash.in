---
title: "12 — Constraints & Keys"
description: "`PRIMARY KEY`, `FOREIGN KEY`, `UNIQUE`, `CHECK`, `NOT NULL`."
section: "Intermediate"
tags: ["constraints", "keys"]
---

# 12 — Constraints & Keys

Constraints are the database's built-in laws — rules enforced inside the storage engine at the exact instant a transaction writes to disk. Application code restarts, races across servers, and ships with bugs, so any business invariant that lives only in your app will eventually break in production. A pro pictures constraints as lock-protected guardrails backed by indexes and metadata checks that make invalid states physically impossible to store.

**Practice goal** · Reject both null and negative quantities.

## Quick prediction

What happens in PostgreSQL when you insert `NULL` into `qty`?

::code-wrapper{language="sql"}
```sql
CREATE TEMP TABLE stock (qty int CHECK (qty >= 0));
INSERT INTO stock (qty) VALUES (NULL);
```
::

<details>
<summary>Check your reasoning</summary>

The insert succeeds and stores `NULL`. A `CHECK` constraint only rejects rows where its expression evaluates to `FALSE`; `NULL >= 0` evaluates to `UNKNOWN`, which passes! You must pair `CHECK` with `NOT NULL` when a value is required.

</details>

## The Constraint Toolkit

| Constraint | Purpose | NULL Behavior |
|---|---|---|
| `NOT NULL` | Column cannot be missing. | Rejects `NULL`. |
| `UNIQUE` | No duplicate values allowed. | Multiple `NULL`s allowed (unless `NULLS NOT DISTINCT`). |
| `PRIMARY KEY` | `NOT NULL` + `UNIQUE`. One per table. | Rejects `NULL`. |
| `FOREIGN KEY` | Value must exist in a parent table. | `NULL` allowed (means "no parent reference"). |
| `CHECK` | Boolean expression on current row. | `UNKNOWN` (`NULL`) passes. |
| `EXCLUDE` (PG) | No two rows satisfy a custom operator predicate. | Depends on operator. |

## NOT NULL & Zero-Downtime Rollouts

Default every column to `NOT NULL` unless missing data has a deliberate business meaning; fewer `NULL`s mean fewer three-valued logic bugs.

**❌ Naive**: Adding `NOT NULL` directly on a busy production table scans every row under an `ACCESS EXCLUSIVE` lock, freezing all reads and writes.

::code-wrapper{language="sql"}
```sql
-- Blocks all traffic while scanning 50M rows!
ALTER TABLE users ALTER COLUMN name SET NOT NULL;
```
::

**✅ Pro**: Backfill first, add an instant `NOT VALID` check constraint, validate concurrently under a light lock, then promote to `NOT NULL`.

::code-wrapper{language="sql"}
```sql
UPDATE users SET name = 'Unknown' WHERE name IS NULL;
ALTER TABLE users ADD CONSTRAINT users_name_nn CHECK (name IS NOT NULL) NOT VALID;
ALTER TABLE users VALIDATE CONSTRAINT users_name_nn;
ALTER TABLE users ALTER COLUMN name SET NOT NULL;
ALTER TABLE users DROP CONSTRAINT users_name_nn;
```
::

Once `users_name_nn` is validated, PostgreSQL knows zero `NULL`s exist and upgrades the column to `NOT NULL` instantaneously without re-scanning the table.

## UNIQUE & NULL Traps

Under the hood, PostgreSQL implements `UNIQUE` by creating a unique B-tree index, so you automatically get fast lookups without creating a second index.

Because `NULL != NULL` in SQL's three-valued logic, standard `UNIQUE` allows multiple `NULL` rows. In PostgreSQL 15+, use `NULLS NOT DISTINCT` when at most one `NULL` row should exist:

::code-wrapper{language="sql"}
```sql
CREATE TABLE users (
  id         BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id  BIGINT NOT NULL,
  email      TEXT NOT NULL,
  reset_code TEXT UNIQUE NULLS NOT DISTINCT, -- allows at most ONE null across the table
  CONSTRAINT users_tenant_email_key UNIQUE (tenant_id, email)
);
```
::

If you want `NULL` rows ignored completely while enforcing uniqueness only on active rows, use a partial unique index instead:

::code-wrapper{language="sql"}
```sql
CREATE UNIQUE INDEX users_active_phone_key
  ON users (phone) WHERE deleted_at IS NULL AND phone IS NOT NULL;
```
::

## PRIMARY KEY: Surrogate vs Natural

A primary key uniquely identifies each row (`NOT NULL` + `UNIQUE`). Prefer modern SQL-standard `GENERATED ALWAYS AS IDENTITY` (or time-ordered UUIDv7 in distributed systems) over legacy `BIGSERIAL`.

| Aspect | Surrogate (`BIGINT IDENTITY` / `UUIDv7`) | Natural (`email`, `country_code`) |
|---|---|---|
| Stability | Immutable forever | Often changes (email change, rebranding) |
| Join width | Compact 8–16 bytes | Wide variable-length strings |
| Cascade cost | Zero `ON UPDATE CASCADE` needed | Key rename locks and rewrites every child FK |

::code-wrapper{language="sql"}
```sql
-- Surrogate PK for mutable entities; composite PK for many-to-many junction tables.
CREATE TABLE order_items (
  order_id   BIGINT  NOT NULL REFERENCES orders(id),
  product_id BIGINT  NOT NULL REFERENCES products(id),
  qty        INTEGER NOT NULL CHECK (qty > 0),
  PRIMARY KEY (order_id, product_id) -- leftmost prefix indexes order_id, NOT product_id
);
```
::

## FOREIGN KEY & Referential Actions

A foreign key guarantees a child row cannot point to a non-existent parent. Choose your `ON DELETE` rule deliberately based on ownership:

| Action | When Parent Is Deleted | Best Use Case |
|---|---|---|
| `RESTRICT` / `NO ACTION` | Blocks deletion (`NO ACTION` can be deferred). | Financial records, guests with bookings. |
| `CASCADE` | Deletes child rows automatically. | Strict composition (`order` → `order_items`). |
| `SET NULL` | Sets child FK column to `NULL`. | Optional links (`employee.manager_id`). |
| `SET DEFAULT` | Resets child FK to its `DEFAULT`. | Fallback owner or unassigned bucket. |

**❌ Naive**: Adding a foreign key without indexing the child column causes parent deletions and joins to full-scan the child table under lock.

::code-wrapper{language="sql"}
```sql
CREATE TABLE orders (
  id          BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  customer_id BIGINT NOT NULL,
  CONSTRAINT orders_customer_fk
    FOREIGN KEY (customer_id) REFERENCES customers(id) ON DELETE RESTRICT
);
-- PostgreSQL indexes PKs automatically, NOT foreign key columns!
CREATE INDEX orders_customer_id_idx ON orders (customer_id);
```
::

### Deferrable Foreign Keys for Circular Graphs

Normally PostgreSQL checks foreign keys at the end of each statement. Adding `DEFERRABLE INITIALLY DEFERRED` waits until `COMMIT`, letting you insert mutually dependent rows cleanly:

::code-wrapper{language="sql"}
```sql
CREATE TABLE teams (
  id        BIGINT PRIMARY KEY,
  leader_id BIGINT CONSTRAINT teams_leader_fk
    REFERENCES members(id) DEFERRABLE INITIALLY DEFERRED
);
```
::

Inside a transaction, both rows can be inserted in any order before `COMMIT` verifies the full graph:

::code-wrapper{language="sql"}
```sql
BEGIN;
INSERT INTO teams (id, leader_id) VALUES (1, 100); -- passes temporarily
INSERT INTO members (id, team_id) VALUES (100, 1);
COMMIT; -- FK check runs here and succeeds
```
::

## CHECK, Domains & EXCLUDE

`CHECK` validates single-row expressions, **domains** package reusable column checks, and **`EXCLUDE`** prevents overlapping ranges across rows (like double-booked hotel rooms) using a GiST index.

::code-wrapper{language="sql"}
```sql
CREATE DOMAIN email_t AS TEXT CHECK (VALUE ~ '^[^@]+@[^@]+\.[^@]+$');

CREATE TABLE products (
  id         BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  price      NUMERIC(10,2) NOT NULL CHECK (price >= 0),
  sale_price NUMERIC(10,2),
  CONSTRAINT valid_discount CHECK (sale_price IS NULL OR sale_price <= price)
);
```
::

For calendar or room reservations, application-level overlap checks fail under concurrent requests. `EXCLUDE USING gist` closes that race condition at the index level:

::code-wrapper{language="sql"}
```sql
CREATE EXTENSION IF NOT EXISTS btree_gist;

CREATE TABLE bookings (
  id      BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  room_id INTEGER   NOT NULL,
  during  TSTZRANGE NOT NULL,
  status  TEXT      NOT NULL DEFAULT 'confirmed',
  EXCLUDE USING gist (room_id WITH =, during WITH &&) WHERE (status <> 'cancelled')
);
```
::

Two concurrent transactions booking room `1` for `[09:00, 10:00)` and `[09:30, 10:30)` collide on the GiST index; PostgreSQL commits one and immediately aborts the other.

## Application Checks vs Database Constraints

**❌ Naive**: Checking uniqueness with a `SELECT` in application code before running `INSERT` creates a classic Time-of-Check to Time-of-Use (TOCTOU) race condition.

::code-wrapper{language="sql"}
```sql
-- Two concurrent requests both see 0 rows, then both INSERT duplicates!
SELECT 1 FROM users WHERE email = 'a@x.com';
INSERT INTO users (email) VALUES ('a@x.com');
```
::

**✅ Pro**: Enforce uniqueness in the schema and handle conflict errors (or `ON CONFLICT`) atomically.

::code-wrapper{language="sql"}
```sql
ALTER TABLE users ADD CONSTRAINT users_email_key UNIQUE (email);
INSERT INTO users (email) VALUES ('a@x.com'); -- atomic B-tree lock check at write time
```
::

## 💡 Tips & Tricks

- **Performance**: Always create an explicit index on every foreign key column (`CREATE INDEX ON child(parent_id)`); without it, parent `DELETE` or `UPDATE` statements trigger full table scans on the child table.
- **Safety**: Default foreign keys to `ON DELETE RESTRICT` and reserve `ON DELETE CASCADE` strictly for owned sub-records (like `order_items`), preventing one accidental parent delete from wiping financial history.
- **Operations**: Add `CHECK` and `FOREIGN KEY` constraints to live tables using `NOT VALID` followed by `VALIDATE CONSTRAINT` in a separate transaction so concurrent reads and writes never block.
- **Idiom**: Give every table-level constraint an explicit, predictable name (`orders_customer_fk`, `products_price_positive`) so application error handlers and migration scripts never guess auto-generated names.
- **Idiom**: Prefer `GENERATED ALWAYS AS IDENTITY` over `SERIAL` / `BIGSERIAL` in modern PostgreSQL for SQL-standard identity sequences with clean permission management.

## ⚠️ Edge Cases & Gotchas

- **Three-Valued Logic**: `CHECK (price > 0)` permits `price = NULL` because `NULL > 0` evaluates to `UNKNOWN`, and `CHECK` only rejects `FALSE`. Always add `NOT NULL` explicitly when missing values are illegal.
- **Multiple NULLs in UNIQUE**: Standard `UNIQUE (col)` allows unlimited `NULL` values; add `NULLS NOT DISTINCT` (PostgreSQL 15+) if `NULL` should collide like a regular value.
- **Composite Key Prefix**: A composite `PRIMARY KEY (tenant_id, id)` speeds up `WHERE tenant_id = 5`, but cannot efficiently serve `WHERE id = 99` without a separate index on `id`.
- **Single-Row Scope in CHECK**: `CHECK` expressions cannot contain subqueries or read other rows/tables, and must use immutable functions (`now()` is forbidden in `CHECK` constraints because past rows would become invalid tomorrow).
- **Immutability of Deferrability**: You cannot run `SET CONSTRAINTS ... DEFERRED` on a standard foreign key unless it was originally created with the `DEFERRABLE` keyword.
- **GiST Operator Classes**: Combining scalar equality (`room_id WITH =`) with range overlap (`during WITH &&`) inside `EXCLUDE USING gist` fails unless the `btree_gist` extension is enabled first.

## 🔍 Spot the Bug

A developer wants `discount_pct` to be required and strictly between `0` and `100`, so they run this migration. Which invalid row still slips into production?

::code-wrapper{language="sql"}
```sql
CREATE TABLE coupons (
  code         TEXT PRIMARY KEY,
  discount_pct INTEGER CONSTRAINT valid_pct
    CHECK (discount_pct >= 0 AND discount_pct <= 100)
);
```
::

<details>
<summary>Answer</summary>

`INSERT INTO coupons (code, discount_pct) VALUES ('VIP', NULL);` succeeds!

Because `NULL >= 0 AND NULL <= 100` evaluates to `UNKNOWN`, the `CHECK` constraint treats it as "not false" and lets the row through. Fix the schema by pairing `NOT NULL` with `CHECK`:

::code-wrapper{language="sql"}
```sql
CREATE TABLE coupons (
  code         TEXT PRIMARY KEY,
  discount_pct INTEGER NOT NULL
    CONSTRAINT valid_pct CHECK (discount_pct BETWEEN 0 AND 100)
);
```
::

</details>
