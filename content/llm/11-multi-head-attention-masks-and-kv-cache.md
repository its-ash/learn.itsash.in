---
title: "11 — Multi-Head Attention, Masks, and KV Cache"
description: "Why LLMs split attention into parallel heads, how padding and causal masks interact, why generation splits into Prefill and Decode, and exact KV cache VRAM math across MHA, MQA, GQA, and MLA."
section: "Transformers"
tags: ["multi-head-attention", "masks", "kv-cache", "prefill", "gqa"]
---

# 11 — Multi-Head Attention, Masks, and KV Cache

💡 **In plain English**: Three ideas make attention practical. (1) **Multi-head**: don't force one attention to find all patterns; give each of 32 heads its own small attention and learn different patterns in parallel. (2) **Masks**: causal (can't see future) + padding (can't see pad tokens) combine into one additive -inf mask. (3) **KV cache**: cache past Keys and Values so each new token only computes its own tiny additions — the reason you can stream tokens at all.

In [The Transformer Architecture](/llm/10-the-transformer-architecture), we saw how a stack of attention and feed-forward blocks processes a sequence of tokens. Now suppose you deploy that model to serve real users. Immediately, two hard engineering realities collide with textbook attention:

1. **One attention distribution per layer is a semantic bottleneck**: In *"She poured water from the pitcher into the cup until it was full"*, predicting what comes after *"it"* requires tracking **who poured** (*"She"*), **the source container** (*"pitcher"*), **the target container** (*"cup"*), and **local verb grammar** (*"was"*) *at the exact same time*. A single softmax row averages all four vectors together into muddy soup.
2. **Recomputing past tokens on every generated word kills latency**: Generating a 1,000-token answer without caching past Keys and Values would re-run the entire growing prefix 1,000 times—turning a fast linear loop into a sluggish `500,000`-token compute disaster. Yet once you *do* cache Keys and Values in GPU memory (the **KV Cache**), that cache swells so huge at 32K–128K context that it becomes the #1 bottleneck in modern LLM architecture!

Mastering **Multi-Head Attention**, **batched masking**, **Prefill vs Decode**, and modern cache-shrinking breakthroughs (**GQA** and **MLA**) is where theoretical modeling meets real-world systems architecture.

::request-flow{steps="Token projections/Head split/Masked attention/KV cache" actions="Reshape,Attend,Retain" notes="Project hidden vectors into Query, Key, and Value spaces. Total projection width equals n_heads multiplied by d_head.|Slice the wide feature vector into independent parallel subspaces (e.g., 32 heads of 128 channels each) so each head computes its own distinct softmax.|Mask out future tokens and empty padding slots with negative infinity, run parallel weighted sums, concatenate heads, and mix via W_o.|Store computed Key and Value vectors per layer in GPU VRAM so autoregressive decoding only computes Q, K, and V for the single newest token."}
::

::scale-bars{title="KV cache bytes per token at 32K context (MHA baseline = 100%)" bars="Llama-2-7B MHA: 32 KV heads,100,524.3 KB per token — 512 GiB for 32 users|Llama-3-8B GQA: 8 KV heads,25,131.1 KB per token — 128 GiB for 32 users|Qwen-2.5-7B GQA: 4 KV heads,11,57.3 KB per token — 56 GiB for 32 users|DeepSeek-V3 MLA: 576-number latent,13,70.3 KB per token — 68.6 GiB for 32 users"}
::

**Try it interactively** · Experiment with masked vs unmasked attention weights below, observing how zeroing out or banning positions redistributes probability mass across the surviving keys.

::attention-lab
::

## Quick Thought Experiment

You load a **70-Billion-parameter** model (`80` layers, `64` query heads, `d_head = 128`, so `d_model = 8,192`) in BF16 across GPUs (`~140 GB` for weights). Now you want to serve **16 concurrent users**, each holding a **`32,768`-token** long-document conversation (`524,288` active tokens across the batch), storing the KV cache in BF16 (`2` bytes per number).

If the architect built that 70B model with classic **Multi-Head Attention (MHA)** (`64` Key heads and `64` Value heads) instead of **Grouped-Query Attention (GQA)** (`8` Key heads and `8` Value heads), how much GPU VRAM does the KV cache alone consume?

<details>
<summary>Check your reasoning</summary>

Let us run the exact KV cache byte formula per token:
`2 (for K and V) × 80 layers × n_kv_heads × 128 d_head × 2 bytes (BF16)`

1. **With Classic MHA (`n_kv_heads = 64`)**:
   - Per token: `2 × 80 × 64 × 128 × 2` = **`2,621,440` bytes (`2.5 MiB` per single token!)**
   - For `16` users × `32,768` tokens (`524,288` tokens): `524,288 × 2.5 MiB` = **`1,310,720 MiB` = `1,280 GiB` (`~1.37 TB` of GPU VRAM!)**—nearly **10× larger than the 70B model weights themselves**! That would require sixteen 80GB H100 GPUs *just to hold the KV cache*.
2. **With Modern 8-Head GQA (`n_kv_heads = 8`, as used in Llama-3-70B)**:
   - Shrinking KV heads from `64` to `8` cuts the cache by **8×** instantly: **`327.68 KB` per token**, or **`160 GiB` total** across all 16 concurrent 32K conversations—fitting comfortably inside a standard 4×80GB or 8×80GB serving node alongside the `140 GB` weights!

That single back-of-the-napkin calculation is why **virtually zero frontier dense models use standard MHA anymore**.

</details>

---

## 1. Why Multiple Heads? Parallel Subspaces Without Extra Parameters

Suppose `d_model = 4,096`. If we ran **Single-Head Attention**, we would compute one giant `4,096`-dimensional dot product per `(query, key)` pair, collapsing `4,096` rich semantic features down into **one single scalar score**. Even if dimensions `0..127` screamed *"exact pronoun match!"* and dimensions `128..255` screamed *"matching opening parenthesis!"*, one single softmax distribution would force them to fight over the same `100%` weight budget.

**Multi-Head Attention (MHA)** solves this by slicing the `4,096` projected dimensions into **`H = 32` independent heads of width `d_head = 128`**:

- **Head 1** (`channels 0..127`) computes its own `T × T` score matrix and its own softmax—perhaps acting as an *"attend to immediate previous token"* local head.
- **Head 2** (`channels 128..255`) computes a totally separate `T × T` score matrix—perhaps acting as an **induction head** (*"find where `[Harry]` appeared earlier in the prompt and copy the token `[Potter]` that came right after it"*).
- **Head 3..32** track indentation depth, JSON keys, negation words (*"not"*), and long-range entity coreference simultaneously.

### Inside the Famous "Induction Head" Two-Layer Circuit
One of the most important discoveries in Transformer interpretability (Olsson et al.) explains **how in-context learning actually works mechanically** using two cooperating attention heads across adjacent layers:
1. Suppose your prompt contains `[...][Dursley][.][...][Mr][.][Dursley]` and the model sits on the second `[Mr][.]` trying to predict what comes next, or sits on the second `[Dursley]`. Even better: trace `[Harry][Potter] ... [Harry] → ?`:
2. **In Layer 1 (The "Previous-Token Head")**: At the *first* occurrence of `[Potter]`, a simple local head attends `1` step back to `[Harry]` and copies `"I came right after [Harry]"` onto `[Potter]`'s residual stream!
3. **In Layer 2 (The "Induction Head")**: Sitting on the *second* `[Harry]` hundreds of tokens later, Layer 2 projects a Query asking *"Who earlier in this document carries the tag 'I came right after [Harry]'?"* That Query matches **`[Potter]`'s Key** from Layer 1—and pulls **`[Potter]`'s Value** straight forward as the next-token prediction!
4. Notice why **multiple heads + multiple layers** are indispensable: even if the LLM has never seen a brand-new variable name like `x9_flux_capacitor` in pretraining, an induction circuit copies `x9_flux_capacitor` with 99.9% accuracy on its very second appearance in your prompt!

After all `32` heads produce their `128`-dimensional blended Value vectors in parallel, we **concatenate** them side by side back into a single `4,096`-number vector (`32 × 128 = 4,096`) and pass that vector through an **Output Projection matrix (`W_o`, size `4,096 × 4,096`)** so features discovered by Head 1 and Head 17 can interact before hitting the residual stream.

### The Axis-Ordering Trap (Why Reshape Alone Corrupts Checkpoints)
Conceptually, watch how tensor axes must rearrange in memory for a batch of `1` sequence, `2` tokens long, width `4`, split into `2` heads of width `2`. Suppose Token 0's four channels are `[0, 1, 2, 3]` and Token 1's four channels are `[4, 5, 6, 7]`:

| Step | Tensor Shape | What Head 0 Sees | What Head 1 Sees | Verdict |
| :--- | :--- | :--- | :--- | :--- |
| **1. Raw Projection** | `(Batch=1, Time=2, Width=4)` | *Un-split*: Token 0 = `[0, 1, 2, 3]`, Token 1 = `[4, 5, 6, 7]` | — | Starting hidden projection. |
| **2. Split Width Into `(Heads, d_head)`** | `(1, Time=2, Heads=2, d_head=2)` | At `Time=0`: `[0, 1]`; at `Time=1`: `[4, 5]` | At `Time=0`: `[2, 3]`; at `Time=1`: `[6, 7]` | Channels sliced cleanly per token. |
| **3. Swap `Time` & `Heads` (Correct!)** | **`(1, Heads=2, Time=2, d_head=2)`** | **`[[0, 1], [4, 5]]`** *(both tokens, channels 0–1!)* | **`[[2, 3], [6, 7]]`** *(both tokens, channels 2–3!)* | **Valid!** Each head compares Token 0 against Token 1 on its dedicated subspace. |
| **❌ Broken Direct Reshape (No Swap!)** | `(1, Heads=2, Time=2, d_head=2)` | **`[[0, 1], [2, 3]]`** *(both rows are Token 0!)* | **`[[4, 5], [6, 7]]`** *(both rows are Token 1!)* | **Corrupted!** "Head 0" only contains Token 0 attending to itself; tokens never even communicate! |

Look at the **❌ Broken Direct Reshape** row: its shape `(1, 2, 2, 2)` is **100% identical** to the valid transposed shape! Zero shape-mismatch errors are raised during training, yet Token 0 and Token 1 are trapped in separate "heads" and cannot attend across time! Merging heads back after attention requires the exact inverse sequence: **swap `Heads` and `Time` back to `(Batch, Time, Heads, d_head)` first**, and *then* flatten `(Heads × d_head)` back into `d_model`.

---

## 2. Mask Discipline: Combining Causal Masks, Left vs Right Padding, and Document Packing

In real training and serving batches, sequences rarely have the exact same length, and high-efficiency pretraining packs multiple unrelated documents end-to-end inside one `8,192`-token window. Attention masks are the traffic barriers that keep unrelated or future tokens from leaking across boundaries.

Consider three distinct masking rules:

1. **Causal Mask (Upper-Triangular Ban)**: Token at index `i` cannot read any Key at index `j > i`.
2. **Padding Mask (Empty-Slot Ban)**: Suppose a serving batch holds Prompt A (`5` tokens: `[BOS, Hi, how, are, you]`) and Prompt B (`2` tokens: `[BOS, Hello]` + `3` `<PAD>` slots). Every query must place `-∞` on `<PAD>` key columns so dummy zero/pad embeddings contribute `0.0%` to the value sum.
   - **Pro Distinction — Left-Padding vs Right-Padding**: During **training**, we usually **right-pad** (`[BOS, Hello, PAD, PAD, PAD]`) and ignore loss on the trailing pad targets. During **batched inference generation**, however, you **MUST left-pad** (`[PAD, PAD, PAD, BOS, Hello]`)! Why? Because generation reads logits at the *final rightmost column* of the batch to emit the next token. If Prompt B were right-padded, column 5 would sit on top of `<PAD>` instead of `"Hello"`, and you would also have to shift position IDs carefully so `"BOS"` after 3 left-pads still gets `position_id = 0` (not `3`!).
3. **Document-Packing Block-Diagonal Mask**: During pretraining, putting a `1,200`-token Python file and a `2,800`-token recipe into one `4,096`-token row wastes zero padding compute. If you only use a standard causal triangle, token 1 of the recipe attends back into the Python code! Modern pretraining pipelines combine a **block-diagonal causal mask** (so Document 2 sees *only* Document 2's prefix) with reset position IDs (`0..1199`, then `0..2799`).

Always combine multiple bans using **logical OR** (*"ban this `(query, key)` pair if it is in the future OR if the key is padding OR if it belongs to a different packed document"*) and apply `-∞` **once** right before softmax.

### Visual Walkthrough: 6-Token Packed & Padded Mask Matrix
To make combined masking rock-solid, trace a single 6-slot sequence containing **Document A** (`[BOS, Cats, purr]`), **Document B** (`[BOS, Dogs]`), and **1 trailing `<PAD>`** (`[PAD]`):

| Query Slot | Key 0 (`BOS_A`) | Key 1 (`Cats`) | Key 2 (`purr`) | Key 3 (`BOS_B`) | Key 4 (`Dogs`) | Key 5 (`PAD`) | Reset `position_id` |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| **0: `BOS_A`** | **ALLOW** | `-∞` *(future)* | `-∞` *(future)* | `-∞` *(future)* | `-∞` *(future)* | `-∞` *(pad)* | `0` |
| **1: `Cats`** | **ALLOW** | **ALLOW** | `-∞` *(future)* | `-∞` *(future)* | `-∞` *(future)* | `-∞` *(pad)* | `1` |
| **2: `purr`** | **ALLOW** | **ALLOW** | **ALLOW** | `-∞` *(future)* | `-∞` *(future)* | `-∞` *(pad)* | `2` |
| **3: `BOS_B`** | `-∞` *(doc A!)* | `-∞` *(doc A!)* | `-∞` *(doc A!)* | **ALLOW** | `-∞` *(future)* | `-∞` *(pad)* | **`0` *(reset!)* ** |
| **4: `Dogs`** | `-∞` *(doc A!)* | `-∞` *(doc A!)* | `-∞` *(doc A!)* | **ALLOW** | **ALLOW** | `-∞` *(pad)* | **`1`** |
| **5: `PAD`** | `-∞` | `-∞` | `-∞` | `-∞` | `-∞` | **SELF-OPEN** *(avoid `0/0` NaN, ignore loss!)* | `0` |

Look at **Row 3 (`BOS_B`)** and **Row 5 (`PAD`)**:
- Row 3 blocks Keys `0, 1, 2` even though they are in the past, isolating Document B cleanly from Document A!
- Row 5 leaves its own diagonal (`Key 5`) open during softmax so `e^score / e^score = 1.0` never divides `0 / 0 = NaN`, and then target label `-100` drops Row 5 completely from the cross-entropy loss!

---

## 3. Prefill vs Decode & Worked KV Cache Math

Why do LLM inference engineers obsess over two completely separate hardware phases—**Prefill** and **Decode**? Let us trace what happens when a user sends a **1,000-token prompt** and asks for a **100-token answer**:

### Phase 1: Prefill (Compute-Bound Parallel Pass)
- **What goes in**: All `1,000` prompt tokens at once (`T_q = 1,000`, `T_k = 1,000`).
- **What happens**: Every layer multiplies `1,000 × 4,096` activations against massive `4,096 × 4,096` weight matrices. The GPU's Tensor Cores roar at ~70–85% peak compute utilization!
- **What gets saved**: At every one of the `32` layers, we save the `1,000` Key vectors and `1,000` Value vectors in GPU VRAM (**the KV Cache**). We do *not* save Query vectors—past queries are never needed again once their outputs move up to the next layer!
- **Metric it governs**: **Time To First Token (TTFT)**.

### Phase 2: Autoregressive Decode (Memory-Bandwidth-Bound Serial Loop)
- **What goes in at Step 1,001**: **Only the `1` newly sampled token** (`T_q = 1`)!
- **What happens**: Why don't past Keys and Values change when Token `1,001` arrives? **Because of the causal mask!** Token `500` was never allowed to see Token `1,001` anyway, so Token `500`'s hidden state, Key, and Value across all 32 layers are mathematically immutable forever. We compute `Q_1001`, `K_1001`, and `V_1001` for the single new token, append `K_1001` and `V_1001` onto our cache (`T_k` grows from `1,000` to `1,001`), and dot the `1` new Query against all `1,001` cached Keys (`1 × 1,001` score row per head).
- **Why Decode is slow per FLOP**: To emit **just 1 token**, the GPU still has to stream **all `16 GB` of model weights + the entire KV cache** from HBM memory into compute cores just to multiply against a tiny 1-row vector! Tensor Cores sit 95% idle waiting on memory bandwidth.
- **Metric it governs**: **Inter-Token Latency (ITL)** / Tokens Per Second.

### Exact KV Cache Sizing Table (Memorize This Formula!)
For any standard/GQA model, KV cache memory per token is:
**`Bytes per Token = 2 (K & V) × Layers × KV_Heads × Head_Dim × Bytes_per_Element`**

Let us compare real production models at **`32,768` context length** (single user, `Batch = 1`, BF16 = `2` bytes/element vs FP8 = `1` byte/element):

| Model Blueprint | Layers (`L`) | Query Heads | KV Heads | Head Dim | BF16 Bytes / Token | 1 User @ `32K` (BF16) | 32 Users @ `32K` (BF16) | 32 Users @ `32K` (FP8 KV) |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| **Llama-2-7B (Classic MHA)** | `32` | `32` | **`32`** | `128` | **`524.3 KB`** (`0.5 MiB`) | `16.0 GiB` | **`512.0 GiB`** (OOM!) | `256.0 GiB` |
| **Llama-3-8B (4:1 GQA)** | `32` | `32` | **`8`** | `128` | **`131.1 KB`** (`0.125 MiB`) | `4.0 GiB` | **`128.0 GiB`** | `64.0 GiB` |
| **Qwen-2.5-7B (7:1 GQA)** | `28` | `28` | **`4`** | `128` | **`57.3 KB`** (`0.055 MiB`) | `1.75 GiB` | **`56.0 GiB`** | `28.0 GiB` |
| **DeepSeek-V3 (MLA Compressed)** | `61` | `128` | *Latent `576`* | — | **`70.3 KB`** (`0.067 MiB`) | `2.15 GiB` | **`68.6 GiB`** *(for a 671B model!)* | `34.3 GiB` |

Look at that table: **Llama-2-7B (`32` KV heads) uses `512 GiB` of KV cache for 32 users at 32K context—38× larger than its `13.5 GB` model weights**! Switching to `4` or `8` KV heads in Llama-3 and Qwen-2.5 cut that memory wall by **4× to 8×**, and DeepSeek's MLA serves a massive 61-layer 671B MoE model using less KV cache per token than an 8B GQA model!

---

## 4. How Today's Attention Variants Differ: MHA vs MQA vs GQA vs MLA

How do modern architectures compress the KV cache without destroying reasoning quality? Compare the four generations of multi-head design:

| Technique | How It Works | KV Cache Size vs MHA | Quality & Compute Tradeoff | Failure Mode if Misused |
| :--- | :--- | :--- | :--- | :--- |
| **MHA (Multi-Head Attention, 2017)** | Every Query head (`H`) has its own dedicated Key head (`H`) and Value head (`H`). `1:1` ratio. | **100% (Baseline)** — Massive VRAM wall at long context or high concurrency. | Highest expressive freedom per layer, but memory-bandwidth-starved during decode. | Hits GPU OOM at low batch sizes (`Batch 4–8` at `32K+`), ruining production serving economics (`$/1M tokens`). |
| **MQA (Multi-Query Attention, Shazeer 2019)** | Keeps `H` separate Query heads (`32` or `64`), but shares **one single (`1`)** Key head and **one single (`1`)** Value head across all queries! | **`1 / H` (`1.5%–3.1%`)** — `32×` to `64×` smaller cache! | Fastest decode bandwidth, **but** loses `0.05–0.10` perplexity and struggles on complex multi-entity retrieval; awkward across multi-GPU Tensor Parallelism. | If Tensor Parallelism uses `8` GPUs (`TP=8`) and there is only `1` KV head, all `8` GPUs must duplicate that same KV head in VRAM! |
| **GQA (Grouped-Query Attention, Ainslie 2023)** | Divides `32` Query heads into **`8` groups of `4`** (or `64` into `8` groups of `8`). Each group shares one Key head and one Value head (`n_kv = 8`). | **`G / H` (`12.5%–25%`)** — `4×` to `8×` smaller cache. | **The Dense Industry Standard** (Llama-3/4, Qwen-2.5/3, Mistral, Gemma): virtually **zero quality loss** vs MHA while dividing cleanly across `TP=8` GPUs (`1` KV head per GPU!). | Physically duplicating (`repeat_interleave`) the `8` KV heads up to `32` **before writing them into the KV cache** destroys 100% of the memory savings! Broadcast inside the kernel instead. |
| **MLA (Multi-Head Latent Attention, DeepSeek-V2/V3)** | Projects hidden state down into a tiny shared **low-rank latent vector `c_KV`** (e.g., `512` dims + `64` decoupled RoPE dims = `576` numbers total per layer) and caches **only `c_KV`**! | **`~4%–6%` of MHA** — Smaller than MQA/GQA with *better* quality than MHA! | Up-projects `K` and `V` matrices by absorbing them algebraically into `W_q` and `W_o` during inference so `c_KV` never expands in HBM! | Standard RoPE is incompatible with naive matrix absorption because rotation sits between `W_q` and `W_k`; requires a separate decoupled RoPE key slice (`d_rope = 64`), or math breaks! |

### Why GQA Hits `n_kv = 8` So Frequently
Notice that Llama-3-8B, Llama-3-70B, Llama-3-405B, and Mistral-7B all chose **`8` KV heads** (`n_kv = 8`). That number is not an accident—it comes from **8-GPU server nodes**! Production inference shards large models across `8` GPUs inside one NVLink node using **Tensor Parallelism (`TP = 8`)**. With `n_kv = 8`, GPU 0 gets Query heads `0..7` and KV head `0`; GPU 1 gets Query heads `8..15` and KV head `1`, and so on—zero cross-GPU KV traffic and zero duplicated KV storage!

---

## 5. System Architecture Preview: Naive Contiguous Cache vs PagedAttention & Prefix Caching

Even after GQA shrinks the KV cache by `4×–8×`, *how* you allocate those cache bytes in GPU VRAM makes a **3×–5× difference in real serving throughput**:

1. **The Legacy Contiguous Reservation Trap**: Suppose your model supports `32,768` max tokens. A naive server pre-allocates a contiguous `(Batch, 8, 32768, 128)` tensor (`4.0 GiB` per user on an 8B model) the moment a request arrives—even if the user's prompt is `150` tokens and their answer ends after `80` tokens! Over **99% of reserved VRAM sits empty and fragmented**, limiting an 80GB GPU to ~14 concurrent requests while Tensor Cores starve.
2. **PagedAttention (vLLM / SGLang Standard)**: Just like an operating system's virtual memory breaks RAM into `4 KB` pages, PagedAttention breaks the KV cache into tiny fixed blocks of **`16` or `32` tokens** allocated on demand as decoding progresses! Zero memory is wasted on unused future capacity, multiplying concurrent batch size by **3×–5×**.
3. **Automatic Prefix Caching (RadixAttention)**: Suppose 500 enterprise calls all share the same `4,000`-token system prompt and tool definitions. Because causal Keys and Values depend *only* on preceding tokens, those first `4,000` KV blocks are **bit-for-bit identical across all 500 requests**! Modern engines hash `16`-token prefix blocks in a radix tree, pointing all 500 requests to **one single physical `4,000`-token KV copy in VRAM** and skipping `4,000` tokens of Prefill compute completely (slashing Time-To-First-Token by 80%–95%! We explore the full serving engine in [Inference Systems: KV Cache, Batching, Speculation](/llm/29-inference-systems-kv-batching-speculation)).

---

## 6. How DeepSeek's Multi-Head Latent Attention (MLA) Absorbs Projections Algebraically

Because MLA represents the biggest architectural leap in attention since GQA, let us demystify *why* storing a single **`512`-dimensional compressed latent vector (`c_KV`)** per token per layer actually works at serve time without exploding compute!

1. **Down-Projection Into Latent Cache**: During Prefill (and for each new token), the layer projects the `7,168`-wide hidden vector down into a tiny **`512`-wide latent vector `c_KV`** (plus a separate **`64`-wide decoupled RoPE key `k_R`** so positional rotation doesn't block matrix merging). **Only those `576` numbers (`512 + 64`) are written to the KV cache!**
2. **Why Naive Up-Projection During Decode Would Fail**: If at every decode step you expanded `32,768` cached `c_KV` vectors back up to `128` heads × `128` dims (`16,384` dims) in HBM, you would generate gigantic memory traffic and ruin decode speed!
3. **The Matrix-Absorption Trick**: Because up-projecting Keys (`K = c_KV · W_UK`) and then dotting with Queries (`Q · K^T`) is purely a chain of **two linear matrix multiplications without a non-linearity in between**, associative algebra lets us fold `W_UK` **directly onto the single `1`-token Query `Q` instead** (`(Q · W_UK^T) · c_KV^T`)! And similarly, the Value up-projection `W_UV` folds right into the Output Projection `W_o`!
4. **The Payoff**: During decode, the GPU streams **only `576` numbers per cached token** from HBM (`~95%` less memory traffic than MHA!), giving a 671-Billion-parameter flagship model higher batch concurrency and cheaper per-token serving than many dense 8B–14B models!

---

## 💡 Tips & Tricks

- **Never Materialize Repeated GQA Heads in Cache**: Always store KV cache tensors with shape `(Batch, n_kv_heads, Seq_Len, d_head)`—never `(Batch, n_query_heads, Seq_Len, d_head)`. Modern FlashAttention and PagedAttention kernels natively broadcast `1` KV head across `4` or `8` Query heads inside registers on the fly without copying bytes in VRAM.
- **Quantize the KV Cache to FP8**: Because KV cache transfers bottleneck decode speed, storing cached Keys and Values in **FP8 (`1` byte)** with per-head or per-token scaling cuts KV memory and memory bandwidth in **half again** on H100/B200 GPUs with virtually zero accuracy degradation.
- **Left-Pad Batched Generation & Track Explicit `position_ids`**: When batching prompts of lengths `12` and `50` for generation, left-pad the short prompt with `38` `<PAD>` tokens, mask out those `38` key columns, and pass explicit `position_ids = [0, 0, ..., 0, 1, 2, ..., 11]` so token 1 of the short prompt starts at RoPE angle `0`, not angle `38`!
- **Round-Trip Test Head Split/Merge**: On day one of writing or porting an attention layer, pass a sequential test matrix through `merge_heads(split_heads(x))` without any projections and assert exact bit-for-bit equality with `x`.
- **Isolate User Caches Strictly**: In multi-tenant servers, zero or deallocate KV cache blocks before reassigning pages, and key prefix caches by `(system_prompt_hash, tenant_id)` so one tenant cannot probe cache-hit timing (`TTFT`) to infer another tenant's prompt prefix!
- **Keep Decode Attention Scores in FP32**: During long-context decode (`128K` keys), summing exponentials across `131,072` entries in low precision accumulates severe rounding drift; always accumulate the online softmax denominator in FP32 registers.

---

## ⚠️ Edge Cases & Gotchas

- **Inverted Mask Polarity Bug**: Different frameworks use opposite boolean conventions—some define `True = keep / attend`, while PyTorch's `masked_fill(mask, -inf)` defines `True = ban / overwrite with -inf`! Getting the boolean inverted forces every token to attend *exclusively to future tokens* (and turns Token `T-1`, which has no future tokens, into an all-`-∞` `NaN` explosion!).
- **Boolean Mask Addition (`scores + bool_mask`)**: In many tensor libraries, adding a boolean tensor (`True/False`) to a floating-point score matrix casts `True → +1.0` and `False → 0.0`! Instead of banning future tokens with `-∞`, you accidentally give future tokens a **`+1.0` score bonus**!
- **Square Training Mask Applied During `T_q = 1` Cached Decode**: During decode step `105`, your query has length **`1`** while your cached keys have length **`105`** (`1 × 105` score row). If you slice row `0` instead of row `104` from a precomputed `T × T` causal mask, your decode query bans keys `1..104` and attends **only to Token 0** for the entire rest of the answer! During single-token decode without future lookahead, all `105` cached keys are already in the past (`j ≤ 104`), so only padding bans apply.
- **Cross-Request Stale KV Cache Contamination**: Reusing a static pre-allocated KV buffer across sequential HTTP requests without resetting `cache_seq_len = 0` causes Request B (`20` tokens) to overwrite slots `0..19` while leaving Request A's private tokens alive in slots `20..500` if the attention slice isn't bounded strictly to `:current_len`—a catastrophic data-leakage bug!
- **Up-Converting MHA Checkpoints to GQA Without Uptraining**: You cannot simply average groups of `4` trained MHA KV weight matrices into `1` GQA head and deploy directly to production—perplexity explodes! Converting an existing MHA checkpoint to GQA ("MHA-to-GQA uptraining") requires mean-pooling the KV projection weights *followed by* ~5% of original pretraining tokens to heal the shared subspaces.

---

## 🧠 Quick Quiz

You are deploying a **32-layer** model (`32` Query heads, **`8` KV heads**, `d_head = 128`) on a single **80 GiB GPU**.
- The model weights in BF16 take **`16 GiB`**.
- CUDA runtime, workspace buffers, and transient activations reserve **`8 GiB`**, leaving **`56 GiB`** strictly for the **KV Cache**.
- Every active user session holds an **`8,192`-token** context window, and the KV cache is stored in **BF16 (`2` bytes per number)**.

1. How many megabytes (`MiB`, where `1 MiB = 1,048,576` bytes) of KV cache does **one single `8,192`-token user session** require?
2. What is the maximum number of concurrent `8,192`-token user sessions you can fit inside your `56 GiB` KV budget—and what happens to that capacity if an intern mistakenly calls `repeat_interleave` to expand `K` and `V` from `8` heads to `32` heads *before* saving them into the cache?

<details>
<summary>Answer</summary>

1. **KV Cache per `8,192`-token Session (Correct 8-Head GQA)**:
   - Bytes per token = `2 (K & V) × 32 layers × 8 KV heads × 128 d_head × 2 bytes` = **`131,072` bytes/token** (`128 KiB/token` = `0.125 MiB/token`).
   - Multiply by `8,192` tokens: `8,192 × 0.125 MiB` = **`1,024 MiB` = exact `1.0 GiB` per user session**!

2. **Max Concurrent Sessions & The `repeat_interleave` Bug**:
   - **Correct GQA Capacity**: With `56 GiB` available and `1.0 GiB` per user, you can serve **`56` concurrent users** at `8,192` context (`458,752` total cached tokens!).
   - **With the Intern's Pre-Cache Expansion Bug**: Expanding `8` KV heads to `32` heads before caching inflates every session by `4×` to **`4.0 GiB` per user**, slashing your server concurrency from **`56` users down to `14` users** (`75%` throughput loss!) without changing a single mathematical output logit.

</details>
