---
title: "10 — Data Types & NULL Handling"
description: "Three-valued logic, `COALESCE`, `NULLIF`, type coercion."
section: "Intermediate"
tags: ["data", "types", "null"]
---

# 10 — Data Types & NULL Handling

Choosing the wrong data type or misunderstanding `NULL` creates bugs that pass unit tests and corrupt production ledgers months later — from floating-point pennies drifting out of balance to `WHERE status <> 'cancelled'` silently dropping unassigned orders. In SQL, types are hardware-level storage contracts, and `NULL` is **not** a value like `0` or `''` — it is a marker for *unknown* that turns classic boolean logic into **three-valued logic (`TRUE`, `FALSE`, `UNKNOWN`)**. A Principal PostgreSQL Architect picks exact, timezone-safe types up front and treats every nullable column as an explicit state machine.

**Practice goal** · Pick production-safe PostgreSQL types and write `NULL`-proof predicates, math, and string expressions.

## Quick prediction

What happens in PostgreSQL?

::code-wrapper{language="sql"}
```sql
SELECT COALESCE('', 'guest');
```
::

<details>
<summary>Check your reasoning</summary>

Returns **`''` (an empty string)**, not `'guest'`. `COALESCE` returns the first **non-`NULL`** value, and in PostgreSQL (unlike Oracle!) an empty string `''` is a valid non-`NULL` string. Wrap blank user inputs with `NULLIF`: `COALESCE(NULLIF(TRIM(label), ''), 'guest')`.

</details>

## Production PostgreSQL Type Cheat Sheet

| Domain | ✅ Pro Choice | ❌ Avoid | Why It Matters Under the Hood |
|---|---|---|---|
| Primary Keys | `bigint GENERATED ALWAYS AS IDENTITY` (or `uuid` v7) | `int` (`serial`), random `uuid` v4 | `int` overflows at 2.14B rows; random UUIDv4 fragments B-tree pages |
| Money / Rates | `numeric(12, 2)` (or integer minor units / cents) | `real`, `double precision`, `money` | IEEE-754 floats lose exact base-10 decimals; `money` depends on `lc_monetary` |
| Strings | `text` (plus `CHECK (length(col) <= n)` if capped) | `char(n)`, arbitrary `varchar(255)` | `text` and `varchar` share the exact same `varlena` storage; `char(n)` pads spaces |
| Timestamps | `timestamptz` (`timestamp with time zone`) | `timestamp` (without time zone) | `timestamptz` normalizes to UTC microseconds (8 bytes); bare `timestamp` ignores DST/zones |
| Semi-Structured | `jsonb` | `json` | `jsonb` parses once into indexable binary trees; `json` stores raw text and reparses on read |

### `numeric` vs Floating-Point Precision

IEEE-754 binary floats cannot represent `0.1` or `0.2` exactly in base 2:

::code-wrapper{language="sql"}
```sql
-- ❌ Naive: Binary float drifts by 0.00000000000000004 and fails equality!
SELECT (0.1::float8 + 0.2::float8) = 0.3::float8 AS float_eq;   -- false
```
::

::code-wrapper{language="sql"}
```sql
-- ✅ Pro: Base-10000 exact decimal digits — financial ledgers always tie out
SELECT (0.1::numeric + 0.2::numeric) = 0.3::numeric AS num_eq;  -- true
```
::

### `text` vs `char(n)` Space-Padding Trap

`char(n)` wastes space padding strings with trailing blanks and trims spaces inconsistently across comparisons and functions:

::code-wrapper{language="sql"}
```sql
SELECT 'NY'::char(3) = 'NY' AS eq_trimmed,
       octet_length('NY'::char(3)) AS bytes_stored; -- true, but stores 3 bytes ('NY ')!
```
::

Always default to `text`; add `CHECK (char_length(code) = 2)` when enforcing a strict 2-character ISO code.

## Three-Valued Logic (3VL) — How `NULL` Propagates

Every comparison against `NULL` with `=`, `<>`, `<`, or `>` yields **`UNKNOWN`**, and **`WHERE` keeps only `TRUE`** (discarding both `FALSE` and `UNKNOWN`, whereas `CHECK` constraints only reject `FALSE` and **allow `UNKNOWN`**!):

| Expression | Evaluates To | Key Intuition |
|---|---|---|
| `NULL = NULL` / `NULL <> 5` | `UNKNOWN` | Two unknowns cannot be proven equal or unequal |
| `FALSE AND UNKNOWN` | `FALSE` | One `FALSE` already dooms an `AND` |
| `TRUE AND UNKNOWN` | `UNKNOWN` | Result still hinges on the unknown side |
| `TRUE OR UNKNOWN` | `TRUE` | One `TRUE` already satisfies an `OR` |
| `NOT UNKNOWN` | `UNKNOWN` | Negating an unknown is still unknown |

### The `<>` and `NOT` Filter Trap

::code-wrapper{language="sql"}
```sql
-- ❌ Naive: Silently DROPS rows where status IS NULL (NULL <> 'cancelled' is UNKNOWN!)
SELECT id, status FROM orders WHERE status <> 'cancelled';
```
::

::code-wrapper{language="sql"}
```sql
-- ✅ Pro: IS DISTINCT FROM treats NULL as a comparable state (NULL is distinct from 'cancelled' → TRUE)
SELECT id, status FROM orders WHERE status IS DISTINCT FROM 'cancelled';
```
::

For indexed high-throughput filters, note that `IS DISTINCT FROM` cannot always use a plain B-tree range scan as cleanly as `(status <> 'cancelled' OR status IS NULL)` — check `EXPLAIN` on large tables. For booleans, `WHERE active IS NOT TRUE` cleanly captures both `FALSE` and `NULL`.

## Essential `NULL` Toolkit

### `COALESCE` & `NULLIF` (Safe Defaults and Zero-Division)

::code-wrapper{language="sql"}
```sql
-- Turn blank strings into NULL, then fall back to 'Anonymous'
SELECT COALESCE(NULLIF(TRIM(nickname), ''), full_name, 'Anonymous') AS display_name
FROM users;
```
::

::code-wrapper{language="sql"}
```sql
-- Safe division: NULLIF(total, 0) yields NULL instead of crashing with division_by_zero
SELECT COALESCE(conversions::numeric / NULLIF(visits, 0), 0) AS conversion_rate
FROM daily_funnel;
```
::

Beware integer division in PostgreSQL: `1 / 2` truncates to `0`! Always cast at least one operand to `numeric` (`conversions::numeric / ...`).

### Aggregates and String Concatenation with `NULL`

Aggregates (`SUM`, `AVG`, `MIN`, `MAX`, `COUNT(col)`) **skip `NULL` rows**, whereas `||` string concatenation **poisons** the entire string if any piece is `NULL`:

::code-wrapper{language="sql"}
```sql
-- ❌ Naive: If middle_name IS NULL, 'Alice ' || NULL || ' Smith' becomes NULL!
SELECT first_name || ' ' || middle_name || ' ' || last_name AS full_name FROM users;
```
::

::code-wrapper{language="sql"}
```sql
-- ✅ Pro: CONCAT_WS skips NULL arguments AND omits extra spaces automatically
SELECT CONCAT_WS(' ', first_name, middle_name, last_name) AS full_name FROM users;
```
::

Watch `AVG` and `SUM` carefully:

- `AVG` over `[10, 20, NULL]` divides `30 / 2 = 15`, **not** `30 / 3 = 10`. Use `AVG(COALESCE(score, 0))` only when missing truly means zero.
- `SUM` over zero matching rows returns `NULL`, **not** `0` — wrap dashboard totals in `COALESCE(SUM(amount), 0)`.

### `UNIQUE` Constraints and `NULL`s (PostgreSQL 15+ `NULLS NOT DISTINCT`)

By standard SQL rules, a `UNIQUE (email)` column permits **multiple `NULL` rows**. In PostgreSQL 15+, you can control this directly:

::code-wrapper{language="sql"}
```sql
-- Allow at most ONE row with a NULL external_token per tenant (PostgreSQL 15+)
CREATE TABLE api_keys (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id bigint NOT NULL,
  external_token text,
  UNIQUE NULLS NOT DISTINCT (tenant_id, external_token)
);
```
::

## 💡 Tips & Tricks

- **Safety**: Declare every column `NOT NULL` by default. Only allow `NULL` when "unknown / not yet happened" (`shipped_at`, `deleted_at`) is a genuine domain state.
- **Idiom**: Chain `COALESCE(NULLIF(TRIM(input), ''), 'fallback')` whenever cleaning web form inputs where empty strings and `NULL` arrive interchangeably.
- **Safety**: Always store timestamps in `timestamptz` and configure servers in `UTC` — converting to local user timezones belongs at the presentation edge (`AT TIME ZONE 'Asia/Kolkata'`).
- **Idiom**: Use explicit `CAST(x AS numeric)` or PostgreSQL's concise `x::numeric` before `/` division so `3 / 4` produces `0.75` instead of integer `0`.
- **Debug**: Generate instant million-row edge-case datasets (including `NULL`s and date boundaries) with `generate_series('2026-01-01'::timestamptz, '2026-01-07'::timestamptz, INTERVAL '1 day')`.

## ⚠️ Edge Cases & Gotchas

- **`CHECK` Passes on `UNKNOWN` (`NULL`)**: `CHECK (discount < price)` **succeeds** when `discount` is `NULL` (`NULL < 100` is `UNKNOWN`, and `CHECK` only blocks `FALSE`)! Pair `CHECK` with `NOT NULL` unless `NULL` should bypass the rule.
- **Simple `CASE col WHEN NULL` Never Matches**: `CASE status WHEN NULL THEN 'missing' END` tests `status = NULL` (`UNKNOWN`) and falls through to `ELSE`! Always write searched `CASE WHEN status IS NULL THEN 'missing' END`.
- **Integer Division Truncation**: `SELECT 5 / 2` returns `2` in PostgreSQL and SQL Server (unlike MySQL/SQLite which return `2.5`).
- **`GREATEST` / `LEAST` Note**: Unlike standard SQL and MySQL (where `GREATEST(5, NULL)` returns `NULL`), **PostgreSQL's `GREATEST(5, NULL)` ignores `NULL`s and returns `5`** (returning `NULL` only if *all* arguments are `NULL`). Don't assume cross-engine portability!
- **`jsonb` vs SQL `NULL`**: Inside `jsonb`, `'{"a": null}'::jsonb -> 'a'` is a **non-SQL-NULL JSON null token**, whereas `->> 'a'` extracts it as a true SQL `NULL`!

## 🔍 Spot the Bug

A billing table has `CHECK (refund_amount <= paid_amount)`, where `refund_amount` defaults to `0` but `paid_amount` is nullable until payment clears. What happens when an attacker or buggy service runs this `INSERT`?

::code-wrapper{language="sql"}
```sql
CREATE TABLE charges (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  paid_amount numeric(10, 2),
  refund_amount numeric(10, 2) NOT NULL DEFAULT 0,
  CHECK (refund_amount <= paid_amount)
);

INSERT INTO charges (paid_amount, refund_amount) VALUES (NULL, 9999.99);
```
::

<details>
<summary>Answer</summary>

The **`INSERT` succeeds** and records a `$9,999.99` refund on an unpaid (`NULL`) charge! `9999.99 <= NULL` evaluates to `UNKNOWN`. While `WHERE` rejects `UNKNOWN`, SQL **`CHECK` constraints only reject `FALSE`** — `TRUE` and `UNKNOWN` both pass!

**Fix**: Make `paid_amount` `NOT NULL DEFAULT 0`, or guard `NULL` explicitly inside the `CHECK`:

::code-wrapper{language="sql"}
```sql
ALTER TABLE charges
  ADD CONSTRAINT charges_valid_refund
  CHECK (refund_amount = 0 OR (paid_amount IS NOT NULL AND refund_amount <= paid_amount));
```
::

</details>
