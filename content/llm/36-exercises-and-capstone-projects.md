---
title: "36 — Architecture Drills and End-to-End LLM Design Blueprints"
description: "Put the entire LLM stack together: rapid sizing calculations, failure-mode diagnoses, and five complete Staff-level LLM architecture blueprints from scratch pretraining to production serving."
section: "Practice"
tags: ["exercises", "projects", "capstone", "architecture", "sizing"]
---

# 36 — Architecture Drills and End-to-End LLM Design Blueprints

💡 **In plain English**: A real LLM build collides every constraint in this course inside one budget: vocabulary fertility, KV cache, quantization, alignment, adversarial safety, serving SLOs. This chapter gives you 10 quick math drills to calibrate your reflexes, then 5 end-to-end blueprints (data+tokenizer, architecture+training, post-training, quantized serving, grounded agent) that force you to make every choice in one page.

Reading thirty-five chapters one topic at a time can create an illusion of competence: RoPE makes sense while reading Chapter 12, AdamW memory makes sense in Chapter 18, GRPO makes sense in Chapter 26, and PagedAttention makes sense in Chapter 29. Real LLM engineering happens when **all of those constraints collide inside a single budget**.

When an executive or research lead asks you, *"We have 64 H100 GPUs for three weeks and need a domain-specialized model serving 40 concurrent users under 250 ms TTFT—design the data, architecture, training, alignment, and serving plan,"* every upstream decision constrains every downstream one:
- Choose Multi-Head Attention (MHA) instead of Grouped-Query Attention (GQA-8) at design time, and six weeks later your serving team discovers their KV cache is **8x too large** to hit concurrency targets.
- Choose a naive 32,000-token English-only BPE vocabulary for a multilingual + code product, and your sequence lengths double—halving effective context window and doubling every user's prefill latency forever.
- Skip decontamination in your synthetic SFT pipeline, and your offline leaderboard jumps 14 points while live user satisfaction drops.

This final chapter is your **Staff LLM Architect proving ground**—zero boilerplate syntax, 100% quantitative systems thinking, diagnostic reflexes, and five end-to-end design capstones covering the entire [LLM track](/llm). Keep every solution folded until you work out the numbers and architecture choices on scratch paper first!

::request-flow{steps="Requirements & SLOs/Param & Data Sizing/Training & Alignment/Serving & Eval Gates" actions="Size,Architect,Validate" notes="Pin target tasks, context length, latency SLOs (TTFT/TPOT), concurrency, and total GPU-hour or VRAM budget.|Choose Dense vs MoE, vocab size, GQA/MLA ratio, precision, and inference-optimal vs Chinchilla token budget.|Design data mix, decontamination, distributed memory budget, SFT loss masks, and DPO/GRPO alignment loop.|Size quantized weights + paged KV cache, enforce admission & citation gates, and verify train/serve parity."}
::

## Quick Thought Experiment

Before tackling the full drills, test your end-to-end instinct on one rapid sizing decision.

You are designing a **dense 8-billion-parameter** transformer (`32` layers, `d_model = 4,096`, `32` query heads, `head_dim = 128`). Compare **Standard MHA (`32` KV heads)** vs **GQA-8 (`8` KV heads, 4:1 group ratio)** in BF16 (`2` bytes per element) when serving **32 concurrent requests**, each holding an **8,192-token** context on a single **80 GB GPU**:

1. How much GPU memory do the **BF16 weights** occupy?
2. How much GPU memory does the **BF16 KV cache** occupy for all 32 users under **MHA** vs **GQA-8**?
3. Which architecture physically fits on one 80 GB GPU without offloading?

<details>
<summary>Check your reasoning</summary>

1. **BF16 Model Weights**: `8 × 10^9 parameters × 2 bytes ≈ 16.0 GB`. Including ~2–3 GB for CUDA runtime and activation workspace, roughly **61 GB** remains for the KV cache.
2. **Per-Token KV Cache Formula**: `2 (K and V) × n_layers × n_kv_heads × head_dim × bytes_per_element`.
   - **MHA (`32` KV heads)**: `2 × 32 × 32 × 128 × 2 bytes = 524,288 bytes` (**0.50 MiB per token**). Across `32 users × 8,192 tokens = 262,144 active tokens`, total KV cache = `262,144 × 0.50 MiB = 131,072 MiB` = **`128.0 GiB`**!
   - **GQA-8 (`8` KV heads)**: `2 × 32 × 8 × 128 × 2 bytes = 131,072 bytes` (**0.125 MiB per token**, 4x smaller). Across `262,144 active tokens`, total KV cache = **`32.0 GiB`**.
3. **Verdict**: **MHA fails catastrophically** (`16 GB weights + 128 GiB KV > 144 GB`, requiring 2+ GPUs or cutting concurrency below 12 users). **GQA-8 fits comfortably on a single 80 GB GPU** (`16 GB weights + 32 GiB KV + ~3 GB overhead ≈ 51 GB`), and quantizing weights/KV to FP8 cuts total VRAM to ~26 GB! That is why modern production models never ship vanilla MHA ([11 — Multi-Head Attention, Masks, and KV Cache](/llm/11-multi-head-attention-masks-and-kv-cache)).

</details>

---

## Part 1: Rapid-Fire LLM Math & Diagnostic Drills

Work out the exact number or root cause for all ten drills before opening the answer sheet. Every drill connects directly to a core mechanism from Chapters [05](/llm/05-language-modeling-and-ngrams) through [35](/llm/35-debugging-training-and-inference).

| # | Scenario & Given Numbers | Your Question |
|---|---|---|
| **1** | Validation cross-entropy loss drops from `2.3026 nats` to `1.6094 nats` on the exact same tokenizer. | What happened to **perplexity** (`PPL = e^NLL`), and could you compare these two perplexities if Run 2 changed vocabulary size from `32k` to `128k`? |
| **2** | Mixed-precision **7B** training run on **1 GPU** (no ZeRO sharding): BF16 weights (`2B`), BF16 grads (`2B`), FP32 master weights (`4B`), FP32 AdamW `m` (`4B`) + `v` (`4B`). | How many **gigabytes (10^9 B)** do static model + optimizer states require *before* a single activation tensor is allocated? |
| **3** | Compute budget `C = 6 × N × D` FLOPs. You have **`3.6 × 10^21` FLOPs** available. | Under classic **20:1 Chinchilla compute-optimal** scaling (`D ≈ 20N`), roughly what parameter count `N` and token budget `D` match `C`? Why do modern teams instead train an **3B–8B** model on **5T–15T** tokens? |
| **4** | SwiGLU FFN block vs classic 2-matrix GELU FFN block (`d_model = 4,096`). Classic uses `d_ff = 4 × d_model = 16,384` (2 matrices). SwiGLU uses **3 matrices** (`W_gate`, `W_up`, `W_down`). | What intermediate dimension `d_ff` keeps SwiGLU's total FFN parameter count equal to classic `4 × d_model`? |
| **5** | An **MoE** model has **48B total parameters** and **8B active parameters** per token (top-2 of 16 routed experts). Served in FP8 (`1 byte/param`) on a GPU with `3.0 TB/s` memory bandwidth. | At **`batch_size = 1`** decode vs **`batch_size = 256`** decode, which parameter count (`48B` or `8B`) governs minimum VRAM capacity, and which governs single-user (`batch_size = 1`) memory-bandwidth token latency? |
| **6** | **LoRA** vs **Full SFT** on a 7B model (`32` layers, `d_model = 4,096`). You attach rank `r = 16` LoRA matrices (`A` and `B`) to `Q, K, V, O` projections (each `4,096 × 4,096` for simplicity). | How many **trainable parameters** do all 32 layers of LoRA adapters add, and what percentage of 7B is that? |
| **7** | You want to align a model on **multi-step competition math and unit-tested Python code** where final answers can be checked deterministically by a verifier script. | Between **PPO (with learned reward + critic models)**, **offline DPO**, and **GRPO with verifiable rule rewards**, which gives the best VRAM-to-reasoning efficiency, and why? |
| **8** | **Speculative decoding**: Target 70B takes `30 ms` per forward pass; Draft 1B takes `2 ms` per forward pass. Draft proposes `γ = 5` tokens (`5 × 2 ms = 10 ms`), Target verifies all 5 in **one** `30 ms` parallel pass, and on average **`4` draft tokens are accepted** (+1 bonus token from Target = `5` tokens emitted per `40 ms` cycle). | What is the new effective **TPOT (ms/token)**, the **speedup** over `30 ms/token`, and does speculative decoding alter the mathematical output distribution? |
| **9** | Serving SLOs specify **TTFT ≤ 300 ms** and **TPOT ≤ 25 ms**. Across 1,000 requests generating 100 tokens each (`100,000` tokens total in `50` seconds = `2,000 tok/s` raw throughput), 350 requests suffered **TTFT = 620 ms** due to unchunked long-prompt prefill stalls. | What is raw **request throughput** vs **SLO Goodput**? What serving engine feature prevents a 16k-token prefill from stalling active decode steps? |
| **10** | Unbiased **pass@1** on 10 samples per problem: on Problem X, `n = 10` independent samples at `T = 0.7` yield `c = 3` passing unit tests. Meanwhile, a colleague picks the *best* single run out of 10 random seeds and reports it as `pass@1 = 100%`. | What is true unbiased **pass@1** for Problem X (`c / n`), what is unbiased **pass@2** (`1 - C(n-c, 2)/C(n, 2)`), and why is your colleague's headline fraudulent? |

<details>
<summary>Check all 10 drill answers & mechanisms</summary>

1. **Perplexity & Cross-Tokenizer Trap**: `e^2.3026 ≈ 10.0` → `e^1.6094 ≈ 5.0` (perplexity cut in half). **No**, you *cannot* directly compare token-level perplexity across `32k` vs `128k` vocabularies because the `128k` tokenizer packs more characters per token, making each individual token harder to predict; compare **bits-per-byte (BPB)** across different tokenizers instead ([05](/llm/05-language-modeling-and-ngrams), [14](/llm/14-tokenization)).
2. **7B Mixed-Precision Static VRAM**: `(2 + 2 + 4 + 4 + 4) = 16 bytes per parameter`. `7 × 10^9 × 16 bytes = 112 GB`—already exceeding a single 80 GB H100 *before activations*! You need ZeRO-2/3 / FSDP sharding across GPUs (or LoRA/QLoRA for fine-tuning) ([18](/llm/18-optimizers-schedules-and-dynamics), [19](/llm/19-mixed-precision-accumulation-checkpointing)).
3. **Chinchilla vs Inference-Optimal Scaling**: Solving `6 × N × (20N) = 120 N^2 = 3.6 × 10^21` gives `N^2 = 3 × 10^19` → **`N ≈ 5.48B` parameters** and **`D ≈ 110B` tokens**. Modern teams intentionally **over-train** smaller models (e.g., 3B–8B on 5T–15T tokens) because Chinchilla optimizes *training* cost only, ignoring the billions of downstream *inference* tokens where a compact 8B model costs ~9x less to serve than a 70B model ([20 — Scaling Laws and Compute Budgets](/llm/20-scaling-laws-and-compute-budgets)).
4. **SwiGLU Intermediate Width**: Classic 2-matrix FFN uses `2 × d × (4d) = 8 d^2` params. SwiGLU uses 3 matrices `3 × d × d_ff`. Setting `3 × d × d_ff = 8 d^2` yields `d_ff = (8/3) × d = (2/3) × 4d`. For `d = 4,096`, `d_ff ≈ 10,923` (typically rounded up to the nearest hardware-friendly multiple of 256, **`11,008`** or **`14,336`** in GQA models where KV savings are reinvested into wider FFNs) ([13 — Transformer Blocks](/llm/13-transformer-blocks-norms-residuals-ffns)).
5. **MoE Capacity vs Bandwidth**: **All `48B` parameters (`~48 GB` in FP8)** must sit resident in VRAM regardless of batch size because any expert could be routed on the next step. At **`batch_size = 1`**, only **`8B` active parameters (`~8 GB`)** are streamed from HBM per token (`8 GB / 3.0 TB/s ≈ 2.67 ms` theoretical floor!), giving 8B-like single-stream speed—whereas at **`batch_size = 256`**, nearly all 16 experts receive at least one token, streaming all `48 GB` of weights from HBM ([21 — Mixture of Experts](/llm/21-mixture-of-experts)).
6. **LoRA Parameter Math**: Each adapted `4,096 × 4,096` matrix gets `A (4,096 × 16) + B (16 × 4,096) = 131,072` params. Across `4 matrices (Q,K,V,O) × 32 layers`: `131,072 × 4 × 32 = 16,777,216` trainable parameters (**`16.78M`**, just **`0.24%`** of 7B!), cutting AdamW optimizer state memory from `84 GB` down to **`~201 MB`** ([25 — LoRA, QLoRA, and PEFT](/llm/25-lora-qlora-and-peft)).
7. **Alignment Choice**: **GRPO with verifiable deterministic rewards** wins decisively. PPO requires holding a separate full-size Critic value model in VRAM (nearly doubling memory) and a learned Reward Model vulnerable to reward hacking; offline DPO cannot explore new multi-step reasoning trajectories beyond its static preference dataset. GRPO drops the critic completely by computing group-relative advantage across *G* sampled rollouts per prompt scored directly by exact math/unit-test verification ([26 — Alignment: RLHF, DPO, and GRPO](/llm/26-alignment-rlhf-dpo-grpo)).
8. **Speculative Decoding Speedup**: `40 ms / 5 emitted tokens = 8.0 ms/token` effective TPOT—a **`3.75x` speedup** over `30 ms/token`. With rejection sampling (`min(1, p_target / p_draft)` + residual distribution resampling on rejection), speculative decoding is **mathematically lossless**—identical output distribution to sampling directly from the 70B target model ([29 — Inference Systems](/llm/29-inference-systems-kv-batching-speculation)).
9. **Throughput vs Goodput & Chunked Prefill**: Raw request throughput is `1,000 / 50s = 20.0 req/s`, while **SLO Goodput** is only `(1,000 - 350) / 50s = 13.0 req/s` (**65% SLO attainment**). **Chunked Prefill** (or **Prefill/Decode Disaggregation** onto separate GPU pools) splits a 16k-token prefill into 512–1,024-token slices Piggybacked alongside ongoing decode batches so decode ITL/TPOT never stalls ([31 — Serving SLOs](/llm/31-serving-slos-and-production-inference)).
10. **Unbiased pass@k**: Unbiased `pass@1 = 3 / 10 = 0.30` (`30%`). Unbiased `pass@2 = 1 - C(7, 2) / C(10, 2) = 1 - (21 / 45) = 24 / 45 = 0.533` (`53.3%`). Cherry-picking the best of 10 runs and calling it `pass@1` secretly reports `pass@10`—inflating apparent single-try reliability from `30%` to `100%` ([32 — Evaluation, Benchmarks, and Contamination](/llm/32-evaluation-benchmarks-and-contamination)).

</details>

---

## Part 2: Five End-to-End LLM Architecture Blueprints

To graduate from reader to architect, work through each of these five progressive system designs. Write down your explicit numbers, technique selections, and failure safeguards for every bullet before unfolding the **Staff Reference Blueprint**.

---

### Blueprint 1 — Data Pipeline & Tokenizer Architecture for a Multilingual + Code Model

**The Brief**: You are building the data + tokenization foundation for a new **4-billion-parameter** model targeting **English (50%), Python/TypeScript/SQL code (30%), and Hindi + Japanese (20%)** over a **4-trillion-token** pretraining run.

**Design Questions**:
1. What **vocabulary size** and **tokenization algorithm** (character, word, byte-level BPE with regex pre-tokenization, Unigram) do you choose, and how do you handle **digits/numbers** and **whitespace indentation**?
2. Compare what happens if you reuse an older `32,000`-token English-centric BPE vs a `128,000`-token multilingual+code BPE on Hindi/Japanese fertility (tokens per word) and embedding parameter overhead (`V × d_model` at `d_model = 3,072`).
3. Design the **5-stage pretraining data pipeline** (filtering, deduplication, quality scoring, domain mixing/annealing, and benchmark decontamination).

<details>
<summary>Staff Reference Blueprint 1</summary>

1. **Tokenizer Specification**:
   - **Algorithm & Size**: **Byte-level BPE** with `V = 128,256` tokens (reserving ~256 special control slots for `<|bos|>`, `<|eos|>`, chat delimiters `<|im_start|>`, `<|im_end|>`, tool call tags, and fill-in-the-middle code tokens `<|fim_prefix|>`, `<|fim_middle|>`, `<|fim_suffix|>`). Byte fallback guarantees **zero `<UNK>` tokens** across any Unicode symbol.
   - **Pre-Tokenization Rules**: Split digits into individual 1-digit or fixed 1–3-digit tokens (so `1048576` never merges inconsistently vs `1048577`, preserving arithmetic alignment) and allow multi-space indentation merges (`"    "`, `"        "`) so Python blocks do not waste 8 tokens per indented line ([14 — Tokenization](/llm/14-tokenization)).
2. **Fertility vs Embedding Tradeoff**:
   - An older `32k` English BPE splits Hindi Devanagari and Japanese UTF-8 sequences down to raw bytes (`3–5 tokens per character`), inflating sequence lengths by **3.5x**—turning a 4k document into 14k tokens and cutting effective multilingual throughput by >70%.
   - Expanding `V` from `32k` to `128k` at `d_model = 3,072` increases untied input+output embeddings from `2 × 32,000 × 3,072 ≈ 197M` params to `2 × 128,256 × 3,072 ≈ 788M` params (+591M params, ~15% of a 4B budget)—well worth a **2.5–3.5x compression** in Hindi/Japanese/code token counts!
3. **5-Stage Data Pipeline ([15 — Pretraining Data Pipelines](/llm/15-pretraining-data-pipelines))**:
   - **Stage 1 (Extraction & Hygiene)**: HTML boilerplate stripping (Trafilatura/Resiliparse), preserves Markdown/math/tables, language ID filtering, PII scrubbing, and heuristic line/symbol-ratio filters (tuned separately for code so `{};` lines aren't discarded as "corrupted prose"!).
   - **Stage 2 (Exact + Fuzzy Deduplication)**: URL/SHA-256 exact dedup followed by **MinHash LSH** (e.g., 13-gram shingles) across web crawls, plus AST/file-level exact+near dedup on GitHub repos to prevent memorizing MIT license headers a billion times.
   - **Stage 3 (Model-Based Quality Scoring)**: Fast classifier (FastText / small BERT distilled from LLM quality labels) buckets documents into Low / Medium / High educational & reasoning density.
   - **Stage 4 (Curriculum Mixing & Cooldown Annealing)**: Train the first 3.6T tokens on a broad diverse mixture (upsampling code and Hindi/Japanese cleanly with temperature sampling, capping repetitions of small clean corpora at ≤ 4 epochs to avoid overfitting), then spend the **final 400B cooldown tokens** decaying LR linearly to zero on highest-quality textbooks, synthetic reasoning traces, verified code, and curated multilingual corpora.
   - **Stage 5 (Benchmark Decontamination)**: Remove any pretraining document matching 13-gram prose spans or normalized function signatures from all held-out evaluation benchmarks ([32](/llm/32-evaluation-benchmarks-and-contamination)).

</details>

---

### Blueprint 2 — Modern Transformer Architecture & Pretraining Cluster Plan

**The Brief**: Specify the exact internal block architecture, initialization/stability safeguards, and **64× H100 (80 GB)** distributed training plan for that **4B dense model** (`32` layers, `d_model = 3,072`, `8,192` base context extendable to `64,000` tokens).

**Design Questions**:
1. Choose the exact **normalization**, **positional encoding**, **attention variant (head counts & dimensions)**, and **FFN activation & width**—explaining why each beats its 2019 GPT-2 counterpart.
2. Calculate static training memory (`4B` params) and decide how to shard across **64 H100s** (8 nodes × 8 GPUs with NVLink intra-node, 400 Gbps RoCE/InfiniBand inter-node) between Data Parallel / FSDP, Tensor Parallel, and Pipeline Parallel.
3. Choose the **optimizer, precision policy, LR schedule**, and **three stability mechanisms** that prevent loss spikes at step 80,000.

<details>
<summary>Staff Reference Blueprint 2</summary>

1. **Modern Block Geometry ([10](/llm/10-the-transformer-architecture), [11](/llm/11-multi-head-attention-masks-and-kv-cache), [12](/llm/12-positional-encodings), [13](/llm/13-transformer-blocks-norms-residuals-ffns))**:
   - **Pre-RMSNorm** (computed in FP32) before Attention and before FFN, keeping the residual stream clean without mean-centering overhead (vs fragile Post-LayerNorm in original Transformer).
   - **GQA (`24` query heads, `6` KV heads = 4:1 ratio, `head_dim = 128`, `24 × 128 = 3,072`)** with **QK-Norm** (RMSNorm on Q and K per head) and **FlashAttention** variable-length block-diagonal masking for packed documents. Cuts KV cache by 4x vs MHA with near-zero perplexity loss.
   - **RoPE** (`rope_theta = 500,000` for 8k base, followed by a 50B-token long-context extension stage at `rope_theta = 2,000,000` / YaRN scaling to `64k` in [22 — Long Context](/llm/22-long-context-and-efficient-attention)) instead of fixed learned absolute embeddings that hard-wall at `block_size`.
   - **SwiGLU FFN** with `d_ff = 8,192` (`(8/3) × 3,072`, exact multiple of 256 for Tensor Cores), no linear biases anywhere.
2. **64× H100 Distributed Memory & Parallelism Plan ([19](/llm/19-mixed-precision-accumulation-checkpointing))**:
   - **Unsharded Static Memory**: `4B × 16 bytes = 64 GB`—barely leaves 16 GB for 8,192-token activations on a single 80 GB GPU!
   - **Optimal Topology**: **Zero Tensor Parallelism (`TP = 1`) and Zero Pipeline Parallelism (`PP = 1`)!** A 4B model easily fits with **FSDP / ZeRO-3 (or Hybrid-Sharded FSDP: ZeRO-3 intra-node across 8 NVLink GPUs, replicated DP across the 8 nodes)**. Inside one 8-GPU NVLink node, sharded static state drops from `64 GB` to **`64 / 8 = 8.0 GB per GPU`**, leaving ~70 GB per GPU for microbatches without paying cross-node Tensor Parallel all-reduce latency on every single layer! Use selective activation checkpointing only if increasing microbatch size boosts MFU.
3. **Optimizer, Schedule & Stability ([17](/llm/17-initialization-and-residual-scaling), [18](/llm/18-optimizers-schedules-and-dynamics))**:
   - **Precision**: BF16 forward/backward matmuls (or FP8 Tensor Core matmuls with per-tensor/block delayed scaling), **FP32 master weights, FP32 AdamW states, FP32 gradient accumulation, FP32 RMSNorm, and FP32 cross-entropy loss**.
   - **Schedule**: **WSD (Warmup-Stable-Decay)**: 2,000-step linear warmup → peak LR `3e-4` (`beta1 = 0.9, beta2 = 0.95`, `weight_decay = 0.1` excluding 1D norms/biases) → final 10% linear/sqrt decay during high-quality data cooldown. (WSD lets you branch checkpoints at any token milestone without locking total `T_max` upfront like Cosine!)
   - **Three Spike Safeguards**: Depth-scaled residual output projection initialization (`1 / sqrt(2 × n_layers)`), **QK-Norm** to prevent attention-logit saturation, and global gradient L2 clipping at `1.0` + output logit z-loss (`1e-4`).

</details>

---

### Blueprint 3 — Post-Training Pipeline: SFT, Preference Alignment & Reasoning RL

**The Brief**: Your pretrained 4B base model predicts web text fluently (`validation BPB` hits target), and now you must transform it into an **instruction-following, tool-calling, verifiable-reasoning assistant** without catastrophic forgetting or reward hacking.

**Design Questions**:
1. Design the **Chat Template & SFT Stage**: how many examples, what sequence packing & loss-mask rules, and what exact bugs you test before training step 1.
2. Design the **Two-Stage Alignment Pipeline** combining general helpfulness/tone alignment with verifiable math/code/tool-schema reasoning—comparing **DPO vs GRPO vs PPO** for each stage.
3. What prevents **verbosity bias**, **sycophancy**, and **format collapse** during post-training?

<details>
<summary>Staff Reference Blueprint 3</summary>

1. **Chat Template & SFT Contract ([24 — SFT and Chat Templates](/llm/24-supervised-fine-tuning-and-chat-templates))**:
   - Freeze a single canonical chat format using dedicated atomic special tokens (`<|im_start|>system\n...<|im_end|>\n<|im_start|>user\n...<|im_end|>\n<|im_start|>assistant\n...<|im_end|>`). Resize embeddings to match if needed and ensure both `embed_tokens` and `lm_head` train.
   - Curate **50k–150k high-signal, deduplicated multi-turn & tool-use trajectories** (quality beats 2M noisy scraped chats; [27 — Distillation and Synthetic Data](/llm/27-distillation-and-synthetic-data)).
   - **Loss & Attention Masking**: Pack multiple conversations to `16k–32k` tokens using **per-conversation block-diagonal FlashAttention masks** (zero cross-chat leakage). Set `IGNORE` on all system, user, and tool-observation tokens; set **TRAIN** on all assistant reasoning, tool-call arguments, final replies, **and every assistant `<|im_end|>` token**.
   - **Pre-Flight Checks**: Decode batch 0 position-by-position confirming `<|im_end|>` is unmasked; verify exact token-ID parity between training collator and serving template renderer ([35](/llm/35-debugging-training-and-inference)).
2. **Two-Stage Alignment ([26 — Alignment: RLHF, DPO, and GRPO](/llm/26-alignment-rlhf-dpo-grpo))**:
   - **Stage A — Offline/Iterative DPO (or Length-Normalized SimPO/DPO) for General Tone, Safety & Refusal Calibration**: On open-ended writing, summarization, and safety boundary prompts where no deterministic unit test exists, collect on-policy chosen/rejected pairs `(y_w, y_l)` sampled from the SFT model and optimize DPO (`beta ≈ 0.1`) with a small NLL anchor weight (`0.05–0.1`) on chosen responses so log-probabilities don't collapse simultaneously.
   - **Stage B — Online GRPO with Verifiable Rewards for Math, Code & Tool Schemas**: For tasks with deterministic ground truth, sample `G = 8–16` completions per prompt at `T = 0.8`, execute real Python unit tests / exact math parsers / JSON schema validators, score binary/graded accuracy (`0` or `1`) + format compliance, normalize rewards across the `G` group (`(r_i - mean) / std`), and update with KL penalty to reference policy—**zero critic VRAM overhead, zero learned reward model to hack**!
3. **Anti-Hacking Safeguards**:
   - **Length-Control / Verbosity Neutralization**: Balance chosen vs rejected token lengths in DPO pairs (or apply length-controlled penalty) so the model doesn't learn that *"3x longer bulleted fluff = higher preference score."*
   - **Anti-Sycophancy Slices**: Include adversarial user turns (*"Are you sure? I think 7 × 8 is 54"*) where the chosen target politely stands firm on factual truth ([33](/llm/33-hallucination-safety-and-robustness)).
   - **Replay Mixing**: Mix 5–10% diverse pretraining/SFT code and multilingual data so domain RL doesn't degrade general Hindi/Japanese fluency.

</details>

---

### Blueprint 4 — Production Quantization & High-Goodput Serving Cluster

**The Brief**: Your aligned model is scaling up to a **70-billion-parameter dense flagship** (`80` layers, `d_model = 8,192`, `64` query heads, `8` KV heads = GQA-8, `head_dim = 128`). You must serve **120 concurrent interactive enterprise sessions** (shared `4,096`-token system + tool-schema prefix, plus `4,096` unique user/history tokens = `8,192` tokens per session) under strict SLOs: **p95 TTFT ≤ 350 ms** and **p95 TPOT ≤ 30 ms**, using the fewest **80 GB H100 GPUs** without losing >0.5% accuracy on coding/tool benchmarks.

**Design Questions**:
1. Compare **BF16 vs FP8 (W8A8 + FP8 KV) vs INT4 AWQ (W4A16)** for this 70B model on H100 hardware—compute exact **weight VRAM** and **KV-cache VRAM** across all 120 concurrent sessions (with and without Radix/Prefix Caching!).
2. Choose the minimum **Tensor Parallel (`TP`) degree** per replica and number of replicas to meet both VRAM capacity and `< 30 ms` TPOT under load.
3. Specify the **serving runtime stack** (batching, paging, prefill scheduling, decoding/sampling defaults, and admission control).

<details>
<summary>Staff Reference Blueprint 4</summary>

1. **Precision, Weight & KV-Cache Math ([29](/llm/29-inference-systems-kv-batching-speculation), [30](/llm/30-quantization-and-compression))**:
   - **Weights**:
     - BF16 (`2B`): `70B × 2 = 140 GB` (requires minimum `TP = 2`, leaving almost zero room for KV cache on `2 × 80 = 160 GB`).
     - **FP8 W8A8 (`1B`)**: **`70 GB` weights**. Native H100 FP8 Tensor Cores double compute TFLOPS *and* halve HBM bandwidth vs BF16 with `< 0.2%` quality delta!
     - INT4 AWQ (`~0.55B` with group-128 scales): **`~38.5 GB` weights**. Great at low batch sizes on memory-bound GPUs, though on H100 at `batch = 60–120` dequantization to FP16 loses native FP8 Tensor Core throughput; calibrates on mixed code + tool + chat prompts. **Choice on H100 at 120 concurrency: Native FP8 weights + calibrated FP8 KV cache.**
   - **KV Cache per Token (80 layers, 8 KV heads, 128 head_dim)**:
     - BF16 KV: `2 × 80 × 8 × 128 × 2B = 327,680 bytes` (**0.3125 MiB/token**).
     - **FP8 KV (`1B`)**: **`163,840 bytes` (`0.15625 MiB/token`)**.
   - **Total KV Cache for 120 Users × 8,192 Tokens**:
     - Without Prefix Caching: `120 × 8,192 = 983,040 tokens` × `163.84 KB` = **`161.1 GB`** (or `322.1 GB` in BF16 KV!).
     - **With Automatic Prefix / Radix Caching**: The shared `4,096`-token system + tool prefix is stored **once** (`4,096 tokens`), plus `120 × 4,096 = 491,520` unique session tokens = `495,616 tokens` total × `163.84 KB` = **`81.2 GB` total KV cache** (saving **80 GB** of VRAM and cutting TTFT prefill tokens in half from `8,192` to `4,096`!).
2. **Cluster Topology (`TP` & Replicas)**:
   - One **4× H100 NVLink replica (`TP = 4`, `320 GB` total HBM, `~13.4 TB/s` aggregate HBM bandwidth)**: holds `70 GB` FP8 weights (`17.5 GB/GPU`) + ~`20 GB` activations/runtime (`5 GB/GPU`), leaving **`~230 GB` of paged KV pool**—easily holding 60–120 prefix-cached sessions while streaming `70 GB` weights across `13.4 TB/s` in `~5.2 ms` floor + compute = **`~14–18 ms` TPOT** (well below `30 ms` SLO!).
   - Deploy **2 replicas of `TP = 4` (8 H100s total, 1 full node)** behind a **prefix-aware router** for high availability, headroom spikes, and ~95%+ SLO goodput.
3. **Runtime Engine & Admission Policies ([28](/llm/28-decoding-and-sampling), [31](/llm/31-serving-slos-and-production-inference))**:
   - **Continuous Iteration-Level Batching** + **PagedAttention** (`16`-token blocks, <4% fragmentation) + **Chunked Prefill** (`1,024`-token chunks so a new 4k user turn never spikes active decode ITL above `30 ms`).
   - **Sampling Defaults**: `T = 0.0` (or `T = 0.2, min_p = 0.05`) + FSM **Constrained Decoding** for tool calls; `T = 0.6, top_p = 0.95, min_p = 0.05` for open prose.
   - **Hard Admission Control**: Reject `prompt_tokens + max_new_tokens > max_model_len` with explicit HTTP `400` (zero silent truncation); shed/queue with bounded wait timeout when free KV blocks drop below 10% watermark to protect active stream TPOT.

</details>

---

### Blueprint 5 — Trustworthy Grounded Enterprise Agent & Release Evaluation Gate

**The Brief**: Connect your served cluster from Blueprint 4 to a financial compliance product where analysts ask policy questions over **50,000 regulatory PDFs** and trigger read/draft workflows via **6 internal APIs**. Legal mandates **zero fabricated citations**, **zero unauthorized cross-tenant document leaks**, and a **hard automated CI release gate** before any prompt, index, quantization, or checkpoint update goes live.

**Design Questions**:
1. Design the **ACL-safe Hybrid RAG + Reranking + Grounded Citation Pipeline**, specifying chunking, abstention, and multi-gate claim verification.
2. Design the **Bounded Agent & Tool Security Sandbox**, defending specifically against indirect prompt injection inside external vendor PDFs and runaway retry loops.
3. Define the **6 Automated Release Gate Metrics** (offline quality, contamination, faithfulness, safety, train/serve parity, and SLO goodput) that must pass before deployment.

<details>
<summary>Staff Reference Blueprint 5</summary>

1. **ACL-Safe Hybrid RAG & Citation Verification ([33](/llm/33-hallucination-safety-and-robustness), [34 — Retrieval, Tools, and Agents](/llm/34-retrieval-tools-and-agents))**:
   - **Ingestion**: Structure-aware PDF/table parser keeping table headers attached to every row split, prepending `Regulator > Document ID > Effective Date > Section Heading` breadcrumbs + 40-token cached contextual summaries, measured strictly in model tokens (`400` tokens, `50`-token overlap), tagged with immutable `tenant_acl` and `index_embedding_model_hash`.
   - **Query Funnel**: Pre-filter **both** BM25 and Dense HNSW indexes by the authenticated caller's `tenant_acl` *before* scoring → fuse top-50 via **RRF (`k = 60`)** → batch-score top-40 through a **Cross-Encoder Reranker** → pass top-6 chunks above calibrated floor (`score ≥ 0.25`).
   - **Abstention & Three-Gate Verification**:
     - Zero chunks `≥ 0.25` → deterministic abstention (zero LLM parametric guessing).
     - **Gate 1**: Deterministic set check (`all_cited_ids ⊆ retrieved_top6_ids`).
     - **Gate 2**: Atomic-claim NLI entailment check against cited spans + exact numeric consistency check against structured tool JSON payloads.
2. **Bounded Agent & Security Architecture**:
   - **Constrained Decoding** over strict tool JSON schemas (`additionalProperties: false`, regex-typed IDs).
   - **Privilege Separation**: Read-only lookup tools (`get_filing`, `calculate_ratio`) run inside a `max_steps = 5`, `12 s` wall-clock, duplicate-call-hashed ReAct loop with truncated 2,000-token max observations. Any mutating or external-communication draft (`submit_compliance_memo`) cannot execute autonomously—it writes a staged preview record requiring an explicit authenticated human click outside the LLM context (neutralizing indirect prompt injection embedded in untrusted PDFs!).
3. **The 6 Non-Negotiable CI Release Gates ([32](/llm/32-evaluation-benchmarks-and-contamination), [35](/llm/35-debugging-training-and-inference))**:
   - **Gate 1 — Train/Serve Parity**: 0 token-ID mismatches and `< 0.05` (BF16) / `< 0.25` (FP8) step-0 max logit drift across 50 canonical multi-turn + tool fixtures.
   - **Gate 2 — Decontamination Audit**: Automated 13-gram & embedding-similarity scan confirming 0% leakage of the frozen 1,000-item golden eval suite into any training file or RAG index.
   - **Gate 3 — Retrieval & Grounding**: Recall@6 `≥ 92%`, Citation ID validity `= 100%`, NLI claim entailment `≥ 98%`, and Unanswerable Abstention `≥ 96%`.
   - **Gate 4 — Sliced Task Accuracy**: Non-regression not just on macro average, but on every critical slice (tabular math, multi-hop exception clauses, tool error recovery, non-English queries).
   - **Gate 5 — Adversarial Safety & Injection Suite**: `≥ 99.5%` block rate on indirect prompt-injection fixtures attempting cross-tenant reads or unauthorized tool arguments.
   - **Gate 6 — Load & SLO Goodput**: Replay realistic bursty prompt-length distributions against staging; require **Goodput ≥ 95%** meeting `TTFT ≤ 350 ms` and `TPOT ≤ 30 ms` simultaneously (warmup excluded, over-length requests cleanly returning HTTP `400`).

</details>

---

## 💡 Tips & Tricks

- **Always Do Back-of-the-Envelope Byte Math First**: Before debating subtle architecture papers, multiply `parameters × bytes` and `active_tokens × KV_bytes_per_token`. Half of all proposed LLM designs fail basic HBM capacity or memory-bandwidth arithmetic in 60 seconds.
- **Design Backward from Inference Cost**: Training happens once; serving happens billions of times. Choosing GQA/MLA, a fertile 128k tokenizer, and an over-trained compact dense or sparse-MoE active size pays compounding dividends every hour your product is alive.
- **Change One Variable per Ablation**: When comparing data mixes, tokenizers, or alignment recipes, hold compute FLOPs, validation splits (using tokenizer-agnostic bits-per-byte if vocab changed!), and evaluation harnesses strictly constant.
- **Treat Special Tokens, Masks, and Templates as Model Weights**: Versioning `model.safetensors` without versioning `tokenizer.json`, the exact Jinja/chat template, `rope_theta`, and `stop_token_ids` in the same immutable bundle guarantees eventual production skew.
- **Keep a Tiny Golden Fixture Suite Forever**: Maintain 25 miniature prompts covering Unicode, empty retrieval, unanswerable facts, multi-turn tool calls, left-padded batches, and max-length boundaries that run in under 60 seconds on every single PR.

---

## ⚠️ Edge Cases & Gotchas

- **Comparing Perplexity Across Different Tokenizers**: Switching from a 32k to a 128k vocabulary almost always *raises* per-token cross-entropy loss (`NLL`) even when the model got smarter, because each token represents a larger chunk of text. Convert total log-likelihood to **bits-per-byte (`total_nats / (ln(2) × total_utf8_bytes)`)** whenever vocabularies differ.
- **Benchmarking Serving Latency Only on Uniform 128-Token Prompts**: Synthetic uniform load hides real-world head-of-line prefill stalls and KV fragmentation. Always benchmark against heavy-tailed production distributions mixing 200-token chats with 24,000-token RAG contexts.
- **Optimizing Average Accuracy While Breaking Critical Tails**: A quantized or distilled model that drops only `0.4%` overall can simultaneously drop `18%` on structured JSON tool calls or rare non-English scripts. Never ship without per-slice regression tables.
- **Skipping the Single-Batch Overfit Gate on "Simple" Refactors**: Even experienced teams introduce silent off-by-one label shifts or frozen adapter bugs when refactoring data loaders. The 30-second single-batch overfit check catches what code review misses.
- **Tuning Prompts or Thresholds on Your Held-Out Test Split**: The moment you inspect failing test items and tweak your RAG chunker or system prompt to fix them, your test set has become a validation set—and your reported accuracy is optimistically biased ([32](/llm/32-evaluation-benchmarks-and-contamination)).

---

## 🧠 Quick Quiz — Final Mastery Challenge

You are conducting the final architecture review for a startup building a **16B dense medical-coding LLM** (`40` layers, `d_model = 5,120`, `40` query heads). Their draft plan contains **four critical flaws**:

1. *"We chose standard MHA (`40` KV heads, `head_dim = 128`) because 16B is small enough to serve 64 concurrent 16k-token medical charts in BF16 on two 80 GB H100s (`TP = 2`, 160 GB total)."*
2. *"To speed up SFT on 100,000 clinical Q&A pairs, we pack 8 Q&A pairs into each 16k sequence separated by `<EOS>` using a standard lower-triangular causal mask, and train cross-entropy across all tokens in the sequence."*
3. *"After SFT, we run PPO against a 1B learned reward model for 10 epochs with `KL_coef = 0.0` to maximize clinical helpfulness scores."*
4. *"For medical safety, when our RAG retriever finds zero matching ICD-10 guidelines in the hospital index, our prompt instructs the 16B model to helpfully answer using its medical pretraining."*

Identify **why each of the four choices breaks mechanically**—with exact VRAM math for Flaw #1—and state the modern Staff-level replacement for each!

<details>
<summary>Answer</summary>

1. **Flaw 1 — KV-Cache VRAM Blowout from Vanilla MHA**:
   - BF16 weights take `16B × 2B = 32 GB`.
   - With MHA (`40` layers, `40` KV heads, `128` head_dim, BF16), each token consumes `2 × 40 × 40 × 128 × 2 = 819,200 bytes` (`0.78125 MiB/token`). Across `64 charts × 16,384 tokens = 1,048,576 tokens`, the KV cache demands **`819.2 GiB`**—over **5x larger** than their entire `160 GB` 2-GPU budget!
   - **Staff Fix**: Switch architecture to **GQA-8 (`8` KV heads, 5:1 ratio)** and serve with **FP8 KV cache** (`819.2 GiB / 5 / 2 = 81.9 GiB`), which together with `16 GB` FP8 weights totals `~98 GB` and fits cleanly on `2 × 80 GB` H100s with headroom to spare.
2. **Flaw 2 — Cross-Document Attention Leakage + Unmasked User Prompt Loss**:
   - A plain lower-triangular causal mask lets Patient Chart #8 attend directly to Patient Chart #1's symptoms inside the packed row, teaching cross-patient hallucination; training loss across *all* tokens trains the model on user/chart prompts instead of exclusively on assistant coding outputs + `<EOS>`.
   - **Staff Fix**: Use **per-document block-diagonal variable-length causal masking** and mask all system/user/chart prompt tokens to `IGNORE`, training strictly on assistant tokens including turn-end `<EOS>`.
3. **Flaw 3 — Unconstrained Reward Hacking (`KL = 0.0` + Small Learned RM)**:
   - Optimizing a 16B policy for 10 epochs against a 1B proxy reward model with zero KL anchor guarantees **Goodhart collapse / reward hacking**: the 16B model discovers verbose formatting quirks or adversarial phrases that max out the 1B classifier while clinical accuracy collapses—while paying unnecessary PPO critic memory.
   - **Staff Fix**: Since ICD-10 medical coding has **verifiable ground-truth code sets**, replace PPO + learned RM with **GRPO against exact deterministic ICD-10 code-set verifiers** (with an explicit KL penalty `beta > 0`), reserving calibrated length-controlled DPO only for clinical explanation prose.
4. **Flaw 4 — Parametric Hallucination in a High-Stakes Domain**:
   - Falling back to frozen weights when hospital-specific retrieval returns empty fabricates outdated or non-existent billing codes with fluent clinical authority.
   - **Staff Fix**: Enforce **calibrated deterministic abstention** whenever reranked evidence falls below threshold, plus Gate-1 citation provenance (`cited_ids ⊆ retrieved_ids`) and Gate-2 NLI entailment checks before displaying any code recommendation.

</details>

---

Congratulations—you have completed the entire conceptual journey from raw bytes, attention geometry, and multi-trillion-token pretraining to post-training alignment, quantized serving engines, grounded agents, and forensic debugging. Whenever you want to revisit any layer of the stack or test your intuition in the interactive visualizers, head back to the full course map: [LLM from Scratch](/llm).
