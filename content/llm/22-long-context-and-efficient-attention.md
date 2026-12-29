---
title: "22 — Long Context and Efficient Attention"
description: "Quadratic attention compute, FlashAttention tiling, sliding windows, RoPE scaling and YaRN, KV-cache memory across MHA/GQA/MLA, lost-in-the-middle, and context evaluation."
section: "Scale"
tags: ["long-context", "attention", "flash-attention", "sliding-window", "rope", "yarn", "kv-cache", "lost-in-the-middle"]
---

# 22 — Long Context and Efficient Attention

💡 **In plain English**: Doubling sequence length taxes four things at once — (1) attention compute becomes quadratic, (2) KV cache grows linearly, (3) RoPE angles wrap into unseen territory, (4) mid-context attention gets diluted. FlashAttention only fixes (1) memory — never (2), (3), or (4). The rest needs GQA/MLA, sliding-window layers, Yarn/ABF scaling, and multi-hop eval suites.

You have pretrained a base LLM at a 4,096-token context window. Product asks for 128,000 tokens so users can paste entire codebases and legal contracts. You change a single configuration integer from 4,096 to 131,072 and launch a run. Within seconds, the first step crashes with an out-of-memory error on attention scores. You turn on FlashAttention, fit the step into memory, and watch prompt processing slow to a crawl while KV-cache memory chokes concurrent users at serve time. Worse, when you test retrieval on a 64,000-token document, the model finds facts at the very top and very bottom of the prompt, yet completely misses facts buried in the middle.

In the "Build an LLM" journey, extending context is never a single knob. Every doubling of sequence length taxes **four distinct budgets simultaneously**—and each one fails in a different place:

| Budget | How it scales | What breaks first |
|---|---|---|
| **Quadratic attention compute** | `O(T²)` per layer | Prefill time-to-first-token explodes before anything else bends |
| **Linear KV-cache VRAM** | `O(T)` per layer | Concurrent users drop as one 128k conversation eats a whole GPU |
| **Positional angle resolution** | RoPE frequency limit | Attention quality decays past the trained length |
| **Mid-context retrieval fidelity** | Attention dilution | The "lost in the middle" failure on 64k documents |

A Staff LLM Architect designs for all four together—or refuses to claim the length on the model card.

::request-flow{steps="128k Token Sequence/SRAM Query-Key Tiles/Online Softmax Rescaling/Linear KV Cache & Output" actions="Tile into SRAM,Stream & Rescale,Store Past Keys/Values" notes="Dense attention compares every token to every earlier token: doubling sequence length quadruples total query-key comparisons.|FlashAttention loads small blocks of Q, K, and V into fast on-chip SRAM so the massive T×T score matrix is never written to GPU HBM.|Each tile updates a running maximum and denominator sum, rescaling prior partial outputs cleanly without a second pass over keys.|Attention output writes back to HBM in O(T) memory, while inference still pays linear KV-cache storage for every retained past token."}
::

::scale-bars{title="Causal attention share of per-layer compute vs sequence length (8B-class layer)" bars="T = 2048,5.5,dense MLP and projections dominate|T = 8192,18.8,still MLP-heavy - attention rising|T = 32768,48.1,crossover point near 35k tokens|T = 131072,78.7,quadratic attention dominates|T = 524288,93.7,TTFT becomes tens of seconds"}
::

## Quick Thought Experiment

Suppose you run an 8B-parameter model (32 layers, 32 query heads, 8 KV heads via GQA, head dimension 128, BF16 precision at 2 bytes per value) and increase sequence length by **16×**, from **4,096 tokens** to **65,536 tokens**.

1. By what factor does a naive materialized attention score matrix grow?
2. By what factor does the inference KV cache grow, and how many gigabytes does a **single** 65,536-token request occupy in the KV cache?

<details>
<summary>Check your reasoning</summary>

1. **The naive score matrix grows by 256×** ($16^2$). Every query head compares $T$ queries against $T$ keys. At $T = 4,096$, one layer of 32 heads holds $32 \times 4,096 \times 4,096 \approx 536.9\text{ million}$ scores (~1.07 GB in BF16). At $T = 65,536$, one layer would hold $32 \times 65,536^2 \approx 137.4\text{ billion}$ scores (**~274.9 GB** for a single layer!), crashing an 80 GB GPU immediately unless FlashAttention tiles the computation in SRAM.
2. **The KV cache grows by 16×** (linearly with $T$). Per token, each layer stores 8 Key vectors and 8 Value vectors of dimension 128 in 2-byte BF16:
   - Bytes per token per layer = $2 \text{ (K and V)} \times 8 \text{ heads} \times 128 \text{ dim} \times 2 \text{ bytes} = 4,096\text{ bytes}$ (4 KB).
   - Across 32 layers = $32 \times 4\text{ KB} = 128\text{ KB per token}$ (0.125 MiB).
   - At 4,096 tokens: $4,096 \times 0.125\text{ MiB} = \mathbf{0.5\text{ GiB}}$.
   - At 65,536 tokens: $65,536 \times 0.125\text{ MiB} = \mathbf{8.0\text{ GiB}}$ for just **one** user's conversation—half the size of the 16 GB model weights themselves!

Notice how the two walls hit at different places: FlashAttention eliminates the 275 GB score-matrix memory wall, **but it does zero to shrink the 8 GiB KV cache or the 256× jump in attention math operations.**

</details>

---

## 1. The Two Walls of Long Context: Quadratic Prefill Compute vs. Linear KV Memory

Inside every Transformer block, two different mechanisms scale at two different rates with sequence length $T$:

- **Linear operations ($O(T)$)**: Token projections ($Q, K, V, O$) and feed-forward MLP layers (SwiGLU) process each token independently. Doubling $T$ doubles their FLOPs. At short lengths ($T \le 2,048$), these matrix multiplications dominate 85–95% of total runtime.
- **Quadratic attention ($O(T^2)$)**: Computing query-key similarities and weighting values compares every token position $i$ against all causal positions $j \le i$. Even when skipping the masked upper triangle, causal attention evaluates $\frac{T(T+1)}{2}$ pairs per head.

Let's compare the per-layer FLOPs of linear projections + SwiGLU MLP versus causal self-attention on an 8B-class layer (hidden dimension $d = 4,096$, MLP intermediate width $d_{ff} = 14,336$, GQA with 32 Q heads and 8 KV heads):

- **Per-token dense linear + MLP FLOPs**: Roughly $2 \times (4 \text{ attn projections + 3 SwiGLU matrices}) \approx 290\text{ MFLOPs per token}$. Across $T$ tokens, that is $290\text{M} \times T$.
- **Causal attention core FLOPs** ($Q K^T$ and $\text{Attn} \cdot V$, skipping future tokens): Roughly $2 \times T^2 \times d = 8,192 \times T^2$ FLOPs per layer.

| Sequence Length ($T$) | Linear + MLP FLOPs / Layer | Causal Attention FLOPs / Layer | Attention Share of Layer Compute | What Dominates Prefill Latency? |
| :--- | :--- | :--- | :--- | :--- |
| **2,048** | 0.59 TFLOPs | 0.034 TFLOPs | **~5.5%** | Dense weights (MLP & projections) |
| **8,192** | 2.38 TFLOPs | 0.55 TFLOPs | **~18.8%** | Still MLP-heavy, attention rising |
| **32,768** | 9.50 TFLOPs | 8.80 TFLOPs | **~48.1%** | **Crossover point** (~35k tokens) |
| **131,072** | 38.01 TFLOPs | 140.74 TFLOPs | **~78.7%** | Quadratic attention completely dominates |
| **524,288** | 152.04 TFLOPs | 2,251.80 TFLOPs | **~93.7%** | Time-to-First-Token (TTFT) becomes tens of seconds |

### Why FlashAttention Fixes Memory, Not FLOPs

Beginners often think "FlashAttention makes attention $O(T)$." **It does not.** FlashAttention makes attention **memory** $O(T)$ while performing the exact same $O(T^2)$ arithmetic.

Standard naive attention computes $S = Q K^T$, writes all $T^2$ floats out to slow GPU High-Bandwidth Memory (HBM), reads them back to compute softmax, writes the $T^2$ probabilities back to HBM, and reads them again to multiply by $V$. FlashAttention keeps a small tile of $Q$ in ultra-fast on-chip SRAM, streams tiles of $K$ and $V$ past it, maintains a running row maximum $m$ and running exponential sum $\ell$ (**online softmax**), and rescales the accumulator whenever a new tile contains a larger score. The $T \times T$ score matrix never touches HBM. Peak activation memory drops from hundreds of gigabytes to megabytes, and HBM bandwidth bottlenecks disappear—yet at 131k tokens, the tensor cores still execute 140.7 TFLOPs of attention math per layer.

At **decode time** (generating one new token at a time after prefill), compute per step drops to $O(T)$ because there is only 1 new query comparing against $T$ cached keys. Now the bottleneck flips from Tensor Core FLOPs to **KV-cache VRAM capacity and HBM memory bandwidth**:

| KV Architecture (8B Scale, 32 Layers, BF16) | Stored Vectors per Token / Layer | Bytes per Token (All 32 Layers) | 8k Context Cache (1 User) | 128k Context Cache (1 User) | Max Concurrent 128k Users on 64 GB Free VRAM |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **MHA** (32 KV heads × 128 dim) | 8,192 numbers (K+V) | 512 KB | 4.0 GiB | **64.0 GiB** | **1 user** |
| **GQA-8** (8 KV heads × 128 dim) | 2,048 numbers (K+V) | 128 KB | 1.0 GiB | **16.0 GiB** | **4 users** |
| **GQA-8 + FP8 KV** (1 byte/elem) | 2,048 numbers (K+V) | 64 KB | 0.5 GiB | **8.0 GiB** | **8 users** |
| **MLA** (Compressed latent $d_c = 512$ + 64 RoPE) | 576 numbers | 36 KB | 0.28 GiB | **4.5 GiB** | **14 users** |

---

## 2. Sub-Quadratic & Distributed Attention Architectures

When $T$ climbs from 128k toward 1M+ tokens, teams combine structural attention sparsity with multi-GPU sequence parallelism. Here is how modern techniques differ from older designs:

| Technique | How It Works | Memory / Compute Tradeoff | When Pros Use It Today | Failure Mode if Misused |
| :--- | :--- | :--- | :--- | :--- |
| **Full Causal + FlashAttention-2/3** | Exact causal attention over all $j \le i$ using tiled SRAM online softmax and warp specialization. | $O(T^2)$ compute, $O(T)$ activation memory, $O(T)$ KV cache. | Default backbone for high-accuracy models up to 32k–128k tokens. | Time-to-First-Token explodes past 128k; single-GPU KV cache saturates under concurrency. |
| **Sliding-Window Attention (SWA)** | Token $i$ only attends to the most recent $W$ tokens ($i - W < j \le i$). Rolling KV buffer overwrites older slots. | $O(T \cdot W)$ compute; KV cache hard-capped at $W$ tokens regardless of prompt length. | Local layers inside **hybrid stacks** (e.g., 3 SWA layers per 1 full-attention layer in Gemma 2/3 or Ministral). | Pure SWA across *all* layers loses exact verbatim lookup beyond $W$ tokens; multi-hop residual relay blurs exact quotes and IDs. |
| **Sparse / Block-Sparse + Sink Tokens** | Keeps initial "attention sink" tokens (positions 0–3) + local window + selected top-$k$ semantic blocks (NSA / MoBA). | Sub-quadratic prefill and selective KV reads when backed by hardware block-sparse kernels. | Ultra-long retrieval, streaming dialogue, and frontier 256k–1M native sparse training. | Building a boolean mask without a true block-skipping kernel pays 100% of $O(T^2)$ FLOPs for zero speedup; dropping sink tokens destabilizes softmax norms. |
| **Ring Attention (Context Parallelism)** | Splits sequence length $T$ into chunks across $P$ GPUs; shards pass $K, V$ blocks around a GPU ring while computing local online softmax. | Exact full attention; divides both activation memory and KV cache by $P$ GPUs. | Training and prefilling 128k–2M token sequences that cannot fit on a single 80 GB GPU. | Naive chunking gives GPU 0 almost no causal work and GPU $P-1$ massive causal work; requires **zig-zag / striped load balancing** across the ring. |
| **Linear / State-Space Hybrids (Mamba-2 / Gated DeltaNet)** | Replaces softmax K/V history in most layers with a fixed-size recurrent matrix state, interleaved with ~10–25% full-attention layers. | $O(T)$ prefill compute and $O(1)$ constant state memory on recurrent layers. | High-throughput long-context coding and agentic models needing fast 256k+ prefill and tiny caches. | Pure recurrent models struggle on dense needle-copying (" associative recall overflow") without periodic full-attention anchor layers. |

### The Hybrid Layer Insight

Why did pure Sliding-Window Attention (popularized in early Mistral 7B with $W = 4,096$) evolve into **interleaved hybrid stacks** (such as 3 or 5 sliding-window layers followed by 1 global full-attention layer)?

In pure SWA, layer 1 sees $W$ tokens back, layer 2 reads layer 1's summary to indirectly sense $2W$ tokens back, and layer $L$ theoretically reaches $L \times W$ tokens back. In practice, compressing a phone number or UUID through six residual summaries smears the exact digits. By keeping **every 4th or 6th layer as global full-context GQA** and making the remaining 75–83% of layers tight sliding windows ($W = 1,024$ or $4,096$), you cut total KV-cache RAM and long-context attention FLOPs by **3×–5×** while preserving a direct, single-hop verbatim copy highway across the entire 128k+ window!

### Worked Hybrid KV-Cache Math: Pure Global GQA vs. 3:1 Interleaved Hybrid

Let's run the exact 128k KV-cache numbers on a **32-layer 8B model** (GQA-8, head dim 128, BF16 = 4 KB per layer per token) comparing **all-global attention** against a **3:1 SWA-to-Global hybrid** (24 local SWA layers capped at $W = 4,096$, plus 8 global layers storing all 131,072 tokens):

| Architecture Variant | Local SWA Layers Cache ($T=128\text{k}$) | Global Full Layers Cache ($T=128\text{k}$) | Total KV Cache per 128k User | Concurrency Gain on 64 GB Free VRAM |
| :--- | :--- | :--- | :--- | :--- |
| **32 Global GQA-8 Layers** | 0 GiB | $32 \times 4\text{ KB} \times 131,072 = \mathbf{16.0\text{ GiB}}$ | **16.00 GiB** | 4 concurrent 128k users |
| **24 SWA ($W=4\text{k}$) + 8 Global Layers** | $24 \times 4\text{ KB} \times 4,096 = \mathbf{0.375\text{ GiB}}$ | $8 \times 4\text{ KB} \times 131,072 = \mathbf{4.0\text{ GiB}}$ | **4.38 GiB** | **14 concurrent 128k users (3.65× more!)** |
| **24 SWA ($W=4\text{k}$) + 8 Global + FP8 KV** | **0.188 GiB** | **2.0 GiB** | **2.19 GiB** | **29 concurrent 128k users (7.3× more!)** |

Notice what happened: capping 75% of the layers at a rolling 4,096-token buffer shrunk those 24 layers from 12.0 GiB down to **0.375 GiB**, while the 8 global layers kept 100% exact single-hop lookup across all 131,072 positions!

### How Ring Attention Distributes a Single 1M-Token Prompt Across GPUs

Even with FlashAttention and hybrid layers, prefilling a **1,048,576-token** prompt on a single GPU hits an activation and KV-cache ceiling (even in BF16, just one layer's $Q, K, V$ activations for 1M tokens at width 4,096 occupy $3 \times 10^6 \times 4,096 \times 2 \approx 24.6\text{ GB}$!). **Context Parallelism (Ring Attention)** breaks the single-GPU wall without approximating attention:

1. **Sequence Sharding**: Split the 1M-token sequence across $P = 8$ GPUs so each GPU holds 131,072 query tokens locally.
2. **Overlapped KV Ring Passing**: Arrange the 8 GPUs in a logical ring (`GPU 0 → GPU 1 → ... → GPU 7 → GPU 0`). In round 1, each GPU computes FlashAttention online-softmax scores between its local $Q$ chunk and its local $K, V$ chunk while simultaneously sending its $K, V$ chunk to its neighbor over NVLink/InfiniBand.
3. **Zig-Zag Load Balancing**: Under a causal mask, tokens `0..131k` only attend to `131k` keys (1 block of work), whereas tokens `917k..1048k` attend to all `1,048k` keys (8 blocks of work!). Naive contiguous chunking leaves GPU 0 idle 87% of the time while GPU 7 bottlenecks the step. **Striped / Zig-Zag partitioning** assigns GPU 0 both the *earliest* chunk (`Block 0`, tiny work) and the *latest* chunk (`Block 15`, huge work), GPU 1 gets `Block 1 + Block 14`, and so on—giving every single GPU in the ring **identical FLOP workloads**!

---

## 3. Positional Extension: Why RoPE Breaks Past $T_{\text{train}}$ and How YaRN Fixes It

As covered in [Chapter 12 — Positional Encodings](/llm/12-positional-encodings), modern LLMs encode token distance using **Rotary Position Embeddings (RoPE)**. Every head's $d_{\text{head}}$ dimensions are paired into 2D coordinates $(x_{2m}, x_{2m+1})$ and rotated by an angle $\theta_m \cdot p$, where $p$ is the token index and $\theta_m = b^{-2m / d_{\text{head}}}$ decreases geometrically from fast high-frequency rotations ($m = 0$, rotating every single token) to ultra-slow low-frequency rotations ($m = d_{\text{head}}/2 - 1$, sweeping less than one full circle across thousands of tokens).

### Concrete Angle Walkthrough: Out-of-Distribution Collapse

Suppose a model was pretrained at $T_{\text{train}} = 4,096$ with base $b = 10,000$ and $d_{\text{head}} = 128$ (64 frequency pairs):

- **Fastest pair ($m = 0$)**: $\theta_0 = 1.0\text{ rad/token}$. Even within 4,096 tokens, this channel completed $\frac{4,096}{2\pi} \approx 652$ full $360^\circ$ rotations. Seeing rotation #1,300 at token 8,192 is nothing new—it has already seen every angle on the unit circle hundreds of times.
- **Slowest pair ($m = 63$)**: $\theta_{63} = 10,000^{-126/128} \approx 0.000115\text{ rad/token}$ (wavelength $\lambda_{63} = \frac{2\pi}{\theta_{63}} \approx 54,410\text{ tokens}$). During all of 4,096-token pretraining, relative distances $p - q$ only ever swept angles between **$0\text{ rad}$ and $0.47\text{ rad}$ ($0^\circ$ to $27^\circ$)**!
- **What breaks at token 32,768?** If you feed 32,768 tokens without scaling, the slow channels rotate to $32,768 \times 0.000115 = \mathbf{3.77\text{ rad}}$ (**$216^\circ$**—pointing in the *opposite* hemisphere from anything seen during pretraining!). Dot products flip sign, attention weights scatter wildly, and perplexity explodes from ~6 to >1,000 immediately past position 4,096.

### How Modern RoPE Extension Techniques Differ

To extend a 4k model to 32k or 128k (scale factor $s = \frac{T_{\text{new}}}{T_{\text{train}}} = 8$ or $32$), researchers realized you **must not treat fast and slow frequencies the same**:

| RoPE Extension Method | Mathematical Adjustment | Effect on Local Resolution (Adjacent Tokens) | Effect on Global Range | Required Continued Training |
| :--- | :--- | :--- | :--- | :--- |
| **Naive Extrapolation** | Keep $p$ and base $b$ unchanged past $T_{\text{train}}$. | Perfect local step size. | **Catastrophic collapse**: slow channels enter unseen negative quadrants. | Fails even with light tuning unless trained on full target length. |
| **Linear Position Interpolation (PI)** | Divide all positions by $s$: $p' = p / s$. | **Blurs local tokens**: tokens 1 step apart at $s=32$ look $1/32$ of a token apart, confusing syntax & spelling. | Safely maps $T_{\text{new}}$ back inside $[0, T_{\text{train}}]$. | Needs ~1B–2B long-context tokens to adapt to squished local steps. |
| **ABF / NTK-Aware Base Scaling** | Increase RoPE base $b' = b \cdot s^{\frac{d}{d-2}}$ (e.g., $b = 10,000 \rightarrow 500,000$ or $5,000,000$). | Fast channels barely slow down, preserving sharp local token order. | Slowest channels slow down dramatically so their max angle stays bounded. | Standard for **long-context continued pretraining** (Llama 3 increased base to 500,000 for 128k; Qwen/Gemma use 1M–10M). |
| **YaRN (NTK-by-Parts + Attention Temp)** | Splits frequencies into 3 bands by wavelength $\lambda_m$: **no scaling** when $\lambda_m \ll T_{\text{train}}$, **linear interpolation** when $\lambda_m > T_{\text{train}}$, smooth ramp in between, plus attention softmax temperature $\sqrt{1/t} \approx 0.1 \ln(s) + 1$. | **Zero degradation** on local grammar and punctuation because high-frequency bands are untouched. | Cleanly compresses only out-of-bound low frequencies and counteracts attention entropy dilution over 128k keys. | Gold standard for **low-budget context extension** (~0.1% of pretraining tokens, e.g., 400M–2B tokens). |

> **Why YaRN adjusts softmax temperature:** Even with perfect position angles, taking a softmax over 128,000 keys instead of 4,096 keys forces the denominator $\sum_{j} e^{s_j}$ to grow 32× larger on uniform background noise, flattening sharp attention peaks ("entropy dilution"). Scaling logits slightly upward restores crisp retrieval focus across 100k+ distractors.

---

## 4. Long-Context Training Curriculum & Document Masking

You never pretrain an LLM at 128,000 tokens from step 1. Because quadratic attention dominates at 128k, doing all 15 trillion pretraining tokens at 128k length would waste over 70% of your GPU cluster budget on attention FLOPs across short web pages packed together!

Instead, production labs run a **staged context curriculum**:

1. **Stage 1 — Base Pretraining (95–99% of token budget, e.g., 4k or 8k context)**: Train on trillions of tokens at 4,096 or 8,192 sequence length where linear MLP FLOPs dominate and GPU utilization (MFU) exceeds 50%. Pack multiple shorter documents into each 8k row, using **intra-document causal masks** (block-diagonal masks reset at `<eos>`) so Document B cannot cheat by attending to Document A.
2. **Stage 2 — Progressive Long-Context Extension (1–5% of token budget, e.g., 8k → 32k → 128k)**: Raise the RoPE base (e.g., from 500k to 5M or apply YaRN), enable Ring Attention across nodes, and continue training on 50B–500B tokens mixing **genuinely long documents** (repositories, books, multi-file diffs, long transcripts—~30–40% of mix) with **high-quality short replay data** (~60–70% of mix so short-context reasoning and MMLU do not regress).
3. **Stage 3 — Long-Context SFT ([Chapter 24](/llm/24-supervised-fine-tuning-and-chat-templates))**: Include multi-document synthesis, long-codebase Q&A, and multi-hop needle citation tasks in Supervised Fine-Tuning so the assistant learns to **query** its newly extended window rather than just maintaining low perplexity over long prose.

### Worked Compute Budget: Why Stage-1 Short + Stage-2 Long Saves $4M+ in GPU Hours

Suppose you pretrain an **8B model on 10 trillion tokens**. Look at total cluster FLOPs if you trained all 10T tokens at 128k context from day one versus running a **99% @ 8k + 1% (100B tokens) @ 128k** staged curriculum (using our layer FLOP figures across 32 layers, multiplying forward by 3 for forward + backward):

| Pretraining Strategy (10T Total Tokens, 8B Model) | Stage 1 Compute (8k Context) | Stage 2 Extension Compute (128k Context) | Total Cluster FLOPs | Cost Efficiency & Result |
| :--- | :--- | :--- | :--- | :--- |
| **Naive All-128k Pretraining (10T @ 128k)** | 0 | $10\text{T tokens} \rightarrow \approx \mathbf{4.18 \times 10^{23}\text{ FLOPs}}$ | **$4.18 \times 10^{23}$ FLOPs** | ❌ **6.1× more expensive!** Wastes 78% of cluster hours on quadratic attention over packed short web pages. |
| **Staged Curriculum (9.9T @ 8k + 100B @ 128k)** | $9.9\text{T tokens} \rightarrow \approx 6.72 \times 10^{22}\text{ FLOPs}$ | $0.1\text{T tokens} \rightarrow \approx 4.18 \times 10^{21}\text{ FLOPs}$ | **$7.14 \times 10^{22}$ FLOPs** | ✅ **Saves 83% of total compute** while delivering identical 128k RULER performance! |

---

## 5. Lost in the Middle & Claimed vs. Effective Context Length

A marketing page claiming "128k Context Window" only guarantees that the API will not throw an HTTP 400 error at 120,000 tokens. It does **not** mean the model reads all 120,000 tokens equally well.

### The U-Shaped "Lost in the Middle" Curve

In *Lost in the Middle* (Liu et al.), evaluating models by hiding a key fact inside 20–100 retrieved documents revealed a stark **U-shaped accuracy curve**:

| Fact Position in 64k Prompt | Typical Naive Long-Context Model Accuracy | Well-Trained Long-Context Model Accuracy | Underlying Attention Mechanism |
| :--- | :--- | :--- | :--- |
| **0%–10% (Primacy / Beginning)** | **92%** | **98%** | Early tokens act as **attention sinks** and carry minimum cumulative positional drift. |
| **25% Depth** | 68% | 94% | Mid-early tokens lose sink privilege and compete against tens of thousands of keys. |
| **50% Depth (Dead Center)** | **48%** | **91%** | Peak entropy dilution: farthest from prompt start *and* farthest from current query recency window. |
| **75% Depth** | 71% | 95% | Enters medium-wavelength RoPE neighborhood of the user's final question. |
| **95%–100% (Recency / End)** | **95%** | **99%** | High-frequency local RoPE heads strongly boost nearby recent tokens right before generation starts. |

### Why Perplexity Lies About Long Context (and What Pros Measure Instead)

Low perplexity at 128k tokens is almost worthless as proof of 128k capability. Next-token perplexity averages across all 128,000 tokens, and **98% of words in natural text only depend on the last 50–500 words** ("The cat sat on the ___"). A model whose effective memory dies past 8k tokens will still score terrific perplexity at 128k!

To find a model's **true effective context length** (as opposed to claimed length), evaluate across depths `[0%, 25%, 50%, 75%, 100%]` and lengths `[4k, 16k, 32k, 64k, 128k]` using progressively harder tests:

1. **Single-Needle-in-a-Haystack (NIAH)**: Necessary sanity check, **not sufficient**—many weak models pass single-needle tests via simple lexical key matching while failing real tasks.
2. **Multi-Needle & Multi-Hop Reasoning (RULER / BABILong)**: Scatter 4 related facts at depths 15%, 40%, 65%, and 85% ("Alice holds key X", "Key X opens vault Y", "Vault Y contains code 7492") and ask for the final derived answer. Usually drops 15–40 points below single-needle scores!
3. **Full-Context Aggregation**: Ask "How many server logs in this 96k file returned status 503?"—forcing attention to aggregate across the *entire* window rather than plucking a single spiky token.

### A Production Context Truth Table

Whenever you audit or publish a long-context checkpoint, report all four columns explicitly instead of quoting a single header number:

| Checkpoint Stage | Native Pretrain Length | Claimed Config Length | Single-Needle Passkey @ 128k | Multi-Hop RULER @ 50% Depth (Effective Length) | Verdict |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **Unadapted 8k Base + Config Bump** | 8,192 | 131,072 | 12% (collapses past 8k) | 0% past 8k (**Effective: 8k**) | ❌ Broken extrapolation |
| **8k Base + Serve-Time Dynamic NTK Only** | 8,192 | 131,072 | 78% @ 32k, 31% @ 128k | >85% up to 16k (**Effective: 16k**) | ⚠️ Emergency stretch only |
| **Stage-2 YaRN / ABF Continued Pretrain (50B tok)** | 8,192 → 131,072 | 131,072 | 99% @ 128k | >85% up to 64k, 74% @ 128k (**Effective: 64k**) | ✅ Strong mid-range RAG |
| **Stage-2 Long Pretrain + Stage-3 Multi-Doc SFT** | 8,192 → 131,072 | 131,072 | 99.8% @ 128k | **91% @ 128k** (**Effective: 128k**) | 🏆 True production 128k |

---

## 💡 Tips & Tricks

- **Log Three Separate Lengths**: Always track `T_pretrained`, `T_max_configured`, and `T_effective_eval` (the max length where multi-hop RULER stays above 85% across all depths). Never treat config capacity as proven capability.
- **Put Instructions & Questions at the Very End (or Both Ends)**: Because causal attention only flows left-to-right, placing the user's question *before* a 60k document means the document tokens are encoded without knowing what question matters! Placing the question at the **end** (or repeating it before and after the documents) lets the final query tokens attend back across the entire haystack with exact intent, often jumping accuracy by 15–25%.
- **Budget KV Cache Before Promising Concurrency**: Multiply `2 × Layers × KV_Heads × Head_Dim × Precision_Bytes × Target_Length` before sizing GPUs. Combine GQA/MLA with **FP8 KV-cache quantization** and **PagedAttention** ([Chapter 29](/llm/29-inference-systems-kv-batching-speculation)) to double concurrency with negligible perplexity loss.
- **Use Hybrid Local + Global Layers**: When designing a custom architecture for 128k+ tokens, interleave 3–5 sliding-window layers ($W = 2,048$ or $4,096$) with 1 global GQA layer. You slash KV RAM and prefill FLOPs by ~70% while keeping single-hop global retrieval intact.
- **Mix 60%+ Short Data During Long-Context Extension**: Fine-tuning purely on 128k books or code dumps causes short-prompt accuracy to degrade. Always blend short high-quality pretraining/instruction replay into your RoPE/YaRN extension stage.
- **Account for Tokenizer Fertility and Chat Templates**: A verbose JSON schema, system prompt, and chat markers consume context before the user's document starts, and a fragmented tokenizer ([Chapter 14](/llm/14-tokenization)) burns 2–3× more tokens on non-English text or code than English prose.

---

## ⚠️ Edge Cases & Gotchas

- **Serve-Time Dynamic RoPE Scaling Without Fine-Tuning**: Turning on `rope_scaling` in your inference server config on an unadapted 8k checkpoint compresses token spacing into fractional angles the weights never trained on. It avoids total gibberish at 16k, yet silently drops multi-hop reasoning and math accuracy by 10–30%. Always run continued adaptation after changing RoPE schedules.
- **Cross-Document Attention Bleed in Packed Batches**: During Stage 1 pretraining, packing twenty 400-token articles into one 8,192-token sequence *without* resetting the attention mask and position IDs (`0, 1, 2...`) at document boundaries teaches the model to hallucinate facts from earlier unrelated articles and biases positions toward giant indices. Use FlashAttention variable-length (`cu_seqlens`) document isolation.
- **Attention Sink Eviction Crash**: The first 1–4 tokens of a prompt (often `<bos>` or initial system tokens) absorb massive "no-op" softmax probability mass whenever a head has nothing relevant to attend to. If a naive rolling sliding-window cache evicts token 0 once prompt length passes $W$, softmax denominators destabilize and outputs collapse into gibberish. Rolling caches must pin the first ~4 **sink tokens** permanently (`StreamingLLM` pattern) unless layers were explicitly trained with strict sliding masks from scratch.
- **32-Bit Integer Overflow in Custom Attention/Mask Math**: At $T = 65,536$, computing $T \times T$ equals $4,294,967,296$—which overflows signed 32-bit integers (`2,147,483,647`) into negative numbers, causing silent memory corruption or crash-on-launch in naive C++/CUDA index calculations. Always use 64-bit integer indexing (`int64`) for sequence offset arithmetic.
- **Causal Mask Off-By-One (`j < i` vs. `j <= i`)**: Allowing strictly past tokens (`j < i`) blocks token $i$ from attending to **itself**, creating an all-`-inf` row at position 0 that turns `softmax([-inf, ...])` into `NaN` across the entire batch! Standard causal self-attention must permit `j <= i`.
- **Silent Prompt Truncation in Evaluation Harnesses**: Many benchmark runners default to `max_length = 4096` and silently slice off the left or right of 64k prompts. Your dashboard proudly prints a score for "64k eval" while actually measuring a truncated 4k snippet! Always assert `actual_evaluated_tokens == raw_prompt_tokens`.

---

## 🧠 Quick Quiz

**Scenario:** Your team takes an open-weights 8B model pretrained at 8,192 context (`rope_theta = 500,000`), edits `config.json` to set `max_position_embeddings = 65536` and linear `rope_scaling = 8.0` **without** running any continued fine-tuning, and celebrates because:
1. 64k next-token perplexity on Project Gutenberg novels is still a crisp `6.4`.
2. A single Needle-in-a-Haystack passkey placed 200 tokens before the end of a 64k prompt scores `99%`.

In production, enterprise RAG users upload 50k-token financial filings with 15 chunks and report two failures: (a) facts from chunks 6–9 in the middle of the prompt are ignored half the time, and (b) basic Python syntax and arithmetic on short 500-token prompts got noticeably worse! Explain mechanically why **both** production failures happened despite the two green tests.

<details>
<summary>Answer</summary>

1. **Why short-prompt Python/math degraded (Linear Interpolation Resolution Loss):** Setting linear `rope_scaling = 8.0` divides *every* token position by 8 ($p' = p / 8$), including high-frequency channels that control local adjacent-token order! Two adjacent tokens (`pos 10` and `pos 11`) now appear only `0.125` positional units apart—an unnaturally squished fractional distance the frozen attention heads were never trained to separate cleanly. Switching to **YaRN** (which leaves high-frequency short-wavelength channels untouched) plus a brief fine-tuning run prevents short-context blur.
2. **Why mid-prompt facts failed despite green perplexity and end-needle tests:**
   - **Perplexity on novels** is dominated by local 50–300 token grammar dependencies, so long-range attention failure barely moves average perplexity.
   - **Testing a needle 200 tokens from the end** only tests local recency attention (`depth ≈ 99.7%`), where local proximity rescues retrieval. In the dead center (`chunks 6–9`, ~50% depth), unadapted attention suffers **entropy dilution** across 50,000 keys plus uncalibrated interpolated angles, triggering classic **Lost-in-the-Middle** collapse. Multi-depth RULER evaluation (`0%, 25%, 50%, 75%, 100%`) plus YaRN attention-temperature scaling and long-context continued tuning would have caught and fixed it before launch.

</details>

---

Next up: before transitioning into Post-Training, [Chapter 23 — Encoder, Decoder, and Encoder-Decoder Families](/llm/23-encoder-decoder-families) steps back to compare how **attention masks and pretraining objectives** separate BERT-style bidirectional encoders, GPT-style causal decoders, T5-style encoder-decoders, and Prefix LMs—and how a single leaked mask bit invalidates an entire training run.
