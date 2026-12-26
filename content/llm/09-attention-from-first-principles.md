---
title: "09 — Attention from First Principles"
description: "How queries, keys, and values turn dynamic context retrieval into differentiable math: worked numerical attention tables, variance scaling, softmax saturation, causal masking, and modern FlashAttention."
section: "Transformers"
tags: ["attention", "qkv", "softmax", "causal-mask", "scaled-dot-product"]
---

# 09 — Attention from First Principles

In [LSTMs, GRUs, and Seq2Seq](/llm/08-lstms-grus-and-seq2seq), we hit the fundamental wall of sequential recurrence: cramming an entire 1,000-word prompt into a single fixed-size hidden vector destroys exact details. When a language model reaches the end of *"The contract signed by the vendor in Berlin, despite three amendments in Paris, binds..."*, it needs a direct wire back to *"vendor"*—not a blurry memory diluted through twenty intermediate words.

**Attention** is that direct wire. Instead of compressing history into one bottleneck state, we keep every previous token's representation alive in a searchable table. At each step, the current token broadcasts a search vector, scores every allowable past token for relevance, turns those scores into percentages that add up to 100%, and blends the matching contents into a custom context summary.

If you want to build or debug an LLM like a pro, you must strip away the Mystique: **attention never "looks up" a word by string or symbol**. It computes a continuous, differentiable weighted average of vectors so gradients can flow straight from token 4,000 back to token 3 in a single hop.

::request-flow{steps="Query and keys/Scaled scores/Attention weights/Value mixture" actions="Dot,Softmax,Sum" notes="The current token projects a Query (what I need). Every visible token projects a Key (what I offer as an address) and a Value (my payload).|Compute Query-Key dot products and divide by the square root of the head dimension. Replace forbidden future positions with negative infinity.|Apply row-wise softmax across visible keys so every query's weights are positive and sum to 1.0.|Multiply each visible token's Value vector by its softmax weight and sum them into one context-enriched vector."}
::

**Try it interactively** · Adjust the scores and toggle the causal mask below. Notice how setting two visible scores equal splits the attention weight 50/50, and how masking future positions forces 100% of the probability mass onto legal past tokens.

::attention-lab
::

## Quick Thought Experiment

Suppose an attention head has dimension 64, and you forget to divide the raw query-key dot products by the square root of 64 (which is 8). For a 3-token prefix, the raw unscaled dot-product scores for the third token come out to **24.0**, **8.0**, and **8.0**.

What happens to the attention weights after softmax—and far more dangerously, what happens to the model during backpropagation?

<details>
<summary>Check your reasoning</summary>

1. **Forward pass (One-Hot Saturation)**: Softmax exponentiates each score. Because `e^24` is roughly `e^16` (about **8.88 million**) times larger than `e^8`, the first token captures **99.99998%** of the weight while the other two tokens each get **0.00001%**.
2. **Backward pass (Vanishing Gradients)**: The derivative of softmax depends on `weight × (1 − weight)`. When weights saturate to `[1.0, 0.0, 0.0]`, the gradient flowing back into the losing keys and queries collapses to near zero. Even if token 2 actually held the right answer, the optimizer receives almost zero signal to raise token 2's score!
3. **With `1 / √64` scaling**: Dividing `[24.0, 8.0, 8.0]` by `8` yields `[3.0, 1.0, 1.0]`. Now `e^3 ≈ 20.09` and `e^1 ≈ 2.72`. The weights become **[78.7%, 10.6%, 10.6%]**—decisive enough to favor token 1, yet soft enough that every token still receives healthy gradients.

</details>

---

## 1. The Intuitive Mental Model: Fuzzy Database Retrieval

Imagine an ordinary key-value store—like a dictionary—where you submit a `query` and check if it matches any `key`. In a traditional database, matching is **hard and discrete**: `"vendor" == "vendor"` returns `100%` of that row's `value`, while everything else returns `0%`. You cannot train a hard lookup with gradient descent because you cannot slightly nudge a string match.

Attention turns that lookup into **soft, differentiable vector geometry**:

- **Query (`Q`) — "What am I looking for?"** Projected from the current token's hidden vector using a learned weight matrix. For example, the verb *"binds"* might project a query pointing toward singular legal subjects.
- **Key (`K`) — "How should other tokens find me?"** Projected from every token's hidden vector using a second learned matrix. The noun *"vendor"* projects a key advertising *"singular noun, contracting party, clause subject"*.
- **Value (`V`) — "What information do I hand over if selected?"** Projected from every token's hidden vector using a third learned matrix. If *"vendor"* wins high attention, its value vector delivers semantic identity (*"Berlin vendor entity"*) to *"binds"*.

Why separate **Keys** from **Values**? Because **the address you match on is rarely the payload you want to copy**. When resolving the pronoun *"it"* in *"The glass fell on the concrete because it was heavy"*, the pronoun matches on grammatical compatibility (Key: singular inanimate noun), whereas the payload it needs to pull forward is physical meaning and identity (Value: *"the glass"* vs *"the concrete"*).

Compare those three roles side by side in a concrete real-world example:

| Projection | Matrix Size (per head) | Role in *"The vendor in Berlin signed... binds ___"* | What Happens If You Tie / Merge It? |
| :--- | :--- | :--- | :--- |
| **Query (`Q`)** | `d_model × d_k` (`4096 × 128`) | Generated by *"binds"*: asks *"Where is my singular subject noun?"* | Merging `Q = K` forces **symmetric similarity** (`A→B` must equal `B→A`), breaking asymmetrical links like `verb → subject`! |
| **Key (`K`)** | `d_model × d_k` (`4096 × 128`) | Generated by *"vendor"*: advertises *"Singular animate contracting subject."* | Merging `K = V` forces tokens to hand over the *exact same vector* they matched on, blocking syntax-to-meaning routing. |
| **Value (`V`)** | `d_model × d_v` (`4096 × 128`) | Generated by *"vendor"*: delivers *"Berlin vendor entity"* into *"binds"*. | Keeping `V` independent lets a grammatical key route pure factual or semantic payload forward cleanly. |

In **self-attention**, `Q`, `K`, and `V` all come from the same sequence of tokens. In **cross-attention** (used in encoder-decoder translation or audio-to-text models like Whisper), `Q` comes from the text decoder generating the next word, while `K` and `V` come from the encoded audio or source-language memory.

---

## 2. Worked Numerical Walkthrough: Computing Attention by Hand

Let us trace scaled dot-product attention with real numbers across **3 tokens**:

1. Token 1: `[The]`
2. Token 2: `[cat]`
3. Token 3: `[slept]`

Assume a tiny **head dimension `d_k = 4`** so its scaling divisor is **√4 = 2.0**. After multiplying each token's input embedding by the learned Query, Key, and Value projection matrices, suppose we have the following 4-number vectors:

| Position & Token | Query Vector (`Q`) | Key Vector (`K`) | Value Vector (`V`) |
| :--- | :--- | :--- | :--- |
| **1: `[The]`** | `[1.0, 0.0, 1.0, 0.0]` | `[1.0, 0.0, 0.0, 0.0]` | `[0.2, 0.0, 0.0, 0.8]` |
| **2: `[cat]`** | `[0.0, 2.0, 0.0, 1.0]` | `[0.0, 2.0, 1.0, 0.0]` | `[0.9, 0.5, 0.1, 0.0]` |
| **3: `[slept]`** | `[0.0, 2.0, 1.0, 0.0]` | `[0.0, 1.0, 1.0, 1.0]` | `[0.1, 0.1, 0.9, 0.2]` |

Let us compute the attention output specifically for **Token 3 (`[slept]`)** in a **causal** language model (where Token 3 is allowed to read Tokens 1, 2, and 3). Then we will compare it directly against **Token 2 (`[cat]`)** (which is banned from peeking ahead at Token 3!):

### Step A: Raw Dot Products (`Q_3 · K_j`)
Multiply corresponding coordinates of `Q_3 = [0.0, 2.0, 1.0, 0.0]` against each key and add them up:
- Against `K_1` (`[The]`): `(0×1) + (2×0) + (1×0) + (0×0)` = **0.0**
- Against `K_2` (`[cat]`): `(0×0) + (2×2) + (1×1) + (0×0)` = **5.0**
- Against `K_3` (`[slept]`): `(0×0) + (2×1) + (1×1) + (0×1)` = **3.0**

### Step B: Variance Scaling (`÷ √d_k`)
Divide every raw score by `√4 = 2.0`:
- Scaled score for `[The]`: `0.0 / 2.0` = **0.0**
- Scaled score for `[cat]`: `5.0 / 2.0` = **2.5**
- Scaled score for `[slept]`: `3.0 / 2.0` = **1.5**

### Step C: Numerically Stable Softmax
To prevent floating-point overflow (`e^100` crashes standard 16-bit and 32-bit floats), production kernels always subtract the row maximum (**2.5**) before exponentiating. Subtracting a constant shifts all scores equally and leaves the ratios unchanged:
- Shifted scores: `[0.0 − 2.5, 2.5 − 2.5, 1.5 − 2.5]` = **`[-2.5, 0.0, -1.0]`**
- Exponentials: `e^(-2.5) ≈ 0.082`, `e^(0.0) = 1.000`, `e^(-1.0) ≈ 0.368`
- Sum of exponentials: `0.082 + 1.000 + 0.368` = **`1.450`**
- **Final Attention Weights** (each exponential divided by `1.450`):
  - Weight on `[The]`: `0.082 / 1.450` ≈ **0.057 (5.7%)**
  - Weight on `[cat]`: `1.000 / 1.450` ≈ **0.690 (69.0%)**
  - Weight on `[slept]`: `0.368 / 1.450` ≈ **0.253 (25.3%)**

Check the invariant: `0.057 + 0.690 + 0.253 = 1.000`. Softmax always runs **across the Keys** for a single Query!

### Step D: Weighted Sum of Values
Multiply each token's Value vector by its weight and sum coordinate by coordinate:
- `0.057 × [0.2, 0.0, 0.0, 0.8]` = `[0.011, 0.000, 0.000, 0.046]`
- `0.690 × [0.9, 0.5, 0.1, 0.0]` = `[0.621, 0.345, 0.069, 0.000]`
- `0.253 × [0.1, 0.1, 0.9, 0.2]` = `[0.025, 0.025, 0.228, 0.051]`
- **Blended Output for `[slept]`**: **`[0.657, 0.370, 0.297, 0.097]`**

### Step E: Compare With Token 2 (`[cat]`) Under a Causal Mask
What happens one step earlier at **Token 2 (`[cat]`)** using `Q_2 = [0.0, 2.0, 0.0, 1.0]`?
1. Raw dot against `K_1` (`[The]`): `0.0` → scaled `0.0`.
2. Raw dot against `K_2` (`[cat]`): `4.0` → scaled `4.0 / 2.0 = 2.0`.
3. Raw dot against `K_3` (`[slept]`): `(0×0) + (2×1) + (0×1) + (1×1) = 3.0` → **Wait! Token 3 is in the future!** The causal mask overwrites this score with **`-∞`** before softmax!
4. Softmax over `[0.0, 2.0, -∞]` gives `[e^(-2.0), e^(0.0), 0.0] / 1.135` = **`[11.9%, 88.1%, 0.0%]`**.
5. Blended Output for `[cat]`: `0.119 × V_1 + 0.881 × V_2` = **`[0.817, 0.441, 0.088, 0.095]`**—completely immune to whatever word comes at Position 3!

Notice what happened geometrically: `[slept]` pulled **69% of `[cat]`'s semantic payload** directly into its own representation! Yet attention is strictly a **convex combination**—it cannot invent a brand-new feature direction that was absent from all three Value vectors. Creating non-linear new features is the job of the Feed-Forward Network in [The Transformer Architecture](/llm/10-the-transformer-architecture).

---

## 3. Why `1 / √d_k` Scaling & Causal Masking Are Non-Negotiable

Two subtle details separate working LLMs from dead or cheating runs:

### Variance Control via `1 / √d_k`
Suppose the coordinates of `Q` and `K` are initialized independently with mean `0` and variance `1`. When you take a dot product across `d_k` dimensions, you add `d_k` random products together:
- At `d_k = 16`, the dot product has variance `16` and standard deviation **`4`**.
- At `d_k = 128` (standard in Llama-3, Qwen, and Mistral), the dot product has variance `128` and standard deviation **`11.3`**, meaning raw scores routinely swing from `-25` to `+25` at step 1 of pretraining!

Dividing by `√d_k` brings the variance right back to **`1.0`** regardless of head width. Note a critical pro rule we expand in [Multi-Head Attention, Masks, and KV Cache](/llm/11-multi-head-attention-masks-and-kv-cache): `d_k` is the **per-head dimension** (e.g., `128`), **never** the full model dimension `d_model` (e.g., `4096`).

### Causal Masking Before Softmax
During pretraining, we feed all tokens of a document into the GPU simultaneously so matrix multiplications run at peak throughput. Without a mask, Token 1 (`[The]`) could look forward at Token 2 (`[cat]`), achieve 0.0001 training loss by blatantly cheating, and output pure gibberish at generation time when future tokens no longer exist.

To enforce causality in parallel, we overlay an **upper-triangular mask** on the `T × T` score matrix **before** softmax:

| Query Position | Key 1 (`[The]`) | Key 2 (`[cat]`) | Key 3 (`[slept]`) | Row Sum After Softmax |
| :--- | :--- | :--- | :--- | :--- |
| **Query 1 (`[The]`)** | `0.8` → **100%** | **`-∞` → 0%** | **`-∞` → 0%** | **100%** |
| **Query 2 (`[cat]`)** | `0.4` → **35%** | `1.0` → **65%** | **`-∞` → 0%** | **100%** |
| **Query 3 (`[slept]`)** | `0.0` → **5.7%** | `2.5` → **69.0%** | `1.5` → **25.3%** | **100%** |

Why replace forbidden scores with **`-∞`** instead of **`0`**? Because `e^0 = 1`! Setting a forbidden score to `0` gives that future token a very real positive vote—in fact, a higher vote than a valid past token with score `-1.0`. Only `e^(-∞) = 0` completely zeroes out future tokens while normalizing the remaining past weights to 100%.

---

## 4. How Today's Techniques Differ: Attention Scoring & Kernel Evolution

From 2014 RNN attention to today's frontier 128K-context transformers, the mathematical core evolved around hardware efficiency and numerical stability:

| Technique | How It Works | Memory / Compute Tradeoff | When Pros Use It Today | Failure Mode if Misused |
| :--- | :--- | :--- | :--- | :--- |
| **Additive Attention (Bahdanau, 2014)** | Passes `Q` and `K` through a small `tanh` neural layer for every `(query, key)` pair. | `O(T² × d)` activation intermediates; cannot collapse into a single fast matrix multiply. | Legacy small RNN speech/seq2seq setups only. | Blows up GPU memory even at `T = 512` because every pair materializes a full hidden vector. |
| **Naive Materialized Dot-Product (2017)** | Computes `S = QK^T / √d_k`, writes the full `T × T` matrix to GPU VRAM (HBM), runs softmax, multiplies by `V`. | `O(T²)` VRAM storage and heavy HBM memory bandwidth traffic. | Tiny educational debugging or inspecting explicit attention maps on short prompts. | Out-of-memory (OOM) crash at `T = 16K–32K`; e.g., a single 32-head layer at `T = 32,768` in FP32 needs **137 GB** just for scores! |
| **FlashAttention (v2 / v3, Modern Standard)** | Tiles `Q`, `K`, `V` into tiny on-chip SRAM blocks and computes exact softmax incrementally using online running max & sum—**never writing `T × T` to VRAM**. | `O(T)` memory footprint (linear in sequence length!) with 3–5× faster wall-clock speed. | **Every** modern LLM pretraining, fine-tuning, and serving engine. | Cannot directly dump the `T × T` attention weight matrix without recomputing; requires supported head sizes (e.g., 64, 128, 256). |
| **QK-Norm + Softcapping (Gemma-2 / ViT-22B / Frontier)** | Applies RMSNorm to `Q` and `K` before the dot product (or bounds logits via `tanh(score / cap) × cap`). | Negligible extra FLOPs; eliminates extreme score spikes in 70B+ or multimodal models. | Large-scale pretraining in BF16/FP8 where unbounded `Q·K` norms trigger sudden loss spikes. | Setting the softcap ceiling too low (e.g., `< 10`) artificially flattens sharp retrieval over very long contexts (`128K+`). |

### Why FlashAttention Changed Everything
Beginners often confuse FlashAttention with an *approximation*. **FlashAttention computes the exact same mathematical output as standard scaled dot-product attention** down to floating-point rounding. Its breakthrough is **hardware physics**: modern GPUs compute matrix math tens of times faster than they can shuttle gigabytes back and forth to off-chip High Bandwidth Memory (HBM). By keeping intermediate score tiles inside ultra-fast on-chip SRAM and updating the softmax denominator on the fly as new key blocks stream past, FlashAttention turned 32K–128K context pretraining from an OOM impossibility into daily routine.

### How Online Softmax Streams Without Seeing All Keys First
Wait—if softmax divides every score `e^(s_i - max)` by the **sum across all `32,768` keys**, how can FlashAttention start multiplying by Values when it has only loaded Keys `1..128` into SRAM?
Trace **Online Softmax** across two tiny 2-key tiles (`Tile 1 = [1.0, 2.0]`, `Tile 2 = [4.0, 3.0]`):
1. **Load Tile 1 (`[1.0, 2.0]`)**:
   - Running max `m_1 = 2.0`.
   - Local exponentials: `[e^(-1.0), e^(0.0)] = [0.368, 1.000]`, running denominator `d_1 = 1.368`.
   - Running weighted value numerator: `0.368 × V_1 + 1.000 × V_2`.
2. **Stream Tile 2 (`[4.0, 3.0]`) — Rescale Old Running Totals in One Multiply!**
   - New global max `m_2 = max(2.0, 4.0)` = **`4.0`** (`+2.0` jump!).
   - Multiply the previous denominator `d_1` and previous value numerator by the exact correction factor **`e^(2.0 - 4.0) = e^(-2.0) ≈ 0.1353`**, then add Tile 2's `[e^(0.0), e^(-1.0)] = [1.000, 0.368]`!
   - Corrected denominator `d_2 = (1.368 × 0.1353) + 1.368 = 1.553`—**100% identical** to having scanned all four scores `[1.0, 2.0, 4.0, 3.0]` at once!
3. Divide the final rescaled value numerator by `1.553` at the very end and write **only the final `d_head` output vector** to HBM!

---

## 5. Attention Sinks, Cross-Attention vs Self-Attention, & What Weights Really Mean

Before wrapping up, let us distinguish **Self-Attention** from **Cross-Attention** so you can recognize both in multimodal and speech-to-text systems, and then examine two surprising runtime behaviors inside trained LLMs:

### Self-Attention vs Cross-Attention Masking Rules

| Dimension | Decoder Causal Self-Attention | Encoder Bidirectional Self-Attention | Encoder-Decoder Cross-Attention |
| :--- | :--- | :--- | :--- |
| **Where `Q` Comes From** | Target/Prompt sequence (`T_tgt` tokens) | Source sequence (`T_src` tokens) | Decoder target sequence (`T_tgt` tokens) |
| **Where `K` & `V` Come From** | Same sequence (`T_tgt` tokens) | Same source sequence (`T_src` tokens) | Encoded source memory (`T_src` tokens) |
| **Score Matrix Shape** | `T_tgt × T_tgt` (square) | `T_src × T_src` (square) | **`T_tgt × T_src` (rectangular!)** |
| **Causal Mask Applied?** | **Yes (`j ≤ i` mandatory)** | **No** (sees entire document + pad mask) | **No!** (Decoder token `1` is allowed to read all `T_src` encoded audio/source tokens; only source `<PAD>` columns are masked!) |

Accidentally applying a square triangular causal mask onto rectangular Cross-Attention is a classic bug: if `T_tgt = 5` and `T_src = 400` audio frames, a causal mask blinds the decoder to frames `6..400` of the user's speech!

### Two Runtime Surprises Inside Real Trained LLMs

When you inspect real attention maps inside a trained 8B or 70B LLM, two phenomena surprise almost everyone:

1. **The "Attention Sink" on Token 0**: Even when Token 0 is just a Beginning-of-Sequence (`<BOS>`) marker or a meaningless word like `"The"`, dozens of heads dump **40%–80% of their probability mass onto Token 0**! Why? Because softmax *forces* every row to sum to `1.0`. When a specialized head (say, a head looking for closing JSON brackets) finds *nothing relevant* in the current sentence, it still has to put its `1.0` budget somewhere harmless. During pretraining, the model learns to turn Token 0 (which is visible to every single position under a causal mask) into a near-zero-value "no-op trash can" or **attention sink**. If you strip `<BOS>` or evict Token 0 from a sliding-window cache, generation quality collapses overnight!
2. **High Weight ≠ Causal Explanation**: Seeing 70% attention weight on a token does not automatically mean that token drove the prediction. If token `A` has attention weight `0.90` and a Value vector of magnitude `0.01`, while token `B` has weight `0.10` and a Value vector of magnitude `5.0`, token `B` contributes **more than 5× as much** to the output mixture (`0.50` vs `0.009`)! Always consider `weight × ||Value||` rather than raw weights alone.
3. **Materialized `T × T` Score Memory Math (Why FlashAttention Is Mandatory)**: To feel why naive attention hits a brick wall, calculate the raw score matrix size for just **one single layer** of a `32`-head model (`Batch = 1`) at **`T = 32,768` tokens** in FP32 (`4` bytes):
   - Elements = `32 heads × 32,768 queries × 32,768 keys` = **`34,359,738,368` floats**.
   - Bytes = `34.36 Billion × 4 bytes` = **`137.4 GB` of VRAM for ONE layer**—before even storing gradients or running the other 31 layers!
   - FlashAttention tiles that calculation in tiny `128 × 128` blocks inside on-chip SRAM (`64 KB` per tile!), reducing the `137.4 GB` score matrix in VRAM down to **`0` bytes** (storing only a tiny `32 × 32,768` log-sum-exp vector = **`4 MB`** for the backward pass—a **`34,000×` memory reduction**!).

---

## 💡 Tips & Tricks

- **Precision Upcasting**: Always accumulate attention scores and run softmax in **FP32** even when `Q`, `K`, and `V` live in BF16, FP16, or FP8 (FlashAttention handles this internally in registers). FP16 overflows at `65,504`, meaning `e^12` already blows up to `Infinity` and turns your entire training run into `NaN`.
- **Head-Dim Scaling**: Scale by `1 / √d_head` (typically `1 / √128 ≈ 0.0884`), never `1 / √d_model`. Using `d_model = 4096` divides scores by `64` instead of `11.3`, squashing every score toward zero and forcing uniform blurry attention.
- **Mask Polarity Sanity Check**: Test any custom attention mask with a **future-perturbation probe**: run a 10-token prompt, scramble tokens 6–10, and verify that the output vectors at positions 1–5 do not change past floating-point noise (`~1e-6`). If position 3 changes when token 8 changes, your causal mask is leaking!
- **QK-Norm for Instability**: If a deep BF16 training run suffers sudden gradient norm spikes originating in attention projections (`W_q`, `W_k`), normalizing `Q` and `K` per head before the dot product bounds the maximum possible cosine score and cures attention logit explosion.
- **Keep the Causal Diagonal Open**: Token `t` must always be allowed to attend to Token `t` itself (`j ≤ t`, not `j < t`). Banning the diagonal leaves Token 0 with an all-`-∞` score row (`0 / 0 = NaN`).

---

## ⚠️ Edge Cases & Gotchas

- **All-`-∞` Rows Produce Instant `NaN`s**: When combining a causal mask with a left- or right-padding mask on batched sequences, padded query positions can easily end up with every single key masked to `-∞`. Softmax then computes `0 / 0 = NaN`, and even if you mask the loss on padded tokens later, `NaN × 0` in backpropagation is **still `NaN`** in IEEE floating point, poisoning your weights in one step! Always keep at least one dummy/self key unmasked on dead padding rows, then zero out padded outputs cleanly.
- **Post-Softmax Masking Leak**: Beginners sometimes run softmax on unmasked scores first, and *then* multiply future weights by zero. Doing so violates probability conservation (the remaining weights might sum to `0.12` instead of `1.0`), shrinking activation magnitudes unpredictably depending on future words—which **still leaks information about how big the future scores were**! Always mask scores with `-∞` *before* softmax.
- **Finite Stand-In Mask Bugs (`-1e4` vs `-∞`)**: Using `-10,000` instead of true `-∞` (or dtype minimum) seems safe until QK scores drift large and negative, or until FP16 rounds poorly. Use true `-∞` where safe rows are guaranteed non-empty.
- **Softmax Over the Wrong Axis**: In a `T_query × T_key` score matrix, softmax must normalize **each query's distribution across keys** (every row sums to 1). Normalizing down columns (`axis=0`) makes keys compete across future queries—silently breaking causality!
- **Attention Sink Eviction in Streaming**: If you implement a rolling 4,096-token window by dropping tokens `0..3` once token `4,099` arrives, perplexity skyrockets because the model loses its Token 0 attention sink. Keep the first 4 "sink" tokens permanently pinned in cache alongside the sliding recent window.

---

## 🧠 Quick Quiz

You are debugging a custom 7B pretraining run (`d_model = 4096`, `32` heads, `d_head = 128`). Training loss drops to **0.02** within 500 steps—far too good to be true! Yet when you generate text one token at a time during inference, the model outputs incoherent word salad.

You run the future-perturbation probe on a 6-token sequence: changing Token 6 slightly changes the hidden state at Token 2, *even though* you verified that your upper-triangular causal mask sets future entries to `0.0` right after softmax, followed by re-dividing the row by its sum! Wait—Wait a second. If re-dividing after zeroing removes the future probabilities, how could Token 6 still leak, OR what else causes `0.02` loss with broken generation? Check two possible culprits:
1. Suppose instead the engineer applied `scores * causal_keep_mask` (multiplying future scores by `0.0`) **before** softmax. Trace what happens to `[2.0, -3.0, 5.0]` for Query 1 (which should only see Key 1)!

<details>
<summary>Answer</summary>

Multiplying future scores by `0.0` **before** softmax does **not** mask them—it sets their score to `0.0`, and `e^0 = 1.0`!

Trace `[2.0, -3.0, 5.0]` for Query 1 when future positions 2 and 3 are multiplied by `0.0`:
- Scores become `[2.0, 0.0, 0.0]`.
- Exponentials become `[e^2, e^0, e^0]` = **`[7.39, 1.00, 1.00]`**.
- Total sum = `9.39`.
- Future Key 2 gets **`1.00 / 9.39 = 10.65%`** of the attention weight, and Future Key 3 also gets **`10.65%`**!

During parallel teacher-forced pretraining, Query 1 directly reads `21.3%` of the future value vectors (including the exact next token it is supposed to predict!), letting deeper layers reconstruct the answer effortlessly and driving training loss to `0.02`. During autoregressive generation, those future keys do not exist yet, so the model collapses into word salad. **Zero is a valid score, never a ban—always fill masked score positions with `-∞` before softmax.**

</details>
