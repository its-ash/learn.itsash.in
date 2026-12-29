---
title: "Real-time chat"
description: "Deliver one conversation consistently to multiple devices."
section: "Design challenges"
tags: ["design challenges", "sender", "conversation log", "fan-out", "device cursor"]
---

# Real-time chat

Picture an executive riding a high-speed train through intermittent tunnels while typing into a 40-person incident-response chat room—simultaneously signed in on an iPhone, a MacBook desktop app, and an iPad sitting on Wi-Fi at home. On tunnel exit, the iPhone resends an unacknowledged message right as five colleagues reply. Naive chat backends order messages by client wall-clock timestamps, broadcast frames over fire-and-forget Redis Pub/Sub without per-room sequence numbers, and store a single "last seen timestamp" per user account. Within minutes, the retried message posts three duplicates into the room, a laptop whose clock drifted by 2 seconds renders answers *above* questions, the iPad misses frames dropped during router roaming, and advancing a cursor immediately upon receiving message `#12` before delayed message `#11` permanently hides `#11` forever.

A Principal Architect separates **single-writer per-conversation sequencing** from **stateful per-device WebSocket delivery**. Every outbound message carries a client-minted UUIDv7 idempotency key (`client_msg_id`) and receives a strictly contiguous **per-conversation 64-bit sequence (`conv_seq = 1, 2, 3...`)** from that room's authoritative sequencer *before* acknowledgment. Each physical device (`iPhone`, `MacBook`, `iPad`) advances its own independent **contiguous delivery cursor (`last_contiguous_seq`)**, while high-rate ephemeral typing indicators and online green-dot presence flow over an isolated, throttled, droppable channel that never touches durable disk.

### Design Challenge Brief

Design a multi-device real-time messaging platform supporting **10 million concurrent connected devices**, **80,000 peak inbound messages/second**, and **1-on-1 plus up to 500-member group chats**:

- **Multi-Device Convergence**: Users stay signed in on up to **5 devices** simultaneously (live WebSockets + background APNs/FCM mobile push); sent messages, edits, deletions, reactions, and unread badges must converge identically across all 5 devices.
- **Lossy Mobile Links & Contiguous Ordering**: Senders lose connectivity *after* server commit but *before* receiving the ACK; receivers may observe out-of-order frames (`seq 12` arriving 15 ms before `seq 11`) without ever skipping `seq 11`.
- **Presence & Typing Isolation**: Typing bursts and online heartbeats generate `10–20×` more packets than durable messages and must never starve chat storage IOPS or socket buffers.
- **Dependency Removal Exercise**: Sketch the connection gateway tier, conversation sequencer, ScyllaDB partition schema, and push fallback path; define write ownership of `conv_seq` vs `device_cursor` vs `user_read_watermark`; size gateway RAM and storage IOPS; and remove one dependency (such as the Presence/Typing cluster or APNs/FCM Push Dispatcher) to prove core chat stays 100% lossless.

### Quick Thought Experiment

Before viewing the reference design, ask yourself: **A mobile client's durable resume cursor is at `conv_seq = 10`. Due to parallel internal delivery, `conv_seq = 12` arrives over the WebSocket before `conv_seq = 11`. Should the client immediately persist `12` as its resume cursor?**

<details>
<summary>Check your reasoning</summary>

Never! If the client persists `resume_cursor = 12` immediately and the phone drops cellular signal 50 milliseconds later (before `11` arrives), on reconnect it will request `messages > 12`—permanently hiding message `11` forever! The client may stage `12` in a local out-of-order SQLite buffer, keep `last_contiguous_seq = 10`, request missing gap `[11..11]` immediately, and advance `last_contiguous_seq` straight from `10 → 12` **only after** `11` is durably stored locally.

</details>

<details>
<summary>Compare your design</summary>

::request-flow{notes="Generate a stable message ID before the first send.|Assign an ordered position and acknowledge durable acceptance.|Route copies to each subscribed device independently.|Advance only to the last contiguous sequence received." actions="Append,Deliver,Track,Deliver" fork="3" branch="Other device" reason="Track a separate cursor" steps="Sender/Conversation log/Fan-out/Device cursor"}
::

::scale-bars{title="Gateway and channel headroom per node in Chapter 88" bars="Sockets per gateway node,100,at 50000-socket cap|Outbound socket queue,6.4,32 KB dual-priority cap|Redis EXPIRE load avoided,96,instead of 400000 cmds-s"}
::

### Reference Architecture Walkthrough

1. **Client Outbox & Stateful Edge Gateways**: Tapping **Send** writes the message to the device's local SQLite outbox with a deterministic `client_msg_id` (UUIDv7) before sending over a persistent TLS WebSocket (or HTTP/3 WebTransport) to a **Stateful Connection Gateway** (`GW-042`), which authenticates the device and routes the RPC to the **Conversation Sequencer** owning `hash(conversation_id)`.
2. **Authoritative Per-Conversation Sequencing & Quorum Persist**: The single-writer Conversation Actor checks its recent dedup ring + table for `(conversation_id, sender_id, client_msg_id)`. If new, it assigns `conv_seq = last_seq + 1`, persists the message + participant inbox thread pointers to **ScyllaDB** (`LOCAL_QUORUM`) inside time/sequence-bucketed partitions, and returns `ACK(client_msg_id → conv_seq)` to the sender.
3. **Per-Device Fan-Out & Smart Push Suppression**: The Fan-Out Router resolves all room members' active `(device_id, gateway_id)` routes from the Session Registry and pushes the frame to every online socket—**including the sender's other signed-in devices** so the MacBook instantly displays what the iPhone sent! Offline mobile devices queue a `1.5s`-delayed APNs/FCM push notification that auto-cancels if the user already read `conv_seq` on an active desktop tab.
4. **Dependency Removal & Recovery (Removing Presence Cluster or Push Dispatcher)**:
   - **Failure Detection**: Synthetic end-to-end canary bots measure send-to-receive latency and push queue lag every `5 seconds`.
   - **Blast Radius Control**: If the Ephemeral Presence/Typing cluster fails completely, green online dots and `"Alice is typing..."` badges degrade gracefully to hidden while durable message append, WebSocket fan-out, and history sync run at 100% capacity. If APNs/FCM fails, messages remain safely persisted in ScyllaDB (`conv_seq` + `user_inbox_threads`).
   - **Verified Recovery**: The instant any offline mobile app opens or reconnects its WebSocket, it queries `user_event_seq > local_user_seq` (or per-room `conv_seq > last_contiguous_seq`) and pulls 100% of missed messages in exact causal order.

</details>

## Production Topology & Component Wiring

### 1. L4 Load Balancer & Stateful WebSocket Gateway Fleet (`200` Nodes)
- **10 million concurrent TLS WebSockets** terminate through AWS NLB / Envoy L4 across **200 Rust / Go / Elixir Gateway nodes** (`50,000` active sockets per node, tuned with `fs.file-max = 2097152` and pooled zero-copy epoll/io_uring buffers).
- Gateways hold **zero durable chat state**—only open file descriptors, short-lived auth claims, dual-priority outbound socket queues (`32 KB` cap), and `25-second` application `PING/PONG` timers to detect dead cellular NAT black holes.

### 2. Batched Device Routing Registry (Redis 7 Cluster)
- Maps `routes:{user_id}` → `{device_id: {gateway_id, focus_state, connected_at}}`.
- Instead of `10 million` individual sockets firing `400,000` Redis `EXPIRE` commands/second, each of the 200 Gateways renews **one gateway-alive lease key** (`gw:042:lease`, TTL `10s`) every `3 seconds` and only updates `routes:{user_id}` on actual connect/disconnect events (`96%` Redis load reduction!).

### 3. Consistent-Hashed Conversation Sequencer Tier
- Consistent hashing with etcd lease epochs assigns each active `conversation_id` to **one in-memory Conversation Actor** at a time.
- Serializing writes per `conversation_id` guarantees strictly contiguous `conv_seq = 1, 2, 3...` integers with zero distributed lock contention and zero rolled-back SQL `SERIAL` sequence holes. On actor failover, the new owner reads `MAX(conv_seq)` from ScyllaDB under the bumped lease epoch in `<3 ms`.

### 4. Bucketed Durable Message Store (24-Node ScyllaDB Cluster)
- **`messages_by_conv`**: `PRIMARY KEY ((conversation_id, seq_bucket), conv_seq)` where `seq_bucket = conv_seq / 5000`—keeping every ScyllaDB partition bounded at `~2.2 MB` even for decade-old 500-person channels with millions of messages!
- **`user_inbox_threads` & `user_sync_log`**: Tracks a per-user monotonic `user_event_seq` across all rooms the user belongs to so a reconnecting phone syncs 300 rooms in **1 single delta query** rather than polling 300 separate conversations!

### 5. Isolated Ephemeral Awareness Plane & Coalesced Push Pipeline
- Typing indicators and online presence traverse an in-memory **NATS** mesh (`0` disk IOPS, throttled to `1 frame / 3s`).
- Offline mobile push notifications route through **Kafka (`push-events`)** into stateless APNs/FCM workers implementing `1.5-second` desktop-focus suppression and E2EE `mutable-content` envelope delivery.

### Write Ownership Summary

| State Artifact | Single Authoritative Writer | Storage Location | Scope & Monotonic Rule |
| :--- | :--- | :--- | :--- |
| **`client_msg_id` Outbox** | Sender Client Device | On-device SQLite / IndexedDB | Minted once on tap **Send** before network I/O |
| **`conv_seq` & Message Row** | Conversation Sequencer Actor | ScyllaDB (`(conv_id, bucket), conv_seq`) | Strictly contiguous `1..N` per conversation |
| **`device_delivery_cursor`** | Each Individual Receiving Device | On-device SQLite (+ optional server checkpoint) | Advances **only** when `1..K` is contiguous |
| **`user_read_watermark`** | User's Foreground Viewing Action | ScyllaDB (`(conv_id, user_id)`) | Monotonic `MAX(read_up_to_seq)` across user's 5 devices |
| **Typing & Online Presence** | Ephemeral Awareness Mesh | In-memory NATS / Gateway RAM | Unpersisted, `4s`–`60s` auto-expiring TTL |

## Technology Choices & Critical Parameters

| Component | Production Choice | Critical Operational Parameters | What Happens at the Limit |
| :--- | :--- | :--- | :--- |
| **WebSocket Gateways** | Rust (`tokio`) / Go (`gobwas/ws`) / Elixir | `50,000` sockets/node, pooled `8–32 KB` buffers, `25s` app ping / `15s` pong timeout, dual-priority send queue | Unpooled `128 KB` per-socket buffers × `50k` conns eat `6.4 GB` RAM idle; missing app pings stream messages into dead mobile NAT sockets. |
| **Message & Sync Store** | ScyllaDB | `PRIMARY KEY ((conv_id, seq_bucket), conv_seq)`, `seq_bucket = conv_seq / 5000`, `RF = 3`, `CL = LOCAL_QUORUM` | Unbucketed `PRIMARY KEY (conv_id, conv_seq)` grows `2+ GB` wide partitions that stall compaction and breach `500 ms` p99 reads. |
| **Client Reconnect Loop** | Mobile / Desktop Sync Engine | Exponential backoff `base = 500ms, cap = 30s` + **100% full random jitter**, TLS 1.3 session resumption | Fixed `2.0s` reconnect timers after a gateway reboot slam Auth + Envoy with `50,000` synchronized TLS handshakes/second. |
| **Presence & Typing Bus** | NATS Core (In-Memory) | Client emit throttle `1 / 3s`, server room summary `1 Hz`, disable typing fan-out in rooms `>100` active members | Unthrottled keystrokes in one 500-member room generate `750,000 frames/s`, starving actual incident chat messages! |
| **Attachment Pipeline** | Direct-to-S3 Multipart + CDN | Upload ciphertext/media to S3 *before* WS send; chat payload carries `250-byte` object key + blurhash | Sending `5 MB` images inline over WebSocket creates multi-second TCP head-of-line blocking for text messages and pings. |

## Capacity & Sizing Math

Let us size the full production topology for **10 million concurrent connected devices**, **80,000 peak inbound messages/s**, and **8 average receiving devices per message**:

| Sizing Dimension | Formula & Multiplier Breakdown | Concrete Production Target |
| :--- | :--- | :--- |
| **Gateway Memory per Node** | `50,000 sockets × ~40 KB` (kernel TCP + TLS + pooled frame state) + `2 GB` OS headroom | **`~4.0 GB` active → `200 × c7g.2xlarge` (`8 vCPU, 16 GB`)** |
| **Inbound Chat Bandwidth** | `80,000 peak msgs/s × 450 bytes` (Protobuf envelope + message body) | **`36 MB/s` (`288 Mbps` aggregate ingress)** |
| **Device Fan-Out Event Rate** | `80,000 msgs/s × 8 target devices/msg` (`~3,200` outbound frames/s per gateway node) | **`640,000` device deliveries/s (`288 MB/s` / `2.3 Gbps`)** |
| **ScyllaDB Cluster Write Ops** | `80,000 msgs/s × ~5.5` logical writes (`1` msg + `3.5` member `user_sync_log` + `1` dedup) | **`440,000` logical writes/s (`55k` shard writes/s/node on `24` nodes)** |
| **Daily Durable Disk Growth** | `40,000 avg msgs/s × 86,400s × 450 bytes` (`× 3` RF × `0.5` Zstd compression) | **`1.55 TB/day` logical (`~2.33 TB/day` replicated disk)** |
| **Idle Heartbeat Redis Ops** | Gateway-level lease (`200 nodes / 3s`) + connect/disconnect churn (`15,000/s`) vs `400k/s` naive | **`~15,070` Redis ops/s (`96%` reduction vs per-socket TTL!)** |

### Worked Multi-Device Cursor & Reconnect Convergence Walkthrough

Trace User `Alice` signed into **3 devices** (`iPhone` in subway, `MacBook` at office, `iPad` asleep at home) inside Incident Room `conv_99`:

| Timeline Event | Authoritative Server State (`conv_99`) | `MacBook` (Online Focused) | `iPhone` (Flaky Tunnel Cellular) | `iPad` (Asleep Offline) |
| :--- | :--- | :--- | :--- | :--- |
| **1. `iPhone` taps Send (`id=m1`)** | Commits `conv_seq = 10` (`client_msg_id = m1`), TCP ACK drops in tunnel! | Receives `seq 10` live via WS (`cursor = 10`), mirrors sent msg | Stuck waiting for ACK (`cursor = 9`, `m1` in SQLite outbox) | Offline (`cursor = 9`, push suppressed by Mac focus!) |
| **2. Colleague replies (`id=m2, m3`)** | Commits `conv_seq = 11` and `conv_seq = 12` | Receives `11, 12`; Alice views screen → `read_watermark = 12` | Receives `12` while `11` drops! Stages `12`, keeps **`cursor = 9`** | Offline (`cursor = 9`) |
| **3. `iPhone` exits tunnel & retries `m1`** | Deduplicates `m1 → conv_seq = 10` (zero duplicate row!), serves sync `> 9` | Unchanged (`cursor = 12`, badge `0` unread) | Gets `ACK(m1→10)` + missing `11` + `read_watermark=12` → **`cursor = 12`, `0` unread!** | Still asleep |
| **4. `iPad` opens at 20:00** | Serves single delta `user_event_seq > local` (`returns 10, 11, 12 + read=12`) | Unchanged | Unchanged | Advances `9 → 12` with `0` unread badges in `12 ms`! |

### End-to-End Live Message Delivery Latency Budget (`Online → Online`)
- **Sender Device → Sender Gateway (`GW-042`) TLS Frame**: `18 ms` (last-mile Wi-Fi/LTE)
- **Gateway → Conversation Sequencer gRPC Hop**: `0.6 ms`
- **ScyllaDB `LOCAL_QUORUM` Append (`seq_bucket` NVMe commit)**: `2.2 ms`
- **Sequencer → Recipient Gateways Internal Fan-Out**: `0.8 ms`
- **Recipient Gateway → Recipient Devices Push**: `18 ms` (last-mile Wi-Fi/LTE)
- **Total Human-to-Human Glass Latency**: **`~40 ms` median / `<95 ms` p99** with full quorum durability before delivery!

## Failure Modes: What Happens When You Skip This

### 1. Non-Contiguous Cursor Advance Permanently Hiding Messages
- **Trigger**: A phone at `last_contiguous_seq = 10` receives `conv_seq = 12` 12 milliseconds *before* `conv_seq = 11` during an internal worker retry, and immediately loses cellular signal entering a subway stairwell.
- **Exact Cascade**: If the client sets `cursor = max(cursor, incoming.seq)` (`12`), then upon exiting the subway it asks `GET /sync?after=12`. Server obeys—and message `11` (`"Stop the wire transfer immediately!"`) vanishes permanently on that device while visible on colleagues' screens!
- **Architectural Fix**: Persist out-of-order arrivals (`12`) in a local staging buffer while keeping `last_contiguous_seq = 10`. Immediately issue a gap-fill query `[11..11]` (or sync `> 10` on reconnect and deduplicate `12` locally), advancing `last_contiguous_seq` to `12` **only** once `[1..12]` has zero holes.

### 2. Tunnel-Exit Lost-ACK Duplicate Message Flood
- **Trigger**: Sender sends `"Approved $50k budget"`. Sequencer commits `conv_seq = 88` and delivers it to all 40 room members, but the return `ACK` packet drops as the sender's train enters a tunnel. The sender's app retries 4 times over the next 20 seconds.
- **Exact Cascade**: Without durable `(conversation_id, sender_id, client_msg_id)` deduplication *before* incrementing `conv_seq`, the room receives five identical `"Approved $50k budget"` messages (`conv_seq = 88, 89, 90, 91, 92`).
- **Architectural Fix**: Mint `client_msg_id` once in the client's local SQLite outbox at tap time. When the Sequencer sees an already-committed `(conversation_id, sender_id, client_msg_id)`, it returns the original `ACK(conv_seq = 88)` idempotently without advancing `conv_seq` or re-triggering fan-out.

### 3. Large-Group Typing & Read-Receipt Broadcast Storm (`O(N²)` Meltdown)
- **Trigger**: CEO posts an announcement in a 500-person channel (`1,250` connected devices). Within 2 seconds, 500 apps auto-emit per-message `READ_RECEIPT` frames AND 100 people start typing reactions at 5 keystrokes/second.
- **Exact Cascade**: Naive per-recipient read receipts (`500 senders × 1,250 target sockets = 625,000 frames`) plus raw keystrokes (`500 events/s × 1,250 sockets = 625,000 frames/s`) unleash **`1.25 million` frames/second from one single chat room**, saturating gateway queues and freezing real chat globally!
- **Architectural Fix**: Never fan out raw per-keystroke events or `O(N²)` read receipts in large groups. Store one compact `(conv_id, user_id → read_up_to_seq)` watermark queried lazily on tap, throttle client typing to `1 / 3s`, coalesce room typers into a `1 Hz` summary frame, and disable typing fan-out entirely for rooms `>100` members.

### 4. Post-Crash Reconnect Thundering Herd
- **Trigger**: An AZ network blip or rolling kernel upgrade drops 4 Gateway nodes (`200,000` concurrent TLS WebSockets) within 5 seconds.
- **Exact Cascade**: All `200,000` client SDKs wait a fixed `1,000 ms` and reconnect at the exact same millisecond—firing `200,000` CPU-heavy ECDHE TLS handshakes, JWT signature checks, and `200,000 × 50 rooms = 10 million` individual room history queries at ScyllaDB!
- **Architectural Fix**: Enforce `random(0, min(30s, 500ms × 2^n))` full-jitter client backoff, enable TLS 1.3 session ticket resumption at Envoy, and use the **single per-user `user_event_seq` delta query** (`1` ScyllaDB partition read per reconnecting device instead of `50` room reads!).

## 💡 Tips & Tricks

- **Dual-Hierarchy Sequencing (`user_event_seq` + `conv_seq`)**: `conv_seq` gives strict gap-free causal order inside one room; `user_event_seq` gives a single monotonic feed of everything that changed across *all* of a user's rooms (new messages, edits, reactions, membership changes, and cross-device read-watermark updates). Cold-starting a phone after a 12-hour flight takes **one single `10 ms` delta RPC**!
- **Edits & Deletions Are Sequenced Events Too**: Never just mutate or delete row `conv_seq = 45` silently in place! Append a new conversation event (`conv_seq = 63, kind = DELETE_TOMBSTONE, target_seq = 45`) *and* clear the plaintext body on `#45` so offline devices syncing `> 55` deterministically scrub `#45` from their local SQLite cache.
- **Desktop Focus Push Suppression**: Track `window_focused = true` on desktop/web sockets; delay APNs/FCM mobile push by `1,500 ms` whenever a desktop tab is actively focused on that conversation, canceling the push automatically if `read_up_to_seq` advances—eliminating annoying "pocket buzzes" while typing at your desk.
- **End-to-End Encryption (MLS / Double Ratchet) Compatibility**: In E2EE chats, servers only see opaque ciphertext + routing headers. Pass the encrypted frame inside iOS `mutable-content: 1` / Android high-priority data push notifications so the local on-device Notification Extension decrypts the message inside the OS keychain and renders the notification banner locally.
- **Dual-Queue Socket Prioritization**: Give every WebSocket connection two internal ring buffers: **Priority 0 (Durable Messages, ACKs, Auth/Kick Control)** and **Priority 1 (Typing, Presence, Emoji Status)**. Drop Priority 1 frames ruthlessly whenever cellular RTT spikes so real messages punch through terrible 1-bar signal.

## ⚠️ Edge Cases & Gotchas

- **Instant Revocation on Group Kick / Employee Offboarding**: If Security removes an employee from `#incident-war-room` at `conv_seq = 310`, waiting for their 60-minute WebSocket JWT to expire leaks 60 minutes of confidential live messages! Push an immediate `UnsubscribeSocket(user_id, conv_id, cutoff_seq = 310)` control command to the user's holding Gateways and enforce `conv_seq <= member.removed_at_seq` (or `403 Forbidden`) on all history/sync endpoints.
- **Half-Open Cellular NAT Black Holes**: Mobile carrier NATs silently drop idle TCP mappings after `45–90s` with zero `RST` packet; the server thinks the socket is alive and writes messages into kernel TCP retransmit limbo while suppressing mobile push! Enforce `25s` bidirectional WebSocket `PING/PONG` **plus** wait `3 seconds` for an application-level `CLIENT_DELIVERED_ACK(conv_seq)` on backgrounded mobile sockets before skipping APNs/FCM fallback.
- **SQL `SERIAL / AUTO_INCREMENT` Sequence Traps**: Never use database `SERIAL` sequences for `conv_seq`! Database sequences allocate out-of-order across concurrent transactions and leave permanent gaps on transaction rollback, breaking contiguous client cursor validation forever. Allocate `conv_seq` strictly inside the single-writer Conversation Actor.
- **Delta Log Compaction Horizon (`Drawer iPad Wake-Up`)**: If `user_sync_log` retains 30 days of delta events and a user powers on an iPad after 75 days in a drawer (`local_user_seq = 8,000`, server `min_retained_user_seq = 42,000`), return explicit `HTTP 410 Snapshot Resync Required` so the client wipes stale cached thread heads (catching 75 days of deletions and kicks!) and fetches fresh room snapshots cleanly.
- **Clock-Independent Message Timestamps**: Never display or sort messages by the sender phone's local `Date.now()` (which can be hours off due to manual timezone/clock tweaks). Stamp `server_committed_at_ms` inside the Conversation Sequencer at the exact moment `conv_seq` is assigned so `conv_seq` order and timestamp order never contradict.

## 🧠 Spot the Architecture Flaw

A team builds a real-time enterprise chat app using **PostgreSQL `BIGSERIAL`** (`nextval('conv_msg_seq')`) for message ordering and **Redis Pub/Sub** for WebSocket gateway fan-out. When a client sends a message:
1. API Pod A grabs `seq = nextval(...)` (`101`) and begins inserting into Postgres (takes `18 ms` due to a WAL checkpoint spike).
2. 2 ms later, API Pod B grabs `seq = nextval(...)` (`102`), inserts in `3 ms`, commits first, and publishes `seq = 102` over Redis Pub/Sub.
3. Connected clients receive `102`, immediately run `local_cursor = 102`, and render it.
4. Worse, 1% of database transactions hit a transient timeout error and roll back (`seq = 105` never commits), AND during a `200 ms` Redis Pub/Sub network blip, `seq = 108` commits to Postgres while Redis drops the fire-and-forget Pub/Sub packet.

Trace **three distinct user-facing data-loss bugs** this design guarantees in production, and describe the exact architectural fix.

<details>
<summary>Check your reasoning</summary>

1. **Commit-Order Inversion Hides In-Flight Messages (`102` commits before `101`)**: Because `BIGSERIAL` hands out integers *before* commit across parallel pods, `102` commits and broadcasts 15 ms *before* `101` is visible in `READ COMMITTED` snapshots! Any client advancing `local_cursor = 102` (or polling `WHERE seq > 100` at `t = 5 ms` and setting cursor to `102`) permanently skips `101` when `101` finally commits 13 ms later!
2. **Permanent Sequence Holes From Rolled-Back `BIGSERIAL` (`105`)**: PostgreSQL sequences never roll back—when `105` aborts, `105` never exists. Clients enforcing contiguous ordering (`waiting for 105 before advancing to 106`) stall forever unless holes are prevented by a single-writer sequencer.
3. **Fire-and-Forget Redis Pub/Sub Silent Drops (`108`)**: Redis Pub/Sub has zero persistence; when the 200 ms blip drops `108` and `109` arrives right after, naive `local_cursor = 109` hides `108` forever, while if `108` was the last message of the night, live online users never see it until they manually force-reload!
- **The Fix**: Serialize each `conversation_id` through a **single-writer Conversation Sequencer Actor** that assigns contiguous `conv_seq = N + 1` strictly in commit order, persist to ScyllaDB/Postgres *before* fan-out, and enforce **strict contiguous client cursors (`advance only when seq == last_contiguous_seq + 1`)** with instant gap-fetch from durable storage whenever `seq > last_contiguous_seq + 1` arrives.

</details>

**Related lesson** · [Optimistic vs pessimistic locking](/architecture/25-optimistic-vs-pessimistic-locking)
