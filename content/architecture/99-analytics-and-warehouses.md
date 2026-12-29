---
title: "Analytics and warehouses"
description: "Recompute trustworthy reports from changing source data."
section: "Design challenges"
tags: ["design challenges", "change capture", "raw files", "transform", "warehouse"]
---

# Analytics and warehouses

Imagine your CFO opening the executive revenue dashboard on February 3rd to close January's books, seeing $48,210,000 in January net revenue, and signing off to the board. Two weeks later, the same dashboard silently shows $46,890,000 for January because three things happened after the month closed: customers requested refunds on January orders, a third-party FX provider corrected a buggy EUR-to-USD feed from January 28th, and a junior data engineer joined the `orders` table directly to `order_items` and `payment_attempts` without pre-aggregating to a common grain — accidentally inflating multi-item orders whenever a credit card retry occurred.

Naive analytics setups query live OLTP replicas directly or overwrite mutable warehouse rows in place without bitemporal history, immutable raw replay logs, or Write-Audit-Publish (WAP) reconciliation gates. When finance asks *"Why did January revenue change by $1.32M, and what did we actually know on February 3rd?"*, nobody can reproduce the original number or prove whether the new number is right. A Principal Data & Distributed Systems Architect builds analytical pipelines around **log-based Change Data Capture (CDC)**, **immutable Bronze Iceberg/Parquet raw storage**, **strict grain-aligned Silver/Gold transformations**, and **snapshot-isolated atomic publishing**.

### Design Challenge Brief

Design an enterprise revenue analytics and data warehouse platform for a global marketplace processing 25 million orders per day across 40 currencies:
- **Source Reality**: Orders mutate days or weeks later (partial refunds, chargebacks, shipment cancellations), and external reference feeds (daily FX rates, merchant fee tiers) occasionally publish retroactive corrections.
- **Audit & Reproducibility SLA**: Finance must be able to query **both** *as-reported* historical snapshots ("What did the January report show on Feb 3 at 09:00 UTC?") and *restated* current truth, plus distinguish accounting-period adjustments (refund booked on Feb 14) from original order-date cohort performance.
- **Operational Isolation**: Analytical backfills and heavy multi-terabyte joins must have **zero impact** on customer-facing checkout PostgreSQL databases.

Sketch the end-to-end CDC and lakehouse topology, identify the authoritative owner of each storage layer, remove live OLTP queries from reporting, and calculate storage, shuffle memory, and fan-out explosion math.

### Quick Thought Experiment

If an analyst accidentally joins `orders` to `order_items` and `payment_attempts` and notices duplicate order totals, will wrapping the metric in `SUM(DISTINCT order_total_cents)` restore the true revenue figure?

<details>
<summary>Check your reasoning</summary>

No — `SUM(DISTINCT order_total_cents)` causes catastrophic **under-counting**! Thousands of completely independent customers purchase identically priced items every day (for example, 5,000 orders for a `$29.00` plan). `SUM(DISTINCT ...)` collapses all 5,000 real orders into a single `$29.00` row! You must deduplicate by the **business primary key** (`order_id`) and pre-aggregate child tables to `order_id` grain before joining.

</details>

<details>
<summary>Compare your design</summary>

::request-flow{notes="Capture source changes with their original versions.|Keep a replayable input independent of reporting tables.|Aggregate child records to the intended grain before joining.|Reconcile published totals against the source." actions="Capture,Process,Load,Retain" fork="2" branch="Replay store" reason="Retain raw input" steps="Change capture/Raw files/Transform/Warehouse"}
::

::scale-bars{title="January revenue drift vs publish gate" bars="As-reported January revenue,100,48.21M on Feb 3 snapshot|Restated January revenue,97,46.89M after refunds + FX fix|Drift finance must explain,3,1.32M discrepancy|Publish audit tolerance,0,under one cent"}
::

Capture every committed OLTP mutation directly from PostgreSQL WAL via Debezium into Kafka without touching operational read queries. Land append-only raw events with source LSN, transaction timestamp, and ingestion batch version into an immutable S3/Iceberg **Replay Store (Bronze)**. Transform incrementally into deduplicated, grain-aligned **Silver** entities and pre-reconciled **Gold** ledger facts using **Write-Audit-Publish** on hidden Iceberg branches — publishing to BI consumers only after automated row-count and dollar-sum invariants match source control totals.

### Concrete Pipeline Wiring Summary

- **Ingestion & Replay Spine**: `Checkout Primary PostgreSQL (Logical WAL pgoutput + Hourly Control Totals)` → `Debezium Connector` → `Apache Kafka (Schema Registry Avro/Protobuf)` → `S3 + Apache Iceberg Bronze (Immutable Append-Only Parquet)`.
- **Transformation & WAP Gate**: `Iceberg Bronze` → `Spark / dbt Incremental Silver (LSN Deduplication + SCD2 FX Dimensions)` → `Iceberg Staging Branch Gold (Pre-Aggregated Order Cohort Fact + Append-Only Accounting Ledger Fact)` → `Automated Audit (PK Uniqueness + Control-Sum Reconciliation < $0.01)` → `Atomic Iceberg Branch Fast-Forward to Main` → `ClickHouse / Snowflake / Semantic BI Layer`.

</details>

## Production Topology & Component Wiring

A trustworthy analytical warehouse decouples operational databases from analytical compute across five explicit stages:

1. **Log-Based Change Data Capture (PostgreSQL Logical WAL → Debezium → Kafka)**: Customer checkout databases (`orders`, `order_items`, `payments`, `refunds`) never serve analytical SQL. Instead, **Debezium** reads PostgreSQL's write-ahead log via a logical replication slot (`pgoutput`), capturing every committed `INSERT`, `UPDATE`, and `DELETE` with its exact Postgres Log Sequence Number (`lsn`), `source_tx_ts`, before/after payload, and schema version from Confluent/Apicurio Schema Registry. Events stream to **Apache Kafka** partitioned by `order_id`.
2. **Immutable Raw Replay Store — Bronze Layer (Kafka Connect / Flink → S3 + Apache Iceberg)**: Streaming sinks flush raw CDC records every 60 seconds (or 128 MB) into **S3** as Zstandard-compressed **Parquet** files registered in an **Apache Iceberg** catalog (`bronze.cdc_orders`, `bronze.cdc_refunds`, `bronze.fx_rates`). Nothing in Bronze is ever updated or deleted in place; late FX rate files land as new versioned appendices carrying both `effective_rate_date` and `published_at_ts`. This **removes the live OLTP database completely** as a dependency for historical backfills or bug fixes.
3. **Deduplicated Entity & Dimension Store — Silver Layer (Spark / dbt / Trino)**: Scheduled or micro-batch transformation jobs deduplicate at-least-once Kafka CDC deliveries by taking the latest `(lsn, op_seq)` per primary key (`ROW_NUMBER() OVER (PARTITION BY id ORDER BY lsn DESC)`). Dimension tables like `dim_fx_rates` and `dim_merchant_contracts` are modeled as **SCD Type 2 (Slowly Changing Dimensions)** with `valid_from_ts`, `valid_to_ts`, and `is_current`, preserving every historical rate correction rather than overwriting yesterday's exchange rate.
4. **Grain-Aligned Fact Builder & Write-Audit-Publish Gate — Gold Layer**: Before joining orders to line items, payments, or refunds, child tables are **pre-aggregated to exact `order_id` (or `(order_id, accounting_date)` ledger) grain** so 1-to-N fan-out joins are impossible:
   - **Order Cohort Fact** (`fact_order_cohort_daily`): Keyed by `order_created_date`, showing lifetime gross, cumulative refunds to date, and net cohort value.
   - **Immutable Accounting Ledger Fact** (`fact_revenue_ledger`): Append-only double-entry style journal entries keyed by `accounting_event_date` (+$100 sale on Jan 28; -$100 refund adjustment entry on Feb 14) so closed accounting months never mutate retroactively!
   - Transformations write to an isolated **Iceberg staging branch** (`wap_run_2026_02_03`), execute automated audit checks (zero duplicate primary keys, null check on FX joins, `<0.001%` variance against OLTP daily control table sum), and atomically fast-forward the `main` branch pointer only when all checks pass.
5. **Serving Warehouse & Semantic Metric Layer (ClickHouse / Snowflake / BigQuery + Cube / dbt Semantic Layer)**: BI dashboards query partitioned, clustered Gold tables through a **versioned semantic layer** (`net_revenue_v2`) with Iceberg `FOR SYSTEM_TIME AS OF` time-travel enabled so finance can reproduce the exact Feb 3rd board snapshot at any point in the next seven years.

### Layer Ownership, Grain Contracts & Dependency Isolation

| Medallion Layer | Authoritative Table / Store | Exact Row Grain | Mutability Rule & Recovery Verification |
| :--- | :--- | :--- | :--- |
| **Operational Source** | Checkout PostgreSQL + Outbox Control Table | `1 row per live OLTP entity` | **Removed from BI read path!** Emits WAL CDC + hourly control totals (`count`, `sum_cents`). |
| **Bronze (Replay Store)** | S3 + Iceberg (`bronze.cdc_*`, `bronze.fx_*`) | `1 row per raw CDC WAL event or feed delivery` | **100% Append-Only Immutable**. Retains `lsn`, `source_tx_ts`, `ingested_at_ts` for full deterministic replay. |
| **Silver (Clean Entities)** | Iceberg (`silver.orders`, `silver.dim_fx_scd2`) | `1 row per order_id` (latest LSN); `1 row per (currency, valid_from)` | Deduplicated via `ROW_NUMBER() OVER (PARTITION BY order_id ORDER BY lsn DESC)`; preserves SCD2 rate history. |
| **Gold Cohort Fact** | Iceberg / Warehouse (`gold.fact_order_cohort`) | `1 row per order_id` (partitioned by `order_created_date`) | Pre-aggregates items, captured payments, and cumulative refunds to `order_id` before joining. |
| **Gold Accounting Ledger** | Iceberg / Warehouse (`gold.fact_revenue_ledger`) | `1 row per immutable financial journal entry` | **Append-Only Double-Entry**. Late refunds & FX restatements write new adjustment entries on `accounting_date`; WAP branch verifies `< $0.01` delta vs OLTP control totals before publish. |

## Technology Choices & Critical Parameters

| Layer | Production Choice | Critical Operational Parameters | What Happens at the Limit |
| :--- | :--- | :--- | :--- |
| **CDC Extraction** | PostgreSQL 16 + Debezium | `wal_level=logical`, `max_slot_wal_keep_size=100GB`, `heartbeat.interval.ms=10000`, `snapshot.mode=initial` (chunked incremental snapshot) | Leaving `max_slot_wal_keep_size=-1` (unlimited) causes Postgres primary NVMe disk to hit 100% and **crash customer checkout** if the Debezium connector stalls for 12 hours. |
| **CDC Event Bus** | Apache Kafka | `acks=all`, `min.insync.replicas=2`, `compression.type=zstd`, `retention.ms=604800000` (7d), Schema Registry `BACKWARD_TRANSITIVE` compatibility | Deploying an unguarded column rename/type drop in OLTP breaks downstream Parquet deserialization and halts the entire warehouse pipeline until manual DLQ surgery. |
| **Table Format & Storage** | S3 + Apache Iceberg (Parquet) | Target file size `256MB–512MB`, `write.parquet.compression-codec=zstd`, snapshot retention `365 days` for finance tags, regular `rewrite_data_files` compaction | Streaming 1-minute micro-batches without background compaction generates millions of 2 MB small files on S3, pushing query planning and S3 `LIST/GET` latency from 2s to 90s. |
| **Distributed Compute** | Apache Spark / Snowflake / Trino | Adaptive Query Execution (`spark.sql.adaptive.enabled=true`), skew join split `256MB`, memory per executor `32GB` with off-heap spill NVMe | A single power-seller merchant owning 8% of all orders skews one hash-join partition to 60 GB, triggering `OutOfMemoryError` or 45-minute straggler tasks without AQE skew splitting. |
| **Publishing Gate** | Iceberg WAP Branch + Great Expectations / dbt Tests | Branch TTL `7d`, hard fail on `duplicate_key_count > 0` or `abs(warehouse_sum - source_control_sum) > 0.01`, metric definition git SHA stamped per row | Publishing directly into production tables (`INSERT OVERWRITE` without audit) exposes half-populated or sixfold-inflated numbers to executive dashboards immediately. |

## Capacity & Sizing Math

Let us size for **25,000,000 orders/day** across 40 currencies with an average of **3.2 line items**, **1.4 payment attempts**, and **0.15 refund/adjustment events** per order:

| Workload Stage | Volume / Math Formula | Daily / Peak Result | Provisioned Infrastructure Target |
| :--- | :--- | :--- | :--- |
| **CDC Event Ingress** | `62.5M order + 80M item + 35M pay + 3.75M refund` | `181.25M events/day` (`2,100/s` avg, `21,000/s` peak) | **6-broker Kafka cluster** (`14.7 MB/s` peak raw, `~3.2 MB/s` ZSTD) |
| **Unaggregated Fan-Out Trap** | `10M orders × 3 items × 2 payments` | `60M intermediate rows` (`~36 GB` shuffle spill, `6×` false sum!) | Eliminated by pre-aggregating children (`~4.8 GB` shuffle, `1×` exact sum) |
| **Bronze S3 Parquet Growth** | `181.25M × 700B / 5.5 ZSTD ratio` | `23.0 GB/day` (`8.4 TB/year`) | S3 Standard + Intelligent-Tiering (`256 MB` compacted Parquet files) |
| **Silver + Gold + Snapshots** | SCD2 dimensions + Cohort + Ledger + `365d` tags | `38.0 GB/day` (`13.9 TB/year`) | Total 3-year lakehouse = **`~67 TB`** (`~$1,540/mo` S3 storage) |
| **Hourly WAP Transform** | `7.5M new CDC events` merged across `30d` active partitions | `~1 GB` compressed input + `45 GB` partition scan | **8-node Spark/Trino pool** (`16 vCPU, 64 GB RAM, 500 GB NVMe` each; `< 90s` run) |

### Detailed Sizing & Shuffle Analysis

- **Daily CDC Event Volume**:
  - Per day: 25M orders (avg 2.5 state transitions: created → paid → shipped = 62.5M CDC events) + 80M line-item events + 35M payment events + 3.75M refund events ≈ **181.25 million CDC events/day**.
  - Average throughput: ~**2,100 CDC events/s**; flash-sale peak (10×): **21,000 CDC events/s**.
  - Raw Avro/JSON CDC envelope size: ~700 bytes → **126.9 GB/day** raw ingress (~14.7 MB/s peak on Kafka).
- **The Fan-Out Join Trap Math (Why Pre-Aggregation Is Mandatory)**:
  - Suppose 10,000,000 orders in a query window average 3 line items and 2 payment attempts.
  - Joining `orders` directly to `order_items` AND `payment_attempts` on `order_id` produces `10M × 3 × 2 = 60,000,000` intermediate rows!
  - Not only does `SUM(orders.total_amount)` overstate revenue **6×** ($600M instead of $100M), the distributed shuffle engine must serialize and hash-distribute **60M wide rows (~36 GB shuffle spill)** instead of aggregating `order_items` (30M → 10M narrow rows) and `payment_attempts` (20M → 10M narrow rows) first (~4.8 GB shuffle, 7.5× smaller RAM footprint).
- **S3 / Iceberg Lakehouse Storage Growth**:
  - Bronze immutable Parquet (ZSTD ~5.5× compression on structured CDC): 126.9 GB / 5.5 ≈ **23 GB/day** → **8.4 TB/year**.
  - Silver current + SCD2 history + Gold partitioned facts + 90-day Iceberg time-travel snapshots: ~**38 GB/day** → **13.9 TB/year**.
  - Total 3-year S3 Lakehouse footprint (Bronze + Silver + Gold + snapshots): **~67 TB** (at ~$23/TB-month on S3 Standard / Intelligent-Tiering = ~$1,540/month storage — orders of magnitude cheaper than keeping 67 TB inside uncompressed OLTP SSDs).
- **Transformation & BI Serving Compute**:
  - Hourly incremental merge window processes ~7.5M CDC events (~5.3 GB raw / 1 GB Parquet) across affected date partitions (`order_date >= current_date - 30` for late updates, plus append-only today partition for accounting ledger).
  - An **8-node Spark/Trino cluster** (each `16 vCPU, 64 GB RAM, 500 GB local NVMe shuffle disk` = 128 vCPU, 512 GB aggregate RAM) completes incremental Silver/Gold + WAP reconciliation in **< 90 seconds** with 4× headroom for full 90-day FX restatement backfills.

## Failure Modes: What Happens When You Skip This

1. **Abandoned Postgres Logical Replication Slot Disk Death**:
   - *Trigger*: A schema change breaks the Debezium Kafka connector on Friday night, and `max_slot_wal_keep_size` on Primary PostgreSQL was left at default `-1` (infinite retention).
   - *Exact Cascade*: PostgreSQL refuses to recycle any WAL segments unread by the stalled replication slot. At 40 GB/hour of checkout WAL generation, the primary database's 1 TB `/pg_wal` volume hits 100% disk full in 25 hours, **panicking and crashing live production checkout** because of an analytics pipeline bug!
   - *Architectural Fix*: Always set `max_slot_wal_keep_size` (e.g., `100GB`) on Postgres, alert at 30% slot lag (`pg_replication_slots.wal_status`), and fall back to chunked incremental table re-snapshot from replica if a slot is ever dropped to protect OLTP disk.
2. **Silent Fan-Out Join Revenue Inflation**:
   - *Trigger*: An analyst or dbt model joins `orders` (1 row/order) to `order_promotions` (up to 3 promo codes applied per order) and `shipments` (split shipments = 2 rows/order) and computes `SUM(orders.gross_amount)`.
   - *Exact Cascade*: Any order with 2 applied promos and 2 split packages has its `gross_amount` summed **4 times**, inflating reported revenue by 18% without throwing a single SQL syntax or runtime error.
   - *Architectural Fix*: Enforce **grain contracts** (one fact table = one explicit grain, e.g., `1 row per order_id`), pre-aggregate all child tables (`GROUP BY order_id`) in CTEs before joining to the parent spine, and assert `COUNT(*) == COUNT(DISTINCT order_id)` plus source control-sum equality in the WAP audit step before publishing.
3. **In-Place FX Overwrite Destroying Audit Reproducibility**:
   - *Trigger*: On Feb 10, an upstream FX vendor sends a corrected EUR/USD rate file for Jan 28, and the ETL job overwrites `dim_fx_rates` in place and runs a full `CREATE OR REPLACE TABLE fact_daily_revenue`.
   - *Exact Cascade*: Every closed January financial chart shifts retroactively, no longer matching the tax filings and board report exported on Feb 3. Auditors demand proof of what changed and why, and engineering has zero record of the pre-correction rate or snapshot.
   - *Architectural Fix*: Store FX feeds bitemporally (`rate_date` + `ingested_at_ts`), tag month-end Iceberg table snapshots (`ALTER TABLE gold.revenue CREATE TAG close_2026_01`), and emit explicit adjustment rows in an append-only accounting ledger rather than silently mutating closed periods.
4. **Late-Arriving Refund Missing Incremental Cutoff Window**:
   - *Trigger*: To save compute, an incremental ETL job filters `WHERE order_created_at >= CURRENT_DATE - INTERVAL '3 days'`, assuming old orders never change.
   - *Exact Cascade*: Customers have a 30-day return window. Every refund occurring on day 4 through day 30 is silently ignored by the incremental filter, causing warehouse net revenue to drift permanently higher than Stripe/bank settlement statements by 6–9%.
   - *Architectural Fix*: Filter incremental CDC inputs on **`ingested_at_ts` / `updated_at_ts`** (when the change arrived), NOT `order_created_at`, and dynamically merge into whichever historical `order_created_date` target partitions contain matching keys — while also recording the refund on `refund_processed_date` in the accounting ledger.

## 💡 Tips & Tricks

- **Correctness**: Always model financial reporting with **two complementary time lenses**: *Order Cohort View* (attributes a Feb 14 refund back to the Jan 28 order cohort to measure product/ad quality) and *Accounting Ledger View* (books +$100 on Jan 28 and -$100 on Feb 14 so closed monthly accounting periods remain 100% immutable).
- **Operations**: Have your OLTP database write lightweight hourly **control totals** (`hour_bucket, row_count, sum_gross_cents, sum_refund_cents`) into a tiny `ledger_control_totals` table replicated via CDC; your WAP audit step compares Gold warehouse totals against these source control sums automatically before every publish.
- **Performance**: Sort and partition Iceberg Gold tables by query access patterns (`DAYS(accounting_date), currency_code`) and schedule daily bin-packing compaction (`256 MB` Parquet files) with Z-order / sort-order clustering so BI queries prune 99% of S3 blocks via column min/max footer statistics.
- **Safety**: Version metric definitions explicitly in code and metadata (`net_revenue_v1` vs `net_revenue_v2` when finance decides to exclude shipping tax); never redefine a published metric column silently without a version bump and parallel dual-run comparison window.
- **Idempotency**: Key every transformation output partition by deterministic `(source_snapshot_id, transform_git_sha)` metadata so re-running a failed Spark or dbt job three times produces the exact same byte-for-byte mathematical totals without double-appending adjustment ledger entries.
- **Cost**: Separate streaming ingestion compute from interactive BI serving compute; reading compact pre-aggregated Gold rollups in ClickHouse/Snowflake costs 50× less than letting 400 Looker/Tableau users scan raw Bronze CDC logs on every dashboard refresh.

### Naive ETL vs Principal Lakehouse Architecture Comparison

| Capability | Naive Nightly Replica SQL + In-Place Overwrite | Principal WAL CDC + Iceberg Medallion + WAP |
| :--- | :--- | :--- |
| **OLTP Impact** | Long `SELECT` locks MVCC vacuum & conflicts with WAL recovery | Zero query load; reads committed logical WAL segments asynchronously |
| **Join Safety** | Multi-child `LEFT JOIN` risks `6×` Cartesian sum inflation | Strict pre-aggregation to `order_id` grain + automated PK uniqueness gate |
| **Late Refunds & FX** | Silently mutates closed past months or misses 3-day cutoff | Dual lens: Order Cohort view + immutable double-entry Accounting Ledger |
| **Historical Audit** | Impossible to reproduce last month's board presentation | Iceberg tagged snapshots (`FOR SYSTEM_TIME AS OF`) + SCD2 FX history |
| **Broken Transform Blast Radius** | Immediately corrupts live executive Looker charts | Isolated WAP staging branch aborts publish when control-sum check fails |

## ⚠️ Edge Cases & Gotchas

- **`SUM(DISTINCT amount)` Anti-Pattern**: Beginners who spot fan-out duplication often wrap `SUM(DISTINCT order_total)` to "fix" duplicate rows. That silently drops **legitimate distinct orders that happen to share the exact same dollar price** (e.g., 4,000 customers buying a $19.99 subscription in the same day collapse into a single $19.99 entry!). Always deduplicate by **business primary key** (`order_id`) before summing amounts.
- **Hard Deletes in OLTP**: If an operations script runs `DELETE FROM orders WHERE is_test_account = true` in Postgres and your Silver merge job ignores Debezium tombstone records (`op = 'd'`), test orders stay permanently ghosted inside your revenue warehouse. Propagate `op = 'd'` soft-delete flags (`_is_deleted = true`) all the way through Silver and filter them out in Gold.
- **Floating-Point Currency Rounding Drift**: Storing money or multiplying FX rates in IEEE-754 `FLOAT`/`DOUBLE` introduces sub-cent binary rounding errors that compound across 25 million rows into hundreds of dollars of reconciliation discrepancy. Always use fixed-point `DECIMAL(38, 9)` for intermediate FX math and integer minor units (`amount_minor_cents BIGINT`) + explicit Half-Even (`ROUND_HALF_EVEN` / banker's rounding) at ledger entry creation.
- **Timezone Midnight Boundary Split**: If Stripe settles daily batches at `00:00 UTC` while your warehouse partitions daily revenue by `America/New_York` without preserving UTC timestamps, every month-end reconciliation against bank statements will show phantom 4-to-5-hour mismatches. Store all warehouse timestamps in `UTC` and materialize timezone-specific fiscal date columns explicitly.
- **Out-of-Order CDC Across Separate Topics**: Joining `cdc.orders` and `cdc.order_items` from separate Kafka topics during a live flash sale often encounters child `order_items` arriving in Bronze 30 seconds *before* or *after* the parent `orders` header record. Never silently `INNER JOIN` and drop orphan items permanently! Hold unmatched child rows in a Silver quarantine/late-join buffer (`_awaiting_parent = true`) that automatically reconciles on the next incremental micro-batch.
- **Schema Evolution Default-Value Misinterpretation**: Adding `discount_cents BIGINT DEFAULT 0` to OLTP Postgres does not rewrite 500 million historical Bronze Parquet files unless handled cleanly; ensure Iceberg schema evolution maps missing historical columns to explicit `0` (not `NULL`, which turns `gross_cents - discount_cents` into `NULL` in SQL arithmetic and wipes out historical revenue sums!).

### Operational Runbook: Drift Detection, Quarantine & Replay

1. **Detecting Discrepancy Before Executive Exposure**: Every hourly WAP job compares `SUM(net_cents)` and `COUNT(order_id)` on the unpublished Iceberg staging branch against the replicated `oltp_hourly_control_totals` table. Any variance exceeding `$0.01` aborts branch fast-forward, leaves dashboards safely serving the previous verified snapshot, and alerts the data-platform on-call with the exact mismatched hour bucket.
2. **Limiting Blast Radius**: Because Bronze raw Parquet files are immutable and live OLTP databases are 100% decoupled from BI queries, neither a broken dbt SQL join nor a full 3-year metric backfill ever touches checkout Postgres CPU or corrupts historical raw CDC logs.
3. **Verifying deterministic Recovery**: Fix the transformation logic or ingest the corrected FX feed into Bronze, trigger an isolated backfill onto a new WAP branch (`restate_2026_02`), verify zero control-sum delta across all historical days, tag the prior snapshot for audit comparison, and atomically swap the branch pointer.

## 🧠 Spot the Architecture Flaw

A fast-growing e-commerce company builds its nightly revenue pipeline as follows: at `01:00 UTC`, an Airflow job connects directly to the single customer-facing PostgreSQL Read Replica and runs a 45-minute `SELECT o.id, o.total_cents, oi.sku, p.status FROM orders o LEFT JOIN order_items oi ON o.id = oi.order_id LEFT JOIN payments p ON o.id = p.order_id WHERE o.updated_at >= NOW() - INTERVAL '24 hours'`, writing the result directly via `DELETE` + `INSERT` into `warehouse.daily_order_revenue`, where Looker calculates `SUM(total_cents)` for the CFO.

During Black Friday (`18,000,000 orders`, avg `4 items` and `1.5 payment rows` per order), two disasters strike at `01:15 UTC`:
1. The Postgres Read Replica's replication lag jumps to 42 minutes and then the query crashes with `ERROR: canceling statement due to conflict with recovery`.
2. When an engineer re-runs the job in chunks against the Primary at `03:00 UTC`, the Looker dashboard reports **$1.08 Billion** in Black Friday sales even though Stripe processed only **$180 Million**.

**Explain the exact database mechanics behind both failures and how to redesign the pipeline.**

<details>
<summary>Check your reasoning</summary>

1. **Why Postgres Read Replica Crashed (`conflict with recovery`)**: A 45-minute analytical scan holds an old MVCC snapshot on the streaming read replica. Meanwhile, continuous Black Friday `UPDATE` and `VACUUM` WAL records streaming from the Primary need to reclaim dead row versions that the 45-minute query still needs to see. Once `max_standby_streaming_delay` (default `30s`) expires, PostgreSQL either pauses WAL replay (causing 42 minutes of stale customer reads!) or forcibly kills the analytical query with `canceling statement due to conflict with recovery`. Running it against the Primary instead bloats dead tuples and starves OLTP IOPS.
2. **Why Revenue Was Inflated 6× ($1.08B vs $180M)**: Joining `18M orders` directly to `order_items` (avg 4 rows) and `payments` (avg 1.5 rows) creates a `4 × 1.5 = 6×` Cartesian fan-out per order (`108,000,000` output rows). Summing `o.total_cents` across `warehouse.daily_order_revenue` counts every multi-item, multi-payment-attempt order 6 times (`$180M × 6 = $1.08B`)! Furthermore, directly mutating `warehouse.daily_order_revenue` without WAP exposed the broken `$1.08B` number live to Looker immediately.
3. **The Fix**: Remove analytical SQL from PostgreSQL completely by streaming **logical WAL CDC (Debezium → Kafka → S3 Iceberg Bronze)**. Keep **`fact_orders`** at strict `1 row per order_id` grain (aggregating child `items_count` and `captured_payment_cents` in separate pre-aggregated subqueries before joining, while keeping SKU-level analysis in a separate `fact_order_items` table summing `item_line_cents`, never `order.total_cents`). Gate publication with an **Iceberg WAP branch** asserting `SUM(captured_payment_cents) == source_control_sum` before advancing `main`.

</details>

**Related lesson** · [Batching and concurrency](/architecture/48-batching-and-concurrency)
