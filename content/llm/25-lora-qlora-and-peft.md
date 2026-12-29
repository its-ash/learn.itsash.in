---
title: "25 — LoRA, QLoRA, and PEFT"
description: "Low-rank weight decomposition, exact VRAM math for Full SFT vs LoRA vs QLoRA, rank/alpha/rsLoRA scaling, target modules, NF4 quantization, DoRA, and merge-vs-serve trade-offs."
section: "Post-Training"
tags: ["lora", "qlora", "peft", "dora", "nf4", "adapters", "post-training"]
---

# 25 — LoRA, QLoRA, and PEFT

💡 **In plain English**: LoRA freezes the original weight W₀ and inserts two skinny matrices A and B next to it so `W(x) = W₀(x) + (α/r)·B·A·x`. Only A and B get gradients and AdamW states, so memory drops 10× while capacity stays ~same for most tasks. A is random, B is zero-initialised, so `B·A = 0` at step 0 — the model is *bitwise identical* to the frozen base on day one.

Suppose you want to fine-tune an **8B-parameter base model** on 15,000 specialized legal contract reviews using the chat template and completion masks from [Chapter 24](/llm/24-supervised-fine-tuning-and-chat-templates). You spin up a single 24 GB or 48 GB GPU, launch full-parameter SFT, and crash instantly before step 1 finishes.

Even though the 8B weights in BF16 occupy only **16 GB**, full fine-tuning demands **16 GB of gradients** plus **64 GB of FP32 AdamW master weights, momentum, and variance states**—**96 GB of static model memory** before counting a single byte of token activations! Worse, if you serve 50 enterprise clients who each want a custom fine-tuned model, full SFT forces you to store and host **50 separate 16 GB checkpoints (800 GB of weights)**.

**Parameter-Efficient Fine-Tuning (PEFT)**—led by **LoRA (Low-Rank Adaptation)** and **QLoRA**—changed the economics of post-training forever. Instead of modifying all 8 billion pretrained weights, LoRA freezes the base model completely and injects tiny, trainable low-rank bypass matrices alongside linear projections. With QLoRA compressing the frozen base into 4-bit NormalFloat (`NF4`), that same 96 GB full-SFT job drops below **10–14 GB of total VRAM**, trains on a single consumer GPU, resists catastrophic forgetting, and produces a **150 MB adapter file** that can either merge cleanly into the base weights with **zero inference latency penalty** or hot-swap across hundreds of tenants on a single shared vLLM server!

::request-flow{steps="Frozen Base Weight W/Low-Rank Bypass (A then B)/Scaled Sum Output/Merge or Multi-LoRA Serve" actions="Project Down to Rank r,Project Up & Scale (α/r),Export or Fuse" notes="Keep the pretrained d_out × d_in matrix completely frozen (in BF16 for LoRA, or 4-bit NF4 blocks for QLoRA) so zero base optimizer states exist.|Matrix A compresses d_in channels into a tiny r-dimensional bottleneck (e.g., r = 16); matrix B expands r back to d_out. B initializes to all zeros.|Add (α / r) · B(Ax) to the frozen base output Wx. At step 0, B = 0 guarantees the model behaves 100% identically to the untouched base LLM.|Either fuse W' = W + (α / r)BA into one zero-overhead dense checkpoint, or keep tiny (A, B) files separate to serve dozens of adapters concurrently."}
::

::scale-bars{title="Static VRAM for the same 8B fine-tune job: full-SFT stack set at 100% (128.5 GB)" bars="Full-parameter SFT (BF16),100,~128.5 GB static|16-bit LoRA r=16 (all 7 projections),13,~16.73 GB static|4-bit QLoRA (NF4 base + BF16 LoRA),4.1,~5.32 GB static"}
::

## Quick Thought Experiment

Consider a single square attention projection matrix $W$ of size **$4,096 \times 4,096$** inside an 8B LLM, wrapped with a LoRA adapter of rank **$r = 16$** and scaling factor **$\alpha = 32$**.

1. How many parameters live in frozen $W$ versus trainable LoRA matrices $A$ ($16 \times 4,096$) and $B$ ($4,096 \times 16$), and what percentage of the layer's parameters are you training?
2. Why does LoRA initialize **$A$ with random Gaussian/Kaiming values and $B$ with exact zeros**, rather than initializing *both* $A$ and $B$ with small random noise (or *both* with exact zeros)?

<details>
<summary>Check your reasoning</summary>

1. **Parameter reduction of 99.22% (128× smaller!):**
   - Frozen $W$: $4,096 \times 4,096 = \mathbf{16,777,216}$ parameters.
   - Trainable $A + B$: $(16 \times 4,096) + (4,096 \times 16) = 65,536 + 65,536 = \mathbf{131,072}$ parameters.
   - Ratio: $\frac{131,072}{16,777,216} = \frac{1}{128} \approx \mathbf{0.78\%}$ of the original matrix!
2. **Why $A = \text{random}$ and $B = 0$ is mathematically essential:**
   - **If both $A$ and $B$ were random at step 0**, then $\Delta W = \frac{\alpha}{r} B A \neq 0$. Adding random noise into 32 layers of finely calibrated pretrained projections immediately scrambles activations and causes a massive step-0 loss spike that destroys pretrained features!
   - **If both $A$ and $B$ were zero at step 0**, then hits a **dead-gradient saddle point**: the gradient with respect to $A$ multiplies by $B^T$ ($= 0$), and the gradient with respect to $B$ multiplies by $A^T$ ($= 0$). Both gradients equal exact zero forever, and nothing ever learns!
   - Setting **$A = \text{random}, B = 0$** makes $\Delta W = 0$ at step 0 (preserving 100% exact base model outputs!), while giving $B$ a **non-zero gradient** on step 1 (since $A x \neq 0$), breaking symmetry cleanly on the first backward pass.

</details>

---

## 1. The Intrinsic Low-Rank Intuition & Exact Math

Why can adjusting less than **1% of an LLM's parameters** teach a model new output schemas, domain expertise, or preference alignment nearly as effectively as modifying 100% of its weights?

During pretraining on trillions of tokens, an LLM builds a massive library of linguistic, logical, and factual circuits across high-dimensional 4,096-wide matrices. When you fine-tune that model on a downstream task (*"Extract ICD-10 medical codes into strict JSON"*), you are **not** teaching it English grammar or medicine from scratch—you are steering and recombining existing internal features along a low-dimensional subspace (**intrinsic dimensionality**, Hu et al., 2021).

### How the Forward Pass and Parameter Math Work

Instead of updating a dense weight matrix $W_0 \in \mathbb{R}^{d_{\text{out}} \times d_{\text{in}}}$ directly ($W = W_0 + \Delta W$), LoRA constrains the weight change $\Delta W$ to a low-rank product of two skinny matrices:

$$h = W_0 x + \frac{\alpha}{r} B (A x)$$

- **$A \in \mathbb{R}^{r \times d_{\text{in}}}$**: Compresses the $d_{\text{in}}$-dimensional input vector down into $r$ bottleneck coordinates ($r \ll \min(d_{\text{in}}, d_{\text{out}})$, typically $r \in \{8, 16, 32, 64\}$).
- **$B \in \mathbb{R}^{d_{\text{out}} \times r}$**: Expands those $r$ bottleneck coordinates back out to $d_{\text{out}}$ output channels.
- **Trainable count per linear layer**: $r \times (d_{\text{in}} + d_{\text{out}})$ instead of $d_{\text{in}} \times d_{\text{out}}$.

### Concrete 8B Model VRAM Breakdown: Full SFT vs. LoRA vs. QLoRA

Let's run the exact memory ledger for a **Llama-3-8B-class model** (8.03B total parameters; 32 layers; $d_{\text{model}} = 4,096$; GQA with $d_{kv} = 1,024$; SwiGLU MLP $d_{ff} = 14,336$) targeting **all 7 linear projections per layer** (`q_proj`, `k_proj`, `v_proj`, `o_proj`, `gate_proj`, `up_proj`, `down_proj`) at rank **$r = 16$**:

- **Per-layer LoRA parameters ($r = 16$)**:
  - `q_proj` ($4096 \rightarrow 4096$) + `o_proj` ($4096 \rightarrow 4096$): $2 \times 16 \times (4096 + 4096) = 262,144$
  - `k_proj` ($4096 \rightarrow 1024$) + `v_proj` ($4096 \rightarrow 1024$): $2 \times 16 \times (4096 + 1024) = 163,840$
  - `gate`, `up`, `down` ($4096 \leftrightarrow 14336$): $3 \times 16 \times (4096 + 14336) = 884,736$
  - **Layer total** = $1,310,720$ params $\rightarrow$ **All 32 layers = 41.94M trainable parameters** (**0.52%** of 8.03B!).

Now compare static GPU VRAM required before activations (and with activation checkpointing at batch size 1, 4,096 sequence length):

| Memory Component (8B Model) | Full-Parameter SFT (BF16 Mixed Precision) | 16-Bit LoRA ($r=16$, All 7 Linear Modules) | 4-Bit QLoRA (NF4 Base + BF16 LoRA $r=16$) |
| :--- | :--- | :--- | :--- |
| **Base Model Weights** | 16.06 GB (BF16, trainable) | 16.06 GB (BF16, frozen) | **~4.65 GB** (4-bit NF4 + double-quant scales + BF16 norms/embed) |
| **Trainable Adapter Weights** | *(Included above)* | 0.084 GB (41.9M in BF16) | 0.084 GB (41.9M in BF16) |
| **Gradients (BF16)** | 16.06 GB (all 8.03B params) | **0.084 GB** (adapters only!) | **0.084 GB** (adapters only!) |
| **AdamW States** (FP32 master + $m$ + $v$ = 12 B/param) | **96.36 GB** (or 64.2 GB w/o master copy) | **0.50 GB** (41.9M × 12 bytes) | **0.50 GB** (paged AdamW) |
| **Static Subtotal (Before Activations)** | **~96.3 – 128.5 GB** | **~16.73 GB** | **~5.32 GB** |
| **Checkpointed Activations + CUDA Buffers (4k seq)** | ~6 – 10 GB | ~4 – 7 GB | ~4 – 7 GB |
| **Total Peak Training VRAM** | **~105 – 138 GB** (Needs multi-GPU ZeRO/FSDP) | **~21 – 24 GB** (Fits 1× A10G / RTX 4090 / L4) | **~9.5 – 12.5 GB** (Fits 1× 16 GB GPU!) |
| **Saved Artifact Size on Disk** | **16.1 GB per task** | **84 MB per task** | **84 MB per task** |

> **Critical Insight on Activations:** Notice that LoRA slashes **optimizer and gradient** memory by **190×** (from 80+ GB down to 0.58 GB), yet **activation memory barely shrinks** compared to full SFT! Why? Because computing the gradient for Layer 1's LoRA matrix $A_1$ still requires storing the input activation $x_1$ from the forward pass and backpropagating gradients all the way backward through Layers 32 down to 1! Always keep **gradient/activation checkpointing** ([Chapter 19](/llm/19-mixed-precision-accumulation-checkpointing)) enabled on long-context LoRA and QLoRA runs.

---

## 2. Rank ($r$), Alpha ($\alpha$), rsLoRA, Learning Rate, and Target Modules

Beginners treat LoRA hyperparameters like black-magic lottery tickets. Understanding three mechanical rules makes tuning predictable:

### 1. Why Target All 7 Linear Layers Beats `q_proj, v_proj` Alone

The original 2021 LoRA paper tested GPT-3 adaptation only on attention `q_proj` and `v_proj`. Modern systematic ablations (Dettmers et al., QLoRA; Biderman et al., *LoRA Learns Less and Forgets Less*) proved a decisive rule: **targeting all 7 linear layers (Attention `q, k, v, o` + SwiGLU MLP `gate, up, down`) at rank $r = 8$ beats targeting `q, v` alone at rank $r = 64$**, even when total trainable parameters match! Why? Because Transformer MLPs store factual associations and output formatting templates—freezing MLPs forces attention heads to awkwardly twist routing without being able to edit nonlinear feature transformations.

- **When to include `embed_tokens` and `lm_head` (`modules_to_save`)**: Keep embeddings and `lm_head` **frozen** on standard domain/chat SFT (adapting them adds 1B+ parameters on 128k vocabularies and overfits small datasets). Unfreeze or adapt them **only** if you added brand-new special tokens or are running continued pretraining on a low-resource script/language under-represented in the base tokenizer.

### 2. Rank ($r$), Alpha ($\alpha$), and Why `rsLoRA` Exists

- **Rank $r$** controls **expressive subspace capacity**:
  - $r = 8$ or $16$: Sweet spot for style, tone, single-task JSON extraction, and cleanly formatted chat SFT (5k–50k examples).
  - $r = 32$ or $64$: Multi-task instruction tuning, complex tool/reasoning trajectories, or dense domain knowledge injection (50k–500k examples).
  - $r = 128+$: Rarely worthwhile for standard SFT; approaches dense compute overhead— only used for heavy continued pretraining when full weights cannot fit.
- **Alpha $\alpha$ & Scaling ($\frac{\alpha}{r}$ vs. $\frac{\alpha}{\sqrt{r}}$)**: Standard LoRA multiplies $B A$ by $\frac{\alpha}{r}$ (commonly fixed at $\alpha = 2r$ or $\alpha = r$ so you don't have to retune learning rate when testing $r = 8$ vs. $r = 16$). However, when raising rank higher ($r = 64$ or $128$), dividing by $r$ shrinks each individual rank column too aggressively, starving high-rank updates! **rsLoRA (Rank-Stabilized LoRA)** divides by **$\frac{\alpha}{\sqrt{r}}$** instead of $\frac{\alpha}{r}$, keeping forward activation variance mathematically constant across all ranks from $r=8$ to $r=256$.
- **LoRA Learning Rate Rule (`~10× Full SFT`)**: Full SFT on an 8B model typically uses `lr = 1e-5` to `2e-5`. LoRA consistently requires a **~5×–10× higher learning rate (`1e-4` to `2e-4`)** because $B$ starts from zero and updates pass through a narrow low-rank bottleneck rather than shifting full-rank rows simultaneously.

---

## 3. Inside QLoRA: How 4-Bit NF4 Works Without Training 4-Bit Weights

A widespread misconception is that QLoRA "quantizes gradients into 4-bit integers." **Nothing in QLoRA trains in 4-bit!** Here is the exact data-type choreography on every step:

1. **Storage Dtype (4-Bit NF4 + Double Quantization)**: Frozen base weights $W_0$ sit permanently in VRAM compressed into 4-bit **NormalFloat (`NF4`)** blocks of 64 weights. Why `NF4` instead of standard uniform `INT4` (`-8..+7`)? Pretrained neural network weights follow a tight bell-shaped **zero-centered Gaussian distribution**: 70% of weights cluster densely near `0.0`, while very few sit near the extremes `±1.0`. Uniform `INT4` wastes half its 16 buckets out in the empty tails! `NF4` places its 16 lookup-table quantiles at **equal-area slices of a standard normal bell curve**—packing dense resolution near zero and wide steps in the tails, cutting quantization error dramatically.
   - *Double Quantization* goes one step further: each 64-weight block needs one FP32 normalization scale factor (adding $32 / 64 = 0.5$ bits per weight overhead). Quantizing those scale factors themselves into FP8 blocks of 256 trims overhead from `0.5` bits/weight down to `0.127` bits/weight (~0.4 GB saved on a 70B model).
2. **Compute Dtype (On-the-Fly BF16 Dequantization)**: During the forward *and* backward pass of layer $\ell$, the CUDA kernel streams layer $\ell$'s 4-bit NF4 blocks into SRAM/registers, **dequantizes them transiently to BF16**, multiplies by activations $x$ in BF16, and immediately discards the BF16 expansion!
3. **Adapter Dtype (Full BF16 + FP32 AdamW)**: The tiny LoRA matrices $A$ and $B$ remain in **high-precision BF16** with full **FP32 AdamW optimizer states** (using *Paged Optimizers* that automatically spill optimizer pages to CPU RAM via unified memory if a single ultra-long sequence causes a transient VRAM spike, preventing sudden OOM crashes).

### Worked Walkthrough: Uniform INT4 vs. NormalFloat-4 (NF4) Quantization Error

To see *why* QLoRA invented `NF4` instead of using standard uniform 4-bit integers, suppose a tiny block of 5 pretrained weights drawn from a bell curve equals:

> `[-0.80, -0.09, -0.02, +0.04, +0.11]`

First, both methods normalize the block by its absolute maximum (`absmax = 0.80`) into $[-1.0, +1.0]$:

> `[-1.000, -0.1125, -0.0250, +0.0500, +0.1375]`

Notice that **4 out of the 5 weights** sit tightly inside $[-0.14, +0.14]$! Now map them onto 16 levels:

| Original Weight | Normalized ($w / 0.80$) | **Uniform INT4** Nearest Bucket (step $\approx 0.133$) | Uniform Reconstructed ($\times 0.80$) | **NF4** Nearest Bell-Curve Quantile | NF4 Reconstructed ($\times 0.80$) |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **`-0.800`** | `-1.0000` | `-1.000` | `-0.800` (err `0.000`) | `-1.0000` | `-0.800` (err `0.000`) |
| **`-0.090`** | `-0.1125` | `-0.133` | `-0.107` (err `0.017`) | `-0.0911` | **`-0.073`** *(or `-0.148` at `-0.1848`; exact quantile `-0.0911` → **`-0.073`**, err `0.017`)* |
| **`-0.020`** | `-0.0250` | `0.000` | **`0.000`** *(wiped to zero! err `0.020`)* | `0.0000` / `-0.0911` | Dense center spacing (`-0.091, 0.0, +0.080`) preserves small-weight rank ordering |
| **`+0.040`** | `+0.0500` | `0.000` | **`0.000`** *(wiped to zero! err `0.040`)* | `+0.0796` | **`+0.064`** *(preserved non-zero sign! err `0.024`)* |
| **`+0.110`** | `+0.1375` | `+0.133` | `+0.107` (err `0.003`) | `+0.1609` | `+0.129` (err `0.019`) |

Look at `-0.020` and `+0.040`: under uniform 4-bit spacing when a single outlier (`-0.80`) stretches the block scale, **both small weights collapse identically to `0.000`**, erasing subtle sign differences across thousands of channels! Because `NF4` crowds 8 of its 16 levels inside $[-0.28, +0.25]$ (where 68%+ of Gaussian weights actually live) and uses small **64-weight block sizes** to isolate outliers locally, information-theoretic quantization distortion drops to the minimum possible for normal distributions—allowing 4-bit QLoRA to match 16-bit LoRA within <0.3 points across MMLU and chat benchmarks!

---

## 4. Comparing Modern PEFT Techniques Today

| Technique | How It Works | Memory / Compute Tradeoff | When Pros Use It Today | Failure Mode if Misused |
| :--- | :--- | :--- | :--- | :--- |
| **Full-Parameter SFT** | Updates 100% of dense weights in BF16 with FP32 AdamW states across FSDP/ZeRO GPUs. | Highest VRAM (~12–16× byte count of params in FP32/mixed states); zero serve overhead. | Heavy continued pretraining (10B+ new domain/language tokens) or frontier lab flagship post-training. | Highest catastrophic forgetting ("LoRA learns less, forgets less"); ships massive 16–140 GB artifacts per variant. |
| **16-Bit LoRA** | Freezes BF16 base $W_0$; trains BF16 low-rank $A, B$ on all 7 linear projections. | ~4× less training VRAM than Full SFT; ~15% faster steps; fuses cleanly into BF16 base with zero loss. | **Default production standard** for domain SFT, DPO, and tool-use tuning when 1–8 GPUs hold BF16 weights. | Low rank ($r \le 4$) or `q,v`-only underfits dense new knowledge; wrong LR (`1e-5` instead of `1e-4`) stalls learning. |
| **QLoRA (4-Bit NF4)** | Freezes NF4-quantized base $W_0$; dequantizes on-the-fly to BF16; trains BF16 LoRA adapters. | **~8–10× less VRAM** than Full SFT (70B tunes on 1–2× 48/80 GB GPUs); ~20–30% slower steps due to dequant overhead. | Single-GPU fine-tuning of 8B–70B models when VRAM is constrained. | Merging back into unquantized BF16 base introduces **quantization-mismatch drift** (see Edge Cases below!). |
| **DoRA (Weight-Decomposed LoRA)** | Decomposes $W' = m \frac{W_0 + \frac{\alpha}{r}BA}{\|W_0 + \frac{\alpha}{r}BA\|_c}$ into a trainable 1D column **magnitude** vector $m$ plus LoRA directional updates. | Negligible extra params (+0.01%); ~15–25% slower training steps from per-step column norm math; merges to zero serve overhead. | Squeezing closer-to-full-SFT accuracy out of low ranks ($r=8, 16$) on hard reasoning or commonsense benchmarks. | Higher activation/norm compute cost during training; verify inference merge formula includes column rescaling $m$. |
| **PiSSA / LoRA+** | **PiSSA** initializes $A, B$ from top-$r$ SVD singular vectors of $W_0$ (subtracting them from residual $W_{\text{res}}$); **LoRA+** sets $\text{lr}_B = 16 \times \text{lr}_A$. | Same VRAM as LoRA; faster early convergence over steps 1–500. | Short-budget fine-tuning where rapid convergence on principal directions matters. | PiSSA alters $W_{\text{res}}$ per run—meaning you **cannot** share one unmodified frozen base across multiple PiSSA adapters at serve time! |

---

## 5. Serving Architecture: Merged Dense Checkpoint vs. Unmerged Multi-LoRA

Once your adapter finishes training, how should it reach production?

### Option A: Fuse Into a Single Dense Checkpoint (`W_merged = W_0 + (α/r) B A`)
Because matrix multiplication is distributive—$W_0 x + \frac{\alpha}{r} B A x = \left(W_0 + \frac{\alpha}{r} B A\right) x$—you can pre-multiply $\frac{\alpha}{r} B A$ once offline, add it into $W_0$, and save a standard dense model.
- **Pros**: **Zero runtime latency overhead**, compatible with every quantization pipeline (FP8, AWQ, GGUF, covered in [Chapter 30](/llm/30-quantization-and-compression)) and every inference engine without adapter logic.
- **When to choose**: You serve **1 to 2 primary models** powering high-throughput traffic.

### Option B: Unmerged Multi-LoRA Dynamic Serving (S-LoRA / Punica Kernels in vLLM & SGLang)
What if you run a B2B platform with **200 customers**, each owning a custom 84 MB LoRA adapter (`adapter_legal_A`, `adapter_medical_B`, `adapter_sql_C`) on top of `Qwen-2.5-32B`? Merging 200 checkpoints would require **200 × 64 GB = 12.8 TB of GPU VRAM** (~160 H100 GPUs sitting mostly idle!).
- With **Unmerged Multi-LoRA Serving**, you load **one single shared 32B base model** into GPU VRAM alongside dozens of 84 MB adapters (and page cold adapters from CPU RAM in milliseconds).
- Inside a single continuous batch of 32 concurrent requests ([Chapter 29](/llm/29-inference-systems-kv-batching-speculation)), Request #1 uses `Adapter_7`, Request #2 uses `Adapter_42`, and Request #3 uses the raw base model (`no adapter`). All 32 requests execute the heavy $W_0 X$ dense GEMM **together in one fused batch**, and a specialized segmented gather-GEMM kernel (`Punica / S-LoRA`) adds each request's tiny $\frac{\alpha}{r} B_i (A_i x_i)$ side branch—adding only **~5–12% latency overhead** while cutting GPU fleet cost by **50×–100×**!

### Concrete Fleet Economics: 100 Tenant Models on `32B` Base (BF16 = 64 GB)

Look at the real infrastructure numbers when serving 100 enterprise tenants at moderate concurrency (32 active requests across mixed tenants at 4k context):

| Serving Strategy | Total Model Weights Stored on Disk | Active GPU VRAM Needed for Weights | Minimum 80 GB H100 GPUs Required | Adapter Hot-Swap Latency | Best Production Fit |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **100 Full-SFT / Merged Checkpoints** | $100 \times 64\text{ GB} = \mathbf{6,400\text{ GB}}$ | 6,400 GB (if all warm) | **100+ H100 GPUs** (~$200k+/mo) | Seconds to minutes (64 GB PCIe load) | ❌ Economically impossible for multi-tenant SaaS |
| **1 Merged Production Model** | **64 GB** | 64 GB (+16 GB KV cache) | **1 H100 GPU** | N/A (single model) | ✅ **Best for 1 flagship unified assistant** (zero extra GEMM latency, easy FP8/AWQ quant) |
| **1 Shared Base + 100 Unmerged LoRAs ($r=16 \approx 160\text{ MB}$ each)** | $64\text{ GB} + 16\text{ GB} = \mathbf{80\text{ GB}}$ | 64 GB base + **3.2 GB** (top 20 warm LoRAs in VRAM; 80 in CPU RAM) | **1–2 H100 GPUs** | **< 2–5 ms** over PCIe for cold 160 MB adapter | 🏆 **Unbeatable for multi-tenant B2B, A/B testing 20 variants, or per-agent skill routing** |

---

## 6. When LoRA Is Enough vs. When You Still Need Full Fine-Tuning

A common debate on LLM teams is: *"If LoRA saves 4×–10× VRAM and forgets less, why does anyone ever pay for Full-Parameter SFT?"*

The answer comes down to **singular-value update rank versus new token entropy** (Biderman et al., *LoRA Learns Less and Forgets Less*):

1. **Where LoRA Matches Full SFT (95% of Post-Training Jobs)**:
   - **Instruction & Chat SFT** (1k–200k conversations): Teaching formatting, schemas, tool calling, persona, refusal boundaries, or domain Q&A over facts the base model already saw during pretraining.
   - **Preference Alignment (DPO / GRPO, [Chapter 26](/llm/26-alignment-rlhf-dpo-grpo))**: Policy updates in alignment intentionally stay close to the reference model ($\pi_{\theta} \approx \pi_{\text{ref}}$ via KL penalties), which naturally lies inside a very low-rank subspace! Plus, **in DPO/GRPO with LoRA, you get the frozen reference model $\pi_{\text{ref}}$ for FREE (0 extra GB of VRAM!)** simply by disabling the LoRA adapter pass during the reference forward call—whereas Full-Parameter DPO has to hold **two complete 16 GB–140 GB copies** of the LLM in GPU memory simultaneously!
2. **Where Full Fine-Tuning Beats LoRA**:
   - **Heavy Continued Pretraining (CPT)** on **10B–100B+ tokens** of genuinely novel factual or syntactic structure (e.g., teaching an English-centric base model fluent Amharic, Rust compiler internals, or proprietary genomic sequences). At 50 billion tokens, an $r = 16$ or $r = 64$ bottleneck saturates its $42\text{M}$ parameters while a dense 8B matrix continues absorbing high-rank factual associations across all 8,030M parameters.
   - **Extreme Reasoning Distillation at Massive Scale** (e.g., 1M+ long chain-of-thought math/code traces), where high-rank ($r \ge 128$) or full-weight updates capture subtle multi-layer circuit reorganizations slightly better (+1–3 points on Olympiad math/coding).

### Mandatory Pre-Launch Merge Verification Checklist

Before shipping any merged LoRA or QLoRA checkpoint to production, run these four automated assertions:
1. **Logit Equivalence Check**: On 10 fixed validation prompts in `eval()` mode, compare top-10 token log-probabilities of the **unmerged PEFT model** against the **merged dense model** in BF16. Maximum absolute logit drift should stay within standard BF16 rounding tolerance (`< 0.02`–`0.05`); larger jumps immediately flag a broken $\alpha/r$ vs. $\alpha/\sqrt{r}$ scale, a transposed `Conv1D` matrix, or QLoRA NF4-vs-BF16 base mismatch!
2. **Special-Token & Tie Integrity**: Verify `tokenizer` length matches `model.config.vocab_size` and check whether `embed_tokens` and `lm_head` preserved expected tying.
3. **Held-Out Task + General Retention Eval**: Run both your target domain eval and a quick general sanity slice (e.g., IFEval + GSM8K/HumanEval subset) on the **final served artifact** (especially after post-merge FP8 or AWQ quantization!).
4. **Stop-Token Generation Smoke Test**: Run 20 multi-turn completions through the actual serving engine (vLLM / SGLang) and confirm clean `<|eot_id|>` / `<|im_end|>` termination with zero infinite generation loops.

---

## 💡 Tips & Tricks

- **Default Recipe That Works 90% of the Time**: Start with **16-bit BF16 LoRA** (use QLoRA only when BF16 base weights don't fit VRAM), target **all 7 attention + MLP linear layers**, set **$r = 16, \alpha = 32$** (or `rsLoRA` if $r \ge 32$), `lora_dropout = 0.0`–`0.05`, and cosine learning rate **`1e-4` to `2e-4`** with 3–5% warmup.
- **Assert Zero-Change Step-0 Parity**: On step 0 before `optimizer.step()`, verify that logits from your LoRA-wrapped model match the raw base model identically. This confirms $B = 0$ initialization and catches broken base quantization or wrapper bugs immediately.
- **Keep LoRA Weights in BF16/FP32, Never Quantized**: Even in QLoRA, ensure adapter parameters `A` and `B` stay in `bfloat16` (with FP32 master states in AdamW) and compute dtype is `bfloat16` (not `float16`, which overflows easily on SwiGLU activations without dynamic loss scaling).
- **Remember "LoRA Learns Less and Forgets Less"**: When teaching genuinely massive volumes of brand-new factual text (e.g., 20B tokens of a new programming language), low-rank LoRA hits a capacity ceiling below Full SFT. Conversely, for post-training SFT, DPO, and domain adaptation, that exact bottleneck acts as an implicit regularizer that preserves general MMLU/coding capability far better than Full SFT!
- **Pin Exact Base Revision SHA**: An 84 MB LoRA file is mathematically meaningless without the **exact base checkpoint commit hash** it trained against. Applying a LoRA trained on `Base-v1.0` onto silently updated `Base-v1.1` weights produces subtle coherent hallucinations.

---

## ⚠️ Edge Cases & Gotchas

- **The QLoRA Merge Skew Trap (Merging Into Clean BF16 Base!)**: During QLoRA training, the adapter $B A$ explicitly learned to compensate for the 4-bit NF4 quantization rounding errors of $W_{\text{NF4}}$, optimizing $f(W_{\text{dequant}(\text{NF4})} + \Delta W)$. If you later load the **original unquantized BF16 base $W_{\text{BF16}}$** and add $\Delta W$ (`W_BF16 + ΔW`), those compensation offsets push clean weights *out* of alignment, causing a surprise 1–4 point eval drop! **Fix:** Dequantize the exact `NF4` base weights to BF16 first (`dequantize(W_NF4) + ΔW`), then save (or calibrate AWQ/FP8 post-training quantization on that dequantized-and-merged tensor!).
- **Merging Directly Into 4-Bit Integer Weights**: Never attempt to add tiny `0.002` LoRA updates directly into coarse 4-bit quantized buckets—nearly 100% of the fine-tuned signal rounds back to zero and vanishes! Always merge in FP32/BF16 precision first, then re-quantize for serving if needed.
- **Tied Input/Output Embeddings Split Failure**: Many 1B–8B models tie `embed_tokens.weight` and `lm_head.weight` to the exact same memory pointer. Wrapping `lm_head` with LoRA (or adding `embed_tokens` to `modules_to_save` without `lm_head`) silently **unties** them or fails state-dict reload during merge! If you touch vocabulary weights, handle tied weights explicitly and verify merged output logits numerically against unmerged outputs (`max_abs_diff < 1e-3` in BF16).
- **Transposed Weight Layout (`Conv1D` / `fan_in_fan_out`)**: Standard `nn.Linear` stores weights as `(d_out, d_in)`, whereas older GPT-2-style `Conv1D` layers store `(d_in, d_out)`. Applying a custom merge script without checking `fan_in_fan_out` adds $(B A)^T$ transposed on square matrices—producing zero shape errors and completely destroying the layer!
- **rsLoRA vs. Standard Scaling Mismatch at Serve Time**: If you trained with `use_rslora = True` (scaling by $\frac{\alpha}{\sqrt{r}}$, e.g., $32 / \sqrt{64} = 4.0$) and load the adapter into a custom server that ignores `use_rslora` and scales by $\frac{\alpha}{r}$ ($32 / 64 = 0.5$), your adapter updates are **8× too weak** at serve time, making the model act almost un-fine-tuned!
- **Leaving `lora_dropout > 0` Active During Evaluation**: Custom loops that forget `model.eval()` drop random columns of $A x$ on every token generation step, injecting stochastic jitter that degrades math and code accuracy.

---

## 🧠 Quick Quiz

**Scenario:** An engineer fine-tunes a **70B model** (80 layers, $d = 8,192$) on 30,000 structured tool-calling examples using **QLoRA** ($r = 64, \alpha = 64$, `use_rslora = True`, all 7 linear layers) on a single 80 GB H100 GPU.
At the end of training, validation tool-call accuracy on the unmerged QLoRA model in the trainer is a stellar **94.2%**.

To deploy fast on vLLM, the engineer writes a 10-line merge script:
1. Loads the **original BF16 70B base checkpoint** from Hugging Face.
2. Computes `W_new = W_bf16 + (alpha / r) * (B @ A)` for every layer.
3. Saves the BF16 checkpoint, launches vLLM, reruns the exact same validation suite, and watches accuracy crash from **94.2% down to 78.5%**!

Identify **both distinct mathematical bugs** in the engineer's 10-line merge script that combined to destroy accuracy.

<details>
<summary>Answer</summary>

1. **Bug #1 — Missing `rsLoRA` Scaling Factor (8× Under-Scaled Update!):** The run trained with `use_rslora = True` at $r = 64, \alpha = 64$. During training, every adapter output was multiplied by $\frac{\alpha}{\sqrt{r}} = \frac{64}{\sqrt{64}} = \frac{64}{8} = \mathbf{8.0}$. The custom merge script used standard LoRA scaling $\frac{\alpha}{r} = \frac{64}{64} = \mathbf{1.0}$—shrinking the learned tool-calling weights to **one-eighth (12.5%) of their trained strength**!
2. **Bug #2 — QLoRA NF4-to-BF16 Base Mismatch:** During QLoRA training, the adapters trained on top of the **dequantized 4-bit NF4 weights** ($W_{\text{dequant(NF4)}}$), absorbing NF4 block rounding residuals. Merging onto the clean untouched $W_{\text{BF16}}$ base introduced quantization mismatch across all 80 layers. The proper merge pipeline must dequantize the 4-bit `NF4` base weights to BF16/FP32 and add $\frac{\alpha}{\sqrt{r}} (B A)$ (followed by a quick logit parity check asserting `unmerged_qlora_logits ≈ merged_logits` before shipping!).

</details>

---

SFT and LoRA/QLoRA teach an LLM *how to speak like an assistant* by imitating single reference answers. Yet imitation alone cannot teach a model why a subtle hallucination is worse than admitting uncertainty, or how to discover multi-step reasoning strategies beyond human demonstrations. Next, in [Chapter 26 — Alignment: RLHF, DPO, and GRPO](/llm/26-alignment-rlhf-dpo-grpo), we explore preference alignment and reinforcement learning with verifiable rewards.
