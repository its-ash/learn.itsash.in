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

::scale-bars{title="Winning-token attention weight: unscaled vs scaled" bars="Unscaled 24 vs 8 scores,100,99.99998% one-hot - dead gradients|Scaled by sqrt 64 = 8,78.7,78.7% winning weight|All three scores equal,33.3,uniform 33.3% each|Causal mask over 3 tokens,100,100% mass on the single legal key"}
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

💡 **In plain English**: Keys are the "what's my label?" tags; Values are the "what do you get if you find me?" payloads. They differ whenever the address a token advertises isn't the gift it hands over.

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

💡 **In plain English**: FlashAttention streams keys in chunks, rescaling the running softmax after each chunk. It's exactly like totaling a bill while you're still at the restaurant—not waiting until you get home to add everything up—just multiply the running total by the correction factor whenever a new, larger item appears.

## 💡 Tips & Tricks

- **Never Let `d_head` Grow Past 128**: Modern frontier models lock `d_head = 128` because FlashAttention SRAM tiles and RoPE frequency spectra both hit peak hardware efficiency at this width. Widening `d_head` past 128 forces kernel fallback paths that cost 30–50% throughput.
- **Inspect Attention Weights in Debugging, Not Production**: When a model hallucinates on a specific prompt, running the naive (non-Flash) kernel on a short 20-token prefix and dumping the `T × T` attention row often reveals the culprit token in seconds. FlashAttention kernels don't materialize the full matrix cheaply, so use naive mode only inside debug builds.
- **Test Causal Symmetry With the Future-Perturbation Canary**: Run one forward pass, then mutate the *last* token and run again. Logits at every earlier position must remain exactly identical (bit-wise in `eval` mode). A single `1.0e-6` drift already signals a broken causal mask or future-leaking normalization.
- **Prefer Additive `-1e4` Masks Over Boolean Multipliers in FP16**: Adding a large negative constant before softmax (rather than multiplying after) keeps the mask inside softmax and avoids post-softmax renormalization bugs entirely. Pure booleans added directly to scores can silently turn `-Inf` into `-2` due to FP16 quantization!
- **QK-Norm Helps Only When You Need It**: Adding QK-Norm to a small 1B model can slightly hurt perplexity because there are no runaway Q·K norms to tame. Reserve it for 30B+ or multimodal pretraining where loss spikes trace back to attention logit explosion.

## ⚠️ Edge Cases & Gotchas

- **The Unscaled-64-Head Explosion**: At `d_head = 128`, raw dot products routinely swing from `-25` to `+25` at Step 0. Without `1/√d_k`, `softmax([24, 8, 8])` produces one-hot `[1.0, 0.0, 0.0]` weights—and the softmax derivative collapses to `p × (1-p) = 0`! Gradient descent halts forever. Skipping `1/√d_k` kills not just accuracy but the entire training loop.
- **`-Inf` Subtraction Producing `NaN`**: If a padding mask + causal mask jointly remove *every* key position for a padded query, the max-shifted softmax computes `(-Inf) - (-Inf) = NaN` and the denominator `(sum of NaN) = NaN`. Even though the loss later zeroes out that padded row, the `NaN × 0 = NaN` during backward still poisons the entire network. Always ensure every query can attend to itself on the diagonal.
- **Cross-Head Weighted Sum Confusion**: Beginners sometimes think attention outputs are averaged *across heads*. They are **concatenated** side by side (e.g., `32 heads × 128 dims = 4,096`), then projected back through `W_o`. Averaging before concatenation collapses distinct semantic subspaces into an unusable single distribution.
- **Attention Scale vs. RoPE Scale Confusion**: `1/√d_k` and RoPE rotations are **independent numerical layers**. RoPE encodes relative distance inside the Q·K dot product geometry; `1/√d_k` governs the softmax entropy. You need both, and confusing them produces either overly sharp or overly flat attention rows on long contexts.
- **FlashAttention and Masked Cross-Attention**: When `T_q < T_k` (e.g., a single generate step attending over 8,000 cached keys), naive FlashAttention tile boundaries might not align. Modern varlen kernels handle this, but custom mask shapes (Prefix-LM, block-sparse) require custom kernels—a 1-line padding bug silently corrupts every generated token after position T.

## 🧠 Quick Quiz

At token position 4 in a causal transformer, you observe the following scaled attention scores over visible keys `[1, 2, 3, 4]`: `[3.0, 1.0, 1.0, -1.0]`.

1. What is the exact attention weight on Key 1 after a numerically stable softmax?
2. If you had *forgotten* to apply scaling `1/√d_k` and the raw scores were 8× larger (`[24.0, 8.0, 8.0, -8.0]`), what would the new weight on Key 1 become, and what would the derivative of softmax be for token 2?
3. If you applied the mask *after* softmax by setting the third weight to `0` and renormalizing, would the remaining weights still be identical to the correct causal computation? Why or why not?

<details>
<summary>Answer</summary>

1. **Stable softmax weight on Key 1**:
   - Max = `3.0`. Shifted = `[0, -2, -2, -4]`.
   - Exponentials = `[1.0, e^-2 = 0.1353, 0.1353, e^-4 = 0.0183]`.
   - Sum = `1.0 + 0.1353 + 0.1353 + 0.0183 = 1.289`.
   - Weight on Key 1 = `1.0 / 1.289 ≈ 0.776` (**77.6%**).
2. **Unscaled scores blow up**:
   - Max = `24.0`. Shifted = `[0, -16, -16, -32]`.
   - Exponentials = `[1.0, e^-16 ≈ 1.1 × 10^-7, 1.1 × 10^-7, e^-32 ≈ 1.3 × 10^-14]`.
   - Weight on Key 1 = `1.0 / (1.0 + 2.2 × 10^-7) ≈ 0.9999998` (**99.99998%** one-hot saturation!).
   - Softmax derivative for token 2 = `p × (1-p) ≈ (1.1 × 10^-7) × 1 ≈ 1.1 × 10^-7`—essentially zero gradient. The optimizer cannot recover Key 2 even if it's the right answer!
3. **Post-softmax masking is subtly wrong**:
   - Applying the mask *after* softmax and renormalizing the survivors produces weight `0.776 / (1 - 0)` ≈ **0.776 for Key 1**—numerically identical here because the removed position had `p = 0.0183` (very small!). But if the removed position had high weight (say 30%), renormalization *inflates* every survivor by `1 / 0.70 = 1.43×`, changing logits into a different distribution entirely. Additive pre-softmax masking (`-Inf` before `exp`) always produces mathematically correct conditional attention, whereas post-softmax renormalization produces *approximations* that drift from the exact conditional distribution.

</details>
