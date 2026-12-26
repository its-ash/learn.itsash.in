---
title: "25 — Normalization & Data Modeling"
description: "1NF–BCNF, denormalization tradeoffs, surrogate keys."
section: "Advanced"
tags: ["normalization"]
---

# 25 — Normalization & Data Modeling

Every duplicated fact in a database is a ticking clock waiting for two rows to disagree. Normalization organizes tables so every business fact lives in **exactly one place**, turning messy update bugs into impossible states enforced by primary and foreign keys. A pro architect models transactional (OLTP) data in strict Third Normal Form (3NF), and denormalizes *only* when `EXPLAIN ANALYZE` proves a hot read path needs it—always pairing denormalized copies with an automated sync mechanism.

**Practice goal** · Check for missing and duplicate emails separately.

## Quick prediction

What happens in PostgreSQL?

::code-wrapper{language="sql"}
```sql
SELECT count(*), count(email), count(DISTINCT email) FROM users;
```
::

<details>
<summary>Check your reasoning</summary>

`count(DISTINCT email)` silently ignores `NULL` rows. Comparing all three counts in one pass tells you total rows, non-null emails, and unique emails before you promote `email` to a `UNIQUE NOT NULL` candidate key.

</details>

## Why Normalize? — The Three Anomalies

Storing customer details directly inside an `orders` table (`order_id, customer_name, customer_city, amount`) creates three classic failure modes:

| Anomaly | What Goes Wrong | Normalized Fix |
|---|---|---|
| **Update Anomaly** | Alice moves to Boston; updating 2 of her 3 order rows leaves contradictory cities. | Store `city` once on `customers`; update 1 row. |
| **Insertion Anomaly** | You cannot record a new customer until they place at least one order. | Insert into `customers` independently of `orders`. |
| **Deletion Anomaly** | Deleting Alice's only cancelled order accidentally erases Alice's customer record. | Delete from `orders`; `customers` row remains intact. |

## The Normal Forms (1NF → BCNF)

> **Codd's Mantra**: Every non-key attribute must depend on **the key** (1NF), **the whole key** (2NF), and **nothing but the key** (3NF).

### 1NF — Atomic Values (No Repeating Lists in a Cell)

**❌ Naive**: Stuffing comma-separated values into a single text column blocks indexing (`LIKE '%tech%'` matches `'biotech'`), prevents foreign keys, and loses per-item quantities.

::code-wrapper{language="sql"}
```sql
CREATE TABLE bad_orders (
  id BIGINT PRIMARY KEY,
  items TEXT NOT NULL -- 'apple, banana, cherry'
);
```
::

**✅ Pro**: Extract repeating items into a child table with a composite primary key and foreign keys.

::code-wrapper{language="sql"}
```sql
CREATE TABLE order_items (
  order_id BIGINT NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  product_id BIGINT NOT NULL REFERENCES products(id),
  quantity INTEGER NOT NULL CHECK (quantity > 0),
  PRIMARY KEY (order_id, product_id)
);
```
::

### 2NF — No Partial Dependencies on Composite Keys

When a table has a composite primary key like `(order_id, product_id)`, every non-key column must depend on **both** columns together, not just one half.

**❌ Naive**: Putting `product_name` on `order_items`—it depends only on `product_id`, duplicating the name across thousands of orders.

**✅ Pro**: Keep `product_name` in `products(id, name)`, while `unit_price` **does** belong on `order_items` because it captures the historical price *for that specific order* at purchase time!

::code-wrapper{language="sql"}
```sql
CREATE TABLE order_items (
  order_id BIGINT NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  product_id BIGINT NOT NULL REFERENCES products(id),
  quantity INTEGER NOT NULL CHECK (quantity > 0),
  unit_price NUMERIC(10,2) NOT NULL CHECK (unit_price >= 0), -- historical snapshot!
  PRIMARY KEY (order_id, product_id)
);
```
::

### 3NF & BCNF — No Transitive Dependencies

Non-key columns must not depend on *other* non-key columns (`customer_id → zip_code → city`).

::code-wrapper{language="sql"}
```sql
CREATE TABLE zip_codes (
  zip TEXT PRIMARY KEY,
  city TEXT NOT NULL,
  state CHAR(2) NOT NULL
);

CREATE TABLE addresses (
  id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  user_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  zip TEXT NOT NULL REFERENCES zip_codes(zip)
);
```
::

**Boyce-Codd Normal Form (BCNF)** tightens 3NF for rare tables with overlapping candidate keys: *every* determinant column must itself be a candidate key. For 99% of production OLTP schemas, clean 3NF is already BCNF.

## Surrogate vs Natural Keys

Use stable **surrogate keys** (`BIGINT GENERATED ALWAYS AS IDENTITY` or `UUIDv7` in distributed systems) as primary keys, while enforcing **natural keys** (`email`, `sku`) with `UNIQUE NOT NULL` constraints:

::code-wrapper{language="sql"}
```sql
CREATE TABLE users (
  id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY, -- immutable surrogate PK
  email TEXT NOT NULL UNIQUE                          -- mutable business key
);

CREATE TABLE countries (
  iso_code CHAR(2) PRIMARY KEY, -- rare stable natural PK ('US', 'IN', 'JP')
  name TEXT NOT NULL
);
```
::

## Core Relationship & Hierarchy Patterns

### 1:1, 1:N, and M:N Junction Tables

- **1:N**: Put `customer_id REFERENCES customers(id)` on the "many" side (`orders`), and **always index the FK**.
- **1:1**: Make the child table's `PRIMARY KEY` also its `REFERENCES users(id)` foreign key.
- **M:N**: Create a junction table whose `PRIMARY KEY (student_id, course_id)` prevents duplicates and holds relationship metadata (`enrolled_at`, `grade`):

::code-wrapper{language="sql"}
```sql
CREATE TABLE enrollments (
  student_id BIGINT NOT NULL REFERENCES students(id) ON DELETE CASCADE,
  course_id BIGINT NOT NULL REFERENCES courses(id) ON DELETE CASCADE,
  enrolled_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (student_id, course_id)
);
CREATE INDEX enrollments_course_idx ON enrollments (course_id);
```
::

### Hierarchies — Adjacency List

Model trees (categories, org charts, threads) with a self-referencing `parent_id` and traverse them with `WITH RECURSIVE`:

::code-wrapper{language="sql"}
```sql
CREATE TABLE categories (
  id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  parent_id BIGINT REFERENCES categories(id) ON DELETE SET NULL,
  name TEXT NOT NULL,
  slug TEXT NOT NULL UNIQUE
);
CREATE INDEX categories_parent_idx ON categories (parent_id);
```
::

## OLTP (Normalized) vs OLAP (Star Schema & SCD Type 2)

Do not force one table layout to serve both high-concurrency writes and billion-row historical aggregations. Keep OLTP in 3NF, and project analytics into a **Star Schema** (central `fact_order_items` + `dim_users`, `dim_products`, `dim_dates`).

To preserve historical accuracy when dimensions change (e.g., a user moves from NYC to Boston), use **Slowly Changing Dimension Type 2 (SCD2)** with validity ranges:

::code-wrapper{language="sql"}
```sql
CREATE TABLE dim_users_scd2 (
  user_sk BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  user_id BIGINT NOT NULL,
  city TEXT NOT NULL,
  valid_from TIMESTAMPTZ NOT NULL DEFAULT now(),
  valid_to TIMESTAMPTZ,
  is_current BOOLEAN NOT NULL DEFAULT true
);
```
::

## Classic Modeling Anti-Patterns

### 1. Entity-Attribute-Value (EAV) Tables

**❌ Naive**: Storing `(product_id, attr_name, attr_value TEXT)` erases data types, prohibits `NOT NULL` checks, and requires N self-joins to filter N attributes.

**✅ Pro**: Keep core attributes as typed columns and put variable category-specific specs in an indexed `JSONB` column:

::code-wrapper{language="sql"}
```sql
CREATE TABLE products (
  id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  name TEXT NOT NULL,
  price NUMERIC(10,2) NOT NULL CHECK (price >= 0),
  specs JSONB NOT NULL DEFAULT '{}'
);
CREATE INDEX products_specs_gin_idx ON products USING GIN (specs);
```
::

### 2. Polymorphic Associations (`target_type` + `target_id`)

**❌ Naive**: `commentable_type TEXT` + `commentable_id BIGINT` cannot declare a database `FOREIGN KEY`, guaranteeing orphaned rows over time.

**✅ Pro**: Use explicit nullable foreign keys guarded by `num_nonnulls(...) = 1` so PostgreSQL enforces referential integrity on every target:

::code-wrapper{language="sql"}
```sql
CREATE TABLE comments (
  id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  body TEXT NOT NULL,
  post_id BIGINT REFERENCES posts(id) ON DELETE CASCADE,
  video_id BIGINT REFERENCES videos(id) ON DELETE CASCADE,
  CHECK (num_nonnulls(post_id, video_id) = 1)
);
```
::

## Deliberate Denormalization Tools

When a normalized read query is **measured** slow even with proper indexes, reach for database-managed denormalization before hand-rolling duplicate columns:

::code-wrapper{language="sql"}
```sql
CREATE MATERIALIZED VIEW daily_sales AS
  SELECT date_trunc('day', created_at)::date AS sale_date,
         count(*) AS order_count,
         sum(total) AS revenue
  FROM orders GROUP BY 1;

CREATE UNIQUE INDEX daily_sales_date_idx ON daily_sales (sale_date);
REFRESH MATERIALIZED VIEW CONCURRENTLY daily_sales;
```
::

## 💡 Tips & Tricks

- **Idiom**: Model **business entities**, not UI screens. Screens change every sprint; normalized domain concepts (`users`, `orders`, `payments`, `shipments`) endure for years.
- **Performance**: When you create a composite primary key `(a_id, b_id)` on a junction table, add a separate index on `(b_id)`—the PK's B-tree only accelerates lookups leading with `a_id`.
- **Idiom**: Snapshot mutable values that belong to an immutable event (`order_items.unit_price`, `invoices.billing_address_snapshot`). That is domain accuracy, not broken normalization.
- **Performance**: Use `REFRESH MATERIALIZED VIEW CONCURRENTLY` (requires a `UNIQUE` index on the view) so dashboard refreshes never lock concurrent readers.
- **Portability**: If you need distributed ID generation without coordination, prefer time-ordered `UUIDv7` (`uuidv7()` in PostgreSQL 18+) over random `UUIDv4`, which fragments B-tree pages on insert.

## ⚠️ Edge Cases & Gotchas

- **Premature Denormalization**: Copying `customer_name` onto `orders` "to save a join" before measuring usually trades a 0.05 ms PK index lookup for permanent sync bugs.
- **PostgreSQL Arrays vs 1NF**: `TEXT[]` with a `GIN` index is pragmatic for simple, unordered tags (`ARRAY['sql', 'postgres']`) that have no metadata or foreign keys, but fails as soon as tags need descriptions, slugs, or rename cascades.
- **Soft Deletes vs Unique Constraints**: Adding `deleted_at TIMESTAMPTZ` means `UNIQUE (email)` blocks a deleted user from re-registering. Use a partial unique index instead: `CREATE UNIQUE INDEX users_active_email_idx ON users (email) WHERE deleted_at IS NULL;`.
- **Wide "God Tables"**: A 180-column table where 70% of columns are `NULL` per row bloats row headers and hurts cache density; extract optional role/subtype fields into a 1:1 table.

## 🔍 Spot the Bug

A team models product categories as a comma-separated column to "keep the schema simple" and queries `"tech"` items:

::code-wrapper{language="sql"}
```sql
CREATE TABLE products (
  id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  name TEXT NOT NULL,
  categories TEXT NOT NULL -- e.g. 'electronics,tech,accessories'
);

SELECT id, name FROM products WHERE categories LIKE '%tech%';
```
::

<details>
<summary>Answer</summary>

Violating 1NF causes four immediate bugs here:

1. **Silent wrong results**: `LIKE '%tech%'` matches `'biotech'` and `'fintech'`.
2. **Full table scan**: A leading wildcard `%` cannot use a standard B-tree index.
3. **Zero data integrity**: Nothing prevents `'Tech'`, `'tech '`, or typos, and renaming a category requires fragile string-replace updates across every product.
4. **Fix**: Normalize into `categories(id, name UNIQUE)` and `product_categories(product_id, category_id, PRIMARY KEY (product_id, category_id))` with an index on `category_id` (or use `TEXT[]` with a `GIN` index and `'tech' = ANY(categories)` if categories never carry metadata).

</details>
