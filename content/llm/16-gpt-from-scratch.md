---
title: "16 — GPT from Scratch"
description: "Complete architectural blueprint of a decoder-only GPT: exact tensor dimensions, parameter & VRAM math, classic GPT-2 vs modern Llama/DeepSeek blocks, weight tying, next-token loss, and autoregressive generation."
section: "Building a GPT"
tags: ["gpt", "architecture", "causal-attention", "language-model", "generation"]
---

# 16 — GPT from Scratch

Up to this point in the course, you have studied every organ of an LLM in isolation: matrix projections, softmax probabilities, multi-head causal attention ([11 — Multi-Head Attention, Masks, and KV Cache](/llm/11-multi-head-attention-masks-and-kv-cache)), positional encodings ([12 — Positional Encodings](/llm/12-positional-encodings)), normalization and feed-forward blocks ([13 — Transformer Blocks: Norms, Residuals, FFNs](/llm/13-transformer-blocks-norms-residuals-ffns)), tokenization ([14 — Tokenization](/llm/14-tokenization)), and packed data streams ([15 — Pretraining Data Pipelines](/llm/15-pretraining-data-pipelines)).

Now we bolt every piece onto one chassis and trace **a complete decoder-only GPT end to end**.

Here is the secret every Staff LLM Architect knows: **a 10-million-parameter toy GPT on a laptop and a 70-billion-parameter frontier Llama model on 1,024 GPUs have the exact same five-stage blueprint and obey the exact same tensor-shape invariants.** Only four numbers change — vocabulary size ($V$), hidden width ($C$ or $d_{\text{model}}$), head count ($H$), and layer depth ($L$). If you can trace a batch of integer IDs all the way to next-token cross-entropy loss and autoregressive generation by hand, and calculate every megabyte of weights, gradients, optimizer states, and KV cache on the back of a napkin, no LLM architecture paper will ever intimidate you again.

::request-flow{steps="Integer IDs (B × T)/Residual Stream (B × T × C)/L Causal Decoder Blocks/Logits (B × T × V) & Loss" actions="Embed Lookup,Attend & Transform,Final Norm & Project" notes="Look up each integer ID in the V × C embedding matrix so every token becomes a dense vector of width C.|Each Pre-Norm block reads the stream, mixes past context via causal self-attention, applies a position-wise FFN, and adds both updates back to the stream.|Apply one final normalization layer and multiply by the C × V LM Head so every single time step outputs V raw vocabulary scores.|During training, compare position t logits against true token t+1 via cross-entropy; during generation, sample only from the final position T."}
::

**Interactive Architecture Explorer** · Double the context length while keeping hidden width and layer depth fixed — watch how KV cache memory climbs while total model parameters stay completely unchanged! Then reset context and double hidden width $C$ to see quadratic parameter growth ($O(C^2)$) in action.

::model-lab
::

## Quick Thought Experiment

Suppose we feed a miniature batch of **2 prompts**, each **8 tokens long** (`B = 2, T = 8`), into a compact GPT configured with:
- Vocabulary size `V = 1,000`
- Hidden residual stream width `C = 64`
- Attention heads `H = 4` (standard Multi-Head Attention)
- Decoder depth `L = 6` blocks

Without looking ahead:
1. What is the exact 3D shape of the tensor immediately after the token embedding lookup?
2. Inside Block 1's causal self-attention, what is the 4D shape of the raw attention score matrix (`Q × K^T`) before softmax?
3. What is the exact 3D shape of the output tensor after Block 6, and what is the 3D shape of the final `logits` tensor right before loss calculation?

<details>
<summary>Check your reasoning</summary>

1. **After Token Embedding (`V × C` lookup on `2 × 8` IDs)**: **`(2, 8, 64)`** — 2 sequences, 8 token positions, each represented by a 64-number vector.
2. **Attention Score Matrix (`Q × K^T`)**: Because width `C = 64` splits evenly across `H = 4` heads, each head has dimension `d_head = 64 / 4 = 16`. Reshaping queries and keys per head yields `(2, 4, 8, 16)`. Multiplying `(2, 4, 8, 16)` by transposed keys `(2, 4, 16, 8)` produces **`(2, 4, 8, 8)`** — for each of the 2 prompts and each of the 4 heads, an `8 × 8` grid scoring how strongly query position $i$ attends to key position $j$.
3. **After Block 6 & Final Logits**: Every transformer block preserves the residual stream shape identically! So after Block 1, Block 2, ..., and Block 6, the tensor is still **`(2, 8, 64)`**. Finally, multiplying `(2, 8, 64)` by the LM Head (`64 × 1,000`) produces **`(2, 8, 1,000)`** — 1,000 vocabulary scores at **every single one** of the 8 token positions simultaneously! (If your logits ever come out `(2, 1,000)` during training, you accidentally pooled or sliced away the time dimension and threw away 87.5% of your training signal!)

</details>

---

## 1. The Residual Stream Mental Model: An Assembly Line Conveyor Belt

Beginners often picture a 32-layer neural network like a destructive pipe where Layer 1 transforms $x$ into $h_1$, Layer 2 overwrites $h_1$ into $h_2$, and Layer 32 spits out a word. **That is the wrong mental model for a GPT.**

Picture the **residual stream** (`shape: B × T × C`) as a continuous, high-speed **shared conveyor belt** running straight from the input token embeddings all the way to the final vocabulary readout:
1. **Token Embedding** places the initial vector for each token onto the conveyor belt (`x_0`).
2. **Attention Sub-layers** read from the belt (through a protective Pre-Norm lens), look **horizontally backward across earlier positions** (`0 .. t`) to gather context (e.g., matching pronoun `"it"` at position 7 back to `"trophy"` at position 2), and **add** a delta vector back onto the belt (`x = x + Attention(Norm(x))`).
3. **Feed-Forward (FFN / MLP) Sub-layers** read from the belt, look **purely vertically within each single token position independently** (position 7 never talks to position 6 inside the FFN!), process factual associations and non-linear feature combinations, and **add** their delta vector back onto the belt (`x = x + FFN(Norm(x))`).
4. **Final Norm + LM Head** reads the accumulated vector off the end of the belt and translates it into next-token scores.

Notice two profound consequences of this conveyor-belt design:
- **Attention is the ONLY place tokens ever talk to other tokens.** Every embedding lookup, RMSNorm/LayerNorm, FFN, and LM Head operates independently on each token position in parallel!
- **Unbroken Gradient Highway**: Because every block *adds* onto `x` rather than replacing `x`, gradients during backpropagation flow straight backward down the belt from the final loss directly to Layer 1 without vanishing through 64 matrix multiplications.

---

## 2. Step-by-Step Tensor Trace Through a Complete GPT

Let us walk a real batch of **4 sequences of 1,024 tokens (`B = 4, T = 1024`)** through a realistic **12-layer, 768-width GPT** (`V = 50,304`, `C = 768`, `H = 12` heads, `d_head = 64`, `L = 12`) — the exact scale of GPT-2 Small — and inspect every single transformation:

| Stage | Operation What Transforms | Input Shape | Weight Matrix Shape(s) | Output Shape | Key Invariant / Constraint |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **1. Input** | Integer token IDs from packed shard | `(4, 1024)` | — | `(4, 1024)` | Every ID must satisfy `0 <= id < 50,304`. |
| **2. Embed** | Lookup rows in Token Embed table *(+ Pos Embed if absolute)* | `(4, 1024)` | `W_tok: (50304, 768)` | `(4, 1024, 768)` | Initializes the residual stream conveyor belt. |
| **3a. Pre-Norm 1** | Normalize each 768-dim token vector to unit RMS/variance | `(4, 1024, 768)` | `gamma_1: (768,)` | `(4, 1024, 768)` | Normalized copy goes into Attention; raw stream waits for `+`. |
| **3b. QKV Proj** | Project stream into Queries, Keys, Values & split 12 heads *(+ RoPE on Q, K)* | `(4, 1024, 768)` | `W_q, W_k, W_v`: each `(768, 768)` *(or smaller K,V in GQA)* | `Q, K, V`: each `(4, 12, 1024, 64)` | `C (768)` **must** be evenly divisible by `H (12)`! |
| **3c. Causal Attn** | Scaled dot-product $\frac{QK^T}{\sqrt{64}}$, upper-triangle $-\infty$ mask, softmax $\times V$ | `Q, K, V`: `(4, 12, 1024, 64)` | Score grid: `(4, 12, 1024, 1024)` *(fused in SRAM via FlashAttn)* | `(4, 12, 1024, 64)` → merge heads `(4, 1024, 768)` | Softmax runs across **key positions** (last axis); future positions get exact `0.0` weight. |
| **3d. Attn Out + Add** | Mix information across the 12 heads & add onto residual stream | `(4, 1024, 768)` | `W_o: (768, 768)` | `(4, 1024, 768)` | First residual write into the conveyor belt. |
| **4a. Pre-Norm 2** | Normalize stream again before FFN | `(4, 1024, 768)` | `gamma_2: (768,)` | `(4, 1024, 768)` | Stabilizes FFN inputs across depth. |
| **4b. FFN + Add** | Expand width (e.g., $4\times = 3072$ GELU or $\frac{8}{3}\times = 2048$ SwiGLU), activate, project back to `768`, add to stream | `(4, 1024, 768)` | Classic: `(768, 3072)` & `(3072, 768)`<br>SwiGLU: 3 matrices `(768, 2048)`×2 & `(2048, 768)` | `(4, 1024, 768)` | Second residual write; repeat Steps 3–4 for all `L = 12` blocks! |
| **5. Final Norm** | Mandatory final normalization on top of Pre-Norm stack | `(4, 1024, 768)` | `gamma_f: (768,)` | `(4, 1024, 768)` | Without this, cumulative residual variance explodes logit magnitudes! |
| **6. LM Head** | Project each position's 768-vector to `50,304` vocab scores | `(4, 1024, 768)` | `W_head: (768, 50304)` *(often tied to `W_tok^T`)* | **`(4, 1024, 50304)`** | `4 × 1024 = 4,096` parallel next-token predictions in 1 pass! |

---

## 3. Exact Parameter Count & VRAM Math: Where Do Billions of Parameters Live?

Beginners often guess that "attention is the brain of the LLM, so most parameters must be in attention." Let us run the exact parameter arithmetic on two real architectures — our **124M GPT-2 Classic** (`L=12, C=768, V=50,304`, tied embeddings, 4× GELU MLP) versus a **Modern 8B-Class LLM** (`L=32, C=4096, V=128,256`, untied embeddings, GQA with 32 query heads & 8 KV heads so `K` and `V` project to `1024` instead of `4096`, and SwiGLU FFN with intermediate width `D_ff = 14,336`):

| Component Formula | 124M Classic GPT (`C=768, L=12, MHA, Tied`) | Modern 8B LLM (`C=4096, L=32, GQA-8, SwiGLU, Untied`) | Share of 8B Model |
| :--- | :--- | :--- | :--- |
| **Embeddings (`V × C`)** | $50,304 \times 768 = \mathbf{38.63\text{M}}$ | $128,256 \times 4,096 = \mathbf{525.34\text{M}}$ | ~6.5% |
| **Attention per Block** | $4 C^2 = 4 \times 768^2 = 2.36\text{M}$<br>($\times 12\text{ layers} = \mathbf{28.31\text{M}}$) | $W_q(4096^2) + W_k(4096\times1024) + W_v(4096\times1024) + W_o(4096^2) = 41.94\text{M}$<br>($\times 32\text{ layers} = \mathbf{1,342.18\text{M}}$) | **~16.7%** |
| **FFN / MLP per Block** | $2 \times (C \times 4C) = 8 C^2 = 4.72\text{M}$<br>($\times 12\text{ layers} = \mathbf{56.62\text{M}}$) | $3 \times (4,096 \times 14,336) = 176.16\text{M}$ *(Gate + Up + Down)*<br>($\times 32\text{ layers} = \mathbf{5,637.14\text{M}}$) | **~70.2%** |
| **Norms (All Layers + Final)** | $(2\times12 + 1)\times 768 \approx \mathbf{0.02\text{M}}$ | $(2\times32 + 1)\times 4,096 \approx \mathbf{0.27\text{M}}$ | <0.01% |
| **Output LM Head (`C × V`)** | **0 extra** *(weight-tied to Token Embed!)* | $4,096 \times 128,256 = \mathbf{525.34\text{M}}$ *(untied)* | ~6.5% |
| **Total Parameters** | **~123.6 Million** | **~8.03 Billion** | **100%** |

Look closely at that distribution on a modern 8B model:
1. **Over 70% of all parameters live inside the Feed-Forward Networks (FFNs)**, while attention holds less than 17%!
2. **Napkin Formula for Any Dense Transformer**: Excluding embeddings, a classic MHA + 4×-MLP block has $4C^2 + 8C^2 = \mathbf{12 C^2}$ parameters per layer (or roughly $10.5\text{ to }13 C^2$ with GQA + SwiGLU). Multiply $12 L C^2$ in your head (`12 × 32 × 4096² ≈ 6.44B` body + `1.05B` vocab ≈ `7.5–8B`) and you can size any transformer in five seconds!
3. **Training VRAM Reality Check**: How much GPU memory does that 8.03B model take to train from scratch?
   - **BF16 Weights**: $8.03\text{B} \times 2\text{ bytes} \approx \mathbf{16.1\text{ GB}}$
   - **BF16 Gradients**: $8.03\text{B} \times 2\text{ bytes} \approx \mathbf{16.1\text{ GB}}$
   - **FP32 Master Weights + AdamW Momentum & Variance ($4+4+4 = 12\text{ bytes/param}$)**: $8.03\text{B} \times 12\text{ bytes} \approx \mathbf{96.4\text{ GB}}$
Notice that an 8B model **cannot even fit on a single 80 GB H100 GPU** for full AdamW pretraining without mixed-precision memory optimizations and multi-GPU sharding (covered in [19 — Mixed Precision, Accumulation, and Checkpointing](/llm/19-mixed-precision-accumulation-checkpointing) and [20 — Scaling Laws and Compute Budgets](/llm/20-scaling-laws-and-compute-budgets))!

### Worked Forward-Pass Numerical Walkthrough (Tiny 2-Dim, 3-Token GPT)
To make sure nothing inside a GPT feels like magic, trace real numbers through a single head at `T = 3` tokens (`"I"`, `"love"`, `"AI"`) with hidden width `C = 2` (`d_head = 2`):
1. **Residual Vectors Entering Attention (Post-RMSNorm)**:
   - Pos 0 (`"I"`): `[1.0, 0.0]`
   - Pos 1 (`"love"`): `[0.0, 1.0]`
   - Pos 2 (`"AI"`): `[0.7, 0.7]`
2. **Assume Identity `Q, K, V` Matrices for Clarity (`Q = K = V = x`)**:
   - Let us compute how Pos 2 (`"AI"`, query `[0.7, 0.7]`) attends across all three positions (`scale = 1 / √2 ≈ 0.707`):
   - Raw dot score vs Pos 0 (`[1.0, 0.0]`): $(0.7\times1.0 + 0.7\times0.0) \times 0.707 = \mathbf{+0.495}$
   - Raw dot score vs Pos 1 (`[0.0, 1.0]`): $(0.7\times0.0 + 0.7\times1.0) \times 0.707 = \mathbf{+0.495}$
   - Raw dot score vs Pos 2 (`[0.7, 0.7]`): $(0.7\times0.7 + 0.7\times0.7) \times 0.707 = 0.98 \times 0.707 = \mathbf{+0.693}$
   - *(Meanwhile, for Pos 0 `"I"`, scores against Pos 1 and Pos 2 are overwritten with **`-∞`** by the causal mask so `"I"` can only see Pos 0 with softmax weight **`1.00`**!)*
3. **Softmax Weights & Value Mix at Pos 2**:
   - Exponentials for Pos 2: $e^{0.495} = 1.640$, $e^{0.495} = 1.640$, $e^{0.693} = 2.000$ (Sum $= 5.280$).
   - Attention weights: Pos 0 gets $\frac{1.64}{5.28} = \mathbf{0.31}$, Pos 1 gets $\mathbf{0.31}$, Pos 2 gets $\frac{2.00}{5.28} = \mathbf{0.38}$.
   - Weighted Value sum: $0.31[1, 0] + 0.31[0, 1] + 0.38[0.7, 0.7] = \mathbf{[0.576, 0.576]}$.
4. **Residual Add**: Add `[0.576, 0.576]` right back onto Pos 2's conveyor-belt vector! Every 70-billion-parameter GPT on Earth is simply this exact scaled dot-product, causal mask, weighted sum, FFN transform, and residual addition repeated across wider vectors and deeper stacks.

### Worked KV Cache Sizing Math: Why GQA Replaced MHA
During autoregressive generation (examined in full system depth in [29 — Inference Systems: KV Cache, Batching, and Speculation](/llm/29-inference-systems-kv-batching-speculation)), we store every past token's Key and Value tensors across all $L$ layers so we never recompute past history. How many bytes does **one single token** of KV cache consume in BF16 (2 bytes per number)?
$$\text{KV Bytes / Token} = 2\text{ (K and V)} \times L \times H_{\text{kv}} \times d_{\text{head}} \times 2\text{ bytes}$$

Compare our **8B LLM (`L = 32, d_head = 128`)** serving a **128,000-token context window** across **16 concurrent users** (`2,048,000` cached tokens total):

| Attention Architecture | KV Heads ($H_{\text{kv}}$) | Bytes per Token | 1 User @ 128k Context | 16 Concurrent Users @ 128k | Operational Reality |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **Standard MHA** | `32` | `524,288 B` (~0.5 MB) | **64.0 GB** | **1,024.0 GB** (Out of VRAM!) | Even 1 user barely fits alongside 16 GB weights on an 80 GB H100! |
| **Grouped-Query (GQA-8)** | `8` (4:1 share) | `131,072 B` (~128 KB) | **16.0 GB** | **256.0 GB** | **4× smaller cache**; 3–4 full 128k users fit cleanly on a single 80 GB GPU! |
| **Multi-Query (MQA)** | `1` (32:1 share) | `16,384 B` (~16 KB) | **2.0 GB** | **32.0 GB** | **32× smaller cache**, but noticeable quality drop on complex reasoning vs GQA-8. |
| **Latent Attention (MLA)** | Compressed latent (`d_c = 512`) | `~34,816 B` (~34 KB) | **~4.25 GB** | **~68.0 GB** | Near-MQA memory footprint with **better-than-MHA** quality (DeepSeek-V2/V3). |

---

## 4. How Today's GPT Blueprint Differs from Classic GPT-2

If you read a 2019 GPT-2 tutorial and compare it against a 2025–2026 Llama-3, Qwen-2.5, or DeepSeek blueprint, the high-level five-stage loop is identical — yet **every single internal component was upgraded** for speed, stability, and long context:

| Component | Classic GPT-2 Blueprint (2019) | Modern Frontier GPT Blueprint (Today) | Memory / Compute Tradeoff | Failure Mode if You Keep the Legacy Choice |
| :--- | :--- | :--- | :--- | :--- |
| **Positional Encoding** | Learned absolute `W_pos (T_max × C)` added once at Step 2. | **RoPE (Rotary Position Embeddings)** applied inside every block to `Q` and `K`. | Zero position table parameters; cleanly extrapolates via YaRN/NTK scaling. | Hard crash or total gibberish one single token past `block_size` (cannot extend 4k → 128k!). |
| **Normalization** | **Pre-LayerNorm** (subtracts mean, divides by std, adds learned bias). | **Pre-RMSNorm** (divides by root-mean-square only; zero mean-centering, zero bias) + optional **QK-Norm**. | ~10–15% faster norm memory-bandwidth kernels; QK-Norm stops attention logit spikes at >30B scale. | Unnecessary memory-bandwidth overhead; without QK-Norm, ultra-wide BF16 runs suffer attention entropy collapse. |
| **Attention KV Heads** | **Multi-Head Attention (MHA)**: 1 Key & 1 Value head per Query head (`H_kv = H_q`). | **GQA (Grouped-Query Attention)** (e.g., 4:1 or 8:1 ratio) or **MLA (Multi-head Latent Attention)**. | Cuts inference **KV cache VRAM by 4× to 16×** with virtually zero perplexity loss! | At 128k context, MHA KV cache balloons to tens of gigabytes per user, collapsing serving batch size to 1. |
| **Feed-Forward (FFN)** | 2 matrices (`Up 4C`, `Down C`) with **GELU** activation + linear biases. | 3 matrices (`Gate`, `Up`, `Down` at $\approx \frac{8}{3}C$ width) with **SwiGLU** activation and **zero biases**. | Same parameter count ($3 \times \frac{8}{3}C^2 = 8C^2$), measurably lower perplexity per FLOP; no bias kernels saves bandwidth. | Leaving `bias=True` everywhere wastes memory bandwidth and slightly hurts large-scale extrapolative stability. |
| **Weight Tying** | **Always Tied** (`W_head = W_tok^T`). | **Tied on <3B models**; usually **Untied on ≥7B models** with large 128k+ vocabs. | Tying saves `V × C` params (~1 GB at 8B), critical when vocab would otherwise be 35% of a 1B model! | On >7B models, forcing input token geometry and output prediction geometry to share one matrix slightly caps loss ceiling. |

---

## 5. Parallel Teacher-Forced Training vs Autoregressive Generation

One detail trips up almost every newcomer to LLMs: **Why does training process a 4,096-token window in a single GPU forward pass (~50 milliseconds), while generating a 4,096-token answer takes 4,096 separate forward passes (~30 seconds)?**

### Why Training Runs All Positions in Parallel (Teacher Forcing)
Suppose our training sequence is the 5 tokens: `[The] [cat] [sat] [on] [mat]`.
We slice inputs `X = [The, cat, sat, on]` (`T = 4`) and shifted targets `Y = [cat, sat, on, mat]` (`T = 4`).
Because **causal masking** fills every future key slot (`j > i`) with $-\infty$ before softmax, a **single forward pass** on `X` simultaneously computes four clean, leak-free sub-problems in parallel:
- **Row 0** only sees `[The]` → outputs logits compared against target `[cat]`.
- **Row 1** only sees `[The, cat]` → outputs logits compared against target `[sat]`.
- **Row 2** only sees `[The, cat, sat]` → outputs logits compared against target `[on]`.
- **Row 3** only sees `[The, cat, sat, on]` → outputs logits compared against target `[mat]`.

Even if Row 1 guessed `"dog"` with 60% probability instead of `"cat"`, Row 2 still receives the **true ground-truth prefix** `[The, cat, sat]` (this is called **teacher forcing**). We average cross-entropy loss across all `B × T` positions at once!
- **Step-0 Sanity Math**: At step 0 before learning anything, a well-initialized GPT predicts a nearly uniform distribution ($\frac{1}{V}$) over all vocabulary tokens. Since cross-entropy is $-\ln(p_{\text{correct}})$, **your step-0 loss MUST equal approximately $\ln(V)$**!
  - For `V = 256` bytes: $\ln(256) \approx \mathbf{5.55}$.
  - For `V = 50,304` tokens: $\ln(50,304) \approx \mathbf{10.83}$.
  - For `V = 128,256` tokens: $\ln(128,256) \approx \mathbf{11.76}$.
  If step-0 loss starts at `28.4`, your initialization or final norm is broken (covered next in [17 — Initialization and Residual Scaling](/llm/17-initialization-and-residual-scaling)). If step-0 loss drops to `0.02` immediately, your causal mask or target shift is leaking future answers!

### Why Generation Is Strictly Sequential (Prefill → Decode)
At inference time, when a user asks `"The capital of France is"`, **future ground-truth tokens do not exist yet!** You cannot feed token $t+1$ into slot $t+1$ until you have sampled token $t+1$ from slot $t$'s logits:
1. **Prefill Pass (Compute-Bound)**: Run one parallel forward pass across all prompt tokens (`[The] [ capital] [ of] [ France] [ is]`). Throw away the logits from earlier prompt positions, keep only the **last position's logits** (`shape: B × V`), divide by `temperature`, apply softmax/top-p filtering, and sample `[ Paris]`. Cache every layer's Keys and Values from the prompt in VRAM (**KV Cache**).
2. **Autoregressive Decode Loop (Memory-Bandwidth-Bound)**: Feed *only* the newly sampled token `[ Paris]` (`T = 1`) into the transformer. At each block, compute `q_new, k_new, v_new` for `[ Paris]`, append `k_new, v_new` to the stored KV Cache, attend `q_new` across all cached history keys, sample the next token `[.]`, and repeat one token at a time until sampling `<|endoftext|>` or hitting the token limit.

### Why Prefill Is Compute-Bound While Decode Is Memory-Bandwidth-Bound

Understanding this hardware split explains nearly every modern GPT architectural decision:

| Phase | Tokens Processed per Forward Pass | Weight Matrix Reuse (Arithmetic Intensity) | Hardware Bottleneck on an 80 GB H100 (`3.35 TB/s` HBM, `989 TFLOPS` BF16) | Architectural Levers That Speed It Up |
| :--- | :--- | :--- | :--- | :--- |
| **Training & Prompt Prefill** | Thousands (`B × T = 32,768+` tokens at once) | Load `16 GB` weights once from HBM, reuse across `32,768` tokens (**>2,000 FLOPs/byte**). | **Tensor Core Compute (TFLOPS)** — GPUs run near peak math throughput! | FlashAttention, FP8 matrix multiplies, shorter token fertility, prefix caching. |
| **Single-User Token Decode** | **1 token (`T = 1`)** per step! | Load all `16 GB` of 8B weights + KV cache from HBM just to multiply **1 vector** (**~1–2 FLOPs/byte**)! | **VRAM Memory Bandwidth (`TB/s`)** — 99% of Tensor Cores sit idle waiting for weights to stream from HBM! | Weight quantization (INT4 cuts `16 GB → 4 GB` = ~3–4× faster!), MoE (only load active experts), GQA/MLA (smaller KV cache), speculative decoding. |

Look at that single-user decode math on an 80 GB H100 (`3.35 TB/s` memory bandwidth): streaming `16.1 GB` of BF16 weights from memory takes at least $\frac{16.1\text{ GB}}{3,350\text{ GB/s}} \approx \mathbf{4.8\text{ milliseconds per token}}$ (~208 tokens/sec theoretical ceiling!) before counting KV cache reads! That is why **weight size + KV cache bytes**, not raw FLOPs, govern interactive chat speed.

---

## 💡 Tips & Tricks

- **The Perturbation Causality Probe (Mandatory Pre-Run Check)**: Before launching any training run on a custom GPT implementation, run one forward pass on a dummy prompt `[10, 20, 30, 40]`, record the output logits at positions `0, 1, 2`, then change **only the final input token** to `[10, 20, 30, 999]` and run again. The output logits at positions `0, 1, 2` **must match to floating-point precision**! If position `2` changes even by `0.001` when position `3` changes, your causal mask or tensor transpose has a future-leakage bug.
- **The 1-Batch Memorization Smoke Test**: Before connecting a 10-terabyte distributed dataloader, freeze a single tiny microbatch of 4 sequences (`4 × 128` tokens) and run 200 optimizer steps on that exact batch alone. A healthy GPT graph **must** drive loss from $\ln(V)$ down below `0.05` within seconds. If it cannot memorize 512 tokens, your architecture, target shift, or learning rate is broken.
- **Count Unique Tensors When Weight-Tying**: When token embeddings and the LM head share one underlying memory buffer (`W_head = W_tok^T`), naive parameter counters sometimes sum every layer attribute and double-count those `V × C` weights (overstating a 124M model as 163M!). Always deduplicate shared tensor pointers when reporting parameter counts and initializing optimizers.
- **Verify Uncached vs KV-Cached Greedy Equivalence**: Always build and test naive full-recompute generation first, record 30 greedy (`argmax`, temperature `0`) output tokens on a test prompt, and only *then* enable KV caching + RoPE offset indexing — asserting that every single logit and generated ID matches identically.
- **Keep Softmax & Cross-Entropy in FP32**: Even when running all transformer matrix multiplications in BF16 or FP8, always cast final LM-head logits to **FP32** inside the cross-entropy loss kernel over 128k+ vocabularies so log-sum-exp normalization never loses precision or underflows.

---

## ⚠️ Edge Cases & Gotchas

- **Same-Slice Label Leakage (`X == Y`)**: Passing the unshifted window `[t_0, t_1, t_2, t_3]` as both inputs *and* targets teaches the identity function ("output the exact token you were just handed at slot $t$"). Loss collapses to `0.000` even with a perfectly valid causal mask, and at generation time the model simply repeats the last token of the prompt endlessly (`"Paris Paris Paris Paris..."`).
- **Transposing Head & Sequence Axes Wrong**: Reshaping `(B, T, C)` directly into `(B, H, T, d_head)` *without* first viewing as `(B, T, H, d_head)` and transposing axes `1` and `2` scrambles token time steps across attention heads! Worse, the tensor shapes still match `(B, H, T, d_head)`, so matrix multiplication succeeds with zero runtime error — silently mixing future tokens at time $t+5$ into head $h-1$ at time $t$! (The Perturbation Causality Probe catches this instantly.)
- **Softmax Over Queries Instead of Keys**: On the `(B, H, T_query, T_key)` attention matrix, softmax **must** normalize across the final key dimension (`T_key`) so each query's attention weights over past keys sum to `1.0`. Applying softmax over `T_query` sums probabilities across future queries — leaking future sequence length and breaking causality!
- **Cropping Context From the Wrong End**: When generation exceeds a fixed context window (`T > block_size`), you must drop the **oldest** tokens on the left (`keep[-block_size:]`), never the newest tokens on the right (`keep[:block_size]`). Cropping the right side discards the token the model just generated, trapping generation in an infinite stationary loop!
- **Forgetting `eval()` Mode During Dropout Generation**: If your model uses dropout (`p = 0.1`) during training and you forget to disable dropout during inference, even greedy (`temperature = 0`) decoding behaves non-deterministically and suffers degraded accuracy because 10% of residual activations are randomly zeroed every step.
- **Weight Tying Broken After Optimizer Init**: If you construct AdamW *before* tying `lm_head.weight` to `tok_emb.weight`, the optimizer tracks two separate parameter buffers while only one sits in the forward graph — wasting gigabytes of optimizer state or leaving one matrix frozen. Tie weights inside architecture construction before creating the optimizer.

---

## 🧠 Quick Quiz

An engineer builds a brand-new 24-layer, 2,048-width GPT (`V = 65,536` tokens, $\ln(V) \approx 11.09$). They run two pre-flight sanity checks before booking a 64-GPU cluster, and get bizarre results:
1. At step 0, loss starts near `11.1`, and within **40 steps** on a diverse 10-gigabyte Wikipedia shard (not a 1-batch test!), training loss plummets to **`0.08`** — suspiciously superhuman!
2. They double-check their dataloader shift (`Y` is definitely shifted `+1` ahead of `X`!), and they verify their lower-triangular causal mask buffer has `-inf` above the diagonal.
3. However, when they run the **Perturbation Causality Probe** (changing only input token `T-1` at the end of the prompt), the logits at position `0`, `1`, and `2` **all change**! And during generation, the model outputs incoherent garbage.

Looking back at our tensor pipeline in Section 2, identify the two classic attention implementation bugs that allow future tokens to leak even when `X/Y` are shifted properly and a `-inf` upper-triangular mask exists!

<details>
<summary>Answer</summary>

Because `Y` is shifted `+1` ahead of `X`, token $t$'s answer (`x_{t+1}`) sits right inside input `X` at future slot $t+1$! The only thing preventing slot $t$ from peeking at slot $t+1$ inside `X` is a working causal attention block. Even when a `-inf` mask buffer exists, two classic tensor bugs bypass causality without throwing any shape error:

1. **Direct Reshape Without Transpose (`view(B, H, T, d_head)` instead of `view(B, T, H, d_head) → transpose(1, 2)`)**: Flattening and slicing `(B, T, C)` straight into `(B, H, T, d_head)` packs consecutive *time steps* into the early heads rather than splitting channels per time step. Early positions in Head 0 end up containing embeddings from future positions in the sequence, completely bypassing the `(T, T)` mask!
2. **Softmax Applied Along the Query Axis Instead of the Key Axis (or Mask Applied *After* Softmax)**:
   - If softmax runs along the query dimension (`dim = -2`) instead of the key dimension (`dim = -1`), normalization divides position $t$'s score by a denominator containing future queries $t+1 \dots T-1$ (and hits `NaN` or wrong ratios against `-inf` rows).
   - Or if someone applies `0` masking *after* softmax instead of `-inf` *before* softmax, future tokens still alter the softmax denominator at earlier steps!

In either case, slot $t$ easily reads `x_{t+1}` from the future input positions, driving teacher-forced training loss to `0.08` instantly — while at inference time, where future tokens aren't in `X` yet, the shortcut vanishes and generation collapses into gibberish. That is why the **Perturbation Causality Probe** is non-negotiable!

</details>

---

Our GPT chassis is now fully assembled and shape-verified. Yet if you scale this exact blueprint from 4 layers up to 32 or 80 layers using naive default random weights, step-0 logits explode, softmax saturates to `1.0` and `0.0` on random tokens, and gradients blow up on step 1. Next, let us master how pros keep signals alive across extreme depth in [17 — Initialization and Residual Scaling](/llm/17-initialization-and-residual-scaling).
