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

::scale-bars{title="Where an 8B model's parameters live" bars="FFN (SwiGLU): 5637M params,70.2,Purely per-position work (no token mixing)|Attention: 1342M params,16.7,Only place tokens ever talk to each other|Token Embed (V x C): 525M params,6.5,Looked up once at the input|LM Head (C x V): 525M params,6.5,Untied readout at (B x T x V)|Norms: 0.27M params,0.01,32 Pre-Norms + 1 Final Norm"}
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

💡 **In plain English**: An LLM is mostly a giant dictionary of facts (the FFN), with a small "router" (attention) that decides which facts matter for the current context. The embedding tables are the "index" that translates words into router addresses.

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
We slice inputs `X = [The, cat, sat, on]` (`T = 4`) and shifted targets `Y = [cat, sat, on, mat]` (`T = 4`). Because **causal masking** fills every future key slot (`j > i`) with $-\infty$ before softmax, a **single forward pass** on `X` simultaneously computes four clean, leak-free sub-problems in parallel:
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
2. **Autoregressive Decode Loop (Memory-Bandwidth-Bound)**: Feed *only* the newly sampled token `[ Paris]` (`T = 1`) into the transformer. At each block, compute `q_new, k_new, v_new` for `[ Paris]`, append `k_new, v_new` to the stored KV Cache, attend `q_new` across all cached history keys, sample the next token `[.]`, and repeat one token at a time until sampling `</think>` or hitting the token limit.

### Why Prefill Is Compute-Bound While Decode Is Memory-Bandwidth-Bound

Understanding this hardware split explains nearly every modern GPT architectural decision:

| Phase | GPU Work Per Token | What Limits Speed | Why Modern Engines Optimize This |
|---|---|---|---|
| **Prefill (All $T_{\text{prompt}}$ tokens in parallel)** | `[T × C] @ [C × C]` full matrix multiply | **Compute FLOPs** (Tensor Cores can saturate) | Chunked prefill, P/D disaggregation |
| **Decode (1 new token per step)** | `[1 × C] @ [C × C]` skinny vector-matmul | **HBM Bandwidth** (moving `16 GB` of weights to compute 1 token) | Continuous batching across many users |

💡 **In plain English**: Prefill is "read the whole book in one sweep" — CPU-bound. Decode is "read one word at a time, paying for the whole book again each time" — bandwidth-bound. That's why batching matters so much: 32 users sharing one weight-read is nearly free after the first one.

---

## 💡 Tips & Tricks

- **The `6 × N × D` Training FLOPs Rule**: Every dense decoder-only transformer requires roughly **`2 × N` FLOPs per token** for a forward pass and **`4 × N` FLOPs per token** for the backward pass—totaling **`6 × N × D` FLOPs** to pretrain an `N`-parameter model on `D` tokens! For our `8B` model on `15 Trillion` tokens (Llama-3-8B scale), that is `6 × (8 × 10^9) × (1.5 × 10^13)` = **`7.2 × 10^23` FLOPs** right on a napkin.
- **Weight Tying Decision**: Tie (share) input embeddings and the output LM head in small models (`≤ 3B` parameters) where `128K × 2048` eats `25%+` of your total parameter budget. Untie them at `7B+` scale: separating "how input subwords are represented" from "how output next-token logits are scored" consistently improves validation perplexity by `0.03–0.05` when parameter budget allows.
- **Pad Vocabulary to Multiples of `64` or `128`**: Notice Llama-3's vocabulary is `128,256` (`128,256 / 256 = 501.0` exact!) and Karpathy famously padded GPT-2's `50,257` vocab up to `50,304`. GPU Tensor Cores run drastically faster when matrix dimensions divide cleanly by `64` or `128`—padding 47 unused dummy rows onto the embedding table costs microscopic memory and speeds up the massive LM-head matmul by 10–25%!
- **Monitor Residual Stream RMS Across Depth**: Log the root-mean-square magnitude of the residual stream after Layer 1, Layer 16, and Layer 32. Healthy Pre-Norm growth scales smoothly as `√L`; sudden `100×` jumps at a single layer diagnose broken output projection initialization immediately.
- **Target Shift Audit**: Always verify that input position `t` predicts target position `t + 1` on a 5-token sentence before launching pretraining.

## ⚠️ Edge Cases & Gotchas

- **Off-by-One Target Alignment (The Identity Copy Bug)**: If you accidentally align `inputs = tokens[0..T]` with `targets = tokens[0..T]` instead of shifting targets left by one (`targets = tokens[1..T+1]`), Layer 1 simply copies each input token straight down the residual highway to the LM head! Training loss plunges to `0.0001` in 50 steps, and at inference time the model just repeats the last word of your prompt forever: *"Hello world world world world..."*
- **Leftover Cross-Attention Bloat**: Teams adapting encoder-decoder boilerplate for a decoder-only model sometimes leave cross-attention sublayers wired in (attending to dummy zeros or self). That inflates parameters and latency by ~25% while destabilizing optimization.
- **Tied Embeddings Without Scaling Awareness**: When sharing the same matrix `W_embed` for both input lookup and final dot-product logits (`h · W_embed^T`), standard initialization (`std = 0.02`) makes initial embeddings very small while `4,096`-wide dot products at the top have large variance (`4096 × 0.02² ≈ 1.64`), creating wildly overconfident random logits at step 0 unless final norms and learning rates are tuned together.
- **Computing Vocabulary Logits on Unused Prompt Rows at Inference**: During inference prefill on a `10,000`-token prompt, you only need the next-token prediction at position **`10,000`**! Running the final `10,000 × 128,256` LM-head projection across all `10,000` prompt tokens wastes **5+ GB of transient FP32/BF16 logit memory** and huge matmul latency. Slice the top hidden state to the last token *before* multiplying by the LM head!
- **Loss Leakage on Padding Tokens**: Even if attention masks prevent real tokens from reading `<PAD>` keys, the FFN and LM head still emit logits on padded positions at the end of shorter sequences in a batch. Always ignore `<PAD>` target IDs (commonly marked `-100`) when averaging cross-entropy loss, or your model spends 30% of its capacity learning to predict padding!

## 🧠 Quick Quiz

You are sizing a custom **32-layer** dense decoder-only LLM with `d_model = 4096`, `32` query heads (`d_head = 128`), **standard Multi-Head Attention** (no GQA—so `32` Key heads and `32` Value heads), a **SwiGLU FFN** with `d_ff = 11,008`, and a **`32,000`-token vocabulary** with **untied** input and output embeddings (Llama-1-7B configuration).

Calculate:
1. How many parameters are in **one single transformer block** (Attention + SwiGLU FFN, ignoring tiny RMSNorm vectors)?
2. Across all **32 blocks + input/output embeddings**, what is the model's total billion-parameter count, and how much VRAM do its weights require in **BF16**?

<details>
<summary>Answer</summary>

1. **One Transformer Block**:
   - **Standard MHA Attention (`W_q`, `W_k`, `W_v`, `W_o`)**: `4 × (4,096 × 4,096)` = `4 × 16,777,216` = **`67,108,864` parameters** (`67.11M`).
   - **SwiGLU FFN (`W_gate`, `W_up`, `W_down`)**: `3 × (4,096 × 11,008)` = `3 × 45,088,768` = **`135,266,304` parameters** (`135.27M`).
   - **Total per block**: `67,108,864 + 135,266,304` = **`202,375,168` parameters** (`~202.38M`).

2. **Full 32-Layer Model + Untied Embeddings**:
   - **32 Blocks**: `32 × 202,375,168` = **`6,476,005,376`** (`6.476B`).
   - **Input Embedding + Output LM Head**: `2 × (32,000 × 4,096)` = `2 × 131,072,000` = **`262,144,000`** (`0.262B`).
   - **Grand Total**: `6.476B + 0.262B` = **`6.738 Billion` parameters** (famously rounded and marketed as **"Llama-7B"**!).
   - **BF16 Weight VRAM (`2` bytes/param)**: `6.738 × 10^9 × 2 bytes` ≈ **`13.48 GB`** (`~12.55 GiB`). Notice how expanding the vocab from `32K` to `128K` and widening `d_ff` to `14,336` in Llama-3 pushed that same 32-layer `4,096`-wide frame from `6.74B` up to `8.03B`!

</details>
