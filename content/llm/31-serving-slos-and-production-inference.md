---
title: "31 — Serving, SLOs, and Production Inference"
description: "How production LLM clusters turn quantized weights into reliable user streams: TTFT vs TPOT, goodput, admission control, chunked prefill, disaggregated prefill/decode, and prefix-aware routing."
section: "Inference"
tags: ["serving", "slos", "inference", "vllm", "sglang", "batching"]
---

# 31 — Serving, SLOs, and Production Inference

💡 **In plain English**: Throughput (aggregate tokens/sec) is a vanity metric; goodput (requests that met TTFT + TPOT) is what users feel. The four levers: chunked prefill so a new 12k prompt doesn't stall decoders, P/D disaggregation for hard SLAs, prefix-aware routing so shared 4,000-token system prompts hit warm KV cache at 90%+, and admission control that rejects over-capacity requests before they get stuck.

In [29 — Inference Systems: KV Cache, Batching, Speculation](/llm/29-inference-systems-kv-batching-speculation) and [30 — Quantization and Compression](/llm/30-quantization-and-compression), you learned how paged KV caches, continuous batching, and low-bit formats make single-GPU execution fast. Now comes the moment every LLM builder faces when opening an endpoint to real users: **a cluster dashboard proudly reporting 3,800 tokens per second while furious users complain that chat feels frozen**.

How can throughput look heroic while user experience collapses? Because an LLM request is not a uniform web query like fetching a database row—it is a two-phase physical workload (a massive compute-heavy prompt **prefill** followed by hundreds of memory-bound **decode** steps) competing for finite paged KV memory blocks across wildly uneven request lengths. Packing too many concurrent prompts onto a GPU raises aggregate tokens per second right up until a 16,000-token document upload stalls 40 active chat streams for half a second, exhausting KV blocks and triggering preemption cascades. Mastering **Service Level Objectives (SLOs)**, **goodput**, **admission control**, **chunked/disaggregated scheduling**, and **prefix-aware routing** is how Staff Engineers turn raw model weights into a rock-solid production service.

::request-flow{steps="Request Arrival/Admission Gate/Batch Scheduler/Token Stream" actions="Budget,Schedule,Stream" notes="Start the TTFT clock the instant bytes hit the edge router so queue wait is never hidden from latency metrics.|Verify prompt length plus requested output budget against context limits and free paged KV blocks before admitting work.|Interleave chunked prefills with active decode steps while routing shared system prompts to warm prefix caches.|Emit tokens unbuffered as each step completes and reclaim KV blocks immediately on timeout or client disconnect."}
::

## Quick Thought Experiment

Your team runs a customer-facing assistant with two strict Service Level Objectives (SLOs):
- **Time to First Token (TTFT)** must be **500 ms or less**.
- **Time Per Output Token (TPOT)** must be **35 ms or less** (~28.6 streamed tokens/sec per user).

During a 10-second traffic burst, your server finishes **100 requests**. Every request had a **2,000-token prompt** and generated **100 output tokens**. Looking closely at the logs:
- **55 requests** started streaming in `240 ms` with `26 ms` between tokens.
- **45 requests** waited in queue behind long prefills, starting in `920 ms` with `42 ms` between tokens.

An engineer posts in Slack: *"Our GPU handled `(2,000 + 100) × 100 / 10 = 21,000 tokens/sec` and `10.0 requests/sec`—capacity looks great!"* Identify **two major measurement fallacies** in that Slack post and compute the cluster's actual **SLO goodput**.

<details>
<summary>Check your reasoning</summary>

1. **Fallacy 1 — Mixing Prefill and Decode into "Tokens/Sec"**: Of the 210,000 total tokens processed, `200,000` were input prompt tokens processed in parallel matrix multiplications during prefill, while only `10,000` (`100 × 100`) were generated output tokens (`1,000 output tokens/sec`). Adding prompt tokens to generated tokens inflates "generation throughput" by 21x and tells you nothing about either prefill latency or streaming speed!
2. **Fallacy 2 — Reporting Raw Throughput Instead of Goodput**: Raw throughput counts all `100 requests / 10 s = 10.0 req/s`, even though nearly half of those users experienced a sluggish `920 ms` start delay and choppy `42 ms/token` streaming.
3. **True SLO Goodput**: **Goodput** counts *only* completed requests that satisfied *every* clause of the SLO (`TTFT ≤ 500 ms` AND `TPOT ≤ 35 ms`). Only 55 of the 100 requests met both bars, so true goodput is **`55 / 10 s = 5.5 req/s`** (or `550 SLO-compliant output tokens/sec`). Sizing your fleet around `10.0 req/s` under-provisions hardware by nearly half!

</details>

---

## 1. The Two Clocks Users Actually Feel: TTFT, TPOT, and Goodput

When a human or an automated agent calls an LLM API, latency splits into two completely independent perceptual and hardware regimes:

1. **Time to First Token (TTFT)**: Wall-clock time from the instant the HTTP request arrives at your edge gateway until the very first generated token leaves the server. TTFT equals **Queue Wait + Tokenization + Prompt Prefill Compute + 1st Decode Step**. Humans perceive TTFT as *"Is this system alive and responsive?"* For voice assistants, TTFT above `300 ms` feels unnatural; for interactive chat, `500–800 ms` is typical; for background batch extraction, seconds are fine.
2. **Time Per Output Token (TPOT) and Inter-Token Latency (ITL)**: Once streaming begins, **ITL** is the exact gap between consecutive emitted tokens (`t_2 - t_1`, `t_3 - t_2`, …), and **TPOT** is a request's average ITL across its completion. Because humans read roughly 4–6 words per second (~6–8 tokens/sec, or `125–160 ms/token`), a smooth `25–35 ms` TPOT feels brisk and effortless.

### Why Average TPOT Hides Stalls (The p99 ITL Trap)

Suppose a request generates 100 tokens: 99 tokens arrive cleanly every `20 ms`, and then on token 50, another user submits a huge unchunked 12,000-token prompt onto the same GPU. Your decode batch pauses for **`700 ms`** while the GPU crunches that prefill!
- Total decode time: `(99 × 20 ms) + 700 ms = 2,680 ms`.
- **Mean TPOT**: `2,680 ms / 100 = 26.8 ms` — looks comfortably under a `35 ms` target!
- **p99 Inter-Token Latency (ITL)**: **`700 ms`** — every active user on that GPU visibly watched their text stream freeze mid-sentence for nearly three-quarters of a second!

Always track **p50 and p99 TTFT**, **p50 and p99 ITL**, and **SLO Goodput** simultaneously:

| Load Regime (Single 80 GB GPU, 8B FP8) | Active Concurrency | Raw Output Throughput | TTFT (p50 / p99) | ITL (p50 / p99) | Goodput (`TTFT ≤ 500 ms`, `ITL p99 ≤ 45 ms`) |
|---|---|---|---|---|---|
| **Underloaded** | 4 streams | 340 tok/s | 65 ms / 110 ms | 12 ms / 18 ms | **340 tok/s** (100% compliant, idle GPU) |
| **Sweet Spot (Knee of Curve)** | 32 streams | 1,680 tok/s | 140 ms / 390 ms | 19 ms / 38 ms | **1,680 tok/s** (100% compliant, high efficiency) |
| **Overloaded (Throughput Trap)** | 128 streams | 2,450 tok/s | 480 ms / 1,950 ms | 52 ms / 410 ms | **310 tok/s** (87% of users violate SLO!) |

Notice how pushing concurrency from 32 to 128 made the benchmark chart climb from `1,680` to `2,450 tok/s` while **goodput crashed from `1,680` down to `310 tok/s`**. Production capacity planning lives at the knee of the goodput curve, never at peak unbounded throughput.

---

## 2. Admission Control, Context Caps, and KV Block Budgeting

Why not just accept every incoming request into an infinite in-memory queue until the GPU catches up? Because in an interactive LLM service, **an unbounded queue converts temporary traffic spikes into permanent 100% SLO failure**. If 200 requests pile up behind a 3-second queue wait, *every single request* misses a 500 ms TTFT target even after the spike subsides—and half those callers have already timed out and triggered automated retries, doubling the overload!

A production inference gateway enforces three strict **admission control** checks before a request ever touches the GPU scheduler:

1. **Context Window Ceiling (`max_model_len`)**: Total sequence length equals **Raw User Tokens + System Prompt Tokens + Chat Template Framing Tokens + Requested `max_tokens`**. Remember from [14 — Tokenization](/llm/14-tokenization) and [24 — Supervised Fine-Tuning and Chat Templates](/llm/24-supervised-fine-tuning-and-chat-templates) that role headers (`<|start_header_id|>assistant<|end_header_id|>`) and tool schemas consume real tokens! If an engine is configured for `max_model_len = 8,192`, a 7,800-token prompt requesting `max_tokens = 512` needs `8,312` slots and must be rejected immediately with a clear `HTTP 400 Context Length Exceeded` error—never silently truncated from the middle or left without explicit caller opt-in, because silent truncation deletes system instructions or question endings.
2. **Physical Paged KV Block Budget**: Even when a request fits `max_model_len`, the GPU may not have enough free physical KV memory right now! Let us work through the exact block math on an 80 GB GPU running a 70B INT4 model:
   - **VRAM Allocation**: `36.4 GB` weights + `3.6 GB` activation workspace / CUDA graphs = `40.0 GB` fixed overhead, leaving **`40.0 GB` for the Paged KV Pool**.
   - **Block Granularity**: Suppose the engine allocates KV cache in pages of `16 tokens per block`. With FP8 KV cache on our 70B GQA model (`160 KB per token` from Chapter 30), each 16-token block occupies `16 × 160 KB = 2.5 MB`.
   - **Total Pool Capacity**: `40,000 MB / 2.5 MB = 16,000 blocks` (`256,000 total tokens` across all concurrent users).
   - If 14 active long-context agents already hold `15,200 blocks`, only `800 blocks` (`12,800 tokens`) remain free. Admitting ten new 4,000-token streams at once guarantees mid-generation memory exhaustion!
3. **Bounded Queue Depth & Fast Backpressure**: When queue wait estimation or pending KV demand crosses your TTFT budget, shed excess load fast (`HTTP 429 Too Many Requests` with jittered retry headers) or route overflow to burst replicas rather than letting active streams starve.

### What Happens When KV Memory Runs Out Mid-Decode? (Preemption)

Because nobody knows in advance whether a user prompt will stop generating after 15 tokens or run all the way to `max_tokens = 4,096`, serving engines allocate KV blocks **optimistically** one page (16 tokens) at a time as generation grows. If 30 concurrent streams all happen to generate unusually long answers simultaneously and free blocks hit `0`, the scheduler must **preempt** a running request using one of two costly mechanisms:
- **Recompute Preemption**: Evict the victim sequence's KV blocks entirely; once other requests finish and free memory, re-run full prefill on the victim's original prompt *plus* every token it had generated so far.
- **Swap Preemption**: Copy gigabytes of the victim's KV blocks across PCIe into host CPU RAM, then copy them back later.

Either way, the preempted user suffers a sudden `500–2,000 ms` mid-stream freeze (a massive p99 ITL spike), and aggregate cluster compute efficiency drops. Keeping a KV watermark buffer and enforcing sensible route-level `max_tokens` caps prevents chronic preemption thrashing.

---

## 3. Batching Dynamics and How Today's Serving Architectures Differ

Every modern LLM serving engine (such as **vLLM**, **SGLang**, and **TensorRT-LLM**) replaces naive single-request scripts with an operating-system-style memory manager and iteration-level scheduler. Over the past few years, serving architectures evolved rapidly to eliminate the tug-of-war between compute-heavy prefill and latency-sensitive decode:

| Architecture / Scheduling Technique | How It Works | Memory / Compute Tradeoff | When Pros Use It Today | Failure Mode if Misused |
|---|---|---|---|---|
| **Static Batching (Legacy)** | Pads `B` prompts to the longest sequence, prefills together, and holds all `B` slots locked until the *longest* answer hits `EOS` | Wastes up to 70% of GPU cycles waiting on stragglers and computing padding tokens | Offline batch evaluation scripts only — **never** live multi-user APIs | One 2,000-token response blocks 15 finished 30-token responses from freeing GPU slots |
| **Continuous (Iteration-Level) Batching** | Evaluates finished `EOS` tokens at *every single decode step*, immediately evicting finished streams and slotting new requests in | 3x–8x higher throughput; however, slotting a full unchunked prefill pauses active decodes | Baseline foundation inside all modern engines (vLLM, SGLang, TRT-LLM) | Without prefill chunking, long incoming prompts cause severe p99 ITL hitches for active streams |
| **Chunked Prefill** | Slices a long incoming prompt (e.g., 16,384 tokens) into fixed token budgets (e.g., 512 or 1,024 tokens per step) piggybacked alongside active decode tokens | Keeps GPU Tensor Cores saturated during decode while capping per-step latency spikes | Default production setting for mixed short/long traffic on unified GPU pools | Chunk size too tiny (`64`) underutilizes prefill Tensor Cores and inflates TTFT; too huge (`8192`) breaks ITL SLOs |
| **Prefill / Decode (P/D) Disaggregation** | Splits the cluster into dedicated **Prefill GPUs** (optimized for max compute TFLOP/s) and **Decode GPUs** (optimized for HBM bandwidth & large batch), streaming computed KV caches over NVLink/RDMA | Eliminates prefill-on-decode interference completely; allows independent tensor/expert parallelism per phase | High-scale enterprise clusters with strict TTFT + ITL SLOs and heavy long-context / MoE traffic | Slow interconnect (standard TCP Ethernet without RDMA) makes KV cache transfer slower than recomputing prefill locally! |
| **Prefix-Aware Radix Caching** | Stores KV blocks in a shared Radix tree indexed by token-sequence hashes so requests sharing prefixes skip redundant prefill FLOPs | Cuts TTFT by 5x–10x and saves KV VRAM on shared system prompts, RAG docs, and multi-turn chat | Agents, tool-heavy apps, few-shot pipelines, and multi-turn chat (SGLang RadixAttention, vLLM APC) | Round-robin load balancers scatter identical prefixes across replicas, destroying cache hit rates |

### Tracing the Batch-Size Pareto Frontier

To see why you cannot pick batch size without looking at your TPOT SLO, trace an actual decode step timing curve on a single GPU as active batch size `B` grows:

- **`B = 1`**: Step takes `13.0 ms` → User TPOT = **`13.0 ms`** (`77 tok/s` for 1 user; `77 tok/s` total GPU throughput).
- **`B = 8`**: Step takes `16.5 ms` → User TPOT = **`16.5 ms`** (`61 tok/s` per user; `485 tok/s` total GPU throughput).
- **`B = 32`**: Step takes `28.0 ms` → User TPOT = **`28.0 ms`** (`36 tok/s` per user; `1,143 tok/s` total GPU throughput — **meets a 35 ms SLO!**).
- **`B = 64`**: Step takes `44.0 ms` → User TPOT = **`44.0 ms`** (`23 tok/s` per user; `1,455 tok/s` total GPU throughput — **violates a 35 ms SLO!**).

Setting `max_num_seqs = 32` sacrifices 21% of theoretical max token throughput (`1,143` vs `1,455 tok/s`) in exchange for guaranteeing **100% TPOT compliance**. That is an explicit engineering dial, not an accident.

### Millisecond-by-Millisecond: Why Chunked Prefill and P/D Disaggregation Save p99 ITL

Watch what happens at `t = 0 ms` when **24 active chat users** are smoothly streaming answers (`20 ms` per decode step) and **User 25** suddenly submits a massive **12,000-token contract** requiring `360 ms` of total prefill compute:

| Scheduling Policy | What Happens on the GPU (`t = 0` to `450 ms`) | Active Users 1–24 Peak ITL Hitch | User 25 TTFT | SLO Outcome (`TTFT ≤ 500 ms`, `ITL ≤ 40 ms`) |
|---|---|---|---|---|
| **Unchunked Continuous Batching** | Pauses all 24 decodes at `t = 0`; runs monolithic 12k prefill (`0–360 ms`); resumes 25-user decode at `t = 360 ms` | **`380 ms` freeze!** (Violates 40 ms SLO by 9.5x) | `380 ms` | **Fails** — 24 active streams visibly stutter |
| **Chunked Prefill (`1,000 tok/step`)** | Runs 12 mixed steps; each step piggybacks `1,000` prefill tokens (`~30 ms`) + `24` decode tokens (`~6 ms`) = **`36 ms/step`** | **`36 ms`** (Smooth streaming preserved!) | `12 × 36 ms = 432 ms` | **Passes Both!** Smooth trade of +52 ms TTFT for 10x lower ITL hitch |
| **Prefill / Decode Disaggregation** | **Prefill GPU** crunches 12k prompt (`0–360 ms`) and streams KV over RDMA (`15 ms`) to **Decode GPU**, which never paused its `20 ms` decode loop! | **`20 ms`** (Zero interference!) | `360 + 15 + 20 = 395 ms` | **Passes Both with Headroom!** Ideal for high-scale clusters |

---

## 4. Prefix-Aware Load Balancing Across Multi-Replica Clusters

Inside a single GPU worker, automatic prefix caching is magical: if your agent sends an **8,000-token prefix** (system instructions + 25 JSON tool schemas + retrieved project context) followed by a **150-token user turn**, a warm cache hit turns an `8,150-token` prefill (`~420 ms`) into a **`150-token` delta prefill (`~18 ms`)**—a **23x TTFT speedup** and 23x lower prefill compute!

Now scale that service out to **16 GPU replicas** behind a standard cloud Round-Robin or Least-Connections HTTP load balancer. What happens?
- User Turn 1 lands on Replica 3 (computes and caches the 8,000-token prefix).
- User Turn 2 lands on Replica 11 (**cache miss!** Recomputes all 8,000 tokens and stores a duplicate 2.5 GB KV copy).
- Across 16 replicas and dozens of distinct tenant documents, cache hit rates plummet toward `1 / 16` (`~6%`), wasting 94% of KV cache memory on duplicate prefixes!

Production LLM routers use **Load-Aware Prefix Routing**:
1. The router tokenizes (or hashes canonical byte/token chunks of) the leading prefix—for example, hashing blocks of 256 tokens—and tracks which replicas hold warm Radix tree prefixes (or uses consistent hashing on the prefix key).
2. Requests matching a warm prefix route preferentially to that replica, boosting cluster-wide prefix hit rates from `12%` to **`80–95%`**.
3. **Crucial safeguard — Bounded Load Fallback**: If 500 concurrent requests suddenly share the *exact same* viral document or tenant system prompt, blind sticky hashing sends all 500 requests to Replica 3, melting its queue while Replicas 1–2 and 4–16 sit completely idle! A pro router checks target queue depth / free KV watermark: once Replica 3 hits its concurrency ceiling, overflow spills cleanly onto a secondary replica (paying a one-time 420 ms prefill to warm a second cache copy rather than suffering a 15-second queue stall).

### How Modern Production Serving Stacks Divide Responsibility

Unlike a research notebook that loads weights into a single Python loop, a production inference cluster separates duties cleanly across four architectural layers:

| Layer | Representative Tools | Primary Responsibilities | What Breaks If Misconfigured |
|---|---|---|---|
| **1. Edge Gateway & Prefix Router** | Envoy / Rust LLM Router, vLLM Production Stack, SGLang Router | Stamps true arrival clock, enforces auth & per-tenant token budgets, hashes leading prefixes, routes with load-bounded affinity | Round-robin routing wipes out multi-replica KV cache hits; buffered proxies break token streaming |
| **2. Engine Scheduler & KV Allocator** | vLLM, SGLang, TensorRT-LLM | Manages PagedAttention block tables, Radix prefix trees, chunked-prefill budgets, continuous batching, and preemption | Oversized `max_num_seqs` breaks TPOT SLOs; unchunked long prefills spike p99 ITL across all users |
| **3. Fused GPU Execution Runtime** | FlashAttention-3, FlashInfer, Marlin W4A16, FP8 CUTLASS, CUDA Graphs | Executes zero-overhead graph-captured decode steps, paged attention reads, and tensor/expert-parallel NCCL collectives | Missing warmup forces live customers to pay 10-second JIT kernel compilation on first requests |
| **4. Lifecycle & Telemetry Control Plane** | Kubernetes probes, Prometheus/OTel histograms, Autoscaler | Separates liveness from warmed readiness, propagates client disconnect aborts, autoscales on queue depth + KV utilization (never CPU%!) | Scaling on CPU% or average GPU% reacts minutes too late after goodput has already collapsed |

---

## 5. Production Operations: Warmup, Readiness, Streaming, and Cancellation

Shipping an LLM service on Kubernetes or bare-metal GPU nodes introduces four operational traps that traditional stateless microservice Playbooks get completely wrong:

- **Liveness vs Warmed Readiness**: A traditional web container is "ready" in 200 ms once its HTTP port binds. An LLM engine takes 15–90 seconds to stream tens of gigabytes of weights into VRAM—and **even after weights load, it is still not ready!** On the very first real batch sizes, modern engines compile JIT Triton/CUTLASS kernels, capture CUDA Graphs across batch-size buckets (`1, 2, 4, 8, 16, 32...`), and run a dummy max-token memory profile pass. If your load balancer marks the pod ready before running synthetic **warmup prefills and decodes**, the first 20 live customers get slammed with `4,000–12,000 ms` TTFT spikes! Keep **Liveness** lightweight (is the process event loop responsive without hanging?) and gate **Readiness** strictly on completed GPU warmup.
- **Unbuffered Token Streaming**: Streaming Server-Sent Events (SSE) only lowers perceived latency if every hop along the network path flushes immediately. A single NGINX ingress, API gateway, or corporate proxy configured with default response buffering (`proxy_buffering on`) will silently hoard all 400 generated tokens in RAM for 11 seconds and dump them in one burst—making user-observed TTFT equal to full end-to-end completion time!
- **Client Cancellation and Zombie Generation**: Suppose a user submits a prompt with `max_tokens = 2,048`, reads the first three sentences (`80 tokens`), sees it isn't what they wanted, and clicks **Stop** (or closes the browser tab). If your API gateway drops the client socket *without* propagating abort cancellation down into the vLLM/SGLang scheduler, the GPU continues generating the remaining `1,968` unwanted tokens for the next 55 seconds—burning compute and pinning gigabytes of KV cache blocks while real waiting users get `429` errors!
- **Calculated Server-Side Deadlines**: Never rely on an arbitrary flat 60-second HTTP timeout. Compute dynamic request budgets from your SLO (`TTFT_budget + requested_max_tokens × TPOT_budget + safety_slack`) and enforce explicit `max_tokens` ceilings per API route so a missing stop token ([28 — Decoding and Sampling](/llm/28-decoding-and-sampling)) cannot lease KV blocks indefinitely.

---

## 6. Worked Capacity Planning: Sizing a Production GPU Fleet

How many GPUs do you actually need to buy or reserve for launch day? Beginners divide total daily tokens by peak GPU tokens/sec and under-provision by 3x. Staff Architects size directly from **peak-hour goodput and KV memory ceilings**:

Suppose your product team launches an internal enterprise copilot with these measured traffic and SLO numbers at peak hour:
- **Peak Arrival Rate**: `24 requests/second`.
- **Average Request Shape**: `4,000` shared system/tool prefix tokens + `500` unique user/RAG tokens (`4,500` total prompt) → `250` generated output tokens.
- **Target SLO**: `TTFT p99 ≤ 450 ms` and `ITL p99 ≤ 35 ms`.
- **Measured Single-Replica Goodput** (70B FP8 on a 2×H100 tensor-parallel replica with chunked prefill + prefix routing achieving an **85% prefix hit rate**):
  1. **Active Concurrency Ceiling from TPOT**: At `batch = 40` active sequences, p99 ITL hits `33 ms` (`~30.3 tok/s` per user, or **`1,212 SLO-compliant output tokens/sec`** per replica). Pushing to `batch = 48` crosses `35 ms`, so goodput caps at **40 concurrent streams per replica**.
  2. **KV Memory Check at `batch = 40`**: `40 streams × 4,750 avg tokens × 160 KB/token (FP8 KV) ≈ 30.4 GB`—even less once shared 4,000-token Radix prefix blocks are deduplicated in memory! Fits easily inside the replica's `~80 GB` free KV pool.
  3. **Sustained Request Goodput per Replica**: Each request emits `250` tokens, so one replica completes `1,212 output tok/s ÷ 250 tok/req =` **`4.85 requests/second`**.
  4. **Fleet Replica Count**: To serve `24 req/s` at peak without queueing bursts violating the `450 ms` TTFT SLO, `24 ÷ 4.85 = 4.95` → **`5` active replicas (10 H100 GPUs)**, plus **20–25% burst & `N + 1` node-failover headroom = `7` replicas (`14 H100 GPUs`)**.

Notice how clean and auditable that sizing chain is: **ITL SLO → max batch size → KV block fit check → goodput req/s per replica → burst/failover margin**.

---

## 💡 Tips & Tricks

- **Latency Telemetry**: Always stamp request arrival at your **outermost edge ingress** before queue wait and auth/rate-limit checks. Engine-internal TTFT timers start *after* a request enters the batch, making an overloaded 4-second queue look like a pristine 180 ms TTFT on internal dashboards!
- **Serving Latency**: Enable **chunked prefill** (`512` to `2,048` token chunks depending on model size and GPU TFLOP/s) on any unified GPU pool serving mixed prompt lengths—it is the single highest-leverage knob for eliminating p99 inter-token streaming hitches.
- **Prompt Structure for Cache Hits**: Coordinate with application engineers ([Prompt Engineering](/prompt-engineering)) to place **100% static content first** (system prompt → static tool definitions → shared RAG corpus → conversation history → dynamic timestamp / user query *last*). Putting `"Current time: 2026-12-27 00:02:26"` on line 1 of the system prompt invalidates the entire 8,000-token prefix cache on every single second!
- **VRAM Math**: Reserve explicit headroom (`gpu_memory_utilization ≈ 0.90–0.93`) for PyTorch/NCCL communication buffers, CUDA Graph workspaces, and peak chunked-prefill activations rather than pushing KV cache allocation to `0.99` and triggering sudden out-of-memory crashes under long prefills.
- **Architecture Choice**: Never serve multi-user production traffic with a raw single-process research decoding loop inside a web handler. Keep offline reference loops exclusively in CI parity tests to verify that your vLLM/SGLang template and token IDs match training bit-for-bit.
- **Observability Logging**: Log structured per-request records containing `request_id`, `prompt_tokens`, `cached_prefix_tokens`, `output_tokens`, `queue_wait_ms`, `ttft_ms`, `tpot_mean_ms`, `itl_p99_ms`, and `finish_reason` (`stop`, `length`, `abort`, `error`). Watching `finish_reason = length` spike immediately catches runaway repetition loops or broken EOS templates!

---

## ⚠️ Edge Cases & Gotchas

- **Timestamp / UUID Poisoning at Position 0**: Injecting a unique `request_id`, user name, or per-second clock timestamp at the very start of the system prompt shifts rotary positions and causal conditioning for every subsequent token, reducing prefix cache reuse from `90%` to **`0.0%`** instantly. Move dynamic per-request metadata to the end of the prompt right above the final user turn.
- **Silent Reverse-Proxy SSE Buffering**: Cloud load balancers, NGINX (`X-Accel-Buffering`), and compression middlewares (`gzip` waiting to fill a 4 KB buffer!) routinely buffer small 15-byte SSE token chunks. Verify streaming from an *external* client network over TLS by confirming inter-chunk arrival timestamps match engine ITL.
- **Chat Template Token Overflow**: Callers often count raw characters or raw prompt tokens client-side (`8,100 tokens <= 8,192`), unaware that server-side chat templating wraps tool definitions and multi-turn headers in an extra `180` special tokens—causing cryptic 400/500 errors at the context boundary. Document and expose a token-counting endpoint using the exact server chat template.
- **Stop-String vs Stop-Token Stall**: When an application uses multi-token text stop strings (like `"</tool_call>"` or `"\nObservation:"`), the engine cannot emit the partial prefix `"</tool_"` to the client until it knows whether the remaining characters complete the stop string—introducing a brief intentional buffering pause right before tool boundaries.
- **Speculative Decoding Under High Concurrency**: Remember from [29 — Inference Systems: KV Cache, Batching, Speculation](/llm/29-inference-systems-kv-batching-speculation) that speculative decoding trades *idle compute FLOPs* for lower single-stream latency by verifying 4–5 draft tokens in parallel. At low batch sizes (`1–8`), it cuts TPOT dramatically; at high concurrency (`batch = 64+`) where the GPU is already compute-saturated, verifying rejected draft tokens *wastes* scarce Tensor Core FLOPs and actually *worsens* cluster goodput! Enable speculation adaptively based on active batch load.
- **Health Check Probes Starving or Lying**: A `/health` probe that only returns `200 OK` from Python marks a GPU whose NCCL tensor-parallel link hung as healthy, blackholing 1/N of cluster traffic; conversely, a health check that runs a real 100-token inference every 2 seconds wastes GPU slots. Use lightweight watchdog heartbeats tied directly to the engine's active GPU step progress counter.

---

## 🧠 Quick Quiz

You operate an 8-replica `vLLM` cluster serving a 70B enterprise coding assistant. Every request shares an identical **6,500-token prefix** (system prompt + repository coding conventions + 18 tool schemas) followed by a short 200-token developer question. Looking at your observability dashboard during peak afternoon hours, you see a baffling combination of metrics:
- **Average GPU compute utilization**: `38%`
- **Mean TPOT**: `24 ms` (well below your `35 ms` target)
- **p99 Inter-Token Latency (ITL)**: **`690 ms`** (users complain the editor cursor freezes repeatedly!)
- **Cluster Prefix Cache Hit Rate**: **`12.4%`**
- **TTFT p95**: **`1,450 ms`** (violating your `500 ms` SLO)

Diagnose the **two exact architectural misconfigurations** causing these numbers and specify how to fix both.

<details>
<summary>Answer</summary>

1. **Misconfiguration 1 — Round-Robin Load Balancing Destroying Prefix Reuse (`12.4% ≈ 1 / 8` replicas!)**:
   - Because requests are sprayed randomly across 8 replicas (or worse, if a dynamic timestamp sits near the start of the prompt), an identical 6,500-token prefix only hits a warm cache roughly 1/8th of the time (`12.5%`). The other 87.5% of requests force full 6,700-token prefills from scratch, inflating p95 TTFT to `1,450 ms` and duplicating identical KV blocks across all 8 GPUs.
   - **Fix**: Verify no per-request timestamp/UUID precedes the static 6,500-token prefix, and replace round-robin routing with **prefix-hash-aware routing (with bounded-load overflow)** so warm prefixes hit at `90%+`, slashing effective prefill down to just the 200-token user delta (`< 40 ms` prefill!).

2. **Misconfiguration 2 — Unchunked Prefills (or Oversized Prefill Chunks) Stalling Active Decodes (`24 ms` Mean TPOT vs `690 ms` p99 ITL)**:
   - Whenever one of those cache-miss 6,700-token prefills executes as a single monolithic forward pass on a replica, every active decode stream on that GPU pauses for `~650+ ms`. Because 98% of decode steps still run in `18–22 ms`, the *mean* TPOT averages out to a deceptive `24 ms`, completely hiding the `690 ms` p99 freeze!
   - **Fix**: Enable **chunked prefill** with a bounded token budget per step (e.g., `1,024` tokens per iteration)—or for extreme scale, separate prefill and decode workers (**P/D disaggregation**)—so no single prefill iteration can ever push step time above your `35 ms` streaming budget.

</details>

---

## Where This Fits Next

### Key Takeaways to Carry Forward

- **Separate TTFT from TPOT/ITL**: Prefill governs start delay (`TTFT`), while decode batch concurrency and prefill interference govern streaming smoothness (`p50` and `p99 ITL`). Never mix prompt and output tokens into one tokens-per-second vanity metric.
- **Optimize for SLO Goodput, not unbounded throughput**: Over-packing concurrency raises raw tokens/sec while crashing the fraction of users receiving timely responses.
- **Enforce strict admission control**: Reject sequences exceeding `max_model_len` (including chat template framing!) up front, cap per-route `max_tokens`, and return fast backpressure (`429`) instead of running infinite queues.
- **Eliminate prefill-decode interference and cache misses**: Pair **chunked prefill** (or **P/D disaggregation**) with **load-aware prefix routing** so shared system prompts hit warm Radix caches without stalling active streams.
- **Gate readiness on GPU warmup and propagate cancellations**: Capture CUDA graphs before taking live traffic, disable reverse-proxy SSE buffering, and immediately free KV blocks when clients disconnect.

A fast, low-latency cluster that meets every millisecond SLO is still worthless if the model quietly regresses on reasoning or memorizes leaked benchmarks. Next, we turn to measuring true model capability without fooling yourself in [32 — Evaluation, Benchmarks, and Contamination](/llm/32-evaluation-benchmarks-and-contamination).
