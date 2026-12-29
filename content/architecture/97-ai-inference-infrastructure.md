---
title: "AI inference infrastructure"
description: "Balance time to first token against throughput."
section: "Design challenges"
tags: ["design challenges", "prompt", "admission", "batch scheduler", "token stream"]
---

# AI inference infrastructure

Imagine serving an enterprise AI assistant backed by a 70-billion-parameter LLM across expensive 8×H100 GPU nodes. User A types a 120-token interactive coding question and expects the first streaming word on their screen within `400 ms` (**Time to First Token, TTFT**) followed by smooth `40 ms` word-by-word reading speed (**Time Per Output Token, TPOT**). Half a second later, User B uploads a 64,000-token legal contract PDF asking for a 2,000-token compliance extraction, while an internal batch pipeline fires 500 concurrent 32,000-token summarization jobs—and 15% of web users close their browser tab halfway through a 1,500-token answer.

A naive setup wraps HuggingFace `model.generate()` inside a FastAPI container behind a round-robin load balancer, runs static request batching (`batch_size=16`), allocates contiguous `max_seq_len=65536` KV-cache tensors up front for every request, and puts short interactive chats and 64k-token PDFs into the exact same GPU worker loop.

Under production traffic, static batching stalls User A's 50-token reply until the slowest 2,000-token essay in the batch finishes; contiguous KV reservation wastes `75%` of precious HBM3 GPU memory on empty padding (triggering constant `CUDA Out of Memory` crashes at just 6 concurrent requests!); a single 64k-token prompt **prefill** monopolizes 100% of GPU tensor cores for `1.8 seconds`, freezing every active streaming chat user mid-sentence; and round-robin routing destroys shared system-prompt KV prefix cache hits while continuing to burn $4/hour GPU cycles generating 1,200 remaining tokens for users who already closed their browser tabs.

A Principal AI Infrastructure Architect designs LLM serving around **two fundamentally different hardware regimes—compute-bound Prefill vs memory-bandwidth-bound Decode—using PagedAttention KV block allocation, Chunked Prefill or Prefill/Decode (P/D) Disaggregation, KV-Prefix-Aware Routing, token-budget admission control, and instant client-disconnect stream cancellation**. You never size or rate-limit an LLM fleet by "Requests Per Second"—only by **Prefill Tokens/s, Concurrent Active KV-Cache Blocks in HBM, and Decode Step Latency**.

### Design Challenge Brief

Design a multi-workload LLM inference platform serving both low-latency interactive chat (`p95 TTFT < 500 ms`, `p95 TPOT < 40 ms/token`) and long-context document analysis (`32k–64k` input tokens) on a 70B-parameter model:
- **Traffic profile**: `60 req/s` interactive chat (`800` avg input tokens, `250` avg output tokens, `600` tokens shared system/tool prompt prefix) + `4 req/s` long-document analysis (`32,000` avg input tokens, `1,000` avg output tokens).
- **Hard constraints**: Long-document prefills must never stall active chat token streams (`TPOT` hitching) or starve interactive `TTFT`; GPU HBM memory must never crash with unhandled `CUDA OOM`; abandoned client tabs must stop consuming GPU FLOPs and KV blocks immediately.
- **Architectural task**: Sketch the admission, prefix-aware routing, KV allocation, and batch scheduling pipeline, identify who owns token accounting and KV block leases, compute exact HBM VRAM math (weights + per-token KV cache) and replica count, choose one coupled bottleneck to separate, and explain how you shed overload cleanly before KV preemption thrashing collapses throughput.

<details>
<summary>Compare your design</summary>

::request-flow{notes="Estimate input tokens and expected output length.|Reserve memory before adding a sequence to active work.|Batch compatible sequences and release completed slots.|Measure first-token delay separately from subsequent gaps." actions="Estimate,Batch,Decode,Queue,Decode" fork="2" branch="Long job pool" reason="Protect short chats" steps="Prompt/Admission/Batch scheduler/Token stream"}
::

::scale-bars{title="GPU_UTIL vs true saturation signals" bars="Reported GPU utilization,96,nvidia-smi at 2 users|Tensor cores actually idle,98,memory-bound decode steps|HBM KV blocks actually idle,99,2 users at 9 AM|KV occupancy shed gate,80,vllm cache usage trigger"}
::

Tokenize (or accurately estimate) input prompt length + `max_tokens` ceiling at the **Inference Gateway** before admission, enforce **token-rate quotas** (`input_tokens + weighted_output_tokens`), and classify workloads by context length (`<= 4,096` interactive lane vs `> 4,096` long-context lane, or disaggregated Prefill vs Decode GPU pools). Route interactive traffic using **KV-Cache Prefix-Locality Routing** (`llm-d` / SGLang RadixAttention / vLLM prefix-aware router) so requests sharing system prompts or multi-turn conversation prefixes hit warm GPU HBM KV blocks without recomputing prefill. Inside each **vLLM / SGLang / TensorRT-LLM** replica, allocate KV memory dynamically in fixed `16-token` virtual memory pages (**PagedAttention**), run **continuous iteration-level batching** with **Chunked Prefill** (slicing prompts into `512–1,024` token chunks piggybacked onto decode steps so no prefill ever blocks inter-token streaming `> 35 ms`), and wire end-to-end SSE/gRPC stream cancellation so client disconnects immediately free KV pages on the very next `30 ms` decode iteration.

**Coupled bottleneck separated** · Separate **long-context prefill** from **interactive chat decode** (via dedicated Short-Chat vs Long-Context GPU pools, or **Prefill/Decode Disaggregation** transferring prefilled KV blocks over RDMA/NVLink so a 64k-token compute-bound prefill physically cannot stall memory-bandwidth-bound interactive decode streams).

### Reference Architecture Trade-Offs & Design Rationale
- **Resource & Lease Ownership**: The AI Admission Gateway owns exact BPE pre-tokenization, tenant token-rate quotas (`ITPM`/`OTPM`), and workload lane classification; the KV-Aware Router owns prefix-affinity placement and `85%` HBM KV backpressure shedding; each vLLM/SGLang Replica's PagedAttention Block Manager owns physical `16-token` HBM page leases and immediate client-abort reclamation.
- **Why Prefill and Decode Fight Each Other on the Same GPU**: **Prefill** multiplies thousands of prompt tokens in parallel (`Compute-Bound`, pegging H100 Tensor Cores at 95%+ FLOPs). **Decode** generates `1` token per sequence per step, forcing the GPU to stream all `70 GB` of model weights from HBM just to perform tiny matrix-vector products (`Memory-Bandwidth-Bound`, starving Tensor Cores while saturating `3.35 TB/s` HBM3 buses). Mixing unchunked 32k prefills into an active decode batch causes severe inter-token latency spikes (`TPOT` jumping from `25 ms` to `1,400 ms`).
- **Why KV-Prefix Routing Beats Least-Connections**: In multi-turn chat, RAG, and coding agents, `70–95%` of input tokens repeat prior turns or shared system instructions. Routing to a prefix-warm replica turns `12,000` tokens of expensive quadratic prefill into an instant HBM pointer lookup (`< 5 ms`), tripling effective cluster capacity!

</details>

### Quick Thought Experiment: Why `nvidia-smi` `99%` GPU Utilization Is a Lie for LLM Autoscaling

An SRE configures Kubernetes HPA to scale out LLM inference pods only when `DCGM_FI_DEV_GPU_UTIL` (`nvidia-smi` GPU Utilization %) exceeds `85%`. At 9:00 AM (`2` active users streaming tokens), GPU utilization already reads **`96%`**. At 11:00 AM (`180` users queued, `TTFT` spiking to `18 seconds`), GPU utilization *still* reads **`98%`**! Why is `GPU_UTIL` useless for LLM autoscaling, and which two metrics actually predict saturation?

<details>
<summary>Check your reasoning</summary>

`DCGM_FI_DEV_GPU_UTIL` only measures **"percentage of time at least one CUDA kernel was executing on ANY Streaming Multiprocessor"**—**not** how many Tensor Core FLOPs or KV memory blocks are actually utilized! During autoregressive decode, even a tiny batch of **`2` users** runs continuous back-to-back HBM weight-loading kernels 40 times per second, making `GPU_UTIL` read `95–99%` while `98%` of Tensor Core compute and `99%` of HBM KV-cache blocks sit completely idle!

Production LLM autoscalers and admission controllers instead trigger on:
1. **HBM KV-Cache Block Occupancy (`vllm:gpu_cache_usage_perc > 75–80%`)** + **`vllm:num_requests_waiting`** (queue depth), which directly measure approaching memory capacity and prefill queuing.
2. **Live `TTFT` Queue Wait & `TPOT` (Inter-Token Latency) Slope**, scaling out *before* batch size stretches `TPOT` past your `40 ms/token` streaming SLA or triggers a single KV preemption (`num_preemptions_total > 0`).

</details>

## Production Topology & Component Wiring

### 1. Streaming Edge & Token-Aware Admission Gateway (Envoy + Rust AI Router)
Terminates TLS and **Server-Sent Events (SSE)** / bidirectional gRPC streams (**proxy buffering strictly disabled**: `X-Accel-Buffering: no`, long `stream_idle_timeout=300s` distinct from tight `first_byte_timeout=10s`).
- **Fast Pre-Tokenizer & Quota Gate**: Runs an in-memory Rust BPE tokenizer (`tiktoken` / `tokenizers` in `< 0.4 ms` on CPU) to count exact `prompt_tokens`, rejects prompts exceeding tier context limits (`413 Payload Too Large`), and pre-authorizes a **Token-Weighted Rate Limiter** in Redis (`1× prompt_tokens + 4× reserved_output_tokens`, refunding unused reserved output tokens upon stream completion).

### 2. Workload Classifier & KV-Prefix-Aware Scheduler (`llm-d` / SGLang Router)
- **Lane Isolation**: Prompts `<= 4,096` tokens with interactive SLA route to the **Interactive Chat Pool**; prompts `> 4,096` tokens (or `X-Priority: batch`) route to the **Long-Context / Async Pool** (which exposes both streaming and `202 Accepted` webhook batch modes).
- **KV-Aware Load Balancing**: Standard round-robin or GPU-compute routing fails for LLMs (GPU utilization reads `99%` whether serving `4` sequences or `80`!). Instead, the router hashes `(tenant_id, prefix_token_blocks)` against live replica telemetry (`cached_radix_prefixes`, `num_waiting_reqs`, `free_kv_cache_blocks`), routing multi-turn chats and shared RAG/system prompts to replicas already holding those KV blocks in HBM while spilling over via power-of-two-choices whenever `free_kv_blocks < 15%`.

### 3. GPU Inference Engine Replicas (vLLM / SGLang / TensorRT-LLM on H100 Nodes)
- **Model Parallelism**: A 70B model in **FP8 (`W8A8`)** uses **Tensor Parallelism `TP=4`** (`4×H100 80GB` connected via `900 GB/s` intra-node NVLink; `2` independent replicas per `8×H100` server), keeping every transformer layer's AllReduce strictly inside NVLink—never across slow cross-node Ethernet.
- **PagedAttention Block Manager**: Pre-allocates `90%` of HBM (`gpu_memory_utilization=0.90`) into fixed `16-token` physical KV pages mapped via a virtual block table (`< 4%` internal fragmentation, zero external fragmentation, copy-on-write sharing for common tenant system prompts).
- **Continuous Batching + Chunked Prefill Scheduler**: At every forward iteration (`~25–35 ms`), finished sequences (`EOS` or cancelled) exit immediately and newly queued sequences join mid-flight. Large prompts split into `512`-token slices (`enable_chunked_prefill=true`, `max_num_batched_tokens=2048`) piggybacked onto active 1-token decode steps so `TPOT` stays rock-steady.
- **Prefill / Decode (P/D) Disaggregation (At Hyperscale)**: Dedicated **Prefill Nodes** saturate Tensor Core FLOPs to compute initial KV blocks and stream them over `400 Gbps` RDMA (`GPUDirect` via Mooncake / Nixl) to **Decode Nodes** optimized for large HBM-bandwidth batches, eliminating prefill-decode interference 100%.

### 4. End-to-End Stream Cancellation & Observability
If the client browser drops its TCP/SSE connection or clicks `"Stop"`, Envoy propagates `RST_STREAM` immediately to the AI Router → vLLM engine, aborting the `request_id` before the next `25 ms` decode step and returning all private KV pages to the free pool. Prometheus tracks **`TTFT`**, **`TPOT` (`ITL`)**, **`kv_cache_usage_perc`**, **`num_preemptions_total`**, and **`prefix_cache_hit_rate`**.

| Execution Phase | Hardware Bottleneck | Scaling Lever | Dominant Latency Metric |
| :--- | :--- | :--- | :--- |
| **Prefill (Prompt Ingestion)** | **Compute-Bound** (`FP8 Tensor Core TFLOPS`, quadratic `O(L²)` attention) | Prefix KV caching, Chunked Prefill, P/D Disaggregation, more replicas | **TTFT** (Time to First Token, target `< 400–500 ms`) |
| **Decode (Autoregressive Output)** | **Memory-Bandwidth-Bound** (`3.35 TB/s` HBM3 reading `70 GB` weights/step) | FP8/INT4 weight quantization, higher intra-node `TP`, Speculative Decoding | **TPOT / ITL** (Time Per Output Token, target `20–40 ms`) |
| **Concurrency Ceiling** | **HBM Capacity-Bound** (`160 KB/token` FP8 GQA KV cache) | PagedAttention, FP8 KV quantization, `GQA` / `MLA`, aggressive abort cleanup | **Preemption Rate** (must remain **`0.00/s`** in steady state) |

## Technology Choices & Critical Parameters

| Component | Production Choice | Critical Operational Parameters | What Happens at the Limit |
| :--- | :--- | :--- | :--- |
| **Inference Runtime** | vLLM / SGLang (RadixAttention) / TensorRT-LLM | `gpu_memory_utilization=0.90`, `block_size=16`, `enable_prefix_caching=true`, `enable_chunked_prefill=true`, `max_num_batched_tokens=2048` | Disabling chunked prefill allows one 32k-token prompt to stall all 60 co-batched decode streams for `800–1,500 ms` mid-sentence! |
| **Precision & Quantization** | FP8 (`W8A8` weights + activations + `FP8` KV Cache on H100) | `quantization=fp8`, `kv_cache_dtype=fp8` (with calibrated per-tensor/head scaling factors); `< 0.3%` accuracy delta vs BF16 on 70B | Serving 70B in raw `BF16` (`140 GB` weights + `320 KB/token` KV cache) cuts available HBM KV capacity by **3–4×** on 4×H100 (`320 GB`), causing KV exhaustion under moderate concurrency. |
| **Parallelism Topology** | Intra-Node Tensor Parallelism (`TP=4` on 4×H100 NVLink; `2` independent replicas per 8×H100 box) | Keep `TP` strictly inside a single NVLink domain (`<= 8` GPUs); avoid Pipeline Parallelism (`PP`) for low-latency chat unless model `> 600B` | Running `TP=4` across *separate* servers over 25/100 Gbps Ethernet stalls every single transformer layer (`80 layers × 2 AllReduces = 160 network syncs per token!`), spiking `TPOT` from `25 ms` to `400 ms`. |
| **KV Exhaustion Policy** | Admission Queueing Ahead of GPU (Zero Swap Thrashing) | Cap `max_num_seqs=128` (interactive) / `24` (long-context); reject or queue at router when `kv_cache_usage > 85%` (`preemption_mode=recompute` emergency fallback) | Over-admitting sequences past 100% HBM KV capacity triggers continuous **KV Preemption Thrashing** (evicting half-generated sequences and recomputing their entire prefill repeatedly), dropping effective token throughput by `80%`! |
| **Latency Accelerators** | Speculative Decoding (`EAGLE-3` / MTP draft heads) | Draft `3–5` candidate tokens verified in 1 target forward pass when batch size is small-to-medium (`<= 32`) | Enabling speculative decoding when the GPU is already compute-saturated at massive batch sizes (`batch > 96`) burns extra FLOPs on rejected draft tokens and *hurts* throughput! |

## Capacity & Sizing Math

Let's work out the **exact GPU VRAM, memory-bandwidth TPOT, and replica count** for a **Llama-3-70B architecture** (`80` layers, `GQA` with `8` KV heads, `128` head_dim, `8,192` hidden dim) serving **`60 req/s` Interactive Chat (`800 in / 250 out`)** + **`4 req/s` Long-Doc (`32,000 in / 1,000 out`)** on **NVIDIA H100 SXM 80GB GPUs** (`3.35 TB/s` HBM3 bandwidth, `1,979 TFLOPS` dense FP8):

### 1. Exact HBM VRAM & Per-Token KV-Cache Math per `TP=4` Replica (`320 GB` HBM)
- **Model Weights in FP8 (`1 byte/param`)**: `70 × 10^9 × 1 byte = 70 GB` (`17.5 GB/GPU` across `TP=4`; compare `BF16` at `140 GB`).
- **CUDA Graphs, Activations & Runtime Reserve**: `~12 GB/GPU × 4 = 48 GB` + `10%` unallocated HBM margin (`32 GB`).
- **Net HBM Dedicated to PagedAttention KV Cache**: `320 GB - 70 GB - 48 GB - 32 GB =` **`170 GB` per `TP=4` replica**.
- **Per-Token KV Cache Bytes (`GQA` with `8` KV heads)**:
  - `KV_bytes_per_token = 2 (K,V) × 80 layers × 8 kv_heads × 128 head_dim × dtype_bytes`
  - In `BF16` (`2 B`): `327,680 bytes` (**`320 KB / token`**). *(Classic 64-head MHA without GQA would require `2.56 MB/token`—`8×` larger!)*
  - In `FP8` (`1 B`): `163,840 bytes` (**`160 KB / token`**).
- **Resident Token Capacity per `TP=4` Replica**: `170 GB / 160 KB =` **`1,062,500` KV tokens simultaneously in HBM**:
  - **Interactive Chat (`~925` avg active tokens/seq)**: holds `> 1,100` sequences (compute/TPOT latency binds long before HBM fills).
  - **Long-Document (`33,000` peak tokens/seq)**: holds **`32` concurrent 33k-token sequences** max (`27` sequences at the safe `85%` admission cap).

### 2. Interactive Chat Pool Sizing (`60 req/s`, `800 in` [with `600` prefix-cached] + `250 out`)
- **Single-Step Decode Latency (`TPOT`)**: Every autoregressive decode step must read all `70 GB` of FP8 weights from HBM across 4 GPUs (`4 × 3.35 TB/s = 13.4 TB/s` peak, `~9.0 TB/s` sustained effective bandwidth) → `70 GB / 9.0 TB/s = 7.8 ms` bare weight-read floor + NVLink AllReduce + KV read + piggybacked `512`-token prefill chunk = **`~25 ms/step` (`40 tok/s/user`)** at an active continuous batch of **`64` sequences**.
- **Per-Replica Throughput**: `64 sequences × 40 tok/s = 2,560 output tokens/s` (easily absorbing `200` uncached prompt tokens/req within `p95 TTFT < 200 ms`).
- **Required Interactive Replicas**: `(60 req/s × 250 out = 15,000 output tok/s) / 2,560 = 5.86` → deploy **`8` `TP=4` replicas (`32` H100 GPUs / `4` 8×H100 nodes)** for `36%` N+1 burst headroom.

### 3. Isolated Long-Document Pool Sizing (`4 req/s`, `32,000 in` + `1,000 out`)
- **Prefill Compute Demand**: `4 req/s × 32,000 tokens = 128,000 prefill tokens/s`. Including quadratic attention over 32k context (`~175 GFLOPs/token` on 70B), prefill alone demands **`22,400 TFLOPs/s`**.
- **Effective Replica Compute**: One `TP=4` H100 replica delivers `4 × 1,979 TFLOPS × 0.52 MFU ≈ 4,116 effective FP8 TFLOPS` (`5.44` replicas purely for prefill) + `~2.5` replicas of HBM bandwidth reading 32k KV caches across `4,000 decode tok/s` = `~8` saturated replicas.
- **Provisioned Long-Doc Replicas**: Deploy **`10` `TP=4` replicas (`40` H100 GPUs / `5` 8×H100 nodes)** capped at `max_num_seqs=24` (`792k` KV tokens `< 1.06M` capacity, zero preemption).
- **Total Combined Fleet**: **`9` 8×H100 servers (`72` GPUs)**—proving why a "tiny `4 req/s`" of 32k-token documents requires **more GPUs (`40` vs `32`)** than `60 req/s` of interactive chat!

| Workload Pool | Traffic Rate | Avg Tokens (`In / Out`) | Binding Constraint | Provisioned H100 Fleet |
| :--- | :--- | :--- | :--- | :--- |
| **Interactive Chat Pool** | `60 req/s` | `800 in (75% hit) / 250 out` | HBM Bandwidth (`25 ms` TPOT @ `batch=64`) | `8 × TP=4` replicas (`32` H100s) |
| **Long-Document Pool** | `4 req/s` | `32,000 in / 1,000 out` | Prefill FP8 TFLOPS + `160 KB/tok` KV HBM | `10 × TP=4` replicas (`40` H100s) |

## Failure Modes: What Happens When You Skip This

### 1. Mixed Pool Without Chunked Prefill / Lane Isolation → Mid-Sentence Chat Freezes
- **Trigger**: Interactive chats and 32k-token PDF requests share one GPU pool without lane separation or chunked prefill.
- **Exact Cascade**: Whenever a 32k-token PDF lands on a replica (`~1,350 ms` monolithic prefill pass), all 64 interactive users currently streaming answers on that replica experience a jarring **1.35-second dead freeze mid-word**, blowing `p99 TPOT` from `30 ms` to `1,400 ms` and triggering client read timeouts!
- **Architectural Fix**: Route `> 4,096`-token prompts to an **isolated Long-Context Pool** (or disaggregate Prefill and Decode nodes via RDMA KV transfer) AND enforce `enable_chunked_prefill=true` (`max_num_batched_tokens=2048`) inside the interactive pool so no single iteration ever exceeds `35 ms`.

### 2. KV-Cache Preemption Death Spiral Under Unbounded Output Spikes
- **Trigger**: A prompt change causes average model replies to jump from `250` tokens to `1,200` tokens ("chain-of-thought verbosity spike"). Replicas keep admitting `60 req/s` without checking free KV blocks at the router.
- **Exact Cascade**: Active concurrent sequences quadruple (`60 × 4.8s → 288` sequences); all `170 GB` of KV blocks fill to `100%` halfway through generation. The engine begins **evicting** half-generated 800-token sequences (`preemption`) to let remaining ones finish, then **recomputing** all `1,600` tokens of prefill from scratch when re-admitting evicted sequences—burning `70%` of GPU FLOPs on redundant recomputation while queue latency explodes to minutes!
- **Architectural Fix**: Gate admission at the **AI Router** on real-time replica `kv_cache_usage < 85%` + conservative p90 output token reservation, shedding overload (`429` / degraded smaller-tier fallback model) *before* any sequence inside GPU HBM ever suffers preemption.

### 3. Buffered Proxy + Missing Disconnect Propagation → Zombie GPU Burn
- **Trigger**: An NGINX ingress in front of the AI service uses default proxy response buffering and ignores downstream client socket close while waiting on upstream chunks. Users click `"Stop Generating"` or refresh their browser 2 seconds into a 40-second reasoning trace.
- **Exact Cascade**: First, response buffering destroys streaming UX (`TTFT` becomes total 40-second completion time!). Second, every cancelled user request keeps running on H100 GPUs for the remaining 38 seconds, burning `20–30%` of your GPU cluster on ghosts while holding KV blocks hostage.
- **Architectural Fix**: Disable proxy buffering end-to-end (`X-Accel-Buffering: no`, Envoy streaming passthrough), enable downstream-to-upstream disconnect propagation (`RST_STREAM` / cancelled gRPC context), and verify in load tests that an aborted client socket increments `vllm:aborted_requests_total` and frees KV blocks within **`< 50 ms`**.

### 4. Round-Robin Routing Over Shared System/RAG Contexts → `4×` Wasted Prefill Compute
- **Trigger**: An enterprise customer runs a coding agent loop sending `25` consecutive tool-call turns where `14,000` tokens of repo files + system tools remain identical prefix tokens and only the last `300` tokens append per turn. Load balancer routes round-robin across `16` replicas.
- **Exact Cascade**: `15` out of `16` turns miss the replica's local KV radix cache, forcing GPUs to recompute `14,000` tokens of quadratic prefill on *every single agent step* instead of `300` tokens (`46×` wasted prefill FLOPs per turn!).
- **Architectural Fix**: Deploy **KV-Prefix-Aware Routing** (`SGLang Router` / `llm-d`) hashing prefix token chunks with bounded load-aware spillover (`power-of-two-choices` among prefix-warm replicas with `kv_usage < 80%`), elevating prefix cache hit rates on agentic/RAG workloads from `6%` to **`> 85%`**.

### Saturation Detection, Graceful Degradation & Recovery Verification
- **Early Saturation Signals**: Never autoscale or shed load on `nvidia-smi` GPU Utilization % (which hits `98%` even on healthy small batches); trigger load shedding and autoscaling on **KV Cache Occupancy (`> 80%`)**, **Router Queue Wait (`> 250 ms`)**, and **`num_preemptions_total > 0`**.
- **Graceful Tiered Fallback**: When the 70B Interactive Pool exceeds `85%` KV occupancy + bounded router queue depth, shed low-tier free traffic (`429 Retry-After`) or transparently route eligible summarization/autocomplete routes to a high-throughput **8B FP8 model pool** (`8×` smaller KV footprint, `180 tok/s` speed) until new H100 replicas pass CUDA-Graph warmup readiness checks.

## 💡 Tips & Tricks

- **Rate Limiting**: Never quota AI APIs by raw `requests/minute`—quota by **Input Tokens/min (`ITPM`), Output Tokens/min (`OTPM`), and Concurrent Active Streams per tenant**, weighting output tokens `3–5×` higher than cached input tokens to match actual GPU HBM-bandwidth time.
- **Metrics**: Always track **TTFT** and **TPOT (ITL)** on completely separate SLO histograms! Adding replicas lowers queueing `TTFT`, whereas `TPOT` at low load is physically bounded by **single-replica HBM memory bandwidth + Tensor Parallel degree** (`TP=4` vs `TP=8`)—adding 100 more replicas will *not* make a single user's token stream decode faster!
- **Caching**: Structure every system prompt and agent context strictly **static-to-dynamic** (`[Immutable System Prompt] → [Tool Schemas] → [Cached Repo/Doc Context] → [Conversation History] → [Current Timestamp / User Query at the VERY END]`). Injecting `Current time: 12:04:33` on line 1 invalidates `100%` of prefix KV caching for every subsequent token!
- **Resilience**: Cap `max_tokens` defensively on every route (`1,024` for chat summaries, `4,096` for code) and deploy repetition-loop detectors (`n-gram` / entropy collapse halt) in the sampling worker so a degenerate model loop doesn't generate `32,768` `"the the the..."` tokens per stuck request.
- **Cost**: Run non-interactive document pipelines via an asynchronous **Batch Queue API** (`24-hour` or `15-minute` SLA at `50%` discount) that opportunistically fills valley GPU capacity at night when interactive chat traffic drops by `70%`.

## ⚠️ Edge Cases & Gotchas

- **Character Length ≠ Token Count (The Multilingual & Code Trap)**: Estimating prompt cost via `len(string) / 4` works for English prose, **but CJK text, Base64 blobs, minified JSON, or dense punctuation can tokenize at `1–1.5 bytes per token` (`3–4×` more tokens for the same byte size!)**, bypassing byte-size checks and crashing HBM allocations. Always run actual BPE tokenization at admission!
- **Cross-Tenant Prefix Cache Side-Channel Timing Attack**: If a global KV radix cache shares cached blocks across *different* untrusted tenants without namespace isolation, an attacker can probe whether Victim Corp recently queried `"Confidential Merger with Acme..."` by measuring whether `TTFT` is `45 ms` (cache hit!) vs `320 ms` (cache miss!). Always salt/namespace KV prefix cache hashes with `tenant_id` (sharing globally *only* for your own platform's public system prompts!).
- **Structured Output (`JSON Schema` / Regex Grammar) First-Request Compile Stall**: Constrained decoding engines (`Outlines` / `XGrammar`) compile finite-state automata masks over the `128,256`-token vocabulary. Uncached dynamic schemas sent per request can stall the Python event loop on CPU for `500+ ms`, starving the GPU scheduler! Cache compiled grammar FSMs keyed by `SHA256(json_schema)` and compile off the main inference scheduler loop.
- **CUDA Graph Padding & Cold-Start Spikes**: vLLM captures CUDA Graphs for batch sizes `1, 2, 4, 8 ... 256` at boot (`45–90 seconds` warmup). Sending live traffic to a pod the instant port `8000` opens—before warmup requests exercise CUDA Graphs and Torch compile paths—causes `10-second` initial timeouts; gate Kubernetes `readinessProbe` strictly on a real warmup generation pass!
- **Multi-Turn Context Snowball**: A 20-turn chat session doesn't cost `20 × 500 = 10,000` input tokens—because turn 1 is resent in turn 2, 3... 20, total cumulative input tokens processed across 20 turns grows quadratically (`N(N+1)/2` → **`105,000` tokens!**), making session-sticky KV prefix caching mandatory for unit economics.

## 🧠 Spot the Architecture Flaw

An AI platform deploys a **70B-parameter LLM in `BF16` (`16-bit`)** across **4 replicas**, each running `TP=4` on `4×A100 80GB` GPUs (`320 GB` HBM per replica, `2.0 TB/s` bandwidth per GPU) behind a standard **round-robin** NGINX ingress (default `proxy_buffering on`, rate limited strictly at **`25 requests/s` global**).
- Both short support chats (`500` in / `200` out) and `40,000`-token RAG log-dump prompts share all 4 replicas with `enable_chunked_prefill=false` and `max_num_seqs=128`.
- At 2:00 PM, traffic sits comfortably at **`18 req/s`** (`28%` *below* the `25 req/s` gateway limit!), consisting of `14 req/s` short chats and `4 req/s` 40k-token log dumps.

Within 15 seconds, `p99 TTFT` hits `45 seconds`, streaming completely breaks into monolithic 20-second dumps, and vLLM logs flood with `WARNING: Sequence group preempted due to insufficient KV cache blocks`. Prove mathematically why this setup collapses at `18 req/s` and specify the exact architectural fixes.

<details>
<summary>Check your reasoning</summary>

**The Exact Collapse Math**:
1. **BF16 Weights + BF16 KV Cache Exhausts HBM on Just `8` Long Requests per Replica**:
   - In `BF16`, 70B weights consume **`140 GB`** of the `320 GB` replica (`+ ~45 GB` activations/runtime/headroom), leaving only **`~135 GB` for KV cache**.
   - At `320 KB/token` (`BF16` GQA KV cache), `135 GB / 320 KB =` **`421,875` total KV tokens per replica**—meaning **just `10` concurrent `41,000`-token log requests (`410k` tokens) hit 100% HBM exhaustion**!
   - At `4 req/s` of 40k-token dumps across 4 replicas (`1 req/s/replica`, each taking `> 12 seconds` prefill + decode), concurrency hits `12+` long requests + chats per replica → continuous **KV Preemption & Recompute Thrashing**!
2. **Monolithic 40k Prefills (`chunked_prefill=false`) Block Every Decode Step**: Every 40k-token prompt blocks its replica's continuous batching loop for `~2.2 seconds` straight on A100s, freezing all active chat decodes.
3. **NGINX `proxy_buffering on` + Round-Robin**: Default NGINX proxy buffering holds SSE token chunks in RAM buffers until full/complete (destroying streaming TTFT!), while round-robin prevents shared prefix reuse and routes new 40k prompts onto replicas already at `99%` KV occupancy.
4. **RPS Rate-Limiting Blindness**: `18 req/s` looks safe on an `RPS` dashboard, yet `4 req/s × 40,000 tokens = 160,000 prefill tokens/s`—exceeding total 4-replica A100 prefill compute capacity!

**The Architectural Fixes**:
1. **Quantize to FP8 (`W8A8` + `FP8` KV Cache on H100s, or `INT4 AWQ / W4A16` weights on A100s)**: Halving weights (`70 GB`) and KV (`160 KB/tok`) increases available KV token capacity per `320 GB` replica by **`2.5×`** (from `421k` to `> 1.05M` tokens).
2. **Split Interactive Chat vs Long-Context Pools** + enable **`enable_chunked_prefill=true`** (`max_num_batched_tokens=2048`) and size long-context GPU count explicitly for `160,000 prefill tokens/s` (or move 40k log dumps to an async batch queue).
3. **Disable Proxy Buffering (`proxy_buffering off` / Envoy SSE passthrough)**, wire client-disconnect stream cancellation, replace RPS limits with **Token-Weighted + KV-Occupancy Admission Control** (`reject/queue at >85% KV usage`), and deploy **KV-Prefix-Aware Routing**.

</details>

**Related lesson** · [Search engine and indexing](/architecture/92-search-engine-and-indexing)
