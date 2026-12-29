---
title: "WhatsApp and connection density"
description: "Separate connection count from messaging capacity."
section: "Case studies"
tags: ["case studies", "socket", "session process", "router", "recipient queue"]
---

# WhatsApp and connection density

## Published engineering account

Rick Reed’s WhatsApp presentation describes scaling simultaneous connections with Erlang and FreeBSD, including work to locate runtime and operating-system bottlenecks.

[Read the engineering source](https://www.erlang-factory.com/upload/presentations/558/efsf2012-whatsapp-scaling.pdf)

## Independent design exercise

Most web engineers learn stateless HTTP scaling: a user clicks a button, NGINX forwards an HTTP request to a Node/Java/Python pod, the response returns in `25 ms`, and the request context vanishes. Real-time messaging flips that physics upside down. To deliver an encrypted chat message, typing indicator, or VoIP ring to 500 million active mobile phones in `<150 ms` without draining phone batteries via constant HTTP polling, your edge fleet must hold **hundreds of millions of stateful TCP/TLS sockets open simultaneously 24/7**.

If you build a chat gateway using a naive thread-per-connection runtime (`1 MB` default OS thread stack + `64 KB` user-space JSON buffers + bloated kernel TCP buffers = `~1.2 MB/socket`), a beefy `64 GB RAM` server runs out of memory at **~45,000 connections**—forcing you to manage **11,000+ gateway servers** for 500 million online devices! Worse, beginners benchmark "1 million idle connections" (`C1M`), celebrate victory, and then watch the entire cluster implode on New Year's Eve when 20% of those sockets wake up simultaneously to exchange group messages, typing events, and mobile Tower-to-Wi-Fi reconnect handshakes.

A Principal Architect separates **idle socket memory density** from **active message routing throughput**, tracks **monotonic connection generations** so zombie TCP disconnects never clobber a freshly reconnected mobile device, and strictly bounds per-recipient outbound queues so slow 2G phones cannot exhaust server RAM.

The following flow and figures are illustrative.

::request-flow{notes="Budget memory for the connection and its buffers.|Track the current connection generation for this device.|Forward messages to the process owning that generation.|Bound the queue and retain a cursor for reconnects." actions="Open,Locate,Deliver,Fan out" fork="3" branch="Second device" reason="Deliver another copy" steps="Socket/Session process/Router/Recipient queue"}
::

::mask-matrix{title="Durability of each checkmark stage" columns="0-check pending, 1-check server ack, 2-check delivered" rows="What is durable,good;sender SQLite outbox,good;ScyllaDB 2-of-3 AZ replicas,good;recipient device SQLite|If the fleet died now,good;sender retries same UUIDv7,good;zero messages lost,good;cursor pull on reconnect|Server inbox at rest,idle;nothing forwarded yet,good;transient envelopes held,good;delivered envelopes purged"}
::

Quick thought experiment: User Alice walks out of her apartment elevator, switching her phone from Home Wi-Fi to 5G cellular. Her phone opens a brand-new TCP connection (`Conn #2`) to `Gateway-B` at `t = 0 ms`, while her dead Wi-Fi socket (`Conn #1`) on `Gateway-A` does not hit its TCP keepalive timeout until `t = 45,000 ms` (`45 seconds` later). At `t = 45,000 ms`, `Gateway-A` cleans up `Conn #1` and executes `DELETE FROM session_registry WHERE user_id = 'alice'`. What silent bug did you just ship?

<details>
<summary>Check your reasoning</summary>

**You just made Alice invisible ("ghost offline") despite having an active, healthy 5G socket!** `Conn #2` wrote `alice -> Gateway-B` into the routing directory at `t = 0 ms`. Forty-five seconds later, the delayed TCP teardown of dead `Conn #1` blindly deleted `alice`'s registry row by `user_id` alone, erasing `Gateway-B`'s live route! Every subsequent message sent to Alice sits undelivered until her app happens to reconnect hours later. Session cleanup **must always use Compare-And-Swap (`CAS`) on a unique `(device_id, connection_generation_id)` tuple**—deleting the route *only* if the registry still points to `Conn #1`!

</details>

## Production Topology & Component Wiring

A high-density real-time messaging platform separates **L4 Direct-Server-Return connection termination, lightweight per-device actor state, generation-aware routing, and transient store-and-forward persistence**:

1. **L4 Direct-Server-Return (DSR) Edge → Ultra-Dense Connection Gateways**:
   - **Wiring**: Mobile App (persistent binary-framed TCP/TLS 1.3 or QUIC socket using compact Noise/Protobuf/XMPP binary frames—never verbose text JSON headers) → **L4 Maglev / IPVS Load Balancer** (preserving real client `source_ip:port` directly to gateway NICs so proxy 65,535 ephemeral port ceilings never exist!) → **Connection Gateway Nodes** (Erlang/Elixir BEAM processes, Rust `Tokio` tasks, or Go goroutines on FreeBSD `kqueue` / Linux `epoll`).
   - **Per-Device Session Actor**: Each authenticated `(user_id, device_id)` socket spawns 1 isolated user-space actor (`~2.5–10 KiB` hibernated heap) owning the file descriptor, a strictly monotonic **`generation_id`** (atomic sequence or Hybrid Logical Clock), and a bounded **`64-slot` outbound frame ring buffer**.
2. **Sharded In-Memory Session & Generation Directory**:
   - Upon authentication on `Gateway-14` with `gen = 1092`, `Gateway-14` writes `(user_id, device_id) -> {gateway: "gw-14", actor_id, gen: 1092}` into a consistent-hashed **In-Memory Routing Directory** (partitioned Erlang Mnesia / Redis Cluster / custom gossip-free sharded RAM table) guarded by **`UPSERT WHERE incoming.gen > stored.gen`**.
   - When an old zombie socket `gen = 1091` eventually hits TCP timeout on `Gateway-02`, its teardown issues **`DELETE WHERE device_id = D1 AND gen = 1091`**, which safely no-ops instead of clobbering `gen = 1092`!
3. **Stateless Message Router & Durable Store-and-Forward Inbox**:
   - When Bob sends an encrypted message (`client_msg_id = UUIDv7`) to Alice or a 64-person group:
     - **Step A (Idempotent Durable Persist)**: Bob's gateway calls the **Message Router**, which writes per-recipient encrypted envelopes into **ScyllaDB / Cassandra** (`PRIMARY KEY ((recipient_user_id, device_id), msg_seq_id)`) with `LOCAL_QUORUM` durability *before* returning the `1-checkmark` `SERVER_ACK` to Bob.
     - **Step B (Multi-Device Live Push + Wakeup Timer)**: The Router queries the Session Directory for all of Alice's linked devices (`Phone`, `Web`, `Tablet`). Online devices receive an internal persistent-gRPC/Erlang-distribution push frame directly to their owning gateway (`<15 ms`); offline devices (or online sockets failing to return an app-level `DELIVERY_ACK` within `10s`) trigger an **APNs / FCM silent wakeup push**.
4. **End-to-End Cursor Advance & Transient Purge**:
   - When Alice's phone decrypts the ciphertext and commits it to local on-device **SQLite**, it emits `DELIVERY_ACK(up_to_seq = 8841)` back up its socket.
   - The gateway forwards the cursor advance to ScyllaDB (deleting transient delivered envelopes so server storage stays tiny regardless of lifetime message history!) and routes the `2-checkmark` delivery receipt back to Bob's active session actor.
5. **Out-of-Band Encrypted Media Blob Offload**:
   - Photos, voice notes, and videos **never traverse the stateful chat socket or ScyllaDB inbox**! Clients encrypt media locally with an ephemeral AES-256-GCM key, upload the ciphertext directly to **Object Storage + CDN** via pre-signed HTTP/3, and send only the `180-byte` `{cdn_url, media_sha256, ephemeral_aes_key, thumbnail_blurhash}` pointer over the chat socket!

### End-to-End Message Delivery State Machine (`0` → `1` → `2` Checkmarks)

Understanding exact failure boundaries requires distinguishing TCP buffer writes from durable inbox commits and on-device SQLite persistence:

- **Clock Icon (Client Outbox Pending)**: Sender's app assigns an immutable `client_msg_id` (`UUIDv7`) locally in SQLite before touching the radio. Retries over flaky 3G/5G reuse this exact `client_msg_id` so server deduplication guarantees idempotent at-most-once inbox insertion.
- **Single Checkmark (Durable Server Inbox Commit)**: Emitted *only* after **ScyllaDB** confirms `LOCAL_QUORUM` persistence across 2 of 3 AZ replicas in the recipient's inbox partition. Even if the sender, router, and recipient gateway all crash 1 millisecond later, zero messages are lost.
- **Double Checkmark (Verified End-Device SQLite Commit)**: Emitted *only* when the recipient's mobile app decrypts the ciphertext, commits plaintext to local device storage, and sends an application-layer `DELIVERY_ACK(msg_seq_id)` frame—triggering server-side inbox cleanup and forwarding the receipt back to the sender.

## Technology Choices & Critical Parameters

Pushing a single bare-metal or large cloud host to **1,000,000–2,000,000 concurrent active sockets** without kernel lock collapse or OOM crashes requires tuning every layer from NIC queues to user-space garbage collection:

| Layer | Technology Choice | Critical Operational Parameters | Failure Cliff at Scale |
| :--- | :--- | :--- | :--- |
| **OS Kernel & TCP Stack** | FreeBSD (`kqueue`) or Linux (`epoll` / `io_uring`) | `fs.file-max = 4000000`, `ulimit -n 3000000`; `net.ipv4.tcp_rmem = "4096 8192 65536"`, `tcp_wmem = "4096 8192 65536"`; bind across **4–16 local VIPs** behind L4 load balancer. | Default Linux `tcp_rmem/wmem` auto-tunes sockets up to `128 KB–4 MB` each: `1M sockets * 128 KB = 128 GB` of unswappable kernel slab memory, triggering kernel OOM! Single IP behind NAT proxies caps at `64k` ephemeral ports without multiple VIPs. |
| **Concurrency Runtime** | Erlang/Elixir BEAM, Rust (`Tokio`), or Go | Per-actor initial heap `~2.5–4 KB`, hibernate/shrink idle connection buffers after `15s` inactivity; zero global GC stop-the-world pauses; lock-free sharded scheduler run queues. | JVM/V8 heaps holding 1M long-lived session objects trigger multi-second Old-Gen GC pauses, freezing heartbeats and disconnecting hundreds of thousands of clients simultaneously. |
| **Keepalive & Mobile Radio** | Adaptive Client Heartbeat + Push Wakeup | Foreground/Wi-Fi heartbeat `45–60s`; background cellular `180–300s` (piggybacked on real frames so active chats send zero synthetic pings); APNs/FCM silent push fallback when OS suspends background socket. | Sending 5-second heartbeats across 100M phones generates **20,000,000 packets/second** of pure empty overhead and keeps mobile 5G modems in high-power state, draining user batteries in 3 hours! |
| **Outbound Backpressure** | Bounded Per-Socket Mailbox + Inbox Cursor | Per-session memory queue cap `64 messages` or `256 KB`; if full (`EAGAIN` / slow TCP window), drop live push, flag session `needs_resync = true`, or close stalled socket so reconnect pulls paginated batch from ScyllaDB via `last_acked_seq`. | Unbounded actor mailboxes for users entering subway tunnels accumulate megabytes of group-chat photos per stalled socket until the entire gateway node crashes with OOM! |

Three subtle kernel and runtime mechanics explain why WhatsApp famously scaled beyond **2 million concurrent connections per server** on Erlang + FreeBSD:

1. **Per-Process Isolated Garbage Collection & Hibernation**:
   - In the Erlang BEAM VM, every connection process owns its own tiny private heap (`~2.6 KiB`). When a chat socket goes quiet for `15 seconds`, calling `erlang:hibernate` compacts its live state down to a few hundred bytes immediately—and when a socket disconnects, freeing its memory is an `O(1)` instant deallocation with **zero global stop-the-world GC scan** across the other `999,999` live sockets!
   - If you build gateways in Go or Rust, achieve the equivalent discipline by pooling read/write `[]byte` buffers (`sync.Pool` / `BytesMut` slab pools)—detaching read buffers back to the pool whenever a socket finishes parsing a frame so idle connections hold **zero user-space read buffer RAM** while parked in `epoll_wait`!
2. **NIC Receive-Side Scaling (`RSS`) & Lock-Free Kernel Polling**:
   - At `100,000+ packets/second`, if all NIC hardware interrupts hit CPU Core 0, Core 0 pegs at `100% SoftIRQ` dropping TCP `SYN` and `ACK` frames while Cores 1–31 sit idle!
   - Production gateways bind multi-queue NICs (`16–32 RSS TX/RX queues`) pinned `1:1` via IRQ affinity across CPU cores, and shard kernel/runtime pollers (`SO_REUSEPORT` listener sockets + sharded `epoll` instances) so packet processing stays lock-free inside per-core L1/L2 caches.
3. **Separating Presence Gossip From Message Routing**:
   - Updating `"Alice is Online"` to all 400 contacts in Alice's address book every time her elevator drops cellular signal generates `400x` write amplification! Instead, pull `"Online / Last Seen"` **lazily via pub-sub subscription** *only* for the exact 1:1 conversation screen a friend currently has open on their display (`< 2%` of contacts at any moment!).

## Capacity & Sizing Math

Let us engineer and size a gateway and routing cluster supporting **50,000,000 concurrent online devices** during a peak global event:

| Capacity Dimension | Per-Node Target (`64 GiB`, `32 vCPU`) | Global Fleet (`64` Gateways + `24` ScyllaDB Nodes) | Bottleneck & Headroom |
| :--- | :--- | :--- | :--- |
| **Concurrent Open TLS Sockets** | `781,250` avg (`1,000,000` failover cap) | **`50,000,000` active devices** | `28%` socket capacity buffer for multi-node drain/failover |
| **Socket RAM Footprint (`32 KiB`/conn)** | `30.5 GiB` @ `1M` sockets (`48.5 GiB` w/ OS + burst) | `1.52 TiB` active socket RAM across fleet | `22 KiB` kernel/TLS + `10 KiB` actor; **`15.5 GiB` (`24%`) free RAM/node** |
| **Idle Heartbeat Traffic (`60s` staggered)** | `33,334 pkt/s` (`16.7k` RX + `16.7k` TX) | `1,666,667 pkt/s` (`< 1.5 Gb/s` global) | Piggybacked on active chat frames; negligible NIC load |
| **Active Message Fan-Out (`250k` msg/s sent)** | `~29,860` outbound chat frames/s (`~95k pkt/s` total) | `1.95M` ScyllaDB inbox writes/s (`RF=3`); `1.91M` live pushes/s | Governed by CPU SoftIRQ / RSS queue steering, *not* `10 Gb/s` NIC! |
| **TLS 1.3 Reconnect Storm Ceiling** | **`45,000` handshakes/s** max (`0.4 ms` CPU/handshake) | `2.88M` handshakes/s fleet-wide | Unjittered `1M`-client drop takes `22+ s` CPU—**client jitter mandatory!** |

Walk through the four calculations every real-time infrastructure architect must verify before launch:

1. **Per-Gateway Memory Budget (Targeting `1,000,000` Sockets per `64 GiB RAM` Node)**:
   - Kernel TCP socket struct + tuned `8 KB` RX + `8 KB` TX buffers + kernel TLS state: **`22 KiB / connection`**.
   - User-space session actor state + framing parser + hibernated stack: **`10 KiB / connection`**.
   - Total per idle/lightly-active socket: `22 + 10` = **`32 KiB / socket`**.
   - Memory for **1,000,000 sockets**: `1,000,000 * 32 KiB` $\approx$ **`30.52 GiB`**.
   - Add OS kernel base + routing table cache (`6 GiB`) + active burst buffer headroom for 5% simultaneously transmitting sockets (`12 GiB`) = **`48.5 GiB` total**, leaving **`15.5 GiB` (`~24%`) safety margin** on a `64 GiB` host!
2. **Fleet Count (`N + 28%` Failover & Drain Headroom)**:
   - Minimum gateways at `1M` sockets/node: `50,000,000 / 1,000,000` = **`50 nodes`**.
   - Provision **64 Gateway Nodes** across 3 AZs (`~781,250 sockets/node` normal load) so losing an entire rack or draining 6 gateways for kernel patching never pushes surviving hosts past `1,000,000` sockets.
3. **Packet Rate: Heartbeats vs. Active Group Fan-Out**:
   - **Heartbeat Baseline** (`60-second` staggered interval across `1M` sockets/node): `1,000,000 / 60` = **`16,667 RX pings/s + 16,667 TX pongs/s = 33,334 packets/s per node`**.
   - **Active Chat & Group Fan-Out**: Across 50M online users, **250,000 messages/second** are sent (`60%` 1:1 chats, `40%` group chats averaging `18` recipients $\rightarrow$ average `7.8` recipients/message).
   - Inbound writes to ScyllaDB Inbox: `250,000 * 7.8` = **`1,950,000 recipient inbox writes/s`** (`~380 bytes` encrypted payload). Across a **24-node ScyllaDB NVMe cluster** (`RF=3`), each node handles `~243,750` shard-per-core append writes/s cleanly.
   - Outbound socket pushes (`1.95M * 1.4` linked-device factor $\times$ `70%` currently online): **`1,911,000 frame pushes/s`** across 64 gateways (`~29,860 outbound message frames/s` + delivery ACKs $\approx$ **`95,000 packets/s per node`**, `<350 Mb/s` bandwidth).
4. **TLS Reconnect Storm Ceiling (The Hidden CPU Killer)**:
   - A full ECDHE TLS 1.3 handshake + token verification costs `~0.4 ms CPU` vs `0.005 ms` for an established socket frame (**`80x` costlier**). A `32-core` gateway tops out around **`45,000–60,000 new TLS handshakes/second`**. Spreading `800,000` reconnecting phones across **30–45 seconds** via randomized client jitter (`~22,000/s`) keeps CPU healthy and prevents timeout loops.

## Failure Modes: What Happens When You Skip This

1. **Gateway Crash Triggering Synchronized TLS Reconnect Stampede → Cluster Domino Collapse**
   - **Trigger**: `Gateway-12` (`850,000` active phones) kernel-panics during a deploy. All `850,000` mobile SDKs detect `EOF/RST` in the exact same second and immediately call `reconnect(delay = 0ms)` with full TLS handshakes + auth token lookups + unread inbox queries.
   - **Exact Cascade**: Surviving gateways get slammed with `850,000` simultaneous TLS handshakes and `850,000` ScyllaDB inbox queries (`50x` normal rate). CPU hits `100%`, handshakes time out after `5s`, and all `850,000` phones retry *again* in lockstep every 5 seconds—knocking over surviving gateways one after another.
   - **Architectural Fix**: Enforce **full randomized exponential backoff jitter** in clients (`random(500ms, 15000ms)` initial spread + `random(0, min(60s, base * 2^attempt))`), enable **TLS 1.3 stateless session resumption tickets**, and enforce **token-bucket handshake admission rate limits** on gateway listener queues.

2. **Half-Open Zombie TCP Sockets Blackholing Urgent Messages**
   - **Trigger**: A user's phone enters a subway tunnel or suffers a silent carrier NAT drop—no TCP `FIN` or `RST` ever reaches the server. The gateway believes `Conn #1` is alive and writes incoming messages into `Conn #1`'s kernel TCP send buffer without firing an APNs/FCM push notification.
   - **Exact Cascade**: Sender sees 1 checkmark (server received), never 2 checkmarks (recipient delivered), even minutes after the recipient regains 5G signal, until default Linux TCP retransmission timers (`up to 15 minutes`!) finally abort the dead socket.
   - **Architectural Fix**: Set **`TCP_USER_TIMEOUT = 25000` (`25s`)** on every client socket *and* start a `10-second` application-layer `DELIVERY_ACK` timer on every pushed message: if no app `DELIVERY_ACK` arrives within `10s`, immediately fire an **APNs / FCM high-priority wakeup push** while keeping the ciphertext safely in the ScyllaDB inbox.

3. **Mega-Group Typing / Read-Receipt `O(N^2)` Broadcast Explosion**
   - **Trigger**: Product raises maximum group size from `50` to **`1,024` members** without changing presence/typing/read-receipt rules. Someone posts a meme; `300` members open the chat simultaneously, each broadcasting `"read"` and `"typing..."` packets to all `1,024` members.
   - **Exact Cascade**: One message triggers `300 * 1,024` = **`307,200` ephemeral state packets** in 2 seconds! Across thousands of large groups, typing/presence noise drowns real chat messages by `50x`, saturating internal router RPC links.
   - **Architectural Fix**: Enforce **group-size degradation tiers**: disable live `"online/last-seen"` fan-out inside groups `> 50` members, coalesce `"typing"` indicators into at most 1 pulse every `3s` (or disable `> 256` members), and lazy-load per-member read-receipt lists only when a user opens `"Message Info"`.

4. **Stale Disconnect Erasing Replacement Route (Missing Generation CAS)**
   - **Trigger**: Wi-Fi-to-5G handoff opens `gen = 42` on `Gateway-08` before dead Wi-Fi socket `gen = 41` times out on `Gateway-02`; `Gateway-02` runs an unconditional `DEL session:user_99` 45 seconds later.
   - **Exact Cascade**: Active phone stays connected on `Gateway-08` able to *send* outbound messages while all *inbound* messages drop as "recipient offline" until app restart.
   - **Architectural Fix**: Include monotonic `generation_id` in every routing row and execute conditional **`DELETE WHERE user_id = $1 AND device_id = $2 AND generation_id = $3`** (or Redis Lua CAS check) on socket close.

## 💡 Tips & Tricks

- **Performance**: Beware stateful **`permessage-deflate` WebSocket compression**! Default zlib `permessage-deflate` (`windowBits = 15`) allocates **`~256–300 KiB` of sliding-window state *per connection*** (`300 GiB RAM` for 1M sockets!), blowing your memory budget `10x`! Disable stateful per-socket zlib contexts (`server_no_context_takeover`) or compress individual text payloads `> 512 bytes` statelessly using a shared pre-trained **Zstandard dictionary**.
- **Operations**: Never restart or deploy connection gateways simultaneously. Drain gateways smoothly by sending an explicit **`GOAWAY(reconnect_within_ms = 60000)`** control frame to slices of `15,000` connected clients per second so mobile apps gracefully establish a background socket to an updated gateway before closing the old one.
- **Sizing**: Benchmark your gateway fleet against **three orthogonal axes** separately: (1) `C1M` Idle Memory Footprint, (2) Active `Msg/sec` Router Fan-out CPU & SoftIRQ latency, and (3) `Handshakes/sec` Reconnect Storm Recovery. Passing test #1 tells you zero about #2 or #3.
- **Cost**: Offload **100% of binary media attachments** (images, voice notes, documents) to encrypted direct-to-S3/CDN HTTP uploads, passing only a `180-byte` encrypted URL + key pointer through the chat cluster. Keeping gateway frames `< 1 KB` prevents head-of-line socket blocking and slashes chat cluster RAM and ScyllaDB IOPS by `95%`.
- **Latency**: Always persist encrypted messages to the durable inbox **before** acknowledging the sender (`1 checkmark`), and advance deletion/read cursors **only** on explicit end-device `DELIVERY_ACK` (`2 checkmarks`)—never treat `socket.write() == success` as delivered, because kernel send buffers succeed locally even when the physical radio link broke 5 seconds ago!
- **Security**: Bind TLS session resumption keys to an automated **hourly rotating cluster ticket ring** stored purely in volatile RAM (`tmpfs`/process memory, never written to disk) so stolen historical server snapshots cannot decrypt captured past forward-secret (`PFS`) client reconnect handshakes.

## ⚠️ Edge Cases & Gotchas

- **NAT Conntrack & Ephemeral 4-Tuple Exhaustion on Proxies**: A TCP connection is identified by `(client_ip, client_port, server_ip, server_port)`. Incoming clients have millions of unique `client_ip`s (so one server `IP:443` can accept millions of external clients), **EXCEPT** if you put an L7 Reverse Proxy (like NGINX/Envoy) in front of your chat gateway! Proxy-to-Gateway connections share the proxy's internal `source_ip`, hitting the hard **`65,535` ephemeral source-port ceiling** (`EADDRNOTAVAIL`)! Terminate L4 via Direct Server Return (DSR / IPVS) or bind multiple internal source/destination VIPs on proxy upstreams.
- **Synchronized Top-of-the-Minute Cron / Clock Pings**: If client SDKs schedule heartbeats aligned to wall-clock `second == 00` (or reconnect immediately when an ISP flaps a regional submarine cable), 500,000 quiet sockets fire packets within the same `10 ms` window, causing NIC ring-buffer packet drops even though average `packets/s` looks low on 1-minute Grafana charts. Always jitter heartbeat timers per client (`base_interval + random(-10s, +10s)`).
- **Offline User Inbox Tombstone Accumulation in LSM Databases**: Because transient chat inboxes insert messages and delete them seconds later upon `DELIVERY_ACK`, naive row deletes in **Cassandra / ScyllaDB** generate millions of **LSM tombstones** per partition—causing subsequent reconnect inbox reads to scan past 50,000 dead tombstones and time out! Partition inboxes by `(device_id, day_bucket)` or rolling `chunk_bucket` and drop/truncate entire consumed slices cleanly with short `gc_grace_seconds`.
- **Multi-Device End-to-End Encryption (E2EE) Key Fan-Out**: Under Signal-protocol E2EE, the server cannot re-encrypt one payload for Alice's 4 linked devices (`Phone`, `Work Web`, `Home iPad`, `Watch`). Bob's client must encrypt per-device ciphertexts (or sender-key group envelopes); if Alice links a new laptop mid-flight, stale device-list caches cause silent decryption retries unless gateways return atomic **`409 Device-List-Mismatch`** responses prompting Bob's client to fetch Alice's new pre-key bundle and resend cleanly.
- **Linux `conntrack` Table Overflow**: Default Linux `nf_conntrack_max` (`65,536` or `262,144`) silently **drops brand-new TCP `SYN` packets** (`nf_conntrack: table full, dropping packet` in `dmesg`) long before your gateway hits 1,000,000 sockets! Either bypass connection tracking entirely (`NOTRACK` raw iptables/nftables rule on port `443`) on dedicated public chat gateways or raise `nf_conntrack_max` above `4,000,000`.

## 🧠 Spot the Architecture Flaw

A gaming chat company deploys **10 Go WebSocket Gateway VMs** (`64 GB RAM`, `16 vCPU` each) behind **2 NGINX L7 Reverse Proxies** (each proxy has **1 internal private IP** connecting upstream to each of the 10 Go Gateways on port `8080`) to serve **1,500,000 concurrent players** (`150,000 sockets/gateway`). To save mobile bandwidth, engineers enable stateful WebSocket **`permessage-deflate`** (default `windowBits = 15` sliding window on both RX and TX) and allocate an unbuffered Go channel + goroutine writer with a `10,000-message` buffered channel (`chan []byte`) per connected player.

Identify **three lethal physical limits** that prevent this system from ever reaching 1,500,000 players, and provide the exact fixes.

<details>
<summary>Check your reasoning</summary>

**All three limits blow up well before 1.5M users:**

1. **Hard 4-Tuple Ephemeral Port Exhaustion at `~128,000` Total Connections**:
   Each NGINX L7 proxy has only **1 internal source IP** talking to each Go Gateway's single `IP:8080`. Each `(proxy_ip, gateway_ip, 8080)` pair is physically limited to **`~64,000` ephemeral source ports** (`ip_local_port_range`).Wait: 2 proxies $\times$ 10 gateways $\times$ `64,000` ports = `1,280,000` theoretical ceiling across the *entire* fleet (already `< 1,500,000`!), and losing 1 proxy instantly drops the fleet ceiling to **`640,000` sockets**, rejecting over half your players with `502 Bad Gateway (Cannot assign requested address)`!
   - *Fix*: Replace L7 NGINX proxying with **L4 IPVS / Maglev Direct Server Return** (preserving real client source IPs directly to gateways) or attach **4–8 internal source IPs** (`proxy_bind` split-IP pool) per proxy.
2. **Stateful `permessage-deflate` Memory Explosion (`~45 GiB` per 150k sockets)**:
   Default zlib `windowBits = 15` retains **`~256–300 KiB` of sliding window state per connection** (`RX + TX`). At 150,000 sockets per gateway, compression buffers alone consume $150,000 \times 300 \text{ KiB} \approx \mathbf{43 \text{ GiB}}$ *before* counting Go structs, TLS buffers, and kernel TCP memory—leaving zero headroom on `64 GB` VMs if one node fails over!
   - *Fix*: Enable `server_no_context_takeover` / pooled stateless Zstandard compression only for payloads `> 512 bytes`, dropping idle per-socket overhead below `32 KiB`.
3. **10,000-Slot Channel Slice + Slow-Client OOM**:
   Even an *empty* `make(chan []byte, 10000)` pre-allocates a `10,000 * 24-byte` Go slice header array = **`240 KB` per socket** immediately upon connect ($150,000 \times 240 \text{ KB} = \mathbf{36 \text{ GB RAM}}$ burned on empty channel backing arrays alone!), and stalling sockets holding actual payloads easily OOM the host.
   - *Fix*: Bound per-socket outbound buffers to **`32–64` slots** (`~1.5 KB`), falling back to durable inbox cursor resync when a client stalls.

</details>

**Related lesson** · [Stateless sessions](/architecture/18-stateless-sessions)
