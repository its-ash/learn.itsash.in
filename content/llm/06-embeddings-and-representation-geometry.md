---
title: "06 — Embeddings and Representation Geometry"
description: "How discrete token IDs enter continuous vector space: lookup vs one-hot math, cosine vs dot-product geometry, anisotropy cones, tied unembeddings, and the rare-token glitch problem."
section: "Sequence Models"
tags: ["embeddings", "cosine", "anisotropy", "rare-tokens", "tied-embeddings"]
---

# 06 — Embeddings and Representation Geometry

💡 **In plain English**: An embedding table is a V × d grid where each token ID is just a row address. Lookup ≠ arithmetic — ID 842 is an address, not a magnitude. Two ways to compare vectors: dot product (alignment + magnitude) for attention and output logits, cosine (alignment only, ignores length) for retrieval. Tied / untied embeddings and the rare-token glitch problem determine the geometric health of your model.

In [05 — Language Modeling, N-grams, and Perplexity](/llm/05-language-modeling-and-ngrams), count tables hit a fatal wall: treating `"cat"` (ID `4102`) and `"kitten"` (ID `19844`) as unrelated integer slots meant nothing learned about `"cat"` ever transferred to `"kitten"`.

An **embedding table** is the bridge that rescues language modeling from combinatorial sparsity. It serves as the **front door** (and, via output projection, the **back door**) of every LLM ever built. When a token ID enters an LLM, it does not undergo integer arithmetic — ID `4103` is not "one unit bigger" than ID `4102`. Instead, the integer ID acts strictly as a row address into a giant learned matrix `E` of size `V × d_model`, pulling out a dense list of `d_model` continuous numbers (for instance, `4,096` BF16 values in an 8B-class LLM).

A newcomer pictures embeddings as static dictionary definitions (`king - man + woman = queen`). A Staff LLM Architect pictures embeddings through **high-dimensional geometry, memory footprint, and gradient economics**: why embedding tables consume billions of parameters as vocabularies scale to `128k–256k`, why Transformer representations collapse into narrow **anisotropic cones**, when to **tie** input and output matrices, and why undertrained rare tokens create catastrophic **"glitch tokens"** in production.

::request-flow{steps="Discrete Token ID/Embedding Row Gather/High-Dim Vector Space/Unembedding Logits" actions="Lookup,Transform,Score" notes="Token ID 842 is purely an address, never a magnitude. Adjacent IDs 842 and 843 may represent totally unrelated subwords.|Fetch row 842 directly from the V x d_model table in O(1) memory reads without constructing a 128,000-wide one-hot vector.|Contextual layers rotate and shift this initial vector inside d_model space where angles and norms encode shared syntax and meaning.|At the exit, dot-product the final hidden vector against all V output rows to score every candidate next token simultaneously."}
::

::scale-bars{title="Embedding + LM head share of total parameters. Lower is leaner" bars="1B Edge untied,35.1,525.3M (2x vs tied)|1B Edge tied,21.3,262.7M|8B Workhorse untied,13.1,1050.7M of 8.03B|70B Frontier untied,3.0,2101.3M of 70.6B"}
::

## Quick Thought Experiment

You are sizing two LLM architectures:
- **Small Edge LLM**: `350M` total backbone parameters (`d_model = 1,024`), using a modern multilingual `256,000`-token vocabulary.
- **Frontier Dense LLM**: `70B` total backbone parameters (`d_model = 8,192`), using a `128,000`-token vocabulary.

1. If you use **untied** embeddings (a separate input table `E_in` and output LM head `W_out`), how many parameters and BF16 megabytes go strictly into the input + output tables for the `350M` Edge LLM?
2. During one pretraining batch of `4,096` tokens where `"the"` (ID `279`) appears `210` times and `"Zürich"` (ID `98412`) appears `0` times, how many gradient updates hit row `279` vs row `98412` on the input side?

<details>
<summary>Check your reasoning</summary>

1. **Embedding parameter bloat dominates small models**: Each table holds `V × d_model = 256,000 × 1,024 = 262.14 million` parameters. Untied (`E_in` + `W_out`), the two tables consume **`524.29M` parameters** (`1.05 GB` in BF16) — **1.5× larger than the entire `350M` Transformer backbone!** Tying `W_out = E_in` immediately saves `262.14M` parameters (`524 MB` of VRAM). Meanwhile, on the `70B` model, untied tables take `2 × 128,000 × 8,192 = 2.10B` parameters — under `3%` of the model budget, where untying is cheap and improves training freedom.
2. **Sparse scatter-add gradient starvation**: Input lookup backward passes only touch rows present in the batch! Row `279` (`"the"`) accumulates the **sum of `210` separate gradient vectors** in a single step. Row `98412` (`"Zürich"`) receives **exact zero** input gradient (and only tiny negative pushback via output softmax denominators). Across short or poorly filtered runs, ultra-rare rows barely move from random initialization!

</details>

---

## 1. Lookup Equals One-Hot Matrix Multiply (Without the Waste)

Mathematically, looking up row `i` in an embedding matrix `E` (`V` rows by `d` columns) is identical to taking a `1 × V` **one-hot vector** (all `0`s except a single `1` at position `i`) and multiplying it by `E`.

### Worked Walkthrough: 4-Token Micro-Table (`V = 4, d = 3`)

Suppose our tiny vocabulary has `4` tokens and embedding width `d = 3`:

| Token ID | Subword | Embedding Row `(d_1, d_2, d_3)` | Vector Norm `\|\|e\|\|` |
| :--- | :--- | :--- | :--- |
| **0** | `[cat]` | `(+0.80, +0.60,  0.00)` | `1.00` |
| **1** | `[kitten]` | `(+0.78, +0.62, +0.05)` | `1.00` |
| **2** | `[router]` | `(-0.60, +0.80,  0.00)` | `1.00` |
| **3** | `[Zürich]` | `(+0.01, -0.01, +0.01)` *(fresh near-zero init)* | `0.017` |

If an input sequence contains `[kitten] [cat] [kitten]` (IDs `[1, 0, 1]`):
- **Forward Gather**: A naive one-hot matrix multiply (`3 × 4` times `4 × 3`) would perform `36` multiplications — `27` of which multiply by zero! In a real `128,256`-token LLM with `d = 4,096` over a `4,096`-token sequence, materializing one-hots would waste `2.15 trillion` multiply-by-zero operations per sequence. Instead, GPU kernels perform a **sparse index gather**: directly copying row `1`, row `0`, and row `1` into memory (`3 × 3` output).
- **Backward Scatter-Add**: When loss gradients flow back to the sequence positions — say `g_pos0 = (+0.1, -0.2, 0.0)`, `g_pos1 = (-0.3, +0.1, +0.1)`, and `g_pos2 = (+0.4, -0.1, +0.2)` — the embedding gradient table starts at all zeros and **scatter-adds** each position's gradient into its corresponding token row:
  - `grad(Row 0 [cat]) = (-0.3, +0.1, +0.1)` (visited once)
  - `grad(Row 1 [kitten]) = (+0.1 + 0.4, -0.2 - 0.1, 0.0 + 0.2) = (+0.5, -0.3, +0.2)` (visited twice — gradients sum!)
  - `grad(Row 2 [router]) = (0.0, 0.0, 0.0)` (unvisited)
  - `grad(Row 3 [Zürich]) = (0.0, 0.0, 0.0)` (unvisited)

### Why Initialization Scale Is Critical
Standard deep-learning defaults often initialize embedding rows from a unit normal distribution `N(0, 1.0)` (standard deviation `1.0`). In a modern Pre-Norm Transformer ([10 — The Transformer Architecture](/llm/10-the-transformer-architecture)), the embedding row *is* the initial **residual stream** `x_0`, onto which 32 to 80 attention and MLP blocks add delicate small updates. If `x_0` starts with huge variance (`std = 1.0`), early residual additions get drowned out or trigger unstable initial logits when weights are tied. Production LLM recipes initialize embeddings tightly — typically **`N(0, 0.02)`** or **`1 / sqrt(d_model)`** (e.g., `0.0156` at `d = 4,096`).

---

## 2. Dot Product vs Cosine Similarity — and 4 Traps That Fool Engineers

How do two vectors interact inside an LLM? Look at our 4-token table above:
- **Dot Product (`a · b`)**: Multiplies matching coordinates and sums them: `||a|| × ||b|| × cos(θ)`. It rewards **both directional alignment AND vector length (norm)**.
  - Inside an LLM, **attention scores (`Q · K`) and output logits (`h · W_out`) use raw dot products, NOT cosine similarity!** Why? Because vector length encodes **confidence and token prior frequency**: making a frequent token's output vector longer lets the model raise its baseline logit across many contexts, while shrinking an uncertain hidden vector flattens softmax toward higher entropy.
- **Cosine Similarity (`(a · b) / (||a|| × ||b||)`)**: Divides out both lengths so only the angle `θ` remains (`+1.0` = identical direction, `0.0` = orthogonal/unrelated, `-1.0` = opposite direction).
  - For `[cat]` and `[kitten]`: `(0.80×0.78 + 0.60×0.62 + 0×0.05) / (1.0 × 1.0) = 0.624 + 0.372 = +0.996` (nearly parallel!).
  - For `[cat]` and `[router]`: `(0.80×(-0.60) + 0.60×0.80 + 0) / (1.0 × 1.0) = -0.48 + 0.48 = 0.000` (orthogonal!).

Even when you normalize lengths and use cosine similarity for retrieval or embedding inspection, four geometric traps routinely mislead teams:
1. **Antonyms Cluster Together**: Distributional training places tokens close together if they appear in **substitutable contexts** (`"The latency was ___"` fits both `"excellent"` and `"terrible"`). High cosine similarity in raw token embeddings indicates *shared syntactic/topical slot*, not synonymy!
2. **Near-Zero Norm Noise**: Look at `[Zürich]` (`(+0.01, -0.01, +0.01)`, norm `0.017`). Dividing a tiny random initialization vector by `0.017` amplifies pure random noise onto the unit sphere, creating high-cosine "false neighbors" with whatever words happen to point in that random octant.
3. **Cross-Model Incompatibility**: Training the exact same architecture twice with two different random seeds rotates the entire `4,096`-dimensional space arbitrarily. Comparing Model A's `"cat"` vector directly to Model B's `"cat"` vector via cosine gives `~0.00` — embedding upgrades in RAG pipelines *always* require re-indexing every stored document!
4. **Hubness in High Dimensions**: In 4,096-D spaces, vectors sitting slightly closer to the cluster centroid become "universal hubs" that show up in the top-5 nearest neighbors of thousands of unrelated queries.

---

## 3. Anisotropy: The "Narrow Cone" Disease of LLM Representations

In a healthy **isotropic** high-dimensional space, random pairs of unit vectors are nearly orthogonal: across `d = 4,096` dimensions, two random directions have an expected cosine similarity of **`0.00 ± 0.016`**.

Yet if you extract raw token embeddings or last-layer hidden states from an off-the-shelf autoregressive GPT or Llama checkpoint and compute cosine similarity between random unrelated words (`"banana"` vs `"kubernetes"`), you will shockingly often measure **`+0.65` to `+0.92`**!

This phenomenon is called **anisotropy** (the representation cloud collapses into a narrow ice-cream cone pointing along a dominant shared bias direction):

| Metric on 1,000 Random Unrelated Pairs | Isotropic Space (Ideal Retrieval) | Raw Autoregressive LLM Hidden States | Mean-Centered (`x - μ`) + L2-Normalized |
| :--- | :--- | :--- | :--- |
| **Average Random-Pair Cosine** | `0.00` | `+0.78` (dominated by shared cone offset) | `0.00` (common bias vector subtracted) |
| **True Synonym Cosine (`"car"` / `"automobile"`)** | `+0.74` | `+0.91` | `+0.71` |
| **Contrast Gap (`Synonym − Random`)** | **`+0.74`** (sharp separation) | **`+0.13`** (compressed, noisy ranking!) | **`+0.71`** (contrast restored!) |

### Why Does Autoregressive Training Create Anisotropy?
During next-token cross-entropy training, rare tokens make up the vast majority of the `128,000`-row vocabulary, and at almost every step they receive a negative push away from the active hidden states (`-P(rare) × h`) in the softmax denominator. Over billions of steps, unused and rare token rows get pushed together into one half-space while active hidden states drift along a shared mean vector `μ` in the opposite direction.

- **For generative decoding**: Anisotropy barely hurts! Softmax (`exp(z_i)` divided by sum) is **shift-invariant** — adding a constant score offset across logits cancels out, or gets absorbed cleanly by the final RMSNorm + `W_out` projection.
- **For RAG / Semantic Search**: Taking raw last-token hidden states from a causal LLM as document embeddings yields terrible retrieval recall! Dedicated embedding models (like `NV-Embed`, `BGE`, `E5`, or `GTE`) cure anisotropy by removing the causal mask (enabling bidirectional attention), mean-pooling across all tokens, and fine-tuning with **InfoNCE contrastive loss**, which explicitly spreads unrelated vectors uniformly across the hypersphere.

---

## 4. Rare-Token Undertraining, "Glitch Tokens," and Tied vs Untied Weights

Two architectural decisions around the `V × d_model` boundary determine both VRAM efficiency and bizarre edge-case bugs in production LLMs:

### The Mechanics of "Glitch Tokens"
Years after GPT-2 and GPT-3 shipped, users discovered bizarre tokens (like `" SolidGoldMagikarp"`, a high-volume Reddit username present during tokenizer BPE construction, or stray byte fragments) that caused the LLM to hallucinate wildly, insult the user, or refuse to repeat the word. Why?
1. The tokenizer was trained on Corpus A (which included Reddit metadata dumps), granting `" SolidGoldMagikarp"` its own dedicated single token ID.
2. Pretraining Corpus B filtered out those dumps! Across trillions of pretraining tokens, that token ID appeared **zero times**.
3. Its embedding row remained frozen near random initialization sitting right near the origin (or clustered tightly with other dead tokens). When a user finally typed `" SolidGoldMagikarp"`, a completely uncalibrated random vector entered layer 0 of a finely tuned 96-layer network, sending attention heads into out-of-distribution chaos!

### How Today's Embedding Architectures Differ

| Design Choice | How It Works | Memory / Compute Tradeoff | When Pros Use It Today | Failure Mode if Misused |
| :--- | :--- | :--- | :--- | :--- |
| **Tied Input & Output (`W_out = E_in`)** | Single `V × d` matrix serves as row lookup at Layer 0 and transposed logit classifier (`h · E^T`) at final layer | **Cuts `V × d` parameters** (saves `500 MB–2 GB` VRAM on small models) | **Small/Edge LLMs (`≤ 3B` params)** like Llama-3.2-1B/3B, Qwen-0.5B/1.5B, Gemma where vocab would otherwise eat 30–50% of budget | Forces one vector to be both an input semantic representation *and* an output class boundary; shared init scale constraints |
| **Untied Embeddings (`E_in ≠ W_out`)** | Separate `V × d` lookup matrix and `d × V` LM head with independent initializations and gradients | Costs extra `V × d` weights (~`2–4%` of params at `8B–70B+` scale) + extra optimizer states | **Standard on `7B+` Frontier LLMs** (Llama-3-8B/70B, DeepSeek-V3, Qwen-7B+) for cleaner optimization & higher perplexity ceiling | Accidentally doubling embedding memory on a 500M mobile model or forgetting tensor-parallel sharding across GPUs |
| **Matryoshka Embeddings (MRL)** | Contrastive retrieval loss applied simultaneously to nested prefixes of vector dimensions (`d = 64, 128, 256, 512, 1024`) | Zero extra inference compute; lets vector DBs shrink RAM/index size `4×–16×` on demand | **Modern RAG / Search models** (OpenAI `text-embedding-3`, Nomic, Gemma-Embed): fast coarse pass at `128-D`, rerank at `1024-D` | Truncating a *standard* non-Matryoshka vector to its first 128 coordinates destroys semantic accuracy |
| **Vocab Parallel Sharding (Megatron-style)** | Splits `V` rows evenly across `TP` GPUs (`V / TP` rows per GPU) with an `AllReduce` sum after gather / before cross-entropy | Eliminates OOM from huge `B × T × V` FP32 logit tensors (`4 × 8192 × 128,256 × 4B = 16.8 GB`!) | **All multi-GPU pretraining & SFT** with `128k–256k` vocabularies (especially alongside fused chunked cross-entropy) | Padding `V` to a non-multiple of `64` or `128` (`128,003` instead of `128,256`) breaks GPU Tensor Core alignment and drops throughput 15%+ |

---

## 5. Concrete VRAM & Parameter Math Across Model Scales

Many engineers drastically underestimate how much training memory goes strictly to the `E_in` and `W_out` boundaries once modern `128k–256k` multilingual/code tokenizers enter the picture. Remember our training VRAM rule: **1 parameter in BF16 mixed-precision AdamW requires `2 bytes (BF16 weight) + 2 bytes (BF16 gradient) + 12 bytes (FP32 master weight, momentum m, variance v) = 16 bytes` before counting logit activations!**

Let's size the exact embedding + LM-head footprint across four real LLM tiers:

| Model Tier | Vocab `V` | Width `d_model` | Policy | Embedding + Head Params | Share of Total Model | BF16 Inference VRAM (Weights Only) | AdamW Training VRAM (Weights + Grads + States) |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| **1B Edge LLM** | `128,256` | `2,048` | **Tied** (`1×`) | `262.7M` | **`21.3%`** of `1.23B` | `0.53 GB` | `4.20 GB` |
| **1B Edge (If Untied!)** | `128,256` | `2,048` | *Untied (`2×`)* | `525.3M` | *`35.1%` (bloated!)* | `1.05 GB` | `8.41 GB` |
| **8B Workhorse LLM** | `128,256` | `4,096` | **Untied** (`2×`) | `1,050.7M` (`1.05B`) | **`13.1%`** of `8.03B` | `2.10 GB` | `16.81 GB` |
| **70B Frontier Dense** | `128,256` | `8,192` | **Untied** (`2×`) | `2,101.3M` (`2.10B`) | **`3.0%`** of `70.6B` | `4.20 GB` | `33.62 GB` |

Now add **Logit Activation VRAM** if you forget Fused Cross-Entropy on that `8B` model (`Micro-batch B = 2`, `Sequence Length T = 8,192`, `V = 128,256`):
- Number of output floats per forward pass: `2 × 8,192 × 128,256 = 2,101,346,304` logits.
- In FP32 (`4 bytes/logit` required for numerically stable softmax log-sum-exp), that single tensor occupies **`8.41 GB` for the forward logits + `8.41 GB` for the backward softmax gradient = `16.82 GB` of activation VRAM** — on top of the `16.81 GB` of embedding/head weights and AdamW states!
- **Why pros care**: Almost **`33.6 GB` of an `80 GB` H100** on a naive 8B training setup disappears solely into the vocabulary boundary (`E_in`, `W_out`, and `logits`) before you even execute a single Transformer block! That math explains why modern trainers *always* use **Fused Chunked Linear Cross-Entropy** (cutting that `16.82 GB` logit activation buffer down to `< 250 MB`).

---

## 6. Superposition: Packing 100,000 Concepts Into `4,096` Dimensions

Here is a deep geometric puzzle: if an 8B LLM's residual stream and embedding vectors only have `d_model = 4,096` coordinates, how can the network represent millions of distinct real-world concepts (every Python library, city, historical figure, chemical compound, and grammar rule)?

- If every concept required its own strictly **orthogonal (`90°`, cosine `= 0.00`)** axis, a `4,096`-dimensional vector could hold **at most `4,096` independent features**!
- Instead, high-dimensional geometry grants a superpower called **Superposition (the Johnson-Lindenstrauss phenomenon)**: if you relax strict orthogonality from `90.0°` (`cos = 0.00`) to **"almost orthogonal" (`85°–95°`, `|cos| < 0.08`)**, the number of nearly perpendicular directions you can pack into `d` dimensions grows **exponentially (`exp(c · ε^2 · d)`)**!
- Across `4,096` dimensions, millions of sparse features (concepts that rarely fire at the exact same moment, like `"quantum chromodynamics"` and `"sourdough starter"`) coexist along slightly overlapping diagonal directions with negligible interference.
- **Polysemanticity**: Because concepts are stored along diagonal mixtures rather than 1-concept-per-coordinate, inspecting single coordinate `#412` of an embedding row almost never shows a clean human label (`"coordinate 412 = French"`). Extracting clean human-interpretable features requires **Sparse Autoencoders (SAEs)** that unpack `4,096` dense coordinates back into `65,536+` sparse monosemantic directions.

### Worked Math: Matryoshka Representation Learning (MRL) Storage Savings in RAG

Suppose your enterprise RAG vector database indexes **`50,000,000` document chunks** (`50M` vectors) using an embedding model of width `d = 4,096`:
- **Standard FP32 `4,096-D` Index**: `50,000,000 × 4,096 × 4 bytes =` **`819.2 GB` of RAM** (requiring an expensive multi-node in-memory HNSW cluster!).
- If you naively slice the first `256` coordinates off a standard `4,096-D` vector, retrieval Recall@10 collapses because information is smeared evenly across all `4,096` axes.
- **Matryoshka Embeddings + Binary/Scalar Quantization (`256-D` INT8 coarse pass → `4,096-D` disk rerank)**:
  - Because MRL trained nested losses at `d ∈ {64, 128, 256, 512, 1024, 4096}`, the most discriminative variance is front-loaded into the earliest dimensions (like principal components, but end-to-end nonlinear!).
  - Keeping `256-D` in INT8 (`1 byte/coord`) inside RAM takes `50,000,000 × 256 × 1 byte =` **`12.8 GB` of RAM** — a **`64×` memory reduction** (`819.2 GB → 12.8 GB`, fitting easily on a single commodity server!) while retaining `98.5%+` of full `4,096-D` retrieval accuracy after reranking the top 100 candidates from NVMe SSD!

### Static Token Table vs Contextual Residual Vectors

One final distinction separates beginners from pros when discussing "embeddings":
- **Layer-0 Token Embeddings (`E_in[id]`) are 100% context-free**: The word `"bank"` has the exact same Layer-0 vector in `"river bank"` and `"central bank"`. Polysemy (one token carrying multiple meanings) is stored as a weighted superposition of those meanings in row `E_in["bank"]`.
- **Contextual Hidden States (`h_layer_L`) disambiguate via sequence mixing**: Sequence models — starting with RNNs in [07 — Recurrent Networks and Backpropagation Through Time](/llm/07-recurrent-networks-and-bptt) and culminating in Self-Attention in [09 — Attention from First Principles](/llm/09-attention-from-first-principles) — pull `"river"` or `"central"` into `"bank"`'s vector, pushing the two uses onto completely separate regions of `d_model` space by middle layers!

### Quick Pre-Flight Audit: Is Your Embedding Geometry Healthy?

Before launching a 10,000-GPU-hour pretraining or domain-adaptation run (see [14 — Tokenization](/llm/14-tokenization) and [16 — GPT from Scratch](/llm/16-gpt-from-scratch)), Staff LLM Architects run five quick numerical diagnostics on `E_in` and `W_out`:

| Diagnostic Check | Healthy Production Target | Warning Symptom | Immediate Root-Cause Fix |
| :--- | :--- | :--- | :--- |
| **1. Vocabulary Tensor Alignment** | `V` divisible by `128` (e.g., `128,256`) | `V = 128,005` (odd tail count) | Pad `V` with reserved special-token rows up to next `128` boundary |
| **2. Step-0 Logit Variance** | Initial logits in `[-1.5, +1.5]`; loss `≈ ln(V)` | Step-0 loss `> 20.0` or `< 7.0` | Rescale `E_in` / `W_out` init std to `0.02` or `1 / sqrt(d_model)` |
| **3. Dead / Glitch Row Audit** | `0` rows with `< 50` pretraining occurrences | `1,400` rows still within `1e-4` of `E_init` | Prune/remap dead tokenizer IDs or blend domain data covering those scripts |
| **4. Norm Ratio (`99th / 1st` Percentile)** | Within `2.5×–6×` across active rows | `100×+` norm gap (newly added SFT tokens!) | Re-initialize added special tokens to empirical mean of pretrained rows |
| **5. Random-Pair Cosine (`1,000` pairs)** | Logged baseline (e.g., `+0.72` raw, `0.00` centered) | Raw cosine used directly for RAG similarity | Switch RAG pipeline to contrastively trained embeddings or apply `x - μ` + L2 norm |

---

## 💡 Tips & Tricks

- **Pad Vocabulary Size to Multiples of 64 or 128**: Notice why GPT-4 / Llama-3 have vocab sizes like `100,288` or `128,256` instead of `100,000` or `128,005`? The final `h · W_out^T` matrix multiply and cross-entropy kernel run dramatically faster on NVIDIA Tensor Cores when `V` divides cleanly by `64` or `128` (and by your Tensor-Parallel GPU count, e.g., `8`). Always pad `V` up with spare special-token slots!
- **Never Materialize Full `B × T × V` FP32 Logits**: At `Batch = 4`, `Seq = 8,192`, and `V = 152,064`, a single FP32 logit tensor takes **`19.9 GB` of VRAM**! Use **Fused Linear Cross-Entropy** (like Liger-Kernel or CutCrossEntropy), which computes logits and log-sum-exp in small SRAM tiles without ever writing the `20 GB` logit tensor to GPU HBM.
- **Audit Token Frequency vs Initialization Movement**: After tokenizer training and corpus filtering, count every token ID in your actual pretraining dataset. Any ID with `< 100` occurrences across your pretraining run is a future glitch token — either merge/prune it before training or inspect `||E_trained[i] - E_init[i]||` afterward.
- **Don't Use Raw Decoder Last-Token States for RAG**: If you must extract text embeddings from an autoregressive LLM without contrastive fine-tuning, at minimum mean-pool non-padding tokens from a middle-to-late layer (around `60%–75%` depth), subtract the corpus mean vector `μ`, and L2-normalize. Better yet, deploy a contrastively trained bidirectional or MRL embedding model.
- **Scale Embeddings Properly When Tying**: Some architectures (like original Transformer / Gemma) multiply input embeddings by `sqrt(d_model)` right after lookup so positional/residual scales match while keeping tied `E` weights small (`std ≈ 1/sqrt(d_model)`) for well-behaved output logits. Never mix up whether your checkpoint expects `sqrt(d_model)` scaling!
- **Apply `z-loss` (`1e-4 · log^2(Z)`) to Prevent Output Logit Drift**: On untied `70B+` runs in BF16/FP8, output embedding norms (`W_out`) can gradually drift upward so raw logits reach `±80`, losing precision in BF16 softmax denominators and triggering sudden mid-run loss spikes. Adding a tiny auxiliary penalty on the log-partition function `log(Σ exp(z_i))` anchors logit norms near `0` across trillions of tokens.
- **Keep Weight Decay Off (or Carefully Tuned) on Embedding Tables**: Because rare tokens get zero active gradient on 99.9% of steps, naive decoupled weight decay (`AdamW`) slowly shrinks rare rows toward `0.0000` on every step they *aren't* sampled — creating dead zero-norm vectors unless compensated by schedule and lr scaling!

---

## ⚠️ Edge Cases & Gotchas

- **Collision Between `pad_token_id` and Real Content (`eos_token_id`)**: In frameworks where `padding_idx` zeros out a specific embedding row and blocks all gradients to it, setting `pad_token_id = eos_token_id` freezes your EOS vector at `0.0` forever — breaking your model's ability to stop generating! Use attention masks to ignore padding rather than freezing a real token's embedding row.
- **Adding New Special Tokens During SFT Without Initializing Them**: Adding `<|tool_call|>` to a pretrained 8B model resizes `E` from `128,256` to `128,257` using random high-variance noise (`std = 1.0`) while pretrained rows have `std ≈ 0.02`. That single wild row causes huge loss spikes at step 1 of SFT! Always initialize newly added special tokens to the **mean of existing embeddings** (plus tiny `1e-4` noise) or the average of their subword decomposition (`"tool"`, `"call"`).
- **Freezing `E_in` While Fine-Tuning `W_out` (or Vice Versa) on New Domains**: If you adapt an English LLM to a new script (e.g., Amharic or Devanagari) via LoRA without training `embed_tokens` AND `lm_head`, the model cannot reorganize undertrained script token vectors and plateaus at high perplexity.
- **In-Place L2 Normalization During Training**: Normalizing `E` rows to unit length in-place inside a live language model strips the model's ability to encode base token frequencies via vector norms, hurting output calibration unless a learned temperature scalar restores logit dynamic range.
- **Mean-Centering Query + Gallery Together in Retrieval Benchmarks**: Computing the anisotropy mean `μ` across your test queries + small 50-item candidate set leaks test distribution statistics. Always fit `μ` strictly on a fixed background corpus!

---

## 🧠 Quick Quiz

You take a pretrained 8B LLM (`V = 128,256`, `d_model = 4,096`, untied `E_in` and `W_out`, existing embedding row standard deviation `= 0.018`) to Supervised Fine-Tuning (SFT) for an agentic workflow.

You add 4 new special tokens (`<|thought|>`, `<|/thought|>`, `<|call|>`, `<|result|>`) by resizing `E_in` and `W_out` to `128,260` using your library's default initializer (`Normal(0, 1.0)`). On step 1 of SFT, cross-entropy loss explodes to `42.8`, gradients overflow into `NaN`, and even after lowering the learning rate `10×`, the model babbles `<|thought|><|thought|>` randomly on normal prompts.

What happened mechanically in `d_model = 4,096` geometry, and what is the exact pro procedure to add new tokens cleanly?

<details>
<summary>Answer</summary>

**Two geometric mismatches exploded simultaneously:**

1. **55× Norm Explosion (`std = 1.0` vs `std = 0.018`)**: Across `d = 4,096` dimensions, an existing pretrained row (`std = 0.018`) has expected L2 length `sqrt(4,096) × 0.018 = 64 × 0.018 ≈ 1.15`. A freshly added row drawn from `Normal(0, 1.0)` has expected L2 length `64 × 1.0 = 64.0` — **55× longer**!
2. **Logit & Residual Catastrophe**:
   - On the **output side (`h · W_out^T`)**, dot-producting any normal hidden vector `h` against a `64.0`-norm column produces wild logits (`±40+` instead of `±5`), causing the model to either assign `99.9999%` probability to `<|thought|>` on unrelated tokens (babbling) or suffer `40+` nat cross-entropy loss spikes that blow up gradients!
   - On the **input side (`E_in`)**, feeding a `64.0`-norm vector into Layer 0 overwhelms early residual-stream norms.
   - Furthermore, resizing `128,256 → 128,260` broke **64-alignment** (`128,260 / 64 = 2004.0625`), falling off the fast Tensor Core GEMM path!

**The Pro Fix**:
1. **Use pre-allocated spare slots** if available (most modern `128,256` tokenizers already include `50–256` reserved `<|reserved_special_token_k|>` IDs!) — or if resizing, pad `V` up to the next multiple of `64` (`128,320`).
2. **Mean Initialization**: Initialize each new token's `E_in` and `W_out` row to the **empirical mean vector of all `128,256` existing rows** (or the mean of its constituent semantic tokens, e.g., average of `"thought"` in `E_in` and `W_out`), matching the exact `~1.15` L2 norm and anisotropic cone center so step-1 loss starts smoothly!

</details>
