---
title: "21 — Mixture of Experts (MoE)"
description: "How sparse Mixture-of-Experts decouples model knowledge (total parameters) from per-token compute (active parameters), router math, fine-grained + shared experts, auxiliary-loss-free load balancing, and training vs serving tradeoffs."
section: "Scale"
tags: ["moe", "mixture-of-experts", "router", "load-balancing", "expert-parallelism", "sparse-models"]
---

# 21 — Mixture of Experts (MoE)

💡 **In plain English**: MoE decouples *knowledge capacity* (total parameters, you pay VRAM for this) from *inference compute* (active parameters per token, you pay FLOPs for this). A Router scores each token against 8-64 experts and dispatches the top-k. The catch: (1) at batch=1 decode, only 13B of 47B weights stream each step, but at batch=32, nearly ALL 47B wake up; (2) routing can collapse to 2 hot experts unless you use an auxiliary balance loss or DeepSeek-style bias adjustment.

In [20 — Scaling Laws and Compute Budgets](/llm/20-scaling-laws-and-compute-budgets), we hit an uncomfortable fundamental rule of dense Transformers: **`C ≈ 6ND` locks knowledge capacity (`N`) and compute cost (`C`) together in handcuffs**. Every time a dense 70B model reads the simple word `"the"`, all 70 billion parameters wake up and burn floating-point multiplications — the exact same biology, Rust compiler, legal contract, and multivariable calculus weights fire on every single token!

What if a model could store **600+ billion parameters** of encyclopedic knowledge and specialized reasoning circuits in memory, yet wake up only **35 billion relevant parameters** for any single token?

That is **Sparse Mixture of Experts (MoE)** — the architecture behind Mixtral 8×7B, Qwen-MoE, and frontier titans like DeepSeek-V3. By replacing each dense Feed-Forward Network (FFN / SwiGLU) block with a bank of `E` independent expert FFNs and a lightweight **Router** that dispatches each token to just the top `k` specialists, MoE shatters the dense scaling trade-off: you get near-giant-model perplexity at a fraction of the training FLOPs per token.

Yet MoE introduces an entirely new class of engineering hazards. Left unconstrained, routers suffer **expert collapse** within a few hundred steps — sending 99% of tokens to two overworked experts while dozens of others die cold. And at deployment time, a Staff Architect never forgets the catch: **sparse compute does not mean sparse memory**.

::request-flow{steps="Token Vector (d_model)/Router Gate & Top-k/All-to-All Expert FFNs/Weighted Sum + Shared Expert" actions="Score & Balance,Dispatch,Combine" notes="Project the token hidden state into E expert scores, apply softmax/sigmoid, and add dynamic load-balancing biases to pick top-k experts.|Route each token across GPUs (All-to-All) to the specific devices hosting its k chosen specialist SwiGLU matrices.|Run only k active experts out of E total experts per token, keeping training FLOPs low while total capacity stays huge.|Multiply each chosen expert output by its normalized router weight, sum them with any always-on Shared Expert, and add back to the residual stream."}
::

::scale-bars{title="Top-2 router softmax gate share for one token (E = 4)" bars="Expert 0 - Python & Systems Syntax,65.3,selected Slot 1 (gate weight 0.731)|Expert 2 - Algebraic Math Logic,24,selected Slot 2 (gate weight 0.269)|Expert 1 - Conversational Prose,7.2,skipped (0 FLOPs)|Expert 3 - Multilingual Translation,3.5,skipped (0 FLOPs)"}
::

## Quick Thought Experiment

Consider two open-weight style checkpoints:
- **Model Dense-13B**: A standard dense Transformer with **13B parameters** (all 13B active on every token).
- **Model MoE-47B (8×7B Top-2)**: A sparse MoE model with **47B total parameters**, activating **13B parameters** per token (`k = 2` active experts out of `E = 8` per layer, plus shared dense attention and embeddings).

Answer two questions in BF16 (`2` bytes per parameter):
1. During **pretraining** on 2 Trillion tokens, how do their total **FLOPs** compare?
2. During **single-user local chat (`batch_size = 1`)**, how much **VRAM** do you need just to load the weights of each model — and why isn't MoE-47B 3.6× faster than a dense 47B model when generating one token at a time?

<details>
<summary>Check your reasoning</summary>

1. **Pretraining FLOPs**: Nearly **identical**! Both models activate `~13B` parameters per token (`C ≈ 6 × 13B × 2T ≈ 1.56 × 10²³` FLOPs, plus tiny router and all-to-all communication overhead for the MoE). Yet because MoE-47B has `3.6×` more parameter capacity to store distinct domain features without interference, it achieves dramatically better validation loss (often rivalling a dense 30B–34B model trained for 2.5× the cost!).
2. **VRAM & Single-User Decode Speed**:
   - **Resident VRAM**: Dense-13B needs **`26 GB`** for weights (`13B × 2B`), fitting on a single 32 GB GPU. MoE-47B needs **`94 GB`** (`47B × 2B`) — requiring **two 80 GB GPUs** (or 4-bit quantization to ~24 GB), because you don't know which 2 experts the *next* token will pick until runtime, so **all 8 experts in every layer must sit ready in HBM**!
   - **Why `batch_size = 1` saves bandwidth, while `batch_size = 32` slows down**: For *one* single token, MoE-47B only reads `13B × 2B = 26 GB` of weights from HBM into compute cores (matching Dense-13B's decode speed!). However, as soon as you batch **16 or 32 concurrent user tokens**, different tokens in the batch pick *different* pairs of experts — quickly waking up **all 8 experts** across the batch, forcing the GPU to stream all **94 GB** of weights from HBM every step while still doing only 13B-worth of math per token!

</details>

---

## 1. Inside an MoE Transformer Block: Concrete Parameter & Routing Math

Where does Mixture-of-Experts live inside a Transformer? Almost always in the **Feed-Forward Network (FFN / SwiGLU)** sublayer! Self-attention (`Q, K, V, O`, RoPE, and KV cache) usually stays **dense** (shared by every token) so tokens can communicate freely across the sequence without fragmented KV caches, while the FFN — which holds roughly two-thirds of a dense Transformer's parameters and acts like a massive key-value memory bank — splits into `E` parallel experts.

### Tracing One Token Through a Top-2 Router by Hand

Suppose our hidden vector `x` (`d_model = 4,096`) exits the post-attention RMSNorm and enters an MoE layer with **`E = 4` experts** and **`k = 2` active slots**. A tiny linear router matrix `W_router` (`4,096 × 4` — just `16,384` parameters!) computes four raw scores (logits) for this token:

| Expert ID | Specialization Emerged During Training | Raw Router Logit | Softmax Probability (`P_i`) | Selected in Top-2? | Renormalized Gate Weight (`w_i`) |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **Expert 0** | Python & Systems Syntax | **`2.40`** | `0.653` | **✅ Yes (Slot 1)** | `0.653 / (0.653 + 0.240)` = **`0.731`** |
| **Expert 1** | Conversational Prose | `0.20` | `0.072` | ❌ Skipped (`0` FLOPs) | `0.000` |
| **Expert 2** | Algebraic / Math Logic | **`1.40`** | `0.240` | **✅ Yes (Slot 2)** | `0.240 / (0.653 + 0.240)` = **`0.269`** |
| **Expert 3** | Multilingual Translation | `-0.50` | `0.035` | ❌ Skipped (`0` FLOPs) | `0.000` |

Watch what happens next:
1. **Expert 1 and Expert 3 never execute** on this token. Their SwiGLU matrices aren't multiplied at all.
2. **Expert 0** computes `SwiGLU_0(x)` and **Expert 2** computes `SwiGLU_2(x)`.
3. The MoE output combines them smoothly: **`y = 0.731 × SwiGLU_0(x) + 0.269 × SwiGLU_2(x)`**, which is added straight back into the residual stream!
4. **How does the Router learn if `Top-2` is a discrete choice?** While the *selection* of `{0, 2}` is discrete, the scalar weights `0.731` and `0.269` multiply the expert vectors directly! Backpropagation differentiates right through `0.731` and `0.269` back into the router's softmax logits: if `SwiGLU_0(x)` lowered cross-entropy loss more than `SwiGLU_2(x)`, gradient descent pushes Expert 0's router score up and Expert 2's down! *(And why `k ≥ 2` beats `k = 1`: comparing at least two experts on the same token gives the router a direct relative contrast gradient on every single step!)*

### Why Mixtral "8×7B" Is Actually 47B, Not 56B!

Beginners hear `"8 × 7B"` and multiply `8 × 7 = 56B`. Let's check the actual component breakdown of a 32-layer `d_model = 4,096`, `d_ff = 14,336` GQA + SwiGLU architecture with `E = 8, k = 2`:

| Component | Shared or Duplicated ×8? | Parameters Across 32 Layers | Active per Token (`k = 2`) |
| :--- | :--- | :--- | :--- |
| **Embeddings + LM Head + RMSNorms** | Shared (`1×`) | `~0.26 B` | `~0.26 B` |
| **GQA Self-Attention (`Q, K, V, O`)** | Shared (`1×`) | `~1.34 B` | `~1.34 B` |
| **32 Routers (`4,096 × 8` each)** | Shared (`1×`) | `~0.001 B` (1M params!) | `~0.001 B` |
| **SwiGLU Experts (`3 × 4,096 × 14,336` = `176M` each)** | **Duplicated `8×` per layer** (`256` total experts) | **`~45.1 B`** (`5.64B × 8`) | **`~11.3 B`** (`5.64B × 2`) |
| **Grand Total** | — | **`~46.7 B` Total** | **`~12.9 B` Active** |

Because embeddings and attention (`~1.6B`) are **not** duplicated 8 times, only the `5.64B` FFN stack multiplies by 8 (`45.1B + 1.6B ≈ 46.7B`). Always separate **Shared Dense Overhead** from **Replicated Expert Capacity** when sizing an MoE!

---

## 2. Evolution of MoE Architectures: From Coarse Top-2 to Fine-Grained + Shared Experts

Early MoE models simply cloned the giant dense FFN 8 or 16 times ("Coarse-Grained MoE"). Modern frontier MoEs (Qwen2.5/3-MoE, DeepSeek-V2/V3) transformed MoE quality with two structural breakthroughs:

1. **Fine-Grained Experts (Segmented FFNs)**: Instead of `E = 8` giant experts picking `k = 2` (`28` combinations), split each expert's intermediate dimension `d_ff` into `4×` or `8×` smaller slices — creating **`E = 64` or `E = 256` compact experts** and activating **`k = 8` per token**! Total parameters and active FLOPs stay **100% identical**, yet combinatorial expressiveness leaps from `8 choose 2 = 28` possible expert pairings to **`64 choose 8 = 4.4 billion`** (or `256 choose 8 = 4.1 × 10¹⁴`!) unique specialist combinations per token! A Rust-async-SQL-error token can simultaneously assemble micro-experts for Rust lifetimes, async state machines, SQL parsing, and stack-trace formatting.
2. **Always-On Shared Experts**: In a pure routed MoE, common linguistic glue (basic grammar, residual formatting, punctuation transitions) gets wastefully re-learned redundantly inside *every* routed expert so no token breaks regardless of where it routes. Adding **1 or 2 Dedicated Shared Experts** that *every token always passes through* (`y = SharedExpert(x) + Sum_top_k(w_i × RoutedExpert_i(x))`) frees all 64–256 routed experts to become razor-sharp domain specialists without wasting capacity duplicating basic English syntax!

| MoE Generation | Typical `E` (Total) & `k` (Active) | Shared Expert? | Load Balancing Method | Representative Models & Tradeoff |
| :--- | :--- | :--- | :--- | :--- |
| **Switch Top-1** | `E = 64–128`, `k = 1` | No | Classic `alpha × AuxLoss` + strict capacity token dropping | Fast communication, but `k=1` struggles with router gradient stability and dropped tokens hurt reasoning |
| **Coarse Top-2** | `E = 8` or `16`, `k = 2` | No | Auxiliary Load-Balancing Loss + Router Z-Loss | **Mixtral 8×7B / 8×22B**: Simple to serve & shard across 8 GPUs; limited combinatorial specialization (`28` pairs) |
| **Fine-Grained + Shared (Aux-Loss)** | `E = 64`, `k = 6–8` | **Yes (1–2)** | Auxiliary Balance Loss (token/device level) | **Qwen-MoE / DeepSeek-V2**: Huge perplexity jump per active FLOP; requires tuned grouped-GEMM kernels |
| **Fine-Grained + Aux-Loss-Free** | `E = 256`, `k = 8` | **Yes (1)** | **Dynamic Per-Expert Bias (`b_i`)** without interfering gradient loss! | **DeepSeek-V3**: Zero interference between language loss and balance penalty; zero dropped tokens during training |

---

## 3. Router Collapse & How Auxiliary-Loss-Free Balancing Solved a Decade-Old Dilemma

Why do routers collapse naturally without intervention?

Picture Step 10 of pretraining. By pure random initialization luck, **Expert 3** produces slightly cleaner gradients than Experts 0, 1, and 2 on the first few batches.
- At Step 11, Expert 3 is slightly better trained than its peers, so the router assigns higher scores to Expert 3.
- Because Expert 3 now receives 60% of the batch's tokens, it gets **6× more gradient updates** than the other experts, becoming *dramatically* better by Step 100!
- By Step 500, this rich-get-richer feedback loop locks in **100% Expert Collapse**: Expert 3 (and maybe one runner-up for `k=2`) processes every single token in the language, while the remaining `E - 2` experts sit completely frozen with zero traffic. You paid VRAM for a 47B model and silently trained a 13B dense model!

### Classic Auxiliary Balance Loss (and Its Hidden Flaw)

Historically (GShard / Switch / Mixtral), engineers prevented collapse by adding an **Auxiliary Load-Balancing Loss** to cross-entropy:
- Let `f_i` = actual fraction of batch tokens routed to Expert `i` (target: `1 / E` under top-1, or `k / E` overall).
- Let `P_i` = average router probability mass assigned to Expert `i` across the batch (target: `1 / E`).
- **`L_aux = alpha × E × Sum(f_i × P_i)`** (minimized at `1.0` when load is perfectly uniform across all `E` experts, plus an optional **Router Z-Loss** `log(Sum(exp(logit)))²` to stop huge router logits from overflowing BF16!).

**The Dilemma**: `L_aux` pushes gradients into the backbone that *fight* the language-modeling objective! Set `alpha` too small (`0.0001`), and experts collapse anyway, stranding idle GPUs. Set `alpha` too large (`0.05`), and you force the router to dump Python code tokens into the French poetry expert just to keep batch counters artificially equal — **degrading model perplexity**!

### Modern Solution: Auxiliary-Loss-Free Dynamic Bias Balancing

Frontier architectures like DeepSeek-V3 eliminated `L_aux` gradients from main routing altogether using a remarkably clean control-loop feedback mechanism:
1. Keep a non-differentiable scalar **routing bias `b_i`** (initialized to `0.0`) for each expert `i`.
2. When choosing which top-`k` experts win a token, pick the highest **`score_i + b_i`** — **but when multiplying the chosen expert outputs, multiply purely by the original unbiased `score_i`**!
3. After each optimizer step, inspect actual token counts across the cluster: if Expert `i` received **more** than average load, subtract a tiny step `gamma` (e.g., `0.001`) from `b_i` to make it slightly harder to enter next step; if Expert `i` was **underloaded**, add `+gamma` to `b_i`.

Because `b_i` adjusts selection thresholds dynamically without injecting fake auxiliary gradients into the Transformer's representations, **load stays balanced across hundreds of GPUs with zero token dropping and noticeably stronger language-modeling accuracy**!

### Concrete Math Walkthrough: Watching Auxiliary-Loss-Free Bias Balancing Rescue a Collapsing Router

Let's watch **`E = 4` experts (`k = 1` for simplicity)** over two consecutive steps with bias step size `gamma = 0.15` across a batch of `100` tokens (ideal balanced target = **`25` tokens per expert**):

| Step & Stage | Expert 0 (Overloaded!) | Expert 1 | Expert 2 | Expert 3 (Starving!) | What Happens Mechanically |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **Step 1: Initial Bias `b_i`** | `0.00` | `0.00` | `0.00` | `0.00` | All biases start neutral |
| **Step 1: Typical Token Score `s_i`** | `0.72` | `0.58` | `0.55` | `0.48` | Expert 0 has a slight early lead |
| **Step 1: Actual Token Load** | **`64` tokens** *(> 25!)* | **`18` tokens** *(< 25)* | **`15` tokens** *(< 25)* | **`3` tokens** *(< 25!)* | Severe early skew toward Expert 0 |
| **Bias Update Rule** | Overloaded → `b_0 - 0.15` | Underloaded → `b_1 + 0.15` | Underloaded → `b_2 + 0.15` | Underloaded → `b_3 + 0.15` | Pure counter check — zero noisy gradients! |
| **Step 2: Updated Bias `b_i`** | **`-0.15`** | **`+0.15`** | **`+0.15`** | **`+0.15`** | Selection threshold shifts! |
| **Step 2: Selection Score (`s_i + b_i`)** | `0.72 - 0.15` = **`0.57`** | `0.58 + 0.15` = **`0.73` (Wins!)** | `0.55 + 0.15` = **`0.70`** | `0.48 + 0.15` = **`0.63`** | Borderline tokens (`0.72` vs `0.58`) shift cleanly to Expert 1, while high-confidence Expert 0 tokens (`s_0 = 0.95`) still stay on Expert 0! |
| **Step 2: Gate Multiplier Applied** | Uses raw `s_0` (`0.72`), **not** `0.57`! | Uses raw `s_1` (`0.58`), **not** `0.73`! | Uses raw `s_2` (`0.55`) | Uses raw `s_3` (`0.48`) | Forward output magnitude stays true to learned affinity! |

Look how surgical that separation is: `s_i + b_i` decides *who gets hired for this token*, so truly passionate high-affinity tokens (`s_0 = 0.95`) still reach Expert 0 while borderline generalist tokens spill over to underutilized experts — and the actual hidden state multiplies by pure `s_i` so `b_i` never corrupts activation magnitudes!

---

## 4. Expert Parallelism (EP), Token Dropping, and Inference Reality

How do you distribute 256 experts across 64 GPUs without drowning in network traffic?

### Expert Parallelism (EP) & All-to-All Dispatch

In dense Data Parallelism, every GPU holds a full copy (or FSDP shard) of the same layers. In **Expert Parallelism (EP)** across, say, 8 GPUs for an `E = 64` layer, GPU 0 owns **Experts 0–7**, GPU 1 owns **Experts 8–15**, ..., and GPU 7 owns **Experts 56–63**:
1. Every GPU runs shared self-attention locally on its own tokens, then runs the tiny local router.
2. **All-to-All Dispatch**: Tokens fly across NVLink / InfiniBand to whichever GPUs host their `k` chosen experts.
3. **Grouped GEMM**: Each GPU packs all incoming tokens per local expert into contiguous matrices and executes its 8 experts at high Tensor Core efficiency.
4. **All-to-All Combine**: Expert outputs fly back to their originating GPUs to be weighted, summed, and added to the residual stream.

Look at why load imbalance is a **cluster-wide straggler disaster**: synchronization at Step 4 cannot finish until the **single most overloaded GPU** completes its GEMMs! If GPU 3 gets `3×` average traffic while seven GPUs sit at `0.7×`, your entire 64-GPU cluster runs **3× slower**! (To limit worst-case memory spikes, older pipelines enforced a strict buffer size `Capacity = capacity_factor × (Tokens × k / E)` with `capacity_factor ≈ 1.25` and **dropped** any overflow tokens straight across the skip connection — a trick you must disable or avoid at inference time!)

### Dense vs MoE Inference Economics Across Batch Sizes

Never judge an MoE's serving speed without asking **"At what batch concurrency?"** Recall that LLM token generation (decode) is **HBM memory-bandwidth bound** at low concurrency and transitions toward **compute-bound** at high concurrency ([29 — Inference Systems: KV Cache, Batching, and Speculation](/llm/29-inference-systems-kv-batching-speculation)):

| Serving Scenario (MoE-47B, `E=8, k=2`, `13B` Active in BF16 = `94 GB` Total Weights) | Unique Experts Touched Across the Step | Weight Bytes Streamed from HBM per Step | Speed & Cost Verdict |
| :--- | :--- | :--- | :--- |
| **Local Single User (`Batch = 1` token)** | Exactly `2 / 8` experts per layer | **~26 GB** (`13B × 2B`) | **Blazing fast!** Generates tokens as fast as a 13B dense model (once you buy 96+ GB RAM/VRAM to hold the idle experts!) |
| **Medium API Traffic (`Batch = 32` tokens)** | Almost all `8 / 8` experts get hit by *at least one* of the 32 tokens (`1 - (6/8)³² ≈ 99.99%`!) | **~94 GB** (`47B × 2B`)! | **Bandwidth shock!** Every decode step streams all 94 GB of weights, slowing per-step latency toward a 47B dense model unless batch grows much larger! |
| **Massive Production Cluster (`Batch = 512+` with EP + Prefill/Decode Disaggregation)** | `8 / 8` experts, each packed with `~128+` tokens (`512 × 2 / 8`) | ~94 GB amortized across 512 tokens (**Compute-bound!**) | **Massive throughput win!** Each expert GEMM gets thick matrices (`128+` rows), realizing the full `3.6×` FLOP advantage over a 47B dense model! |

---

## 5. When to Build Dense vs MoE: An Architect's Decision Matrix

Newcomers often ask: *"If MoE wins so decisively on perplexity per training FLOP, why does anyone still pretrain dense 7B, 8B, 14B, or 32B models?"* Because **total resident RAM** and **distributed communication complexity** dictate where a model can physically live!

| Deployment / Training Target | Recommended Architecture | Concrete Sizing Example | Why the Alternative Fails Here |
| :--- | :--- | :--- | :--- |
| **Mobile, Laptop, or Single Consumer GPU (`8–24 GB` VRAM)** | **Dense Overtrained** *(or compact fine-grained MoE like `30B-A3B` on 24–32 GB unified Apple Silicon RAM)* | Dense `8B` INT4 = **`~4.5 GB` weights** (runs anywhere!) vs MoE `47B-A13B` INT4 = **`~24 GB` weights** | Consumer GPUs are strictly **VRAM-capacity capped**: if idle experts don't fit in VRAM, PCIe offloading to CPU RAM slows decode by 10×! |
| **Single-Server Enterprise Appliance (`1–2 × 80 GB` GPUs, moderate batch `8–32`)** | **Dense `14B–32B`** (FP8) | Dense `32B` FP8 = `32 GB` weights (`48 GB` left for huge long-context KV caches!) | A `120B-A16B` FP8 MoE (`120 GB` weights) barely leaves `40 GB` across 2×H100s for KV cache and hits the medium-batch HBM bandwidth wall! |
| **High-Throughput Cloud API Cluster (`32–256+` GPUs with NVLink/RDMA & `Batch = 256+`)** | **Fine-Grained Sparse MoE + MLA/GQA** | `200B–671B` Total, `20B–37B` Active across 8–64 EP ranks with Prefill/Decode disaggregation | Dense `200B+` costs **6×–10× more FLOPs per token** on both pretraining and high-batch cloud serving! |
| **Small Team's First Custom Pretraining Run (`≤ 32` GPUs)** | **Dense `1B–8B`** | Standard FSDP + FlashAttention2/3 + BF16 | MoE All-to-All communication tuning, grouped-GEMM kernel bugs, and router collapse debugging easily burn weeks of engineering time on small clusters. |

### What Do Experts Actually Specialize In? (A Common Myth Busted!)

Beginners often picture Expert 0 as *"The Biology Professor"*, Expert 1 as *"The Python Engineer"*, and Expert 2 as *"The Legal Scholar"*. When researchers inspect real trained MoE routers across layers, something far more subtle and fascinating emerges:
- **Early & Late Layers Specialize Syntactically & Structurally**: Experts specialize sharply on *token roles and local structures* — opening brackets and indentation tokens, numeric digits and arithmetic operators, proper-noun continuations, markdown/JSON delimiters, verbs vs prepositions, or non-Latin scripts.
- **Middle Layers Specialize Compositionally (Especially in Fine-Grained MoEs)**: In coarse 8-expert models, domain concepts blur across multiple experts. Once you move to **Fine-Grained + Shared Experts** (`E = 64–256`, where the Shared Expert handles universal punctuation/glue), middle-layer routed experts genuinely carve out high-level semantic and reasoning clusters (proof deductions, code control-flow state tracking, multilingual idioms, biomedical terminology) — firing together in rich 8-expert chords on every token!

---

## 💡 Tips & Tricks

- **Sizing Rule of Thumb**: Always size **Training FLOPs & Prefill Compute** using **`N_active`**, **Total Resident GPU Memory** using **`N_total`**, and **Low-to-Medium Batch Decode Latency** by estimating expected unique experts hit per batch (`E × (1 - (1 - k/E)^BatchSize)`).
- **Router Precision & Z-Loss**: Keep router linear projections and softmax/sigmoid computations in **FP32** even inside BF16/FP8 runs, and add a tiny **Router Z-Loss (`1e-4`)** if not using sigmoid/bias balancing. Unconstrained router logits love drifting past `20+`, where BF16 rounding turns soft competition into brittle step-functions and triggers loss spikes.
- **Node-Bounded Routing for Multi-Node EP**: When sharding 256 experts across multiple 8-GPU servers connected over slower InfiniBand (compared to fast intra-node NVLink), restrict each token to select experts residing on at most `M` nodes (e.g., max 4 nodes in DeepSeek-V3) so cross-node All-to-All traffic stays bounded and overlaps cleanly with compute!
- **LoRA Fine-Tuning on MoEs**: When applying [25 — LoRA, QLoRA, and PEFT](/llm/25-lora-qlora-and-peft) to an MoE, either place lower-rank adapters across both attention and experts (scaling expert rank down by `1 / k` or `1 / E` so total adapter parameters don't explode 64×) and **freeze or gently regularize the router** on tiny datasets (<5k rows) so narrow SFT data doesn't collapse pretraining routing diversity.
- **Upcycling Dense Checkpoints**: You don't always have to train an MoE from random noise! **Sparse Upcycling** initializes all `E` experts as identical copies of a pretrained dense checkpoint's FFN (with tiny perturbation/router noise) and continues training, converting an existing dense model into a higher-capacity MoE mid-flight.

---

## ⚠️ Edge Cases & Gotchas

- **Batch-Neighbor Leakage From Eval Token Dropping**: If `capacity_factor` token dropping is left enabled during evaluation or production serving, **User A's output logits literally change depending on what User B typed in the same batch**! If User B sends 30 Python tokens that fill up the Python expert's capacity buffer, User A's Python token gets dropped across the residual bypass! Always enforce **dropless routing** during evaluation and serving.
- **Routing Padding Tokens Into Balance Statistics**: Feeding `[PAD]` tokens through the router and counting them in `f_i` or dynamic bias updates lets garbage pad vectors hijack an expert slot and skew load-balancing telemetry! Mask padding tokens out *before* router scoring and load counting.
- **Monitoring Only `L_aux` Instead of Hard Expert Histograms**: An auxiliary loss scalar can look deceptively calm while **Soft Collapse** occurs inside `k > 1` routing — for instance, Slot 1 takes `0.999` weight on one dominant expert while Slots 2..k pick uniform random experts with `0.001` weight! Log actual per-expert token histograms and mean top-1 vs top-k gate entropy per layer.
- **Domain Shift Collapse During Narrow SFT**: A router balanced across a rich 15-trillion-token web+code+multilingual pretraining mix will naturally send 85% of traffic to just 3 math/SQL experts if you suddenly fine-tune exclusively on SQL queries. If `L_aux` is cranked high during narrow SFT, it forcibly overwrites unrelated creative-writing experts with SQL! Lower balance pressure or mix general replay data during SFT.
- **Dead-Expert Distributed Gradient Hangs**: In naive DDP/FSDP setups without proper empty-expert handling, if Expert 41 happens to receive **zero tokens** across an entire step on Rank 5, its weight gradients remain `None` / untouched, causing naive distributed gradient-reduction hooks expecting every parameter to fire to hang indefinitely until NCCL timeout!

---

## 🧠 Quick Quiz

Your team is deploying a fine-grained MoE model (`120B` total parameters, `16B` active parameters per token, `E = 64` routed experts + `1` shared expert per layer, `k = 8`, quantized to FP8 at 1 byte/param = `120 GB` weights) on a 2×H100 (160 GB total HBM) server.

Two incidents get escalated to you on launch day:
1. In offline benchmark testing at `batch_size = 1`, the server generated an impressive **95 tokens/sec** per user. Yet when live traffic hit **`batch_size = 16` concurrent users**, per-user generation speed crashed to **22 tokens/sec** (nearly 4.3× slower per token step!), shocking engineers who expected `16B`-model speed up to batch 64.
2. Worse, your security QA team discovered that sending the *exact same prompt* with `temperature = 0.0` (greedy decoding) returned two *different* completions depending on whether the server was quiet (`batch_size = 1`) or busy (`batch_size = 16`).

Explain the exact mechanical cause of **both** behaviors and how to fix Issue #2 immediately.

<details>
<summary>Answer</summary>

1. **Incident 1 — Expert Activation Saturation in Memory-Bandwidth-Bound Decode**: At `batch_size = 1`, only `8 / 64` routed experts + `1` shared expert (`~16 GB` of FP8 weights) are read from HBM per decode step, so 2×H100s (~6.7 TB/s combined HBM bandwidth) fly at 95 tok/s. At `batch_size = 16`, those 16 independent user tokens make `16 × 8 = 128` expert draws per layer — waking up nearly **all 64 experts** (`1 - (56/64)¹⁶ ≈ 88%+` of experts)! Now every single decode step must stream **`~105–120 GB` of FP8 weights** from HBM (6.5× more memory bytes per step!) while `16` tokens still only feed `~2` rows per expert GEMM, leaving Tensor Cores starved on thin matrices! Total cluster throughput (`16 × 22 = 352 tok/s`) still rose, while per-user inter-token latency jumped by the exact ratio of activated expert memory (`~108 GB / 16 GB`).
2. **Incident 2 — Capacity-Factor Token Dropping Left Enabled in Serving (or Unmasked Router Noise)**: Your inference engine used fixed-capacity expert buffers (or left training router jitter noise on). At `batch_size = 1`, no expert hit its buffer cap. At `batch_size = 16`, popular domain experts overflowed their capacity cap, **dropping overflow tokens** directly across the residual bypass depending on which concurrent users happened to share the batch — breaking batch invariance and deterministic `temperature = 0` decoding! **Immediate Fix**: Switch the inference engine to **dropless grouped-GEMM MoE execution** (dynamic variable-size expert buckets with zero capacity dropping) and verify router training noise is disabled in `eval` mode.

</details>
