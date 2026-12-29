---
title: "Dropbox and sync engine migration"
description: "Preserve user changes across offline edits and upgrades."
section: "Case studies"
tags: ["case studies", "filesystem change", "local journal", "remote revision", "reconciliation"]
---

# Dropbox and sync engine migration

Building a basic cloud file uploader takes an afternoon; building a local-first bidirectional sync engine that runs seamlessly across macOS APFS, Windows NTFS, and Linux ext4 without ever losing a paragraph of a novelist's manuscript or corrupting a studio's 40 GB video project is one of the thorniest state-machine challenges in production infrastructure.

Picture what happens during a routine 8-hour flight while a laptop sits completely offline:
- Alice renames folder `Q4-Drafts` to `Q4-Approved`, moves `forecast.xlsx` inside it, edits three tabs, and creates a brand-new folder named `Q4-Drafts` at the old path.
- Meanwhile in Tokyo, Bob edits `forecast.xlsx` in the original shared folder and renames `forecast.xlsx` to `forecast-final.xlsx`.
- When Alice opens her laptop on spotty hotel Wi-Fi, her upload drops TCP connectivity at block 17 of 250—and right then, the desktop auto-updater upgrades her sync daemon to a brand-new binary release.

Dropbox's original Python sync engine served hundreds of millions of users, yet over years of edge-case patches its data model tightly intertwined mutable filesystem paths with synchronization state—making combinatorial rename, move, case-folding, and offline-edit interleavings extraordinarily hard to verify exhaustively. Worse still, migrating a live client sync engine carries asymmetric blast radius: a bug in a web API returns a temporary `HTTP 500` that clears on rollback, whereas a bug in a desktop sync engine can **recursively delete or overwrite a customer's local hard drive and replicate that destruction across every linked device in seconds**.

A Principal Architect designs bidirectional file sync—exemplified by Dropbox's **Nucleus** rewrite in Rust—around **immutable server file identities decoupled from mutable paths, a three-tree causal merge journal (`Remote`, `Base`, `Local`), content-addressed 4 MB block storage, atomic local staging swaps, and deterministic randomized state-machine simulation** verified via shadow replay before migrating production users.

[Read the published Dropbox engineering account](https://dropbox.tech/infrastructure/rewriting-the-heart-of-our-sync-engine)

### Quick Thought Experiment

Suppose a 1 GB uncompressed log archive is split into 250 fixed-offset 4 MB blocks (`Block 0` = bytes `0..4MB`, `Block 1` = bytes `4MB..8MB`, and so on). If a user inserts **one single newline byte** at the very top of the file (byte offset `0`), how many of the 250 blocks change their SHA-256 hash?

<details>
<summary>Check your reasoning</summary>

**All 250 blocks change!** Shifting every subsequent byte right by 1 offset shifts every fixed 4 MB boundary across the entire 1 GB file, forcing a naive fixed-block uploader to re-transmit 100% of the 1 GB file for a 1-byte prepended edit. In-place overwrites (such as database pages or video headers) only dirty 1 fixed block (`4 MB`), whereas insertion-heavy workloads require either intra-block rolling-checksum delta compression (`rsync`-style diffs against parent blocks) or **Content-Defined Chunking (CDC)** using rolling hashes (Rabin or FastCDC) so chunk boundaries shift naturally with inserted bytes and leave the remaining 249 chunks identical.

</details>

::request-flow{notes="Recognize a file by stable identity across renames.|Record changes while the device is disconnected.|Find the most recent common version before reconciling edits.|Preserve both conflicting edits when automatic merge is unsafe." actions="Record,Compare,Merge,Preserve" fork="2" branch="Conflict copy" reason="Preserve divergent edits" steps="Filesystem change/Local journal/Remote revision/Reconciliation"}
::

::mask-matrix{title="Ch79 per-workload upload behavior on the 1-byte edit" columns="SHA-256 hash, Upload bytes, Bandwidth spent" rows="Fixed 4 MB blocks,bad;all 250 chunks shift and resend|In-place overwrite,good;only the edited chunk resends|Rolling delta diff,good;small intra-block diff resends|CDC (Rabin or FastCDC),good;249 of 250 chunks reused"}
::

## Production Topology & Component Wiring

### 1. Kernel Filesystem Watcher & Asynchronous Block Hasher
**Path**: OS Kernel (`FSEvents` / `ReadDirectoryChangesW` / `inotify`) → Rust Local Subtree Scanner & Worker Pool.

- Operating-system file-watcher ring buffers are inherently **lossy**—when a developer runs `git checkout` or extracts a 10,000-file archive, the kernel drops intermediate events and emits a coarse `"MustScanSubDirs"` overflow flag.
- Therefore, the client never trusts watcher events as an exact edit log; it treats them strictly as **dirty-subtree hints**, crawls affected directories inspecting `(inode / FileID, mtime, byte_size, extended_attributes)`, and dispatches background I/O threads to compute 4 MB block SHA-256 digests without blocking the single-threaded planner loop.

### 2. Three-Tree Embedded SQLite State Journal
**Path**: Local Crash-Safe SQLite WAL Database (`Remote Tree`, `Synced Base Tree`, `Local Working Tree`).

- Nucleus persists three distinct directory trees indexed by permanent server-assigned `file_id` rather than fragile string paths:
  - **Remote Tree**: Latest authoritative cloud namespace state fetched from the server's monotonic journal cursor.
  - **Synced Base Tree**: Exact last-known common ancestor revision (`rev`) where local disk and cloud agreed.
  - **Local Tree**: Current observed files and folders on the user's physical volume.
- Diffing `Local vs. Base` alongside `Remote vs. Base` transforms chaotic offline edits into a pure **three-way tree merge**—cleanly distinguishing *"Alice renamed `file_id = 99` offline while Bob edited `file_id = 99`'s bytes remotely"* from unrelated deletions and recreations.

### 3. Long-Poll Notification Edge & Metadata Control Plane
**Path**: Desktop Client → Envoy Edge → Notification Fleet → Metadata API → Sharded MySQL / Edgestore.

- Idle desktop clients hold open lightweight TLS long-poll HTTP connections (`60–90s` keepalive window) to stateless Notification gateways—avoiding blind polling storms across 50+ million online laptops.
- The instant any device commits a mutation to `namespace_id`, the Notification tier wakes subscribed clients, which call `list_folder/continue` with their local `journal_cursor` to pull compact metadata deltas (`file_id`, `parent_file_id`, `filename`, monotonic `rev`, and ordered 32-byte block SHA-256 lists). Metadata servers never touch raw file bytes.

### 4. Content-Addressed Block Storage Tier
**Path**: Desktop Client → Stateless Block API Servers → Multi-AZ Erasure-Coded Storage (Magic Pocket / S3).

- Before uploading file bytes, the client submits its candidate list of 4 MB block SHA-256 hashes to `need_blocks`; the server checks authorized namespace block indexes and requests **only missing hashes**.
- Missing blocks stream directly to stateless Block Servers, which recompute and verify the SHA-256 digest in memory before committing erasure-coded stripes across storage zones and returning cryptographic upload tokens.

### 5. Optimistic CAS Metadata Commit & Atomic `.cache` Staging Swaps
**Path**: Metadata CAS Transaction (Cloud) & Hidden `.dropbox.cache` Same-Volume Rename (Client).

- To commit an upload, the client sends `(file_id, expected_parent_rev, new_block_hashes)` to the Metadata API. Using optimistic Compare-And-Swap (`WHERE file_id = ? AND rev = expected_parent_rev`) on the MySQL primary, the commit succeeds **only if** no teammate updated that file since `expected_parent_rev`.
- If `rev` already advanced remotely, the server rejects the commit without overwriting anything, prompting the client to pull the remote revision and preserve **both** edits locally by creating `"forecast (Alice's conflicted copy 2026-12-27).xlsx"`—guaranteeing zero silent data loss.
- For downloads, incoming blocks assemble inside a hidden `.dropbox.cache` staging directory on the **exact same filesystem mount**, verify every block's SHA-256 checksum, re-verify right before replacement that the working file still matches `Synced Base` (so a last-millisecond local user edit is never clobbered!), and execute an atomic POSIX `rename()` inode swap coordinated with the SQLite journal.

## Technology Choices & Critical Parameters

| Subsystem / Role | Production Technology | Alternatives Considered | Critical Operational Parameters & Limits |
| :--- | :--- | :--- | :--- |
| **Core Sync Reconciler** | **Rust Single-Threaded Deterministic State Machine (Nucleus)** | Multi-threaded shared-mutex Python or C++ | Zero mutex locks inside planning code; deterministic simulation harness (**Trinity**) runs millions of randomized crash, rename, and network-drop fuzz seeds per day using virtualized clocks and filesystems. |
| **Local Journal Database** | **Embedded SQLite (`journal_mode = WAL`, `synchronous = FULL/NORMAL`)** | Flat JSON state files, LevelDB | `wal_autocheckpoint = 1000` pages; atomic multi-tree transactions survive abrupt power loss without corrupting `Synced Base Tree` revision pointers. |
| **Block Chunking & Hashing** | **4 MB Content-Addressed SHA-256 Blocks + Rolling Delta Diffs** | Monolithic whole-file PUTs, tiny 4 KB chunks | `4 MB` block granularity keeps metadata compact (`250 hashes = 8 KB` per 1 GB file); 4 KB chunks would inflate metadata storage `1,000×` to `250,000` hashes per 1 GB video! |
| **Cloud Metadata Concurrency** | **Sharded MySQL / Edgestore with Optimistic CAS (`expected_rev`)** | Pessimistic distributed file locks, wall-clock Last-Write-Wins | Pessimistic locks wedge folders when a laptop stays offline for 10 days; wall-clock LWW silently destroys newer edits whenever a client clock drifts. CAS `expected_rev` is 100% clock-free. |
| **Migration Rollout Safety** | **Shadow Planner Replay + Ringed Canary Telemetry Gates** | Big-bang client binary auto-update | Runs new Rust planner in read-only shadow mode alongside legacy sync on live trees; auto-aborts migration if invariant checks or SQLite integrity checks diverge. |

## Capacity & Sizing Math

Let's size the cloud and client sync infrastructure for **50 million concurrently online desktop clients**, **100 billion stored files**, and **2.5 million active writers** (`5%` of online fleet) saving edits during peak business hours:

| Infrastructure Tier | Sizing Formula | Calculated Demand | Provisioned Fleet & Safety Margin |
| :--- | :--- | :--- | :--- |
| **1 GB Localized File Edit** | `1,000 MB / 4 MB = 250` blocks (`8 KB` hash list) | `1 × 4 MB` dirty block uploaded | **99.6% WAN & storage write reduction** (`996 MB` skipped) |
| **Long-Poll Notification Edge** | `50,000,000 sockets × 18 KB RAM/conn` | `900 GB` RAM, `200` hosts at `250k/host` | **260 Gateway VMs (`32 GB RAM`)** across 3 AZs (`1.3×` failover) |
| **Metadata Commit Shards** | `2.5M writers × 12/hr = 8,333 TPS` (`3×` peak = `25k TPS`) | `25,000 write TPS` + `125,000 read QPS` | **64 MySQL / Edgestore Shards** (`~390 write TPS/shard`) |
| **Stateless Block Ingestion** | `25,000 commits/s × 1.8 MB` post-dedup blocks | `45 GB/s` (`360 Gbps`), `150` base nodes | **210 Block Servers (`16 vCPU, 25 Gbps`)** streaming erasure stripes |

1. **Block Granularity & WAN Delta Bandwidth Savings**
   - A `1,000 MB` (`1 GB` decimal) database or video project splits into `1,000 MB / 4 MB = 250` blocks requiring just `250 × 32 B = 8 KB` of SHA-256 hash-list metadata.
   - Modifying bytes inside 1 block dirties only `1 × 4 MB` block (`0.4%` of the file), sparing `996 MB` of upstream WAN bandwidth and cloud storage write amplification (**99.6% bandwidth savings**, and even higher when combined with intra-block rolling-checksum delta compression).

2. **50-Million-Client Long-Poll Notification Fleet**
   - Holding `50,000,000` idle persistent TLS connections open inside an epoll-driven Rust/Go gateway tuned to `~18 KB` RAM per socket (TLS session context, kernel socket buffers, namespace subscription entry) requires `50,000,000 × 18 KB = 900 GB` aggregate RAM.
   - Packing **250,000 concurrent sockets per host** (`32 GB RAM` VMs binding multiple virtual IPs to avoid 64k ephemeral port limits) requires `50,000,000 / 250,000 = 200` baseline hosts.
   - Provisioning **260 Notification Gateway VMs** across 3 AZs (`1.3×` failover headroom) replaces a catastrophic `50M / 10s = 5,000,000 RPS` blind polling storm with quiet sub-second push wakeups!

3. **Metadata Commit TPS & Database Sharding**
   - `2,500,000` active writers averaging `12 file saves per hour` generate `30,000,000 commits / 3,600 s = 8,333 commits/s` baseline, surging `3×` at top-of-hour collaboration spikes to **25,000 metadata writes/s** and **125,000 delta-cursor reads/s** across shared team workspaces.
   - Partitioning namespace metadata across **64 MySQL / Edgestore Shards** places only `~390 write TPS` on each shard primary and `~1,950 read QPS` across in-AZ read replicas—well inside low-latency NVMe InnoDB budgets.

4. **Block Server Ingress Compute & Network Throughput**
   - If each commit averages `1.8 MB` of net-new compressed post-deduplication block data, peak Block Server ingress reaches `25,000 commits/s × 1.8 MB = 45 GB/s` (**360 Gbps**).
   - One 16-vCPU stateless Block Server verifies SHA-256 checksums, applies compression/encryption, and streams `300 MB/s` (`45,000 MB/s / 300 MB/s = 150` baseline hosts), provisioned at **210 Block Servers** (`25 Gbps` NICs) writing erasure-coded stripes directly to multi-AZ object storage.

## Failure Modes: What Happens When You Skip This

### 1. Cross-OS Case-Sensitivity Ping-Pong Destruction (`Makefile` vs. `makefile`)
- **Trigger**: A Linux engineer commits both `Makefile` and `makefile` inside a shared project folder (completely valid on case-sensitive `ext4`), and a teammate's macOS laptop running default case-insensitive APFS syncs the folder.
- **Exact Cascade**: A naive sync client writes `Makefile`, then writes `makefile` onto the **exact same case-folded APFS inode** (clobbering `Makefile`'s bytes!), immediately detects via `FSEvents` that `Makefile` on disk no longer matches `Makefile`'s `Synced Base` hash, and uploads the overwritten bytes back over `Makefile`—entering an infinite automated edit war that destroys one of the files across the whole company.
- **Architectural Fix**: Encode host filesystem semantics explicitly inside the Rust planner (`case_insensitive`, Windows reserved device names like `CON`/`AUX`, trailing dots). Detect case-folding collisions in the tree diff *before* touching local disk, materialize one entry while holding the colliding sibling in explicit conflict/selective-sync state, and surface a clear UI resolution prompt.

### 2. In-Place Download Truncation Promoted as a New User Edit
- **Trigger**: Instead of staging downloads inside `.dropbox.cache`, a sync daemon opens `/Users/sam/Dropbox/contract.pdf` directly with `O_TRUNC` to write 10 incoming blocks, and the laptop battery dies at block 4.
- **Exact Cascade**: Upon reboot—especially across a crash recovery or binary upgrade—a corrupted 16 MB half-file sits at `/Users/sam/Dropbox/contract.pdf` carrying a fresh local `mtime`. A naive scanner mistakes that fresh `mtime` and changed hash for a *brand-new offline edit by Sam* and uploads the truncated file to the server, overwriting the valid 40 MB remote contract!
- **Architectural Fix**: Stream and SHA-256-verify 100% of blocks inside an excluded `.dropbox.cache` staging directory on the **same disk volume**, verify immediately before atomic `rename()` that the live working file's `(inode, mtime, size)` still matches `Synced Base`, and commit the SQLite journal entry atomically.

### 3. 10,000-Employee Shared-Folder Sync Stampede
- **Trigger**: An executive saves a `60 MB` company-wide presentation inside an all-hands shared namespace mounted on `10,000` employee laptops sitting on the corporate office network.
- **Exact Cascade**: The Notification tier wakes all `10,000` long-poll sockets inside the same millisecond; all `10,000` clients instantly query the single MySQL shard owning `namespace_id` and download `10,000 × 60 MB = 600 GB` of identical blocks over the office WAN gateway in two seconds—saturating both the metadata shard and corporate internet uplinks.
- **Architectural Fix**: Apply server-dictated **fan-out jitter delays** to notification wakeups (`backoff_ms` scaled with active namespace subscriber count), cache immutable content-addressed `SHA-256` blocks at regional CDN PoPs, and enable encrypted **LAN Sync** peer discovery so the first laptop pulls over WAN while nearby office peers fetch SHA-256-verified blocks across the gigabit local LAN.

### 4. Dirty-Queue Client Engine Upgrade Amnesia
- **Trigger**: A user modifies 35 files offline on Sync Engine v1, joins airport Wi-Fi, and the auto-updater swaps the binary to Sync Engine v2 (new SQLite schema) and initializes v2's database from the current server snapshot before v1 flushed its 35 offline edits.
- **Exact Cascade**: Because v2 lost v1's local `Synced Base Tree` ancestor baseline, v2 cannot tell whether differences between local disk and cloud are unuploaded local edits or unpulled remote edits—either spamming 35 conflicted copies or overwriting offline work.
- **Architectural Fix**: Gate engine cutover on a **clean quiescent local journal** (`Local == Base`), or run an atomic transactional SQLite state migration verified by pre- and post-cutover tree checksums with instant automatic fallback to v1 on mismatch.

## 💡 Tips & Tricks

- **Deterministic Simulation**: Architect your sync planner as a **pure deterministic state machine** with zero direct syscalls, wall clocks, or sockets inside reconciliation code. Feeding millions of randomized simulated offline edits, renames, power losses, and network partitions into a seeded CI simulator uncovers 1-in-10-million race conditions months before production rollout.
- **Security**: Never allow **global cross-account client-side hash-only deduplication** (`"I possess block SHA-256 = X, link it to my file without uploading"`). If your server accepts a bare 32-byte digest as proof of ownership across accounts, an attacker who obtains a leaked SHA-256 hash of a confidential payroll PDF can link and download the file without ever having the plaintext! Scope `need_blocks` skips strictly to the user's authorized namespaces or require cryptographic Proof-of-Ownership challenges.
- **Disk Footprint**: Pair your sync engine with OS **Virtual Filesystem Dehydrated Placeholders** (macOS `FileProvider`, Windows `CfApi` Cloud Files) so a 10 TB shared company drive mounts instantly using megabytes of metadata on a 256 GB laptop, hydrating 4 MB blocks transparently on kernel `open()` / `read()` callbacks.
- **Operations**: Page on **Non-Converging Client Sync Loops** (clients running `> 5` reconciliation cycles on the same `file_id` without reaching `Local == Base == Remote`). Sync bugs rarely throw HTTP 500s—they silently spin laptop fans at 100% CPU and burn server RPS in `200 OK` ping-pong loops.
- **Bandwidth**: Apply a brief **write-settling debounce (`250–500 ms` of quiet mtime/handle activity)** before hashing actively mutating build outputs or video renders so you don't burn CPU and bandwidth uploading transient half-written compiler artifacts.
- **Migration Rollbacks**: Version your local SQLite journal schema with forward-compatible shadow tables or retain a frozen pre-upgrade backup (`state_v1.sqlite.bak`) for 7 days after migrating a desktop client, guaranteeing a clean 1-click binary downgrade if a rare OS filesystem driver incompatibility emerges in the field.

### Three-Way Merge Decision Matrix (`Base` vs. `Local` vs. `Remote`)

| `Local` vs. `Base` | `Remote` vs. `Base` | Deterministic Reconciler Action | User-Visible Outcome |
| :--- | :--- | :--- | :--- |
| **Unchanged (`rev 10`)** | **Modified (`rev 11`)** | Stage missing 4 MB blocks in `.dropbox.cache`, verify SHA-256, atomic `rename()` swap + advance `Base` to `11` | Seamless silent fast-forward download |
| **Modified bytes** | **Unchanged (`rev 10`)** | Upload missing blocks, CAS commit `(expected_rev = 10 → 11)`, advance `Base` to `11` | Clean fast-forward cloud publish |
| **Renamed `A.md → B.md`** | **Modified bytes (`rev 11`)** | Match via stable `file_id`, download `rev 11` bytes into local path `B.md`, commit rename CAS (`11 → 12`) | Both rename and teammate's content edit converge cleanly! |
| **Modified bytes** | **Modified bytes (`rev 11`)** | CAS commit rejected; move local file to `" (Conflicted copy)"`, download `rev 11` to canonical path, upload conflict sibling | **Zero bytes lost**; both divergent edits preserved side-by-side |

## ⚠️ Edge Cases & Gotchas

- **Unicode NFC vs. NFD Filename Split-Brain (`café.docx`)**: macOS filesystem APIs decompose accented characters into UTF-8 NFD (`e` + combining acute accent `U+0301`), while Windows and Linux store precomposed UTF-8 NFC (`é` `U+00E9`). Without canonical Unicode normalization inside your virtual path layer, `"café.docx"` triggers endless phantom delete-and-recreate cycles every time it crosses between Mac and Windows.
- **Atomic "Safe-Save" Editor Inode Replacement (Word, Xcode, Vim)**: Desktop editors rarely overwrite files in place—they write a new temp file (`.~budget.xlsx` with fresh `inode = 9921`), delete the original (`inode = 4410`), and rename `9921` onto `budget.xlsx` within milliseconds. Tracking files purely by `inode` without coalescing same-path atomic swaps inside the scan batch misclassifies every `Cmd+S` save as *"user deleted the file (breaking shared URL links and version history!) and created an unrelated brand-new file."*
- **Extended Attributes (`xattrs`) & Finder Tag Preservation**: Creative workflows store macOS color tags, resource forks, and custom metadata in filesystem extended attributes (`com.apple.FinderInfo`). Stripping `xattrs` during `.dropbox.cache` staging or cross-platform Windows round-trips silently corrupts creative asset pipelines; serialize known portable `xattrs` alongside block-list metadata and ignore OS-ephemeral quarantine flags (`com.apple.quarantine`).
- **Selective Sync Uncheck vs. Permanent Team Deletion**: New hires running out of laptop SSD space routinely drag a 200 GB shared company folder into the OS Trash thinking they are only freeing local disk space! Distinguish local **Selective Sync Dehydration** (unmounting a folder locally via settings without deleting cloud `file_id`s) from destructive recursive workspace deletion, and trigger a high-friction server confirmation hold whenever one client attempts to unlink `> 1,000` shared team files in a single batch.

### Shadow Migration Rollout Rings (Legacy Engine → Rust Nucleus)

| Rollout Ring | Population Share | Engine Mode | Automated Rollback Trigger |
| :--- | :--- | :--- | :--- |
| **Ring 0 — Deterministic Sim** | `0%` live (`10M+` synthetic CI seeds/day) | Virtualized clock + fault-injecting FS | Any tree divergence or non-termination after network heal |
| **Ring 1 — Passive Shadow** | `5%` internal & opt-in desktops | Legacy engine writes disk; Nucleus plans in shadow RAM | `> 0.001%` mismatch between Nucleus plan and committed state |
| **Ring 2 — Quiescent Cutover** | `1% → 25% → 100%` clean queues (`Local == Base`) | Nucleus active; frozen v1 SQLite backup retained 7 days | Stuck dirty queue `> 10` cycles or SQLite integrity fault |
- **Concurrent Offline Folder Move Cycles (`Move A → B/A` vs. `Move B → A/B`)**: Offline on a train, Alice moves folder `A` inside `B`, while Bob moves folder `B` inside `A` in the cloud. Each single parent update (`A.parent = B` and `B.parent = A`) looks locally legal, yet combining both forms a **closed parent ring detached from root `/`**—making the entire subtree vanish from every user's UI while still billing storage quota! Always lock ancestor chains and validate root-reachability cycle-freedom inside the server's directory-move transaction.
- **Cross-Partition Staging Mounts Breaking Atomic `rename()`**: Placing `.dropbox.cache` in `/tmp` when the user's synced folder lives on an external SSD `/Volumes/Media/Dropbox` causes POSIX `rename()` to fail with `EXDEV (Cross-device link)`, degrading atomic replacement into a non-atomic byte copy vulnerable to mid-copy power loss. Always place the hidden staging cache inside the root of the synced volume itself.
- **Windows Mandatory Exclusive File Locks (`ERROR_SHARING_VIOLATION`)**: Unlike POSIX (`macOS`/`Linux`) where `rename()` can atomically replace an open file's directory entry while Excel reads the old inode, Windows NTFS forbids replacing or unlinking a file held open by Microsoft Office or Adobe Premiere! The Rust sync engine must treat `ERROR_SHARING_VIOLATION` as a non-fatal deferred-apply state in its local journal, keep staged blocks warm in `.dropbox.cache`, and complete the swap automatically the moment the user closes the application handle.
- **Symlink Traversal & Recursive Junction Loops**: Syncing raw symbolic links or Windows NTFS directory junctions naively can follow a symlink pointing to `/` or `C:\Users\alex\ssh_keys` (exfiltrating private system keys to a shared cloud folder!) or enter infinite directory cycles. Never traverse outside the workspace root unconsciously—either store intra-tree relative symlinks strictly as link metadata or block external symlink targets explicitly.

## 🧠 Spot the Architecture Flaw

A startup builds a cross-platform cloud folder sync tool without server-assigned `file_id`s or a local `Synced Base Tree`. Their cloud database identifies files strictly by normalized path (`/Specs/Architecture.md`) and stores a `client_modified_ms` timestamp reported by the saving laptop. Conflict resolution uses **Last-Write-Wins (LWW)**: whenever `incoming.client_modified_ms > server.client_modified_ms`, the server overwrites the file.

At `09:00:00` real UTC, Engineer A's laptop—whose system clock sits **5 minutes fast (`09:05:00`)** due to disabled NTP—fixes a one-word spelling error in `/Specs/Architecture.md` while offline on a plane. At `09:02:00` real UTC, Engineer B spends two minutes adding a critical security section to `/Specs/Architecture.md` online (stamped `09:04:00` accurate UTC) and then renames `/Specs` to `/Approved-Specs`. At `10:30:00` UTC, Engineer A lands and joins airport Wi-Fi. Trace the **two exact data-integrity failures** that hit the team.

<details>
<summary>Check your reasoning</summary>

**Two Severe Sync Data Corruptions**:
1. **Wall-Clock LWW Silently Destroys Newer Work**: Even without a folder rename, trusting client wall-clock LWW (`09:05:00 > 09:04:00`) judges Engineer A's earlier offline typo edit as "newer" than Engineer B's subsequent 2-minute security rewrite—**silently overwriting and deleting Engineer B's work with zero conflicted copy**, despite Engineer A never having seen Engineer B's revision! Physical wall clocks cannot establish causal ordering across distributed offline nodes.
2. **Path-Keyed Identity Resurrects Zombie Folder Clones Across Renames**: Because files are keyed by `/Specs/Architecture.md` instead of an immutable `file_id` + `Synced Base Tree`, when Engineer A reconnects after Engineer B renamed `/Specs` → `/Approved-Specs`, Engineer A's client sees no `/Specs/Architecture.md` remotely (and no `file_id` mapping it to `/Approved-Specs/Architecture.md`), re-uploading `/Specs/Architecture.md` as a resurrected zombie folder alongside `/Approved-Specs/Architecture.md` and splitting the team onto two divergent documents!

**The Principal Fix**: Assign every file and folder a permanent server-minted `file_id`, track monotonic server revision integers (`rev`) plus a local `Synced Base Tree` in SQLite, enforce clock-free optimistic Compare-And-Swap (`expected_rev == current_server_rev`) on every commit, follow `file_id` across parent/name moves, and whenever both `Local != Base` and `Remote != Base`, preserve **both** edits via an explicit conflicted copy.

</details>

**Related lesson** · [Schema migration without downtime](/architecture/53-schema-migration-without-downtime)
