---
title: "Indexes and access paths"
description: "Reduce rows examined for a frequent query."
section: "Database architecture"
tags: ["database architecture", "tenant filter", "ordered index", "matching rows", "page"]
---

# Indexes and access paths

Picture a multi-tenant B2B SaaS platform where every customer dashboard fetches the 20 most recent orders for their organization, and power users click through pages of historical exports. During beta testing with 50,000 rows, a simple `WHERE tenant_id = ? ORDER BY created_at DESC LIMIT 20 OFFSET ?` runs in 2 milliseconds. Six months later, the `orders` table crosses 180 million rows—and suddenly every page load spikes PostgreSQL CPU to 100%, saturates NVMe read IOPS, and causes p99 latency to jump past 14 seconds.

Beginners blame the database engine or rush to add a Redis cache in front of a broken query. A Principal Architect looks straight at the **physical access path**: how many 8 KB disk pages the query planner touches per returned row, whether the B-tree column order eliminates an in-memory `Sort` step, why `OFFSET` degrades linearly with page depth, and how every redundant index silently taxes write throughput and heap Heap-Only Tuple (HOT) updates.

::request-flow{notes="Scope the request to the authorized tenant.|Seek to the correct date and unique ID pair.|Stop after enough valid records instead of sorting everything.|Return the last pair as the next cursor." actions="Seek,Scan,Limit,Scan,Limit" fork="2" branch="Full scan" reason="Missing useful index" steps="Tenant filter/Ordered index/Matching rows/Page"}
::

::scale-bars{title="One deep page fetch: percent of the naive OFFSET cost" bars="Naive OFFSET scan,100,50020+ entries 180-900 ms (bottleneck)|OFFSET page 1,0.03,~24 pages 0.3 ms|Timestamp-only cursor,0.01,5 pages flat 0.1 ms but skips tied rows|Composite keyset cursor,0.01,4-6 pages flat 0.08 ms at any depth"}
::

<details>
<summary>Check your reasoning: Quick thought experiment before diving in</summary>

**Scenario**: You have a composite B-tree index on `(created_at DESC, tenant_id)`. A query filters by `WHERE tenant_id = 'acme' ORDER BY created_at DESC LIMIT 20`, and `acme` owns only 0.05% of all orders (and none in the last 14 days). How does the database execute this?

**Answer**: Disastrously! Because `created_at` is the leading column of the B-tree, entries for `'acme'` are scattered across the entire time-ordered tree rather than grouped contiguously. The engine walks backward from today's newest global orders across **millions** of other tenants' index entries over the last 14 days, checking `tenant_id = 'acme'` one by one until it finally stumbles across 20 matches! Putting equality filters (`tenant_id`) *before* range/sort columns (`created_at DESC, id DESC`) collapses millions of scanned entries down to a single 4-page B-tree seek plus 20 sequential leaf entries.

</details>

## Production Topology & Component Wiring

To understand why an access path makes or breaks production stability, trace a paginated query from the browser down to the OS kernel page cache and NVMe controller:

1. **Client & Cursor Token**: The browser requests `GET /v1/orders?limit=20&after=2026-11-14T09:30:00Z_ord_01932a`. Notice there is **no `page=500` integer**—the opaque cursor encodes the exact `(created_at, order_id)` boundary of the last row on the previous page.
2. **Edge & Stateless API Pool**: NGINX (`proxy_read_timeout 10s`) forwards the request to a stateless API pod, which extracts the authenticated `tenant_id` from the verified JWT/session and validates `limit <= 100`.
3. **Connection Multiplexer (PgBouncer)**: The API pod borrows a transaction-pooled connection from PgBouncer (`default_pool_size = 120`) connected to a **PostgreSQL Read Replica** (or Primary when strict read-your-own-writes consistency is flagged via a session LSN cookie).
4. **PostgreSQL Query Executor & Buffer Pool (`shared_buffers`)**:
   - **B-Tree Root & Internal Nodes**: The executor traverses a 4-level composite B-tree index `(tenant_id, created_at DESC, order_id DESC)`. Levels 0–2 (root and internal branch pages) occupy < 1% of index size and live **permanently pinned in `shared_buffers` RAM**—zero physical disk reads.
   - **Leaf Page Seek & Keyset Scan**: Level 3 lands directly on the exact 8 KB leaf page matching `(tenant_id = 'acme', (created_at, order_id) < ('2026-11-14T09:30:00Z', 'ord_01932a'))` and reads **20 contiguous index entries** in physical sort order.
   - **Heap Fetch vs Index-Only Scan**: If the query needs columns not in the index, the executor follows 20 `ctid` (page + slot) pointers into the table heap. If the index includes `INCLUDE (status, total_cents)` **and** PostgreSQL's **Visibility Map (VM)** marks those heap pages all-visible, the engine returns all 20 rows via an **Index-Only Scan** with **zero heap page reads**!

## Technology Choices & Critical Parameters

Different index structures trade read selectivity, range-scan speed, disk space, and write amplification:

| Index Type & Strategy | Engine Support | Optimal Access Pattern | Critical Parameters & Clauses | Operational Limit / Trap |
| :--- | :--- | :--- | :--- | :--- |
| **Composite B-Tree + Keyset (`Equality, Sort, Tie-Breaker`)** | PostgreSQL, MySQL (InnoDB), CockroachDB | Point lookups, prefix filters, range scans, `ORDER BY ... LIMIT` cursor pagination | Column order follow **E-S-R** (Equality → Sort → Range); `fillfactor = 90` on heavy update indexes | Leading range column breaks sort elimination for trailing columns; > 5–6 indexes per table halves write throughput. |
| **Covering Index (`INCLUDE`)** | PostgreSQL 11+, SQL Server (InnoDB clustered PK covers by default) | Ultra-hot dashboard list endpoints reading 3–5 narrow columns at 10k+ QPS | `INCLUDE (col1, col2)` keeps payload only in leaf pages (keeps internal branch pages dense and shallow); requires aggressive `autovacuum` | Stale Visibility Map (due to lagging `autovacuum_vacuum_scale_factor`) forces heap fetches anyway, silently degrading Index-Only Scans. |
| **Partial (Filtered) B-Tree** | PostgreSQL (`WHERE status = 'pending'`) | Queue-like tables where 99.5% of rows are `'completed'` and queries only poll `'pending'` | Predicate in query **must** match index `WHERE` clause logically; shrinks index size by 50–200× | Parameterized ORM queries that omit the literal or cast types differently cause the planner to skip the partial index entirely! |
| **GIN (Generalized Inverted Index)** | PostgreSQL (`JSONB`, arrays, `tsvector`) | Containment (`@>`), multi-tag filtering, full-text token lookups | `fastupdate = on`, `gin_pending_list_limit = 4MB` (batches random inverted-list postings) | When the `fastupdate` pending list fills during a synchronous user `INSERT`, *that single unlucky writer* stalls for 50–300 ms flushing the list! |
| **BRIN (Block Range Index)** | PostgreSQL | Multi-terabyte append-only audit logs naturally correlated with physical disk insertion order (`created_at`) | `pages_per_range = 32` or `128`; tiny footprint (~1,000× smaller than B-tree: 5 MB vs 5 GB) | Useless if rows are updated/inserted out of chronological order—min/max page ranges overlap and degrade to a full sequential scan. |

### Crucial Planner & Runtime Knobs
- **`random_page_cost` (PostgreSQL default `4.0` → set to `1.1` on NVMe SSDs)**: The legacy `4.0` default assumes spinning magnetic platters! Leaving it at `4.0` tricks the planner into choosing catastrophic sequential table scans over clean B-tree index scans whenever selectivity exceeds ~5–8%.
- **`effective_cache_size` (set to ~70–75% of total node RAM)**: Tells the cost estimator how much of the index + heap likely resides in `shared_buffers` + Linux OS page cache combined, unlocking nested-loop index plans.
- **`work_mem` (set to `16MB–64MB` carefully per query class, not `1GB` globally!)**: Remember `work_mem` can be allocated *per sort/hash node per concurrent connection*! Setting `work_mem = 512MB` across 150 active connections risks `150 × 3 nodes × 512MB = 225 GB` sudden OOM spike; eliminating the `Sort` node via an ordered B-tree index reduces `work_mem` usage for pagination to **zero bytes**!
- **`statement_timeout = 5s`**: Hard safety circuit breaker so an accidentally unindexed filter cannot chew 100% of an entire CPU core + I/O queue for 10 minutes.

### Pagination Strategy Comparison: `OFFSET` vs Keyset Cursor

| Pagination Approach | SQL Predicate Shape | Page 1 Buffer Touches | Page 2,500 (`Row 50,000`) Buffer Touches | Concurrent New Insert Behavior |
| :--- | :--- | :--- | :--- | :--- |
| **Naive `OFFSET` Pagination** | `WHERE tenant_id = $1 ORDER BY created_at DESC LIMIT 20 OFFSET 50000` | `~24` pages (`0.3 ms`) | **`50,020+` index/heap entries (`180–900 ms`)** — degrades linearly `O(N)` with depth! | **Duplicate & skipped rows**: if 3 new orders arrive while reading Page 1, Page 2 shifts down by 3 and repeats 3 orders from Page 1! |
| **Timestamp-Only Cursor (Buggy)** | `WHERE tenant_id = $1 AND created_at < $ts ORDER BY created_at DESC LIMIT 20` | `~5` pages (`0.1 ms`) | `~5` pages (`0.1 ms`) — flat `O(log N)` | **Silent data loss**: batch imports sharing the exact `$ts` microsecond get permanently skipped across page boundaries! |
| **Composite Keyset Cursor (Pro)** | `WHERE tenant_id = $1 AND (created_at, id) < ($ts, $id) ORDER BY created_at DESC, id DESC LIMIT 20` | **`4–6` pages (`0.08 ms`)** | **`4–6` pages (`0.08 ms`)** — flat `O(log N)` at any depth, even row 100,000,000! | **100% deterministic & stable**: zero duplicates, zero skipped rows regardless of concurrent inserts or tied timestamps! |

## Capacity & Sizing Math

Let us prove with exact page and IOPS math why switching from single-column index + `OFFSET` pagination to a composite keyset index transforms a melting 180-million-row cluster into an idle one.

| Metric / Parameter | Naive Single-Column Index + `OFFSET 50000` | Composite Covering Keyset Index (`INCLUDE`) | Improvement Factor |
| :--- | :--- | :--- | :--- |
| **Index Footprint (`180M` rows)** | `~3.9 GB` (`tenant_id` only) | `~13.6 GB` leaf + `135 MB` hot internal branches | Fits 100% of branches in `135 MB` RAM |
| **8 KB Pages Touched per Deep Query** | `50,000–400,000` heap + index buffers | **`4–6` index buffers (`0` heap via Visibility Map)** | **`10,000×–65,000×` fewer buffer reads** |
| **In-Memory `Sort` Step Required?** | Yes (`top-N heapsort` of `50,020` tuples) | **None** (streamed in physical B-tree leaf order) | Zero `work_mem` sort allocation |
| **NVMe IOPS at `20` Deep Queries/s (95% hit)** | `~100,000` random read IOPS (NVMe saturated!) | **`< 5` physical read IOPS** | **`20,000×` lower disk IOPS** |
| **p99 Query Latency at `800 QPS`** | `4,200–14,000 ms` (CPU & I/O queued) | **`0.4–1.2 ms`** | **`> 3,500×` faster p99** |

### Workload Assumptions
- **Table size**: `180,000,000` order rows × `280 bytes` average row (including 23-byte PG tuple header) ≈ **58 GB heap** (`~7,600,000` 8 KB pages) with fillfactor slack.
- **Tenant distribution**: Enterprise tenant `acme` owns **400,000 orders** spread across 2 years.
- **Traffic**: **800 list requests/s**, with automated partner sync jobs routinely paging down to page 2,500 (`OFFSET 50,000 LIMIT 20`).

### Step-by-Step Access-Path Math

1. **Broken Path (`INDEX(tenant_id)` + `ORDER BY created_at DESC LIMIT 20 OFFSET 50000`)**:
   - PostgreSQL uses `idx_tenant_id` to find **all 400,000 `ctid` pointers** for `acme`, fetches up to **400,000 scattered 8 KB heap pages** (up to 3.2 GB of logical buffer reads per query!), runs a bounded top-N heap sort of 50,020 rows in `work_mem` (or spills to temp disk files if `work_mem = 4MB` overflows!), discards 50,000 rows, and returns 20.
   - Even with 95% buffer cache hit rate, 5% physical misses across 100,000 distinct heap pages = **5,000 random 8 KB NVMe reads per request**. At just 20 concurrent deep-page requests/s, you demand **100,000 random IOPS**—saturating a $4,000/month cloud database instance!
2. **Principal Path (`INDEX(tenant_id, created_at DESC, id DESC) INCLUDE (status, total_cents)` + Keyset Cursor)**:
   - **B-Tree Size Math**: Key (`16B UUID tenant_id` + `8B timestamptz` + `16B UUID id` + `16B INCLUDE payload` + `16B index tuple header/alignment`) = **72 bytes per entry**. With `fillfactor = 90%`, each 8 KB page holds `~102` entries. `180,000,000 / 102` ≈ `1,765,000` leaf pages = **~13.5 GB leaf layer**, plus **~135 MB internal branch nodes** (4-level tree: Root → L1 → L2 → Leaf).
   - **Pages Touched Per Request (Page 1 OR Page 2,500!)**:
     - Levels 0, 1, 2: **3 buffer reads** (100% RAM hit in 135 MB hot branch working set).
     - Level 3 Leaf: **1–2 leaf page reads** (20 contiguous entries = 1,440 bytes).
     - Heap reads: **0** (Index-Only Scan when Visibility Map bit = 1; at worst 1–2 heap pages for brand-new unvacuumed rows).
   - **Total work per query**: **4–6 logical 8 KB buffer touches (~40 microseconds CPU)** instead of 400,000 touches! At 800 QPS, total load drops below **4% of a single vCPU**.
3. **Write Amplification Budget**:
   - Every secondary B-tree index adds 1 random leaf page read-modify-write + WAL record per `INSERT` (and per `UPDATE` if **any** indexed column changes, disabling PostgreSQL HOT updates!). Keeping total indexes on `orders` at **4 carefully designed composite indexes** instead of 14 overlapping single-column indexes saves **10× random write IOPS** and **110+ GB of RAM/disk pressure**.

### How to Read an Execution Plan Like a Principal Architect

When inspecting `EXPLAIN (ANALYZE, BUFFERS)` output before approving any production PR, verify four numbers immediately:

1. **Rows Removed by Filter / Index Recheck**: If the query returns `actual rows=20` while `Rows Removed by Filter: 385,400`, your index prefix is missing an equality column or places a range column ahead of an equality filter.
2. **Presence of an Explicit `Sort` Node Above an Index Scan**: An ordered OLTP pagination query should show `Index Scan` or `Index Only Scan` feeding straight into `Limit`—never an intermediate `Sort Method: top-N heapsort` or `external merge Disk`!
3. **`Heap Fetches` Inside `Index Only Scan`**: If `Index Only Scan` reports `Heap Fetches: 19,400` for 20,000 rows, your `INCLUDE` covering index works logically, *but* `autovacuum` is falling behind on marking pages all-visible in the Visibility Map (`autovacuum_vacuum_scale_factor` needs lowering from `0.20` to `0.01–0.02` on big tables!).
4. **Estimated vs Actual Row Ratio**: Whenever planner estimates (`rows=12`) diverge from reality (`actual rows=48,000`) by `> 10×`, correlated columns are fooling independent selectivity math—fix with `CREATE STATISTICS (dependencies, ndistinct, mcv) ON col_a, col_b FROM table` followed by `ANALYZE`.

### Zero-Downtime Index Lifecycle Checklist in Production

1. **Pre-Flight Lock & Disk Check**: Confirm free NVMe space exceeds `2.5×` estimated index size (concurrent builds sort intermediate runs in temp files) and confirm zero multi-hour `<IDLE> in transaction` blockers in `pg_stat_activity`.
2. **Build Non-Blockingly**: Execute `CREATE INDEX CONCURRENTLY idx_name ON table (...)` outside any `BEGIN/COMMIT` block, tuning `maintenance_work_mem = '2GB'` and `max_parallel_maintenance_workers = 4` in that session so the sort phase finishes 3–4× faster.
3. **Verify Validity (`indisvalid`)**: If `CREATE INDEX CONCURRENTLY` hits a uniqueness error or cancel timeout mid-build, it leaves behind an **`INVALID` index** that queries ignore *while every `INSERT/UPDATE` still pays write overhead to maintain it*! Always check `pg_index.indisvalid = true` after completion and `DROP INDEX CONCURRENTLY` any failed leftover immediately.
4. **Update Planner Histograms**: Run `ANALYZE table_name;` immediately after index creation (especially for expression or partial indexes, which maintain dedicated statistics!) before shifting production traffic.

## Failure Modes: What Happens When You Skip This

1. **Production Lockup via Blocking `CREATE INDEX` (Without `CONCURRENTLY`)**:
   - **Trigger**: An engineer notices slow queries during peak traffic and runs a standard `CREATE INDEX idx_orders_tenant_created ON orders (...)` in production migration scripts.
   - **Exact Cascade**: Standard `CREATE INDEX` in PostgreSQL acquires a `SHARE` table lock for the entire 12-minute duration of building a 13.5 GB index across 180M rows. `SHARE` allows reads, **blocks every `INSERT`, `UPDATE`, and `DELETE`**, and worse—if an `ALTER TABLE` or `VACUUM FULL` queues behind it, PostgreSQL's lock queue blocks all *subsequent* reads too! All 150 PgBouncer connections freeze in seconds; checkout goes completely dark.
   - **Architectural Fix**: Always run `CREATE INDEX CONCURRENTLY` outside a transaction block (and `ALGORITHM=INPLACE, LOCK=NONE` in MySQL), paired with a short `lock_timeout = '2s'` retry loop so lock acquisition never forms a blocking convoy.
2. **Leading Wildcard / Function Wrapping Defeating the B-Tree (`LOWER(email)`, `DATE(created_at)`)**:
   - **Trigger**: An index exists on `(email)`, but the login endpoint queries `WHERE LOWER(email) = LOWER($1)` or `WHERE email LIKE '%@acme.com'`.
   - **Exact Cascade**: A standard B-tree sorted by raw ASCII `email` cannot seek `LOWER(email)` or suffix matches `%@acme.com`. The executor silently falls back to a **Parallel Sequential Scan** across 58 GB of heap pages on every single login request, evicting hot indexes from `shared_buffers` and starving unrelated endpoints.
   - **Architectural Fix**: Create an **expression index** matching the exact predicate (`ON users (LOWER(email))`), store domain suffixes reversed or in a dedicated `email_domain` indexed column, or use a `pg_trgm` GIN trigram index for arbitrary substring `ILIKE '%foo%'` searches.
3. **Pagination Drift & Skipped Rows From Non-Unique Time Cursors**:
   - **Trigger**: Using `WHERE tenant_id = $1 AND created_at < $last_ts ORDER BY created_at DESC LIMIT 20` without a unique tie-breaker column when batch imports insert 50 orders sharing the exact microsecond timestamp `2026-11-14 09:30:00.142000`.
   - **Exact Cascade**: Page 1 returns 20 of those 50 tied orders. Page 2 asks for `created_at < '2026-11-14 09:30:00.142000'`, **permanently skipping the remaining 30 orders** at that timestamp! Changing `<` to `<=` causes the opposite bug—an infinite loop returning the exact same 20 rows forever.
   - **Architectural Fix**: Always include a **strictly unique tie-breaker** (`order_id`) in both the composite index `(tenant_id, created_at DESC, order_id DESC)` and the row-value comparison predicate `(created_at, order_id) < ($last_ts, $last_id)`.
4. **Planner Statistics Skew ("The Mega-Tenant Plan Flip")**:
   - **Trigger**: One whale tenant owns 35% of the table, while 10,000 small tenants own 0.005% each. Generic prepared statements cache a plan built for an average small tenant (or vice versa).
   - **Exact Cascade**: If PostgreSQL switches to a generic cached plan after 5 executions (`plan_cache_mode = auto`) optimized for the mega-tenant, small tenants suddenly run huge bitmap/hash scans; conversely, a nested-loop plan chosen for a 50-row estimate explodes into 60 million random index probes when a 60-million-row filter runs!
   - **Architectural Fix**: Run `ANALYZE` after bulk backfills, raise column statistics targets (`ALTER TABLE orders ALTER COLUMN tenant_id SET STATISTICS 1000`) or create `CREATE STATISTICS` multi-column MCV dependencies on correlated columns `(tenant_id, status)`, and enforce `plan_cache_mode = force_custom_plan` when tenant skew spans 4+ orders of magnitude.

## 💡 Tips & Tricks

- **Index Design (The E-S-R Rule)**: Order composite B-tree columns strictly as **Equality** predicates first (`tenant_id, status`), **Sort** columns second (`created_at DESC, id DESC`), and **Range** filters last (`amount > 100`). Once the B-tree encounters an inequality range, no column to its right can be used for index-ordered sorting!
- **Operations**: Periodically query `pg_stat_user_indexes` across **Primary + all Read Replicas** before dropping an `idx_scan = 0` index—an index showing zero scans on Primary is often the sole index keeping BI/reporting queries alive on a Read Replica!
- **Performance**: Keep frequently mutated volatile columns (`updated_at`, `view_count`, `retry_count`) **out** of every index on the table whenever possible. In PostgreSQL, if *zero* indexed columns change during an `UPDATE` and free space exists on the same 8 KB page (`fillfactor = 80–90`), **HOT (Heap-Only Tuple)** updates chain the new tuple inside the page with **zero index writes**!
- **Debug**: Always verify query plans with `EXPLAIN (ANALYZE, BUFFERS)` on realistic data volume—never judge by wall-clock milliseconds on an empty staging DB. Look directly at `Buffers: shared hit=X read=Y`: a healthy OLTP query touches `< 50` buffers; `shared hit=250000` is a ticking CPU bomb waiting for concurrent load.
- **Key Compression**: Prefer compact fixed-width types for leading composite index keys (`16-byte binary UUID` or `8-byte BIGINT` over `64-byte VARCHAR` strings)—PostgreSQL 13+ B-tree deduplication compresses repeated leading tenant keys dramatically, keeping 3–4× more entries per 8 KB leaf page!
- **Cost**: Drop redundant left-prefix indexes! If you create `(tenant_id, created_at DESC, id DESC)`, a standalone index on `(tenant_id)` is 99% dead weight paying double write IOPS and double RAM footprint.

### Pre-Production Access-Path Audit Checklist

Run every high-QPS (`> 50 req/s`) endpoint query against these four checks before shipping:

- **Zero `OFFSET` Past Page 5**: Are all user-facing infinite scrolls, partner API sync feeds, and background batch iterators using opaque `(sort_col, unique_id)` keyset cursors (or hard-capping `OFFSET <= 200` on legacy admin tables)?
- **Zero Per-Row Heap Filter Waste**: Does `EXPLAIN (ANALYZE, BUFFERS)` show `Rows Removed by Filter = 0` (or `< 2×` returned rows) and zero unexpected `Sort` / `Seq Scan` nodes?
- **Predicate SARGability**: Are all indexed columns sitting bare on one side of comparison operators (`created_at >= $start AND created_at < $end` rather than `DATE_TRUNC('day', created_at) = $day`)?
- **Index Budget Check**: Does the target table remain at `<= 5–6` total secondary indexes so write IOPS and HOT-update ratios stay healthy?

## ⚠️ Edge Cases & Gotchas

- **Mixed `ASC` / `DESC` Direction Mismatch**: An index defined as `(tenant_id, created_at ASC, id ASC)` can be scanned backward in full (`created_at DESC, id DESC`), **but CANNOT satisfy mixed sort directions** like `ORDER BY created_at DESC, id ASC` without an explicit `Sort` node! Match exact `DESC` / `ASC` and `NULLS FIRST/LAST` modifiers between index definition and query.
- **Implicit Type Casts Silently Kill Index Seeks**: Comparing a `VARCHAR` indexed column against a numeric parameter (`WHERE external_ref = 981723`) or mixing `TIMESTAMP WITHOUT TIME ZONE` and `TIMESTAMPTZ` across timezone conversions can force per-row casting that bypasses the B-tree seek.
- **`OR` Clauses Across Different Columns**: `WHERE tenant_id = $1 AND (buyer_email = $2 OR seller_email = $2)` cannot use a single B-tree index scan—it either triggers a `BitmapOr` combining two separate indexes or falls back to scanning the whole tenant partition. Rewrite high-QPS `OR` hot paths as `UNION ALL` of two targeted index seeks if `BitmapOr` recheck pages balloon.
- **MySQL InnoDB Clustered Primary Key Amplification**: Unlike PostgreSQL (where secondary indexes point to physical `ctid` heap slots), **every secondary index in MySQL InnoDB appends the entire Primary Key** to every leaf entry! Using a 36-byte ASCII `CHAR(36)` random UUID v4 as an InnoDB Primary Key bloats *every* secondary index AND shatters clustered B-tree insertion locality into random page splits. Always use `BIGINT` or time-ordered **UUIDv7** (16-byte binary `BINARY(16)`).
- **Soft-Delete Tombstone Pollution (`deleted_at IS NULL`)**: When 70% of a table's historical rows are soft-deleted (`deleted_at IS NOT NULL`), standard indexes remain polluted with dead records. Build partial indexes with `WHERE deleted_at IS NULL` so active queries traverse a lean, cache-resident tree.

## 🧠 Spot the Architecture Flaw

An engineering team runs a multi-tenant PostgreSQL `invoices` table with **90 million rows** on a 64 GB RAM NVMe instance. Their busiest API endpoint (`1,200 requests/s`) runs:

> Fetch the 25 newest unpaid invoices for a workspace created after a user-selected start date:  
> Filter: `workspace_id = $1`, `created_at >= $2`, `status = 'unpaid'`  
> Order: `ORDER BY due_date ASC, invoice_id ASC LIMIT 25`

To optimize this endpoint, the team creates the composite index:  
`CREATE INDEX idx_invoices_lookup ON invoices (workspace_id, created_at, status, due_date, invoice_id);`

Roughly 98% of all historical invoices in the table have `status = 'paid'`, while large enterprise workspaces each have **600,000 total historical invoices** over the past year (`created_at >= '2026-01-01'`) and only **40 `'unpaid'` invoices**. Under peak Monday morning load, PostgreSQL CPU hits 100% and `EXPLAIN (ANALYZE, BUFFERS)` reveals an explicit `Sort` node and `Buffers: shared hit=84,200` per request!

Why did their 5-column composite index fail so badly, and what exact index definition cuts buffer touches from `84,200` down to `< 30`?

<details>
<summary>Check your reasoning</summary>

1. **Two Fatal Mistakes in the Index Column Order**:
   - **Range Before Equality (`created_at` placed before `status`)**: Because `created_at >= $2` is an **inequality range**, every column placed *after* `created_at` in the B-tree (`status`, `due_date`, `invoice_id`) loses contiguous grouping across different timestamps! For a workspace with 600,000 invoices since Jan 1, the engine must scan **all 600,000 index entries** in that date range to check whether the 3rd column equals `'unpaid'`, touching ~6,000+ index pages plus tens of thousands of heap/filter checks!
   - **Broken Sort Order (`due_date ASC` placed behind `created_at` range)**: Even after filtering down to matching rows, those rows arrive ordered by `created_at`, **not** `due_date`! PostgreSQL is forced to materialize all matching rows into memory and run a `top-N heapsort` before applying `LIMIT 25`—meaning it cannot stop early after finding 25 rows.
2. **The Principal Architect Fix (Partial + E-S-R Composite Index)**:
   - Exploit the domain distribution (`98%` `'paid'`, only `2%` `'unpaid'`) and follow **Equality → Sort → Range**:
   - Create a **partial composite index**:  
     `ON invoices (workspace_id, due_date ASC, invoice_id ASC, created_at) WHERE status = 'unpaid'`
   - **Why it wins by 3,000×**:
     - `WHERE status = 'unpaid'` shrinks the physical index by **50×** (only 1.8M active rows instead of 90M archived `'paid'` rows—fitting 100% in ~140 MB of RAM!).
     - Within a `workspace_id` (`Equality`), entries are already physically sorted by `(due_date ASC, invoice_id ASC)` (`Sort`), with `created_at` included right inside the leaf entry as an **in-index filter** (`Range`) so zero heap fetches occur for non-matching dates!
     - Because the workspace only has ~40 `'unpaid'` rows total in the partial index, PostgreSQL walks 3 B-tree branch pages + 1 leaf page in `due_date` order, filters `created_at >= $2` in-leaf, stops after 25 rows with **zero `Sort` node**, and finishes in **< 10 buffer touches (< 0.15 ms)**.

</details>
