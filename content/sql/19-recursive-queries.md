---
title: "19 — Recursive Queries"
description: "Recursive CTEs, tree traversal, graph patterns."
section: "Advanced"
tags: ["recursive", "queries"]
---

# 19 — Recursive Queries

Standard SQL joins require you to know how many levels deep a hierarchy goes before writing the query—fine for two tables, impossible for an org chart, folder tree, or multi-level bill of materials with arbitrary depth. `WITH RECURSIVE` gives SQL a clean loop: you write one seed query and one step query that joins against the previous step's output until no new rows appear. Under the hood, a pro pictures a recursive CTE not as call-stack recursion, but as an iterative **working table** engine: PostgreSQL runs the anchor once, swaps each step's fresh rows into a temporary working buffer, and halts the moment an iteration emits zero rows.

**Practice goal** · Stop recursion at an exact inclusive bound and guard graph walks against infinite data cycles.

## Quick prediction

What happens in PostgreSQL?

::code-wrapper{language="sql"}
```sql
WITH RECURSIVE r(n) AS (
  VALUES (1)
  UNION ALL
  SELECT n + 1 FROM r WHERE n < 3
)
SELECT sum(n) FROM r;
```
::

<details>
<summary>Check your reasoning</summary>

Returns **`6`** (`1 + 2 + 3`). When `n = 2`, `n < 3` holds so the step emits `3`. On the next pass, `3 < 3` is false, emitting zero rows and halting recursion. Writing `n <= 3` would emit `4`!

</details>

---

## Anatomy & Iterative Working-Table Model

Every recursive CTE combines two queries with `UNION ALL` (or `UNION`):

1. **Anchor member**: Runs once to seed Iteration 0.
2. **Recursive member**: Joins against the **previous iteration's working table only** (not every row accumulated so far).

| Pass | Working Table Input | Emitted Rows | Accumulated Output |
|---|---|---|---|
| 0 (Anchor) | — | `{CEO}` | `{CEO}` |
| 1 | `{CEO}` | `{VP Eng, VP Sales}` | `{CEO, VP Eng, VP Sales}` |
| 2 | `{VP Eng, VP Sales}` | `{Eng Mgr}` | `{CEO, VP Eng, VP Sales, Eng Mgr}` |
| 3 | `{Eng Mgr}` | `{}` (empty → **STOP**) | Final 4 rows returned |

::code-wrapper{language="sql"}
```sql
WITH RECURSIVE org AS (
  SELECT id, name, manager_id, 0 AS depth, ARRAY[id] AS path
  FROM employees
  WHERE id = 1                                -- Anchor: root node
  UNION ALL
  SELECT e.id, e.name, e.manager_id, o.depth + 1, o.path || e.id
  FROM employees e
  JOIN org o ON e.manager_id = o.id           -- Step: children of prior level
  WHERE o.depth < 10                          -- Hard safety ceiling
)
SELECT id, name, depth, path FROM org ORDER BY depth, name;
```
::

---

## Walking Down vs Walking Up

Reversing traversal direction requires flipping only the `JOIN` predicate between parent and child keys:

::code-wrapper{language="sql"}
```sql
-- Walk UP: start at leaf employee 42 and climb to the root CEO
WITH RECURSIVE ancestors AS (
  SELECT id, name, manager_id, 0 AS hops FROM employees WHERE id = 42
  UNION ALL
  SELECT m.id, m.name, m.manager_id, a.hops + 1
  FROM ancestors a
  JOIN employees m ON m.id = a.manager_id     -- parent's id = current row's manager_id
)
SELECT id, name, hops FROM ancestors ORDER BY hops;
```
::

---

## Cycle Detection: Preventing Infinite Loops

PostgreSQL has **no default `max_recursion_depth`**. If bad data introduces a cycle (`A → B → A`), a naive recursive CTE runs forever until out-of-memory or `statement_timeout` kills the backend.

### ❌ Naive vs ✅ Pro: Portable Visited-Path Array

::code-wrapper{language="sql"}
```sql
-- ❌ Naive: hangs forever if edges contain 1 -> 2 -> 1
WITH RECURSIVE walk AS (
  SELECT from_id, to_id FROM edges WHERE from_id = 1
  UNION ALL
  SELECT e.from_id, e.to_id FROM walk w JOIN edges e ON e.from_id = w.to_id
)
SELECT * FROM walk;
```
::

Track visited node IDs in an array (portable across Postgres versions) and reject already-visited targets:

::code-wrapper{language="sql"}
```sql
-- ✅ Pro Option 1: visited array stops cycles immediately
WITH RECURSIVE walk AS (
  SELECT to_id AS node, ARRAY[1, to_id] AS visited FROM edges WHERE from_id = 1
  UNION ALL
  SELECT e.to_id, w.visited || e.to_id
  FROM walk w
  JOIN edges e ON e.from_id = w.node
  WHERE NOT (e.to_id = ANY(w.visited))
)
SELECT node, visited FROM walk;
```
::

### Native SQL Standard `CYCLE` Clause (PostgreSQL 14+)

PostgreSQL 14+ automates path tracking with the standard `CYCLE` clause, appending a boolean flag and row-array path column automatically:

::code-wrapper{language="sql"}
```sql
-- ✅ Pro Option 2: declarative CYCLE clause (PostgreSQL 14+)
WITH RECURSIVE walk AS (
  SELECT id, manager_id FROM employees WHERE id = 1
  UNION ALL
  SELECT e.id, e.manager_id FROM employees e JOIN walk w ON e.manager_id = w.id
)
CYCLE id SET is_cycle USING traversal_path
SELECT id, traversal_path FROM walk WHERE NOT is_cycle;
```
::

---

## Graph Shortest Path (Unweighted BFS)

Because each iteration advances one hop across all frontier nodes simultaneously, recursive CTEs naturally execute Breadth-First Search (BFS). Using `UNION` instead of `UNION ALL` can deduplicate states when tracking pure reachability, while `DISTINCT ON` extracts one shortest path per target:

::code-wrapper{language="sql"}
```sql
WITH RECURSIVE bfs AS (
  SELECT to_id AS node, 1 AS hops, ARRAY[1, to_id] AS path
  FROM edges WHERE from_id = 1
  UNION ALL
  SELECT e.to_id, b.hops + 1, b.path || e.to_id
  FROM bfs b JOIN edges e ON e.from_id = b.node
  WHERE NOT (e.to_id = ANY(b.path)) AND b.hops < 6
)
SELECT DISTINCT ON (node) node, hops, path
FROM bfs
ORDER BY node, hops;
```
::

---

## Bill-of-Materials (BOM) Quantity Roll-Up

In manufacturing schemas, a parent assembly requires $N$ sub-assemblies, each requiring $M$ raw parts. Multiply quantities down the tree inside the recursive step, then sum leaf costs in the outer query:

::code-wrapper{language="sql"}
```sql
CREATE TABLE bom (
  assembly_id INT NOT NULL,
  part_id INT NOT NULL,
  qty INT NOT NULL CHECK (qty > 0),
  PRIMARY KEY (assembly_id, part_id)
);
```
::

Explode assembly `1` (e.g., Bicycle → 2 Wheels × 12 Spokes = 24 Spokes) and aggregate total raw parts:

::code-wrapper{language="sql"}
```sql
WITH RECURSIVE exploded AS (
  SELECT part_id, qty AS total_qty, ARRAY[assembly_id, part_id] AS path
  FROM bom WHERE assembly_id = 1
  UNION ALL
  SELECT b.part_id, ex.total_qty * b.qty, ex.path || b.part_id
  FROM exploded ex
  JOIN bom b ON b.assembly_id = ex.part_id
  WHERE NOT (b.part_id = ANY(ex.path))
)
SELECT part_id, sum(total_qty) AS required_units
FROM exploded e
WHERE NOT EXISTS (SELECT 1 FROM bom b WHERE b.assembly_id = e.part_id)
GROUP BY part_id;
```
::

---

## Hierarchical Roll-Up: Aggregate Outside, Not Inside

PostgreSQL forbids aggregate functions (`SUM`, `COUNT`) inside the recursive member itself. Always expand `(root_id, member_id)` pairs inside the CTE first, then `GROUP BY root_id` in the outer query:

::code-wrapper{language="sql"}
```sql
WITH RECURSIVE subtree AS (
  SELECT id AS manager_id, id AS emp_id, sales, ARRAY[id] AS path FROM employees
  UNION ALL
  SELECT s.manager_id, e.id, e.sales, s.path || e.id
  FROM subtree s
  JOIN employees e ON e.manager_id = s.emp_id
  WHERE NOT (e.id = ANY(s.path))
)
SELECT manager_id, sum(sales) AS team_sales
FROM subtree
GROUP BY manager_id;
```
::

---

## `UNION ALL` vs `UNION` in Recursive CTEs

| Operator | Per-Iteration Cost | Duplicate & Cycle Behavior | Best Use Case |
|---|---|---|---|
| `UNION ALL` | Fast (append only) | Keeps all paths; loops forever on cycles without path guard | Strict trees, path/quantity accumulation |
| `UNION` | Slower (hashes/sorts rows) | Halts cycles **only** if every selected column repeats identically | Pure reachability (`SELECT node_id` with no `depth`/`path` column) |

---

## 💡 Tips & Tricks

- **Performance**: Index the join foreign key (`CREATE INDEX ON employees (manager_id)`). Each recursive pass runs a nested-loop or hash lookup against the base table; without an index on `manager_id`, a 12-level tree triggers 12 full table scans!
- **Safety**: Pair every graph query with both a cycle guard (`CYCLE` or `visited` array) **and** a session timeout (`SET LOCAL statement_timeout = '5s'`) so unexpected fan-out explosions cannot starve server RAM.
- **Idiom**: Order trees in natural visual outline order (Depth-First Search) using the accumulated `path` array (`ORDER BY path`), or level-by-level (Breadth-First Search) using `ORDER BY depth, name`—Postgres 14+ also offers `SEARCH DEPTH FIRST BY name SET ordercol`.
- **Portability**: `WITH RECURSIVE` works in PostgreSQL, MySQL 8.0+, and SQLite 3.8.3+. SQL Server omits the `RECURSIVE` keyword (just `WITH`) and caps depth at `MAXRECURSION 100` by default.

---

## ⚠️ Edge Cases & Gotchas

- **`UNION` Does Not Stop Cycles When `depth` Increments**: Beginners often switch `UNION ALL` to `UNION` hoping to prevent infinite loops, while keeping `depth + 1` in the `SELECT` list. Because `(node=3, depth=2)` differs from `(node=3, depth=4)`, `UNION` treats every loop as a brand-new row and still runs forever!

::code-wrapper{language="sql"}
```sql
-- ⚠️ Trap: UNION deduplicates full rows, so incrementing depth defeats deduplication!
SELECT e.id, w.depth + 1 FROM walk w JOIN edges e ON e.from_id = w.id
```
::

- **Anchor Column Types Lock the Output Schema**: If the anchor writes `SELECT 'root' AS label` in dialects or casts `VARCHAR(4)`, longer strings in recursive steps can fail or require explicit `::text` casting in the anchor. Always cast literals in the anchor (`0::bigint`, `'root'::text`).
- **Outer `LIMIT` Does Not Stop Inner Work**: While `LIMIT` on the outer `SELECT` can pause pulls once enough rows stream out, a sort (`ORDER BY depth DESC LIMIT 5`) forces the entire recursive CTE to materialize to completion first.
- **Deep Graphs Belong in Specialized Engines**: Multi-hop shortest-path queries over dense social graphs explode combinatorially when tracking per-path arrays (`path || next_id`). Use `pgRouting` or a graph store when hops exceed 6–8 on high-degree nodes.

---

## 🔍 Spot the Bug

A developer tries to cap a category tree query to the top 5 total rows by placing `LIMIT 5` inside the recursive member:

::code-wrapper{language="sql"}
```sql
WITH RECURSIVE tree AS (
  SELECT id, parent_id, name FROM categories WHERE parent_id IS NULL
  UNION ALL
  (SELECT c.id, c.parent_id, c.name
   FROM categories c JOIN tree t ON c.parent_id = t.id
   LIMIT 5)
)
SELECT * FROM tree;
```
::

Why can this query return **dozens or hundreds of rows** instead of 5 (or fail outright depending on syntax)?

<details>
<summary>Answer</summary>

`LIMIT 5` inside the recursive branch caps **each individual iteration** to 5 rows—not the cumulative total across all iterations! If the tree is 20 levels deep, emitting 5 rows per iteration yields up to 100+ rows (and arbitrarily drops sibling categories at each level without an `ORDER BY`).

Move `LIMIT` to the **outer** `SELECT` (or bound `depth` inside `WHERE`):

::code-wrapper{language="sql"}
```sql
WITH RECURSIVE tree AS (
  SELECT id, parent_id, name, 0 AS depth FROM categories WHERE parent_id IS NULL
  UNION ALL
  SELECT c.id, c.parent_id, c.name, t.depth + 1
  FROM categories c JOIN tree t ON c.parent_id = t.id
  WHERE t.depth < 3
)
SELECT * FROM tree ORDER BY depth, id LIMIT 5;
```
::

</details>
