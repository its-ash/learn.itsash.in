---
title: "20 — Full-Text Search"
description: "`tsvector`, ranking, `tsquery`, trigrams, `LIKE` vs FTS."
section: "Advanced"
tags: ["full", "text", "search"]
---

# 20 — Full-Text Search

Reaching for `WHERE body ILIKE '%database%'` works on 5,000 blog posts and melts your CPU at 5,000,000—a leading wildcard blinds B-tree indexes, misses plural or conjugated forms (`databases`, `running` vs `run`), and cannot rank a title hit above a footnote mention. PostgreSQL ships a native Full-Text Search (FTS) engine built around `tsvector` documents, `tsquery` predicates, and GIN inverted indexes—giving you linguistic stemming, phrase proximity, relevance ranking, and highlighted snippets right inside ACID transactions before you ever need an external Elasticsearch cluster. Under the hood, a pro pictures FTS as an **in-database inverted dictionary**: every unique word stem (*lexeme*) points to a sorted posting list of row IDs and word offsets, letting `@@` intersect multi-word queries in milliseconds.

**Practice goal** · Index weighted multi-column documents cleanly, handle stop-word-only searches safely, and pick between FTS and trigrams (`pg_trgm`).

## Quick prediction

What happens in PostgreSQL?

::code-wrapper{language="sql"}
```sql
SELECT plainto_tsquery('english', 'the and of') AS parsed_query,
       to_tsvector('english', 'Postgres rocks') @@ plainto_tsquery('english', 'the and of') AS matches;
```
::

<details>
<summary>Check your reasoning</summary>

`parsed_query` produces an **empty `tsquery`** (`''`) because `'the'`, `'and'`, and `'of'` are all English stop words—and matching any `tsvector` against an empty `tsquery` returns **`false`** (with a `NOTICE: text-search query contains only stop words or doesn't contain lexemes`). Always guard empty queries in user search endpoints!

</details>

---

## Why `LIKE '%term%'` Fails Natural-Language Search

| Capability | `LIKE '%run%'` | `pg_trgm` (`ILIKE` / `%`) | Full-Text Search (`@@`) |
|---|---|---|---|
| Index scan | ❌ Full sequential scan | ✅ GIN / GiST on 3-char slices | ✅ GIN inverted lexeme index |
| Linguistic stemming | ❌ Misses `'ran'` / `'runs'` | ❌ Character-only | ✅ `'running'`, `'runs'` → `'run'` |
| Substring / typo tolerance | ✅ Substrings only | ✅ `'postgrs'` matches `'postgres'` | ❌ Prefix `:*` only (no mid-word) |
| Relevance ranking | ❌ None | ⚠️ Character similarity (`0..1`) | ✅ Weighted frequency & proximity |

---

## `tsvector`, `tsquery`, and the `@@` Match Operator

- **`tsvector`** normalizes a document into sorted, deduplicated **lexemes** (word stems) annotated with 1-based word positions (and optional weights `A`–`D`).
- **`tsquery`** parses search input into boolean (`&`, `|`, `!`) and proximity (`<->`, `<N>`) rules using the **same** language dictionary.

::code-wrapper{language="sql"}
```sql
SELECT to_tsvector('english', 'The quick foxes jumped quickly') AS doc_vec,
       websearch_to_tsquery('english', '"quick fox" -lazy')     AS user_query;
-- doc_vec:    'fox':3 'jump':4 'quick':2,5   ('The' dropped; 'foxes' -> 'fox')
-- user_query: 'quick' <-> 'fox' & !'lazi'
```
::

Test matches with `@@`. Always expose **`websearch_to_tsquery`** to end users—unlike raw `to_tsquery`, it never throws syntax errors on stray punctuation or unbalanced quotes!

::code-wrapper{language="sql"}
```sql
-- ❌ Naive: raw to_tsquery crashes with a syntax error if a user types "C++ & (sql"
SELECT to_tsquery('english', user_input);

-- ✅ Pro: websearch_to_tsquery safely parses Google-style quotes, OR, and -negation
SELECT websearch_to_tsquery('english', '"full text" postgres OR sqlite -mysql');
```
::

---

## Generated `STORED` Column + Weighted GIN Index

Historically, keeping a `tsvector` column synchronized required `BEFORE INSERT OR UPDATE` triggers. Since PostgreSQL 12, a **`GENERATED ALWAYS AS (...) STORED`** column guarantees zero-drift synchronization and supports direct GIN indexing:

::code-wrapper{language="sql"}
```sql
CREATE TABLE articles (
  id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  title TEXT NOT NULL,
  body TEXT NOT NULL,
  published_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  search_vec TSVECTOR GENERATED ALWAYS AS (
    setweight(to_tsvector('english', coalesce(title, '')), 'A') ||
    setweight(to_tsvector('english', coalesce(body, '')),  'B')
  ) STORED
);

CREATE INDEX articles_search_gin ON articles USING gin (search_vec);
```
::

Why wrap columns in `coalesce(col, '')`? If a nullable column like `subtitle` is `NULL`, `NULL || tsvector` evaluates to `NULL` and wipes out the entire row's search vector!

---

## Ranking (`ts_rank_cd`) & Highlighted Snippets (`ts_headline`)

Compute the `tsquery` once in a `CROSS JOIN` (or CTE), filter via `search_vec @@ q` (which uses the GIN index), and rank only matching survivors:

::code-wrapper{language="sql"}
```sql
WITH q AS (
  SELECT websearch_to_tsquery('english', 'postgres "full text" index') AS query
)
SELECT a.id,
       a.title,
       ts_rank_cd(a.search_vec, q.query, 32) AS score,
       ts_headline('english', a.body, q.query,
         'StartSel=<mark>, StopSel=</mark>, MaxWords=25, MinWords=10') AS snippet
FROM articles a
CROSS JOIN q
WHERE q.query <> ''::tsquery
  AND a.search_vec @@ q.query
ORDER BY score DESC, a.published_at DESC
LIMIT 10;
```
::

- **`ts_rank` vs `ts_rank_cd`**: `ts_rank` scores raw weighted term frequency; `ts_rank_cd` (*cover density*) rewards documents where matched terms appear close together. Passing normalization bit `32` (`score / (score + 1)`) scales ranks cleanly into `[0, 1)`.
- **Call `ts_headline` After `LIMIT` on Huge Results**: Generating HTML snippets re-parses the raw `body` text; if thousands of rows match before `LIMIT 10`, compute `LIMIT 10` in a subquery first and run `ts_headline` only on the final 10 rows!

---

## Prefix Typeahead (`:*`) & Phrase Proximity (`<N>`)

For instant search-as-you-type on partial words, append `:*` to a sanitized lexeme, or check word distance with `<N>`:

::code-wrapper{language="sql"}
```sql
-- Prefix match: matches 'postgres', 'postgresql', 'postgis'
SELECT id, title FROM articles
WHERE search_vec @@ to_tsquery('english', 'postg:*');

-- Proximity match: 'lock' and 'deadlock' within 4 words of each other
SELECT id, title FROM articles
WHERE search_vec @@ to_tsquery('english', 'lock <4> deadlock');
```
::

---

## Substring & Typo Search with Trigrams (`pg_trgm`)

FTS tokenizes on word boundaries, so it cannot match mid-word SKUs (`'G-982'`) or misspelled words (`'postgrsql'`). Enable `pg_trgm` to slice strings into 3-character trigrams and index both `ILIKE '%...%'` and fuzzy `%` similarity:

::code-wrapper{language="sql"}
```sql
CREATE EXTENSION IF NOT EXISTS pg_trgm;
CREATE INDEX products_name_trgm_gin ON products USING gin (name gin_trgm_ops);

-- Both substring ILIKE and fuzzy typo search (%) now use products_name_trgm_gin!
SELECT id, name, similarity(name, 'ipohne') AS sim
FROM products
WHERE name % 'ipohne' OR name ILIKE '%pro-max%'
ORDER BY sim DESC
LIMIT 5;
```
::

---

## 💡 Tips & Tricks

- **Performance**: When a search matches 50,000 rows, run `ts_rank_cd` + `ORDER BY ... LIMIT 10` in an inner CTE, and call `ts_headline` **only** in the outer `SELECT` on those 10 winning rows—`ts_headline` reads TOASTed `body` text from disk and never uses the GIN index.
- **Idiom**: Use the `'simple'` dictionary (`to_tsvector('simple', ...)`) for proper nouns, SKUs, emails, or mixed-language tags where English stemming (`'ios'` / stop words like `'it'` for IT department) would mangle exact tokens.
- **Performance**: Install `btree_gin` to build a single composite GIN index like `USING gin (tenant_id, search_vec)` in multi-tenant SaaS apps—otherwise Postgres must intersect separate B-tree and GIN bitmaps when a tenant has thousands of docs.
- **Safety**: Strip accents before tokenizing international names by creating a custom text search configuration wrapping the `unaccent` extension (`'Café'` → `'cafe'`).
- **Portability**: `tsvector` / `tsquery` is PostgreSQL-native. MySQL uses `FULLTEXT` indexes with `MATCH(title, body) AGAINST('...' IN NATURAL LANGUAGE MODE)`, and SQLite provides the `FTS5` virtual table extension (`bm25()` ranking).

---

## ⚠️ Edge Cases & Gotchas

- **Dictionary Mismatch Kills Both Matches and Index Usage**: If you build an expression index with `'english'` (`'databases'` → `'databas'`) and query with `'simple'` (`'databases'` → `'databases'`), neither the lexemes nor the planner's index expression match! Storing a `GENERATED` `search_vec` column eliminates expression drift on the document side, leaving only the `tsquery` config to keep consistent.
- **GIN Indexes Do Not Store Sort Order**: A GIN index accelerates `WHERE search_vec @@ q`, **not** `ORDER BY ts_rank(...) LIMIT 10`. If a single common word matches 500,000 rows, Postgres must fetch and score all 500,000 rows before returning the top 10. Combine strict tenant/date filters or explore `pg_search` (BM25) / OpenSearch when ranking millions of broad hits.
- **Concatenating `NULL` Wipes `tsvector`**: Unlike `concat()`, the `tsvector || tsvector` operator yields `NULL` if either side is `NULL`:

::code-wrapper{language="sql"}
```sql
-- ❌ Trap: if subtitle is NULL, the entire search_vec becomes NULL!
SELECT to_tsvector('english', title) || to_tsvector('english', subtitle) FROM posts;

-- ✅ Fix: always coalesce nullable text columns to ''
SELECT to_tsvector('english', coalesce(title, '')) || to_tsvector('english', coalesce(subtitle, '')) FROM posts;
```
::

- **Write Amplification on Heavy Update Tables**: GIN indexes buffer inserts via `fastupdate` pending lists, which periodically flush during writes or `VACUUM`, causing latency spikes if rows update every second. Don't put a heavy GIN FTS index on a table whose non-text counter columns (`view_count`) update constantly—split hot counters into a separate table.

---

## 🔍 Spot the Bug

An engineer adds a search bar to a multi-language help center. Users searching for `"IT"` (Information Technology) or `"no"` (Norwegian locale code / negation) complain that the search always returns **zero articles**, even though dozens of titles are literally `"IT Onboarding"`:

::code-wrapper{language="sql"}
```sql
SELECT id, title
FROM help_articles
WHERE to_tsvector('english', title) @@ websearch_to_tsquery('english', $1);
```
::

Why does searching `'IT'` return zero rows, and how do you fix short acronym / exact-token recall without losing English stemming?

<details>
<summary>Answer</summary>

In the `'english'` dictionary, `'it'` (lowercased from `'IT'`) and `'no'` are **stop words**! `to_tsvector('english', 'IT Onboarding')` strips `'it'` completely (storing only `'onboard':2`), and `websearch_to_tsquery('english', 'IT')` compiles to an empty `tsquery` (`''`), which always evaluates `@@` to `false`.

Combine `'english'` (for stemmed prose) with `'simple'` (which preserves stop words like `'it'`, `'to'`, `'be'` and exact tokens) or fall back when the English query is empty:

::code-wrapper{language="sql"}
```sql
-- ✅ Fix: index both 'english' stems and 'simple' exact tokens in the generated column,
-- or fall back to 'simple' when plain english strips everything to ''::tsquery:
WITH q AS (
  SELECT CASE
    WHEN websearch_to_tsquery('english', $1) <> ''::tsquery
      THEN websearch_to_tsquery('english', $1)
    ELSE websearch_to_tsquery('simple', $1)
  END AS query
)
SELECT a.id, a.title
FROM help_articles a CROSS JOIN q
WHERE (to_tsvector('english', a.title) || to_tsvector('simple', a.title)) @@ q.query;
```
::

</details>
