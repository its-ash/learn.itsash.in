---
title: "08 — Set Operations"
description: "`UNION`/`UNION ALL`/`INTERSECT`/`EXCEPT`, column matching."
section: "Intermediate"
tags: ["set", "operations"]
---

# 08 — Set Operations

While joins stitch tables together **horizontally** (adding columns side by side), set operations stack result sets **vertically** (combining rows from separate queries into one unified stream). In real applications, set operations power unified activity feeds, multi-source customer merges, and staging-vs-production data diffs. Under the hood, a database engineer always asks one question first: *"Do I actually need deduplication?"* — because `UNION ALL` streams rows in $O(1)$ memory via a simple `Append` node, whereas `UNION`, `INTERSECT`, and `EXCEPT` must hash or sort every single row across the entire result set.

**Practice goal** · Stack, intersect, and diff row sets without paying hidden deduplication costs or tripping over `NULL` semantics.

## Quick prediction

What happens in PostgreSQL?

::code-wrapper{language="sql"}
```sql
SELECT NULL UNION SELECT NULL;
```
::

<details>
<summary>Check your reasoning</summary>

Returns **one row** containing `NULL`. Unlike `WHERE NULL = NULL` (which evaluates to `UNKNOWN`), set operations use **`IS NOT DISTINCT FROM`** semantics under the hood — treating two `NULL`s in the same column position as identical duplicates! `UNION ALL` would keep both rows.

</details>

## The Four Set Operations

| Operation | Result | Deduplicates? | Engine Cost |
|---|---|---|---|
| `UNION ALL` | Every row from both queries | ❌ No | $O(1)$ memory `Append` stream |
| `UNION` | Rows from either query | ✅ Yes | Full hash or $O(N \log N)$ sort |
| `INTERSECT` | Rows appearing in **both** queries | ✅ Yes (`INTERSECT ALL` keeps $\min(N, M)$) | Hash / sort intersection |
| `EXCEPT` (`MINUS`) | Rows in left query **not in** right | ✅ Yes (`EXCEPT ALL` keeps $\max(0, N - M)$) | Hash / sort anti-diff |

::code-wrapper{language="sql"}
```sql
-- Cities with BOTH customers and suppliers
SELECT city FROM customers
INTERSECT
SELECT city FROM suppliers;
```
::

::code-wrapper{language="sql"}
```sql
-- Cities with customers where we have ZERO suppliers (NULL-safe set difference!)
SELECT city FROM customers
EXCEPT
SELECT city FROM suppliers;
```
::

## `UNION` vs `UNION ALL` — Never Pay a Reflexive Dedup Tax

Writing `UNION` out of habit when two branches are already disjoint forces PostgreSQL to allocate a giant hash table or disk-spilling sort for zero benefit:

::code-wrapper{language="sql"}
```sql
-- ❌ Naive: 'customer' and 'supplier' literals make duplicates impossible, yet UNION sorts/hashes everything!
SELECT id, name, 'customer' AS kind FROM customers
UNION
SELECT id, name, 'supplier' AS kind FROM suppliers;
```
::

::code-wrapper{language="sql"}
```sql
-- ✅ Pro: UNION ALL streams rows immediately via Append with zero dedup overhead
SELECT id, name, 'customer' AS kind FROM customers
UNION ALL
SELECT id, name, 'supplier' AS kind FROM suppliers;
```
::

Tagging each branch with a provenance literal (`'customer' AS kind`) both documents where each row came from and guarantees disjoint rows.

## Column Alignment & Naming Rules

Set operations match columns strictly **by position**, never by column name:

1. Every branch must return the **exact same number of columns**.
2. Positional types must be compatible (`int` + `bigint` upcasts to `bigint`; `int` + `text` fails in PostgreSQL).
3. Output column names come exclusively from the **first** `SELECT`.

::code-wrapper{language="sql"}
```sql
-- ❌ Subtle Bug: Swapped email and name in branch 2! Both are TEXT, so SQL succeeds silently with corrupted columns.
SELECT id, name, email FROM crm_users
UNION ALL
SELECT id, email, full_name FROM billing_users;
```
::

::code-wrapper{language="sql"}
```sql
-- ✅ Pro: Align column positions explicitly; output headers use branch 1's names (id, name, email)
SELECT id, name, email FROM crm_users
UNION ALL
SELECT id, full_name AS name, email FROM billing_users;
```
::

## `ORDER BY` and `LIMIT` Scope

Unparenthesized `ORDER BY` and `LIMIT` at the bottom of a set query apply to the **entire combined output**, not just the final branch. To take the top $N$ from each branch independently, wrap each branch in parentheses:

::code-wrapper{language="sql"}
```sql
(SELECT name, 'customer' AS kind FROM customers ORDER BY created_at DESC LIMIT 5)
UNION ALL
(SELECT company_name, 'supplier' AS kind FROM suppliers ORDER BY created_at DESC LIMIT 5)
ORDER BY name;
```
::

Each parenthesized subquery can leverage its own `(created_at DESC)` index for a fast 5-row lookup before the final 10-row sort.

## Practical Pro Patterns

### Symmetric Table Diff (Staging vs Production QA)

Comparing `COUNT(*)` misses modified values and swapped rows. Symmetric `EXCEPT ALL` catches every missing, extra, or altered column across two tables, including `NULL` changes and duplicate-count mismatches:

::code-wrapper{language="sql"}
```sql
SELECT 'only_in_prod' AS diff, p.*
FROM (SELECT * FROM prod.pricing EXCEPT ALL SELECT * FROM staging.pricing) p
UNION ALL
SELECT 'only_in_staging' AS diff, s.*
FROM (SELECT * FROM staging.pricing EXCEPT ALL SELECT * FROM prod.pricing) s;
```
::

Compute each `EXCEPT ALL` subtraction before attaching the `'only_in_...'` provenance label, otherwise distinct labels would prevent identical rows from cancelling out. If this query returns zero rows, `prod.pricing` and `staging.pricing` contain the exact same multiset of rows.

### Multiplicity Math: `EXCEPT` vs `EXCEPT ALL`

Suppose `'NYC'` appears **3 times** in `customers` and **1 time** in `suppliers`:

- `EXCEPT` deduplicates first, then removes matches → `'NYC'` appears **0 times**.
- `EXCEPT ALL` subtracts bag counts ($\max(0, 3 - 1)$) → `'NYC'` appears **2 times**.

## 💡 Tips & Tricks

- **Performance**: Default to `UNION ALL` 100% of the time; delete `ALL` only when duplicate elimination across branches is a real business requirement.
- **Debug**: Always project a `'source_name' AS src` provenance column in multi-source `UNION ALL` views so downstream analysts can trace bad records immediately.
- **Safety**: Use `EXCEPT` for ad-hoc "present in A, missing in B" checks — because set operations treat `NULL` as equal to `NULL`, `EXCEPT` never suffers from `NOT IN`'s NULL-poisoning bug.
- **Performance**: Push `WHERE` filters inside every `UNION ALL` branch (or filter a wrapping view where PostgreSQL can push predicates down into each `Append` child's index).
- **Portability**: Oracle spells `EXCEPT` as `MINUS` (Oracle 21c+ finally added `EXCEPT` and `EXCEPT ALL`); MySQL 8.0.31+ added `INTERSECT` and `EXCEPT` alongside `ALL`.

## ⚠️ Edge Cases & Gotchas

- **Operator Precedence Trap**: In standard SQL and PostgreSQL, **`INTERSECT` binds tighter than `UNION` and `EXCEPT`**! `A UNION B INTERSECT C` parses as `A UNION (B INTERSECT C)`, *not* `(A UNION B) INTERSECT C`. Always parenthesize mixed set operations.
- **Positional Same-Type Swap**: Swapping `(first_name, last_name)` with `(last_name, first_name)` in a second `UNION ALL` branch compiles cleanly with zero warnings because both are `text`.
- **First-Branch Column Names Win**: `SELECT a AS x ... UNION ALL SELECT b AS y ... ORDER BY y` fails with `column "y" does not exist` — `ORDER BY` only sees aliases from the first branch (`x`).
- **Untyped `NULL` Type Resolution**: `SELECT NULL AS tag UNION ALL SELECT 42` resolves `tag` to `integer`, whereas `SELECT NULL UNION ALL SELECT NULL` defaults to `text` in PostgreSQL. Cast bare `NULL` placeholders (`NULL::bigint`) explicitly.
- **Memory Spills on Huge `UNION`**: Deduplicating tens of millions of wide rows via `UNION` can exceed `work_mem` and spill gigabytes of temp files to disk.

## 🔍 Spot the Bug

An analyst wants all VIP users from either `web_signups` or `mobile_signups`, **filtered down** to only those present in `verified_emails`. Why does this query return unverified `web_signups` users?

::code-wrapper{language="sql"}
```sql
SELECT email FROM web_signups WHERE plan = 'vip'
UNION
SELECT email FROM mobile_signups WHERE plan = 'vip'
INTERSECT
SELECT email FROM verified_emails;
```
::

<details>
<summary>Answer</summary>

`INTERSECT` has **higher operator precedence** than `UNION` (just like `*` binds tighter than `+`). PostgreSQL evaluates `mobile_signups INTERSECT verified_emails` first, and then `UNION`s **all** VIP `web_signups` onto the result — bypassing email verification for web users!

**Fix**: Wrap the `UNION` in parentheses so `INTERSECT` filters the combined set:

::code-wrapper{language="sql"}
```sql
(SELECT email FROM web_signups WHERE plan = 'vip'
 UNION
 SELECT email FROM mobile_signups WHERE plan = 'vip')
INTERSECT
SELECT email FROM verified_emails;
```
::

</details>
