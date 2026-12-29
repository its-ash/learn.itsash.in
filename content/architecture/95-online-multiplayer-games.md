---
title: "Online multiplayer games"
description: "Keep authoritative state responsive under network jitter."
section: "Design challenges"
tags: ["design challenges", "input stream", "server tick", "snapshot", "client interpolation"]
---

# Online multiplayer games

Imagine 20 players locked in a fast-paced competitive shooter or arena match running at 30 server ticks per second (`33.33 ms` per tick). Player A in Tokyo has a steady `22 ms` round-trip time (RTT); Player B on home Wi-Fi in Chicago experiences `75 ms` RTT with `3%` packet loss and sudden `60 ms` microwave interference jitter spikes; Player C runs a modified game client attempting to teleport across the map and report fake headshots. Meanwhile, when the match ends—or when a player unlocks a rare item mid-round—their inventory and Elo rating must be durably committed without ever freezing the physics loop for even `15 ms`.

A naive web-engineer instinct builds multiplayer over **TCP/WebSockets**, trusts client-reported coordinates (`{x: 140, y: 82}`), and writes match state to PostgreSQL or Redis inside the simulation tick loop. In production, a single dropped TCP packet triggers **TCP Head-of-Line (HoL) Blocking**—freezing *every subsequent movement packet* inside the OS kernel socket buffer for `150+ ms` while TCP retransmits a stale coordinate the game no longer even cares about! Worse, trusting client positions invites instant speed-hackers, and a single `25 ms` synchronous database flush blows past your `33.3 ms` tick budget, causing every player on the map to rubber-band simultaneously.

A Principal Game Infrastructure Architect separates the world into **two completely decoupled planes**: (1) a **stateful, single-writer, in-memory authoritative simulation loop speaking raw UDP** (with sequence-numbered redundant inputs, delta-compressed snapshots, client-side prediction, entity interpolation, and lag-compensated server rewind), and (2) an **asynchronous HTTP/gRPC platform control plane** handling matchmaking, inventories, checkpoints, and durable Elo ledger commits completely off the simulation thread.

### Design Challenge Brief

Design the real-time match server and backend architecture for a 20-player action game running at a 30 Hz authoritative server tick rate (`100,000` concurrent players = `5,000` simultaneous live matches):
- **Network reality**: Players have `20–140 ms` RTT, `1–5%` random UDP packet loss, and out-of-order packet delivery.
- **Hard constraints**: Fixed `33.33 ms` server tick budget (zero database or GC stalls on the tick thread); cheat-resistant server authority; smooth visual motion despite jitter; durable match rewards/Elo updates even if a match server crashes near the end.
- **Architectural task**: Sketch the UDP input/snapshot loop and checkpoint path, identify the authoritative owner of transient physics vs durable progression, compute tick CPU budget, packet bandwidth, and fleet sizing, choose one synchronous dependency to remove from the tick loop, and explain how you detect tick overruns, isolate crashed matches, and reconcile durable outcomes.

<details>
<summary>Compare your design</summary>

::request-flow{notes="Number inputs to recognize reordering.|Advance the authoritative simulation within one tick budget.|Publish numbered state updates and occasional full snapshots.|Smooth movement and correct local predictions against server state." actions="Submit,Simulate,Render,Save" fork="2" branch="State checkpoint" reason="Persist a recovery point" steps="Input stream/Server tick/Snapshot/Client interpolation"}
::

::scale-bars{title="Per-tick budget occupancy at 30 Hz" bars="Target active tick execution,36,12 ms inside a 33.33 ms tick|Tick p99,66,22 ms p99 leaving 11 ms safety margin|Sync database flush,75,25 ms flush blows the tick budget"}
::

Run each 20-player match as an isolated single-threaded authoritative simulation actor/process pinned to dedicated CPU cores over **UDP** (via QUIC datagrams or custom reliability-over-UDP like ENet/GameNetworkingSockets). Clients send monotonic sequence-numbered **input commands** (`buttons, aim_angles, client_tick`)—bundling the last 3 unacknowledged inputs in every UDP packet to survive single-packet loss without retransmission delay—and immediately **predict** their own movement locally. Every `33.33 ms`, the server drains buffered inputs in sequence order, advances physics, rewinds target hitboxes against a short `250 ms` circular hitbox history buffer to validate shots fairly (`lag compensation`), and broadcasts sequence-numbered **delta snapshots** encoded relative to the last snapshot each specific client acknowledged (falling back to a full keyframe snapshot if a client loses too many packets). Clients render *other* players via an **interpolation buffer** (`2–3 ticks` / `~67–100 ms` behind latest received snapshot) to mask jitter, and smoothly reconcile their own local prediction against the server's authoritative acknowledgment. Durable checkpoints and end-of-match rewards emit over a lock-free ring buffer to an I/O sidecar thread → Kafka / Platform Ledger DB.

**Dependency removed from critical path** · Remove all synchronous disk, database, Redis, and garbage-collected heap allocations from the `33.33 ms` simulation tick thread—the simulation loop touches *only* pre-allocated in-memory ECS arrays and lock-free socket/sidecar ring buffers.

### Reference Architecture Trade-Offs & Design Rationale
- **State Ownership**: The Dedicated Game Server's single-threaded simulation loop is the **sole writer** of transient world physics (positions, velocities, health, hit detection). The Platform Progression Service (PostgreSQL) is the **sole writer** of durable account state (Elo ratings, currency, unlocked items), bridged asynchronously via idempotent Kafka settlement events (`match_id + event_seq`).
- **Why Client Prediction + Server Rewind Together?**: Without **client-side prediction**, pressing `W` to walk forward feels broken (`80 ms` sluggish input lag while waiting for server round-trip). Without **entity interpolation** (`2 ticks` / `66.7 ms` render buffer), remote players stutter on every `15 ms` Wi-Fi jitter spike. Without **bounded server hitbox rewind** (`<= 200 ms`), players must aim awkwardly in front of moving targets proportional to their own ping. Combining all three creates instant local feel, buttery-smooth remote motion, and cheat-proof server authority.
- **Why 1 Match = 1 Isolated OS Process?**: Multi-tenant JVM/Go servers sharing GC heaps across 20 matches suffer tail-latency coupling and massive blast radius on crash. Single-core pre-allocated C++/Rust processes isolate fault radius to `20` players (`0.02%` of fleet) with `0.00 ms` GC pause jitter.

</details>

### Quick Thought Experiment: Why `99%` Reliable TCP Losses Ruin `30 Hz` Action Games

Suppose a player's connection has `70 ms` RTT and `2%` packet loss (`1` dropped packet every `1.6 seconds` at `30 Hz`). Why does sending `30 Hz` position snapshots over a **WebSocket (TCP)** cause noticeable `140–210 ms` character freezes every `1.6 seconds`, whereas raw **UDP** with per-client ACKed deltas shows zero visible freeze?

<details>
<summary>Check your reasoning</summary>

When Snapshot `#100` drops in transit over **TCP**, Snapshots `#101`, `#102`, and `#103` arrive `33 ms`, `66 ms`, and `100 ms` later at the client's network card—**already containing fresher player positions that make `#100` completely obsolete!** Yet TCP's byte-stream contract forbids the OS kernel from delivering `#101–#103` to user space until the sender detects the missing ACK and retransmits `#100` (`~140–210 ms` total Head-of-Line stall), starving the client's `67 ms` interpolation buffer dry so every character on screen freezes mid-air! Over **UDP**, Snapshot `#101` (delta-encoded relative to `#98`, which the client *did* acknowledge) is handed immediately to the game engine `33 ms` after `#99` would have arrived—easily absorbed inside the `67 ms` interpolation buffer with **zero visible stutter** and zero retransmission wait.

</details>

## Production Topology & Component Wiring

### 1. Control Plane: Matchmaker & Session Directory (Stateless gRPC + Redis + Agones)
Players authenticate over HTTPS/gRPC, enter regional matchmaking queues backed by **Open Match / Redis**, and get grouped by skill (MMR) and lowest UDP ping (`ping beacons` across regional edge POPs: `us-east`, `eu-central`, `ap-northeast`). An orchestrator (**Agones** on bare-metal/low-jitter Kubernetes nodes, or AWS GameLift) allocates a warm **Dedicated Game Server (DGS)** instance, injects a match HMAC secret and initial player roster/loadouts, and returns `{relay_udp_ip, port, short_lived_connect_token}` to the 20 clients. Once the match starts, the matchmaker can reboot without affecting live gameplay.

### 2. DDoS-Shielded UDP Relay Edge (Valve SDR / Cloudflare Spectrum / Anycast XDP)
Exposing raw game server IPs invites instant UDP flood attacks from losing players. Clients send encrypted/authenticated UDP packets (`ChaCha20-Poly1305` keyed via the connect token) to nearest Anycast UDP Relays, which drop unauthenticated floods in NIC/XDP at line rate and forward clean UDP datagrams over uncongested private backbone links to the authoritative DGS host.

### 3. Authoritative Dedicated Game Server (C++ / Rust ECS Loop)
Each physical 32-core bare-metal/c7i host runs **isolated single-core match processes** (no noisy hyperthread sharing, pre-allocated Entity Component System arena memory so `malloc`/GC pauses = `0.00 ms`):
- **Inbound Ring Buffer**: Network I/O thread validates AEAD MACs, discards replayed or stale `input_seq <= last_processed_seq`, and places valid player input frames into a `1–2 tick` per-player **dejitter input buffer**.
- **Fixed-Timestep `30 Hz` Tick Thread (`33.33 ms`)**: Pops one input per player for `tick T` (repeating last rotational/velocity command capped at max `3` ticks if a packet drops), steps deterministic movement/collision, runs bounded server-rewind hit detection against a 16-slot (`533 ms`) circular hitbox history array, and writes `WorldSnapshot[T]` into a 64-slot (`2.1 second`) per-match snapshot ring buffer.
- **Per-Client ACKed Delta Encoder**: Checks `client_i.last_acked_snapshot_seq`. If the client acked `T-2`, quantizes and bit-packs *only* entities within `client_i`'s **Area of Interest (AoI)** that changed between `T-2` and `T` (`delta snapshot`); if `T - last_acked >= 60` (client stalled `> 2s`), paces a compressed **full baseline snapshot**.

### 4. Off-Thread Persistence Sidecar → Kafka & Platform Ledger (PostgreSQL)
When durable events occur (mid-match quest milestone, periodic 15-second state checkpoint, or final match summary), the tick thread pushes a struct into a **lock-free SPSC ring buffer** (`< 100 nanoseconds`). A background I/O thread serializes the event with deterministic `idempotency_key = match_id + event_seq` and publishes to **Kafka** (`acks=all`) → Progression Service backed by **PostgreSQL** (`PRIMARY KEY (match_id, player_id)` settlement ledger).

| State Domain | Authoritative Owner | Storage & Durability Tier | Acceptable Loss Window on Host Crash |
| :--- | :--- | :--- | :--- |
| **Player Positions, Projectiles, Cooldowns** | DGS Simulation Thread | Pure Pre-Allocated Process RAM (`64-tick` ring) | Ephemeral (reconstructed from checkpoint or match reset) |
| **Mid-Match Round Score & Checkpoint** | DGS Sidecar → Redis Cluster | Async 15-second Redis snapshot (`TTL = 2h`) | `<= 15 seconds` (fast replacement pod resumes round) |
| **Match Replay Input Trace** | DGS Sidecar → Amazon S3 | Append-only local buffer → S3 upload on match end | Best-effort telemetry (`4.3 MB` per 10-min match) |
| **Elo Rating, XP, Loot & Currency Grants** | Platform Progression Service | Kafka (`acks=all`) → PostgreSQL `SERIALIZABLE` Ledger | **`0 bytes` lost / `0` double-grants** (idempotent settlement) |

## Technology Choices & Critical Parameters

| Component | Production Choice | Critical Operational Parameters | What Happens at the Limit |
| :--- | :--- | :--- | :--- |
| **Transport Protocol** | Custom Reliability-over-UDP (Valve GameNetworkingSockets / ENet / QUIC `DATAGRAM` RFC 9221) | Unreliable-sequenced channel for movement/snapshots; reliable-ordered UDP channel *only* for discrete chat/item-equip events; max payload `<= 1,200 bytes` (below 1,500 MTU!) | Exceeding `~1,200–1,350 bytes` causes IP-layer packet fragmentation: losing *one* fragment drops the entire multi-KB snapshot and triples effective packet loss! |
| **Tick Rate & CPU Budget** | Fixed `30 Hz` (`33.33 ms` wall clock) in C++ / Rust | Target active tick execution `<= 12 ms` (`p99 <= 22 ms`), leaving `>11 ms` safety margin; Linux `isolcpus` / `SCHED_FIFO` or pinned 1 match per vCPU without CPU limits (`CFS` throttling off!) | Kubernetes CFS `cpu.limits` throttles multi-threaded pods for `100 ms` intervals even at 60% average CPU, freezing the entire match for 3 consecutive ticks! |
| **Input Redundancy & Jitter Buffer** | Redundant Input Sliding Window | Client sends inputs at `30–60 Hz`, packing `[Input(N), Input(N-1), Input(N-2)]` in every UDP datagram; server holds `1–2 tick` (`33–66 ms`) adaptive input buffer | Without redundant input packing, `5%` random packet loss drops `1.5` inputs every second, causing constant micro-stutters on server movement validation. |
| **Lag Compensation & Interpolation** | Server Hitbox Rewind + Client Entity Interpolation | Client render delay = `2 ticks` (`66.7 ms`, adaptive up to `100 ms` on high jitter); **hard cap server rewind at `200 ms`** (`6 ticks`) | Uncapped server rewind (`> 400 ms`) lets a lagging or artificial "lag-switch" player shoot an opponent 400 ms *after* that opponent already ran safely behind a concrete wall! |
| **Server Fleet Orchestration** | Agones on Dedicated Nodes (Zero Mid-Match Downscaling) | Pod protection annotation `agones.dev/safe-to-evict: false` while `Allocated`; warm spare buffer = `15%` ready idle match processes per region | Standard HPA/autoscaler rolling deployments (`SIGTERM`) kill stateful match pods mid-game, disconnecting 20 players instantly. |

## Capacity & Sizing Math

Let's size a global deployment for **100,000 concurrent players (`5,000` live 20-player matches)** running at a strict **30 Hz (`33.33 ms`)** tick rate:

### 1. Authoritative Tick Time Budget (`33.33 ms` Hard Wall-Clock Ceiling)
- Drain & AEAD-verify `20` UDP input datagrams from kernel RX ring: `0.6 ms`.
- Character movement, spatial hash grid broadphase, swept collisions & projectile raycasts (with 6-tick hitbox rewind): `8.4 ms`.
- Game rules, ability state machines, AI/NPC updates, Area-of-Interest (AoI) visibility culling: `4.5 ms`.
- Bit-packed quantization + per-client ACKed delta encoding for `20` views + batched `sendmmsg()` syscall: `2.5 ms`.
- **Total active simulation time = `16.0 ms/tick`** (`48%` of the `33.33 ms` frame budget, leaving **`17.33 ms` burst margin** for dense 20-player ultimate-ability collisions without missing a single frame deadline).

### 2. Per-Match & Global Fleet UDP Bandwidth (`O(N²)` Visibility Check)
- **Inbound per match**:
  - `20 players × 30 pkt/s = 600 pkt/s`.
  - Packet layout: `28 B` IPv4/UDP header + `16 B` Poly1305 MAC/nonce + `36 B` payload (`3` redundant 12-byte input frames) = **`80 bytes/pkt`**.
  - Inbound throughput = `600 × 80 B = 48 KB/s` (`384 Kbps` per match).
- **Outbound per match**:
  - `20 players × 30 snapshots/s = 600 pkt/s`.
  - Quantized bit-packing (`20-bit` fixed-point arena coords, `32-bit` smallest-three quaternion rotation, dirty-field bitmask) shrinks each changed entity delta to `~18 bytes`.
  - In an active 20-player brawl (`15` visible changing entities avg): `15 × 18 B + 40 B` snapshot/ack header = `310 B` + `44 B` UDP/AEAD framing = **`354 bytes/pkt`** (`< 30%` of the safe `1,200 B` single-MTU ceiling!).
  - Outbound throughput = `600 pkt/s × 354 B = 212.4 KB/s` (**`1.70 Mbps` per match**; just `85 Kbps` downstream per player).
- **Global Fleet Network Load (`5,000` Concurrent Matches)**:
  - Total UDP packet rate: `5,000 × (600 RX + 600 TX) =` **`6,000,000 packets/s` (`6.0 Mpps`)**.
  - Total egress bandwidth: `5,000 × 1.70 Mbps =` **`8.5 Gbps` sustained** (`~12.5 Gbps` peak teamfight burst).

### 3. Dedicated Game Server (DGS) Compute, RAM & Redis Checkpoint Sizing
- **CPU Core Packing**: Pinning **1 isolated match process per dedicated vCPU** guarantees zero noisy-neighbor frame jitter. On a **32-vCPU bare-metal / `c7i.8xlarge` host**, reserve `4` vCPUs for Linux kernel NIC softirq (`ksoftirqd` RSS queues) + Agones/checkpoint sidecars, leaving **`28` isolated match cores per host**.
- **Per-Host Memory & NIC Load**: `28 matches × 45 MB` private ECS/ring-buffer RAM (+ `400 MB` shared read-only `mmap` map collision geometry) = **`1.66 GB` RAM per host** (`28 × 1,200 pps = 33,600 pps` and `47.6 Mbps` egress per host—effortless line-rate stability).
- **Global DGS Fleet**: `5,000 matches / 28 = 179 active hosts` × `1.20` (`15%` pre-warmed `Ready` instant-matchmaking buffer + AZ N+1 reserve across 4 global regions) = **`216` dedicated 32-vCPU hosts**.
- **Redis Checkpoint Cluster**: `5,000 matches × 4 KB` round-state checkpoint (`+ 90 B` metadata) = `20.5 MB` RAM at `5,000 / 15s = 333 writes/s` (easily served by a 3-node HA Redis cluster).

## Failure Modes: What Happens When You Skip This

### 1. Using TCP / WebSockets for Real-Time Physics → Head-of-Line Freeze
- **Trigger**: Player B suffers `3%` Wi-Fi packet loss at `80 ms` RTT. Tick `104` drops in transit, while ticks `105`, `106`, and `107` arrive intact at the client NIC.
- **Exact Cascade**: Because TCP guarantees strictly ordered byte-stream delivery, the client OS kernel **refuses to hand ticks `105–107` to your game process** until the server detects the timeout/dup-ACK and retransmits obsolete tick `104` (`1.5–2× RTT = 120–180 ms` stall), followed by dumping 5 ticks in a sudden fast-forward teleport burst!
- **Architectural Fix**: Always send real-time inputs and world snapshots as **unreliable-sequenced UDP datagrams**. If snapshot `104` drops and `105` arrives (encoded relative to `102`, which the client *did* ack), the game immediately applies `105` and discards `104` forever if it arrives late.

### 2. Delta Compression Relative to Unacked Tick → Permanent Desync Cascade
- **Trigger**: To save CPU, an engineer encodes Snapshot `T` as a delta strictly against `T-1` and broadcasts the identical packet to all 20 players.
- **Exact Cascade**: The moment Player B drops **one single UDP packet (`T-1`)**, every subsequent `T`, `T+1`, `T+2` delta adds offsets onto corrupted baseline state—causing opponents to walk through walls and float into the sky until the match becomes unplayable!
- **Architectural Fix**: Implement **Quake-3-style per-client ACKed delta compression**: every client input packet echoes `last_received_snapshot_seq`. The server stores the last `64` uncompressed world states in a ring buffer (`~512 KB`) and computes `Player B`'s outbound delta specifically between `Snapshot[PlayerB.last_acked]` and `Snapshot[CurrentTick]`. Any single lost snapshot heals automatically on the very next packet (`33 ms` later) with zero retransmission!

### 3. Synchronous Reward/Checkpoint DB Call on Tick Thread → All-Player Hitch
- **Trigger**: Player #7 completes an achievement mid-fight; the server calls `POST /progression/grant` (or `INSERT INTO Postgres`) synchronously inside `Simulation::Step()`. Database failover or p99 latency spikes to `350 ms`.
- **Exact Cascade**: Ten consecutive `33.33 ms` ticks stall back-to-back. When the thread wakes up, a naive `while (accumulator >= dt)` catch-up loop runs 10 rapid physics ticks in a burst ("spiral of death"), freezing and rubber-banding all 20 players across the map.
- **Architectural Fix**: Push progression/checkpoint events onto a lock-free memory queue drained by a separate OS worker thread with idempotent retries; clamp physics catch-up loops to max `2` substeps before advancing simulation clock and incrementing a `tick_overrun_total` Prometheus alert counter.

### 4. Full-Snapshot Bandwidth Storm During Regional ISP Flap
- **Trigger**: A transient 2.5-second transit router flap drops packets for 12 players simultaneously, expiring their 64-tick (`2.1s`) delta ring buffer window.
- **Exact Cascade**: On the exact same recovery tick, the server attempts to send `12` uncompressed `18 KB` full world baselines simultaneously (`12 × 15 fragmented UDP packets = 180 burst packets`), overflowing client Wi-Fi router buffers, causing fragment loss, failing baseline assembly, and trapping those 12 clients in an infinite full-snapshot resend storm!
- **Architectural Fix**: Compress full baselines (LZ4/Zstd), slice baselines exceeding `1,200 bytes` into paced app-level chunks capped at a strict **per-client byte rate budget** (max `24 KB/s` per client, spreading baseline resync cleanly across `3–4` ticks), and stagger full-resync admissions across ticks.

### Tick Overrun Detection, Blast-Radius Isolation & Match Recovery
- **Detecting Simulation Degradation**: Instrument a histogram of **`tick_duration_ms`** per DGS process. If `> 2%` of ticks exceed `28 ms` on a host, automatically taint the node in Agones (`Unschedulable`) so no new matches land on degraded hardware while active matches finish.
- **Crashed Match Recovery**: Because each match runs in its own OS process (`1` match = `0.02%` of fleet players), a segfault affects at most `20` players; Agones watches process exit, allocates a warm standby DGS in `< 1.5 seconds`, loads the latest 15-second Redis round checkpoint, and clients seamlessly reconnect via UDP session token using the backup relay ticket handed out at match start.

## 💡 Tips & Tricks

- **Anti-Cheat**: Treat clients solely as **dumb input terminals with predictive cameras**: clients send `{move_dir, jump_pressed, view_pitch_yaw}`, never `{new_x, new_y}` or `"I hit Player 4"`. Validate max movement speed per tick on the server and withhold fog-of-war / behind-solid-wall opponent coordinates via server-side Area-of-Interest (AoI) culling to defeat wallhacks at the network layer!
- **Determinism & Debugging**: Record every inbound 12-byte player input frame + RNG seed into an append-only compressed replay blob (`20 players × 30 Hz × 12 B = 7.2 KB/s` → just **`4.3 MB` for a 10-minute match** uploaded to S3 at match end!). It gives you kill-cam replays, esports spectator scrubbing, and 100% reproducible C++ crash debugging.
- **Operations**: Never drain or scale down game server nodes with standard Kubernetes rolling deploys. Mark active match pods immutable (`Allocated`), cordoning older binaries to drain naturally as 15-minute matches conclude while routing new matches to fresh binary pods.
- **Latency**: Use **Fixed-Point or Quantized Bit-Packing** (`x` within a `1,024 m` arena at `1 mm` precision needs `20 bits`, not a `32-bit` or `64-bit` JSON float; yaw angle needs `10–12 bits`), cutting snapshot bandwidth by `4–6×` and keeping 99.9% of snapshots inside a single unfragmented `< 1,200 B` UDP packet.
- **Recovery**: Checkpoint coarse match metadata (scores, inventory deltas, round state—`< 4 KB`) asynchronously to Redis every `15 seconds`. If a game server binary segfaults mid-tournament, the matchmaker spins up a replacement pod in `< 2 seconds` from the last round checkpoint rather than wiping 25 minutes of competitive progress.

## ⚠️ Edge Cases & Gotchas

- **Speed-Hack Packet Flooding**: A modified client sends `120` input packets per second instead of `30`, trying to step its character `4×` faster! Never advance a player's physics *when an input packet arrives*—buffer inputs keyed by tick number and step every player **at most once per authoritative `33.33 ms` server tick**, disconnecting clients whose input clock drifts `> 150 ms` ahead of wall-clock time.
- **Peeker's Advantage vs Behind-Wall Shot Paradox**: Because Shooter A has `50 ms` latency and Target B renders Shooter A with `67 ms` interpolation + has `50 ms` latency, Target B can feel shot `~167 ms` after ducking behind cover on their local screen ("favor the shooter"). Cap server hitbox rewind strictly (`150–200 ms`) and switch high-ping (`> 200 ms`) players to partial server-forward lead requirement so lagging players don't gain an unfair offensive advantage.
- **Float Non-Determinism Across x86 vs ARM (`c7i` vs `c7g`)**: If client prediction runs on x86/Apple Silicon and server simulation runs on Linux Graviton ARM, subtle IEEE-754 FMA (`fused multiply-add`) differences cause minor prediction drift unless client reconciliation blends small `< 5 cm` position errors exponentially over `100 ms` rather than snapping cameras abruptly on `0.001f` rounding differences.
- **NAT Rebinding Mid-Match**: Home routers occasionally change a player's external ephemeral UDP source port mid-game. Authenticate every UDP packet by an unguessable `64-bit SessionId + AEAD Tag` rather than pinning session identity solely to `src_ip:src_port`, updating the peer's return `ip:port` seamlessly whenever a cryptographically valid newer sequence number arrives from a rebound port!
- **End-of-Match Crash Double-Reward Race**: If a match server emits the final `"MatchWon: +25 Elo, +500 Gold"` Kafka message and crashes `10 ms` later before marking Agones `Shutdown`, an automated recovery script must not re-grant rewards. Key every durable ledger write on deterministic `match_id` in PostgreSQL (`PRIMARY KEY (match_id, player_id)` on `match_settlements`).
- **UDP Relay Asymmetric Routing & MTU Blackholes**: Corporate or university networks occasionally pass `64-byte` UDP ping probes while silently dropping `1,150-byte` game snapshots due to PPPoE/VPN tunnel overhead (`MTU < 1,380`). Always exchange a **padded `1,200-byte` MTU probe packet** during the initial connect-token handshake before placing the player into a ranked lobby!

### Simulation Health & SLO Cheat Sheet

| Operational Signal | Healthy Production Target | Degradation Threshold (Auto-Cordon Host) |
| :--- | :--- | :--- |
| **Server Tick Duration (`30 Hz` = `33.33 ms`)** | `p50 <= 14 ms`, `p99 <= 22 ms` | `> 2%` of ticks exceeding `28 ms` |
| **Client Snapshot Loss (Post-Relay)** | `< 0.5%` | `> 3%` across multiple ISPs on one relay POP |
| **Client Prediction Correction Error** | `< 3 cm` (`99%` smooth blend) | `> 25 cm` hard rubber-band snaps/minute |
| **Progression Settlement Lag (Kafka → DB)** | `p99 < 1.5 seconds` after match end | `> 15 seconds` consumer lag |

## 🧠 Spot the Architecture Flaw

A studio launches a 20-player 30 Hz arena game running inside containerized Go match servers on Kubernetes:
- Each pod hosts **10 concurrent matches** sharing a Go runtime (`GOMAXPROCS=4`) with Kubernetes resource settings `requests.cpu: 2000m`, **`limits.cpu: 4000m`**.
- Movement and snapshots stream over **WebSockets (TCP)** as gzipped JSON (`~2,200 bytes` per snapshot broadcast to each player).
- Whenever any player picks up coins or scores a kill, the tick loop calls Redis `HINCRBY match:{id}:scores` (`1.5 ms` p50, `45 ms` p99 during Redis `BGSAVE` or network blip) synchronously before sending the tick's snapshots.

Players with normal `40 ms` fiber connections report violent `200 ms` stutter freezes every few seconds, even when average pod CPU shows only `55%`. Identify the **four root causes** and exact architectural fixes.

<details>
<summary>Check your reasoning</summary>

1. **Kubernetes `limits.cpu: 4000m` CFS Quota Throttling**: With 10 matches + Go GC threads waking simultaneously across 4+ threads, the pod burns its `400 ms` CPU slice inside the first `40 ms` of a `100 ms` Linux CFS period—and the kernel **freezes the entire container for the remaining `60 ms`** (`2` full game ticks dead!) even though average CPU reads `55%`! **Fix**: Remove `limits.cpu` on latency-critical DGS pods (use guaranteed/dedicated CPU pinning, 1 match per isolated core) and eliminate per-tick heap allocations (arena/object pools or Rust/C++ ECS) so GC pauses drop to zero.
2. **WebSockets (TCP) + `2,200 B` Multi-MTU Packet Fragmentation**: `2,200 B` JSON frames split across `2` TCP/IP `1,500 B` MTU packets. Any single lost packet stalls *all* subsequent ticks in the OS TCP socket buffer for `2× RTT` (`80–200 ms` Head-of-Line blocking). **Fix**: Switch to **unreliable-sequenced UDP** with quantized binary per-client ACKed delta encoding (`~300–400 bytes`, strictly `< 1,200 B` single-MTU datagrams).
3. **Synchronous Redis I/O Inside the `33.33 ms` Tick Loop**: Calling Redis synchronously (`10` matches × frequent kills/pickups) couples every frame directly to network tail latency—a single `45 ms` p99 Redis `BGSAVE`/network hiccup immediately overflows the `33.33 ms` tick budget. **Fix**: Hold authoritative match scores purely in process memory during gameplay and flush checkpoints/settlements asynchronously off-thread via a lock-free ring buffer.
4. **10 Matches Sharing One Process Blast Radius**: A single crash or noisy teamfight in Match #3 spikes GC and takes down all `200` players across all 10 matches simultaneously. **Fix**: Run **1 match per isolated process** managed by Agones.

</details>

**Related lesson** · [Load balancing](/architecture/17-load-balancing)
