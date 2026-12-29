---
title: "Search engine and indexing"
description: "Keep results recent while rebuilding an index."
section: "Design challenges"
tags: ["design challenges", "source changes", "tokenizer", "inverted index", "ranked results"]
---

# Search engine and indexing

Imagine running search for a global e-commerce marketplace with 120 million active listings in English, Japanese, German, and Arabic. Merchants update prices and inventory 2,000 times per second, compliance teams take down counterfeit listings that must vanish from search results within 5 seconds, and once a week the relevance team changes the multilingual tokenizer or vector-hybrid analyzer—requiring a full 120-million-document reindex during peak daytime shopping without dropping a single query or resurrecting a single deleted product.

A naive setup runs `SELECT ... WHERE title ILIKE '%query%'` on PostgreSQL or updates an Elasticsearch index in place from application code via dual-writes, and performs schema migrations by dropping and recreating the live index. Under real load, `ILIKE` triggers full sequential table scans that peg database CPUs at 100%, dual-writes drift out of order so an older `$99` update overwrites a newer `$49` flash-sale price, and an uncoordinated snapshot backfill overwrites live takedowns—bringing banned products back from the dead.

A Principal Architect treats search as a **derived, eventually consistent read view powered by monotonic document versions, immutable Lucene segments, and zero-downtime blue/green alias swaps with tombstoned CDC replay**. The transactional database owns truth; the search cluster owns inverted indexes, doc values, and lexical/semantic scoring—synchronized strictly through ordered change streams with version guards.

### Design Challenge Brief

Design a low-latency product search and indexing pipeline supporting live updates, instant takedowns, multilingual text analysis, and zero-downtime full reindexing:
- **Scale targets**: 120 million active documents; 15,000 search queries/s at peak (`p99 < 80 ms`); 2,000 live catalog mutations/s (price, stock, new items, compliance removals); full cluster reindex completed in `< 3 hours` with zero downtime.
- **Hard constraints**: Multilingual tokenization (CJK, compound German words, Arabic diacritics); price/stock changes visible within 3 seconds; zero resurrected deletions during a multi-hour reindex backfill.
- **Architectural task**: Sketch the indexing and query paths, identify the owner of each write and version number, calculate RAM/shard/reindex capacity, choose one synchronous dependency to remove, and explain how you detect stale or diverged indexes, limit blast radius, and verify parity before cutover.

<details>
<summary>Compare your design</summary>

::request-flow{notes="Publish updates and deletions with monotonic revisions.|Normalize text consistently at index and query time.|Map each term to candidate document IDs.|Check visibility and apply the selected ranking policy." actions="Capture,Index,Rank,Build" fork="2" branch="New index" reason="Backfill during migration" steps="Source changes/Tokenizer/Inverted index/Ranked results"}
::

::mask-matrix{title="Takedown & replay event safety" columns="Live update, Snapshot backfill, Replayed CDC, Takedown" rows="version-type-external guard,good;drops stale doc_version,good;live snapshot rows win,good;replay wins with higher rev,good;fresh tombstone accepted|gc-deletes-24h tombstone,idle;no role,good;tombstone outlives backfill,good;tombstone outlives replay,idle;no role|Takedown Redis overlay,idle;post-search filter,good;blocks resurrected rows,good;blocks resurrected rows,good;sub-100ms suppression"}
::

Capture every catalog mutation and deletion from the authoritative store via CDC with a strictly monotonic `revision` (such as PostgreSQL LSN or per-product version counter). Normalize text through identical versioned language analyzer chains at index and query time (or explicit index vs search analyzer pairs for synonyms). Index documents into sharded inverted indexes using `version_type=external` so older out-of-order events are atomically rejected. For schema/analyzer migrations, dual-publish live CDC to both `products_v1` and `products_v2` (or replay Kafka from the snapshot watermark offset), stream the 120M-row historical snapshot into `products_v2` using external version guards so live updates and tombstones always win over older snapshot rows, validate query parity, and atomically flip the `products_search_read` alias.

**Dependency removed from critical path** · Remove synchronous search indexing from the Merchant Catalog API write path; merchants commit solely to the primary catalog DB + CDC stream, decoupling catalog availability from search cluster segment merges or reindex load.

### Reference Architecture Trade-Offs & Design Rationale
- **Write & Version Ownership**: The transactional Catalog DB owns truth and generates the strictly monotonic `doc_version` per `product_id`. OpenSearch owns only derived inverted indexes and doc values, guarded via `version_type=external` so out-of-order backfill vs live stream races resolve deterministically at the Lucene shard level without distributed locks.
- **Why Blue/Green Alias Swap Instead of In-Place Reindex?**: Lucene analyzers (tokenizers, stemmers, CJK dictionaries, vector dimensions) bake directly into immutable on-disk postings lists at write time. Changing an analyzer in place mixes incompatible token graphs in the same shard, breaking BM25 IDF statistics and recall until a clean index is built side-by-side and swapped atomically via cluster metadata alias.
- **Why Separate Volatile Stock/Price Hydration?**: Re-analyzing 4 language title fields every time stock ticks from `94` to `93` amplifies Lucene segment churn by `50×`. Indexing coarse availability (`in_stock: true`) while hydrating exact price/count for the top-24 rendered hits from Redis gives sub-millisecond accuracy at `2%` of the indexing I/O cost.

</details>

### Quick Thought Experiment: The Zombie Counterfeit Takedown

At `10:00 AM`, you start a 2.5-hour snapshot backfill of 120 million rows into `products_v2`. At `10:20 AM`, Trust & Safety deletes a banned listing (`product_id=991`, `version=12`), and your live dual-writer immediately sends a `DELETE` to both `products_v1` and `products_v2`. At `11:50 AM`, the slow snapshot reader reaches `product_id=991` from its `10:00 AM` database snapshot (`version=11`) and sends an `INDEX` request to `products_v2`. Under default OpenSearch settings, what happens—and what exact two parameters prevent it?

<details>
<summary>Check your reasoning</summary>

Under default internal versioning, OpenSearch treats a `DELETE` followed later by a fresh `INDEX` (after tombstone GC or without external version comparison) as a brand-new document creation—**silently resurrecting the banned counterfeit product into `products_v2` right before cutover!**

To make resurrection mathematically impossible, enforce **two parameters together**:
1. Send every `index` and `delete` call with `version=<catalog_doc_version>` and **`version_type=external`** so Lucene rejects any write whose version (`11`) is `<=` the stored version (`12`).
2. Configure **`index.gc_deletes=24h`** (exceeding your maximum backfill + replay duration) on `products_v2` so Lucene does not garbage-collect the `version=12` delete tombstone during segment merges before the `11:50 AM` snapshot batch arrives!

</details>

## Production Topology & Component Wiring

### 1. Authoritative Catalog DB & Monotonic Versioning
Product metadata, inventory status, and compliance flags live in sharded **PostgreSQL** (or **CockroachDB**). Every write increments a monotonic per-document `doc_version` (or stamps commit LSN/HLC timestamp) and writes soft-deletes/takedowns as explicit state transitions (`visibility = 'REMOVED'`, `doc_version = N+1`) rather than vanishing `DELETE` rows without trace.

### 2. CDC & Stream Backbone (Debezium + Apache Kafka)
Debezium streams committed WAL changes into a `catalog.mutations` **Kafka** topic partitioned by `product_id` (64 partitions, 7-day retention). Partitioning by `product_id` preserves per-item ordering across normal operations while allowing replay from any historical timestamp during reindex cutovers.

### 3. Document Enrichment & Analyzer Pipeline
Stateless Rust/Java **Indexer Workers** consume Kafka batches, assemble denormalized search documents (joining cached brand/category taxonomies from local memory + Redis), run validation, and batch bulk `index` / `delete` requests (`5–10 MB` payloads per bulk call) to the search cluster passing `version = doc_version` and `version_type = external`.

### 4. Search Cluster (OpenSearch / Elasticsearch on NVMe)
- **3 Dedicated Cluster-Manager (Master) Nodes** (no data, no queries) managing cluster state and atomic alias swaps.
- **Stateless Search Coordinator / Ingest Nodes** receiving client queries and scatter-gathering across shards.
- **Data Nodes** holding primary and replica shards. Each shard is an **Apache Lucene** instance maintaining immutable **Inverted Indexes** (term dictionary → postings lists of doc IDs, term frequencies, positions for BM25), **BKD Trees** (fast numeric range filtering on price/timestamps), and **Columnar Doc Values** (for sorting, facets, and availability boosts—stored off-heap in the OS page cache).

### 5. Blue/Green Reindex Backfill & Cutover Protocol
When rebuilding (`products_v14 → products_v15`):
1. Record the current Kafka consumer watermark `T0` and immediately dual-consume live mutations from `T0` into *both* `v14` and `v15` (with `version_type=external` guards).
2. Launch distributed snapshot readers against a consistent PostgreSQL read-replica snapshot to stream all 120M documents into `v15` with `refresh_interval=-1` and `number_of_replicas=0`.
3. Once bulk load completes, set `number_of_replicas=5` and `refresh_interval=1s`, wait for green shard allocation, mirror dark shadow read traffic to warm OS page caches, validate parity gates, and execute a single atomic cluster-metadata alias swap (`products_live → products_v15`).

### 6. Search Query Service & Emergency Takedown Overlay
Client → **Envoy** → **Search API** (query parsing, spellcheck, language detection, query-time synonym expansion, user entitlements) → **OpenSearch Coordinator** (`products_live` alias). Hot category/head queries cache for `2–5 seconds` in **Redis**, while compliance blocklists maintain an emergency in-memory Redis set (`takedown:ids`) checked on the final top-50 results for sub-100ms emergency suppression even before the next Lucene 1-second segment refresh.

| Capacity Metric | Formula / Component Basis | Calculated Production Target |
| :--- | :--- | :--- |
| **Primary Index Size** | `120M docs × 2.5 KB raw × 1.4 index expansion` | `420 GB` (`16` shards × `26.25 GB/shard`) |
| **Total Replicated Footprint** | `420 GB × 6 copies (1 primary + 5 replicas)` | `2.52 TB` per active index version |
| **Shard-Level Query Load** | `10,500 uncached QPS × 16 shards` | `168,000 shard-queries/s` (`~3,500/node` across 48 nodes) |
| **OS Page Cache Coverage** | `48 nodes × 34 GB non-heap OS RAM` | `1,632 GB` page cache (`65%` of total replicated bytes in RAM) |
| **Full Rebuild Duration** | `120M docs / 15,000 docs/s + 55s replica copy + 15m warmup` | `~2.5 hours` end-to-end with zero query downtime |

## Technology Choices & Critical Parameters

| Component | Production Choice | Critical Operational Parameters | What Happens at the Limit |
| :--- | :--- | :--- | :--- |
| **Search Engine Core** | OpenSearch 2.x / Elasticsearch 8.x | JVM Heap = `50%` of node RAM, **hard-capped at `31 GB`** (to preserve Compressed OOPs); remaining `50%+` dedicated to OS Page Cache for Lucene segments | Setting JVM heap to `32–48 GB` disables 32-bit object pointers, *shrinking* usable heap while starving OS file cache and causing 10× disk IOPS spikes. |
| **Index Freshness & Merges** | Lucene Segment Lifecycle | Live: `index.refresh_interval=1s` (or `2s`), `translog.durability=request`; Bulk backfill: `refresh_interval=-1`, `number_of_replicas=0`, restore to `1s` + `2` replicas before alias cutover | Leaving `refresh_interval=1s` and `2` replicas active during a 120M-doc backfill wastes 70% of CPU/NVMe bandwidth generating and merging tiny segments. |
| **Concurrency & Versioning** | External Optimistic Locking | `version=<source_doc_version>`, `version_type=external` (accepts write iff `incoming_version > stored_version`); `index.gc_deletes=24h` | Without `external` version guards + retained tombstones (`gc_deletes` > backfill duration), a slow snapshot batch overwrites newer live prices or resurrects deleted items! |
| **Multilingual Analysis** | Language-Specific Subfields (`title.en`, `title.ja`, `title.de`, `title.ar`) | Kuromoji (Japanese morphological split), German `decompounding` filter, ICU Normalization + Arabic stemmer; query-time vs index-time synonym graph | Indexing CJK text with a standard whitespace tokenizer turns entire Japanese sentences into a single unsearchable token (zero recall) or naive bigrams (noisy precision). |
| **Shard Geometry** | Hash-Routed Shards | Target `25–40 GB` per shard; fixed `number_of_shards=16` per index, `number_of_replicas=2` (3 total copies across 3 AZs); `search.max_buckets=10000` | 500 tiny 200 MB shards create massive coordinator scatter-gather overhead ("oversharding"), while 250 GB monster shards take 45 minutes to recover on node crash. |

## Capacity & Sizing Math

Let's size the cluster for **120 million products**, **15,000 search QPS**, **2,000 live updates/s**, and a **< 3-hour full blue/green reindex**:

### 1. Raw & Indexed Lucene Storage Footprint
- Average searchable document JSON (multilingual titles, attributes, category tokens, price/stock doc values, 4 analyzer subfields): `2.5 KB` raw.
- Raw corpus: `120,000,000 × 2.5 KB = 300 GB`.
- Inverted index + term positions + BKD numeric trees + columnar doc values + multi-language subfields expand raw JSON by `~1.4×` on disk (with LZ4 / `best_compression`): `300 GB × 1.4 = 420 GB` primary index footprint.
- Partition into **16 primary shards** → `420 GB / 16 = 26.25 GB per shard` (squarely inside Lucene's optimal `25–40 GB` recovery and merge sweet spot).

### 2. Scatter-Gather QPS, Node Count & OS Page Cache Sizing
- **Scatter-Gather Multiplier**: Because a global keyword query (`"wireless headphones"`) can match documents in any partition, `1` uncached user search fans out across all `16` shard groups!
- After a `30%` head-query Redis cache hit rate (`4,500 QPS` served in `1 ms` from Redis), `10,500 user QPS` hit OpenSearch coordinators → `10,500 × 16 = 168,000 shard-queries/s`.
- Each 16-vCPU data node sustains `~3,500–4,000` in-memory Lucene shard evaluations/s (`~3 ms` CPU/shard) while keeping p99 `< 50 ms`: `168,000 / 3,500 = 48 data nodes` (`16 vCPU, 64 GB RAM, 1.5 TB NVMe` spread evenly across 3 AZs).
- **Replica Layout**: Configure `1` primary + `5` replicas (`6` copies × `16` shards = `96` active shards → exactly **`2` active `26.25 GB` shards per data node**).
- **OS Page Cache Fit**: Pin JVM heap to `30 GB` (`-Xms30g -Xmx30g`), leaving `34 GB` per node (`48 × 34 GB = 1,632 GB` cluster-wide) for the Linux OS file cache. Across `96` shards (`2,520 GB` total on-disk bytes), **`65%` of the entire index—and `100%` of hot postings lists, FST term dictionaries, and doc values—stays pinned in RAM with zero NVMe read stalls**.
- **Blue/Green Disk Headroom**: `48 nodes × 1.5 TB NVMe = 72 TB` cluster disk. Holding `v14` (`2.52 TB`) + `v15` (`2.52 TB`) + `2×` peak Lucene segment-merge scratch space (`5.04 TB`) uses just `10.1 TB` (`14%` disk usage, far below OpenSearch's `85%` flood-stage watermark).

### 3. Reindex Backfill Duration & Live CDC Replay Buffer
- Bulk-indexing `120,000,000` docs into `v15` (`16` primaries, `number_of_replicas=0`, `refresh_interval=-1`) at `15,000 docs/s` (`938 docs/s/shard` in `8 MB` bulk requests) takes `120,000,000 / 15,000 = 8,000 seconds` (**`2.22 hours`**).
- Enabling `5` replicas copies `420 GB × 5 = 2,100 GB` peer-to-peer across 48 nodes (`~44 GB/node` over `10 Gbps` NICs at `800 MB/s`) in **`~55 seconds`**, followed by `15 minutes` of dark-shadow query warmup (`~2.5 hours` total wall-clock migration!).
- During those `2.5 hours` (`9,000 s`), live catalog mutations arriving at `2,000/s` produce `18,000,000` CDC events (`18M × 2.5 KB = 45 GB` across 64 Kafka partitions)—either dual-indexed continuously in real time or drained from Kafka in `< 20 minutes` before cutover.

## Failure Modes: What Happens When You Skip This

### 1. Snapshot Backfill Resurrects Deleted Products ("Zombie Takedowns")
- **Trigger**: At 10:00 AM, you start a 2.2-hour snapshot backfill into `products_v15`. At 10:15 AM, Legal deletes a counterfeit product (`doc_version=9`), which sends a `DELETE` to `products_v15`. At 11:40 AM, the background snapshot worker finally reaches that product's 10:00 AM row (`doc_version=8`) and indexes it into `products_v15`.
- **Exact Cascade**: If `products_v15` uses default internal Lucene versioning—or if `index.gc_deletes` already purged the 10:15 AM delete tombstone—the stale `doc_version=8` insert succeeds, silently resurrecting an illegal item into production right after the alias swap!
- **Architectural Fix**: Always index and delete with `version=<source_doc_version>` and `version_type=external`, and set `index.gc_deletes=24h` (longer than any possible backfill + replay window). Lucene retains the `version=9` delete tombstone for 24 hours and atomically rejects the late `version=8` snapshot write with `409 VersionConflict` (which the backfill worker safely ignores).

### 2. Index-Time Synonym Update Without Reindex → Query/Index Drift
- **Trigger**: A relevance engineer adds `"sneakers => running shoes, trainers"` to an **index-time** synonym file and reloads query nodes without rebuilding the index.
- **Exact Cascade**: Newly updated products get indexed with expanded tokens, while 119 million older products only contain the old tokens—breaking IDF term-frequency math across shards and causing wildly inconsistent rankings where newer out-of-stock items outrank bestsellers.
- **Architectural Fix**: Apply **immutable index-time analyzers** only for foundational character/morphological normalization (Unicode NFC, lowercasing, CJK segmentation), which always triggers a full blue/green reindex when modified. Handle volatile merchandising synonyms (`"tv <=> television"`, seasonal slang) via **query-time `synonym_graph` filters** so rules take effect instantaneously without reindexing 120M documents.

### 3. High-Frequency Price/Stock Updates → Lucene Segment Explosion & GC Storm
- **Trigger**: Flash sales mutate inventory counts on 50,000 hot SKUs multiple times per second. Because Lucene segments are immutable, every single `stock_count` change marks the entire old 2.5 KB multilingual document deleted in a `.del` bitset and writes a brand-new full document into a new segment.
- **Exact Cascade**: Shards accumulate 60%+ deleted ghost documents; background segment merges peg NVMe I/O at 100%, JVM Old-Gen GC pauses spike past `5 seconds`, nodes drop out of cluster membership, and shard recovery cascades across remaining nodes.
- **Architectural Fix**: Coalesce rapid stock/price mutations in a 500ms Kafka stream window before bulk-indexing, quantize volatile signals for search (`in_stock: boolean` or coarse inventory buckets `'HIGH' | 'LOW' | 'OUT'` rather than exact decrementing integers `483 → 482 → 481`), and hydrate exact real-time inventory/pricing for the **final top-24 rendered page items** directly from Redis/Catalog cache at the Search API layer!

### 4. Cold Shard Cutover → Page Cache Stampede on Alias Flip
- **Trigger**: `products_v15` finishes building and replicating. You immediately flip the `products_live` alias under `15,000 QPS`.
- **Exact Cascade**: None of `v15`'s postings lists, FST term dictionaries, or doc values are warmed into OS page cache for real user query distributions, nor are shard query caches populated. Latency jumps from `25 ms` to `4,000 ms`, coordinator HTTP thread pools saturate, and client retries collapse the entire cluster.
- **Architectural Fix**: Mirror `5% → 25% → 100%` of live production read queries asynchronously ("dark shadow reads") against `products_v15` for 15 minutes *prior* to flipping the alias—both warming the OS page cache and automatically comparing top-10 recall/NDCG parity and zero-result rates against `products_v14`.

### Parity Detection & Cutover Verification Gates
- **Automated Pre-Swap Gate**: Block the alias flip automatically unless: (1) total active doc count in `v15` matches PostgreSQL active count within `0.01%` (accounting only for `< 2s` in-flight CDC lag), (2) `100%` of sampled compliance-deleted IDs return `404` in `v15`, (3) per-locale Zero-Result Rate on 10,000 replayed top queries does not regress by `> 0.5%`, and (4) `p99` shadow latency is `< 65 ms` at `100%` mirrored QPS.

## 💡 Tips & Tricks

- **Latency**: Decouple hyper-volatile fields (exact item count, per-user personalized discount) from the inverted index; filter on coarse boolean availability in Lucene and hydrate exact numbers for the top 20–50 returned IDs from Redis in `1.5 ms`.
- **Operations**: Never address a physical index name (`products_v14`) in application config—always query through a read alias (`products_read`) and write through a write alias (`products_write`, or explicit dual-target config during migrations) so rollbacks are a `10 ms` atomic cluster-state metadata flip back to `products_v14` before dropping the old index 24 hours later.
- **Relevance**: Track **Zero-Result Rate (ZRR)** and **Top-Query Result Overlap** per locale on a shadow canary dashboard before every analyzer change; a single broken ICU filter in Arabic or Japanese immediately spikes ZRR from `2%` to `45%` for that locale while global aggregate metrics barely move.
- **Sizing**: Cap JVM heap strictly at `<= 30–31 GB` (`-Xmx31g -Xms31g`). If a physical box has `128 GB` RAM, either run two isolated 64 GB container instances (`30 GB` heap + `34 GB` OS cache each) or leave `97 GB` to the Linux page cache for mmap'd Lucene segments and vector graphs.
- **Safety**: Maintain an emergency **Redis Takedown Deny-List** at the Search API gateway: when Legal removes an item, write its ID to Redis immediately (`<5 ms` global suppression on outgoing search responses) while the CDC delete propagates through Kafka and Lucene's 1-second refresh cycle.

## ⚠️ Edge Cases & Gotchas

- **Multi-Word Synonym Phrase Traps**: Using an older token-level `synonym` filter instead of `synonym_graph` breaks phrase queries for multi-word expansions like `"ny => new york"`, producing broken token positions that match impossible hybrids like `"new shoes"` + `"york"` incorrectly.
- **Deep Pagination CPU Bomb (`from=50000, size=20`)**: Requesting page 2,500 forces *every one of the 16 shards* to score, sort, and return `50,020` docs to the coordinator (`800,320` items sorted in coordinator heap for one request!). Hard-cap `from + size <= 10,000` for user UIs and enforce cursor-based `search_after` for exports or infinite scroll.
- **Split-Brain & Uncommitted Translog Loss**: Setting `index.translog.durability=async` boosts write benchmarks by 20%, but a node power loss drops up to `5 seconds` of acknowledged CDC writes—silently losing compliance deletes unless Kafka offsets are only committed *after* durable flush or periodic reconciliation sweeps compare DB checksums against search counts.
- **Mapping Explosion from Dynamic Merchant Attributes**: Allowing unvalidated merchant JSON keys (`attributes.*`) with dynamic mapping creates 40,000 distinct Lucene fields, bloating cluster state JSON on Master nodes until every mapping update stalls the cluster for 30 seconds. Enforce `dynamic: strict` and index arbitrary merchant key-value pairs using `flattened` fields or `{key, value}` nested/token patterns (`attr_color=navy`).
- **Deleted-Document IDF Skew**: Until a Lucene merge physically purges `.del`-marked docs, deleted documents still contribute to shard `docFreq` statistics—meaning a shard with 50% unmerged deletions slightly skews BM25 IDF weights compared to a freshly built index.

## 🧠 Spot the Architecture Flaw

An engineering team runs an **8-node OpenSearch cluster** (`64 GB RAM` per node, configured with **`-Xms48g -Xmx48g` JVM heap**) hosting a single `catalog` index of **400 primary shards** (`1 replica`, so `800 total shards`, ~`400 MB` per shard). To deploy a new stemmer, their migration script:
1. Creates `catalog_new` with `refresh_interval=1s` and `1` replica.
2. Takes a PostgreSQL dump at `12:00 PM` and bulk-loads 80M rows over 3 hours using default internal OpenSearch document versioning (`POST /_bulk` without `version_type=external`).
3. Once the bulk script finishes at `3:00 PM`, replays Kafka CDC events from `12:00 PM` to `3:00 PM` across 32 unordered worker threads (partitioned round-robin, not by `product_id`), and immediately swaps the `catalog` alias under `8,000 QPS`.

Identify **four severe architectural flaws** in this setup and how to fix each.

<details>
<summary>Check your reasoning</summary>

1. **48 GB JVM Heap Crosses the 32 GB Compressed-OOPs Boundary**: At `-Xmx48g`, the JVM switches from 32-bit compressed object pointers to raw 64-bit pointers (wasting ~15 GB on pointer overhead and triggering long GC pauses) while starving the Linux OS page cache down to just `16 GB`! **Fix**: Pin heap to `-Xms30g -Xmx30g`, freeing `34 GB/node` (`272 GB` cluster-wide) for Lucene OS page cache.
2. **Massive Oversharding (`400` tiny 400 MB primary shards)**: At `8,000 QPS`, `400` shards generate `3,200,000 shard-queries/s` (`400,000/s` per 8-node box!), burning all CPU on thread-pool scheduling and coordinator merge heaps. **Fix**: Right-size `80M × ~2 KB ≈ 160 GB` into **`6` or `8` primary shards** (`~20–27 GB` per shard) with sufficient replicas across nodes to scale read QPS cleanly.
3. **Unordered Round-Robin CDC Replay Without `version_type=external`**: Replaying 3 hours of updates across 32 round-robin threads without `product_id` partitioning or monotonic external version checks (`version_type=external`) applies a `12:05 PM` price edit *after* a `2:50 PM` delete or flash-sale update, permanently corrupting catalog prices and resurrecting deleted items. **Fix**: Partition Kafka by `product_id`, stamp source `doc_version` with `version_type=external`, and set `index.gc_deletes=24h`.
4. **Slow Backfill Settings + Cold Cutover**: Backfilling with `refresh_interval=1s` and `1` replica wastes >2× I/O, and flipping `8,000 QPS` onto an unwarmed index causes a page-cache stampede. **Fix**: Load with `refresh_interval=-1` and `number_of_replicas=0`, restore replicas + `1s` refresh after load, mirror shadow reads for 15 minutes to warm OS page cache and verify parity, then swap the alias.

</details>

**Related lesson** · [WebSockets vs server-sent events](/architecture/32-websockets-vs-server-sent-events)
