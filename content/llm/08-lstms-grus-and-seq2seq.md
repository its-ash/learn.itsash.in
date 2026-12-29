---
title: "08 — Gated Memory (LSTMs, GRUs) and the Seq2Seq Bottleneck"
description: "How additive memory highways and learned gates solved local gradient decay, why single-vector Seq2Seq collapsed on long inputs, and how document packing and causal boundaries carry straight into modern LLMs."
section: "Sequence Models"
tags: ["lstm", "gru", "seq2seq", "teacher-forcing", "exposure-bias"]
---

# 08 — Gated Memory (LSTMs, GRUs) and the Seq2Seq Bottleneck

💡 **In plain English**: LSTM splits memory into two tracks: a "vault" (c_t, additive, survives across steps via a forget-gate highway) and a "scratchpad" (h_t, exposed working state). Forget-gate bias should start at +1 or +2 so training begins with the conveyor belt open. Seq2Seq's fix — attention — turned out to be so powerful that it replaced the whole RNN stack.

In [07 — Recurrent Networks and Backpropagation Through Time](/llm/07-recurrent-networks-and-bptt), we watched a vanilla RNN lose `98.6%` of its backward gradient in just 3 tokens because every single step multiplied the entire memory vector by `W_hh` and crushed it through `tanh`.

How do you build a neural network where signals and gradients can travel hundreds of steps without exponentially decaying? In 1997, Hochreiter and Schmidhuber introduced an architectural principle so fundamental that **every frontier LLM built today relies on its direct descendants**: **replace destructive multiplicative overwrites with an additive memory highway controlled by learned gates**.

In this final pre-Transformer chapter, you will see how **LSTMs** and **GRUs** turned vanishing products into controllable additive paths, how **Sequence-to-Sequence (Seq2Seq)** encoder-decoders tried to translate entire documents through a single bottleneck vector, and why **attention** ([09 — Attention from First Principles](/llm/09-attention-from-first-principles)) was originally invented *not* as a standalone architecture, but as an emergency rescue cable for Seq2Seq decoders! Along the way, you will master three operational rules — **bidirectional vs causal leakage**, **exposure bias**, and **packed-sequence boundary resets** — that cause real bugs in modern LLM training pipelines every week.

::request-flow{steps="Source Sequence/Gated Memory Highway/Bottleneck Bridge/Causal Target Decoder" actions="Gate,Compress,Decode" notes="Read input tokens while learned sigmoid gates in (0, 1) decide whether to protect old memory or write new facts.|An additive cell state c_t = f_t * c_{t-1} + i_t * candidate lets kept facts cruise forward and gradients cruise backward.|Classic Seq2Seq squeezes the entire input document—whether 10 words or 500 words—into one final encoder state vector h_T.|The decoder generates output tokens causally one by one, suffering information loss whenever early source details vanished from h_T."}
::

::mask-matrix{title="Gate settings: memory kept vs wiped after 50 filler tokens" columns="0.02 close gate, 0.50 zero bias, 0.85 plain RNN, 0.995 open gate" rows="Forward signal,bad;instant quote close,bad;0.50^50 ~ 0 zero-bias trap,bad;0.85^50 = 0.03%,good;0.995^50 = 0.78|Backward gradient,bad;wipes with the memory,bad;identical collapse,bad;identical collapse,good;0.78 survives too"}
::

## Quick Thought Experiment

Compare how an important numeric fact (`c_0 = +4.0`, say tracking `"plural subject"` from token 1) survives `50` intervening descriptive tokens in two architectures:
- **Vanilla RNN**: Multiplies by `0.85` per step (`h_t = 0.85 × h_{t-1}`).
- **Gated Highway (LSTM Cell)**: Updates additively (`c_t = f_t × c_{t-1} + i_t × candidate_t`), where on irrelevant filler words the network learns to set its **forget gate** `f_t = 0.995` and its **input gate** `i_t = 0.0` (keep old memory, write nothing new).

1. After `50` filler tokens, how much of `+4.0` survives in the Vanilla RNN versus the LSTM cell highway?
2. What happens to a fresh LSTM at step 0 of training if an engineer carelessly initializes all gate biases to `0.0` (`sigmoid(0.0) = 0.50`)?

<details>
<summary>Check your reasoning</summary>

1. **Multiplicative Wipeout vs Additive Conveyor Belt**:
   - In the Vanilla RNN, `4.0 × (0.85^50) = 4.0 × 0.000296 ≈ +0.0012` — the plural-subject signal is obliterated (`99.97%` lost).
   - In the LSTM additive cell with `f_t = 0.995` and `i_t = 0.0`, `4.0 × (0.995^50) = 4.0 × 0.778 = +3.11` — **`77.8%` of both the forward signal AND the backward gradient (`0.995^50`) arrives intact 50 tokens later!**
2. **The `0.50^50` Zero-Bias Trap**: If the forget-gate bias starts at `0.0`, then at step 0 of training `f_t ≈ sigmoid(0.0) = 0.50`. Across `50` tokens, `0.50^50 ≈ 8.9 × 10^-16` — the freshly initialized LSTM wipes half its memory at every single token, behaving just like a vanishing RNN before it ever gets a gradient teaching it to open the forget gate! That is why pros always initialize forget-gate biases to **`+1.0` or `+2.0`** (`sigmoid(+2.0) ≈ 0.88`) so training begins with the memory conveyor belt turned ON.

</details>

---

## 1. How Gated Memory Works: LSTM Conveyor Belts, GRUs, and Modern LLM Echoes

Think of an **LSTM (Long Short-Term Memory)** cell as splitting memory into two distinct tracks:
1. **The Vault / Conveyor Belt (`c_t`, Cell State)**: An uninterrupted **additive highway** running straight from token `1` to token `T` with **no `tanh` squashing along the main trunk**.
2. **The Public Scratchpad (`h_t`, Hidden State)**: The exposed working summary handed to the output classifier and the next step's gate controllers.

At each token `t`, three **sigmoid gates** (producing smooth control dials between `0.0` = completely closed and `1.0` = completely open) inspect `[h_{t-1}, x_t]` alongside one candidate proposal `g_t` (in `[-1, +1]`):
- **Forget Gate (`f_t`)**: *What fraction of the existing conveyor-belt memory `c_{t-1}` should keep riding forward?*
- **Input Gate (`i_t`)**: *What fraction of the newly proposed fact `g_t` deserves to be written onto the conveyor belt?*
- **Vault Update (Additive!)**: `c_t = (f_t × c_{t-1}) + (i_t × g_t)`
- **Output Gate (`o_t`)**: *Which parts of the vault are relevant right now (`h_t = o_t × tanh(c_t)`) without erasing the vault contents needed 40 tokens later?*

### Concrete Numerical Walkthrough: Holding a Quote Open Across Distractors

Trace a single scalar memory slot tracking `"inside_quoted_string"` as the model reads `[ " ]` → `[ hello ]` → `[ " ]`:

| Token `x_t` | Prior Vault `c_{t-1}` | Forget `f_t` | Input `i_t` | Candidate `g_t` | New Vault `c_t = f_t·c_{t-1} + i_t·g_t` | Output `o_t` | Exposed `h_t = o_t·tanh(c_t)` |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| **`"`** *(open)* | `0.00` | `0.10` | **`0.98`** | **`+1.00`** | `(0.10×0) + (0.98×1.0) = +0.98` | `0.20` | `+0.15` *(stored quietly in vault)* |
| **`hello`** *(filler)* | `+0.98` | **`0.99`** | **`0.01`** | `-0.60` | `(0.99×0.98) + (0.01×-0.6) = +0.964` | `0.85` | `+0.63` *(quote flag preserved!)* |
| **`"`** *(close)* | `+0.964` | **`0.02`** | `0.05` | `0.00` | `(0.02×0.964) + 0 = +0.019` *(reset!)* | `0.90` | `+0.017` *(quote cleanly closed!)* |

Notice what **Output Gate `o_t = 0.20`** did at step 1: the cell locked `+0.98` safely into `c_1` while keeping `h_1` quiet (`+0.15`) until downstream tokens actually needed to know a quote was open — and at step 3, setting `f_3 = 0.02` instantaneously cleared the flag!

### GRU (Gated Recurrent Unit) & The Direct Link to Modern Transformers

Cho et al. simplified the 4-projection LSTM into the **3-projection GRU**, eliminating the separate `c_t` tensor and coupling forgetting directly to writing via a single **Update Gate `z_t`**:
`h_t = (1 - z_t) × h_{t-1} + z_t × candidate_t`

- **Beware the Inverted Zero Convention**: In an LSTM, `f_t = 0` **wipes** old memory (`c_t = 0 × c_{t-1} + ...`). In a GRU update formula above, `z_t = 0` **copies** old memory (`h_t = 1 × h_{t-1} + 0`)! Confusing the two when inspecting gate logs or initializing biases flips keep-memory into wipe-memory.
- **Where Gated Additive Highways Live in Today's Frontier LLMs**:
  1. **Transformer Residual Stream (`x_{l+1} = x_l + Block(x_l)`)**: What happens if you permanently lock an LSTM's forget gate across *depth* to `f = 1.0`? You get the **Residual Connection** (`c_new = 1.0 × c_old + update`) — an unconditional `1.0` gradient superhighway across 80–120 Transformer layers!
  2. **SwiGLU Gated MLPs & Modern Linear RNNs (`Mamba-2`, `RWKV-7`, `xLSTM`, `Gated DeltaNet`)**: Modern Transformer feed-forward blocks use multiplicative gating (**SwiGLU**, Chapter 10), and 2025–2026 hybrid SSMs bring data-dependent forget/decay gates (`α_t ∈ (0,1)`) right back onto parallel matrix states!

---

## 2. Seq2Seq and the Fixed-Vector Bottleneck (Why Attention Was Born)

Suppose your input and output have different lengths and word orders — translating a 120-word German legal paragraph into an 85-word English paragraph, or summarizing a 2,000-token transcript into 3 bullet points. A single token-by-token RNN cannot emit 1 output per 1 input.

In 2014, Sutskever et al. introduced **Sequence-to-Sequence (Seq2Seq)**:
1. **The Encoder** reads all `T_in` source tokens (`x_1 ... x_{T_in}`), producing final vector `h_{T_in}` (say, `1,024` FP16 numbers = **`2 KB`**).
2. **The Bottleneck Bridge**: Every intermediate encoder state `h_1 ... h_{T_in - 1}` is **thrown away**! That single `2 KB` vector `h_{T_in}` is handed to the Decoder as its starting state `s_0`.
3. **The Causal Decoder** autoregressively generates `[<s>] → y_1 → y_2 ... → [</s>]`.

### Concrete Math: Measuring the Information Crush Across Sequence Lengths

Look at what squeezing an entire prompt into a single `d = 1,024` vector (`1,024` floats) demands as input length grows:

| Input Source Length | Fixed Bridge Vector Size | Floats Available Per Input Token | Empirical Translation / Recall Quality (BLEU / Exact Match) |
| :--- | :--- | :--- | :--- |
| **10 tokens** (`"Reset my Wi-Fi router please."`) | `1,024` floats | `102.4 floats / token` | Strong: names, tense, and intent fit comfortably. |
| **35 tokens** (1 long compound sentence) | `1,024` floats | `29.3 floats / token` | Degrading: early clauses and proper nouns blur or drop. |
| **200 tokens** (1 multi-sentence paragraph) | `1,024` floats | `5.1 floats / token` | Severe collapse: decoder hallucinates or forgets the first 120 tokens. |
| **4,000 tokens** (RAG document / code file) | `1,024` floats | **`0.25 floats / token`** | Impossible by information theory — lossless recall cannot fit! |

Researchers noticed something hilarious in 2014: simply **reversing the input word order** (`"cat black the"` instead of `"the black cat"`) boosted translation BLEU substantially! Why? Because reversing placed the first source word right next to the first decoded word across the `h_T` boundary, shortening the BPTT bridge from `2 × T` down to `2` steps for the opening words (while still stranding later words).

**The True Cure — Attention Preview ([Chapter 09](/llm/09-attention-from-first-principles))**: Bahdanau et al. (2014) asked the obvious question: *Why throw away encoder states `h_1 ... h_{T-1}`?* Keep **all `T_in` encoder vectors** in a searchable table (`T_in × d`), and at every decoding step let the decoder compute a dynamic dot-product search query over all `T_in` vectors to pull back exact names, dates, and clauses on demand! Three years later, Vaswani et al. (*Attention Is All You Need*, 2017) realized: if direct random-access lookup works so well between encoder and decoder, **throw out the slow sequential RNN recurrence entirely and use self-attention everywhere!**

---

## 3. Bidirectional vs Causal Boundaries & Exposure Bias

Seq2Seq crystallized two architectural laws that govern every modern LLM family (from BERT/RoBERTa encoders to T5 encoder-decoders to GPT/Llama causal decoders):

### Law 1: Bidirectional Reading vs Causal Generation (Never Leak the Future!)
- **Bidirectional Encoder**: Runs two passes over a *completed* input prompt — one left-to-right (`1 → T`) and one right-to-left (`T → 1`) — so token `5`'s representation knows about token `12` (`"bank"` knows `"river"` appears 7 words later). Completely legal when reading a finished user prompt or embedding a RAG chunk!
- **Causal Next-Token Decoder**: Must predict token `t + 1` using **only tokens `1 ... t`**.
- **The Catastrophic Leak**: If any backward-pass state or unmasked future token touches position `t` while predicting `t + 1`, token `t`'s representation *already contains the exact ground-truth answer `x_{t+1}`*! Training loss plummets to `0.002` within 500 steps, engineers celebrate a "breakthrough," and in live autoregressive serving (where future tokens do not exist yet!) the model outputs complete garbage.

### Law 2: Teacher Forcing vs Free-Running Exposure Bias
During SFT or pretraining, we compute all `T` target token losses simultaneously by feeding the **human ground-truth prefix** `[<s>, y_1*, y_2*, y_3*]` to predict `[y_1*, y_2*, y_3*, </s>]`.
- At live inference, if at step 2 the model slightly prefers `"puppy"` (`P = 0.48`) over `"dog"` (`P = 0.47`), step 3 now conditions on `"puppy"` — its own self-generated history.
- If a model was over-fit solely on rigid ground-truth prefixes without calibration or post-training RL/on-policy rollouts (which we cover in [24 — Supervised Fine-Tuning and Chat Templates](/llm/24-supervised-fine-tuning-and-chat-templates) and [26 — Alignment: RLHF, DPO, and GRPO](/llm/26-alignment-rlhf-dpo-grpo)), one minor slip pushes the state off the narrow training manifold into compounding hallucinations or repetition spirals.

### How Sequence-to-Sequence & Autoregressive Topologies Differ Today

| Topology | How Context & Generation Flow | Memory / Compute Profile | When Pros Use It Today | Failure Mode if Misused |
| :--- | :--- | :--- | :--- | :--- |
| **Single-Vector RNN Seq2Seq** | LSTM/GRU encodes `T_in` tokens into 1 vector `h_T`; LSTM/GRU decodes output serially | Tiny `O(1)` state, slow `O(T_in + T_out)` serial GPU steps | Obsolete for NLP; tiny edge embedded controllers | Complete amnesia on inputs longer than ~30–50 tokens |
| **Encoder-Decoder Transformer (`T5`, `BART`, `Whisper`)** | Bidirectional encoder over `T_in` input; causal decoder cross-attends to all `T_in` encoder states | Splits parameters `50/50` between encoder and decoder; fast when `T_in ≫ T_out` | **Speech-to-text (`Whisper`)**, dense multi-lingual NMT (`NLLB`), ultra-fast short classification/extraction | Splits model capacity across two weight sets instead of one unified generative backbone |
| **Decoder-Only Causal Transformer (`GPT`, `Llama`, `Claude`, `DeepSeek`)** | Single unified causal stack treats `[Prompt + Response]` as one next-token stream | 100% of parameters active on both reading and writing; prompt KV cache reusable via prefix caching! | **Universal standard for modern LLMs** (chat, coding, agents, reasoning) | Causal prompt encoding means early prompt tokens cannot see later prompt tokens until deeper layers attend across the prompt |
| **Bidirectional Encoder Only (`BERT`, `DeBERTa`, `BGE`, `ModernBERT`)** | Full bidirectional attention across all `T` tokens simultaneously; no autoregressive generation | Single forward pass (`1–5 ms`), zero autoregressive token loop | **RAG embeddings, cross-encoder rerankers, PII/safety classifiers, routing** | Cannot generate free-form text responses (masked prediction is not a valid chain-rule generator) |

---

## 4. Padding vs Sequence Packing: Where Silent Pretraining Bugs Hide

Real batches contain sequences of wildly varying lengths: Example A is `3,900` tokens while Example B is `120` tokens. How you batch them determines both GPU utilization and silent accuracy bugs:

### Strategy A: Right/Left Padding + Explicit Masking
If you pad a `[3,900, 120]` batch out to `T_max = 3,900` with `<pad>` tokens:
1. **3,780 wasted slots (`48%` wasted FLOPs!)** on Row B!
2. **The Last-Index Corruption Bug**: In any recurrent or pooled representation, reading the final column `H[:, 3899]` for Row B reads a hidden state that evolved across **`3,780` garbage `<pad>` updates** after token `119`! You must gather strictly at `lengths - 1` (`index 119` for Row B), and in causal LLM decoding/generation batches, **always LEFT-pad prompts** (`[<pad>, <pad>, Hi, !]`) so the final token of every prompt aligns cleanly at the right edge where generation begins!
3. **Loss Masking (`ignore_index = -100`)**: Cross-entropy targets on `<pad>` positions *must* be masked to `-100`. Otherwise, 50% of your model's gradient capacity goes toward predicting `"<pad> follows <pad>"`, artificially crashing training loss to `0.4` while wrecking real text quality!

### Strategy B: Modern Document Packing (Concatenating With Boundary Resets)
No frontier LLM pretrains with 50% padding waste today. Instead, pipelines **pack** documents back-to-back into dense `8,192`-token strips:
`[Doc 1 (900 toks) </s> | Doc 2 (3,100 toks) </s> | Doc 3 (4,192 toks)]`

- **GPU Win**: `99.9%+` real-token occupancy, zero wasted pad compute!
- **The Cross-Document Contamination Trap**: Without explicit boundary isolation at `</s>`:
  - In a **recurrent / Mamba / SSM layer**, failing to reset `h_t = 0` at position `901` leaks Doc 1's memory directly into Doc 2!
  - In a **Transformer**, using a standard lower-triangular causal mask lets Doc 2 attend back to Doc 1 (`position 905 → position 400`), teaching cross-document hallucinations and corrupting RoPE token positions (`pos 901` instead of `pos 0`)! Modern pipelines pass **cu_seqlens (cumulative sequence lengths)** to FlashAttention varlen kernels + reset position IDs to `0` at every `</s>` boundary.

### Concrete Walkthrough: Visualizing Padded Waste vs Unmasked Packing vs Isolated Varlen Packing

Suppose we have two short chat turns (`Chat A` = 3 tokens: `[Hi, !, </s>]`; `Chat B` = 2 tokens: `[Yo, </s>]`) and a sequence strip budget of `6` tokens:

| Batching Layout | Tensor Strip (`6` slots) | Position IDs Fed to Model | Target Loss Labels (`-100` = Ignored) | GPU Compute Efficiency | Contextual Integrity |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **1. Naive Right-Padded (`2 × 6` = 12 slots)** | Row 1: `[Hi, !, </s>, <pad>, <pad>, <pad>]` / Row 2: `[Yo, </s>, <pad>, <pad>, <pad>, <pad>]` | `0, 1, 2, 3, 4, 5` on each row | Row 1: `[!, </s>, -100, -100, -100, -100]` | **`41.7%` real tokens** (`7/12` slots wasted on `<pad>`!) | Clean isolation if pad masks applied properly |
| **2. Naive Concatenated Packing (BUGGY!)** | `[Hi, !, </s>, Yo, </s>, <pad>]` (`1 × 6` = 6 slots) | `0, 1, 2, 3, 4, 5` *(wrong for `Yo`!)* | `[!, </s>, Yo, </s>, -100, -100]` *(learns `</s> → Yo`!)* | `83.3%` real tokens (`2×` faster) | **BROKEN**: `Yo` reads `Hi !` state, starts at pos `3`, and learns to babble after `</s>`! |
| **3. Pro Isolated Varlen Packing (`cu_seqlens = [0, 3, 5]`)** | `[Hi, !, </s>, Yo, </s>, <pad>]` (`1 × 6` = 6 slots) | **`0, 1, 2, 0, 1, 0`** *(resets at `Yo`!)* | **`[!, </s>, -100, </s>, -100, -100]`** *(no cross-doc target!)* | **`83.3%` real tokens** (`99.9%` on 8k strips!) | **100% Exact**: Zero state bleed, exact pos `0`, zero post-EOS hallucination! |

---

## 5. Parameter & State Footprint: Vanilla RNN vs GRU vs LSTM vs Attention

Before moving to [09 — Attention from First Principles](/llm/09-attention-from-first-principles), compare how parameter counts and live state memory scale across gated cells for input width `d` and hidden width `d` (`[h_{t-1}, x_t]` has concatenated width `2d`):

| Layer Type (`d_in = d_hidden = d`) | Weight Matrices Inside Layer | Parameter Count Formula | Concrete Params (`d = 4,096`) | Per-Layer Live State Memory at `T = 32,768` (BF16, `B = 1`) |
| :--- | :--- | :--- | :--- | :--- |
| **Vanilla RNN Cell** | 1 gate (`W_xh`, `W_hh`) | `2 · d^2` | `33.6M` | **`8 KB`** (`1` vector `h_t` of `4,096` BF16 floats) |
| **GRU Cell** | 3 gates (`update z, reset r, cand`) | `6 · d^2` | `100.7M` (`3×` RNN) | **`8 KB`** (`1` vector `h_t` of `4,096` BF16 floats) |
| **LSTM Cell** | 4 gates (`input i, forget f, out o, cand g`) | `8 · d^2` | `134.2M` (`4×` RNN) | **`16 KB`** (`2` vectors `h_t` + `c_t` of `4,096` BF16 floats) |
| **Modern Linear SSM (`Mamba-2 / Gated DeltaNet`)** | Input/out projections + conv1d + matrix decay | `~6 · d^2` | `~100.7M` | **`~1–2 MB`** (`d × d_state` matrix highway, independent of `T`!) |
| **Multi-Head Self-Attention (`MHA`, Ch. 11)** | 4 projections (`W_Q, W_K, W_V, W_O`) | `4 · d^2` | `67.1M` | **`536.9 MB` KV Cache!** (`2 × 32,768 × 4,096 × 2B` — grows linearly with `T`!) |

Look at that final column (`8 KB` vs `1 MB` vs `536.9 MB` *per layer* — over `17 GB` across 32 layers for MHA!):
- Gated RNNs and LSTMs gave up far too much **state capacity** (`16 KB` cannot remember a 32,768-token codebase) and required slow serial time steps.
- Full Multi-Head Attention swings to the opposite extreme: **zero compression loss** (`536.9 MB` per layer stores every single token!), unlocking superhuman long-context recall at the cost of massive KV-cache VRAM — which modern architectures tame with **Grouped-Query Attention (GQA)**, **Multi-Head Latent Attention (MLA)**, and **Hybrid SSM-Attention stacks** in upcoming chapters!

---

## 6. Why Decoder-Only Beat Encoder-Decoder for General-Purpose LLMs

A newcomer looking at the Seq2Seq comparison table in Section 3 naturally asks: *If Encoder-Decoder Transformers (`T5`, `BART`) get full bidirectional reading on the user's prompt while Decoder-Only models (`GPT`, `Llama`, `Claude`, `DeepSeek`) read prompts causally left-to-right, why did almost the entire frontier LLM industry converge on **Decoder-Only**?*

Four practical systems and scaling realities tipped the crown to Decoder-Only:
1. **100% Unified Parameter Allocation**: In a `70B` Encoder-Decoder (`35B` Encoder + `35B` Decoder), every generated token in a long 4,000-token chain-of-thought reasoning trace only passes through the **`35B` Decoder weights** — half your model sits completely idle during generation! In a `70B` Decoder-Only LLM, **all `70B` parameters** participate in every single prompt token *and* every single generated reasoning token.
2. **Multi-Turn Prefix KV Caching**: In a 20-turn coding or chat session, Turn 1's `[Prompt_1 + Response_1]` simply becomes prefix context for Turn 2 (`[Prompt_1 + Response_1 + Prompt_2]`). A Decoder-Only LLM **reuses 100% of its cached KV states** from previous turns in `0 ms` without re-encoding anything! An Encoder-Decoder has to re-run its bidirectional encoder over the entire growing chat history on every single user turn because adding `Prompt_2` changes bidirectional representations of `Prompt_1`!
3. **Zero Pretraining Objective Gap**: Encoder-Decoders typically pretrained on synthetic span-corruption tasks (masking out 15% random text spans like `[X]`), requiring awkward adaptation to long free-form generation. Decoder-Only pretrains directly on raw next-token likelihood across 100% of tokens.
4. **Where Encoder-Decoders Still Win**: Cross-modal domain bridges where input and output live in completely different representation spaces and lengths — most notably **Audio/Speech-to-Text (`Whisper`)**, where `1,500` dense mel-spectrogram frames encode bidirectionally once, and a lightweight text decoder emits `40` subword tokens at blazing speed (explored further in [23 — Encoder and Decoder Families](/llm/23-encoder-decoder-families))!

### Road Ahead: Breaking the Sequential Chain Entirely

Take stock of how far our "Build an LLM" blueprint has progressed across Chapters 05 through 08:
1. **Chapter 05** established the universal objective (**chain-rule next-token negative log-likelihood and perplexity**), exposing why raw n-gram lookup tables explode combinatorially (`|V|^n`).
2. **Chapter 06** mapped discrete token IDs into **shared continuous vector geometry (`V × d_model`)**, enabling semantic generalization while introducing anisotropy, rare-token glitches, and vocabulary VRAM math.
3. **Chapter 07** connected sequences across arbitrary distances via **shared recurrent weights and BPTT**, revealing the twin curses of **exponential Jacobian decay** and **serial `O(T)` GPU starvation**.
4. **Chapter 08** proved that **additive memory highways (`c_t = f_t · c_{t-1} + ...`)** keep gradients alive across depth and time — yet squeezing an entire prompt or codebase into any fixed-width bottleneck vector (`h_T`) inevitably crushes verbatim details.

In [09 — Attention from First Principles](/llm/09-attention-from-first-principles) and [11 — Multi-Head Attention, Masks, and KV Cache](/llm/11-multi-head-attention-masks-and-kv-cache), we unlock the breakthrough that launched the modern LLM era: **keep every past token's vector addressable in parallel, and let every position dynamically query the entire history in a single hop!**

---

## 💡 Tips & Tricks

- **Positive Forget-Gate Bias Initialization (`+1.0` to `+2.0`)**: Whenever training an LSTM or decay-gated linear RNN (`Mamba`, `Gated DeltaNet`), initialize the forget/retention bias so retention starts between `0.80` and `0.99` across time scales — giving gradients an open runway from step 1.
- **Left-Pad for Batched Causal Generation, Pack for Training**: During training/SFT, use **varlen sequence packing** (`cu_seqlens` + reset position IDs) for near-100% GPU utilization without padding. During batched autoregressive inference without PagedAttention, **left-pad** prompts (`[<pad>, <pad>, Prompt]`) so all prompts' final tokens sit flush at column `T - 1`.
- **Log Length-Bucketed Metrics**: Never evaluate summarization, translation, or long-context QA with a single average score! Always bucket test examples by input length (`0–1k`, `1k–8k`, `8k–32k`, `32k–128k`) — bottleneck and state-decay bugs always appear in the longest bucket first while short buckets hide the drop.
- **Always Run Free-Running Generation Checks During SFT**: Log 10 full greedy/sampled completions on fixed validation prompts every 500 steps alongside teacher-forced validation loss. Repetition loops, missing EOS stops, and exposure-bias drift show up immediately in free-running text even while teacher-forced loss keeps falling.
- **Restore Both `(h_t, c_t)` When Caching Recurrent States**: In systems that snapshot/prefix-cache recurrent or hybrid SSM states across multi-turn chats, saving only the exposed activation `h_t` while dropping the internal cell/matrix state `c_t` silently wipes long-term memory at every new user turn!

---

## ⚠️ Edge Cases & Gotchas

- **Cross-Document Bleed in Packed SFT**: Concatenating five short chat conversations (`[Chat 1 </s> Chat 2 </s> ...]`) into one 4,096-token SFT row *without* block-diagonal attention masking (`cu_seqlens`) and position-ID resets teaches the LLM to answer User 2 using private facts mentioned by User 1!
- **Right-Padding Batched Prompts at Inference**: Right-padding a short prompt (`[Hello, world, <pad>, <pad>, <pad>]`) during batched causal generation forces the LLM to predict the next token *after three `<pad>` tokens* instead of after `"world"` — producing instant gibberish on every shorter row in the batch!
- **Unmasked Pad Tokens in Cross-Entropy Loss**: Leaving `<pad>` token IDs in the target labels instead of setting pad target labels to `-100` rewards the model for spamming `<pad>` tokens during generation and destroys perplexity measurements.
- **Target-Shift Off-by-One (`Copy Bug`)**: Feeding `[<s>, A, B, C]` as decoder input *and* `[<s>, A, B, C]` (instead of `[A, B, C, </s>]`) as target labels trains an identity copier with `99.99%` teacher-forced accuracy (`loss ≈ 0.0005`) that repeats the prompt token forever at inference.
- **Cell State Drift Explosion (`f_t ≈ 1, i_t ≈ 1` for 50k steps)**: In unbounded recurrent streams without layer/RMS normalization on the state, if both forget and input gates stay near `1.0` across tens of thousands of tokens, `c_t` can grow monotonically until BF16 overflows (`> 65,504` in FP16!).

---

## 🧠 Quick Quiz

Your post-training engineer speeds up an 8B Hybrid LLM (`Mamba-2` recurrent layers interleaved with `Attention` layers) Supervised Fine-Tuning (SFT) run by **4×** by switching from padded sequences to **4,096-token packed rows** (concatenating ~8 single-turn Q&A examples end-to-end per row, separated by `<|eot_id|>`).

Teacher-forced validation loss drops faster than ever! Yet when you deploy the checkpoint to staging:
1. On **turn 1 of a brand-new single prompt** (`3,200` tokens long), quality weirdly degrades past token `600`.
2. Occasionally on short Q&As, after emitting a brief answer, the model attempts to stop — or randomly hallucinates a brand-new `"User: ..."` question!

Looking purely at **document packing mechanics**, what **three boundary resets** did the engineer forget when concatenating examples into 4,096-token strips?

<details>
<summary>Answer</summary>

Concatenating 8 independent conversations into a single 4,096-token tensor without proper document boundary metadata broke **three separate mechanisms simultaneously**:

1. **Missing Block-Diagonal Masking & Missing Recurrent State Resets (`cu_seqlens` / `seq_idx`)**: Because each packed strip treated `[Q&A 1 <|eot_id|> Q&A 2 <|eot_id|> ...]` as **one continuous sequence**, Q&A 2's Attention layers attended directly back into Q&A 1's tokens AND Mamba-2's recurrent matrix state carried Q&A 1's memory straight across `<|eot_id|>` into Q&A 2!
2. **Unmasked Cross-Boundary & User-Turn Target Labels (`<|eot_id|> → "User:"`)**: Inside the packed strip, `<|eot_id|>` was immediately followed by the next example's `"User: ..."` header. Because prompt headers weren't masked to `-100` (and boundary transitions weren't excluded), cross-entropy explicitly rewarded the model for predicting **`"User:"` right after `<|eot_id|>`** — causing it to hallucinate new user questions in production whenever a sampling step slipped past EOS!
3. **Position-ID Train/Serve Skew**: If the engineer reset `position_ids` to `0..512` on eight short 500-token Q&As per strip without including genuinely long `3,200+`-token single conversations in SFT, the fine-tuned weights adapted exclusively to short `0..600` RoPE frequencies and degraded past token `600`! (Conversely, *forgetting* to reset `position_ids` means examples 2–8 only ever trained at shifted positions `500..4,096` without fresh `pos = 0` anchors.)

**The Pro Packing Checklist**:
1. Pass `cu_seqlens` / `seq_idx` to **both** FlashAttention varlen (block-diagonal causal mask per example) **and** Mamba/SSM scan kernels (hard zero-state reset at every boundary).
2. Reset RoPE `position_ids` to `0` at the start of every packed example (while mixing genuinely long 4k+ examples into SFT data!).
3. Mask all system/user prompt tokens to `-100` so loss is computed strictly on assistant completions ending at `<|eot_id|>`.

</details>
