---
title: "Collaborative editing"
description: "Converge after disconnected edits without losing intent."
section: "Design challenges"
tags: ["design challenges", "local operation", "sync log", "merge", "shared view"]
---

# Collaborative editing

### Scenario

Imagine two executive co-authors editing a 40-page merger agreement on a flight. Writer A goes offline over the Atlantic for three hours, inserts three bullet points into Section 4, bolds a key sentence, and fixes typos across twenty paragraphs. Meanwhile, Writer B on office fiber inserts a new clause at the *exact same character offset* in Section 4, deletes an adjacent paragraph, and invites 80 legal reviewers who simultaneously jump into the live document leaving inline comments and live cursors.

When Writer A lands and reconnects to hotel Wi-Fi, both screens must converge to the exact same byte-for-byte document within milliseconds—without overwriting either writer's three hours of offline work, jumbling character letters together (`"hWeolrllod"`), or dropping anchored comments onto the wrong paragraph.

A naive setup debounces keystrokes and sends `PUT /documents/{id}` with the full Markdown/HTML string ("Last-Write-Wins"), or relies on row-level database locks (`SELECT ... FOR UPDATE`). Last-Write-Wins silently destroys three hours of Writer A's offline work the instant they reconnect; pessimistic locks make offline editing impossible and add `100 ms` of network round-trip lag to every single keystroke; and rolling your own ad-hoc character-index Operational Transformation (`insert(pos=42, 'a')`) breaks down into infinite edge-case divergence puzzles the moment three peers edit concurrently offline without a central server serializing every step.

A Principal Architect builds modern offline-capable collaborative editing on **battle-tested sequence CRDTs (Conflict-free Replicated Data Types like Yjs/YATA, Automerge/RGA, or Loro/Fugue), local-first IndexedDB persistence, sticky document-routed stateful sync rooms, separated ephemeral awareness channels, and two-tier WAL + compacted snapshot storage**. Local typing hits `0 ms` memory first; network sync is simply anti-entropy replication between mathematical state vectors that are *proven* to converge regardless of delivery order or duplicate replay.

### Design Challenge Brief

Design a real-time and offline-capable collaborative notes/document system supporting rich text, live cursors, and version history:
- **Concurrency & offline reality**: Two or more writers edit offline for hours (including concurrent inserts at the exact same visible cursor offset and overlapping deletes), while live collaborative rooms scale up to `100` simultaneous active editors/commenters per hot document and `500,000` active concurrent documents globally.
- **Hard constraints**: Local keystroke latency `= 0 ms` (zero network dependency to type); mathematically guaranteed Strong Eventual Consistency across any network reorder/duplication; bounded metadata bloat despite millions of historical keystrokes; non-blocking recovery if a room server crashes.
- **Architectural task**: Sketch the local edit, sync log, room broadcast, and compaction pipeline, identify the owner of operation IDs and snapshots, calculate `O(N²)` room fan-out bandwidth and memory, choose one synchronous dependency to remove from the keystroke broadcast path, and explain how you handle long-offline clients after snapshot compaction and semantic human conflicts.

<details>
<summary>Compare your design</summary>

::request-flow{notes="Give the edit an identity stable across reconnections.|Retain operations since the last shared state.|Use the selected concurrency algorithm to reconcile edits.|Compare replicas after replaying updates in different orders." actions="Append,Combine,Publish,Sync,Merge" fork="2" branch="Other editor" reason="Sync a second device" steps="Local operation/Sync log/Merge/Shared view"}
::

::mask-matrix{title="Offline merge behavior for two disconnected writers" columns="Concurrent insert, Same offset insert, Overlapping delete, Human semantic edit" rows="Sequence CRDT merge,good;Deterministic on every replica,good;Anchor-relative origins win,good;Tombstone wins deterministically,bad;Combined state loses intent|Offline reconnect,good;State-vector delta exchange only,good;Merged in one stable order,good;Byte-for-byte convergence,good;Needs diff highlight plus rollback"}
::

Assign every client session a unique `(client_id, monotonic_lamport_clock)` pair and store every character/span insertion in a proven sequence CRDT (such as **Yjs / Fugue / RGA**) where each item references its immutable causal left/right origin IDs rather than fragile integer string indices, and deletions mark tombstones (`deleted = true`) so concurrent offline inserts relative to a deleted anchor still resolve deterministically! Persist local un-synced CRDT update deltas immediately to browser/mobile **IndexedDB / SQLite** before transmitting over WebSockets. Route all active connections for `doc_id` via consistent hashing to a single stateful **Document Room Actor** (Cloudflare Durable Object or Envoy-routed Rust/Node room pod) that merges binary CRDT updates in RAM, coalesces/rebroadcasts deltas to connected peers, separates unpersisted ephemeral cursor presence from durable document ops, appends an ordered binary WAL to **PostgreSQL / ScyllaDB**, and periodically compacts base snapshots to **S3** while retaining tombstones/update logs across an explicit offline-expiry horizon.

**Dependency removed from critical path** · Remove synchronous S3 full-snapshot serialization (and remove cursor/presence writes completely) from the keystroke broadcast path—live document ops append solely to a fast batched WAL (`50–250 ms` flush) while ephemeral cursor awareness runs pure in-memory without touching any database.

### Reference Architecture Trade-Offs & Design Rationale
- **Write Ownership**: Each Client Device owns its unique random session `client_id`, monotonic logical clock, and local IndexedDB queue; the Single-Owner Room Actor (fenced via `lease_epoch`) owns real-time room fan-out, WAL sequence ordering, and durable `StateVectorAck` emission; Background Compaction Workers own S3 base snapshots and tombstone horizon rollover.
- **Why Sequence CRDTs (`Yjs` / `Loro`) Over Classical Central-Server OT?**: Classical Jupiter/Google-Docs OT requires a central server to assign a strict total order and transform concurrent index offsets step-by-step—which struggles when mobile/laptop users edit rich text offline across thousands of operations and reconnect hours later, or when P2P/edge caches merge out of order. Modern run-length-encoded CRDTs (`yrs` / `Loro`) cut historical CRDT memory overhead down to `< 1.5–3×` raw text size while making multi-hour offline merges mathematically associative, commutative, and idempotent (`A ⊔ B = B ⊔ A`, `A ⊔ A = A`).
- **Why Sticky Stateful Room Actors Over Stateless WebSocket Pods?**: Applying CRDT deltas requires reading and mutating document state. Doing that across stateless pods forces per-keystroke database serialization (`SELECT FOR UPDATE`) and Redis Pub/Sub cross-chatter. Pinning `doc_id` to one Room Actor keeps merge cost at `< 50 microseconds` in local L2 CPU cache and enables `40 ms` `O(N²)` broadcast coalescing.

</details>

### Quick Thought Experiment: When Mathematically Perfect Merge Still Loses User Intent

Suppose two co-founders edit a pricing table offline: `"Enterprise Plan: $1,000/month with 10 seats included."` Co-founder A offline changes `$1,000` to `$2,000` (intending to double price for 10 seats). Co-founder B offline changes `10 seats` to `5 seats` (intending to halve seats at the $1,000 price). When both reconnect, their sequence CRDT converges cleanly on every device with zero data corruption. What does the converged sentence say—and why must your product architecture layer UX recovery on top of CRDT convergence?

<details>
<summary>Check your reasoning</summary>

Every device deterministically converges to: **`"Enterprise Plan: $2,000/month with 5 seats included"`**—accidentally **quadrupling** the effective per-seat price to a combination neither co-founder ever intended!

CRDTs guarantee **Strong Eventual Consistency** (all replicas seeing the same operation set reach the exact same byte-for-byte syntactic state without lost edits or crashes), **not semantic domain agreement**. That is why production collaborative editors always pair CRDTs with **attributed change highlights upon offline reconnect** (`"Merged 2 offline edits in Section 3 — Review Diff"`), **immutable version history checkpoints** (instant rollback/compare), and **anchored inline comments / suggestion mode** for high-stakes edits.

</details>

## Production Topology & Component Wiring

### 1. Local-First Client Engine (CRDT + IndexedDB / SQLite)
Every keystroke mutates the in-memory **Sequence CRDT** (`Yjs` / `Loro` in Rust/Wasm) in `< 0.2 ms`, immediately re-rendering the editor (`ProseMirror` / `Lexical`) and appending the compact binary CRDT delta to local **IndexedDB** (web) or **SQLite** (mobile/desktop).
- **Sync Handshake (`State Vector Exchange`)**: Upon connecting or reconnecting after 3 hours offline, Client A sends its compact **State Vector** (`Map<client_id, highest_seen_clock>`, typically `< 500 bytes`) to the Room Server. Both sides compute the exact missing binary delta (`encodeStateAsUpdate(doc, remoteStateVector)`) and exchange *only* the missing operations—idempotently and regardless of arrival order!

### 2. Consistent-Hash L7 Edge Router (Envoy + Single-Owner Lease Registry)
**Envoy** terminates WebSockets (`wss://`) and authenticates the user + document ACLs (`VIEWER`, `COMMENTER`, `EDITOR`). Envoy routes `doc_id` via an authoritative **Redis/etcd Room Lease Directory** (`room:{doc_id} → {pod_ip, fencing_epoch}` with a 10-second heartbeat lease) so all `100` active collaborators on Document X land on the **exact same Room Worker Pod**, keeping the hot CRDT document loaded once in RAM instead of thrashing distributed database locks across 50 stateless servers.

### 3. Stateful Document Room Worker Fleet (Rust `yrs` / Cloudflare Durable Objects)
Each room actor holds the active CRDT document in memory alongside connected WebSocket subscribers and splits traffic into **two strict channels**:
- **Channel 1 — Durable CRDT Document Ops**: Validates editor permission, applies incoming binary CRDT update to the in-memory room CRDT (`yrs`), batches outbound broadcasts over a **`40 ms` micro-coalescing tick** (`25 Hz`, collapsing 100 peers typing simultaneously into **1** merged binary CRDT delta frame per tick instead of `99` separate frames), and appends the binary delta to the **Durable Update WAL** with `fencing_epoch`.
- **Channel 2 — Ephemeral Awareness (Cursors, Selections, "Alex is typing")**: Broadcasts pure in-memory throttled frames (`max 10 Hz` / `100 ms` coalesced map per room, dropping intermediate cursor moves if a peer's TCP send buffer backs up) with **zero disk or database writes**.

### 4. Two-Tier Durable Persistence (ScyllaDB/PostgreSQL Update WAL + S3 Snapshots)
- **Hot Update Log (WAL)**: Room workers flush coalesced CRDT binary deltas (`doc_id, seq_no, fencing_epoch, binary_blob`) every `50–250 ms` while dirty to **ScyllaDB** (or partitioned **PostgreSQL** via PgBouncer) partitioned by `doc_id`, returning a durable `StateVectorAck` frame to connected clients so clients know which IndexedDB queue items are safely persisted in the cloud.
- **Background Compaction Worker & S3 Cold Snapshots**: Once a document accumulates `500` WAL entries (or 60s after the last editor closes the room), a compaction job merges the base snapshot + WAL deltas into a new versioned binary CRDT snapshot in **Amazon S3** (`s3://docs/{doc_id}/snap_{seq}.ybin`), updates the metadata pointer (`latest_snapshot_seq`), and archives old WAL rows—**while retaining structural CRDT item tombstones inside the snapshot** across a 30-day offline horizon.

| Traffic / State Plane | Persistence Target | Coalescing Cadence | 100-Editor Room Outbound Rate |
| :--- | :--- | :--- | :--- |
| **Naive Unbatched Keystrokes + Cursors** |*(Anti-pattern)* | `0 ms` (per-event `O(N²)`) | `148,500 frames/s` (`13.86 MB/s` / `111 Mbps`!) |
| **Coalesced CRDT Document Edits** | IndexedDB + WAL + S3 | `40 ms` (`25 Hz` merged delta) | `2,500 frames/s` (`1.62 MB/s`) |
| **Coalesced Cursor / Presence Awareness** | Pure RAM (`0` DB writes) | `100 ms` (`10 Hz` room map) | `1,000 frames/s` (`1.80 MB/s`) |
| **Overflow Passive Viewers (`> 100` users)** | Read-Only SSE / CDN Cache | `1,000 ms` (`1 Hz` snapshot delta) | Offloaded from Room Pod (`O(1)` room impact) |

## Technology Choices & Critical Parameters

| Component | Production Choice | Critical Operational Parameters | What Happens at the Limit |
| :--- | :--- | :--- | :--- |
| **Concurrency Model** | Sequence CRDT (`Yjs` / Rust `yrs` or `Loro` Fugue algorithm) over custom OT | Run-length encoded `(client_id, clock)` spans (`1` block for a pasted 5,000-char paragraph, not 5,000 separate structs!); **Peritext** inline formatting marks | Classic server-centric OT (Jupiter/Google Docs style) stalls or explodes in transformation complexity when multiple offline peers diverge across thousands of edits and Rich-Text split/merge formatting tags. |
| **Room Routing & Affinity** | Single-Owner Room Lease (`Redis` `SET NX PX 10000` or Durable Objects) | Lease TTL = `10s`, renew every `3s`; fencing token (`epoch`) passed on every WAL write (`WHERE epoch = :lease_epoch`) | Without a fencing token on WAL/snapshot writes, a network-partitioned "zombie" room pod flushes a stale snapshot overwriting edits accepted by the newly elected room pod! |
| **Fan-Out Coalescing** | Server-Side Micro-Batching (`40 ms` window) + Awareness Throttling (`100 ms`) | Coalesce all peer CRDT ops arriving within `40 ms` into a single merged `yrs` delta; cap live room editors to `100–150` (spill extra viewers to read-only SSE/CDN replica fan-out!) | Immediate `O(N²)` unbatched broadcast in a 200-person all-hands doc (`200 × 199 × 10 Hz` cursor/edit packets = **`398,000 frames/s` for one single document!**) melts the room pod's CPU and client browsers. |
| **Tombstone & GC Policy** | Bounded Offline Horizon (`30 days`) | Retain CRDT tombstones inside active binary snapshots for `30 days`; clients offline `> 30 days` receive a clean fork / branch diff rather than raw tombstone-stripped CRDT merge | Running `gc=true` tombstone stripping on active CRDT snapshots while an offline laptop still holds un-synced edits referencing deleted anchors causes **permanent document corruption or lost offline inserts** on reconnect! |
| **Anchor Positioning** | CRDT Relative Positions (`RelativePosition` tied to item `(client_id, clock)`) | Comments, cursors, and AI suggestions anchor to CRDT item IDs, **never** integer character offsets (`index 412`) | Storing inline comments by integer offset (`char 412..450`) shifts every comment in the bottom 39 pages onto completely wrong sentences the instant someone types a word on page 1! |

## Capacity & Sizing Math

Let's size for **500,000 simultaneously open documents** (`2.2 million` connected WebSocket sessions total), including **hot 100-editor collaborative rooms**:

### 1. The `O(N²)` Hot-Room Fan-Out Math (Before vs After Micro-Coalescing)
- **Naive Unbatched Broadcast (`100` active editors in 1 doc)**:
  - Suppose `100` editors each emit `5` CRDT keystroke ops/s (`120 bytes` each) + `10` cursor awareness moves/s (`80 bytes` each) → inbound = `140 KB/s`.
  - Broadcasting each individual packet immediately to `99` peers produces `100 × 99 × 15 =` **`148,500 WebSocket frames/s`** (`13.86 MB/s` / **`111 Mbps` for ONE single room!**). Ten company-wide notes saturate a `1 Gbps` host NIC!
- **Coalesced Production Broadcast (`40 ms` CRDT tick + `100 ms` Presence tick)**:
  - Every `40 ms` (`25 Hz`), the Room Actor merges the `~20` incoming CRDT keystrokes into **1 run-length-encoded binary delta** (`~650 bytes`) sent to `100` peers = `2,500 frames/s` (`1.62 MB/s`).
  - Every `100 ms` (`10 Hz`), changed cursors collapse into **1 room presence diff** (`~1,800 bytes`) sent to `100` peers = `1,000 frames/s` (`1.80 MB/s`).
  - **Net Improvement**: Frame rate drops **`42×`** (`148,500/s → 3,500/s`) and bandwidth drops **`4×`** (`3.42 MB/s` / `27.4 Mbps` worst-case 100-writer storm). Extra readers beyond `100` automatically join the `1 Hz` read-only viewer tier!

### 2. Global Room Worker RAM & Connection Sizing (`500k` Docs, `2.2M` WebSockets)
- **In-Memory CRDT Footprint**: An average `15 KB` rich-text document with active run-length-encoded CRDT structs + 30-day structural tombstones occupies **`~95 KB` RAM** inside Rust `yrs`.
  - `500,000 active rooms × 95 KB = 47.5 GB` CRDT memory.
- **WebSocket Connection Overhead**: `2,200,000` concurrent TLS WebSockets × `24 KB` (Linux TCP socket buffers + TLS session state + subscriber struct) = **`52.8 GB` connection RAM**.
- **Redis Room Lease Directory**: `500,000` active leases × (`48 B` payload + `74 B` Redis `dictEntry`/jemalloc overhead) = **`61 MB` RAM** (`500k / 3s` heartbeat = `167k ops/s` pipelined across 3 Redis shards at `< 40%` CPU).
- **Provisioned Room Fleet**: `100.3 GB` raw state × `2.5×` burst/GC/AZ-failover headroom → deploy **36 Room Worker Nodes (`8 vCPU, 16 GB RAM` each = `576 GB` fleet RAM across 3 AZs; `~61,000` sockets and `~13,900` rooms per node)**.

### 3. WAL Write IOPS & S3 Cold Snapshot Storage
- **WAL Throughput**: Typically `10%` of open docs (`50,000` rooms) receive active keystrokes in a given second. With `250 ms` dirty-room WAL coalescing (`~0.4 flushes/s` avg across active typists; idle rooms write `0`), total cluster write rate = **`20,000` sequential `400-byte` appends/s** (`8.0 MB/s` → `24 MB/s` replicated across a 6-node NVMe ScyllaDB cluster at `< 12%` load).
- **S3 Snapshot Corpus**: `100 million` stored documents × `35 KB` Zstd-compressed binary CRDT snapshot (`+ ~85 KB` retained milestone versions) = **`12.0 TB` on Amazon S3** (`~$276/month` storage cost).

## Failure Modes: What Happens When You Skip This

### 1. Same-Position Offline Concurrent Insert Interleaving ("Word Salad")
- **Trigger**: Offline Writer A types `"Contract Approved"` at index 10 while Offline Writer B types `"Draft Pending"` at the exact same index 10.
- **Exact Cascade**: Weak character-by-character CRDTs (like naive early LSEQ/Logoot or homegrown fractional-index implementations without origin tree grouping) interleave individual characters by client ID or timestamps, converging all replicas to unreadable gibberish: `"CDornatfrta Pcten Adpipnrgo ved"`!
- **Architectural Fix**: Never invent a custom sequence CRDT. Use **Fugue (`Loro`)** or **YATA (`Yjs`/`yrs`)**, whose maximal non-interleaving tree rules group contiguous left-to-right typing runs from each peer intact (`"Contract ApprovedDraft Pending"`), and handle rich-text bold/italic range overlaps using **Peritext** mark anchors rather than raw HTML tag strings (`<b>...</b>`), which produce invalid unclosed XML trees on concurrent splits.

### 2. Premature Tombstone Garbage Collection → Corrupted Offline Reconnect
- **Trigger**: To shrink file size, an engineer strips all deleted CRDT tombstones whenever a snapshot compacts to S3 every night. Writer A edits a paragraph on Friday night on an airplane, while Writer B deletes the sentence right before it on Saturday (triggering Saturday night's tombstone-stripping compaction). Writer A opens their laptop on Monday morning.
- **Exact Cascade**: Writer A's offline insert specifies `origin_left = Item(client=4, clock=882)`—an item that Saturday's compaction physically erased from the server's CRDT history! Depending on implementation, the merge either panics, drops Writer A's 3-page edit on the floor, or splices the paragraph at index `0` of the document.
- **Architectural Fix**: Keep structural tombstones (`(client_id, clock, length)` metadata—which compresses to just a few bytes per deleted run while purging the deleted *text characters* themselves) inside active CRDT snapshots for a strict **`30-day` offline window**, and stamp a `min_valid_epoch` on the document. If a device reconnects after `> 30 days` offline (`client_base_epoch < doc.min_valid_epoch`), reject silent CRDT merge and save the user's offline copy as a **Recoverable Conflict Branch / Side-by-Side Diff**.

### 3. Convergence ≠ Human Semantic Correctness ("Silent Contradiction")
- **Trigger**: An agreement states: `"Payment of $50,000 is due in 30 days."` Offline Lawyer A changes `$50,000` → `$75,000` (keeping 30 days in mind); Offline Lawyer B changes `30 days` → `15 days` (assuming the price stayed `$50,000`).
- **Exact Cascade**: The CRDT merges both non-overlapping edits cleanly with **zero mathematical conflict** into `"Payment of $75,000 is due in 15 days"`—a legal term neither lawyer ever agreed to!
- **Architectural Fix**: Recognize that CRDTs guarantee *syntactic replica convergence*, not *domain intent*. Persist named **Version Milestones / Author Attribution Spans**, highlight `"3 edits merged from Alex (offline)"` visually upon reconnection with one-click **Review Changes Since Last Visit**, and support explicit human suggestion ("Track Changes") mode for high-stakes approvals.

### 4. Room Pod Crash / Deploy Without Local Client Resend → Lost Recent Typing
- **Trigger**: A Room Worker pod crashes (or scales down) 200 ms after receiving keystrokes over WebSockets, before its batched WAL flush hits ScyllaDB.
- **Exact Cascade**: If clients treated `"written to WebSocket"` as `"durably saved"` and discarded their local IndexedDB queue, the newly spun-up Room Worker loads the last WAL entry from ScyllaDB—and the last 200 ms of everyone's typing vanishes!
- **Architectural Fix**: Clients retain all local edits in IndexedDB until the Room Server returns an explicit **Durable Server State Vector ACK** *after* the WAL commit succeeds. On reconnect to the replacement Room Worker, every connected client automatically runs the **State Vector Handshake**, seamlessly re-uploading any recent ops missing from the server's recovered WAL.

### Divergence Detection, Blast-Radius Containment & Recovery Verification
- **Continuous Convergence Verification**: Every 30 seconds (and on room idle), clients send a 64-bit `XXH3` hash of their rendered document text + current `StateVector` to the Room Actor. If any client matches the server's `StateVector` (`zero` pending ops in flight) yet reports a mismatched content hash, immediately log a `crdt_divergence_critical` alert, snapshot both binary states for engineering replay, and force-reload the diverged client from the authoritative server snapshot before further edits compound corruption.

## 💡 Tips & Tricks

- **Performance**: Enable **Run-Length Encoding (RLE)** in `Yjs` / `Loro`: when a user types `"hello world"` sequentially (or pastes a 20-page document), contiguous monotonically increasing clocks `(client_A, 1..45000)` compress into **one single 24-byte struct** in RAM instead of 45,000 heap objects!
- **Architecture**: Separate **Editors (`<= 100` bidirectional CRDT WebSockets)** from **Passive Viewers (`10,000` read-only attendees)**. When a company-wide memo exceeds 100 concurrent connections, automatically put viewers into a throttled `1-second` read-only SSE/CDN broadcast tier with cursor presence turned off so the core CRDT room never breaks a sweat.
- **Storage**: Purge **deleted character payloads** (`"the secret draft paragraph..."`) during compaction for GDPR/privacy compliance while keeping the tiny structural tombstone IDs `(client_id, start_clock, span_len)`—you reclaim `95%` of deleted text bytes without breaking CRDT causal anchors!
- **Testing**: Fuzz-test your sync layer in CI using **deterministic network chaos**: generate 500 random concurrent rich-text insert/delete/format/split ops across 5 simulated offline peers, deliver them in 100 randomized permutations (with duplicates and mid-stream snapshot compactions), and assert `hash(peer_1) == hash(peer_2) == ... == hash(peer_5)`.
- **Security**: Sign or scope CRDT updates at the Room Server boundary (`read-only` or `comment-only` tokens cannot inject document-body CRDT binary deltas!), because raw peer-to-peer CRDT buffers inherently allow any byte-writer to delete the entire document.

## ⚠️ Edge Cases & Gotchas

- **Cloned `client_id` Across Browser Tabs**: If a user duplicates a browser tab (`Duplicate Tab` or restored `sessionStorage`) and two tabs accidentally reuse the exact same CRDT `client_id` while typing concurrently, they generate two *different* operations with the **exact same `(client_id, clock)` unique primary key**—permanently corrupting the CRDT across every peer! Always generate a fresh cryptographically random `53/64-bit client_id` per in-memory `Doc` instance on boot, never persisted across copied tab storage.
- **Move Operations in Trees (Outliners / Kanban / Folder Hierarchies)**: Sequence CRDTs handle linear text cleanly, but moving tree nodes concurrently (`Peer A moves Section 2 inside Section 5` while `Peer B moves Section 5 inside Section 2`) creates a **detached cycle (`2 ↔ 5`)** that disappears from the document root! Use a **Move-Tree CRDT** (Kleppmann's undo-redo total-order tree move log, as implemented in `Loro`'s movable tree) whenever users can reparent blocks or folders.
- **Undo/Redo Undoing Your Teammate's Typing**: Calling a naive linear document stack `Ctrl+Z` rolls back edits made 2 seconds ago by *another person* at the bottom of the doc! Always use a **CRDT Local UndoManager** scoped strictly to the local user's tracked `origin` / `client_id` transaction set.
- **Rich-Text Split Block Duplicating Heading IDs**: Pressing `Enter` in the middle of a heading (`# Quarterly Plan`) splits one block node into two blocks. If two offline users split or format the same block concurrently with naive map keys, duplicate block UUIDs collide; model block boundaries as split-markers or distinct CRDT list elements with Peritext attribute ranges.
- **Unbounded History Growth on Automated Bots**: An integration script overwriting an entire status table via `"delete all + insert all"` every minute for a month accumulates `43,200` full-table tombstone generations (`150+ MB` CRDT blob that freezes mobile Safari for 8 seconds on open!). Compute minimal diff patches (`diff-match-patch` → targeted CRDT edits) on API/bot imports and roll over archival epochs periodically.
- **UTF-16 vs UTF-8 Offset Mismatch Across Native & Web Clients**: JavaScript strings index by **UTF-16 code units** (an emoji like `🚀` has `.length === 2`), whereas Rust (`yrs` / `Loro`) and Swift can index by **UTF-8 bytes** (`4 bytes`) or Unicode scalar values (`1 char`). Mixing raw offset encodings without explicitly configuring UTF-16 or Unicode code-point indexing across every platform SDK slices surrogate pairs in half (`\uD83D`) and crashes mobile editors immediately!

### Collaborative Sync SLO & Operational Guardrails

| Operational Signal | Healthy Production Target | Mitigation / Action Threshold |
| :--- | :--- | :--- |
| **Local Keystroke-to-Paint Latency** | `< 2 ms` (`0` network wait) | Alert if CRDT doc blob `> 25 MB` slows Wasm apply `> 16 ms` |
| **Online Peer-to-Peer Sync Latency** | `p95 < 120 ms` (`40 ms` coalesce + RTT) | Spill viewers `> 100` to `1 Hz` read-only SSE tier |
| **WAL Flush-to-Ack Durability** | `p99 < 250 ms` | Block clean tab-close indicator until `StateVectorAck` matches |
| **Replica Content-Hash Parity** | `100.000%` match at equal `StateVector` | Page immediately on any `crdt_divergence_critical` event |

## 🧠 Spot the Architecture Flaw

A startup builds a collaborative wiki using **Yjs** with **12 stateless Node.js API pods** behind a **round-robin** ALB (no sticky routing, no single-owner room actor):
- Every client WebSocket message (`update` or cursor move) lands on whichever pod holds that user's socket.
- On every incoming keystroke update, the pod executes inside a PostgreSQL transaction: `SELECT snapshot_blob FROM docs WHERE id = $1 FOR UPDATE`, merges the Yjs update into `snapshot_blob` (`1.2 MB` for a busy team doc with 6 months of history), runs `Y.encodeStateAsUpdate()` with **`gc = true` tombstone stripping**, writes `UPDATE docs SET snapshot_blob = $2 WHERE id = $1`, and publishes the update over Redis Pub/Sub to the other 11 pods.
- During a Monday product planning meeting, **60 PMs** open the roadmap doc simultaneously (typing + moving cursors at 15 Hz), while the VP of Product reconnects from an airport after editing offline for 4 hours.

Identify **four catastrophic failures** in this architecture and how to fix each.

<details>
<summary>Check your reasoning</summary>

1. **Per-Keystroke `1.2 MB` `SELECT ... FOR UPDATE` Row Lock Serialization**: Routing 60 collaborators across 12 stateless pods and reading/deserializing/rewriting a `1.2 MB` binary blob under a Postgres exclusive row lock on *every single keystroke* (`60 × 4 ops/s = 240× 1.2 MB = 288 MB/s` single-row read+write WAL churn!) stalls Postgres within seconds, spiking keystroke sync lag to 30+ seconds and exhausting DB connections. **Fix**: Route all connections for `doc_id` via consistent hashing/room lease to **one stateful Room Actor** holding the CRDT in RAM, appending tiny `400-byte` coalesced binary deltas to an append-only WAL table, and compacting full snapshots asynchronously to S3 in the background.
2. **Unthrottled Cursor Traffic Hitting Redis/Server Broadcast (`O(N²)` Storm)**: Mixing `15 Hz` cursor moves across 60 users (`60 × 59 × 15 = 53,100 messages/s` for one doc) across Redis Pub/Sub and 12 Node.js pods saturates single-threaded Node event loops. **Fix**: Keep ephemeral awareness strictly in-memory inside the single Room Actor, separated from durable storage, and coalesce broadcasts at `10 Hz` (`100 ms` ticks).
3. **`gc = true` Tombstone Stripping Destroys the VP's 4-Hour Offline Edits**: Stripping deleted CRDT tombstones live while the VP has un-synced offline insertions anchored to items deleted during Monday morning's meeting causes missing-origin corruption or dropped edits the instant the VP reconnects at the airport. **Fix**: Retain structural CRDT tombstones across a explicit **30-day offline window** (purging only deleted character payloads if needed, never item ID spans within the window).
4. **No Fencing Token / Split-Pod State Drift**: Without single-owner lease fencing (`epoch`), slow pods or reconnect flaps cause redundant full-state deserializations and pub/sub ordering races. **Fix**: Enforce a single-owner room lease with monotonic `epoch` fencing on WAL/snapshot commits + idempotent CRDT state-vector handshakes.

</details>

**Related lesson** · [Replication vs clustering](/architecture/23-replication-vs-clustering)
