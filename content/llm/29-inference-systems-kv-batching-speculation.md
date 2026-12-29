---
title: "29 — Inference Systems: KV Cache, Batching, Speculation"
description: "Why LLM serving is two different hardware problems: prefill vs decode rooflines, exact KV cache sizing across MHA/GQA/MLA, PagedAttention, RadixAttention prefix caching, continuous batching, chunked prefill, prefill-decode disaggregation, and EAGLE speculative decoding."
section: "Inference"
tags: ["kv-cache", "batching", "paged-attention", "speculative-decoding", "prefill", "inference"]
---

# 29 — Inference Systems: KV Cache, Batching, Speculation

Where do inference systems sit in the journey of building an LLM? You now have an aligned model ([26 — Alignment: RLHF, DPO, and GRPO](/llm/26-alignment-rlhf-dpo-grpo)) and a calibrated sampler ([28 — Decoding and Sampling](/llm/28-decoding-and-sampling)). On your laptop or a single test script with one user, everything works. Then you deploy your 8B model onto an expensive H100 (`80 GB` HBM3, `3.35 TB/s` memory bandwidth, `989 TFLOPS` BF16 compute) and point 200 concurrent users at it.

💡 **In plain English**: Serving an LLM is really running two opposite programs through the same GPU. Prefill (reading the user's prompt) is a heavy batch matrix crunch that saturates Tensor Cores. Decode (generating the answer one token at a time) is a tiny vector multiply that starves Tensor Cores, waiting on memory bandwidth to stream weights out of GPU memory. Every modern serving innovation is a trick to keep Tensor Cores fed during the slow decode phase.

Without a specialized LLM inference engine, disaster strikes immediately:
- Naive batching pads short 50-token chats out to 8,192 tokens, running out of GPU memory at batch size 12 even though the 8B weights only take `16 GB`!
- Even at batch size 1, your `989 TFLOPS` supercomputer runs at **less than 1.5% compute utilization** during token generation—sitting almost completely idle waiting for memory wires to stream weights out of HBM!
- Whenever one user uploads a 32,000-token PDF, every other user's streaming chat freezes mid-sentence for a full second.

A Staff Inference Systems Architect knows the central secret of LLM serving: **an LLM server is actually two completely opposite hardware workloads wearing one coat**. Processing the user's input prompt (**Prefill**) is a massive parallel matrix crunch bound by **GPU compute FLOPs**. Generating the reply one token at a time (**Decode**) is a tiny vector-matrix multiplication bound strictly by **GPU HBM memory bandwidth and KV cache capacity**. Every modern breakthrough—**PagedAttention, Continuous Batching, Chunked Prefill, Radix Prefix Caching, Prefill/Decode Disaggregation, and Speculative Decoding**—exists to conquer that split roofline.

::request-flow{steps="Prefix Cache Lookup/Chunked Prefill/Paged Continuous Decode/Page Reclamation" actions="Match Prefix,Compute KV,Stream Tokens" notes="Hash incoming prompt token blocks against a Radix tree or page cache to skip recomputing shared system prompts and multi-turn history.|Process uncached prompt tokens in bounded 512-to-2048-token chunks so giant prompts never stall active streaming users.|Advance dozens of active requests one token per step using virtual-memory KV pages, inserting new requests the instant any slot emits EOS.|Free or LRU-retain physical KV pages on completion so zero VRAM leaks or fragments under 24/7 concurrent traffic."}
::

**Interactive Design Experiment** · Use the lab below to separate **weight memory** from **KV cache memory**. First, double the context length while holding layers and hidden width fixed: notice that parameter weights stay completely flat while activation/cache memory climbs steeply. Next, compare widening hidden dimensions versus extending sequence length.

::model-lab
::

## Quick Thought Experiment

Suppose you serve an **8B model in BF16 (`16 GB` of weights)** to **1 single user** (`batch size = 1`) on an NVIDIA H100 GPU with **`3,350 GB/s` (`3.35 TB/s`)** of HBM3 memory bandwidth and **`989,000 GFLOPS` (`989 TFLOPS`)** of BF16 matrix compute.

To generate **one single new token** during the decode phase, the GPU must read all `16 GB` of model weights (plus the user's KV cache—assume a short prompt for now so KV is tiny) from HBM memory into SRAM registers once, performing roughly `2 × 8B = 16 GFLOPs` of math.
1. Roughly what is the **fastest physical speed** (in milliseconds per token and tokens per second) this H100 can *ever* decode for 1 user, no matter how fast its Tensor Cores are?
2. What happens to total GPU throughput if **16 users** share that exact same decode forward pass simultaneously (`batch size = 16`)?

<details>
<summary>Check your reasoning</summary>

1. **Single-User Physical Speed Limit**: Simply reading `16 GB` of weights across a `3,350 GB/s` memory bus takes at least:
   `16 GB / 3,350 GB/s = 0.00478 seconds = 4.78 ms per token` (a theoretical ceiling of **`~209 tokens/sec`**, typically `140–175 tok/s` in practice after kernel launch and KV overhead).
   Meanwhile, executing `16 GFLOPs` of math on `989,000 GFLOPS` Tensor Cores takes **`0.016 milliseconds`**! That means for 99.6% of every millisecond at `batch = 1`, your Tensor Cores sit **starved waiting for memory wires** (`arithmetic intensity = 16 GFLOPs / 16 GB = 1 FLOP/byte`, whereas an H100 needs **`~295 FLOPs/byte`** to saturate compute!).
2. **Why Batching 16 Users Gives ~15x Free Compute**: When `16` users decode together in one batched step, the GPU still reads the `16 GB` of model weights from HBM **only once**, and multiplies all 16 user token vectors against those loaded weights while they sit hot in on-chip SRAM! Total bytes moved stays near `~16–18 GB`, so step latency barely ticks up from `~5 ms` to `~5.5 ms`, jumping aggregate throughput from `~170 tok/s` to **`~2,700+ tok/s`**—until **KV cache memory** becomes your new bottleneck!

</details>

---

## 1. Exact KV Cache Math: MHA vs GQA vs MLA

In [11 — Multi-Head Attention, Masks, and KV Cache](/llm/11-multi-head-attention-masks-and-kv-cache), we saw *why* causal transformers cache past Key (`K`) and Value (`V`) vectors: without caching, generating token #4,096 would require recomputing projections for all 4,095 previous tokens (`O(S²)` total decode work). With a **KV Cache**, each decode step computes `Q, K, V` for **just the 1 newest token**, appends the new `K` and `V` to HBM, and attends across cached history.

What catches newcomers off guard is **how huge the KV cache becomes** at scale. For every single cached token across `L` layers, we store `2` tensors (`K` and `V`), across `H_kv` Key/Value heads of width `D_head`:

**KV Bytes per Token** = `2 (K & V) × L (layers) × H_kv (KV heads) × D_head × bytes_per_element`

Let's compare exact KV cache memory on a **32-layer, 4096-hidden-dim (`32 query heads × 128 head_dim`) 8B-class model** in BF16 (`2 bytes`)—and see why every modern architecture replaced classic Multi-Head Attention (MHA) with **Grouped-Query Attention (GQA)** or **Multi-Head Latent Attention (MLA)**!

| Attention Architecture | KV Representation per Layer | KV Cost per Token (BF16) | 1 User @ `32k` Context | **32 Concurrent Users @ `32k` Context** | Fits on One `80 GB` H100 (after `16 GB` weights)? |
|---|---|---|---|---|---|
| **Classic MHA (`32` KV heads)** | `2 × 32 × 128 = 8,192` vals | **`512 KB` / token** | `16.0 GB` | **`512.0 GB`** | **Crashes at 4 users!** (`16 + 64 = 80 GB`) |
| **GQA-8 (`8` KV heads, Llama-3 8B)** | `2 × 8 × 128 = 2,048` vals | **`128 KB` / token** (`4x` smaller) | `4.0 GB` | **`128.0 GB`** | Fits ~14 users in BF16 KV, or **~28 users in FP8 KV**! |
| **MQA (`1` KV head)** | `2 × 1 × 128 = 256` vals | **`16 KB` / token** (`32x` smaller) | `0.5 GB` | **`16.0 GB`** | Fits 100+ users, but slight quality drop vs GQA. |
| **MLA (Compressed Latent, e.g., rank `512 + 64` RoPE)** | `576` joint latent vals (not `2×`!) | **`~36 KB` / token** (`~14x` smaller than MHA) | `1.13 GB` | **`36.0 GB`** | **Fits all 32 users comfortably** with near-MHA quality! |

Look at those numbers: on classic MHA, **the KV cache for just 4 long-context users (`64 GB`) is 4x larger than the entire 8B neural network (`16 GB`)!** Switching to GQA-8 + **FP8 quantized KV cache** (`1 byte` instead of `2 bytes`, `64 KB/token`) immediately shrinks `32` concurrent `32k`-token sessions from `512 GB` down to **`64 GB`**—turning a multi-node cluster problem into a single GPU!

### Why Prefill and Decode Hit Opposite Roofline Walls

Before scheduling requests, you must see why **Prefill** and **Decode** behave like two completely different programs on the exact same GPU:

| Phase | Tensor Shape Entering a `4096 × 4096` Linear Layer | Math Operations (FLOPs) | Weight + Activation Bytes Moved (BF16) | Arithmetic Intensity (`FLOPs / Byte`) | Hardware Bottleneck on H100 (`~295 FLOPs/Byte` ridge) |
|---|---|---|---|---|---|
| **Prefill (`1` user, `4,096` prompt tokens)** | `[4096, 4096]` matrix × `[4096, 4096]` weights | `2 × 4096³ =` **`137.4 GFLOPs`** | `33.5 MB` weights + `67.1 MB` I/O = **`100.6 MB`** | **`~1,365 FLOPs / Byte`** | **100% Compute-Bound** (Tensor Cores saturated; extra tokens increase latency linearly). |
| **Decode (`1` user, `1` generated token)** | `[1, 4096]` vector × `[4096, 4096]` weights | `2 × 1 × 4096² =` **`0.0335 GFLOPs`** | `33.5 MB` weights + `0.016 MB` I/O = **`33.5 MB`** | **`~1.0 FLOP / Byte`** | **99.6% Memory-Bandwidth-Bound** (HBM wires saturated; Tensor Cores sit 99.6% idle!). |
| **Batched Decode (`64` users, `1` token each)** | `[64, 4096]` batch × `[4096, 4096]` weights | `2 × 64 × 4096² =` **`2.15 GFLOPs`** | `33.5 MB` weights + `1.0 MB` I/O = **`34.5 MB`** | **`~62.3 FLOPs / Byte`** | **62x higher compute efficiency** for virtually the same weight-read latency! |

Every optimization in the rest of this chapter flows directly from that table: **Continuous Batching** and **PagedAttention** pack `64+` users together to lift decode intensity from `1` toward `295 FLOPs/Byte`, **Speculative Decoding** packs `5–6` tokens from *the same user* into one weight read when user concurrency is low, and **Chunked Prefill / P-D Disaggregation** stops `1,365 FLOP/Byte` prefills from starving `25 ms` interactive decode streams.

---

## 2. PagedAttention & Continuous Batching: Ending the 70% VRAM Waste

Even with GQA, early LLM servers wasted **60% to 80% of their KV cache VRAM** before hitting out-of-memory errors. Why?

### The Fragmentation Disaster of Contiguous KV Allocation

Because a server does not know in advance whether a user's prompt will generate a 12-token `"Yes, that works."` reply or a 4,096-token Python file, naive engines pre-allocated a **contiguous tensor slab** of size `max_seq_len` (e.g., `8,192` tokens) in HBM the moment a request arrived:
1. **Internal Fragmentation**: A request with a 200-token prompt and 100-token answer permanently locked `8,192` token slots (`96.3%` empty air!) for its entire lifetime.
2. **External Fragmentation**: Varied slab allocations left scattered holes in HBM too small for the next contiguous `8,192`-token slab.
3. **Static Batching Idleness**: If Request A finished in 20 tokens while Request D in the same batch generated 1,200 tokens, Slots A, B, and C sat idle waiting 1,180 steps for D to finish!

### How Virtual-Memory PagedAttention + Continuous Batching Work

Inspired by operating system virtual memory, **PagedAttention** (pioneered by vLLM) chops the GPU's remaining HBM into uniform, small **physical KV blocks (pages)**—typically **`16` tokens per page**:
- When a 35-token prompt arrives, it receives **only `3` physical pages** (`3 × 16 = 48` slots), tracked by a tiny per-request **Block Table** mapping logical sequence blocks `0, 1, 2` to physical HBM pages `74, 12, 109` (they never need to sit adjacent in memory!).
- As decode generates token #49, the engine dynamically grabs **1 fresh physical page** from the free pool. Worst-case wasted memory per active user drops from thousands of tokens to **at most `15` tokens** (`<4%` waste!), multiplying maximum batch size—and real GPU throughput—by **2x to 4x**.
- **Continuous Batching (Iteration-Level Scheduling)** pairs seamlessly with paged memory: at the end of *every single decode token step*, any request that just emitted `EOS` immediately returns its physical pages to the free list, and a waiting request enters the batch on the very next millisecond without waiting for long requests to finish.

Let's walk through a concrete 4-slot scheduler comparison when four user requests arrive together demanding **`[20, 20, 20, 400]`** generated tokens (`460` real tokens total), while another queue of `20`-token requests waits behind them:

| Scheduling Policy | What Happens on Slots 1–3 After Step 20? | GPU Decode Steps Needed to Finish First 4 + Next 57 (`20`-tok) Requests | Effective Useful Token Utilization |
|---|---|---|---|
| **Naive Static Batching** | Slots 1, 2, 3 sit **completely empty** generating dummy pad tokens for `380` steps while Slot 4 finishes! | `400` steps for Batch 1 + `380` steps for remaining batches = **`780` steps** | **`28.8%`** (`1,140` real tokens out of `3,960` slot-steps!) |
| **Paged Continuous Batching** | At Step 21, Requests 5, 6, 7 immediately claim Slots 1, 2, 3; every 20 steps, 3 fresh requests rotate in alongside Slot 4! | All `61` requests (`1,600` real tokens!) complete inside the **exact `400` steps**! | **`100%`** (`1,600 / 1,600` active slot-steps do real user work!) |

Notice also how PagedAttention enables **Copy-on-Write (CoW) Parallel Sampling**: if one coding user asks for `Best-of-8` parallel completions (`N = 8`) on a `16,000`-token repository prompt, all `8` candidate streams point their Block Tables to the **exact same `1,000` physical prompt pages** (`reference_count = 8`) and only allocate tiny separate `16`-token pages from token `16,001` onward where their sampled tokens diverge—cutting prompt KV memory by **8x**!

---

## 3. Prefix Caching (RadixAttention), Chunked Prefill & P/D Disaggregation

Once PagedAttention and Continuous Batching saturate a single GPU, three production traffic bottlenecks emerge—and modern engines like **vLLM** and **SGLang** solve each one architecturally.

### 1. Prefix Caching & RadixAttention (Zero-Compute Shared Contexts)

Think about real production traffic:
- Every single request to your customer-support bot begins with the exact same **4,000-token system prompt + 15 JSON tool schemas**.
- In a 12-turn coding agent loop, Turn 8 re-sends **all 18,000 tokens from Turns 1–7** plus a 150-token tool output!

Because causal attention is strictly left-to-right (`token i` only depends on `tokens 0..i`), the KV vectors for an identical token prefix `tokens[0..3999]` are **100% mathematically identical** every time!
- **Hash-Block Prefix Caching / RadixAttention**: Instead of discarding KV pages when Turn 1 finishes, SGLang's **RadixAttention** (and vLLM's Automatic Prefix Caching) retains physical KV pages inside an **LRU Radix Tree** indexed by token-sequence hashes. When Turn 2 arrives with `18,000` old tokens + `150` new tokens, the engine matches the `18,000`-token branch in microseconds and **prefills only the 150 new tokens**—cutting Time-to-First-Token (TTFT) by **10x+** and saving 99% of prefill FLOPs!
- **Cluster-Scale Gotcha**: If you deploy 8 GPU replicas behind a naive **round-robin load balancer**, Turn 1 lands on Replica 1 while Turn 2 lands on Replica 2, tanking your prefix cache hit rate toward `12.5%`! Production stacks use **prefix-aware routers** (such as `llm-d` or SGLang Router) and tiered DRAM/RDMA KV caches (like LMCache / Mooncake) to steer matching prefixes to warm KV memory.

### 2. Chunked Prefill vs Prefill/Decode (P/D) Disaggregation

What happens when 30 users are smoothly streaming chat tokens at `25 ms` per token (Inter-Token Latency, **ITL**), and User 31 submits an uncached **24,000-token legal contract**?
- If the GPU runs all `24,000` prefill tokens in one giant batch, the 30 streaming users experience a **450 ms freeze** mid-sentence (head-of-line blocking!).
- **Chunked Prefill** slices that 24,000-token prompt into **`512`- or `1,024`-token chunks**, piggybacking one prefill chunk onto each active decode iteration (`30 decode tokens + 512 prefill tokens` in one mixed forward pass). Streaming users see only a gentle `~10–15 ms` bump instead of a half-second freeze, while the compute-hungry prefill chunk soaks up idle Tensor Core FLOPs during memory-bound decode!
- **Prefill/Decode (P/D) Disaggregation**: At ultra-large scale or strict latency SLOs (covered in [31 — Serving, SLOs, and Production Inference](/llm/31-serving-slos-and-production-inference)), even chunked prefill couples two incompatible workloads on one chip. **P/D Disaggregation** splits your cluster into dedicated **Compute-Optimized Prefill Nodes** and **Bandwidth-Optimized Decode Nodes**: Prefill nodes crunch the prompt at 100% FLOP efficiency, stream the resulting KV pages over ultra-fast RDMA/NVLink (`NIXL`) directly into a Decode node's HBM, and Decode nodes stream smooth, stutter-free tokens with zero prefill interference!

---

## 4. Speculative Decoding: Breaking the Single-Stream Memory Wall

Batching speeds up *total cluster throughput*, yet what if you have low-to-medium concurrency (`batch = 1` to `16`) and need **one individual coding agent** to stream **2.5x faster** (`350+ tok/s` instead of `150 tok/s`)?

Remember our Quick Thought Experiment: during 1-token decode, reading `16 GB` of weights takes `~5 ms` whether you verify **`1` token** or **`6` tokens** in parallel (because `6 × 16 GFLOPs = 96 GFLOPs` still sits deep inside the memory-bandwidth-bound regime!). Why can't the 8B target model just generate 5 tokens in parallel by itself? Because token `t+2` depends on knowing what token `t+1` was!

### Lossless Draft-and-Verify with Exact Rejection Sampling

**Speculative Decoding** breaks that serial dependency *without changing the target model's output distribution by a single bit*:
1. A tiny, lightning-fast **Draft mechanism** (either a small 0.5B draft model, or modern **EAGLE-3**, a tiny ~0.3B single-layer autoregressive head attached directly to the target model's fused hidden features!) rapidly guesses **`K = 5` candidate draft tokens** sequentially (`d_1, d_2, d_3, d_4, d_5`) in `<1 ms`.
2. The big **Target Model** runs **one single parallel forward pass** over `[current_token, d_1, d_2, d_3, d_4, d_5]`, producing the target model's true probability distribution `p(x)` at all `6` positions simultaneously for the memory cost of ~1 decode step!
3. We walk left-to-right checking each draft token `d_i` (proposed with draft probability `q(d_i)` and scored by target probability `p(d_i)`):

Let's trace a concrete 4-token speculative window (`"def"`, `" parse"`, `"_json"`, `"("` proposed by the draft head):

| Step | Draft Token (`d_i`) | Draft Prob `q(d_i)` | Target Prob `p(d_i)` | Acceptance Probability `min(1, p / q)` | Outcome in This Step |
|---|---|---|---|---|---|
| **1** | `"def"` | `0.85` | `0.92` | `min(1, 0.92 / 0.85) =` **`100%`** | **Accepted!** (`p >= q`, always keep) |
| **2** | `" parse"` | `0.70` | `0.75` | `min(1, 0.75 / 0.70) =` **`100%`** | **Accepted!** |
| **3** | `"_xml"` *(Draft guess)* | `0.60` | `0.15` *(Target wants JSON!)* | `min(1, 0.15 / 0.60) =` **`25%`** | Coin flip fails (`75%` chance) -> **Rejected!** |
| **Bonus / Correction** | Resample from `norm(max(0, p - q))` | — | Target already computed `p_3`! | **`100%` exact target match** | Draws `"_json"` directly from target's residual distribution; discards Step 4! |

Count what just happened in **one single Target forward pass**:
- We emitted **3 exact target-distributed tokens** (`"def"`, `" parse"`, `"_json"`)—even though token 3 was rejected, because the Target model's forward pass at position 3 *already gave us the true distribution `p_3`* to sample a guaranteed replacement token! (And if all `K = 5` draft tokens are accepted, position `K + 1` gives us a **free 6th bonus token**!)
- Mathematically, `q(x) × min(1, p(x)/q(x)) + residual` equals **`p(x)` identically** for every token in the vocabulary—meaning speculative decoding is **100% mathematically lossless** for both greedy (`T = 0`) and stochastic (`T > 0`) sampling!

### How Today's Speculative Drafting Methods Differ

Early speculative papers required deploying and managing a completely separate smaller model (`Llama-1B` drafting for `Llama-70B`), which often had vocabulary mismatches or clunky multi-model scheduling. Today's production engines choose among three drafting architectures:

| Speculative Architecture | How Draft Tokens Are Proposed | Typical Mean Accepted Tokens (`tau`, window `K = 5`) | Extra VRAM Cost | Best Production Workload |
|---|---|---|---|---|
| **Standalone Draft Model** | Separate small transformer (`0.5B–1B`) with identical tokenizer runs `K` steps. | `2.2 – 3.2` tokens/step | `1–2 GB` + separate KV cache | General chat when a matching same-family tiny model already exists. |
| **Prompt Lookup / N-gram Speculation** | Zero neural draft! Matches trailing 3-grams against input prompt text to copy spans. | `3.5 – 8.0` on copy-heavy tasks (`~1.0` on creative chat) | **`0 MB` (Pure CPU/index lookup)** | RAG quotes, code refactoring/diffs, document editing, JSON extraction. |
| **EAGLE-3 / MTP (Multi-Token Prediction)** | Lightweight 1-layer autoregressive head fused directly to Target's hidden states (or pretrained MTP heads like DeepSeek-V3). | **`3.8 – 5.2` tokens/step (`2.2x–3.5x` speedup!)** | **`<0.5–1.5 GB`** | Frontier low-latency coding, reasoning, and agent APIs at low-to-medium batch size. |

---

## 5. How Modern Inference Optimizations Compare

| Technique | Bottleneck Solved | Latency (TTFT / ITL) vs Throughput Impact | When Pros Enable It Today | Failure Mode / When It Hurts |
|---|---|---|---|---|
| **PagedAttention** | KV cache fragmentation (`60–80%` wasted HBM). | **2x–4x higher throughput** via larger max concurrency; slight block-gather kernel cost. | **Always on** in production engines (vLLM, SGLang, TensorRT-LLM). | Bad page size misaligned with Tensor Core FlashAttention tiles degrades kernel speed. |
| **Continuous Batching + Chunked Prefill** | Static batch tail waits & long-prompt decode stalls. | Smooths **p99 ITL** (`<35 ms`) while keeping GPU utilization high. | **Always on** for mixed chat, RAG, and multi-user APIs. | Too-small prefill chunks (`<256`) add kernel-launch overhead and raise very-long-prompt TTFT. |
| **RadixAttention / Prefix Cache** | Redundant prefill FLOPs on shared prompts & agent turns. | Cuts **TTFT by 2x–15x** and frees compute on cache hits (`>50%` hit rate). | Multi-turn chat, tool-using agents, RAG with shared docs, GRPO `G`-rollout groups. | **`0%` hits** if a dynamic timestamp sits at token 10 of the system prompt or LB uses naive round-robin! |
| **P/D Disaggregation** | Compute-bound prefill fighting bandwidth-bound decode. | Best-in-class simultaneous **p99 TTFT and p99 ITL** at cluster scale. | High-scale long-context (`16k–128k`) production fleets with RDMA/NVLink networking. | Slow Ethernet without RDMA stalls waiting to transfer multi-GB KV caches between nodes. |
| **Speculative Decoding (EAGLE-3)** | Single-request HBM bandwidth wall during decode. | **2.0x–3.5x faster per-user decode (ITL)** at low/medium batch sizes (`B = 1–32`). | Latency-critical coding assistants, voice/realtime UX, and structured boilerplate code/JSON. | **Net slowdown at high batch saturation (`B >= 64–128`)** when GPU Tensor Cores are already compute-bound! |

---

## 💡 Tips & Tricks

- **Put Static Content First, Dynamic Variables Last in System Prompts**: Prefix caching matches strictly from **token `0` onward** and stops at the *very first* changed token! If you write `"Current time: 2026-12-27 00:02:26. You are an enterprise SQL assistant... [4,000 tokens of schema]"`, changing the second clock digit invalidates **all 4,000 tokens** on every single request (`0%` hit rate!). Move `"Current time: ..."` to the very bottom of the user turn so the 4,000-token system prefix hits cache `100%` of the time.
- **Turn On FP8 KV Cache on Hopper/Blackwell GPUs**: Quantizing KV cache pages from BF16 (`2 bytes`) to calibrated **FP8 (`1 byte`)** doubles your live sequence capacity and halves KV memory-bandwidth reads during long-context decode with virtually zero measurable quality loss on modern GQA models (see [30 — Quantization and Compression](/llm/30-quantization-and-compression)).
- **Prefer Data Parallelism (DP) Over Excessive Tensor Parallelism (TP)**: If an quantized 8B or 32B model fits comfortably with KV headroom on `1` GPU (or `TP = 2`), do *not* shard it across `TP = 8` GPUs unless single-stream latency demands it! `TP = 8` forces two `AllReduce` cross-GPU synchronization barriers inside *every single transformer layer* (`64+` syncs per token!), whereas `8` independent `TP = 1` replicas behind a prefix-aware router scale throughput linearly with zero cross-GPU communication tax.
- **Benchmark Speculative Decoding Across Your Full Concurrency Curve**: Measure **acceptance length (`tokens accepted per target step`)** and throughput from `concurrency = 1` up to `concurrency = 128`. Modern engines dynamically throttle or disable speculative draft steps once active batch size pushes the decode pass past the compute roofline.
- **Reserve Headroom to Prevent KV Preemption Thrashing**: Never pack arrival admission to `100%` of KV pages during prefill. Every admitted request *grows* by hundreds of pages during decode; if all physical pages fill up mid-generation, the engine must **preempt** (evict and later recompute from scratch, or swap to PCIe DRAM) active requests, causing sudden 2-second latency spikes. Monitor `num_preemptions == 0` as a golden production health metric.
- **Track Separate Prefill (TTFT) and Decode (ITL) Dashboards**: Never report one blended `"tokens/sec"` metric! An engine crunching 32k prefills can report `45,000 input tokens/sec` while streaming users suffer miserable `120 ms` stuttery decode steps. Alert independently on **p95 TTFT** (prefill queue + compute health) and **p95 ITL / TPOT** (decode batch + bandwidth health).

---

## ⚠️ Edge Cases & Gotchas

- **Multi-LoRA Prefix Cache Cross-Talk**: If you serve 50 tenant LoRA adapters ([25 — LoRA, QLoRA, and PEFT](/llm/25-lora-qlora-and-peft)) on one shared base model and those adapters modify `k_proj` and `v_proj`, Tenant A's cached KV vectors for a system prompt are **mathematically wrong** for Tenant B! Prefix cache keys must always hash `(base_model_id, adapter_id, token_block_ids)` together—never token IDs alone.
- **Sliding-Window & Hybrid Mamba/Attention Cache Eviction Bugs**: Models mixing full global attention layers with sliding-window attention (e.g., `4,096`-token window) or recurrent SSM/Mamba state layers ([22 — Long Context and Efficient Attention](/llm/22-long-context-and-efficient-attention)) cannot naively roll back arbitrary mid-sequence prefix tokens like pure full-attention pages: a Mamba state summarizes *all* prior tokens into one fixed tensor, requiring state snapshots at block boundaries to support prefix tree branching cleanly.
- **Speculative Sampler Skew Bug**: If your Draft model proposes tokens at `T = 0.0` while your Target verification step applies `top_p = 0.9, T = 0.8` without dividing by the exact same filtered draft distribution `q(x)`, rejection sampling quietly corrupts the output distribution! Draft and Target must share identical vocabulary IDs and apply matching temperature/filter transforms inside `p(x) / q(x)`.
- **CUDA Graph Cold-Start Timeouts**: To eliminate Python and CPU kernel-launch overhead (`~1–2 ms` per step!) during fast decode, production engines capture **CUDA Graphs** across bucketed batch sizes (`1, 2, 4, 8, ..., 256`) at pod startup, taking `30–90 seconds` and `1–3 GB` of extra VRAM. If Kubernetes liveness probes kill pods after `20 seconds`, your GPU nodes enter an infinite crash-restart loop! Gate readiness probes on warmup completion.
- **Tensor Parallelism Over Slow Ethernet**: Running `TP = 4` across two separate physical servers connected only by standard `25 Gbps` Ethernet instead of intra-node `900 GB/s` NVLink turns a `20 ms/token` model into a **`400 ms/token` crawl** because `64` blocking all-reduce syncs wait on network latency every single token! Keep `TP` strictly inside a single NVLink domain; use Pipeline Parallelism (`PP`) or Data Parallelism (`DP`) across nodes.
- **Mixture-of-Experts (MoE) Decode Memory Illusion**: Engineers often read *"DeepSeek-style or Mixtral MoE: 47B total parameters, only 13B active per token"* ([21 — Mixture of Experts](/llm/21-mixture-of-experts)) and assume batch-32 decode runs as fast as a 13B dense model! At `batch = 1`, only `2` of `8` experts activate (`~13B` bytes read). Yet at `batch = 32`, `32` different tokens almost certainly trigger **all `8` experts** across the batch—meaning the GPU must stream **all `47B` parameters** out of HBM every step while getting `32×` the FLOP efficiency! Size MoE VRAM and low-batch memory bandwidth for **total** parameters (or Expert Parallelism shards), not active parameters alone.
- **Leaked Orphaned KV Slots on Client Disconnects**: When an impatient browser user closes a tab 2 seconds into a 4,000-token reasoning generation, an API gateway that fails to propagate HTTP client-cancellation signals down to the inference engine leaves the GPU decoding 3,800 invisible tokens into `/dev/null`, tying up `4 GB` of KV pages for 25 seconds! Wire end-to-end request cancellation so physical KV pages reclaim immediately on disconnect.

---

## 🧠 Quick Quiz

You manage an inference cluster of **4 independent `80 GB` H100 GPUs** serving a **Llama-class 8B GQA-8 model** (`32 layers`, `8 KV heads`, `head_dim = 128`, BF16 weights = `16 GB`, BF16 KV cache = `2 bytes/element`) behind a standard **NGINX round-robin load balancer**.

Your application is a **Multi-Turn Enterprise Coding Agent**:
- Every request shares an identical **8,000-token system prompt + tool manual**, followed by an average **24,000-token multi-turn repo context** (`32,000` total tokens per turn, growing by ~`500` new tokens each turn across a 15-turn session).
- CUDA graphs, PyTorch runtime workspace, and activations reserve **`8 GB`** per GPU (`16 GB weights + 8 GB overhead = 24 GB` fixed per GPU, leaving **`56 GB`** for paged KV cache on each H100).

Under a spike of **80 concurrent active agent sessions** across the 4-GPU cluster (`20` sessions per GPU):
1. **Do the Math**: Exactly how many GB of BF16 KV cache do `20` active `32,000`-token sessions demand on *one* GPU—and why are your dashboards screaming with `num_preemptions` spikes and 4-second latency stalls?
2. **Fix the Architecture**: Without buying a single extra GPU, name the **two zero-hardware config/routing changes** that eliminate both the KV OOM preemptions and 90%+ of your wasted prefill compute!

<details>
<summary>Answer</summary>

1. **Exact KV Cache Sizing & Preemption Diagnosis**:
   - Per-token BF16 KV cache size: `2 (K&V) × 32 layers × 8 KV heads × 128 head_dim × 2 bytes = 131,072 bytes = 128 KB / token`.
   - One `32,000`-token session: `32,000 × 128 KB = 4,194,304 KB =` **`4.0 GB` per session**.
   - At `20` concurrent sessions per GPU (assuming zero shared prefix pages!): `20 × 4.0 GB =` **`80.0 GB` of KV cache needed**—smashing right past the **`56 GB`** available KV budget (`80 GB > 56 GB`)!
   - Even worse, because NGINX uses **round-robin load balancing**, Turn 1, Turn 2, Turn 3, and Turn 4 of the *exact same user's 32k-token agent session* bounce across GPUs `0 -> 1 -> 2 -> 3`, duplicating that user's 32k KV cache across **all 4 GPUs** while forcing every GPU to re-prefill 31,500 old tokens from scratch on 75% of turns! Once KV hits `56 GB`, the engine violently preempts and recomputes active sessions, causing 4-second stalls.
2. **Two Zero-Hardware Fixes**:
   - **Fix 1 — Enable Prefix Caching + Prefix-Aware Sticky Routing (instead of NGINX Round-Robin)**: Enable RadixAttention / Automatic Prefix Caching *and* replace round-robin with a **prefix/session-aware router** (`llm-d` or SGLang Router). First, all 20 sessions on a GPU now share **one single physical copy** of the `8,000`-token (`1.0 GB`) system prompt (`saving 19 GB` immediately!). Second, routing every turn of an agent session to the *same* warm GPU avoids duplicating its 32k history across all 4 GPUs and prefills only the `~500` newly appended tokens per turn (`>98%` prefill compute reduction!).
   - **Fix 2 — Switch KV Cache Dtype from BF16 to FP8 (`1 byte`)**: Halving KV cache precision on H100 drops each `32,000`-token session from `4.0 GB` (`2.0 GB` unique + shared system prefix) down to **`1.5 GB` unique (`2.0 GB` total)**, letting `20` concurrent `32k` sessions fit in **`~30.5 GB` out of `56 GB`** with `25+ GB` of comfortable burst headroom and **zero preemptions**!

</details>
