---
title: "CRM and ERP workflows"
description: "Coordinate approvals across long-running business processes."
section: "Design challenges"
tags: ["design challenges", "draft", "approval", "inventory posting", "invoice"]
---

# CRM and ERP workflows

Picture an enterprise procurement and ERP platform at quarter-end close: a regional buyer submits a `$45,000` purchase order for 500 laptops (`Revision 1`), an automated Slack/email approval card goes to the VP of Finance, and two minutes later—while the VP is reading the email—an analyst edits the draft to **5,000 laptops (`$450,000`)**! Naive CRUD systems overwrite the `purchase_orders` row in place and attach approvals solely to `purchase_order_id`. When the VP clicks **Approve** on their stale email preview, the database marks the mutated `$450,000` order `APPROVED`, fires a synchronous HTTP call to receive warehouse stock, crashes mid-flight before creating the Accounts Payable invoice, and leaves physical inventory permanently out of sync with the general ledger.

### Revisions Bound to Approvals

A Principal Architect never runs multi-day human approvals or cross-domain ERP postings (`Procurement → Warehouse Inventory → Accounts Payable / General Ledger`) on mutable rows or synchronous HTTP chains. Every material edit creates an **immutable content-hashed revision**; every approval decision binds `(actor_id, po_id, revision_id, payload_sha256)`; and every post-approval side effect executes as an **idempotent durable saga** (using Temporal or a transactional outbox + state machine) where warehouse stock movements and financial invoices reconcile continuously under deterministic posting IDs.

### Design Challenge Brief

Design a multi-tenant B2B CRM/ERP purchase-to-invoice workflow serving **8,000 enterprise tenants** (`1.2 million` daily active business users, **600,000 multi-step workflows/day**, spiking 8× during end-of-quarter close):

- **TOCTOU Approval Safety**: Managers approve via web UI, mobile push, or email magic links hours or days after submission while editors may concurrently amend quantities, unit prices, or vendor bank details.
- **Cross-Module Consistency Without Distributed 2PC**: Approving an order must post Inventory commitments in the Warehouse service, encumber Budget in Cost Accounting, and generate a matching Invoice/General Ledger liability—surviving 30-minute downstream ERP connector brownouts.
- **Audit & Escalation**: Approvers go on vacation mid-workflow, delegation timers escalate after 24 hours, and SOX auditors require tamper-evident proof of *who* approved *which exact line items* under *which active authority*.
- **Dependency Removal Exercise**: Sketch the revision + approval state machine and downstream saga path, define write ownership across Procurement, Inventory, and Invoicing, size the durable workflow and database tiers, and remove one dependency (such as the Invoicing/GL service or OpenSearch inbox index) to prove how you prevent partial corruption and verify full recovery.

### Quick Thought Experiment

Before checking the reference architecture, ask yourself: **If a VP clicks a signed "Approve PO #881" link from an email sent two hours ago after an analyst changed the quantity from 500 to 520 units, may that approval link authorize the updated order?**

<details>
<summary>Check your reasoning</summary>

Never! Even a "small" change from 500 to 520 units alters total financial liability, budget thresholds, and vendor terms. An approval token must encode the exact immutable `revision_id` (and `content_hash`) rendered when the link was generated. At commit time, comparing `token.revision_id != po.current_revision_id` immediately rejects the stale approval with `409 Revision Superseded`, shows the VP a clear `500 → 520` line-item diff, and requires a fresh sign-off on the new revision.

</details>

<details>
<summary>Compare your design</summary>

::request-flow{notes="Create an immutable revision of the purchase request.|Bind the decision to the exact approved revision.|Deduplicate stock changes under one posting ID.|Reconcile billed quantities against the posted movements." actions="Review,Post,Issue,Edit" fork="2" branch="New revision" reason="Invalidate approval" steps="Draft/Approval/Inventory posting/Invoice"}
::

::mask-matrix{title="Approval commit checks in Chapter 86" columns="Revision, Authority, Dedup, Recovery" rows="Current revision verified,good;RBAC plus maker-checker,good;Posting ID unique,good;Temporal retries with backoff,good"}
::

### Reference Architecture Walkthrough

1. **Immutable Document Revisions & Optimistic Concurrency**: Editing a purchase request never mutates existing line-item rows in place. Saving changes inside Procurement inserts a brand-new immutable `purchase_order_revisions` snapshot (`revision_number = N + 1`, `payload_sha256`) and updates `current_revision_id` on the `purchase_orders` header via optimistic concurrency (`WHERE po_id = $1 AND current_revision_id = $2`). Any open approval tasks pointing at `revision_number = N` atomically flip to `SUPERSEDED`.
2. **Revision-Bound Maker-Checker Commit**: Submitting an approval passes `(po_id, target_revision_id, expected_sha256, approver_id)`. Inside a `<5 ms` database transaction, Procurement locks the header row, confirms `current_revision_id == target_revision_id`, verifies live RBAC authority + **Segregation of Duties** (`approver_id != creator_id`), appends an immutable `approval_decisions` audit row, and transitions the header to `APPROVED_LOCKED` (blocking all further edits unless a formal Change Order workflow is opened).
3. **Durable Saga Execution**: The approval commit writes a transactional outbox event that starts a deterministic **Temporal workflow** (`workflow_id = "po-post:" + tenant_id + ":" + po_id + ":rev:" + rev_id`). Step 1 invokes Warehouse Inventory with deterministic idempotency key `inv:{po_id}:rev:{rev_id}`; Step 2 invokes Invoicing/GL with `inv-bill:{po_id}:rev:{rev_id}`.
4. **Dependency Removal & Recovery (Removing the Invoicing / ERP Connector Service)**:
   - **Failure Detection**: When Invoicing goes down for 25 minutes after Inventory already posted stock commitment, Temporal records Activity retry failures and increments the **GRNI (Goods/Commitments Posted Not Invoiced) Suspense Gauge** (`workflow_posting_lag_seconds > 60s`).
   - **Blast Radius Control**: Approval clicks in Procurement continue succeeding at 100% uptime (`APPROVED_LOCKED` commits locally), and Inventory is never double-deducted because Step 1 is already marked complete in Temporal's durable history (and guarded by `UNIQUE(tenant_id, posting_id)`).
   - **Verified Recovery**: When Invoicing returns, Temporal resumes directly at Step 2 with exponential backoff + jitter, issues the exact invoice matching `rev_id`, and an hourly **Cross-Domain Reconciliation Job** verifies zero net variance between `Inventory Movements` and `AP Invoices` per `(po_id, rev_id)`.

</details>

## Production Topology & Component Wiring

### 1. Edge & Enterprise SSO Gateway (Cloudflare → Envoy Ingress)
- Terminates TLS 1.3, validates enterprise OIDC/SAML JWTs (`tenant_id`, `actor_id`, `department`, `delegated_from`), strips any client-supplied internal tenant headers, and enforces **per-tenant token-bucket rate limits** so one enterprise running a bulk ERP sync cannot starve interactive CFO approvals for 7,999 other tenants.

### 2. Procurement & Revision Service (Stateless Pool → PgBouncer → PostgreSQL 17)
- Owns `purchase_orders` (state machine pointer), `purchase_order_revisions` (append-only immutable header + line items + `payload_sha256`), `approval_tasks` (active assignee inbox index), and `approval_decisions` (SOX tamper-evident log).
- Enforces PostgreSQL **Row-Level Security (`FORCE ROW LEVEL SECURITY`)** scoped via `SET LOCAL app.current_tenant = '...'` inside every transaction so cross-tenant data bleed is blocked at the storage engine level.

### 3. Durable Workflow Orchestrator (Temporal Server Cluster)
- Manages multi-day human SLA timers (`24h` manager reminder → `48h` VP escalation → vacation delegation handoff) with **zero SQL polling loops**, as well as post-approval cross-module fulfillment sagas and compensating reversals.

### 4. Warehouse Inventory & Financial Invoicing Services
- **Warehouse Inventory Service**: Maintains an append-only stock movement ledger (`stock_movements` + materialized `stock_quants`) keyed on `UNIQUE(tenant_id, posting_id)`. Never mutates stock counts without an auditable movement record tied to `(po_id, revision_id)`.
- **Invoicing & General Ledger Service**: Posts budget encumbrances, `3-Way Match` validations (`Approved PO Revision ↔ Warehouse Goods Receipt ↔ Vendor Invoice`), and balanced double-entry GL liabilities (`Debit Inventory/Expense`, `Credit GRNI Clearing / Accounts Payable`).

### 5. CDC Outbox → Kafka → OpenSearch & WORM Compliance Sink
- Debezium tails outbox tables across all three services into a 24-partition **Apache Kafka** cluster keyed by `tenant_id`, feeding **OpenSearch** (for fast multi-attribute filtering across millions of historical ERP documents) and immutable **S3 Object Lock** PDF/audit archives.

### Write Ownership Summary

| State Artifact | Single Authoritative Writer | Storage Engine | Concurrency & Audit Rule |
| :--- | :--- | :--- | :--- |
| **PO Header & `current_revision_id`** | Procurement Service | PostgreSQL 17 (RLS enabled) | Optimistic compare-and-swap on `revision_id` |
| **PO Revision Snapshot (`rev N`)** | Procurement Service | PostgreSQL + S3 PDF Snapshot | Append-only immutable (`INSERT` only) |
| **Approval Decision Record** | Approval Service (in Procurement DB) | PostgreSQL (`approval_decisions`) | Bound to `(po_id, rev_id, sha256, actor_id)` |
| **SLA Timers & Saga Progress** | Temporal History Service | Temporal PostgreSQL / Cassandra | Deterministic `workflow_id` per `(po_id, rev_id)` |
| **Stock Movement & Invoice** | Inventory / Billing Services | Domain PostgreSQL DBs | Deduplicated on `UNIQUE(tenant_id, posting_id)` |

## Technology Choices & Critical Parameters

| Component | Production Choice | Critical Operational Parameters | What Happens at the Limit |
| :--- | :--- | :--- | :--- |
| **Durable Orchestrator** | Temporal Cluster | Deterministic `workflow_id`, Activity `StartToCloseTimeout = 15s`, retry `MaximumInterval = 60s`, `Continue-As-New` every `500` events | Random UUID `workflow_id` spawns duplicate concurrent sagas on outbox retry; `>50,000` history events kill immortal workflows. |
| **Transactional DB** | PostgreSQL 17 + PgBouncer | `pool_mode = transaction`, `default_pool_size = 80`, `lock_timeout = 1s`, `statement_timeout = 3s`, `FORCE ROW LEVEL SECURITY` | Holding `SELECT FOR UPDATE` locks across human browser reading time exhausts all `80` DB connections in seconds! |
| **Outbox & Event Bus** | Debezium WAL CDC + Apache Kafka | 24 partitions keyed by `tenant_id`, `acks = all`, `min.insync.replicas = 2`, separate `bulk-import` vs `interactive-saga` topics | Polling `WHERE status = 'PENDING'` on a 200M-row table causes sequential scan storms; shared queues stall UI approvals behind CSV imports. |
| **Search & Filter Tier** | OpenSearch | Custom routing by `tenant_id`, `version_type = external` (`version = revision_number`), `refresh_interval = 1s` | Authorizing approvals against `1s`-eventual OpenSearch instead of Postgres primary lets stale search state approve superseded drafts. |
| **Signed Document Archive** | Amazon S3 (Object Lock Compliance Mode) | Content-addressed key `/{tenant}/{po}/rev-{n}-{sha256}.pdf`, 7-year SOX retention | Overwriting `po-881-latest.pdf` in place destroys legal proof of the exact terms signed at approval time. |

## Capacity & Sizing Math

Let us size the system for **8,000 enterprise tenants**, **600,000 multi-step workflows/day**, and an **8× quarter-end closing hour surge**:

| Sizing Dimension | Formula & Multiplier Breakdown | Concrete Production Target |
| :--- | :--- | :--- |
| **Normal Business-Hour Rate** | `600,000 workflows/day ÷ 8h core` = `~21 workflows/s` × `6 transitions` | **`~126` state writes/s & `~1,500` inbox reads/s** |
| **Quarter-End Final-Hour Peak** | `4.8M quarter-end workflows` with peak hour seeing `1.2M transitions` (`16×` normal!) | **`~2,000` ACID writes/s & `~24,000` reads/s** |
| **Per-Revision Disk Footprint** | Header + avg `8` line items + decision row + outbox = `4.5 KB` raw (`~8.0 KB` with B-tree/GIN indexes) | **`8.0 KB` per immutable revision** |
| **Daily & Annual SQL Storage** | `600,000 workflows/day × 3.0 revisions avg × 8.0 KB` | **`14.4 GB/day` (`~5.26 TB/year` logical growth)** |
| **Peak Postgres Write Bandwidth** | `2,000 peak writes/s × 8.0 KB` across 2 primary shards (`32 vCPU, 256 GB RAM` each + 2 read replicas) | **`16 MB/s` WAL (`<5%` NVMe limit, `<4 ms` commit)** |
| **Temporal Open Workflow State** | `1.5M` concurrently open multi-day approvals × `12 KB` compact state/history (`0%` idle polling CPU!) | **`18.0 GB` working set across 3 Temporal DB nodes** |
| **Approval Inbox Index Speed** | Composite index `(tenant_id, assignee_id, status, due_at)` on active tasks (`avg <150` open rows/manager) | **`<1.5 ms` p99 badge & inbox list query** |

### Worked Revision & 3-Way Match Lifecycle

Trace how immutable revisioning protects `PO-881` when an editor mutates a draft mid-approval and how downstream ERP accounts stay balanced:

| Event Step | Actor & Service | Document Revision State | Inventory & Financial Ledger State |
| :--- | :--- | :--- | :--- |
| **1. Submit Draft** | Buyer → Procurement DB | `PO-881` (`current_rev = Rev 1`, `500` units @ `$90` = `$45,000`, `status = IN_REVIEW`) | `0` stock committed, `$0` encumbered |
| **2. Mid-Review Edit** | Analyst → Procurement DB | Appends `Rev 2` (`5,000` units = `$450,000`); `current_rev → Rev 2`; `Rev 1` task marked `SUPERSEDED` | `0` stock committed, `$0` encumbered |
| **3. Stale Email Click** | VP clicks `Rev 1` link | `target_rev (1) != current_rev (2)` → **Rejected `409`** with red/green `500 → 5,000` diff | Fraud/mistake blocked before commit! |
| **4. Explicit `Rev 2` Sign-Off** | VP + CFO → Procurement DB | `Rev 2` verified (`Maker != Checker`), `status → APPROVED_LOCKED`, Temporal saga launched | Outbox emits `po-post:t1:881:rev:2` |
| **5. Saga Step 1 & 2** | Temporal → Warehouse & GL | `inv:881:rev:2` posts `+5,000` expected stock; `bill:881:rev:2` posts `$450,000` encumbrance / GRNI | **3-Way Match green (`0` suspense variance)** |

### End-to-End Interactive Approval Latency Budget (`p99 <= 40 ms`)

- **Cloudflare + Envoy OIDC JWT & Per-Tenant Rate Gate**: `2.0 ms`
- **Procurement Service RBAC + Live Authority Verification**: `3.5 ms`
- **PostgreSQL RLS Optimistic Revision Lock + Decision + Outbox Commit**: `4.5 ms`
- **Response Rendered to Approver UI (Saga Continues Asynchronously)**: **`~10 ms` median / `~28 ms` p99** (downstream ERP connector latency never blocks the executive's browser click!).

### Worked Quarter-End Skew Calculation
- Even within a single enterprise tenant (`12,000 approvals` across an 8-hour close day = `25 approvals/minute` average), human deadline behavior compresses **50% of all sign-offs into the final 60 minutes** (`6,000 / 60 = 100 approvals/minute` for that one tenant alone).
- Multiplying simultaneous regional closing cutoffs (`17:00` London, `17:00` New York, `17:00` Singapore) plus last-minute batch ERP uploads explains why B2B workflow tiers must always size connection pools and saga workers for **`10–16×` average daytime throughput** rather than 24-hour daily averages.

## Failure Modes: What Happens When You Skip This

### 1. Time-of-Check to Time-of-Use (TOCTOU) Approval Hijack
- **Trigger**: Buyer creates `PO-881` (`Rev 1`: 1 laptop, `$1,200`). VP opens the approval screen (or receives an actionable Slack/email button). Ten seconds before the VP clicks **Approve**, Buyer edits `PO-881` to `$98,000` (80 laptops + altered vendor IBAN).
- **Exact Cascade**: Because `POST /po/881/approve` only checks `po_id`, the database stamps the VP's legal approval signature onto the `$98,000` altered payload—an instant internal fraud vector and failed SOX audit.
- **Architectural Fix**: Bind every UI form, Slack button, and email token to `(po_id, target_revision_id, payload_sha256)`. Reject any commit where `target_revision_id != current_revision_id` with `409 Revision Superseded` and display a visual red/green diff of changed fields.

### 2. Synchronous Microservice Dual-Write Split-Brain
- **Trigger**: Procurement API commits `status = APPROVED`, makes a direct REST `POST` to Warehouse Inventory (`+500 laptops expected/allocated`), and then hits a pod restart or `504 Gateway Timeout` calling the Invoicing/GL service.
- **Exact Cascade**: Warehouse receives and ships stock while Accounts Payable has zero liability recorded (`GRNI` missing), and clicking retry in the browser fails because `PO-881` is already marked `APPROVED`.
- **Architectural Fix**: Drive all post-approval cross-module postings through a durable **Temporal Saga** (started via transactional outbox) passing deterministic idempotency keys (`posting_id = po_id + ":rev:" + rev_id`) with explicit compensating actions on permanent rejection.

### 3. Authority Drift & Self-Approval Delegation Loop
- **Trigger**: Analyst Alice submits a `$40,000` PO (`Rev 2`), and six hours later her manager Bob activates "Out of Office — Delegate Approvals to Alice" (or Bob's role is revoked in Okta 15 minutes before he clicks an old email approval link).
- **Exact Cascade**: Systems that only check authorization when *dispatching* the approval request let Alice approve her own `$40,000` PO via delegation or let a terminated manager authorize spend via a stale magic link.
- **Architectural Fix**: Re-verify live RBAC authority, active SSO employment status, dollar signing limits, and strict **Maker != Checker** (`approver_id != po.created_by && approver_id != revision.created_by`) synchronously inside the database commit transaction; automatically skip self-delegation targets up the reporting chain to Bob's director.

### 4. Noisy-Neighbor Bulk Import Starving Interactive Sign-Offs
- **Trigger**: At 16:50 on quarter-end close, Tenant #42 uploads a `100,000-row` CSV purchase sync that floods the shared API pool and shared Kafka/Temporal task queue.
- **Exact Cascade**: Interactive single-click approvals for all 7,999 other enterprise customers stall behind 100,000 batch jobs for 18 minutes, causing missed revenue recognition cutoffs across the entire customer base.
- **Architectural Fix**: Physically separate `interactive-workflow` API pools and Temporal task queues from `bulk-batch` ingestion queues, and enforce fair-share per-tenant concurrency caps (`max 10 concurrent saga workers per tenant_id`).

## 💡 Tips & Tricks

- **Material vs Non-Material Edits**: Split non-financial collaboration (adding a comment, attaching a vendor tax certificate, tagging a watcher → stored in separate `po_annotations` tables) from **material financial terms** (line-item qty, unit price, currency, vendor bank account, payment terms → spawns `Rev N + 1` and invalidates pending approvals). Voiding a CFO's sign-off because someone fixed a typo in an internal note destroys user trust!
- **Policy Versioning**: Version workflow templates (`approval_policy_v4`) immutably alongside document revisions. When an enterprise admin edits their approval matrix on Wednesday afternoon, in-flight POs either complete under their pinned `policy_v4` snapshot or explicitly migrate—never crash mid-saga due to changed step counts.
- **Accounting Suspense Visibility**: Build a first-class **Unreconciled Posting / GRNI Dashboard** showing any approved revision whose Inventory posting and Invoice posting haven't both settled within `15 minutes`, complete with a one-click idempotent Temporal signal/replay trigger.
- **Fast Inbox Badges**: Never run `COUNT(*)` across multi-terabyte `purchase_orders` tables to render `"My Pending Approvals (7)"`. Query a narrow partial index `CREATE INDEX idx_open_tasks ON approval_tasks (tenant_id, assignee_id, due_at) WHERE status = 'OPEN'` so inbox loads stay `<2 ms` forever.
- **Tamper-Evident SOX Hash Chain**: Chain `approval_decisions` per tenant with `prev_decision_sha256` (`hash(prev_hash + actor_id + po_id + rev_sha256 + timestamp)`) exported nightly to S3 Object Lock so compliance auditors can mathematically prove zero backdated or deleted approvals.

## ⚠️ Edge Cases & Gotchas

- **Parallel Multi-Department Sign-Offs (`Legal + InfoSec + Finance`)**: On a `$300,000` SaaS vendor PO, Legal and InfoSec spend a week reviewing security clauses and approve `Rev 2`, after which Finance negotiates a 10% price discount (`Rev 3`, zero legal text changed). Track scoped section hashes (`commercial_hash` vs `legal_security_hash`) if enterprise policy permits preserving Legal/InfoSec sign-offs on pure price reductions; otherwise explicitly notify all parallel approvers why `Rev 3` requires re-confirmation.
- **Escalation Timer vs Offline Mobile Click Race**: At exactly `24h 00m 00s`, Temporal escalates an unapproved task from Manager A to Director B. Half a second later, Manager A's phone exits airplane mode and replays `REJECT` while Director B clicks `APPROVE`. Guard every `approval_tasks` row with an atomic `assignment_epoch` + `status = 'OPEN'` check so the first commit wins cleanly and the second gets `409 Task Already Decided`.
- **Multi-Currency Threshold Drift**: A PO drafted for `€92,000 EUR` against a `$100,000 USD` VP-approval threshold (`FX = 1.07` → `$98,440` at draft time, routed only to Manager) crosses `$101,200 USD` (`FX = 1.10`) ten days later when the Manager finally clicks Approve! Re-evaluate monetary tier thresholds against the live/pinned corporate FX rate inside the approval commit transaction and auto-add the VP step if the threshold was breached.
- **PgBouncer + PostgreSQL RLS Context Bleed**: Executing session-level `SET app.current_tenant = 'tenant_A'` on a PgBouncer `pool_mode = transaction` backend leaves `'tenant_A'` active after commit—leaking Tenant A's rows to the very next connection if an error handler skips reset! Always use transaction-scoped **`SET LOCAL app.current_tenant = '...'`** inside `BEGIN ... COMMIT` (which PostgreSQL guarantees to clear on commit/rollback).
- **Partial Delivery & Split Invoicing**: Real suppliers often ship `300` laptops this week (`Invoice 1`) and `200` backordered laptops next month (`Invoice 2`) against a single approved `500-unit` `PO Rev 3`. Model downstream fulfillment not as a boolean `is_invoiced`, but as **line-item remaining open quantities** (`approved_qty = 500`, `received_qty = 300`, `invoiced_qty = 300`, `open_to_bill <= received_qty` under 3-way match tolerances).

## 🧠 Spot the Architecture Flaw

An ERP engineering team replaces their legacy monolith with three microservices: **Procurement**, **Warehouse**, and **Billing**. To ensure "no approval ever modifies the wrong quantity," when a manager opens `GET /purchase-orders/992/review` in their browser, the Procurement API starts a PostgreSQL transaction, executes `SELECT * FROM purchase_orders WHERE id = 992 FOR UPDATE`, and streams the JSON to the React frontend—holding that database transaction open across a sticky HTTP/WebSocket session until the manager clicks **Approve** or closes the tab (`average 4 minutes` human reading time). Their PostgreSQL primary has `max_connections = 200`.

At 09:05 AM on Monday, **250 managers** across 8,000 tenants open their morning approval emails simultaneously. Trace the exact failure timeline over the next 30 seconds and explain the proper concurrency pattern.

<details>
<summary>Check your reasoning</summary>

- **The Math**: Holding a pessimistic database transaction (`SELECT ... FOR UPDATE`) across **4 minutes (`240 seconds`)** of human think-time pins 1 full PostgreSQL backend connection per open browser tab! By Little's Law (`L = λ × W`), an arrival rate of less than **1 manager/second** (`0.84 req/s × 240s = 201 concurrent held connections`) completely exhausts `max_connections = 200`! At 09:05 AM when 250 managers open their emails, the first 200 tabs lock **100% of PostgreSQL's connection pool** at ~0% CPU (plus hold long-running MVCC snapshots that block `VACUUM` dead-tuple cleanup!), locking out all 8,000 tenants from logging in, saving drafts, or posting invoices across the entire platform.
- **The Fix**: **Never hold database locks or transactions across network calls or human think-time.** Commit the `GET` read query immediately in `<3 ms`, returning immutable `revision_id` (`ETag`) to the UI. Four minutes later when the manager clicks **Approve**, open a fresh `<5 ms` transaction using **Optimistic Concurrency Control**: `UPDATE purchase_orders SET status = 'APPROVED_LOCKED' WHERE id = 992 AND current_revision_id = $rev_seen_by_manager AND status = 'IN_REVIEW'`. If an editor modified the PO meanwhile, `0 rows` match and the API returns `409 Revision Superseded` with the diff—letting `80` pooled DB connections process `20,000+` approvals/second instead of `0.8` browser tabs/second!

</details>

**Related lesson** · [Indexes and access paths](/architecture/22-indexes-and-access-paths)
