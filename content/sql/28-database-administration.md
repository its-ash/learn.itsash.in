---
title: "28 — Database Administration"
description: "Backups, `VACUUM`, replication, connection pooling."
section: "Advanced"
tags: ["database", "administration"]
---

# 28 — Database Administration

Writing clean SQL only solves half the battle; keeping PostgreSQL fast and recoverable at 3 AM solves the rest. Under the hood, every `UPDATE` and `DELETE` writes a brand-new row version and leaves an old "dead tuple" behind for `VACUUM` to clean up, while every raw client TCP connection forks an OS process burning ~5–10 MB of RAM. A pro DBA designs tested Point-in-Time Recovery (PITR) backups, tunes autovacuum per hot table before bloat spirals, multiplexes thousands of app clients through PgBouncer, and spots lock queues in seconds.

**Practice goal** · Compare table data size with total index-inclusive size.

## Quick prediction

What happens in PostgreSQL?

::code-wrapper{language="sql"}
```sql
SELECT pg_size_pretty(pg_relation_size('orders'))       AS heap_only,
       pg_size_pretty(pg_total_relation_size('orders')) AS with_indexes_and_toast;
```
::

<details>
<summary>Check your reasoning</summary>

`pg_relation_size` measures only the main table heap fork, while `pg_total_relation_size` adds all indexes and out-of-line TOAST storage—often 2× to 4× larger on heavily indexed tables!

</details>

## Backups — Logical vs Physical & PITR

| Backup Approach | Tool | Best For | Limitation |
|---|---|---|---|
| **Logical (DB)** | `pg_dump -Fc -j 4` | <100 GB DBs, cross-version upgrades, single-table restores | Slow on TB+ datasets; **omits global roles** |
| **Cluster Globals** | `pg_dumpall --globals-only` | Roles, passwords, tablespaces | Must be paired with `pg_dump` |
| **Physical + WAL** | `pg_basebackup` + WAL archive (`pgBackRest`) | 100 GB–multi-TB DBs, streaming replicas, exact-second PITR | Tied to same major PG version & CPU arch |

### Logical Dump, Verify & Parallel Restore

Always use custom compressed format (`-Fc`) so you can parallelize restores (`-j 4`) and verify archive integrity immediately:

::code-wrapper{language="bash"}
```bash
pg_dumpall --globals-only -f /backup/globals.sql
pg_dump -Fc -j 4 -d production -f /backup/prod.dump
pg_restore --list /backup/prod.dump > /dev/null # verify archive header!

psql -f /backup/globals.sql
pg_restore -j 4 -d production_restored /backup/prod.dump
```
::

### Physical Base Backup & Point-in-Time Recovery (PITR)

With `wal_level = replica` and continuous WAL archiving (typically managed via `pgBackRest` or WAL-G), you can replay WAL logs right up to the second *before* an accidental `DROP TABLE`:

::code-wrapper{language="bash"}
```bash
# Take compressed base backup & auto-generate standby config (-R)
pg_basebackup -h primary.internal -D /backup/base -Ft -z -P -R
```
::

To recover to an exact timestamp, unpack the base backup, create `recovery.signal`, and set the target time in `postgresql.auto.conf` before starting Postgres:

::code-wrapper{language="ini"}
```ini
restore_command = 'cp /backup/wal/%f %p'
recovery_target_time = '2026-06-15 14:29:55+00'
recovery_target_action = 'promote'
```
::

## MVCC Dead Tuples, VACUUM & Bloat

In PostgreSQL's Multi-Version Concurrency Control (MVCC), `UPDATE` does **not** overwrite a row in place—it marks the old tuple dead (`xmax`) and inserts a fresh tuple.

- **Plain `VACUUM`** (and `autovacuum`): Marks dead tuple space reusable *inside* existing heap pages without locking readers or writers, and refreshes the visibility map. It **does not** shrink OS file size.
- **`VACUUM FULL`**: Rewrites the entire table onto new disk files to return space to the OS, taking an **`ACCESS EXCLUSIVE` lock** (total read/write outage!). In production, use `pg_repack` (or PostgreSQL 19 `REPACK CONCURRENTLY`) for online compaction.

### Tuning Autovacuum for Hot Tables

By default, `autovacuum_vacuum_scale_factor = 0.2` waits until **20% of a table** is dead—meaning a 50M-row table accumulates 10 million dead rows before cleanup starts! Tune high-churn tables aggressively:

::code-wrapper{language="sql"}
```sql
ALTER TABLE orders SET (
  autovacuum_vacuum_scale_factor = 0.02,  -- vacuum at 2% dead tuples (not 20%)
  autovacuum_analyze_scale_factor = 0.01, -- refresh planner stats at 1% churn
  autovacuum_vacuum_cost_limit = 1000     -- give worker higher I/O budget
);
```
::

Check live vs dead tuple ratios across all user tables:

::code-wrapper{language="sql"}
```sql
SELECT relname, n_live_tup, n_dead_tup,
       ROUND(100.0 * n_dead_tup / NULLIF(n_live_tup + n_dead_tup, 0), 1) AS dead_pct,
       last_autovacuum
FROM pg_stat_user_tables
ORDER BY n_dead_tup DESC LIMIT 10;
```
::

## Physical vs Logical Replication

| Feature | Physical Streaming Replication | Logical Replication (`PUBLICATION`/`SUBSCRIPTION`) |
|---|---|---|
| **Mechanism** | Byte-for-byte WAL block replay | Decodes row changes per table |
| **Cross-Version / Selective** | No (entire cluster, exact same major PG) | Yes (upgrade PG 16 → 18 zero-downtime, subset of tables) |
| **DDL & Sequences** | Replicated automatically | **Not** replicated automatically (sync sequences manually!) |

::code-wrapper{language="sql"}
```sql
-- On Publisher:
CREATE PUBLICATION core_pub FOR TABLE orders, customers;

-- On Subscriber:
CREATE SUBSCRIPTION core_sub
  CONNECTION 'host=pub.internal port=5432 dbname=prod user=repl_role'
  PUBLICATION core_pub;
```
::

## Connection Pooling with PgBouncer

1,000 serverless workers opening direct Postgres connections consume ~7 GB of RAM and thrash CPU context switches. Place **PgBouncer** in `transaction` mode in front so 1,000 clients share 25 real database backends:

::code-wrapper{language="ini"}
```ini
[databases]
prod = host=127.0.0.1 port=5432 dbname=prod

[pgbouncer]
listen_port = 6432
pool_mode = transaction
max_client_conn = 1000
default_pool_size = 25
max_prepared_statements = 200
```
::

*(Note: `pool_mode = transaction` returns the backend after every `COMMIT`, so avoid session-level `SET`, session advisory locks, and `LISTEN/NOTIFY`—use `SET LOCAL` instead.)*

## Live Production Diagnostics

### 1. Kill Bloat-Pinning `idle in transaction` Sessions

An open transaction holding a snapshot while waiting on a stuck app worker prevents `VACUUM` from reclaiming dead tuples across **every table in the database**. Enforce timeouts automatically:

::code-wrapper{language="sql"}
```sql
ALTER DATABASE prod SET idle_in_transaction_session_timeout = '30s';
ALTER DATABASE prod SET lock_timeout = '3s';
ALTER DATABASE prod SET statement_timeout = '30s';
```
::

### 2. Who Is Blocking Whom Right Now?

::code-wrapper{language="sql"}
```sql
SELECT blocked.pid AS blocked_pid, blocked.query AS waiting_query,
       blocking.pid AS blocker_pid, blocking.query AS blocker_query,
       now() - blocked.query_start AS wait_time
FROM pg_stat_activity blocked
JOIN pg_stat_activity blocking ON blocking.pid = ANY(pg_blocking_pids(blocked.pid));
```
::

### 3. Top Total-Time Offenders (`pg_stat_statements`)

Load `shared_preload_libraries = 'pg_stat_statements'` from day one to rank your highest-load queries and cache hit percentages:

::code-wrapper{language="sql"}
```sql
SELECT calls, ROUND(mean_exec_time::numeric, 2) AS avg_ms,
       ROUND(total_exec_time::numeric, 0) AS total_ms,
       ROUND(100.0 * shared_blks_hit / NULLIF(shared_blks_hit + shared_blks_read, 0), 1) AS hit_pct,
       LEFT(query, 90) AS sql_snippet
FROM pg_stat_statements
ORDER BY total_exec_time DESC LIMIT 10;
```
::

### 4. Online Index Rebuild (`REINDEX CONCURRENTLY`)

Rebuild bloated indexes without blocking writes, then check `pg_index` for any failed `NOT indisvalid` leftovers:

::code-wrapper{language="sql"}
```sql
REINDEX INDEX CONCURRENTLY orders_customer_id_idx;

SELECT indexrelid::regclass, indisvalid
FROM pg_index WHERE indrelid = 'orders'::regclass AND NOT indisvalid;
```
::

## 💡 Tips & Tricks

- **Operations**: Enable `pg_stat_statements` on initial cluster provisioning. Because it requires a server restart in `shared_preload_libraries`, turning it on *during* an incident means taking downtime right when you need visibility most.
- **Safety**: Run automated monthly restore drills into an isolated container. A backup cron job whose archive fails `pg_restore` is an outage waiting to happen.
- **Operations**: Set `lock_timeout = '3s'` on every production migration session. If an `ALTER TABLE` waits behind a long query, its queued `ACCESS EXCLUSIVE` lock blocks **all** incoming reads and writes behind it—failing fast in 3s prevents a pile-up outage.
- **Sizing**: Size `default_pool_size` in PgBouncer near `(2 × CPU_cores) + effective_spindle_count` (typically 20–50 active backends per node)—more active queries than cores usually degrades throughput via lock and cache contention.

## ⚠️ Edge Cases & Gotchas

- **Abandoned Replication Slots Disk-Full Crash**: If a replica dies or logical consumer disconnects while holding a replication slot, PostgreSQL retains WAL segments forever until `pg_wal` fills 100% of disk and crashes the primary! Set `max_slot_wal_keep_size` in `postgresql.conf` and monitor `pg_replication_slots`.
- **Logical Failover Sequence Desync**: Logical replication does not stream sequence advances. After promoting a logical subscriber, immediately advance every sequence past `MAX(id)` with `setval()` or new `INSERT`s will crash with duplicate primary key errors.
- **Transaction ID Wraparound Emergency**: If a months-old open transaction or disabled autovacuum lets table age approach 2 billion XIDs, PostgreSQL **refuses all writes** to prevent data corruption until emergency vacuum completes. Monitor `age(relfrozenxid)` in `pg_class`.
- **Failed `CONCURRENTLY` Index Artifacts**: If `CREATE INDEX CONCURRENTLY` or `REINDEX CONCURRENTLY` hits a deadlock or timeout, it leaves an `INVALID` index on disk that slows down writes without helping reads—drop it and retry.

## 🔍 Spot the Bug

A team runs nightly backups using the script below. During a disaster recovery drill on a fresh PostgreSQL cluster, `pg_restore` finishes restoring tables, yet the web app refuses to boot with `FATAL: role "app_user" does not exist`:

::code-wrapper{language="bash"}
```bash
# Nightly backup:
pg_dump -Fc -d production -f /backup/production.dump

# Disaster recovery on a brand-new cluster:
createdb production
pg_restore -j 4 -d production /backup/production.dump
```
::

<details>
<summary>Answer</summary>

`pg_dump` backs up a **single database's** catalog and rows—it never exports cluster-wide global objects stored in `pg_authid` (roles, passwords, role memberships, and tablespaces). On a fresh cluster, `app_user` did not exist, so every `GRANT ... TO app_user` during `pg_restore` failed with errors and the app could not authenticate.

Fix: Always dump cluster globals alongside the database (`pg_dumpall --globals-only -f /backup/globals.sql`) and restore `psql -f /backup/globals.sql` **before** running `pg_restore` (passing `--exit-on-error` or `-e` to `pg_restore` so grant errors never slip past CI unnoticed!).

</details>
