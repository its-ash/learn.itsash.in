---
title: "17 — Initialization and Residual Scaling"
description: "Why deep transformers explode or stall at step 0 without careful weight scaling: variance propagation math, Xavier vs Kaiming vs GPT 0.02, 1/sqrt(2L) residual scaling, muP width transfer, and step-0 telemetry."
section: "Building a GPT"
tags: ["initialization", "xavier", "kaiming", "residual-scaling", "mup", "gpt"]
---

# 17 — Initialization and Residual Scaling

💡 **In plain English**: Before your first GPU-hour on a deep LLM, initialization decides whether you start in a trainable landscape or a dead one. Two scales matter: **width scaling** (`1/√fan_in` keeps single-layer dot products unit-variance) and **depth scaling** (`1/√(2L)` on residual exits keeps the residual stream bounded across any depth). Then four step-0 checks (loss ≈ ln(V), logit std ≤ 2, smooth RMS across layers, block-1/block-L gradient ratio within 3×) catch 90% of init bugs before you spend a dollar.

Imagine building the exact GPT blueprint from [16 — GPT from Scratch](/llm/16-gpt-from-scratch) at 4 layers, verifying every tensor shape, watching it train smoothly on your workstation, and then changing a single config number — `n_layer: 4 → 64` — to launch your flagship pretraining run on 256 GPUs.

You hit launch. At **Step 0** — before the optimizer has taken a single update — initial loss prints `34.8` instead of the expected $\ln(128,256) = 11.76$. Softmax probabilities on random untrained words are already `0.999999` on random garbage tokens and `0.000000` everywhere else. On the first backward pass, gradient norms spike into the tens of thousands, gradient clipping slams on the brakes at step 1, and in FP16/FP8 kernels, activations overflow directly into `NaN`.

Nothing in your architecture diagram changed. Your data pipeline is clean. **What broke was the variance of your residual stream at initialization.**

In the "Build an LLM" sequence, initialization sits right at the handoff between architecture design (Chapter 16) and optimizer dynamics ([18 — Optimizers, Schedules, and Dynamics](/llm/18-optimizers-schedules-and-dynamics)). Initialization only runs **once** at `step = 0`, yet it determines whether your 64-layer transformer starts inside a smooth, trainable gradient landscape or begins saturated, blind, and numerically unstable.

::request-flow{steps="Step-0 Random Weights/64+ Residual Branch Adds/Final Norm & LM Head/Step-0 Loss & Grad Norm" actions="Draw Fan-In Scale,Scale Writes by 1/√(2L),Audit Step-0 Health" notes="Sample projection matrices with zero mean and controlled standard deviation so single-layer dot products neither vanish nor explode with width C.|Shrink every matrix that writes directly onto the residual conveyor belt by 1/√(2L) so cumulative stream variance stays bounded across L blocks.|Keep RMSNorm/LayerNorm gains at 1.0 and audit output head logit spread so initial softmax stays nearly uniform rather than one-hot saturated.|Verify step-0 loss lands right on ln(V) and early/late layer gradient norms stay balanced before burning a single hour of GPU cluster budget."}
::

::scale-bars{title="Step-0 residual stream after 50 layers: unscaled vs 1-sqrt-2L branch writes" bars="Naive unscaled branch write,100,Var 1.0 per add: 100 adds by Layer 50 push stream Var to 101 and RMS to 10.05|Residual exits scaled by 1-sqrt-2L,1,Var 0.01 per add: stream settles near Var 2.0 and RMS 1.41 at any depth"}
::

## Quick Thought Experiment

Recall from Chapter 16 that a Pre-Norm GPT block writes onto the residual conveyor belt **twice per layer** (once after Attention, once after the FFN):
$$x_{\text{out}} = x_{\text{in}} + \text{Attn}(\text{Norm}(x_{\text{in}})) + \text{FFN}(\text{Norm}(\dots))$$

Suppose at `step = 0`:
- Your initial token embedding places vectors on the stream with variance $\text{Var}(x_0) = 1.0$ (standard deviation / RMS $= 1.0$).
- Every normalized branch (`Attn` or `FFN`) outputs an independent random zero-mean update vector with variance $v = 1.0$.
- You stack **`L = 50` layers** (`100` residual branch additions in total) **without** scaling down the branch outputs.

Remembering that for independent random variables $\text{Var}(A + B) = \text{Var}(A) + \text{Var}(B)$:
1. What is the variance and standard deviation (RMS) of the residual stream by the time it exits Layer 50?
2. If you multiply every residual-writing output matrix (`W_o` in Attention and `W_down` in the FFN) by $\frac{1}{\sqrt{2L}} = \frac{1}{\sqrt{100}} = \frac{1}{10}$, what happens to each branch's variance, and what is the final stream variance after all 50 layers?

<details>
<summary>Check your reasoning</summary>

1. **Unscaled 50-Layer Stream**:
   - Each of the 50 blocks adds two independent branches of variance $1.0$, adding $2.0$ of variance per block.
   - After 50 blocks: $\text{Var}(x_{50}) = 1.0 + (2 \times 50 \times 1.0) = \mathbf{101.0}$!
   - The standard deviation (RMS magnitude) of numbers on the stream balloons by $\sqrt{101} \approx \mathbf{10.05\times}$. Worse, Layer 1's update is now drowned out 10-to-1 by accumulated random noise by the top of the stack, and early-step updates cause violent swings across depth!

2. **Scaled by $\frac{1}{\sqrt{2L}} = \frac{1}{10}$**:
   - Multiplying a random variable by constant $c$ scales its **variance by $c^2$**! So scaling weights by $\frac{1}{\sqrt{100}}$ scales each branch's output variance by $\left(\frac{1}{\sqrt{100}}\right)^2 = \frac{1}{100} = \mathbf{0.01}$.
   - Across all 100 branch additions ($2L = 100$): total added variance is $100 \times 0.01 = \mathbf{1.0}$!
   - Final stream variance after 50 layers is simply $1.0 + 1.0 = \mathbf{2.0}$ (RMS $\approx 1.41$) — **whether your model has 4 layers, 50 layers, or 200 layers!**

</details>

---

## 1. Why Single-Layer Width Scaling Exists: The Dot-Product Variance Law

Before tackling depth $L$, understand why **hidden width $C$** blows up matrix multiplications if you pick arbitrary random weights.

Take a single linear projection $y = x W$ without bias, where input vector $x$ has width $C = 4,096$. Each output coordinate $y_j$ is the sum of $4,096$ products:
$$y_j = \sum_{i=1}^{4096} x_i W_{ij}$$

Suppose every input coordinate $x_i$ has mean $0$ and variance $1$ ($\text{Std} = 1$), and suppose you naively draw weights $W_{ij}$ from a standard normal distribution (`Mean = 0, Std = 1, Var = 1`).
- Each single product $x_i W_{ij}$ has variance $\text{Var}(x_i) \times \text{Var}(W_{ij}) = 1 \times 1 = 1$.
- Summing **$4,096$ independent terms** adds their variances: $\text{Var}(y_j) = \mathbf{4,096}$!
- In **one single matrix multiplication**, the typical magnitude (standard deviation) of your activations jumps by $\sqrt{4,096} = \mathbf{64\times}$! Two matrix multiplications in a row multiply magnitudes by $64 \times 64 = \mathbf{4,096\times}$, instantly overflowing 16-bit floating point!

To keep $\text{Var}(y_j) \approx \text{Var}(x_i) = 1$, we must set $\text{Var}(W_{ij}) = \frac{1}{C}$ — meaning weight standard deviation must scale with **`1 / sqrt(fan_in)`**!

### Comparing Classic & Modern Initialization Formulas Across Widths

Look at the exact numerical standard deviations (`std`) produced by classic and modern schemes at three real model widths:

| Width (`fan_in = C`) | Naive `Std = 1.0` (Broken!) | Xavier / Glorot $\sqrt{\frac{2}{C_{\text{in}} + C_{\text{out}}}}$ *(when $C_{\text{in}}=C_{\text{out}}$: $\frac{1}{\sqrt{C}}$)* | Kaiming / He (ReLU/GELU) $\sqrt{\frac{2}{C_{\text{in}}}}$ | Classic GPT Fixed `Std = 0.02` | Why `0.02` Worked (And Where It Drifts!) |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **Tiny (`C = 256`)** | `1.000` (16× blowup) | `0.0625` | `0.0884` | **`0.0200`** | `0.02` is ~3–4× *smaller* than fan-in theory; safe, slightly quiet activations. |
| **1B–3B (`C = 2,048`)** | `1.000` (45× blowup) | **`0.0221`** | `0.0313` | **`0.0200`** | **Bullseye!** $\frac{1}{\sqrt{2048}} = 0.0221 \approx 0.02$! That is literally where OpenAI's empirical `0.02` constant came from! |
| **8B (`C = 4,096`)** | `1.000` (64× blowup) | `0.0156` | **`0.0221`** | **`0.0200`** | Still right inside the sweet spot between Xavier (`0.0156`) and Kaiming (`0.0221`). |
| **70B+ (`C = 8,192–16,384`)** | `1.000` (128× blowup) | `0.0110 – 0.0078` | `0.0156 – 0.0110` | `0.0200` *(Too hot!)* | At `C = 16,384`, fixed `0.02` is **2.5× too wide** ($\text{Var}$ is $6.5\times$ too high!). Frontier >30B runs use $\frac{1}{\sqrt{C}}$ or truncated fan-in scaling (`std ≈ 0.006–0.011`). |

> **Why Truncated Normal Matters at Scale**: Even with `std = 0.015`, an unbounded Gaussian draw across 70 billion parameters will statistically produce rare $5\sigma$–$6\sigma$ outlier weights! Modern pretraining frameworks initialize weights from a **Truncated Normal distribution clipped at $\pm 2\sigma$ or $\pm 3\sigma$**, eliminating lucky/unlucky step-0 outlier spikes.

---

## 2. Residual Depth Scaling: Which Exact Matrices Get Scaled?

Width scaling (`1 / sqrt(C)`) ensures each individual linear layer preserves variance. **Depth scaling (`1 / sqrt(2L)`)** prevents $2L$ residual branches from piling up variance along the conveyor belt.

A catastrophic beginner mistake is multiplying *every* matrix in the transformer by $\frac{1}{\sqrt{2L}}$. Let us trace why that cripples your network — and identify the **exact two matrices per block** that actually receive residual scaling:

| Matrix Inside a Modern GPT Block | Role in the Block | Base Init `std` | Apply $\frac{1}{\sqrt{2L}}$ Depth Scale? | Why / What Breaks If You Get This Wrong |
| :--- | :--- | :--- | :--- | :--- |
| **Norm Gains (`gamma_1`, `gamma_2`, `gamma_f`)** | Multiplies normalized unit-RMS vectors | **Exact `1.0`** *(not random!)* | **NO!** | Initializing norm gains to `0.02` shrinks every branch input 50×! Zeroing them kills gradients completely. |
| **Attention `W_q`, `W_k`, `W_v`** | Internal projections reading normalized stream | $\frac{1}{\sqrt{C}}$ (or `0.02`) | **NO!** | Scaling `Q` and `K` by $\frac{1}{\sqrt{2L}}$ shrinks $QK^T$ by $\frac{1}{2L}$, flattening attention softmax into a dead uniform blur across deep models! |
| **Attention Output `W_o` (`c_proj`)** | **Writes Attention delta onto the residual stream!** | $\frac{1}{\sqrt{C}}$ (or `0.02`) | **YES ($\times \frac{1}{\sqrt{2L}}$)** | Controls the exact step-0 amplitude added onto the conveyor belt by Attention. |
| **FFN `W_gate` & `W_up` (or `fc`)** | Internal projections expanding into SwiGLU/GELU | $\frac{1}{\sqrt{C}}$ (or `0.02`) | **NO!** | Scaling both `W_gate` and `W_up` by $\frac{1}{\sqrt{2L}}$ multiplies them together inside SwiGLU, shrinking signals by $\frac{1}{2L}$ before `W_down` even runs! |
| **FFN Output `W_down` (`mlp.proj`)** | **Writes FFN delta onto the residual stream!** | $\frac{1}{\sqrt{D_{\text{ff}}}}$ (or `0.02`) | **YES ($\times \frac{1}{\sqrt{2L}}$)** | Controls the exact step-0 amplitude added onto the conveyor belt by the FFN. |

**The Golden Rule of Residual Scaling**: Scale **only** the final exit door of each branch — the projection matrix whose output is immediately added (`+`) to the residual stream (`W_o` in Attention, `W_down` in FFN, or routed expert `W_down` in Mixture-of-Experts). Leave internal branch matrices at standard fan-in width scale!

---

## 3. Embeddings, Weight Tying & Output Logit Asymmetry

Now look at the two ends of the transformer: **Token Embeddings (`W_tok: V × C`)** at the entrance, and the **LM Head (`W_head: C × V`)** at the exit. A subtle mathematical conflict hides here when you tie their weights (`W_head = W_tok^T`)!

Let us trace the math on a `C = 4,096` model:
1. **At the Entrance (Embedding Lookup)**: Looking up token ID `42` does **not** perform a sum over 4,096 products — it simply copies row `42` onto the conveyor belt!
   - If you initialize `W_tok` with `std = 1.0`, each coordinate on the residual stream starts with healthy variance `1.0`.
   - If you initialize `W_tok` with fan-in `std = 1 / sqrt(4096) ≈ 0.0156` (or `0.02`), each coordinate starts tiny (`RMS = 0.02`). Notice why Pre-Norm saves you: `Block 1`'s first RMSNorm immediately divides that `0.02` vector by `0.02`, rescaling the branch input right back to `RMS = 1.0`! *However*, the raw residual belt still has `RMS = 0.02`, whereas Block 1's unscaled branch write would have `RMS ≈ 1.0` — overpowering the token embedding 50-to-1 unless residual writes or embeddings match scales!
2. **At the Exit (LM Head Matrix Multiply)**: Unlike embedding lookup, the LM Head **does** compute a `4,096`-dimensional dot product (`logits = FinalNorm(x) × W_head`)!
   - After `FinalNorm`, each coordinate of `h` has variance **`1.0`**.
   - If `W_head` was tied to an embedding matrix initialized at **`std = 1.0`**, then each output logit is a sum of 4,096 unit-variance products: $\text{Var}(\text{logit}) = 4,096 \implies \text{Std}(\text{logit}) = \mathbf{64.0}$!
   - Imagine logits scattered between `-150` and `+150` at step 0! `exp(+150)` vs `exp(-150)` turns softmax into a violent one-hot spike on random token IDs, producing step-0 cross-entropy loss near **`70.0+`** instead of $\ln(V) \approx 11.76$, and blasting giant saturated gradients backward on step 1!
   - Conversely, if `W_head` has `std = 1 / sqrt(4096) = 0.0156` (or `0.02`), then $\text{Var}(\text{logit}) = 4,096 \times (0.0156)^2 = \mathbf{1.0}$ ($\text{Std} \approx 1.0$). Logits cluster gently around `[-2, +2]`, softmax stays near $\frac{1}{V}$, and step-0 loss lands right near **$\ln(V)$**!

That exact conflict explains why classic tied-weight GPTs initialized embeddings at `0.02` (prioritizing calm step-0 LM-head logits over unit-variance entrance embeddings), whereas untied frontier models (and $\mu$P-scaled models) can initialize embeddings and the LM head independently or insert an explicit `1 / sqrt(C)` logit multiplier!

---

## 4. How Today's Initialization & Scaling Techniques Differ

From 2018 to today, initialization evolved from empirical constants to mathematically guaranteed hyperparameter transfer across model sizes:

| Technique | How It Works | Memory / Compute Tradeoff | When Pros Use It Today | Failure Mode if Misused |
| :--- | :--- | :--- | :--- | :--- |
| **Post-LN + Xavier + Warmup** *(Original 2017 Transformer)* | Normalizes *after* residual adds (`Norm(x + Branch(x))`); Xavier init on linears; long LR warmup required. | Zero extra memory, but severely caps trainable depth without exotic fixes. | Legacy encoder reproductions only. | Above ~12–24 layers, early-layer gradients vanish while late-layer updates destabilize; diverges instantly if warmup is slightly too short. |
| **Pre-LN + GPT `0.02` + `1/√(2L)`** *(GPT-2 / GPT-3 Baseline)* | Normalizes *before* branches; `Normal(0, 0.02)` on weights; residual exit matrices scaled by $\frac{1}{\sqrt{2L}}$; mandatory Final Norm. | Zero runtime cost (init-only multiply); rock-solid stability from 2 to 96+ layers at moderate widths (`C ≤ 6144`). | **Standard baseline for 100M–13B dense builds.** | Keeping fixed `0.02` when widening to `C = 16,384` (70B+) makes initial activations and logits too hot; optimal LR drifts whenever width changes. |
| **Truncated Fan-In + Depth Scaling** *(Llama / DeepSeek / Qwen style)* | Truncated Normal (`±2σ` or `±3σ`) with width-aware `std = 1/√fan_in` (or `√(2 / 5C)`), plus $\frac{1}{\sqrt{2L}}$ on `W_o` and `W_down`. | Zero runtime cost; cleanly adapts variance across any width (`C = 512` up to `C = 16,384`). | **Mainstream production default for 7B–400B+ pretraining.** | Forgetting to untie or rescale the LM head when changing embedding std spikes step-0 loss. |
| **DeepNorm** *(Sub-LN / Post-LN Scaling for 1,000 Layers)* | Multiplies residual shortcut by $\alpha = (2L)^{1/4}$ before Post-LN and shrinks branch weights by $\beta = (8L)^{-1/4}$. | Enables stable Post-LN training up to 200–1,000 layers without gradient explosion. | Specialized ultra-deep narrow architectures. | Mixing DeepNorm constants onto a standard Pre-Norm block breaks variance balance completely. |
| **$\mu$P (Maximal Update Parameterization)** *(Cerebras-GPT, MiniCPM, Frontier Scaling)* | Scales init std, residual multipliers (`1/C` output logit scale), *and* per-layer AdamW learning rates (`lr ∝ 1/fan_in` on hidden matrices) simultaneously! | Zero extra VRAM; **saves 95%+ of hyperparameter tuning FLOPs!** Tune LR/wd on a cheap 40M proxy model and transfer directly to 70B zero-shot! | **Frontier labs doing scaling-law sweeps before a flagship 30B–100B+ run.** | Partial implementation! If you adopt $\mu$P's `1/C` logit multiplier without also adopting $\mu$P's per-layer `1/C` learning-rate scaling, the output head learns 1,000× too slowly! |

### Worked Depth-Variance Comparison Table (`C = 4,096`, `V = 128,256`)

To make the interplay of width scaling, residual depth scaling, and the Final RMSNorm unmistakable, trace the exact expected step-0 standard deviations across a **32-layer** vs **80-layer** Pre-RMSNorm GPT under four initialization setups (assuming untied `W_head` has `std = 1/√4096 ≈ 0.0156`):

| Initialization Setup | Stream RMS @ Layer 0 | Stream RMS @ Layer 32 | Stream RMS @ Layer 80 | Logit Std After `FinalRMSNorm` | Logit Std *Without* `FinalRMSNorm` | Step-0 Health Verdict |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| **1. Naive `Std = 1.0`, No Depth Scale** | `1.00` | Overflow (`>10^38`) | `NaN` | `NaN` / Saturated | `NaN` | **Instant crash** on step 0 in BF16/FP16. |
| **2. Fan-In (`0.0156`), No `1/√(2L)` Scale** | `0.0156` *(or `1.0`)* | `~8.06` *(grows $\propto \sqrt{2L}$)* | `~12.69` *(grows $\propto \sqrt{2L}$)* | `~1.00` *(masked by FinalNorm!)* | `~12.7` (Loss `>22`!) | **Hidden instability**: FinalNorm hides step-0 loss, but Layer-1 signal is drowned 12:1 by noise and early updates spike! |
| **3. Fan-In + `1/√(2L)` on *ALL* Weights** | `0.0156` | `0.015600` (dead flat) | `0.015600` (dead flat) | `~1.00` | `~0.0156` | **Saddle-point stall**: Attention softmax is frozen flat (`QK^T ≈ 0`); early layers barely learn for thousands of steps. |
| **4. Fan-In + `1/√(2L)` on `W_o` & `W_down` Only** *(Pro Recipe)* | `1.00` *(or matched `0.0156`)* | **`~1.41`** | **`~1.41`** | **`~1.00` (Loss `= 11.76`)** | `~1.41` | **Gold standard**: Bounded `1.41` stream RMS at *any* depth `L`, sharp QK gradients, and step-0 loss right on $\ln(V)$! |

---

## 5. The Step-0 Pre-Flight Telemetry Checklist

A Staff Pretraining Lead **never** waits 10,000 steps to find out whether initialization worked. Before burning cluster budget, run **one single forward-and-backward pass at Step 0** on a real packed batch and audit five concrete numbers against their healthy targets:

| Step-0 Diagnostic Metric | Healthy Target Range (Example: `V = 128,256`, `L = 32`) | Red-Flag Broken Reading | Exact Mechanical Diagnosis |
| :--- | :--- | :--- | :--- |
| **1. Step-0 Cross-Entropy Loss** | **$\approx \ln(V) \pm 0.15$** *(e.g., `11.76` for 128k vocab; `10.83` for 50k; `5.55` for 256 bytes)* | `> 16.0` (e.g., `29.4`) **or** `< 5.0` at step 0 | `> 16.0`: Logits are far too wide (missing Final Norm, oversized `W_head` std, or missing `1/√(2L)`).<br>`< 5.0`: Label shift or causal mask is leaking answers! |
| **2. Logit Standard Deviation** | **`~0.5` to `~2.0`** *(max abs logit `< 8–10`)* | `Std > 10.0`, `Max > 60.0` | Softmax is one-hot saturated at step 0; step-1 gradients will spike violently and trigger heavy clipping. |
| **3. Residual Stream RMS Across Layers `0 → L`** | Smooth, bounded curve (e.g., starts `~0.02` or `~1.0` and climbs gently `< 2–3×` by Layer `L`) | Steep climb (`1.0 → 18.5`) or dead flat (`0.020000` at every single layer) | Steep climb: `1/√(2L)` scaling missing on `W_o` / `W_down`.<br>Dead flat to 6 decimals: Norm gains accidentally zeroed or branches disconnected! |
| **4. Block-1 vs Block-L Weight Grad Norm Ratio** | Within **`0.3×` to `3.0×`** of each other | `100×+` gap (`Block 1 = 0.0001`, `Block 32 = 45.0` or vice versa) | Vanishing/exploding depth signal (often accidental Post-LN without warmup or double-scaled internal projections). |
| **5. Unique `argmax` Predictions Across Batch** | Thousands of diverse token IDs across `B × T` slots *(unless untied head is zero-initialized)* | Every single position in the entire batch predicts ID `19,402`! | Huge non-zero bias on LM head, or asymmetric non-zero mean in weight initialization! |

*(Note: In advanced $\mu$P setups, engineers intentionally initialize the **untied** `W_head` to **exact zeros** so step-0 logits are `0.000`, softmax is exact $\frac{1}{V}$, and step-0 loss equals $\ln(V)$ to six decimal places — while `W_tok` stays non-zero so gradients flow immediately into `W_head` on step 1! Never zero-initialize **both** `W_head` and `W_tok`, or zero-initialize a **tied** embedding, because `0 × 0` traps gradients at zero forever!)*

---

## 6. How $\mu$P (Maximal Update Parameterization) Saves Millions in Hyperparameter Search

Suppose you want to pretrain a flagship **70B GPT** (`C = 8,192`), which costs ~$2,000,000 in GPU compute per run. You cannot afford to run twenty 70B experiments to find the best peak learning rate (`1e-4`? `3e-4`? `8e-4`?) or initialization scale! Ideally, you want to sweep 50 learning rates on a tiny **40M proxy GPT** (`C = 256`, costing $15 per run) and copy the winning learning rate directly onto the 70B model.

Under **Standard Parameterization (SP)** (classic GPT `0.02` or standard `1/√fan_in` with uniform global AdamW learning rate), **hyperparameters fail to transfer across width!** An optimal `lr = 1e-3` at `C = 256` violently diverges into `NaN` at `C = 8,192` because hidden layer updates accumulate across $8,192$ channels ($32\times$ wider dot products after step 1!).

**$\mu$P (Maximal Update Parameterization)** fixes this mathematically so every layer's feature activations change by exact $\Theta(1)$ magnitude per step regardless of whether width $C$ is `256` or `32,768`. Compare how a **32× width jump (`C: 256 → 8,192`, width multiplier $m = \frac{8192}{256} = 32$)** changes settings under SP vs $\mu$P:

| Parameter Group | Standard Parameterization (SP) Across `m = 32×` Width | $\mu$P Scaling Rule (Relative to Base Proxy `C_base = 256`) | Concrete Setting at `C = 8,192` (`m = 32`) | Why $\mu$P Guarantees Zero-Shot Width Transfer |
| :--- | :--- | :--- | :--- | :--- |
| **Token Embeddings (`W_tok`)** | `std = 0.02`, global `lr` (drifts with width!) | **Constant `init std`** (e.g., `0.1`), **Constant `lr = lr_base`** | `std = 0.1`, `lr = 1.0 × lr_base` | Lookup copies 1 row (no sum over $C$), so update scale stays width-invariant! |
| **Hidden 2D Matrices (`QKV, O, Gate, Up, Down`)** | `std = 1/√C`, global `lr` (**Explodes at `32×` width!**) | `init std ∝ 1/√m`, **AdamW `lr = lr_base / m`** (+ `1/√(2L)` on exits) | `std` shrinks `5.66×`, **`lr = lr_base / 32`** | Aligned AdamW updates sum coherently across $C$ channels; dividing `lr` by $m$ keeps feature change $\Theta(1)$! |
| **1D RMSNorm Gains (`gamma`)** | `init = 1.0`, global `lr` | `init = 1.0`, **Constant `lr = lr_base`** | `init = 1.0`, `lr = 1.0 × lr_base` | Elementwise multiply has no sum over $C$. |
| **Untied Output LM Head (`W_head`)** | `std = 1/√C`, global `lr` (Logits blow up after step 1!) | `init = 0` (or `std ∝ 1/m`) + **`1/m` logit multiplier** (or `lr = lr_base / m`) | Logits scaled by `1/32` (or `W_head std & lr ÷ 32`) | Prevents coherent step-1 feature updates from exploding output logits by $32\times$! |
| **Attention Dot-Product Scale** | $\frac{1}{\sqrt{d_{\text{head}}}}$ | **$\frac{1}{d_{\text{head}}}$** *(instead of $\frac{1}{\sqrt{d_{\text{head}}}}$ when $d_{\text{head}}$ grows!)* | `1 / 128` instead of `1 / 11.31` | Once `Q` and `K` align during training, dot products grow linearly with $d_{\text{head}}$, not $\sqrt{d_{\text{head}}}$! |

With those exact width multipliers in place, the peak learning rate discovered on a $15 laptop sweep (`C = 256`) lands right on the optimal peak learning rate of your flagship cluster run (`C = 8,192`)!

---

## 💡 Tips & Tricks

- **Strict Construction Sequence (`Build → Tie → Base Init → Depth Rescale → Optimizer`)**: Order of operations during model startup is notorious for silent bugs. Always: (1) instantiate layers, (2) tie `W_head` to `W_tok` if tied, (3) run base normal initialization across modules, (4) multiply tagged residual-exit matrices (`W_o`, `W_down`) by $\frac{1}{\sqrt{2L}}$, and (5) **only last** pass unique parameters into AdamW! Running step (3) *after* step (4) silently overwrites your $\frac{1}{\sqrt{2L}}$ scaling back to `0.02`!
- **Initialize All Linear Biases to Zero (Or Drop Biases Entirely)**: Modern LLMs (`Llama`, `Mistral`, `Qwen`, `Gemma`) disable additive biases on almost all linear layers and norms (`bias = False`). Where biases do exist, initialize them strictly to `0.0` — random non-zero biases inject systematic positive/negative drift that compounds linearly across 64 residual additions.
- **MoE Router & Expert Scaling Nuance**: In a Mixture-of-Experts FFN ([21 — Mixture of Experts](/llm/21-mixture-of-experts)) where 64 experts exist per layer but only `top-k = 2` or `8` experts fire per token, scale each active expert's `W_down` exit projection according to the **active residual contribution per token**, and initialize router gate weights with a small `std` (`~0.006–0.01`) so step-0 routing probabilities start near uniform (`1 / N_experts`) instead of immediately collapsing onto one lucky expert!
- **LoRA Adapter Asymmetric Zero Init**: When adding Low-Rank Adaptation (`ΔW = B × A`) to a pretrained checkpoint later in [25 — LoRA, QLoRA, and PEFT](/llm/25-lora-qlora-and-peft), matrix `A` gets Kaiming/Gaussian random noise while matrix `B` is initialized to **exact zeros**! Why? So at fine-tuning `step = 0`, `B × A = 0`, guaranteeing the fine-tuned model starts 100% identical to the pretrained base model with zero initial shock!
- **Centered / Zero-Centered RMSNorm Weight Option**: Some frontier architectures (such as Gemma) parameterize RMSNorm multiplicative gain as `(1.0 + w)` with `w` initialized to `0.0` instead of `g` initialized to `1.0`. Why? Because standard AdamW weight decay pulls parameters toward `0.0` — pulling `w → 0` gently regularizes the norm gain toward `1.0` (identity), whereas weight decay on standard `g` tries to crush norm gains toward `0.0`! (If using standard `g` initialized to `1.0`, always exclude 1D norm gains from weight decay!)

---

## ⚠️ Edge Cases & Gotchas

- **Framework Default Init Roulette**: Most deep-learning frameworks default `Linear` layers to uniform Kaiming (`U(-1/√C, +1/√C)`) and `Embedding` tables to **`Normal(0, std = 1.0)`**! If you forget to run a custom init pass on a tied-weight GPT, `W_tok` and `W_head` keep `std = 1.0`, producing `Std(logit) = √C ≈ 64` at `C = 4,096` and blowing up step-0 loss past `60.0`!
- **Overwriting Pretrained Weights When Adding a Head**: When loading a pretrained base checkpoint and attaching a new classification or reward-model head (`C → 1`), calling a model-wide `apply(init_weights)` helper wipes out billions of dollars of pretrained weights across all 32 blocks! Initialize *only* newly added submodules explicitly.
- **Accidental Double Depth Scaling**: Applying $\frac{1}{\sqrt{2L}}$ to `W_down` *and* also multiplying the residual branch addition by $\frac{1}{\sqrt{2L}}$ in the block's forward equation shrinks branch variance by $\left(\frac{1}{2L}\right)^2 = \frac{1}{4L^2}$! On a 64-layer model, each branch variance shrinks by **16,384×**, making all 64 blocks act like a dead identity skip connection for thousands of wasted training steps.
- **Zero-Initializing Token Embeddings (Symmetry Trap)**: Unlike an *untied* output head or a LoRA `B` matrix, you must **never** zero-initialize `W_tok` or both matrices of an MLP! If two hidden neurons or two token rows start with identical zero weights and zero biases, they receive identical gradients on every backward pass and remain mathematically clones of each other forever (**broken symmetry failure**).
- **Applying `0.02` Random Noise to RMSNorm Gains**: Writing a careless wildcard init loop like *"if parameter name ends in `.weight`, draw from `Normal(0, 0.02)`"* catches `RMSNorm.weight`! Every single normalized vector gets multiplied by random `±0.02` (including negative flips!), destroying 99.96% of signal variance entering every attention and FFN branch! Always filter norm layers explicitly or check `parameter.ndim >= 2`.
- **Trying to Fix Bad Init by Lowering Learning Rate**: When a 48-layer run spikes or NaNs on step 1 due to unscaled residual growth (`step-0 loss = 31.2`), beginners often slash learning rate by $10\times$ (`3e-4 → 3e-5`). **Learning rate has zero effect on Step-0 forward activations!** Lowering LR just forces the optimizer to spend the first 5,000 expensive steps painfully shrinking exploded weights that should have been scaled properly before Step 0.

---

## 🧠 Quick Quiz

A teammate scales your working 8-layer prototype up to a **48-layer, 4,096-width** Pre-RMSNorm GPT (`V = 100,000`, $\ln(V) \approx 11.51$, untied `W_head`). To be "extra clean", they write a global initialization rule:
- *"For every parameter tensor named `*.weight` in the entire model, sample from `Normal(mean = 0, std = 0.02)`."*
- *"Then, to prevent 48-layer explosion, multiply every weight inside `CausalSelfAttention` (`W_q, W_k, W_v, W_o`) and every weight inside `SwiGLU_FFN` (`W_gate, W_up, W_down`) by `1 / sqrt(2 * 48)` (`≈ 0.102`)."*

Before running step 1, you run the **Step-0 Pre-Flight Telemetry Check**. Predict what happens to:
1. The inputs entering every Attention and FFN branch right after `RMSNorm`.
2. The attention softmax distribution inside every head and the SwiGLU output magnitude before `W_down`.
3. The residual stream RMS across all 48 layers and early training dynamics!

<details>
<summary>Answer</summary>

Your teammate triggered **three compounding initialization disasters** that render all 48 transformer blocks virtually brain-dead at startup:

1. **`RMSNorm.weight` Crushed & Sign-Flipped by `Normal(0, 0.02)`**: Because RMSNorm's learnable gain parameter is also named `.weight` (a 1D vector of length `4,096`), the wildcard rule overwrote `1.0` gains with random numbers around `0.00 ± 0.02` (half of them negative!). Right off the bat, every normalized branch input loses **~50× of its amplitude** (`RMS ≈ 0.02` instead of `1.0`).
2. **Internal Branch Starvation from Over-Applying `1 / sqrt(96)` (`≈ 0.102`)**:
   - **Inside Attention**: `Q` gets `0.02` from RMSNorm $\times 0.102$ from `W_q` scaling, and `K` gets the exact same shrinkage! Their dot product $QK^T$ shrinks by roughly $(0.02 \times 0.102)^2 \approx \mathbf{4 \times 10^{-6}}$! Every attention score is `0.00000`, locking every attention head across all 48 layers into a frozen uniform average (`1/T`) with vanishing Q/K gradients!
   - **Inside SwiGLU FFN**: Because SwiGLU multiplies `SiLU(x W_gate) * (x W_up)` elementwise, shrinking RMSNorm (`0.02`), `W_gate` (`0.102`), `W_up` (`0.102`), *and* `W_down` (`0.102`) compounds **multiplicatively**, crushing the FFN write onto the residual stream to $\sim 10^{-7}$!
3. **Dead Flat Residual Stream & Stalled Learning**: Because all 96 branch writes are ~$10^{-7}$ compared to the `0.02` token embedding, the residual stream RMS is **dead flat (`0.020000`) from Layer 0 to Layer 48**! Ironically, `FinalRMSNorm` also has `0.02` random gain before `W_head` (`0.02`), collapsing final logits to `~0.025` — so **Step-0 loss actually prints `11.51` ($\ln V$) and fools a naive loss-only check!** Yet gradient norms on early Q/K and FFN layers are near zero (`10^-7`), meaning the 48-layer network will burn thousands of GPU hours stuck in a symmetric saddle point acting like a 0-layer unigram lookup table!

**The Clean Pro Fix**:
- Restrict normal weight init strictly to 2D+ matrices (`ndim >= 2`), keeping all 1D `RMSNorm` gains at exact **`1.0`**.
- Use fan-in width scaling (`1 / sqrt(4096) ≈ 0.0156`, truncated at `±2σ`) on all linear matrices.
- Apply depth scaling (`1 / sqrt(2 * 48)`) **exclusively** to `W_o` and `W_down` — never to `W_q, W_k, W_v, W_gate,` or `W_up`!

</details>

---

With our GPT architecture wired cleanly and every residual branch balanced so step-0 loss sits right on $\ln(V)$ with healthy gradients from Layer 1 to Layer $L$, we are finally ready to turn the engine over and train: let us dive into AdamW mechanics, learning-rate warmup, cosine/WSD schedules, weight decay, and loss-spike diagnostics in [18 — Optimizers, Schedules, and Dynamics](/llm/18-optimizers-schedules-and-dynamics).
