---
title: "20 — Scaling Laws and Compute Budgets"
description: "Why Kaplan and Chinchilla disagreed, the C ≈ 6ND FLOP formula, GPU-hour sizing with MFU, why modern Llama/Qwen models deliberately 'overtrain' past 20 tokens/param for inference economics, and isoFLOP experiments."
section: "Scale"
tags: ["scaling-laws", "chinchilla", "compute-budget", "overtraining", "mfu", "isoflop"]
---

# 20 — Scaling Laws and Compute Budgets

Before a frontier lab spends $5 million or $50 million on a pretraining cluster, the most consequential architectural decision happens on a whiteboard before a single GPU boots up: **Given a fixed budget of GPU-hours, how big should our model (`N` parameters) be, and how many tokens (`D`) should we feed it?**

Train a massive 70B-parameter model on too few tokens, and you waste millions of dollars pushing giant matrices that remain under-baked, hallucination-prone, and painfully expensive to serve forever. Train a tiny 500M-parameter model on 15 trillion tokens, and its narrow hidden Bottleneck saturates early, burning electricity long after it runs out of representational capacity.

**Scaling laws** are the empirical physics of language modeling. They reveal that cross-entropy test loss follows astonishingly smooth, predictable power-law curves across six+ orders of magnitude in compute — *if* you tune your hyperparameters properly, measure utilization honestly, and understand the crucial modern split between **training-compute-optimal (Chinchilla)** models and **inference-optimal (overtrained)** production models.

::request-flow{steps="Hardware & Dollar Budget/Achievable FLOPs (C)/Train vs Serve Split (N, D)/Small-Scale IsoFLOP Fit" actions="Measure MFU,Allocate,Validate" notes="Convert cluster GPUs, days, and real measured Model FLOPs Utilization (MFU ~40–55%) into total usable FLOPs C.|Use C ≈ 6ND (plus long-context attention term) to map every feasible pair of parameters N and tokens D.|Pick ~20 tokens/param only if minimizing training cost alone; shift toward smaller N and 100–2,000+ tokens/param if serving millions of users.|Run small isoFLOP sweeps from 50M to 1B parameters on your exact data mix and tokenizer before locking the big run."}
::

::scale-bars{title="Training-step FLOPs (6ND vs 8ND)" bars="Standard training (6ND),75,2ND forward pass plus 4ND backward pass|With full checkpointing (8ND),100,6ND plus one recomputed forward pass"}
::

That 33 percent checkpointing tax buys the huge VRAM savings shown in [chapter 19](/llm/19-mixed-precision-accumulation-checkpointing); stretch width, depth, and sequence length in the lab below to feel the opposite end of the same trade-off:

::model-lab
::

## Quick Thought Experiment

You have a fixed cluster allocation capable of delivering **`3.6 × 10²²` useful FLOPs** (`C`). Your team proposes three competing plans that all burn the **exact same GPU-hours** (`C ≈ 6 × N × D`):

- **Plan A**: A **30B-parameter** model trained on **200B tokens** (`D / N = 6.7` tokens/param).
- **Plan B**: A **17.3B-parameter** model trained on **346B tokens** (`D / N = 20` tokens/param).
- **Plan C**: An **8B-parameter** model trained on **750B tokens** (`D / N = 93.8` tokens/param).

1. Which plan achieves the **lowest final pretraining loss** at the end of the training week?
2. If your startup expects to serve **50 billion generated tokens per day** to paying customers for the next 12 months, why might a Staff Architect reject Plan B and choose Plan C (or train an 8B model even longer)?

<details>
<summary>Check your reasoning</summary>

1. **Lowest loss for this exact training budget (`C`)**: **Plan B** wins! Under Hoffmann et al.'s (2022) Chinchilla scaling law, minimizing validation loss for a *fixed training compute budget* requires scaling parameters `N` and dataset tokens `D` equally — landing near **`~20` tokens per parameter**. Plan A (`6.7` tokens/param) is severely **undertrained**; Plan C (`93.8` tokens/param) spends extra tokens pushing a smaller capacity ceiling.
2. **Why startups and open-weight labs choose Plan C anyway**: Chinchilla optimizes **training cost alone**, completely ignoring **lifetime inference cost**! Serving a 17.3B model requires >2× the VRAM and >2× the memory bandwidth per generated token compared to an 8B model — on *every single user request forever*. At 50B served tokens/day (`18.25 trillion` served tokens/year!), spending slightly more compute upfront (or accepting a tiny loss gap) to pack maximum intelligence into an **8B** footprint saves millions of dollars in serving GPUs and cuts user latency in half. That is why modern open models like Llama 3 8B were trained on **15 trillion tokens** (~1,875 tokens per parameter — nearly 100× past Chinchilla!).

</details>

---

## 1. The Core Compute Equation: Where `C ≈ 6ND` Comes From — and GPU-Hour Sizing

Why does virtually every LLM capacity spreadsheet start with **`C ≈ 6 × N × D`**? You don't need to memorize `6` as magic — you can derive it in ten seconds from one linear matrix multiplication:

1. **Forward Pass (`~2ND` FLOPs)**: Suppose a weight matrix has `d_in × d_out` parameters. Multiplying a single token vector (`1 × d_in`) against that matrix performs `d_in × d_out` multiplications and `d_in × d_out` additions = **2 floating-point operations (FLOPs) per parameter per token**. Summing across all non-embedding linear matrices in the Transformer gives `2 × N × D` FLOPs for `D` tokens.
2. **Backward Pass (`~4ND` FLOPs)**: During backpropagation, every linear layer must compute *two* matrix multiplications of equal size: one to pass gradients backward to the previous layer's activations (`dL/dx`), and a second to compute gradients for its own weights (`dL/dW`). `2ND + 2ND = 4ND` FLOPs.
3. **Total (`2ND + 4ND = 6ND` FLOPs)** *(or `8ND` if full-block activation checkpointing from [19 — Mixed Precision, Accumulation, and Checkpointing](/llm/19-mixed-precision-accumulation-checkpointing) recomputes the forward pass once during backward!)*.

### Wait — Where Did Attention Go in `6ND`?

Standard `6ND` counts parameter-matrix multiplications (`Q, K, V, O` and `Gate, Up, Down`), assuming the parameterless token-to-token dot products (`Q × Kᵀ` and `Weights × V`) are small by comparison. Per layer, dense feed-forward + projection parameters scale with `~12 × d_model²`, so `6ND` per layer per token is `~72 × d_model²`, whereas attention dot-product compute per layer per token scales with `~12 × seq_len × d_model` (forward + backward with causal mask accounting).
- At **`seq_len = 2,048`** on a 7B model (`d_model = 4,096`), quadratic attention adds less than **~10%** on top of `6ND`.
- At **`seq_len = 131,072` (128K long context)**, `seq_len` is 32× larger than `d_model`, so quadratic attention explodes to **>3×–5× larger than `6ND`**, dominating your entire cluster runtime! ([22 — Long Context and Efficient Attention](/llm/22-long-context-and-efficient-attention)).

### Worked Cluster Sizing: Turning `6ND` Into Real H100 GPU-Days

Never divide `C` by the glossy marketing number on a GPU datasheet! An NVIDIA H100 SXM advertises **`989 TFLOPS`** (`9.89 × 10¹⁴` FLOPs/sec) of dense BF16 Tensor Core peak throughput (note: vendor sheets often headline *2× sparse* `1,979 TFLOPS`, which does not apply to dense LLM matrices!). In real distributed runs, communication collectives, memory-bandwidth stalls in RMSNorm/Softmax, and pipeline bubbles yield a **Model FLOPs Utilization (MFU)** of roughly **`40% to 55%`**.

Let's size an **8B-parameter model** (`N = 8 × 10⁹`) trained on **2 Trillion tokens** (`D = 2 × 10¹²`) on a **256-GPU H100 cluster** achieving **45% MFU**:

| Calculation Step | Formula | Arithmetic Substitution | Concrete Result |
| :--- | :--- | :--- | :--- |
| **1. Total Training Compute `C`** | `6 × N × D` | `6 × (8 × 10⁹) × (2 × 10¹²)` | **`9.60 × 10²²` FLOPs** |
| **2. Sustained FLOPs per H100** | `Peak_Dense_BF16 × MFU` | `(9.89 × 10¹⁴) × 0.45` | **`4.45 × 10¹⁴` FLOPs/sec** |
| **3. Cluster FLOPs/sec (256 GPUs)** | `256 × Sustained_per_GPU` | `256 × 4.45 × 10¹⁴` | **`1.139 × 10¹⁷` FLOPs/sec** |
| **4. Wall-Clock Seconds** | `C / Cluster_FLOPs_per_sec` | `9.60 × 10²² / 1.139 × 10¹⁷` | **`842,845` seconds** |
| **5. Total Cluster Wall-Clock** | `Seconds / 86,400` | `842,845 / 86,400` | **`~9.76 days`** (~60,000 H100 GPU-hours) |

*(Notice: if you enable full activation checkpointing at `8ND` instead of `6ND`, wall-clock climbs by 33% to **13.0 days**; and if an engineer accidentally quotes sparse datasheet TFLOPS with 100% MFU, they under-budget the run by **4.4×**, running out of money on Day 3!)*

---

## 2. Three Eras of LLM Scaling: Kaplan vs Chinchilla vs Inference-Optimal

Why did GPT-3 train 175B parameters on only 300B tokens (`1.7` tokens/param), Chinchilla train 70B parameters on 1.4T tokens (`20` tokens/param), and modern 8B models train on 15T tokens (`1,875` tokens/param)?

Because each era solved a different optimization question — and fixed an experimental trap in the previous one!

1. **Era 1 — Kaplan et al. (2020), *Scale Parameters Fast***: Early OpenAI experiments suggested that when compute increases 10×, you should increase model size `N` by `~5.5×` and token count `D` by only `~1.8×`. Why did their curve tilt so heavily toward giant models? Because they used a fixed cosine learning-rate decay horizon across partial runs rather than matching cosine decay length tightly to each exact token stopping point! That slightly penalized smaller models running longer. This recipe birthed giant, undertrained models like GPT-3 (175B), Gopher (280B), and MT-NLG (530B).
2. **Era 2 — Hoffmann et al. (2022, Chinchilla), *Scale `N` and `D` Equally***: DeepMind ran over 400 carefully tuned runs where every single model decayed its cosine LR cleanly down to its exact final step. They fitted the famous parametric loss curve `L(N, D) = E + A / N^alpha + B / D^beta`, where `E ≈ 1.69` nats is the irreducible entropy of natural text, and found **`alpha ≈ 0.50, beta ≈ 0.50`**. When you increase compute `C` by **100×**, you multiply `N` by **10×** and `D` by **10×**, holding **`D / N ≈ 20` tokens per parameter**. Chinchilla (70B on 1.4T tokens) decisively beat Gopher (280B on 300B tokens) at the exact same training compute while being **4× smaller to serve**!
3. **Era 3 — Modern Production Era (Llama 3, Qwen, Gemma), *Inference-Aware Overtraining***: Once open weights and billion-user chat products arrived, architects realized total cost is `C_total = C_train + C_inference`, where `C_inference ≈ 2 × N × D_served` over millions of daily queries. Furthermore, validation loss continues dropping smoothly along a power law well past 1,000 tokens per parameter! Today, labs deliberately spend extra training FLOPs "overtraining" compact **3B, 7B–8B, and 14B–32B** models on **10T to 18T+ tokens** (or distilling from larger teachers, [27 — Distillation and Synthetic Data](/llm/27-distillation-and-synthetic-data)) so the deployed checkpoint fits on a single GPU or consumer laptop with sub-20ms per-token latency.

### How Scaling Regimes Differ Today

| Scaling Regime | Typical `D / N` Ratio | Concrete Landmark Example | What It Optimizes For | What Breaks If You Pick It Wrong |
| :--- | :--- | :--- | :--- | :--- |
| **Kaplan / Giant Undertrained** | `1.5 – 5` tok/param | GPT-3 (`175B` on `300B` tok) | Early zero-shot capacity discovery when high-quality web tokens looked scarce | **Brutal serving cost** & worse quality than a 4× smaller Chinchilla model at equal train cost |
| **Chinchilla Compute-Optimal** | **`~20` tok/param** | Chinchilla (`70B` on `1.4T` tok) | **Minimum possible pretraining loss** for a fixed one-off training budget `C` *(or training a massive internal Teacher model only run offline for distillation!)* | Too large/slow if served directly to millions of low-latency chat users |
| **Moderate Overtraining** | `100 – 300` tok/param | Frontier `70B` models on `10T–15T` tok | Balancing flagship reasoning capacity against multi-GPU node serving limits (e.g., fitting FP8 on 1×H100/H200) | Diminishing returns per dollar if corpus quality drops on tail web scrapes |
| **Extreme Inference-Optimal** | **`1,000 – 3,000+` tok/param** | `7B–8B` on `15T` tok; `1B–3B` edge models | **Lowest $/token & fastest latency at massive serving scale** or on-device deployment | Small parameter bottleneck (`N`) eventually saturates on rare encyclopedic world-knowledge tail facts |

---

## 3. How Frontier Labs Actually Fit Scaling Laws: IsoFLOP Curves & `µP`

You should **never** blindly assume Chinchilla's exact `20` tokens/parameter constant applies unchanged to *your* custom architecture, *your* 128K-vocab tokenizer, or *your* heavy code+math data mix! A denser vocabulary tokenizer packs ~25% more text per token, shifting optimal `D/N`; code and math data carry higher multi-step reasoning leverage per token than noisy web forums.

Before launching a $10M flagship run, Staff Researchers spend **~1% of the budget** running an **IsoFLOP Sweep**:
1. Pick 4 to 5 small compute budgets (`C_1 = 10¹⁸`, `C_2 = 3 × 10¹⁸`, `C_3 = 10¹⁹`, `C_4 = 3 × 10¹⁹`, `C_5 = 10²⁰` FLOPs).
2. Inside *each* fixed FLOP slice `C_i`, train 5–7 models varying `N` (and setting `D = C_i / 6N`), giving each run its **full dedicated learning-rate schedule** down to its exact final step.
3. Plot final held-out validation loss (measured in **bits-per-byte**, so tokenizer differences cancel out!) against `log(N)` for each `C_i`. Each slice forms a clean **U-shaped parabola**: too small `N` on the left (capacity-starved), too large `N` on the right (token-starved), and a crisp minimum `N*(C_i)` at the bottom.
4. Fit a straight line through the U-curve minimums `(C_i, N*(C_i))` in log-log space to predict both the optimal `N*` and the exact expected validation loss `L*` at `C_target = 10²³` FLOPs — often matching the final flagship loss to within **`±0.02` nats**!

**Bonus Superpower — Maximal Update Parameterization (`µP`)**: One reason naive small-scale sweeps fail is that optimal `peak_lr` shifts as model width grows. By scaling hidden-layer initialization variances and per-layer learning rates inversely with width (`1 / d_model` under `µP`, or fitted width-LR power laws as in DeepSeek), labs tune learning rate and batch schedules tightly on tiny **50M–100M proxy models** and transfer the winning hyperparameters zero-shot to **70B+** without guessing!

💡 **In plain English**: Before you spend $10M pretraining an 8B model, spend $200K pretraining a 100M model with the same recipe. Fit a curve through 5 small runs showing which size is loss-optimal at each compute budget. Extrapolate that curve to predict your big run's optimal size. Mistakes at small scale cost hours, not weeks.

---

## 4. The Data Wall, Multi-Epoch Decay, and Synthetic Data

What happens when your compute budget demands **15 Trillion high-quality tokens**, and your filtered deduplicated web + code + book pipeline ([15 — Pretraining Data Pipelines](/llm/15-pretraining-data-pipelines)) only yields **4 Trillion clean unique tokens**? You have hit the **Data Wall**.

Muennighoff et al. ("Scaling Data-Constrained Language Models") measured what happens when you simply repeat the same tokens across multiple epochs instead of feeding fresh unique tokens:
- **Up to ~4 epochs**: Repeating high-quality data continues lowering validation loss nearly as well as fresh data (with slight diminishing returns by epoch 4).
- **Past 4–8+ epochs**: Marginal gains collapse rapidly toward zero! Worse, repeating tiny specialized subsets (like clean math or Wikipedia) 20+ times causes **memorization spikes** and degrades generalization while leaving overall pretraining loss flat.

How do frontier labs break past the Data Wall today without poisoning the model on 15 epochs of duplicate web text or uncurated junk?
1. **Quality-Tiered Epoching**: Run noisy general web Crawl once (1 epoch), clean technical web/code 2–3 epochs, and pristine curated math/reference corpora 3–4 epochs — especially concentrated during the final WSD cooldown phase ([18 — Optimizers, Schedules, and Training Dynamics](/llm/18-optimizers-schedules-and-dynamics)).
2. **Rewriting & Synthetic Reasoning Traces**: Use strong existing models + code/math verifiers to rewrite messy raw web documents into textbook-grade explanations and generate novel verified problem-solution chains ([27 — Distillation and Synthetic Data](/llm/27-distillation-and-synthetic-data)), genuinely adding fresh reasoning signal rather than byte-identical memorization.
3. **Architecture Multiplication (MoE)**: Instead of scaling dense compute endlessly on limited data, switch to sparse Mixture-of-Experts ([21 — Mixture of Experts](/llm/21-mixture-of-experts)), which extracts substantially lower perplexity from every token at the same active FLOP budget.

---

## 5. Worked End-to-End Decision Study: Chinchilla-Optimal vs Inference-Optimal Lifetime Economics

Let's work through the exact dollar-and-FLOP spreadsheet a Staff LLM Architect presents to executive leadership when deciding between a **Chinchilla-Optimal 32B model** and an **Overtrained Inference-Optimal 8B model**.

Suppose both candidates target roughly comparable downstream general assistant quality (a well-overtrained 8B on 12T high-quality + synthetic tokens vs a Chinchilla-style 32B on ~750B tokens — note that while 32B retains deeper raw world-knowledge memorization, 8B on 12T tokens matches or beats under/Chinchilla-trained 20B–30B baselines on many coding, instruction, and reasoning benchmarks):

| Economic & Compute Metric | Plan Alpha: Chinchilla-Style `32B` (`D = 640B` tok, `20` tok/param) | Plan Beta: Inference-Optimal `8B` (`D = 12,000B` tok, `1,500` tok/param) | Winner & Operational Impact |
| :--- | :--- | :--- | :--- |
| **1. Pretraining FLOPs (`C_train ≈ 6ND`)** | `6 × 32B × 640B` = **`1.23 × 10²³` FLOPs** | `6 × 8B × 12,000B` = **`5.76 × 10²³` FLOPs** | **Plan Alpha is 4.7× cheaper to pretrain!** |
| **2. Pretraining Cost** *(at ~45% MFU on H100s @ ~$2.50/GPU-hr)* | ~77,000 GPU-hrs ≈ **`$192,500`** | ~360,000 GPU-hrs ≈ **`$900,000`** | Plan Beta costs **`+$707,500` more upfront** |
| **3. BF16 / FP8 Serving Weight Memory** | `64 GB` (BF16) / `32 GB` (FP8) | **`16 GB` (BF16) / `8 GB` (FP8)** | Plan Beta leaves **4× more VRAM for huge KV cache batches** on 1 GPU! |
| **4. Year-1 Serving Volume (`100B` tok/day = `36.5T` tok/yr)** | `C_serve ≈ 2 × 32B × 36.5T` = **`2.34 × 10²⁴` FLOPs** | `C_serve ≈ 2 × 8B × 36.5T` = **`5.84 × 10²³` FLOPs** | **Serving FLOPs exceed training FLOPs!** Plan Beta cuts serving compute & HBM traffic by **4×+** |
| **5. Estimated Year-1 Serving Fleet Cost** *(accounting for ~20% serving MFU & latency SLAs)* | **~$3,200,000 / year** | **~$800,000 / year** | Plan Beta saves **`$2,400,000` in Year 1 serving!** |
| **6. Total Year-1 Cost (`Train + Serve`)** | **`~$3,392,500`** (plus 2–3× slower user TPOT latency) | **`~$1,700,000`** (with crisp single-GPU latency + local edge deployment!) | **Plan Beta saves ~$1.69M net in Year 1 alone!** |

Look at Line 4 and Line 6:
- If you are an **academic research lab** publishing one paper with zero production traffic (`D_served ≈ 0`), **Plan Alpha (Chinchilla `20` tok/param)** gives you the strongest model for `$192.5K`.
- If you are **deploying an API, mobile/laptop model, or high-volume product** (`D_served ≫ D_train`), **Plan Beta (Inference-Optimal Overtraining)** pays back its extra `$707.5K` training bill in **less than 4 months of traffic** and runs 2–4× faster for every user!

### Test-Time Compute Scaling: The Second Scaling Curve

Since 2024–2026 (with reasoning models trained via [26 — Alignment: RLHF, DPO, and GRPO](/llm/26-alignment-rlhf-dpo-grpo)), LLM architects manage **two orthogonal compute scaling curves**:
1. **Train-Time Compute (`C_train ≈ 6ND`)**: Bakes compressed world knowledge, abstractions, and strong intuitive priors into parameter weights `N`.
2. **Test-Time Inference Compute (`C_test ≈ 2 × N × Tokens_Thought`)**: Lets a smaller model generate 2,000 to 16,000 internal chain-of-thought verification tokens (or parallel majority/verifier search rollouts) on hard math, debugging, and planning queries while spending only 50 tokens on easy `"Summarize this email"` queries! Dynamic test-time scaling means an inference-optimal **14B–32B** reasoning model thinking for 4,000 tokens regularly outperforms a giant **400B** model answering in one immediate pass — while keeping average cost across easy + hard traffic dramatically lower.

💡 **In plain English**: You have two dials for intelligence. Dial 1 (weights) is what you pay for training. Dial 2 (thinking tokens) is what you pay at inference. Modern frontier models deliberately turn Dial 1 down and Dial 2 up — a smaller model that *thinks longer* at inference often beats a bigger model that answers instantly.

---

## 6. Why Naive Small-Run Extrapolations Fail: The 5 Budget Traps

Even experienced teams lose millions of dollars when they fit a quick power law on three toy runs (`10M`, `30M`, `100M`) and extrapolate straight out to `30B`. Guard every scaling study against these five classic traps:

| Extrapolation Trap | What Happens Mechanically | How Frontier Teams Prevent It |
| :--- | :--- | :--- |
| **1. Un-Annealed Intermediate Snapshots** | Reading loss at step `10k`, `30k`, and `100k` off one long run treats high-LR mid-flight points as "optimal" small budgets, tilting the slope toward huge undertrained `N`! | Give **every budget point** its own complete decay to `min_lr` (or branch dedicated WSD cooldowns at `10k`, `30k`, `100k`!). |
| **2. Fixed Hyperparameters Across Widths** | Keeping `peak_lr = 6e-4` and `batch = 256K` tokens fixed from `50M` up to `3B` makes larger proxies diverge or underperform, falsely flattening the `N` scaling exponent! | Scale `peak_lr` and critical token batch size systematically with width/compute (via **`µP`** or fitted `LR(C)` / `Batch(C)` power laws). |
| **3. Embedding Parameter Distortion** | With a `128K` vocab (`d = 768`), embeddings are `~100M` params (`>65%` of a `150M` model vs `<1.5%` of a `70B` model), warping `log(N)` linearity at small scale! | Fit scaling laws strictly against **non-embedding matmul parameters** (or active FFN+Attention FLOPs). |
| **4. Evaluation Noise & Contamination** | Tiny `50M` models score near random noise on downstream Q&A, while web-scraped validation sets leak into larger models, bending the curve downward artificially. | Fit power laws on decontaminated, low-variance multi-domain **held-out Bits-Per-Byte (BPB)** over ≥10M eval tokens ([32 — Evaluation, Benchmarks, and Contamination](/llm/32-evaluation-benchmarks-and-contamination)). |
| **5. Ignoring Context-Length Phase Shifts** | Fitting `6ND` at `seq_len = 2,048` and switching mid-run to `seq_len = 65,536` drops token throughput by `2.5×–4×` as quadratic attention takes over. | Budget pretraining (`4K–8K` context) and long-context extension (`32K–128K+` context) as **separate FLOP line items** ([22 — Long Context and Efficient Attention](/llm/22-long-context-and-efficient-attention)). |

---

## 💡 Tips & Tricks

- **Bits-Per-Byte (BPB) Over Token Loss**: Never compare cross-entropy token loss across two runs that use different tokenizers! A 32K-vocab tokenizer breaks text into more, easier-to-predict pieces (artificially lower per-token loss) than a 128K-vocab tokenizer. Always multiply total nats by `1 / ln(2)` and divide by raw UTF-8 byte count (**BPB**) when running scaling experiments.
- **Count Non-Embedding Parameters for Small Proxies**: In a tiny 40M proxy model with a 128K vocabulary and `d_model = 512`, embeddings alone account for `65M+` parameters that only perform a table lookup (zero forward matmul FLOPs on input!). Always define `N` as **non-embedding parameters** (or subtract input lookup embeddings) when fitting small-scale IsoFLOP curves, or your low-end slope will warp violently.
- **Match Teacher vs Student Regimes**: If you are training an internal giant **Teacher** model purely to generate 50B synthetic distillation tokens offline, size it **near Chinchilla (~20–40 tok/param)** to get maximum intelligence per dollar of training compute. Size the deployed **Student** model **inference-optimally (500–2,000+ tok/param)**.
- **Budget 1–2% for Scaling Sweeps**: Spending $100K on systematic small IsoFLOP + `µP` sweeps before a $10M pretraining run regularly discovers a data-mix or LR shift worth 20–30% effective compute ($2M–$3M saved!).
- **Account for Checkpointing & Long Context in GPU-Hours**: Multiply `6ND` by **`1.33×`** (`8ND`) if using full-block activation checkpointing, and add `12 × L × D × seq_len × d_model` explicitly during any 32K–128K long-context extension phase.

---

## ⚠️ Edge Cases & Gotchas

- **Datasheet Sparse TFLOPS Fantasy**: GPU spec sheets routinely print **2:4 structured sparsity** TFLOPS (e.g., `1,979 TFLOPS` BF16 on H100) in large bold font. Dense LLM matrix multiplies peak at half that (`989 TFLOPS`), and real cluster MFU achieves ~40–55% of *that* (`~400–540 TFLOPS`). Sizing schedules against datasheet numbers misses delivery deadlines by **4×**.
- **Stopping Proxy Sweeps Early off One Shared Cosine Curve**: The exact mistake that skewed early pre-Chinchilla plots! You cannot take a single 100,000-step run and read points at step `10,000`, `30,000`, and `100,000` as three optimal scaling data points — at step `10,000` the learning rate is still high and un-annealed! Every point on a valid scaling curve must reach the annealed end of its own schedule (or branch its own dedicated WSD cooldown).
- **Plugging MoE Total Parameters Into `6ND`**: DeepSeek-V3 has **671B total parameters**, yet activates only **37B parameters** per token. Plugging `N = 671B` into `6ND` overestimates its training FLOPs by **18×**! For sparse MoE, `C ≈ 6 × N_active × D` ([21 — Mixture of Experts](/llm/21-mixture-of-experts)).
- **"Emergent" Discontinuous Metric Traps**: Downstream multiple-choice accuracy (like MMLU 4-way A/B/C/D) often looks flat near random-chance `25%` across small models and then "jumps" steeply past a threshold scale. That discontinuity is usually an artifact of harsh exact-match scoring; underlying log-likelihood / cross-entropy loss of the correct answer token improves smoothly along the power law the whole way! Fit scaling projections on continuous **target log-loss**, not brittle accuracy thresholds ([32 — Evaluation, Benchmarks, and Contamination](/llm/32-evaluation-benchmarks-and-contamination)).
- **Ignoring Post-Quantization Capacity Floors**: An aggressively overtrained 3B model might tie a moderately trained 7B model in BF16, yet suffer far worse perplexity degradation when quantized down to **INT4** ([30 — Quantization and Compression](/llm/30-quantization-and-compression)) because every parameter in the overtrained 3B model is packed to near-maximum information density!

---

## 🧠 Quick Quiz

Your VP of Infrastructure asks you to review a proposal for a new code-assistant base model. The proposal states:
- Model size: **15B dense parameters**
- Dataset: **300B unique clean code tokens**, repeated for **10 epochs** so `D = 3.0 Trillion tokens` (`200` tokens/param)
- Cluster: **128 × H100 GPUs** for **10.0 days**, calculated using `C = 6 × (15 × 10⁹) × (3 × 10¹²) = 2.7 × 10²³` FLOPs divided by `128 × 1,979 TFLOPS = 2.53 × 10¹⁷` FLOPs/sec (`≈ 12.3 days`, rounded optimistically to 10 days with full activation checkpointing turned on!).

Identify **three critical flaws** in this proposal before the company signs the cloud contract.

<details>
<summary>Answer</summary>

1. **Flaw 1 — 4.5×–6× Cluster Schedule Underestimation (Sparse TFLOPS + Missing MFU + Checkpointing Tax)**: The author plugged in H100's *2:4 sparse* peak (`1,979 TFLOPS`) at **100% MFU** and forgot that full activation checkpointing raises compute from `6ND` to **`8ND`** (`3.6 × 10²³` FLOPs)! In reality, dense H100 peak is `989 TFLOPS`, and at a realistic `45%` MFU (`445 TFLOPS` sustained), 128 GPUs deliver `5.70 × 10¹⁶` FLOPs/sec. Even at `6ND`, the run takes **~54.8 days** — and with full activation checkpointing (`8ND`), **~73 days**, not 10 days!
2. **Flaw 2 — 10-Epoch Repetition Past the Data Wall**: Repeating 300B tokens **10 times** does *not* behave like 3.0T fresh tokens. Past ~4 epochs, validation improvements stall sharply and the 15B model begins memorizing boilerplate files verbatim, wasting more than half the GPU budget.
3. **Flaw 3 — Better Budget Reallocation**: Instead of burning 10 epochs on 300B code tokens, expand the data mix to ~1.2T+ unique tokens (mixing high-quality technical web, math, documentation, and verified synthetic code traces at ≤3–4 epochs on top-tier code) — or train a smaller **7B–8B** (or sparse MoE) footprint if cluster time is strictly capped at 10–14 days.

</details>
