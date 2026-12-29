---
title: "10 — The Transformer Architecture"
description: "How attention, feed-forward networks, residual highways, and vocabulary projections wire together into an LLM: encoder vs decoder stacks, exact parameter & FLOPs math, and why decoder-only GPT won."
section: "Transformers"
tags: ["transformer", "encoder", "decoder", "residuals", "gpt"]
---

# 10 — The Transformer Architecture

💡 **In plain English**: A transformer is a conveyor belt of residual stream vectors (B × T × C). Two alternating sublayers add onto it: Attention (looks sideways across tokens to mix context) and FFN (looks vertically within one token to transform features). 70% of parameters live in the FFN. The residual highway keeps gradients from dying across 80+ layers.

In [Attention from First Principles](/llm/09-attention-from-first-principles), we built a differentiable retrieval engine that lets any token pull relevant information from past tokens. Left on its own, however, a single attention layer is surprisingly weak: it can only output a *weighted average* of existing value vectors, and stacking raw attention layers thirty deep without a bypass highway scrambles gradients before step 100.

**The Transformer** (introduced in 2017 and refined into modern architectures like Llama, Qwen, DeepSeek, and Gemma) is the master blueprint that turns attention into a scalable thinking machine. Its secret is remarkably clean: create a shared **residual highway** of fixed width from bottom to top, and alternate two specialized operations along that highway dozens of times:
1. **Attention ("Communication" across tokens)** — gathers context from other positions in the sequence.
2. **Feed-Forward Network ("Computation" within each token)** — processes that gathered context non-linearly and retrieves factual knowledge stored in weights.

When you understand how this blueprint scales, you can glance at any frontier model release card (`d_model = 4096`, `L = 32`, `vocab = 128,256`), calculate its exact billion-parameter count and VRAM footprint on the back of a napkin, and know immediately where its compute bottlenecks live.

::request-flow{steps="Input vectors/Causal attention/Feed-forward/Vocabulary head" actions="Mix,Refine,Project" notes="Convert each token ID into a dense vector of width d_model. That sequence of vectors initializes the shared residual highway.|Each token reads from visible earlier tokens via causal attention and adds its context update directly back onto the residual highway.|An independent MLP processes each token vector in parallel, unlocking non-linear reasoning and factual associations, and adds its delta back.|Normalize the final top-layer vectors and project to vocabulary logits to predict probabilities for the very next token."}
::

::scale-bars{title="Serving memory per request: 8B weights vs KV cache" bars="Llama 3-8B weights BF16,100,16 GB|KV cache 4K context MHA,12.5,2 GiB|KV cache 128K context MHA,100,64 GiB - 4x over ceiling|KV cache 128K context GQA-8,100,16 GiB - 4x smaller"}
::

**Design experiment** · Double the context length below while keeping width and depth fixed: watch KV cache memory climb while model parameter count stays completely unchanged. Then reset context and double model width (`d_model`)—notice how parameter count explodes quadratically!

::model-lab
::

## Quick Thought Experiment

Suppose you design an 8-billion-parameter decoder-only LLM with context window `4,096`, and six months later you extend its context window to `131,072` (`128K` tokens—a **32× increase**) using Rotary Position Embeddings (RoPE).

By how many billions of parameters does the model's weight file grow when moving from `4K` context to `128K` context—and what *actually* explodes in GPU memory instead?

<details>
<summary>Check your reasoning</summary>

1. **Model Parameter Growth: Zero (`0` parameters)!** Neither attention projections (`W_q`, `W_k`, `W_v`, `W_o`) nor Feed-Forward matrices (`W_gate`, `W_up`, `W_down`) have dimensions that depend on sequence length `T`. Every weight matrix operates across the feature width `d_model`, reusing the exact same weights at token position `5` and token position `130,000`. (Only legacy models with a learned absolute position lookup table grew slightly with context length; modern RoPE models add zero weights.)
2. **What Explodes Instead**: During training, **attention FLOPs** scale quadratically (`32² = 1,024×` more attention dot products!) and activation memory scales linearly (`32×` with FlashAttention). During serving, the **KV Cache** scales linearly (`32×` larger in VRAM), quickly exceeding the size of the 8B model weights themselves!

</details>

---

## 1. The Intuitive Mental Model: A Conveyor Belt with Specialist Workstations

Beginners often picture a 32-layer neural network as an assembly line where Layer 1 transforms raw material `X` into totally new product `Y`, Layer 2 turns `Y` into `Z`, and Layer 1 completely disappears.

A Transformer works differently. Picture a **conveyor belt** (the **residual stream**) carrying one tray per token, where every tray holds a fixed list of numbers—say, `4,096` numbers (`d_model = 4096`).

1. **At the entrance (Embedding Table)**: Token ID `9906` (`"Paris"`) steps onto the belt and receives its initial `4,096`-number tray from a lookup table.
2. **At Workstation 1A (Attention)**: The workstation reads a normalized copy of all trays on the belt, realizes `"Paris"` follows `"capital of"`, computes a `4,096`-number adjustment vector (`delta`), and **adds** (`+`) that adjustment onto the `"Paris"` tray. If a workstation has nothing useful to say, it outputs zeros and the tray glides past completely unharmed!
3. **At Workstation 1B (Feed-Forward Network)**: Looking *only* at the updated `"Paris"` tray in isolation (zero communication with neighbor trays!), this workstation recognizes the combined pattern `"Paris + capital context"` and **adds** (`+`) associated attributes (`"France"`, `"Europe"`, `"French language"`) onto the tray.
4. **Repeat 32 to 80 times**: Early layers resolve local grammar, subword gluing, and pronoun links; middle layers assemble multi-hop concepts and world knowledge; late layers format the exact next-token prediction.
5. **At the exit (Final Norm + LM Head)**: A final normalization stabilizes the scale of the tray, and a vocabulary projection matrix scores all `128,256` possible next tokens in the dictionary.

Because every single workstation **adds** back onto the `4,096`-wide belt (`output = x + sublayer(norm(x))`), two magic properties emerge:
- **Shape Invariance**: Every block has identical input and output dimensions (`Batch × Sequence_Length × d_model`).
- **The Gradient Expressway**: During backpropagation, derivatives flow straight down the `+` signs from Layer 80 to Layer 1 unimpeded, preventing the vanishing gradient death that killed deep RNNs.

### How Specialization Emerges Across Layers (`Layer 1` → `Layer 32`)
What happens if you probe the residual conveyor belt at different depths of a trained 32-layer 8B LLM while it reads *"The surgeon told the nurse that she needed rest after her 14-hour operation"*?

| Depth Zone | Typical Layers (in 32L Model) | Dominant Attention & FFN Behavior | What Breaks If You Prune These Layers? |
| :--- | :--- | :--- | :--- |
| **1. Lexical & Local Syntax** | **Layers `1 – 6`** | Glues subword pieces together (`[surg]` + `[eon]`), tags parts of speech, resolves adjacent punctuation and local brackets. | Complete collapse! Corrupting Layer 1 feeds garbage vectors into all 31 downstream workstations. |
| **2. Entity & Coreference Routing** | **Layers `7 – 16`** | Induction heads and coreference heads link *"she / her"* back to *"surgeon"* (via *"14-hour operation"* clue) across clauses. | Loses multi-sentence tracking, variable bindings in code, and pronoun disambiguation. |
| **3. Factual & Reasoning Synthesis** | **Layers `17 – 27`** | Heavy FFN associative memory firing: retrieves domain facts, executes multi-step deduction, maps cross-lingual concepts. | Grammar stays fluent, **but** factual recall drops and complex reasoning degrades into confident clichés! |
| **4. Output Formatting & Calibration** | **Layers `28 – 32`** | Sharpens next-token probability mass into the exact target subword spelling, casing, JSON syntax, and calibrated confidence. | Surprisingly resilient to pruning 1–2 late layers, though formatting precision and rare-token spelling suffer. |

---

## 2. How Today's Architectures Differ: Encoder, Encoder-Decoder, and Decoder-Only

The original 2017 *"Attention Is All You Need"* paper was built for English-to-German translation and contained **two** separate stacks (an Encoder and a Decoder). Since then, the ecosystem split into three distinct blueprints—and one clear winner for general AI:

| Architecture Family | How It Works & What It Sees | Memory / Serving Tradeoff | When Pros Use It Today | Failure Mode if Misused |
| :--- | :--- | :--- | :--- | :--- |
| **Encoder-Only (BERT, RoBERTa, ModernBERT, BGE)** | **Bidirectional** self-attention (`T × T` unmasked). Every token sees both past and future words simultaneously. | Fast single-pass forward pass over full text; **cannot** generate open-ended text token-by-token with a KV cache. | Vector search embeddings (RAG), rerankers, ultra-fast classification, PII/NER extraction at high RPS. | Useless for chat or autoregressive generation because predicting token `t` while seeing token `t+1` leaks the answer. |
| **Encoder-Decoder (Original 2017, T5, Whisper, Bart)** | Bidirectional Encoder digests full input first; causal Decoder generates output while running **cross-attention** over encoder memory. | Two separate weight stacks + two caches (encoder KV memory + growing decoder KV cache); lower parameter utilization on text-only prompts. | Cross-modal transformations where input and output have totally different clocks/modalities (e.g., **Whisper** audio spectrograms → text). | Awkward for multi-turn chat: every new user turn forces re-encoding the entire conversation history through the encoder! |
| **Decoder-Only (GPT, Llama, Qwen, Claude, DeepSeek)** | Single **causal** self-attention stack (`j ≤ i`). Prompt and response share one unified token stream. | **Simplest & fastest to scale**: 100% of parameters active on every token; seamless multi-turn prefix KV caching. | **99% of modern LLMs** (chat, coding, reasoning, agents, vision-language adapters). | Weak for dense single-vector sentence embeddings unless pooled carefully or fine-tuned with bidirectional masks because token 1 never saw token 50. |

### Why Decoder-Only Won the Frontier
Beginners often ask: *"Wait—doesn't a bidirectional encoder understand a user's prompt better because token 1 can see token 500?"*
In a 32-layer causal decoder, **Token 500 already sees Tokens 1 through 500 across all 32 layers**! By the time the model finishes reading the prompt at Token 500 and predicts Token 501 (the start of the assistant's reply), it has integrated the entire prompt causally. Even better:
1. **Zero Wasted Pretraining Compute**: An encoder-decoder model like T5 masks out only ~15% of tokens and trains loss only on that 15%. A decoder-only GPT computes next-token prediction loss on **100% of tokens** in every pretraining document simultaneously!
2. **Multi-Turn KV Cache Reuse**: In a 10-turn chat conversation, a decoder-only server simply appends Turn 2's tokens onto Turn 1's cached Keys and Values in microseconds. An encoder-decoder would have to re-encode the entire growing history from scratch on every turn.

---

## 3. Worked Parameter Math: Counting an LLM Down to the Exact Million

A Staff LLM Architect never guesses why a model weighs 7B or 8B parameters. Let us trace the exact parameter count first on a **toy micro-model**, and then on a **real production 8B architecture (Llama-3-8B style)**.

### Case A: Classic Toy Block (`d_model = 8`, `n_heads = 2`, `4×` Standard FFN `d_ff = 32`)
Ignoring tiny norm vectors:
- **Attention Projections**: We need Query (`8 × 8`), Key (`8 × 8`), Value (`8 × 8`), and Output (`8 × 8`). Notice a crucial insight: **splitting width `8` into `2` heads of width `4` does NOT add parameters**! Two `8 × 4` head matrices stacked side by side equal one `8 × 8` matrix (`64` weights). Total Attention = `4 × d_model²` = `4 × 64` = **`256` parameters**.
- **Standard 2-Matrix FFN**: Up-projection (`8 × 32 = 256`) + Down-projection (`32 × 8 = 256`) = `8 × d_model²` = **`512` parameters**.
- **Total per classic block**: `256 + 512` = **`768` parameters** (`12 × d_model²`). Notice that **two-thirds (67%) of a classic transformer block lives in the FFN**, not in attention!

### Case B: Real Frontier 8B Model (Llama-3-8B Blueprint)
Modern LLMs tweak two numbers from the classic `12 × d_model²` rule: they shrink `K` and `V` projections via **Grouped-Query Attention (GQA)** (covered in [Multi-Head Attention, Masks, and KV Cache](/llm/11-multi-head-attention-masks-and-kv-cache)), and they use a **3-matrix SwiGLU FFN** (covered in [Transformer Blocks: Norms, Residuals, FFNs](/llm/13-transformer-blocks-norms-residuals-ffns)). Let us count the exact specs:
- Hidden width `d_model` = **`4,096`**
- Depth `L` = **`32` layers**
- Query heads = **`32`** (`d_head = 128`), Key/Value heads = **`8`** (`8 × 128 = 1,024` KV width)
- SwiGLU intermediate FFN width `d_ff` = **`14,336`** (`3.5 × d_model`)
- Vocabulary size `V` = **`128,256` tokens** (untied input & output embeddings)

| Component | Exact Matrix Dimensions | Parameters per Layer | Across All 32 Layers | Share of Model |
| :--- | :--- | :--- | :--- | :--- |
| **Query + Output (`W_q`, `W_o`)** | `2 × (4,096 × 4,096)` | `33,554,432` | `1.074 Billion` | 13.4% |
| **GQA Key + Value (`W_k`, `W_v`)** | `2 × (4,096 × 1,024)` | `8,388,608` | `0.268 Billion` | 3.3% |
| **SwiGLU FFN (`W_gate`, `W_up`, `W_down`)** | `3 × (4,096 × 14,336)` | `176,160,768` | `5.637 Billion` | **70.2%** |
| **RMSNorm Scales (`2` per layer + `1` final)** | `4,096` per norm | `8,192` | `0.0003 Billion` | < 0.01% |
| **Token Embedding Table (Input)** | `128,256 × 4,096` | — | `0.525 Billion` | 6.5% |
| **LM Head Unembedding (Output)** | `4,096 × 128,256` | — | `0.525 Billion` | 6.5% |
| **Grand Total** | — | **`218.1M` / layer** | **`8.030 Billion`** | **100%** |

Look at that breakdown—three immediate pro takeaways jump off the page:
1. **70.2% of an 8B LLM's parameters sit inside the FFN matrices**, while only **16.7%** sit in Attention! When people say *"Transformers are mostly giant MLPs stitched together by slim attention routers"*, that is mathematically literal.
2. **Vocabulary Embeddings cost over 1.05 Billion parameters** (`13%` of the entire 8B model!) because modern multilingual/code tokenizers use `128K–256K` vocabularies. In smaller `1B` models (`d_model = 2048`), engineers often **tie** (share) the input embedding matrix and output LM head matrix to save `262M–525M` parameters!
3. **Serving vs Pretraining VRAM Reality Check (`16 GB` vs `96+ GB`)**:
   - In BF16 (`2` bytes per parameter), `8.03B` weights occupy **`16.06 GB` of GPU VRAM** to load for inference.
   - To **pretrain** that exact same `8.03B` model with mixed-precision AdamW, however, you need far more than `16 GB`:
     - **BF16 Weights**: `8.03B × 2 bytes` = **`16.06 GB`**
     - **BF16 Gradients**: `8.03B × 2 bytes` = **`16.06 GB`**
     - **FP32 Master Weights (`4` bytes) + FP32 Adam Momentum `m` (`4` bytes) + FP32 Adam Variance `v` (`4` bytes)**: `8.03B × 12 bytes` = **`96.36 GB`**!
     - **Static Training State Total (Before Activations!)**: `16.06 + 16.06 + 96.36` = **`128.48 GB` of VRAM** (`16 bytes per parameter`!), which already exceeds a single 80GB H100 GPU and explains why pretraining shards optimizer states across GPUs via ZeRO / FSDP (covered in [Mixed Precision, Accumulation, and Checkpointing](/llm/19-mixed-precision-accumulation-checkpointing)).

---

## 4. Training in Parallel vs Generating One Token at a Time

How does one static `8.03B` stack both train at massive throughput and chat interactively?

### Mode 1: Parallel Teacher-Forced Pretraining (One Forward Pass = `T` Predictions)
Suppose we feed a 4-token training sequence: `[BOS, Paris, is, warm]`.
We slice off the last token to form **Inputs**: `[BOS, Paris, is]`, and slice off the first token to form **Targets** shifted left by one step: `[Paris, is, warm]`.

In **one single parallel forward pass**, all 3 input positions travel up the 32 layers simultaneously (protected from peeking right by the causal mask) and emerge at the top as 3 vocabulary logit vectors:
- Output row 1 (above `BOS`) is scored via cross-entropy loss against target **`Paris`**.
- Output row 2 (above `Paris`) is scored simultaneously against target **`is`**.
- Output row 3 (above `is`) is scored simultaneously against target **`warm`**.

Every single row of a `4,096`-token training chunk gives us a supervised training signal! Never make the rookie mistake of running a `for` loop over token positions during training.

### Mode 2: Autoregressive Generation (Repeated Next-Token Loop)
At inference time, we do not have the targets yet—we are inventing them!
1. Feed the user's prompt (`[BOS, The, capital, of, France, is]`). All 6 rows travel up the stack, populating the KV cache, and we read **only the final top row** (position 6) to sample the highest-probability next token: **`Paris`**.
2. Append `Paris` to the sequence, run step 7 to predict **`.`**, and repeat until the model emits its End-of-Sequence (`<EOS>`) token or hits the max token budget.

Compare the two execution modes side by side so you never confuse training throughput with serving latency:

| Execution Property | Parallel Teacher-Forced Training | Autoregressive Inference Decode |
| :--- | :--- | :--- |
| **Input Sequence Length** | Full chunk `T` at once (e.g., `4,096` or `8,192` tokens) | `T_prompt` during Prefill, then **`1` token per step** |
| **Predictions Used per Pass** | **All `T` output positions** (`4,096` loss signals at once!) | **Only the `1` final output position** |
| **KV Cache Active?** | **No** (would waste VRAM; gradients need layer activations) | **Yes** (essential so past `K` and `V` aren't recomputed) |
| **Hardware Bottleneck** | **Compute-Bound** (`~50%–65%` GPU Model FLOPs Utilization) | **Memory-Bandwidth-Bound** (streaming `16–140 GB` weights per token) |
| **What If Causal Mask Missing?** | Cheats by reading target `t+1`; loss drops to `~0.00`! | Crashes quality completely because future tokens don't exist. |

---

## 5. Depth vs Width & Where Compute Scaling Shifts

When scaling a model or extending its sequence length, two different cost curves compete for your GPU budget:

| Workload Dimension | Parameter Cost | Compute FLOPs per Token | When It Dominates Your GPU Bill |
| :--- | :--- | :--- | :--- |
| **Linear Projections & FFNs** | `O(L × d_model²)` | `~2 × N_params` FLOPs per token (`~16 GFLOPs/token` for 8B) | **Short-to-medium contexts (`T ≤ 8,192`)**: Matrix multiplications over `8B` weights take >85% of total compute time. |
| **Self-Attention Dot Products** | `0` extra weights for `T` | `O(L × T × d_model)` per new token (`O(L × T² × d_model)` for full sequence) | **Long contexts (`T ≥ 32,768–128,000+`)**: Quadratic `T²` cross-token comparisons overtake FFN matmuls and dominate prefill latency! |

What about **Depth (`L`) vs Width (`d_model`)** for a fixed parameter budget (say, `8B` parameters)?
- Making a model **wider and shallower** (e.g., `16` layers at width `5,792`) increases parallelism inside each GPU matmul, cutting per-token latency, **but** harms multi-hop compositional reasoning (a model needs sequential depth hops to chain *"A implies B, B implies C, therefore A implies C"*).
- Making a model **deeper and narrower** (e.g., `64` layers at width `2,880`) improves compositional depth per parameter (a trick favored in mobile/edge SLMs like Gemma and MobileLLM), **but** adds sequential kernel launches that cannot run in parallel, slowing down wall-clock token generation. Most frontier models settle around an **aspect ratio (`d_model / L`) between `64` and `128`** (e.g., `4096 / 32 = 128` for 8B; `8192 / 80 = 102.4` for 70B).

### Comparing Real Model Dimensions Across Scales
To see how width, depth, heads, and FFN multipliers scale cleanly from tiny 1B edge models up to 405B frontier dense flagships, compare four real production blueprints:

| Model Tier | Layers (`L`) | Hidden Width (`d_model`) | Query / KV Heads | Head Dim (`d_head`) | SwiGLU Width (`d_ff`) | Aspect Ratio (`d_model / L`) | BF16 Weight VRAM |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| **1B Edge SLM (Llama-3.2-1B)** | `16` | `2,048` | `32` Q / `8` KV | `64` | `8,192` (`4.0×`) | `128.0` | `~2.5 GB` *(tied embed)* |
| **8B Workhorse (Llama-3.1-8B)** | `32` | `4,096` | `32` Q / `8` KV | `128` | `14,336` (`3.5×`) | `128.0` | `~16.1 GB` |
| **70B Heavyweight (Llama-3.1-70B)** | `80` | `8,192` | `64` Q / `8` KV | `128` | `28,672` (`3.5×`) | `102.4` | `~141.0 GB` |
| **405B Dense Peak (Llama-3.1-405B)** | `126` | `16,384` | `128` Q / `8` KV | `128` | `53,248` (`3.25×`) | `130.0` | `~810.0 GB` |

Notice two striking architectural invariants across a **400× jump in parameter count**:
1. **`d_head` stays locked at `128`** from 8B all the way to 405B! As `d_model` doubles from `4,096 → 8,192 → 16,384`, architects double the *number of query heads* (`32 → 64 → 128`) rather than widening individual heads past `128` (or `256`), because FlashAttention SRAM tiling and RoPE frequency spectra hit peak hardware efficiency at `d_head = 128`.
2. **KV Heads stay locked at `8` (`n_kv = 8`)** even at `405B` (`16:1` GQA compression!), keeping KV cache size manageable across an 8-GPU Tensor Parallel node!

---

## 💡 Tips & Tricks

- **The `6 × N × D` Training FLOPs Rule**: Every dense decoder-only transformer requires roughly **`2 × N` FLOPs per token** for a forward pass and **`4 × N` FLOPs per token** for the backward pass—totaling **`6 × N × D` FLOPs** to pretrain an `N`-parameter model on `D` tokens! For our `8B` model on `15 Trillion` tokens (Llama-3-8B scale), that is `6 × (8 × 10^9) × (1.5 × 10^13)` = **`7.2 × 10^23` FLOPs** right on a napkin.
- **Weight Tying Decision**: Tie (share) input embeddings and the output LM head in small models (`≤ 3B` parameters) where `128K × 2048` eats `25%+` of your total parameter budget. Untie them at `7B+` scale: separating "how input subwords are represented" from "how output next-token logits are scored" consistently improves validation perplexity by `0.03–0.05` when parameter budget allows.
- **Pad Vocabulary to Multiples of `64` or `128`**: Notice Llama-3's vocabulary is `128,256` (`128,256 / 256 = 501.0` exact!) and Karpathy famously padded GPT-2's `50,257` vocab up to `50,304`. GPU Tensor Cores run drastically faster when matrix dimensions divide cleanly by `64` or `128`—padding 47 unused dummy rows onto the embedding table costs microscopic memory and speeds up the massive LM-head matmul by 10–25%!
- **Monitor Residual Stream RMS Across Depth**: Log the root-mean-square magnitude of the residual stream after Layer 1, Layer 16, and Layer 32. Healthy Pre-Norm growth scales smoothly as `√L`; sudden `100×` jumps at a single layer diagnose broken output projection initialization immediately.
- **Target Shift Audit**: Always verify that input position `t` predicts target position `t + 1` on a 5-token sentence before launching pretraining.

---

## ⚠️ Edge Cases & Gotchas

- **Off-by-One Target Alignment (The Identity Copy Bug)**: If you accidentally align `inputs = tokens[0..T]` with `targets = tokens[0..T]` instead of shifting targets left by one (`targets = tokens[1..T+1]`), Layer 1 simply copies each input token straight down the residual highway to the LM head! Training loss plunges to `0.0001` in 50 steps, and at inference time the model just repeats the last word of your prompt forever: *"Hello world world world world..."*
- **Leftover Cross-Attention Bloat**: Teams adapting encoder-decoder boilerplate for a decoder-only model sometimes leave cross-attention sublayers wired in (attending to dummy zeros or self). That inflates parameters and latency by ~25% while destabilizing optimization.
- **Tied Embeddings Without Scaling Awareness**: When sharing the same matrix `W_embed` for both input lookup and final dot-product logits (`h · W_embed^T`), standard initialization (`std = 0.02`) makes initial embeddings very small while `4,096`-wide dot products at the top have large variance (`4096 × 0.02² ≈ 1.64`), creating wildly overconfident random logits at step 0 unless final norms and learning rates are tuned together.
- **Computing Vocabulary Logits on Unused Prompt Rows at Inference**: During inference prefill on a `10,000`-token prompt, you only need the next-token prediction at position **`10,000`**! Running the final `10,000 × 128,256` LM-head projection across all `10,000` prompt tokens wastes **5+ GB of transient FP32/BF16 logit memory** and huge matmul latency. Slice the top hidden state to the last token *before* multiplying by the LM head!
- **Loss Leakage on Padding Tokens**: Even if attention masks prevent real tokens from reading `<PAD>` keys, the FFN and LM head still emit logits on padded positions at the end of shorter sequences in a batch. Always ignore `<PAD>` target IDs (commonly marked `-100`) when averaging cross-entropy loss, or your model spends 30% of its capacity learning to predict padding!

---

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
