---
title: "23 — Encoder, Decoder, and Encoder-Decoder Families"
description: "How attention masks and pretraining objectives define BERT encoders, GPT decoders, T5 encoder-decoders, and Prefix LMs—when pros use each today and how mask leaks ruin runs."
section: "Scale"
tags: ["bert", "gpt", "t5", "encoder", "decoder", "prefix-lm", "mlm", "attention-masks"]
---

# 23 — Encoder, Decoder, and Encoder-Decoder Families

💡 **In plain English**: Every transformer family is the same stack of attention + FFN + residual blocks; what differs is (1) the attention *mask* (all-ones for encoders, causal for decoders, both for enc-dec, prefix-hybrid for prefix LMs) and (2) the pretraining *objective* (MLM for encoders, CLM for decoders, span corruption for enc-dec). Decoder-only GPT won because 100% of parameters are active on every token and KV caches reuse across turns.

You take a causal GPT Transformer block from [Chapter 16 — GPT from Scratch](/llm/16-gpt-from-scratch) and adapt it for a sequence-rewriting experiment. Within 400 steps, training loss plummets to `0.03`—ten times faster than any run you have ever seen! You deploy the checkpoint, type a prompt, and the model outputs incoherent repeating fragments. What happened? During a refactor, a boolean mask flag inverted, disabling the causal upper-triangle block. During teacher-forced training, token $t$ simply peered one step into the future at token $t+1$ and copied the answer directly. At serve time, future tokens do not exist yet, so the model collapsed.

Conversely, another engineer takes a ModernBERT bidirectional embedding backbone, leaves a causal mask turned on "just to be consistent with our LLM stack," and wonders why retrieval recall drops by 18 points—because every word was blinded to the entire second half of its sentence!

In the "Build an LLM" journey, beginners often assume BERT, GPT, and T5 are radically different neural networks. A Staff LLM Architect knows the truth: **under the hood, they all stack the exact same building blocks—multi-head projections, dot-product attention, residual norms, and MLPs.** What separates the families is **which positions the attention mask allows each token to read** paired with **which corrupted or shifted tokens the loss function scores**.

::request-flow{steps="Input Token Sequence/Attention Visibility Mask/Transformer Block Stack/Objective Loss & Serving Mode" actions="Constrain Visibility,Mix Allowed Context,Score Target Positions" notes="Every family starts from tokenized IDs mapped to dense vectors plus positional encodings.|The mask defines the architecture family: all-pairs bidirectional (Encoder), lower-triangular past-only (Decoder), or bidirectional source + causal target (Encoder-Decoder / Prefix LM).|Identical QKV attention + MLP math runs, routing information strictly along the legal edges permitted by the mask.|Encoders score masked-out holes for embeddings/reranking; Decoders score t+1 next-token shifts for open-ended generation."}
::

## Quick Thought Experiment

Consider a 5-token sentence `[T0, T1, T2, T3, T4]` passing through a single self-attention head (no padding).

1. Out of the $5 \times 5 = 25$ possible `(query i → key j)` pairs, exactly how many pairs are allowed to attend in:
   - **(a)** A **Bidirectional Encoder** (BERT / ModernBERT)?
   - **(b)** A **Causal Decoder** (GPT / Llama / Qwen)?
   - **(c)** A **Prefix LM** where `[T0, T1, T2]` is the 3-token prompt prefix and `[T3, T4]` is the 2-token generated answer?
2. In case **(c)**, why must `T1` **never** be allowed to attend to `T3` even though `T1` is inside the "bidirectional" part of the sequence?

<details>
<summary>Check your reasoning</summary>

1. **Exact legal attention pair counts:**
   - **(a) Bidirectional Encoder = 25 pairs** ($5 \times 5$). Every token `T0..T4` reads every token `T0..T4`, both left and right:
     - Rows `0..4`: `[1, 1, 1, 1, 1]` each ($5 \times 5 = 25$).
   - **(b) Causal Decoder = 15 pairs** ($\frac{5 \times 6}{2}$). Token $i$ reads only $0 \dots i$:
     - `T0` sees 1 (`T0`); `T1` sees 2 (`T0..T1`); `T2` sees 3; `T3` sees 4; `T4` sees 5 ($1+2+3+4+5 = 15$).
   - **(c) Prefix LM (3-token prefix, 2-token suffix) = 18 pairs**:
     - Prefix tokens `T0, T1, T2` read all 3 prefix tokens bidirectionally ($3 \times 3 = 9$ pairs: rows `[1, 1, 1, 0, 0]`).
     - Suffix token `T3` reads the full prefix + itself (`[1, 1, 1, 1, 0]` = 4 pairs).
     - Suffix token `T4` reads the full prefix + `T3` + itself (`[1, 1, 1, 1, 1]` = 5 pairs).
     - Total = $9 + 4 + 5 = \mathbf{18\text{ pairs}}$.
2. **Why `T1 → T3` is fatal leakage:** In Layer 1, if prefix token `T1` attends to answer token `T3`, then `T1`'s hidden vector absorbs the ground-truth token `T3`. In Layer 2, suffix token `T2` (which predicts `T3`!) legally attends to prefix token `T1`—and reads `T3`'s answer indirectly through `T1`! A two-layer relay breaks causality completely unless prefix rows are strictly zeroed out across all suffix columns (`0` in columns `3` and `4`).

</details>

---

## 1. The Four Transformer Families Side by Side

When Vaswani et al. introduced the Transformer in 2017 (*Attention Is All You Need*), it was an **Encoder-Decoder** machine built to translate one complete sentence (e.g., English) into another (e.g., German). Within two years, the architecture split into specialized branches—and by today's frontier LLM era, **Causal Decoder-Only** models took over general intelligence while **Bidirectional Encoders** still dominate dense vector search, reranking, and low-latency classification.

| Architecture Family | Canonical & Modern Examples | Attention Visibility Pattern | Pretraining Objective | Inference / KV-Cache Profile | When Pros Choose It Today |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **Encoder-Only** | BERT, RoBERTa, DeBERTa-v3, **ModernBERT**, BGE / E5 / Arctic Embed | **100% Bidirectional** ($T \times T$ all-ones mask excluding pads). | **Masked Language Modeling (MLM)** or Replaced Token Detection: corrupt 15–30% of tokens and reconstruct them using left + right context. | **Single forward pass**, no autoregressive loop, no KV cache needed. Processes 1,000+ docs/sec on one GPU. | **Embeddings, RAG vector search, cross-encoder rerankers, PII/NER tagging, moderation filters** (<5 ms latency). |
| **Decoder-Only** | GPT-2/3/4, **Llama 3/4, Qwen 2.5/3, DeepSeek-V3/R1, Claude, Gemini** | **100% Causal** ($\frac{T(T+1)}{2}$ lower-triangular mask: $j \le i$). | **Causal Next-Token Prediction (CLM)**: every token $t$ predicts token $t+1$ simultaneously in one parallel pass. | **Prefill + Autoregressive Decode** with growing unified KV cache; supports prefix caching across shared system prompts. | **Default for 99% of generative LLMs**, chat, coding, reasoning, agents, and in-context few-shot learning. |
| **Encoder-Decoder** | Original Transformer, **T5 / Flan-T5, UL2, Whisper (Audio→Text), NLLB** | **3 Masks**: Bidirectional Encoder self-attn + Causal Decoder self-attn + Full Decoder→Encoder **cross-attention**. | **Span Corruption**: drop multi-word spans from source into `<X>`, `<Y>` sentinels; decoder generates `<X> missing words <Y> ...`. | Encoder runs **1 bidirectional pass** over source ($T_{\text{src}}$); Decoder runs $T_{\text{out}}$ steps cross-attending to static encoder outputs. | **Speech-to-text (Whisper)**, **vision/multimodal encoders feeding decoders**, high-throughput neural machine translation where $T_{\text{src}} \gg T_{\text{out}}$. |
| **Prefix LM** | UniLM, PaLM-2 / UL2 modes, **PaliGemma** (bidirectional image/prefix + causal text) | **Hybrid single-stack**: bidirectional square block on prompt prefix $[0..P-1]$; causal triangle on target $[P..T-1]$. | Next-token loss computed **only** on suffix tokens $[P..T-1]$. | Single weight stack, **cannot trivially reuse causal prefix KV caches** if prefix edits retroactively change earlier prefix keys. | Vision-Language Models (bidirectional over image patch tokens + causal over text reply). |

---

## 2. Inside Bidirectional Encoders (BERT to ModernBERT) & Why They Can't Generate Naturally

Imagine filling in the blank in:

> *"The bank approved her ____ after reviewing her credit history."*

If you only read left-to-right (*"The bank approved her"*), *"bank"* could still refer to a river bank or blood bank, and dozens of nouns fit. Reading **both sides simultaneously** (*"...after reviewing her credit history"*) pins down *"loan"* or *"mortgage"* immediately.

### How Masked Language Modeling (MLM) Works Numerically

In classic BERT pretraining, **15% of input tokens** are selected for prediction (ModernBERT raises this to **30%** with RoPE, FlashAttention, and GeGLU up to 8,192 tokens for stronger sample efficiency). Suppose a 20-token sentence has 3 tokens selected at positions 4, 11, and 17:

1. **The 80 / 10 / 10 Corruption Rule (Classic BERT)**: If every selected token were replaced by `[MASK]` during pretraining, the model would realize it only needs to build crisp representations on `[MASK]` tokens—and then fail at fine-tuning/inference time when real user sentences contain **zero** `[MASK]` tokens! To prevent this train/serve mismatch, of the selected positions:
   - **80%** become `[MASK]`.
   - **10%** are replaced with a **random vocabulary word** (forcing the model to verify every visible word against neighbors!).
   - **10%** are **left unchanged** (forcing clean contextual representations on real words).
2. **Loss Masking**: The remaining 85% uncorrupted tokens have their target label set to `IGNORE` (`-100`). Cross-entropy loss averages **only** over the 15% selected positions.

### The Sample-Efficiency & Generation Trade-off

Notice the training math difference on a 1-trillion-token corpus:
- **GPT Causal Decoder** scores **100% of tokens** as next-token prediction targets in every step (1 trillion supervised loss signals), though early tokens only see thin left-hand context.
- **BERT MLM Encoder** scores only **15%–30% of tokens** per step (150B–300B loss signals for the same forward FLOPs!), though every prediction enjoys full 360-degree bidirectional context.

Why can't you just ask BERT to write an essay left-to-right? Because BERT never learned a factorized joint probability distribution $P(x_1, x_2, \dots, x_T) = \prod_{t=1}^T P(x_t \mid x_{<t})$. It only learned conditional fill-in-the-blank probabilities $P(x_i \mid x_{\setminus i})$ given surrounding anchors. (Modern *Masked Diffusion LMs* actually revive bidirectional encoders for generation by starting from 100% `[MASK]` tokens and iteratively unmasking tokens over 16–64 refinement steps—a distinct paradigm from standard autoregressive LLM decoding in [Chapter 28](/llm/28-decoding-and-sampling).)

### Why Encoders Still Win Embeddings & Reranking

Wait—if GPT decoders won generative AI, why doesn't everyone throw away encoders and embed RAG documents with an 8B causal LLM?

1. **Structural Blindness of Causal Embeddings**: In a causal decoder, token 1 (*"Project"*) cannot see token 200 (*"cancelled due to fraud"*). If you mean-pool all token states of a causal decoder, early tokens hold weak, incomplete summaries! (Teams converting Qwen/Llama decoders into embedding models like `NV-Embed` or `Qwen3-Embedding` explicitly **turn OFF the causal mask** during contrastive fine-tuning, converting the decoder *into* a bidirectional encoder!)
2. **Parameter-for-Parameter Efficiency**: A **150M–400M ModernBERT encoder** running in BF16/FP8 encodes text in **1–3 milliseconds** with bidirectional precision that routinely matches or beats unadapted multi-billion-parameter causal models on retrieval and classification—at **20×–50× lower serving cost**.

---

## 3. Inside Encoder-Decoders (T5 Span Corruption) vs. Unified Causal Decoders

Suppose you feed the 8-token sentence:

> `[0: Thank] [1: you] [2: for] [3: inviting] [4: me] [5: to] [6: your] [7: party]`

into T5's **Span Corruption** pretraining objective, dropping the contiguous span `[for, inviting]` and `[party]`:

- **Encoder Input (6 tokens, read bidirectionally)**: `[Thank] [you] [<extra_id_0>] [me] [to] [your] [<extra_id_1>]` *(7 tokens)*
- **Decoder Target (6 tokens, generated causally)**: `[<extra_id_0>] [for] [inviting] [<extra_id_1>] [party] [</s>]`

Inside the Encoder-Decoder stack, **three distinct attention matrices** operate on every forward step (with source length $S = 7$ and target length $U = 6$):

| Attention Sublayer | Query Source & Length | Key/Value Source & Length | Matrix Shape | Mask Structure | What Breaks if Misconfigured |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **1. Encoder Self-Attention** | Source tokens ($S = 7$) | Source tokens ($S = 7$) | $7 \times 7$ | **Bidirectional** (all `1`s except source pads) | Applying a causal mask blinds source words to right-hand context. |
| **2. Decoder Self-Attention** | Target tokens ($U = 6$) | Target tokens ($U = 6$) | $6 \times 6$ | **Strictly Causal** lower triangle ($j \le i$) | Leaving bidirectional (`1`s above diagonal) leaks future answer words; loss hits `0.0`, generation fails. |
| **3. Cross-Attention** | Target tokens ($U = 6$) | Final-layer Encoder states ($S = 7$) | $6 \times 7$ | **Full Open Source** (every target query sees all $S$ non-pad source keys) | Applying a square causal mask to $6 \times 7$ blocks target word #1 from reading the end of the source document! |

### Why Frontier LLMs Consolidated on Causal Decoder-Only

At first glance, Encoder-Decoder looks mathematically superior for summarization or RAG: why shouldn't the prompt get bidirectional encoding? Yet GPT-4, Claude, Llama, Qwen, and DeepSeek all chose **Decoder-Only**. Four practical scaling realities drove that consolidation:

1. **Zero Parameter Split Dilemma**: With a 70B parameter budget, an Encoder-Decoder forces an awkward static split (35B Encoder + 35B Decoder), plus extra cross-attention projection matrices in every decoder layer. On a short 30-token math prompt requiring a 4,000-token reasoning chain (like DeepSeek-R1), 35B encoder parameters sit idle for 99% of runtime! A 70B Decoder-Only model brings **all 70B parameters** to bear on **every single prompt token and every single generated token**.
2. **100% Token Pretraining Utilization**: During pretraining on arbitrary web documents, a Causal Decoder learns from every token position $1 \dots T$ uniformly without needing artificial sentinel splits between "encoder half" and "decoder half."
3. **Multi-Turn KV-Cache Continuity & Prefix Caching**: In a 20-turn coding chat or agent loop (`System → User 1 → Asst 1 → Tool → Asst 2 → User 2...`), every generated assistant token effortlessly becomes cached prompt context for Turn 2 in **one unified KV cache**. In an Encoder-Decoder or Prefix LM, turning yesterday's causal output into today's bidirectional input invalidates cached keys and forces full re-encoding of the conversation history on every turn!
4. **Unified Distributed Systems Pipeline**: Inference engines (vLLM, SGLang) and 3D-parallel training harnesses optimize one homogeneous block, one KV-cache pager ([Chapter 29](/llm/29-inference-systems-kv-batching-speculation)), and one FlashAttention causal kernel.

> **Where Encoder-Decoder Still Thrives Today:** Whenever the **input modality differs radically in density or geometry from output text**—for example, **Whisper** (3,000 dense mel-spectrogram audio frames in a bidirectional audio encoder → 40 text words in a causal text decoder) or **Vision-Language Models** (a bidirectional ViT vision encoder reading 1,024 image patches once → feeding projected tokens into a causal LLM decoder).

---

## 4. Worked Latency & FLOP Comparison: Summarizing 4,000 Tokens Into 100 Tokens

To build true architectural intuition, let's compare the **exact compute distribution** of three 8B-total-parameter designs on two contrasting workloads:
- **Workload A (Read Heavy, Write Short)**: Read a 4,000-token legal clause, output a 100-token summary.
- **Workload B (Read Short, Write Long Reasoning)**: Read a 100-token math problem, generate a 4,000-token step-by-step chain-of-thought (`<think>...</think>`).

Compare a **8B Causal Decoder-Only** model against an **8B Split Encoder-Decoder** (4B Bidirectional Encoder + 4B Causal Decoder):

| Metric | 8B Causal Decoder-Only | 8B Split Encoder-Decoder (4B Enc + 4B Dec) | Architectural Winner & Why |
| :--- | :--- | :--- | :--- |
| **Workload A Prefill (4,000 input tokens)** | $2 \times 8\text{B} \times 4,000 = \mathbf{64\text{ TFLOPs}}$ (causal visibility) | $2 \times 4\text{B} \times 4,000 = \mathbf{32\text{ TFLOPs}}$ (full bidirectional visibility!) | **Encoder-Decoder** (2× cheaper prefill + richer bidirectional read). |
| **Workload A Decode (100 output tokens)** | Reads 8B weights × 100 steps = **1.6 TB weight bandwidth** | Reads only 4B decoder weights × 100 steps = **0.8 TB weight bandwidth** | **Encoder-Decoder** (2× faster per-token decode bandwidth). |
| **Workload B Prefill (100 input tokens)** | $2 \times 8\text{B} \times 100 = 1.6\text{ TFLOPs}$ | $2 \times 4\text{B} \times 100 = 0.8\text{ TFLOPs}$ | Negligible (<5 ms either way). |
| **Workload B Decode (4,000 reasoning tokens)** | **All 8B parameters** active on every reasoning step! | **Only 4B decoder parameters** active on all 4,000 reasoning steps; 4B encoder sits 100% idle! | **Decoder-Only decisively!** Split model thinks like a 4B model despite paying for 8B VRAM. |
| **Turn 2 Follow-Up Chat Question (+50 tokens)** | Reuses 100% of cached 4,100-token KV state; processes **only 50 new tokens**! | Must concatenate Turn 1 output into source and **re-run full bidirectional encoder** over 4,150 tokens! | **Decoder-Only decisively** (Prefix KV caching makes multi-turn chat O(new tokens)). |

Look at those last two rows: in an era dominated by **multi-turn agents, shared 10k-token system/tool prompts, and test-time reasoning chains**, keeping 100% of parameters active during generation and reusing prefix KV caches across turns gave Causal Decoders an insurmountable systems advantage!

---

## 5. Production RAG Pipeline: How Encoders and Decoders Team Up Together

In modern production AI systems, you almost never pick "Encoder *versus* Decoder" in isolation—**you compose both families in the same request pipeline**, letting each family do the exact job its mask and objective excel at:

1. **Stage 1 — Bi-Encoder Retrieval (150M–400M Bidirectional Encoder, e.g., ModernBERT / BGE)**: Offline, encode 10 million knowledge-base chunks into single 768- or 1024-dim vectors via bidirectional MLM + contrastive pooling. At query time, encode the user's question in **2 ms** and retrieve the Top-100 candidate chunks via approximate nearest-neighbor vector search.
2. **Stage 2 — Cross-Encoder Reranking (300M–600M Bidirectional Encoder)**: Concatenate `[CLS] Query [SEP] Candidate_Chunk_k [SEP]` for all 100 candidates and run **one single forward batch** through a bidirectional cross-encoder (~15–25 ms total on GPU). Because every query word attends bidirectionally to every document word across all layers, subtle negations and exact identifiers jump cleanly to the Top-5.
3. **Stage 3 — Grounded Synthesis (8B–70B+ Causal Decoder LLM)**: Feed the Top-5 reranked chunks + user question into your causal LLM decoder to reason and stream a cited natural-language response.

Using an 8B causal decoder to score all 100 chunks in Stage 2 would burn **40× more GPU compute** for no accuracy gain; conversely, asking the 300M bidirectional encoder in Stage 2 to write a 500-word synthesis in Stage 3 is structurally impossible. Knowing where each mask belongs saves millions in serving infrastructure.

---

## 6. Diagnosing Mask Leaks & Shift Bugs: The Silent Run Killers

Mask and label-shift bugs are notorious in LLM engineering because **they never throw runtime shape exceptions**—they compile cleanly, maximize GPU utilization, and display gorgeous, rapidly falling loss curves!

Compare the three classic failure signatures on a 4-token sequence `[BOS, "Paris", "is", "warm"]`:

| Pipeline Setup | Input `x` Fed to Model | Attention Mask | Target `y` Scored at Each Position | Training Loss Behavior | Generation Behavior at Serve Time |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **✅ Correct Causal LM** | `[BOS, Paris, is]` | Lower-triangular (`j <= i`) | `[Paris, is, warm]` (shifted left by 1) | Drops smoothly from `ln(V) ≈ 10.8` down to `~1.8–2.5`. | Coherent autoregressive continuation. |
| **❌ Unshifted Target Bug** | `[BOS, Paris, is, warm]` | Lower-triangular (`j <= i`) | `[BOS, Paris, is, warm]` (**forgot `ids[1:]` shift!**) | Plunges to **`0.0001` in <200 steps** (identity copy!). | Repeats the final prompt token endlessly: `"warm warm warm warm..."` |
| **❌ Missing Causal Mask Bug** | `[BOS, Paris, is]` | All-ones bidirectional (`1` everywhere) | `[Paris, is, warm]` (correctly shifted!) | Plunges to **`0.01` in <500 steps** (pos 0 reads `"Paris"` at pos 1!). | Complete gibberish or collapse on free generation when future tokens disappear. |
| **❌ Inverted Additive Mask Sign** | `[BOS, Paris, is]` | Past set to `-inf`, future set to `0.0`! | `[Paris, is, warm]` | Loss **falls fast** (reads future!) while position `T-1` produces `NaN` if strictly upper-triangular. | Total garbage; early tokens dominate future leaks. |

### The Deterministic Canary Test for Causal Integrity

How do Staff LLM Engineers guarantee—before burning $250,000 of H100 hours—that a custom attention kernel, document-packing mask, or Prefix LM mask has **zero future leakage**?

Run the **Future-Perturbation Canary Test** in a 1-second startup check:
1. Run one forward pass on a sequence of 16 token IDs `[t_0, t_1, ..., t_15]` and record the output logit vector at **position 3** (`logits_A[3]`).
2. Mutate tokens `t_4` through `t_15` to completely different random token IDs while keeping `t_0, t_1, t_2, t_3` identical, and run a second forward pass (`logits_B[3]`).
3. Assert that `max_abs_diff(logits_A[3], logits_B[3]) == 0.0` (in FP32 deterministic eval mode).

If changing token 4 alters **even the 6th decimal place** of the logits at position 3, information leaked backward in time—whether through an attention mask bug, a bidirectional BatchNorm/sequence-mean normalization layer, or a misaligned rotary buffer!

### Concrete 6×6 Mask Blueprint Table Across All Four Families

When debugging attention tensors by hand on a 6-token sequence (`0..5`, where `0..2` are source/prefix tokens and `3..5` are target/suffix tokens), keep this exact visibility reference card (`1` = query row $i$ allowed to read key column $j$, `0` = blocked with $-\infty$ before softmax):

| Query Row $i$ | Encoder-Only (`6×6` Bidir) | Causal Decoder (`6×6` GPT) | Prefix LM (`3` Prefix + `3` Causal Suffix) | Encoder-Decoder Cross-Attn (`3` Tgt Queries × `3` Src Keys) |
| :--- | :--- | :--- | :--- | :--- |
| **Row 0 (Src/Prefix 0)** | `[1, 1, 1, 1, 1, 1]` | `[1, 0, 0, 0, 0, 0]` | `[1, 1, 1, 0, 0, 0]` | *(Handled in `3×3` Bidir Encoder: `[1, 1, 1]`)* |
| **Row 1 (Src/Prefix 1)** | `[1, 1, 1, 1, 1, 1]` | `[1, 1, 0, 0, 0, 0]` | `[1, 1, 1, 0, 0, 0]` | *(Handled in `3×3` Bidir Encoder: `[1, 1, 1]`)* |
| **Row 2 (Src/Prefix 2)** | `[1, 1, 1, 1, 1, 1]` | `[1, 1, 1, 0, 0, 0]` | `[1, 1, 1, 0, 0, 0]` | *(Handled in `3×3` Bidir Encoder: `[1, 1, 1]`)* |
| **Row 3 (Target/Suffix 0)** | `[1, 1, 1, 1, 1, 1]` | `[1, 1, 1, 1, 0, 0]` | `[1, 1, 1, 1, 0, 0]` | Cross: `[1, 1, 1]` + Dec Self: `[1, 0, 0]` |
| **Row 4 (Target/Suffix 1)** | `[1, 1, 1, 1, 1, 1]` | `[1, 1, 1, 1, 1, 0]` | `[1, 1, 1, 1, 1, 0]` | Cross: `[1, 1, 1]` + Dec Self: `[1, 1, 0]` |
| **Row 5 (Target/Suffix 2)** | `[1, 1, 1, 1, 1, 1]` | `[1, 1, 1, 1, 1, 1]` | `[1, 1, 1, 1, 1, 1]` | Cross: `[1, 1, 1]` + Dec Self: `[1, 1, 1]` |

Notice how **Rows 3, 4, and 5** in the Prefix LM and in Encoder-Decoder have the **exact same legal information access**: both read 100% of the 3 source/prefix tokens plus causal past target tokens! The structural difference is strictly in **Rows 0–2** (whether source encodings share the same transformer weights as the decoder or live in a dedicated encoder stack).

---

## 💡 Tips & Tricks

- **Run the Future-Perturbation Canary on Every Custom Mask**: Never rely on eyeballing boolean matrices alone. Perturbing future tokens `t > k` and asserting bitwise invariance on logits `0..k` catches mask broadcasts, inverted signs, and leaky normalization layers automatically.
- **Use Modern Encoders for High-QPS Retrieval & Classification**: Don't burn an 8B causal LLM to classify sentiment, detect PII, or rerank 100 search chunks per user query. A 150M–400M bidirectional encoder (e.g., ModernBERT / DeBERTa-v3 / BGE-reranker) runs in single-digit milliseconds with bidirectional context and zero decode loop.
- **Convert Decoders to Bidirectional Embeddings Intentionally**: If you fine-tune a causal LLM backbone into a text-embedding model (because of its rich world knowledge or multilingual pretraining), explicitly unmask attention to bidirectional *during contrastive fine-tuning* and mean-pool across tokens rather than taking the last causal token of an unadapted checkpoint.
- **Remember Initial Loss Sanity (`ln(V)`)**: At step 0 with random or tiny-norm output heads on vocabulary size $V = 128,000$, cross-entropy loss must start near $\ln(128,000) \approx \mathbf{11.76}$. If loss drops below `0.5` within a few hundred steps on diverse natural text, halt the run immediately—you have a label-shift or causal-mask leak!
- **Separate Key-Padding Mask from Causal Mask Cleanly**: Padding tokens must be masked out **both** as attention *keys* (so real tokens never read garbage pad vectors) **and** in loss *labels* (`-100` so the model isn't graded on predicting pad tokens).

---

## ⚠️ Edge Cases & Gotchas

- **Boolean Mask Polarity Inversion Across Frameworks**: Some attention APIs define `mask[i, j] = True` as **"allow attention (keep)"**, while others (such as PyTorch `nn.MultiheadAttention` `attn_mask` / `key_padding_mask`) define `True` as **"mask out (ignore / fill with `-inf`)"**! Passing a lower-triangular `True` matrix into an "ignore-where-True" API blocks the *past* and exposes the *future*. Always verify polarity with the Future-Perturbation Canary.
- **FP16 `-1e4` vs. `-inf` Additive Mask Underflow/Overflow**: Using `-1e9` as an additive mask bias in FP16 overflows (`max FP16 ≈ 65,504`) into `-inf`—which is fine *until* an entire row gets masked (e.g., padding queries), turning `softmax([-inf, -inf, ...])` into `0/0 = NaN` gradients that poison backward passes even on ignored loss rows! Always ensure every query row (even pad tokens!) can attend to at least itself on the diagonal, and zero out pad gradients via `-100` loss labels.
- **Sequence-Wide Normalization Leaking Future Statistics**: Even if your attention mask is 100% causal, inserting any operation that normalizes *across the sequence dimension $T$* (such as 1D convolution without left-only causal padding, sequence-level BatchNorm, or global token mean subtraction) leaks future token statistics backward into earlier positions! Transformer RMSNorm ([Chapter 13](/llm/13-transformer-blocks-norms-residuals-ffns)) is safe only because it normalizes strictly within each token's $d_{\text{model}}$ channels independently.
- **Packed Multi-Document Causal Bleed**: Concatenating `[Doc1_tok0, Doc1_tok1, <eos>, Doc2_tok0, Doc2_tok1]` under a plain lower-triangular mask is causally valid (no future leak), yet lets `Doc2` attend back to unrelated `Doc1`. For short-context encoders or domain-mixed batches, cross-document contamination degrades boundary representations unless block-diagonal document masks isolate each example.
- **Loading Checkpoints Into the Wrong Family Wrapper**: Loading an encoder checkpoint into a causal wrapper (or forgetting T5's `decoder_start_token_id` shift) executes without weight-shape errors if projection dimensions match, yet computes completely scrambled representations because every layer expects the visibility geometry it was pretrained under.

---

## 🧠 Quick Quiz

**Scenario:** An ML engineer builds a custom **Prefix LM** for code completion on 8-token toy examples (`[P0, P1, P2, P3]` = 4-token prompt prefix, `[A0, A1, A2, A3]` = 4-token target answer).
- They configure **Layer 1 through Layer 12** with a mask where:
  - Prompt queries `P0..P3` attend bidirectionally to `P0..P3`, **plus** they accidentally forgot to mask out column `A0` (the very first answer token), while correctly masking `A1, A2, A3`.
  - Answer queries `A0..A3` use a standard causal lower-triangular mask (`A0` sees `P0..P3` and `A0`; `A1` sees `P0..P3, A0, A1`, etc.).
- Remember: in next-token shifting, the hidden state exiting Layer 12 at position **`P3`** (the last prompt token) is projected to predict the first answer token **`A0`**.

During training, what happens to the cross-entropy loss specifically on predicting **`A0`** from position **`P3`**, and what happens at position **`A0`** predicting **`A1`**?

<details>
<summary>Answer</summary>

1. **Predicting `A0` from final prompt position `P3` collapses to ~0.0 loss (Direct Leak!):** Because prompt query `P3` was accidentally allowed to attend to column `A0`, `P3` directly reads the ground-truth embedding of `A0` in Layer 1, carries it straight up the residual stream to Layer 12, and trivially outputs `A0` with ~100% confidence! At inference time, `A0` has not been generated yet, so `P3` never sees it and fails completely to start the completion.
2. **Predicting `A1` from `A0` stays causal (No Leak on `A1..A3`):** Columns `A1, A2, A3` were properly masked out of all prompt rows `P0..P3` and upper-triangle suffix rows. Even across 12 layers, neither `P0..P3` nor `A0` ever receives any signal from `A1`. Thus, **only the very first generated token `A0` collapses at serve time**—making the model fail to launch valid completions even though teacher-forced accuracy on tokens `A1..A3` looked completely normal!

</details>

---

With pretraining architectures, long-context scaling, and causal masking mastered, you now hold a raw pretrained base model—an internet document completer that knows vast world facts yet has no idea it is an assistant, when to follow instructions, or when to stop talking. Next, we enter **Post-Training** in [Chapter 24 — Supervised Fine-Tuning and Chat Templates](/llm/24-supervised-fine-tuning-and-chat-templates).
