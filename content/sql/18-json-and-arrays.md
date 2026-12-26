---
title: "18 — JSON & Array Columns"
description: "`JSONB`, indexing JSON, array operators, unnesting."
section: "Intermediate"
tags: ["json", "arrays"]
---

# 18 — JSON & Array Columns

Real-world schemas rarely stay 100% rigid: webhook payloads, user preferences, and product attributes evolve per row without justifying a new table migration every afternoon. PostgreSQL solves this with decomposed binary `JSONB` and typed arrays—letting you keep strict relational foreign keys for core entities while indexing variable nested fields inside a GIN inverted index. Under the hood, a pro pictures `JSONB` as a pre-parsed binary tree stored alongside normal tuple columns (and automatically compressed into TOAST storage when large), where containment (`@>`) probes an inverted index in microseconds while raw text extraction (`->>`) forces per-row expression evaluation unless explicitly indexed.

**Practice goal** · Distinguish missing JSON keys from explicit JSON nulls, and match JSONB operators to the right GIN or B-tree index.

## Quick prediction

What happens in PostgreSQL?

::code-wrapper{language="sql"}
```sql
SELECT jsonb_typeof('{"a": null}'::jsonb -> 'a') AS present_null,
       ('{"a": null}'::jsonb -> 'missing') IS NULL AS missing_is_sql_null;
```
::

<details>
<summary>Check your reasoning</summary>

`present_null` returns `'null'` (a JSON null value exists at key `'a'`), while `missing_is_sql_null` returns `true` (a missing key evaluates to SQL `NULL`). Note that `'{"a": null}'::jsonb ->> 'a'` also returns SQL `NULL` because `->>` unwraps JSON `null` to SQL `NULL`!

</details>

---

## `json` vs `jsonb`

Use **`jsonb`** for 99% of workloads. Only use plain `json` when legal or audit rules require preserving exact input whitespace, key ordering, or duplicate keys.

| Property | `json` | `jsonb` |
|---|---|---|
| On-disk format | Raw input text | Decomposed binary tree |
| Indexing | Expression indexes only | Full GIN, partial GIN, expression |
| Duplicate keys | Preserved as written | Deduplicated (last key wins) |
| Key order & whitespace | Preserved | Keys sorted; whitespace stripped |
| Read vs Write speed | Faster write, slow read (re-parses) | Slightly slower write, fast read |

::code-wrapper{language="sql"}
```sql
SELECT '{"b": 1, "a": 2, "a": 3}'::json  AS raw_json,
       '{"b": 1, "a": 2, "a": 3}'::jsonb AS parsed_jsonb;
-- raw_json:     {"b": 1, "a": 2, "a": 3}
-- parsed_jsonb: {"a": 3, "b": 1}  (sorted keys, last duplicate wins)
```
::

---

## Safe Construction & Insertion

Never build JSON with string concatenation—quotes or backslashes in user input will corrupt syntax or inject keys. Use `jsonb_build_object` and `jsonb_agg` so PostgreSQL escapes types safely.

::code-wrapper{language="sql"}
```sql
CREATE TABLE events (
  id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  event_type TEXT NOT NULL,
  payload JSONB NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
```
::

Construct payloads directly from relational rows:

::code-wrapper{language="sql"}
```sql
INSERT INTO events (event_type, payload)
SELECT 'signup',
       jsonb_build_object('user_id', u.id, 'email', u.email, 'tags', ARRAY['web', 'promo'])
FROM users u
WHERE u.id = 42;
```
::

---

## Querying Operators & The Return-Type Trap

| Operator | Returns | Example | Uses Full GIN? |
|---|---|---|---|
| `->` | `JSONB` (chainable) | `payload -> 'user'` | ❌ No |
| `->>` | `TEXT` (final scalar) | `payload ->> 'type'` | ❌ No (needs expression index) |
| `#>` / `#>>` | `JSONB` / `TEXT` at path | `payload #>> '{user,name}'` | ❌ No |
| `@>` / `<@` | `BOOLEAN` containment | `payload @> '{"type":"click"}'` | ✅ Yes |
| `?` / `?|` / `?&` | `BOOLEAN` key(s) exist | `payload ? 'user_id'` | ✅ Yes (default GIN ops) |

Chain `->` to traverse objects or 0-indexed arrays, and finish with `->>` (or `#>>`) when you want plain `TEXT`:

::code-wrapper{language="sql"}
```sql
SELECT payload -> 'user' ->> 'name' AS user_name,
       payload #>> '{user,name}'    AS same_via_path,
       payload -> 'tags' ->> 0      AS first_tag   -- JSON arrays are 0-indexed!
FROM events;
```
::

### ❌ Naive vs ✅ Pro: Numeric Comparisons on `->>`

Because `->>` returns `TEXT`, comparing numbers without casting triggers lexicographic string sorting (`'20' > '100'` evaluates to `true`!).

::code-wrapper{language="sql"}
```sql
-- ❌ Naive: text comparison ('20' > '100' is TRUE!) or crashes on type mismatch
SELECT id FROM events WHERE (payload ->> 'amount') > '100';

-- ✅ Pro: cast extracted text to NUMERIC before comparing
SELECT id FROM events WHERE (payload ->> 'amount')::numeric > 100;
```
::

---

## Indexing JSONB: GIN vs Expression Indexes

A GIN index decomposes every key and scalar inside `JSONB` into an inverted index, making containment (`@>`) fast across millions of rows. However, **a GIN index cannot accelerate `->>` equality checks**.

::code-wrapper{language="sql"}
```sql
-- ❌ Naive: full GIN index exists, yet ->> forces a Sequential Scan
CREATE INDEX events_payload_gin ON events USING gin (payload);
SELECT id FROM events WHERE payload ->> 'status' = 'failed';
```
::

Rewrite the filter using containment (`@>`) to hit the GIN index, or create a targeted B-tree expression index for one hot key:

::code-wrapper{language="sql"}
```sql
-- ✅ Pro Option 1: containment query hits events_payload_gin
SELECT id FROM events WHERE payload @> '{"status": "failed"}';

-- ✅ Pro Option 2: compact B-tree expression index for a single hot key + range sorts
CREATE INDEX events_amount_idx ON events (((payload ->> 'amount')::numeric));
```
::

If you **only** run `@>` containment queries and never check bare key existence (`?`), use `jsonb_path_ops`—it hashes full key-value paths into a much smaller, faster GIN index:

::code-wrapper{language="sql"}
```sql
CREATE INDEX events_path_gin ON events USING gin (payload jsonb_path_ops);
SELECT id FROM events WHERE payload @> '{"metadata": {"ab_variant": "B"}}';
```
::

---

## SQL/JSON Path Queries (`jsonb_path_*`)

When you need to filter elements *inside* nested JSON arrays without unnesting rows, use SQL/JSON path predicates (`$.items[*] ? (@.qty > 1)`):

::code-wrapper{language="sql"}
```sql
SELECT id,
       jsonb_path_query(payload, '$.items[*] ? (@.qty > 1)') AS bulk_item
FROM events
WHERE jsonb_path_exists(payload, '$.items[*] ? (@.price >= $min)', '{"min": 50}');
```
::

---

## Updating JSONB Without Clobbering Nested Keys

`JSONB` values are immutable on disk; updates write a new tuple version. Top-level concatenation (`||`) is shallow—it **overwrites entire nested objects** rather than deep-merging them.

::code-wrapper{language="sql"}
```sql
-- ❌ Naive: || replaces the ENTIRE "user" object, wiping out user.id and user.email!
UPDATE events SET payload = payload || '{"user": {"name": "Bob"}}'::jsonb WHERE id = 1;

-- ✅ Pro: jsonb_set updates a single nested path while keeping sibling keys intact
UPDATE events
SET payload = jsonb_set(payload, '{user,name}', '"Bob"'::jsonb, true)
WHERE id = 1;
```
::

Remove top-level keys with `-` and nested paths with `#-`:

::code-wrapper{language="sql"}
```sql
UPDATE events
SET payload = (payload - 'temp_token') #- '{user,ssn}'
WHERE id = 1;
```
::

---

## Typed Array Columns & `unnest`

For homogeneous lists (like tags or role codes) read and written as a unit, native PostgreSQL arrays (`TEXT[]`, `BIGINT[]`) are smaller and stricter than `JSONB`.

| Operation | Syntax | GIN-Indexable? |
|---|---|---|
| Contains all (`@>`) | `tags @> ARRAY['sql', 'perf']` | ✅ Yes |
| Overlaps any (`&&`) | `tags && ARRAY['news', 'tech']` | ✅ Yes |
| Scalar match (`ANY`) | `'sql' = ANY(tags)` | ❌ No (use `@>`) |
| Safe length | `cardinality(tags)` | N/A (`0` for `'{}'`) |

::code-wrapper{language="sql"}
```sql
CREATE TABLE posts (
  id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tags TEXT[] NOT NULL DEFAULT '{}'
);
CREATE INDEX posts_tags_gin ON posts USING gin (tags);

SELECT id, tags[1] AS first_tag, cardinality(tags) AS tag_count
FROM posts
WHERE tags @> ARRAY['postgres'];   -- hits GIN index (note: tags[1] is 1-indexed!)
```
::

Use `unnest` to expand an array into relational rows, filter or join them, and `array_agg` to fold them back:

::code-wrapper{language="sql"}
```sql
SELECT p.id, array_agg(tag ORDER BY tag) AS clean_tags
FROM posts p
CROSS JOIN LATERAL unnest(p.tags) AS tag
WHERE tag NOT LIKE 'draft_%'
GROUP BY p.id;
```
::

---

## Architecture Rule: Relational Columns vs Arrays vs JSONB

Stuffing an entire entity into one `data JSONB` column throws away foreign keys, `NOT NULL` guarantees, column statistics, and compact storage. Pull stable, joined, or constrained attributes into real columns and reserve `JSONB` for truly variable metadata:

::code-wrapper{language="sql"}
```sql
CREATE TABLE orders (
  id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  customer_id BIGINT NOT NULL REFERENCES customers(id),
  amount NUMERIC(12,2) NOT NULL CHECK (amount >= 0),
  labels TEXT[] NOT NULL DEFAULT '{}',
  custom_fields JSONB NOT NULL DEFAULT '{}'
);
```
::

---

## 💡 Tips & Tricks

- **Performance**: Prefer `payload @> '{"type": "click"}'` over `payload ->> 'type' = 'click'` whenever a GIN index covers `payload`—containment probes the inverted index directly, whereas `->>` ignores it.
- **Sizing**: Use `USING gin (payload jsonb_path_ops)` when your queries only use `@>` (and `jsonb_path_exists`). It stores path hashes instead of individual keys, cutting GIN index size by 30–50%.
- **Idiom**: Always measure array length with `cardinality(arr)` instead of `array_length(arr, 1)`. For an empty array `'{}'`, `cardinality` returns `0` while `array_length` returns `NULL`.
- **Performance**: On PostgreSQL 14+, subscripting works directly on `JSONB` (`UPDATE events SET payload['user']['name'] = '"Bob"'`), which compiles cleanly to deep path assignment without verbose `jsonb_set` calls.
- **Portability**: `JSONB`, `@>`, and native typed arrays (`TEXT[]`) are PostgreSQL superpowers. MySQL offers binary `JSON` with `JSON_CONTAINS()` / `->` / `->>`, while SQLite stores JSON text queried via `json_extract()`.

---

## ⚠️ Edge Cases & Gotchas

- **1-Indexed SQL Arrays vs 0-Indexed JSON Arrays**: In PostgreSQL, `(ARRAY['a','b'])[1]` is `'a'` and index `[0]` silently returns `NULL`! Meanwhile, `'["a","b"]'::jsonb ->> 0` is `'a'`. Mixing the two in one query causes silent off-by-one bugs.
- **JSON `null` vs SQL `NULL` in `jsonb_set`**: Passing SQL `NULL` as the new value to `jsonb_set(payload, '{k}', NULL)` is `STRICT`—it wipes the **entire column** to SQL `NULL`! Pass `'null'::jsonb` if you want a JSON null value.

::code-wrapper{language="sql"}
```sql
SELECT jsonb_set('{"a": 1}'::jsonb, '{b}', NULL)          AS oops_entire_row_null,
       jsonb_set('{"a": 1}'::jsonb, '{b}', 'null'::jsonb) AS safe_json_null;
```
::

- **Strict Type Matching in `@>`**: `payload @> '{"id": 42}'` will **not** match `{"id": "42"}`. Numbers and strings are distinct types inside `JSONB`.
- **TOAST Decompression Penalty**: `JSONB` documents larger than ~2 KB are compressed out-of-line into TOAST tables. Even extracting one tiny key (`big_payload ->> 'status'`) forces PostgreSQL to fetch and decompress the variable blob—denormalize hot filter keys into top-level relational columns.

---

## 🔍 Spot the Bug

A developer builds an endpoint to filter high-priority webhook events using their existing `jsonb_path_ops` GIN index, and also checks whether an optional `'error'` key exists:

::code-wrapper{language="sql"}
```sql
CREATE INDEX webhooks_payload_gin ON webhooks USING gin (payload jsonb_path_ops);

SELECT id FROM webhooks
WHERE payload @> '{"priority": "1"}'
  AND payload ? 'error';
```
::

Why might this query return **zero rows** even when priority `1` rows exist, and why does `payload ? 'error'` fail to use the index?

<details>
<summary>Answer</summary>

There are **two bugs**:

1. **JSON type mismatch in `@>`**: If producers send numeric `{"priority": 1}` instead of string `{"priority": "1"}`, `@>` returns `false` because `JSONB` distinguishes numbers from strings.
2. **Operator class mismatch for `?`**: `jsonb_path_ops` hashes full key-value paths and **only** supports `@>` and SQL/JSON path predicates—it cannot evaluate bare key existence (`?`, `?|`, `?&`), forcing a recheck or sequential scan if `@>` isn't selective.

::code-wrapper{language="sql"}
```sql
-- ✅ Fix: use default gin_ops if you need '?', and match exact JSON scalar types
CREATE INDEX webhooks_payload_gin ON webhooks USING gin (payload);

SELECT id FROM webhooks
WHERE payload @> '{"priority": 1}'
  AND payload ? 'error';
```
::

</details>
