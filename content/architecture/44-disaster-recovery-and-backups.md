---
title: "Disaster recovery and backups"
description: "Prove restore time and acceptable data loss."
section: "High availability"
tags: ["high availability", "snapshot", "archived changes", "isolated restore", "verification"]
---

# Disaster recovery and backups

Replication is **not** a backup. Every experienced infrastructure architect learns this truth either on a whiteboard or at 3:00 AM after an engineer runs `DELETE FROM subscriptions` without a `WHERE` clause—or after compromised CI credentials encrypt every live cloud volume across primary and standby regions alike. High-availability replication faithfully copies `DROP TABLE`, buggy data migrations, and ransomware mutations to every read replica and cross-region standby in **under 200 milliseconds**. Failing over to a replica simply gives you a fast, highly available view of corrupted data.

Disaster recovery (DR) begins where [failover](/architecture/42-failover-and-health-checks) and [multi-region replication](/architecture/43-active-passive-vs-active-active-regions) end: logical data corruption, accidental mass deletion, cloud-account IAM compromise, or silent storage bit-rot. And in production systems, **you do not own backups—you only own restores that have been timed, integrity-checked, and proven end to end against a running stopwatch**.

::request-flow{notes="Choose a snapshot from before the damaging update.|Identify the last safe point in the change history.|Recover in a separate environment before switching traffic.|Compare totals and reconcile later valid changes." actions="Restore,Replay,Verify,Copy" fork="2" branch="Recovery copy" reason="Retain an independent copy" steps="Snapshot/Archived changes/Isolated restore/Verification"}
::

::scale-bars{title="RTO stopwatch utilization on 3.2 TB (RTO budget 30 minutes)" bars="Naive S3 PITR uses RTO budget 86.3m vs 30m,100,5180 s total - SLA fail|FSR snapshot + delayed standby uses RTO budget 23.3m vs 30m,78,1400 s - PASS with 6.7m margin"}
::

**Quick thought experiment** · Your enterprise contract guarantees customers an **RPO of 1 minute** and an **RTO of 30 minutes** on a **4 TB PostgreSQL database**. You take full cloud EBS disk snapshots every hour on the hour and continuously archive WAL segments to Amazon S3 every 30 seconds. At `14:58`, a buggy release corrupts 2 million account balances. You mount the clean `14:00` snapshot and replay 58 minutes of WAL. Why might your actual restore still take **over 3 hours** even though cloud snapshots attach in 10 seconds?

<details>
<summary>Check your reasoning</summary>

Two physical bottlenecks ambush teams who never timed a real multi-terabyte Point-in-Time Recovery (PITR):
1. **Lazy cloud snapshot block hydration**: Restored EBS/PD volumes mount immediately, but underlying data blocks stream lazily from object storage on first touch at restricted throughput (`~50–150 MB/s` unless AWS Fast Snapshot Restore is pre-enabled), inflicting brutal disk-read stalls on every touched page!
2. **WAL replay speed on random B-tree pages**: Replaying 58 minutes of peak write WAL (e.g., `80+ GB` of scattered 8 KB B-tree leaf modifications) against cold lazy-hydrated storage routinely runs slower than real time (`0.3×–0.8×`), burning **75 to 180 minutes** rolling forward from `14:00` to `14:57:59` before verification or application cutover even begins!

</details>

## Production Topology & Component Wiring

A battle-tested disaster recovery pipeline separates **live production IAM/network blast radius** from an **immutable WORM vault** and an **isolated verification and surgical-repair environment**:

### 1. Dual-Stream Primary Capture (Snapshots + Continuous Change Log)
Every authoritative datastore (PostgreSQL, MySQL, DynamoDB, Kafka, S3 user blobs) emits two coordinated streams:
- **Physical Base Snapshots**: Crash-consistent block or filesystem base backups (`pgBackRest` full + differential backups, Percona XtraBackup, ZFS/NVMe snapshots, or Aurora storage checkpoints) captured every **4 to 24 hours** to bound the maximum WAL replay distance.
- **Continuous Write-Ahead Archive (PITR Stream)**: Completed 16 MB PostgreSQL WAL files (or MySQL binary logs) pushed continuously via async multi-threaded workers (`pgBackRest archive-async` / `WAL-G`) to object storage, with `archive_timeout = 30s–60s` forcing segment rotation during quiet overnight windows so RPO never drifts past 1 minute.

### 2. Air-Gapped Cross-Account Immutable Vault (The Ransomware Boundary)
Backups stored solely inside the primary production AWS/GCP account die the same minute an attacker hijacks production root/admin credentials or runs malicious Terraform destroy scripts.
- Archived snapshots and WAL files replicate automatically into a **separate Security Vault Cloud Account** with completely independent root ownership and hardware MFA quorum.
- Vault buckets enforce **S3 Object Lock in `COMPLIANCE` mode** (true Write-Once-Read-Many WORM retention for 14–35 days that **not even the vault account's root user** can delete or shorten!) encrypted under a **vault-owned KMS key** protected against key deletion by Organization Service Control Policies (SCPs).

### 3. Automated Nightly Clean-Room Restore Canary
A scheduled orchestrator in an isolated VPC boots a clean database host every 24 hours, restores the latest vault snapshot + random PITR target timestamp, replays WAL to consistency, executes structural and business verification checks:
- Physical B-tree index & heap checksum validation (`pg_checksums` + PostgreSQL `amcheck` extension).
- Business invariant SQL assertions (`SUM(debits) == SUM(credits)`, recent order row continuity).
- Emits `dr_verified_rto_seconds` and `dr_time_since_last_success_seconds` to Prometheus/PagerDuty, paging on-call if measured restore duration crosses **70% of the contracted RTO budget**.

### 4. Quarantined Side-by-Side Restore & Delta Reconciliation Environment
When logical corruption strikes at `14:58:00` and engineers detect it at `15:12:00`, **14 minutes of legitimate customer checkouts** occurred *after* the bug!
- Blindly rewinding the whole production database in-place vaporizes 14 minutes of real paid orders.
- Instead, engineers spin up the `14:57:59` PITR clone in a **quarantined private subnet with zero internet egress** (preventing restored outbox/webhook workers from re-charging credit cards or emailing customers!), extract clean pre-bug state for the corrupted rows, apply surgical repair transactions to live production, or replay valid post-`14:58` non-corrupted events from immutable Kafka/audit journals.

### Surgical Corruption Recovery vs Full Cluster Cutover

Choosing between **surgical side-by-side table repair** and **full database cutover** during an incident separates seasoned DBREs from panicked operators:

| Incident Scenario | Best Recovery Path | Why In-Place Rewind Fails or Succeeds |
|---|---|---|
| **Accidental `UPDATE users SET tier='free'` (affecting 1 column, live orders continuing)** | **Side-by-Side PITR Clone → Export clean `(id, tier)` → Batched `UPDATE` into Live DB** | Zero cluster downtime; preserves 100% of new orders and signups created after the bad query ran! |
| **Accidental `DROP TABLE` on isolated config/lookup table** | **Delayed Standby Pause (`recovery_min_apply_delay`) → Dump single table → Restore to Live** | Takes `< 4 minutes`; leaves 99.9% of other live transactional tables untouched. |
| **Ransomware / Cloud Account Wipe / Catastrophic Schema Migration Corrupting 40 Tables** | **Full Clean-Room Vault Restore in Fresh Account → Sequence Bump (`+10M`) → Reconciliation + DNS Cutover** | Live environment is untrusted or structurally broken beyond row-level patching; clean promotion + outbox replay is mandatory. |

## Technology Choices & Critical Parameters

Physical copy throughput and index-rebuild physics—never compliance slide decks—determine achievable RPO and RTO.

| Backup / DR Mechanism | Achievable RPO | Typical RTO (on 3 TB DB) | Critical Operational Parameters | Fatal Failure Mode at Limit |
|---|---|---|---|---|
| **Logical SQL Dump** (`pg_dump` / `mysqldump`) | `6–24 hours` | `6–18 hours` (CPU-bound B-tree index rebuild!) | `--jobs=8`, `--format=directory` | Rebuilding multi-terabyte B-tree indexes and foreign-key checks from SQL text takes half a day; completely unusable for `< 1 hour` RTO. |
| **Physical Base + WAL PITR** (`pgBackRest` / `WAL-G` to S3) | `30–90 seconds` | `20–75 minutes` | `archive_timeout=30s`, `process-max=16` parallel S3 streams, `zstd` compression, `recovery_prefetch=on` | If `archive_command` fails and `/pg_wal` disk fills to 100%, **primary PostgreSQL `PANIC`s and halts all production writes**! |
| **Delayed Physical Standby** (Postgres `recovery_min_apply_delay`) | `0 seconds` (streams WAL live to local NVMe, delays apply!) | **`3–8 minutes`** (zero S3 download!) | `recovery_min_apply_delay = '2h'`, read-only credentials, isolated host | Gives near-instant PITR before accidental `DROP`/`DELETE` caught within 2 hours! If unnoticed past 2 hours, the standby replays the corruption too. |
| **Cloud Storage-Engine PITR** (Aurora Backtrack / Spanner Version Retention) | `1–5 seconds` | `3–15 minutes` | Backtrack window (`24–72h`), `version_retention_period` (`1h–7d`) | Aurora Backtrack rewinds **the entire cluster in-place**, wiping valid writes after the target timestamp unless exported side-by-side first; lives inside same cloud account. |
| **Immutable WORM Vault** (S3 Object Lock + Vault KMS) | Matches archive lag (`< 60s`) | Adds `1–5 min` cross-account mount | `ObjectLockMode: COMPLIANCE` (never `GOVERNANCE`!), separate AWS Account, SCP blocking `kms:ScheduleKeyDeletion` | `GOVERNANCE` mode allows any hijacked admin role passing `x-amz-bypass-governance-retention` to delete every backup in 2 seconds. |

## Capacity & Sizing Math

Never sign an RTO SLA without writing out the **byte-transfer + disk-hydration + WAL-replay stopwatch math**. Let us engineer a DR system for a **3.2 TB PostgreSQL Primary** generating **45 MB/s peak WAL** (`3.88 TB/day` write volume) with strict targets of **RPO ≤ 60 seconds** and **RTO ≤ 30 minutes (`1,800 seconds`)**.

### 1. Proving the 60-Second RPO Across Peak and Quiet Traffic
- At peak (**45 MB/s**), a **16 MB** PostgreSQL WAL file fills and uploads every $16 / 45 = \mathbf{0.35\text{ seconds}}$.
- At 4:00 AM quiet load (**0.1 MB/s**), filling 16 MB naturally takes **160 seconds**—violating our 60-second RPO!
- Configuring `archive_timeout = 30s` forces a WAL switch every 30 seconds + `~5s` parallel S3 upload & cross-account replication = **35-second worst-case RPO**.
- Maximum committed data at risk during sudden regional annihilation at peak: $1\text{ segment} \approx \mathbf{16\text{ MB}}$ (~6,400 row updates).

### 2. Why Naive S3 Physical Download Fails a 30-Minute RTO
- With Zstandard (`zst`) 2.5:1 compression, our `3.2 TB` physical base backup occupies **`1.28 TB` in S3**.
- Single-threaded S3 fetch (`~120 MB/s`) takes $1,280,000 / 120 = 10,666\text{ s} \approx \mathbf{2.96\text{ hours}}$ (6× over budget!).
- Even tuning `pgBackRest --process-max=16` over a 25 Gbps NIC to saturate a dedicated NVMe/io2 EBS volume's sustained write ceiling (`1,600 MB/s` uncompressed write rate):
  $$\text{Raw Disk Write Time} = \frac{3,200,000\text{ MB}}{1,600\text{ MB/s}} = \mathbf{2,000\text{ seconds}\ (33.3\text{ minutes!})}$$
- **We already blew the entire 30-minute RTO budget** before replaying a single byte of WAL, verifying data, or switching traffic!

### 3. Engineering an Architecture That Proves RTO = 23.3 Minutes
To beat 30 minutes on 3.2 TB, eliminate multi-terabyte cold network downloads during the emergency window by combining **4-hour Pre-Hydrated Snapshots (EBS Fast Snapshot Restore / ZFS Clones)** + a **2-Hour Delayed Physical Standby**:

| Recovery Stopwatch Phase | Naive Daily S3 PITR | Engineered FSR Snapshot / Delayed Standby PITR | Key Tuning Lever |
|---|---|---|---|
| **1. Detection & Break-Glass Trigger** | `300 s` (5.0m) | `300 s` (5.0m) | Pre-scripted one-command PITR runbook |
| **2. Base Storage Attach / Clone** | `2,000 s` (33.3m) | **`120 s` (2.0m)** | Pre-hydrated EBS FSR volume or warm Delayed Standby NVMe |
| **3. WAL Replay to Target Timestamp** | `2,400 s` (40.0m for 18h WAL) | **`500 s` (8.3m)** (max 60 GB WAL @ `120 MB/s`) | `recovery_prefetch = on`, high-IOPS local NVMe |
| **4. Integrity & Ledger Verification** | `240 s` (4.0m) | **`240 s` (4.0m)** | Automated parallel SQL invariant assertions |
| **5. PgBouncer Cutover & Traffic Ramp** | `240 s` (4.0m) | **`240 s` (4.0m)** | DNS/PgBouncer reload + Envoy slow-start |
| **Total End-to-End RTO** | **`5,180 s` (86.3 min — SLA FAIL)** | **`1,400 s` (23.3 min — PASS with 6.7m margin!)** | Proven nightly by automated canary |

### 4. 30-Day Immutable Vault Storage Budget
- 4 weekly full compressed snapshots ($4 \times 1.28\text{ TB} = 5.12\text{ TB}$) + 26 daily differentials (~20% changed blocks = $26 \times 0.26\text{ TB} = 6.76\text{ TB}$) + 14 days of compressed PITR WAL ($14 \times 3.88\text{ TB} / 3 = 18.1\text{ TB}$) = **`~30 TB` total vault storage** (~`$690/month` in S3 Standard-IA to insure the survival of the company).

## Failure Modes: What Happens When You Skip This

### 1. Broken WAL Archiving Filling Primary Disk and Crashing Production
- **Trigger**: An expired IAM policy or S3 endpoint blip causes `archive_command` to return non-zero exit codes starting at midnight. No alert watches `pg_stat_archiver.failed_count`.
- **Exact Cascade**: PostgreSQL refuses to delete or recycle any WAL segment until `archive_command` succeeds. At `45 MB/s`, unarchived WAL fills 200 GB of free `/pg_wal` disk space in **74 minutes**, at which point **primary PostgreSQL immediately `PANIC`s and shuts down**—turning a silent backup failure into a total production blackout!
- **Architectural Fix**: Page on-call immediately when `failed_count` increments over 3 consecutive minutes or `/pg_wal` exceeds 15 GB, and set an emergency `max_slot_wal_keep_size` / local spool policy consciously trading backup gap alerts over uncontrolled primary panics if policy dictates.

### 2. Crypto-Shredding "Immutable" Backups via Shared KMS Key Deletion
- **Trigger**: Backups replicate into S3 Object Lock `COMPLIANCE` mode, encrypted using a Customer-Managed KMS Key owned by the primary production AWS account. An attacker compromising production admin IAM schedules that KMS key for deletion (or strips decrypt principals).
- **Exact Cascade**: Every terabyte of WORM-locked backup ciphertexts becomes permanently unreadable random noise (**crypto-shredding**).
- **Architectural Fix**: Re-encrypt vault objects on arrival using a KMS key owned exclusively by the **air-gapped Security Vault Account**, locked down by AWS Organization SCPs forbidding key deletion.

### 3. Cross-Datastore State Skew & Sequence Reuse Collisions After PITR
- **Trigger**: You rewind the PostgreSQL `orders` database back 15 minutes to `14:57:59`, while the separate Inventory service database, Kafka consumer offsets, and S3 invoice PDF bucket (`s3://invoices/order-900500.pdf`) stay at `15:13:00`.
- **Exact Cascade**: Rewound PostgreSQL re-issues auto-increment `order_id = 900500` to a brand-new buyer—who suddenly sees **the previous customer's invoice PDF** in S3! Meanwhile, Kafka consumers ignore newly emitted events whose sequence numbers sit below committed offsets, and inventory counts drift permanently.
- **Architectural Fix**: Never use sequential predictable IDs for external blob paths (use content-addressed hashes or UUIDv7); upon any PITR promotion, **jump database `SEQUENCE` counters forward by `+10,000,000`** before opening traffic, and run idempotent outbox/inbox reconciliation jobs ([outbox and consumer inbox](/architecture/40-outbox-and-consumer-inbox)).

### 4. Missing Infrastructure-as-Code, Secrets, and Third-Party Credentials
- **Trigger**: A full cloud-account compromise destroys the primary environment. Database backups sit safe in the Vault Account, ready to restore in 22 minutes—except Terraform state (`terraform.tfstate`), private Helm charts, Envoy configs, and webhook signing keys lived exclusively inside the destroyed account's S3/Secrets Manager!
- **Exact Cascade**: Database restore finishes in 22 minutes, followed by **9 hours of total downtime** while engineers frantically rebuild VPC routing tables, security groups, and Stripe/OAuth credentials by hand.
- **Architectural Fix**: Continuously mirror Terraform state, container images, Kubernetes manifests, DNS zone exports, and KMS-sealed secret bundles into the Vault Account, and rehearse **bare-account bootstrap** twice a year.

## 💡 Tips & Tricks

- **Operations**: Deploy a **2-hour Delayed Physical Standby** (`recovery_min_apply_delay = '2h'`) alongside S3 PITR. Over 90% of accidental `UPDATE`/`DELETE` human disasters are noticed within 15 minutes—pausing the delayed replica and advancing it to the exact transaction ID (`recovery_target_xid`) before the mistake delivers a **5-minute RTO on a 10 TB database** without downloading anything from S3!
- **Observability**: Enable block-level data checksums at database `initdb` time (`--data-checksums` in PostgreSQL). Without page checksums, silent SSD/EBS storage bit-rot gets copied faithfully into 30 days of backups before crashing queries months later when every clean backup has already aged out!
- **Performance**: Turn on `recovery_prefetch = on` (PostgreSQL 15+) and provision high-IOPS local NVMe scratch volumes on recovery hosts—WAL replay is bottlenecked by random 8 KB read IOPS across scattered index pages, not sequential bandwidth.
- **Security**: Require **multi-party quorum approval (M-of-N hardware keys)** for any retention modification, KMS key policy change, or break-glass login inside the Security Vault Account.
- **Quarantine Rule**: Always boot restored databases inside an **egress-blocked network security group** first so background cron/outbox tables embedded inside restored data cannot fire live payment charges or customer emails during verification!

## ⚠️ Edge Cases & Gotchas

- **Lazy EBS Snapshot Hydration Cliff**: Mounting a 5 TB AWS EBS snapshot without **Fast Snapshot Restore (FSR)** finishes in 10 seconds during naïve staging tests, then inflicts catastrophic `50–100 MB/s` first-read I/O stalls once real customer queries hit unhydrated blocks, causing 100% timeouts for 45+ minutes post-cutover.
- **Non-Atomic Multi-Volume Snapshots**: Snapshotting `/pgdata` on Volume A at `14:00:01` and `/pg_wal` or tablespace Volume B at `14:00:04` without `pg_backup_start()` or atomic multi-volume crash-consistent snapshot APIs produces mismatched page LSNs that fail crash recovery completely.
- **GDPR Right-to-Erasure Resurrection**: If User #882 exercises legal GDPR erasure on May 1, and on May 18 you restore a May 12 backup, User #882's deleted PII illegally resurrects into production! Maintain a tiny, separate, encrypted **Erasure Tombstone Ledger** (`sha256_user_id + erased_at`) in the vault and replay erasure scrubs automatically before any restored database goes live.
- **Commit Timestamp vs Statement Start Confusion**: PostgreSQL `recovery_target_time = '14:57:59'` stops based on **transaction `COMMIT` wall-clock time**, not when a long batch `DELETE` began executing! Inspect WAL records (`pg_waldump`) to target exact transaction ID (`recovery_target_xid`, `recovery_target_inclusive = false`) whenever seconds matter.
- **`UNLOGGED` Tables & Ephemeral Redis State Vanishing**: PostgreSQL `UNLOGGED` tables automatically truncate to **zero rows** during PITR/crash recovery. Never store sessions, active rate-limit allowlists, or job queues required for boot inside `UNLOGGED` tables or unbacked volatile Redis instances without a cold-rebuild path.
- **Cold Optimizer Statistics & Empty Buffer Cache Post-Cutover**: A freshly restored database boots with **0% warm RAM `shared_buffers`** (and after logical restores, empty `pg_statistic` planner histograms until `ANALYZE` runs!). Opening 100% of peak traffic instantly causes sequential-scan query-plan regressions and disk-read saturation; run `ANALYZE` (for logical imports), pre-warm critical B-tree indexes (`pg_prewarm`), and ramp ingress traffic `10% → 50% → 100%` over 3–5 minutes.

### Monthly DR Audit Scorecard

Run these five checks automatically on the 1st of every month and fail compliance readiness if any item turns red:
1. **Air-Gap IAM Proof**: Simulate a rogue production `AdministratorAccess` principal attempting `s3:DeleteObject`, `s3:PutBucketLifecycleConfiguration`, and `kms:ScheduleKeyDeletion` against the Vault Account—confirm **100% `Explicit Deny`**.
2. **Timed Full-Size Canary**: Confirm the automated nightly restore completed full PITR + `amcheck` index verification in **`≤ 70%` of contracted RTO** on actual production data size (never on a 1% staging subset!).
3. **Quiet-Hour RPO Audit**: Query maximum inter-segment WAL archive gap across the past 30 days (`max(archived_at - prev_archived_at)`) and confirm **`≤ 60 seconds`** even at 4:00 AM Sunday.
4. **Bare-VPC Secret & IaC Bootstrap**: Verify Terraform state, container images, TLS certificates, and KMS-sealed vendor secrets restore without reaching back into the primary production cloud account.

### Tiered RPO / RTO Reference Architecture by System Criticality

Not every internal service deserves the cost of synchronous cross-region consensus or pre-hydrated NVMe standbys. Classify every stateful store into an explicit DR tier so engineering budget concentrates where data loss actually hurts customers:

| DR Tier & Example Workloads | Contracted RPO | Contracted RTO | Concrete Production Implementation | Estimated Infra Cost Overhead |
|---|---|---|---|---|
| **Tier-0 Ledger / Payments / Auth** | `0 – 5 seconds` | `< 5 minutes` | 3-Region Spanner/CockroachDB OR Sync Local Standby + 2h Delayed Replica + Cross-Account WORM WAL Vault | `+80% – 150%` of base DB cost |
| **Tier-1 Core SaaS Orders & Profiles** | `≤ 60 seconds` | `≤ 30 minutes` | 4-hour EBS Fast Snapshot Restore + `30s` `pgBackRest` S3 WORM WAL stream + Nightly Canary Restore | `+25% – 40%` of base DB cost |
| **Tier-2 Internal Admin & Reporting** | `≤ 15 minutes` | `≤ 4 hours` | Daily physical `pgBackRest` full/diff + continuous S3 WAL archive (standard hydration on demand) | `+10% – 15%` of base DB cost |
| **Tier-3 Recomputable Search / Caches** | `Recomputable` | `≤ 1 hour` | Automated index rebuild pipeline from Tier-1 source-of-truth snapshot + S3 Parquet lakehouse | `+5%` (object storage only) |

### Post-Restore Reconciliation Steps Before Opening Public Traffic

Before flipping ingress DNS or PgBouncer onto a restored Point-in-Time Recovery cluster, execute this 5-step safety gate inside the quarantined VPC:
1. **Advance Monotonic Sequences (`ALTER SEQUENCE ... RESTART WITH +10000000`)**: Guarantees newly inserted rows never collide with external S3 object keys, webhook idempotency records, or partner references created during the lost RPO window.
2. **Replay GDPR / Privacy Erasure Tombstones**: Scrub any legally erased user records whose deletion occurred between the backup snapshot date and today.
3. **Neutralize Pending Outbox / Webhook Side Effects**: Inspect restored `outbox_events` and `scheduled_jobs` rows in the replay boundary so external credit-card charges or customer emails already sent before the crash are marked reconciled rather than double-fired.
4. **Pre-Warm Buffer Cache & Verify Planner Statistics**: Load primary B-tree indexes into RAM (`pg_prewarm`) and verify `pg_stat_user_tables` statistics so the first wave of user queries does not fall back to catastrophic full-table sequential scans.

## 🧠 Spot the Architecture Flaw

A healthcare SaaS stores **6 TB** of patient billing records in MySQL (`InnoDB`). Management signs enterprise SLAs guaranteeing **RPO = 5 minutes** and **RTO = 45 minutes**, including full protection against ransomware. Their DR design:
- Nightly `mysqldump --single-transaction` runs at `02:00 UTC`, compressing to a **1.4 TB `.sql.gz` file** uploaded to an S3 bucket in the **same production AWS account**.
- MySQL binary logs (`binlog`) rotate whenever a binlog file reaches **1 GB** and upload to the same S3 bucket (off-peak write rate: **20 KB/s**).
- S3 Object Lock is enabled in **`GOVERNANCE` mode** for 30 days.

**Find all three fatal flaws that invalidate their RPO, RTO, and ransomware guarantees.**

<details>
<summary>Check your reasoning</summary>

1. **Actual RTO is ~15–24 hours, not 45 minutes**: Restoring a **6 TB logical `mysqldump`** (`1.4 TB .sql.gz`) requires parsing billions of SQL `INSERT` text rows and rebuilding every InnoDB clustered and secondary B-tree index from scratch on CPU/disk—taking **12 to 24+ hours** before replaying hours of binary logs from `02:00 UTC`! Sub-hour RTO on 6 TB requires **physical block backups** (Percona XtraBackup / pre-hydrated volume snapshots + a delayed physical replica).
2. **Actual RPO off-peak is 13.9 hours, not 5 minutes**: Rotating and archiving binlogs only when a **1 GB** file fills at **20 KB/s** off-peak leaves $1,000,000\text{ KB} / 20\text{ KB/s} = 50,000\text{ seconds} \approx \mathbf{13.9\text{ hours}}$ of unarchived changes sitting solely on primary disk! Binlogs must stream continuously or rotate on a strict `60–120s` wall-clock timer.
3. **Zero ransomware resilience**: Keeping backups in the **same AWS account** under Object Lock **`GOVERNANCE` mode** allows any attacker compromising production admin IAM credentials to pass `x-amz-bypass-governance-retention: true` (or schedule deletion on the same-account KMS key) and destroy all 30 days of backups in seconds. True ransomware isolation mandates a **separate air-gapped Vault AWS Account**, **`COMPLIANCE` mode** Object Lock, and a vault-owned KMS key protected by SCPs.

</details>
