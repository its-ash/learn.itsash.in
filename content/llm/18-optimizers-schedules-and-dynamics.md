---
title: "18 — Optimizers, Schedules, and Training Dynamics"
description: "How AdamW actually updates billions of weights, why decoupled weight decay excludes norms and biases, warmup and cosine vs WSD schedules, critical token batch size, and diagnosing loss spikes."
section: "Building a GPT"
tags: ["adamw", "warmup", "cosine-decay", "wsd-schedule", "weight-decay", "gradient-norm", "batch-size"]
---

# 18 — Optimizers, Schedules, and Training Dynamics

💡 **In plain English**: AdamW keeps a per-parameter momentum (m) and variance (v) so every weight gets a step proportional to its own gradient noise — but decoupled weight decay so regularization doesn't get scaled by noisy historical gradients. Warmup avoids the `m/√v = ±1` sign-flip explosion on step 1; cosine vs WSD schedule changes how you can extend or checkpoint the run mid-way.

Your model architecture from [16 — GPT from Scratch](/llm/16-gpt-from-scratch) is wired cleanly, and its initial weights are scaled properly from [17 — Initialization and Residual Scaling](/llm/17-initialization-and-residual-scaling). Now comes the moment where billions of parameters actually learn: **optimization**. If your architecture is the engine block, the optimizer and learning-rate schedule are the fuel injection and governor.

In large-scale pretraining, bad optimization rarely fails quietly. Without a warmup schedule, your run explodes into `NaN` within 50 steps because early variance estimates are empty. Apply weight decay blindly to your RMSNorm scales, and your residual stream fights itself. Misalign your token batch size with your peak learning rate, and you either burn millions of GPU-hours crawling through gradient noise or trigger violent mid-run loss spikes that ruin weeks of progress.

What a Staff LLM Researcher knows by heart is that **optimization is a stateful memory and stability budget**. An optimizer does not just nudge weights downhill — it maintains 8 bytes of FP32 historical statistics for every single parameter in your network, shapes how fast old data regimes are forgotten via beta coefficients, and governs whether a sudden outlier document causes a harmless ripple or an unrecoverable divergence.

::request-flow{steps="Token Batch Gradients/Adam Moments (m, v)/LR Schedule & Clipping/Decoupled Weight Step" actions="Aggregate,Normalize,Update" notes="Sum and average gradients across millions of tokens per step, then compute the global L2 gradient norm before clipping.|Track running FP32 exponential averages of gradient direction (first moment m) and squared magnitude (second moment v).|Scale step size up linearly during warmup, then hold or decay along a Cosine or Warmup-Stable-Decay (WSD) trajectory.|Step each weight by m / sqrt(v) scaled by LR, while shrinking 2D projection matrices directly via decoupled weight decay."}
::

::mask-matrix{title="Static AdamW state per GPU after ZeRO sharding over DDP" columns="Naive DDP, ZeRO-1 to 2, ZeRO-3 and FSDP" rows="7B model static state per GPU,bad;84 GB OOMs an 80 GB H100,warn;38.5 GB with optimizer state sharded,good;10.5 GB across 8 GPUs|70B model static state per GPU,bad;840 GB fits no single GPU,warn;150.9 GB still overflows 80 GB,good;13.1 GB fits comfortably|Communication cost over DDP,good;plain 1x gradient All-Reduce,good;0 percent extra bytes moved,warn;about 50 percent All-Gather traffic"}
::

## Quick Thought Experiment

Suppose a single weight currently equals `2.0000`. You are training with a learning rate of `0.001` and a weight decay of `0.10`. On the current step, this weight happens to receive an exact task gradient of `0.0`, while its historical second-moment estimate `sqrt(v)` is large (`10.0`) from earlier turbulent steps.

How much does this weight shrink under **classic Adam with L2 regularization** versus **AdamW (decoupled weight decay)**? And what if that parameter is a 1D RMSNorm gain vector instead of a 2D attention projection matrix?

<details>
<summary>Check your reasoning</summary>

1. **Under AdamW (decoupled decay)**: Weight decay bypasses the gradient and moment buffers entirely. The parameter shrinks directly by `lr × weight_decay × w` = `0.001 × 0.10 × 2.0` = **`0.0002`**, landing at `1.9998`, regardless of how large `sqrt(v)` was in the past.
2. **Under classic Adam + L2**: The L2 penalty (`0.10 × 2.0 = 0.20`) is added into the gradient first, then divided by `sqrt(v) = 10.0` inside the adaptive update. Because this parameter had large historical gradients, its regularization gets divided down by 10×! Parameters with noisy histories barely decay, while quiet parameters decay aggressively.
3. **If it is a 1D RMSNorm scale**: In a professional LLM setup, it shrinks by **`0.0`**, because 1D normalization gains and biases are **strictly excluded** from weight decay. Shrinking a norm gain toward zero makes no sense — the norm layer exists specifically to hold activation variance near `1.0`.

</details>

---

## 1. Why AdamW Beat SGD and Classic Adam — Plus the 84 GB Memory Surprise

Why don't we train Transformers with plain Stochastic Gradient Descent (SGD) like classic computer vision models?

In a Transformer, different parameter families live on wildly different gradient scales. Token embeddings only get touched when their specific vocabulary ID appears in a batch; rare tokens get sparse bursts, while common punctuation gets hammered every step. Deep attention query-key projections see tiny, delicate gradients through softmax bottlenecks, while output projection layers near the cross-entropy loss see massive gradients. Plain SGD uses one global step size for all of them: set it high enough for deep attention layers to learn, and the output head explodes; set it low enough to keep the output head stable, and attention barely moves.

**AdamW** solves this by giving every individual parameter its own adaptive step size using two running exponential moving averages:

- **First moment (`m`, momentum)**: Running average of the gradient (`beta1`, typically `0.90`), smoothing out step-to-step direction noise.
- **Second moment (`v`, variance/curvature)**: Running average of the *squared* gradient (`beta2`, typically `0.95` in modern LLMs rather than the old `0.999` vision default). Dividing `m` by `sqrt(v)` normalizes every coordinate so steep, noisy weights take cautious steps and flat, quiet weights take confident steps.

### Why `beta2 = 0.95` Instead of `0.999`?

With `beta2 = 0.999`, the second moment averages roughly the last `1 / (1 - 0.999) = 1,000` steps. During pretraining, if an outlier batch causes a brief gradient surge, `v` stays inflated for a thousand steps, artificially paralyzing learning. Even worse, when gradient scale shifts rapidly during warmup, a slow memory lags behind reality. Lowering `beta2` to **`0.95`** gives a ~20-step half-life window: fast enough to adapt to shifting curvature and recover quickly after a micro-spike, while still stabilizing per-parameter variance.

### Concrete Worked Math: One Parameter Through Step 1 of AdamW

Let's trace a single matrix weight `w_0 = 0.5000` at **Step 1** with gradient `g_1 = 0.4000`, `lr = 0.001`, `beta1 = 0.90`, `beta2 = 0.95`, `eps = 1e-8`, and `weight_decay = 0.10`:

| Stage | Formula | Numerical Substitution | Result |
| :--- | :--- | :--- | :--- |
| **Raw first moment** | `m_1 = beta1 × 0 + (1 - beta1) × g_1` | `0.90 × 0 + 0.10 × 0.4000` | `0.0400` |
| **Raw second moment** | `v_1 = beta2 × 0 + (1 - beta2) × g_1²` | `0.95 × 0 + 0.05 × 0.1600` | `0.0080` |
| **Bias-corrected `m̂_1`** | `m_1 / (1 - beta1¹)` | `0.0400 / 0.10` | `0.4000` |
| **Bias-corrected `v̂_1`** | `v_1 / (1 - beta2¹)` | `0.0080 / 0.05` | `0.1600` |
| **Adaptive direction** | `m̂_1 / (sqrt(v̂_1) + eps)` | `0.4000 / 0.4000` | `1.0000` |
| **Decoupled decay** | `w_0 × (1 - lr × weight_decay)` | `0.5000 × (1 - 0.0001)` | `0.49995` |
| **Final weight `w_1`** | `decayed_w - lr × adaptive_dir` | `0.49995 - 0.001 × 1.0000` | **`0.49895`** |

Notice what bias correction did on Step 1: without dividing by `(1 - beta^t)`, `m_1` and `v_1` are biased heavily toward zero because their buffers initialized at `0`. And notice that on Step 1, `m̂_1 / sqrt(v̂_1)` simplifies to `+1` or `-1` (pure sign descent!), meaning every active weight moves by almost exactly `±lr` on the very first step regardless of gradient magnitude — one major reason why starting at full `lr` without warmup is lethal!

### The 84 GB VRAM Reality Check for a 7B Model

Beginners look at a 7-billion-parameter model in BF16 (2 bytes per parameter) and think: *"14 GB of weights — I can train this easily on a 24 GB GPU!"* Look at what AdamW actually requires in memory before a single token activation enters the GPU:

| Tensor State in VRAM | Precision Used | Bytes per Parameter | Size for a 7B Model | Why This Precision Is Required |
| :--- | :--- | :--- | :--- | :--- |
| **Forward/Backward Weights** | BF16 | 2 B | **14 GB** | Fast Tensor Core matrix multiplications |
| **Gradients** | BF16 (or FP32) | 2 B | **14 GB** | Accumulated across micro-batches |
| **Master Weights Copy** | FP32 | 4 B | **28 GB** | Prevents tiny `lr × step` updates from rounding to zero in BF16 |
| **Adam First Moment (`m`)** | FP32 | 4 B | **28 GB** | Preserves subtle momentum direction across thousands of steps |
| **Adam Second Moment (`v`)** | FP32 | 4 B | **28 GB** | Squared tiny gradients (`1e-5² = 1e-10`) underflow 16-bit formats |
| **Total Static State** | Mixed BF16/FP32 | **12–16 B** | **84–112 GB** | *(84 GB if master weights replace live BF16 copy on-the-fly; 112 GB if both stay resident)* |

Optimizer state alone (`m` + `v` + master weights = **84 GB**) is **6× larger than the 14 GB BF16 model weights**. This arithmetic explains why single-GPU full pretraining of a 7B model is physically impossible on an 80 GB H100 without optimizer state sharding (ZeRO/FSDP) or parameter-efficient fine-tuning ([25 — LoRA, QLoRA, and PEFT](/llm/25-lora-qlora-and-peft)).

---

## 2. How Today's Optimizers Differ

While AdamW remains the battle-tested standard, frontier labs actively research optimizers that either slash memory or exploit matrix geometry instead of treating weights as flat bags of independent scalars.

| Optimizer | How It Works Conceptually | Optimizer Memory per Param | When Pros Use It Today | Failure Mode if Misused |
| :--- | :--- | :--- | :--- | :--- |
| **SGD + Momentum** | Tracks only first moment `m`; uniform global step scaling across all layers | 4 B (FP32 `m`) | Almost never for LLM pretraining | Attention vs embedding gradient scale mismatch stalls convergence |
| **Classic Adam (+ L2)** | Mixes L2 penalty into gradient *before* dividing by `sqrt(v)` | 8 B (`m` + `v`) | Legacy codebase holdovers only | Noisy parameters get under-regularized; inferior generalization vs AdamW |
| **AdamW (FP32 State)** | Adaptive per-parameter `m / sqrt(v)` step + decoupled weight shrinkage | 8 B (`m` + `v`) + 4 B master | **Default gold standard** for dense & MoE pretraining and SFT | Exceeds single-GPU VRAM quickly without FSDP/ZeRO sharding |
| **8-bit AdamW** | Block-wise dynamic quantization of `m` and `v` states into 8-bit buckets | ~2 B (`m` + `v`) + master | Single-node SFT and memory-constrained fine-tuning | Slight degradation if block size is too coarse during volatile pretraining |
| **Lion / Adafactor** | Lion uses only sign of interpolated momentum; Adafactor factors 2D `v` into row/col sums | ~4 B (Lion) or <1 B (`v` factored) | Extreme memory-constrained large-matrix runs | Lion requires ~3–10× smaller LR and larger weight decay; narrow stability sweet spot |
| **Muon (Orthogonalized Momentum)** | Applies Newton-Schulz iterations to orthogonalize 2D matrix updates so all singular directions learn evenly | 4 B momentum for 2D matrices (+ AdamW on 1D/embeddings) | Cutting-edge high-efficiency pretraining speedruns | **Must not** be applied to embeddings, output head, or 1D norms (those still need AdamW) |

---

## 3. Weight Decay Partitioning: What Decays and What Never Should

Weight decay (`lambda`, typically **`0.10`** in pretraining) continuously pulls weights gently toward zero. Why do we want smaller weights in a massive neural network? Because bounded matrix norms keep internal activations smooth, prevent logits from exploding into extreme saturation, and force the network to distribute representations cleanly rather than memorizing brittle high-amplitude spikes.

However, applying weight decay uniformly to every tensor in the network is a classic rookie mistake:

- **Decay (`weight_decay = 0.10`)**: All **2D weight matrices** — Query, Key, Value, and Output projections; SwiGLU Gate, Up, and Down FFN matrices. (Whether token embeddings and the LM head get decayed varies by lab recipe, though many modern recipes decay them or tie them carefully.)
- **Do NOT Decay (`weight_decay = 0.0`)**:
  - **RMSNorm / LayerNorm 1D gain vectors (`gamma`)**: A norm layer normalizes a vector to unit RMS and multiplies by `gamma` (initialized to `1.0`). Decaying `gamma` toward `0.0` crushes the signal coming out of every norm, forcing the immediately following linear matrix to inflate its weights just to undo the shrinkage!
  - **All 1D bias vectors** (if your architecture uses biases at all; most modern Llama/Qwen-style architectures omit biases entirely).
- **The Tied-Embedding Trap**: When input token embeddings share the exact same physical weight matrix as the final language-modeling head (common in models under ~8B parameters), that tensor must be registered in your optimizer **exactly once**. Registering both references causes double weight decay and corrupts Adam moment buffers.

---

## 4. Learning Rate Schedules: Warmup, Cosine, and Modern WSD

Even with AdamW, keeping a constant high learning rate from step zero to the end of training fails at both ends: it explodes at the beginning and bounces around the minimum at the end without settling.

### Why Warmup Is Mandatory

At Step 0, `m = 0` and `v = 0`. Even with bias correction, your first few batches give a noisy, low-sample estimate of gradient variance `v`, and as we proved in the table above, Step 1 moves weights by nearly `±1.0 × lr`. Furthermore, early random attention heads haven't stabilized their entropy yet. **Linear warmup** ramps the learning rate smoothly from `0` up to `peak_lr` over the first **0.5% to 2% of total optimizer steps** (typically 1,000–2,000 optimizer steps), giving `v` time to map the true gradient scale of every layer before taking full strides.

### Concrete Schedule Math: Tracing 10,000 Optimizer Steps

Suppose `peak_lr = 3.0 × 10⁻⁴` (`0.0003`), `min_lr = 3.0 × 10⁻⁵` (10% floor), `warmup = 1,000` steps, and `total = 10,000` steps. Let's compare **Cosine Decay** against the modern **WSD (Warmup-Stable-Decay)** schedule (assuming WSD holds peak LR steady until step 8,500, then rapidly decays over the final 1,500 steps):

| Optimizer Step | Phase of Training | Cosine Schedule LR | WSD Schedule LR | What Is Happening Inside the Weights |
| :--- | :--- | :--- | :--- | :--- |
| **Step 100** | Early Warmup (10%) | `3.0 × 10⁻⁵` | `3.0 × 10⁻⁵` | Second moment `v` calibrates across layers without violent jumps |
| **Step 1,000** | Peak Reached | `3.00 × 10⁻⁴` | `3.00 × 10⁻⁴` | Full stride begins; coarse syntax and high-frequency statistics lock in |
| **Step 5,500** | Mid-Run (50% post-warmup) | `1.65 × 10⁻⁴` | `3.00 × 10⁻⁴` | Cosine is already halfway down; WSD keeps exploring fast at full peak LR |
| **Step 8,500** | Late Run | `4.81 × 10⁻⁵` | `3.00 × 10⁻⁴` | WSD branches off a checkpoint here right before starting cooldown! |
| **Step 9,250** | Cooldown / Annealing | `3.46 × 10⁻⁵` | `1.65 × 10⁻⁴` | WSD drops rapidly (often mixing in ultra-high-quality math/code data) |
| **Step 10,000** | Final Floor | `3.00 × 10⁻⁵` | `3.00 × 10⁻⁵` | Gradient noise settles into a sharp, low-perplexity basin; both hit similar loss |

### How Today's LR Schedules Differ

| Schedule | Shape After Warmup | Operational Advantage | Why Frontier Labs Choose or Avoid It Today |
| :--- | :--- | :--- | :--- |
| **Cosine Decay** | Smooth half-cosine curve down to ~10% of peak LR | Very forgiving; strong final perplexity when token budget `D` is known upfront | **Hard to extend**: you must commit to `total_steps` on Day 1. Training past `total_steps` at floor LR wastes compute. |
| **Linear Decay** | Straight diagonal line from peak LR to floor | Simple, predictable loss drop per billion tokens | Requires pre-committing `total_steps` just like Cosine. |
| **WSD (Warmup-Stable-Decay)** | Constant plateau at peak LR for 80–90% of run, then steep 10–20% cooldown ("annealing") | **Continual pretraining superpower**: keep training the stable trunk forever, and branch off short cooldowns whenever you want a release! | Preferred by many modern open-weight families (e.g., MiniCPM, DeepSeek/Llama-style continual stages); enables mixing pristine data during the final decay phase. |

---

## 5. Critical Batch Size, Token Counting, and Gradient Norm Telemetry

In LLM training, **batch size is always measured in tokens, never sequences**. If you train with 4 sequences per GPU × 4,096 context length × 8 gradient-accumulation micro-steps × 32 GPUs, your **Global Token Batch Size** is `4 × 4,096 × 8 × 32 = 4,194,304` (~4.2M tokens per optimizer step).

Why does token batch size dictate learning rate?
- At tiny batch sizes (e.g., 32K tokens), each step's gradient has high random variance from whatever handful of documents appeared. Increasing batch size averages out noise, making the true descent direction clearer — up to the **critical batch size** (often 2M–16M tokens depending on model scale and loss level).
- Below the critical batch size, doubling your token batch size lets you roughly increase `peak_lr` (by square-root scaling `sqrt(2) ≈ 1.41×`, or mild linear scaling at very small sizes) and cut step count in half.
- **Above the critical batch size**, gradients are already noise-free! Doubling a 16M-token batch to 32M tokens no longer gives you twice the progress per step — you just burn twice as many tokens to make almost the exact same parameter update. Modern pretraining runs often **ramp batch size up** mid-training (e.g., starting at 2M tokens when gradients are coherent early on, then stepping to 4M or 8M tokens later when finer signal requires averaging more documents).

### Gradient Norm Telemetry and Loss Spikes

Before every optimizer step, you compute the **Global Gradient L2 Norm** — the square root of the sum of squared gradients across every single parameter in the entire model — and **clip** it (typically at `max_norm = 1.0`). If the global norm is `4.0`, every gradient tensor in the network is multiplied by `1.0 / 4.0 = 0.25` so direction is preserved while step magnitude is capped.

A pro watches `grad_norm_pre_clip` on the training dashboard more closely than loss itself:
1. **Early Warmup**: Norm starts elevated (`2.0`–`5.0`), clipping fires frequently, then settles smoothly into a calm band (`0.15`–`0.50`).
2. **Pre-Spike Warning**: One or two steps *before* a catastrophic loss spike, `grad_norm_pre_clip` suddenly jumps 10×–50×. Clipping saves single-step anomalies, but if three consecutive batches trigger violent norm jumps (from a corrupted HTML dump, repeated 50,000-token garbage strings, or an overly aggressive LR), the Adam moments absorb bad directions, attention logits blow past numerical stability, and loss spikes upward.
3. **Recovery Protocol**: Never keep training once loss turns `NaN` or plateaus high above its pre-spike trajectory — Adam's `m` and `v` buffers are poisoned. Roll back to a checkpoint saved *before* the turbulence, inspect or deterministic-skip the offending data shard batch, and verify whether `beta2 = 0.95` and QK-Norm ([13 — Transformer Blocks, Norms, Residuals, and FFNs](/llm/13-transformer-blocks-norms-residuals-ffns)) are enabled if attention logit growth is the culprit.

---

## 6. Distributed Optimizer State Sharding (ZeRO / FSDP) — How 84 GB Fits Across GPUs

Earlier we saw that a 7B model needs **84 GB** of static BF16/FP32 training state — and a 70B dense model needs **`70B × 12 B = 840 GB`** of static state before activations! No single 80 GB H100 or 141 GB H200 GPU on Earth can hold 840 GB. How do we train 70B+ dense models without changing a single mathematical update of AdamW?

In classic naive **Distributed Data Parallelism (DDP)** across `W = 8` GPUs, every single GPU redundantly stores its own identical 84 GB copy of the FP32 master weights, FP32 AdamW `m` and `v` moments, BF16 weights, and BF16 gradients! You buy `8 × 80 GB = 640 GB` of cluster HBM, yet you still cannot fit a model larger than 80 GB.

**ZeRO (Zero Redundancy Optimizer)** and **FSDP (Fully Sharded Data Parallel)** eliminate that 8× duplication in three progressive stages without altering the exact math of AdamW:

| Sharding Stage | What Is Sharded Across `W = 8` GPUs? | Per-GPU Static Memory (7B Model on 8 GPUs) | Per-GPU Static Memory (70B Model on 64 GPUs) | Communication Cost Over Naive DDP |
| :--- | :--- | :--- | :--- | :--- |
| **Naive DDP** | Nothing (100% duplicated on every GPU) | **84.0 GB** (OOMs on 80 GB GPU!) | **840.0 GB** (Impossible) | Baseline `1×` gradient All-Reduce |
| **ZeRO-1 (Optimizer State)** | FP32 Master Weights + AdamW `m` & `v` (`12 B/param ÷ W`) *(keeping live BF16 weights + grads replicated)* | `14 + 14 + (84 / 8)` = **38.5 GB** *(or `24.5 GB` reusing live weights)* | `140 + 140 + (840 / 64)` = **293.1 GB** (Still OOMs) | **0% extra** (same total bytes moved as DDP!) |
| **ZeRO-2 (+ Gradients)** | Optimizer State **+ BF16 Gradients** (`(12 + 2) B ÷ W`) | `14 + (70 / 8)` = **22.75 GB** | `140 + (700 / 64)` = **150.9 GB** (Still OOMs on 80 GB) | **0% extra** (Reduce-Scatter + All-Gather equals All-Reduce!) |
| **ZeRO-3 / Full FSDP (+ Weights)** | **Everything**: Optimizer + Gradients + Live BF16 Weights (`12–16 B ÷ W`) | `84 / 8` = **`10.5 GB`!** | `840 / 64` = **`13.1 GB`!** (Fits comfortably on 80 GB!) | **+50% communication** (All-Gathers BF16 layer weights just-in-time before forward & backward, then frees them!) |

Look at why **FSDP / ZeRO-3** is one of the cleanest systems ideas in modern AI:
1. Before Layer 5 runs its forward pass, all 64 GPUs perform a fast background **All-Gather** of Layer 5's BF16 weights (overlapping the network transfer while Layer 4's Tensor Cores are busy multiplying!).
2. Every GPU runs Layer 5 on its own local slice of tokens, then **immediately deletes the other 63/64ths of Layer 5's weights from VRAM**.
3. During backward, Layer 5's weights are All-Gathered one more time, local gradients are computed and **Reduce-Scattered** so each GPU receives only the summed global gradient for its `1/64th` shard, and each GPU runs FP32 AdamW locally on its tiny `13.1 GB` shard!

### Step-by-Step Diagnostic Playbook When Training Diverges

When a large run suffers a loss spike or mysterious plateau, pros follow a strict diagnostic checklist before touching architecture hyper-knobs:

| Observed Symptom on Dashboard | Mechanical Diagnosis | Immediate Pro Action |
| :--- | :--- | :--- |
| **`NaN` within Steps 1–50** | Missing LR warmup, `peak_lr` 10× too high, or unscaled FP16 overflow | Verify BF16 precision, check `warmup ≥ 1%` of optimizer steps, and confirm step 0 starts near `0.0` LR |
| **Steady climb in `grad_norm` starting mid-run, then sudden spike** | Attention Q·K dot-product logits growing unboundedly across deep layers (`max_attention_logit > 80`) | Enable **QK-Norm** (RMSNorm on Q and K before dot product), verify `weight_decay = 0.1` is active on 2D matrices, or lower `peak_lr` slightly |
| **Single vertical 1-step spike at Step 41,208 that recovers slowly** | Corrupted document shard (e.g., minified 100KB base64 string or broken UTF-8 token repeat) + slow `beta2 = 0.999` | Use `beta2 = 0.95` so variance recovers in ~20 steps; hash and inspect the exact step's batch token IDs |
| **Training loss drops rapidly while validation loss rises at Epoch 2** | Token batch repeated from non-shuffled shard or narrow domain overfitting | Verify data loader shard cursor distribution, global deduplication ([15 — Pretraining Data Pipelines](/llm/15-pretraining-data-pipelines)), and weight decay |
| **Loss stops dropping completely halfway through run, `grad_norm` tiny** | Scheduler `total_steps` miscounted in micro-batches, hitting `min_lr` 8× early! | Plot logged `actual_lr` vs `opt_step` — confirm scheduler only advances on actual `optimizer.step()` calls |

---

## 💡 Tips & Tricks

- **VRAM Math**: Budget **12 to 16 bytes per trainable parameter** for static BF16 + FP32 AdamW training state (`2B weights + 2B grads + 4B master + 4B m + 4B v`), *before* adding token activations.
- **Schedule Units**: Always define warmup and decay lengths in **total tokens** or **optimizer steps**, never micro-batches. Changing gradient accumulation from `4` to `8` silently doubles your warmup duration if your scheduler ticks on micro-batches!
- **Hyperparameter Scaling with Model Width**: Larger models require **smaller** peak learning rates. While a 125M model thrives at `6e-4` to `1e-3`, a 7B model typically peaks around `3e-4`, and a 70B model drops closer to `1.5e-4` so wide matrix updates don't overshoot activation scales.
- **Beta Tuning**: Use `beta1 = 0.9, beta2 = 0.95` (and `eps = 1e-8`) for pretraining rather than framework defaults (`beta2 = 0.999`). Faster second-moment forgetting dramatically improves recovery from transient bad batches.
- **Telemetry**: Always log the **pre-clip** global gradient norm alongside `clip_fraction` (percentage of steps where norm > `1.0`). If `clip_fraction` stays above 80% after warmup finishes, your peak LR or initialization scale is too high.
- **WSD Cooldown Data**: When using a Warmup-Stable-Decay schedule, swap your data mixture during the final 10–15% decay phase toward curated math, code, textbooks, and clean factual text — the model locks high-quality distributions into its final sharp minimum.

---

## ⚠️ Edge Cases & Gotchas

- **Using `Adam(..., weight_decay=0.1)` Instead of `AdamW`**: Framework `Adam` implementations inject `weight_decay × w` into the gradient *before* dividing by `sqrt(v)`, coupling regularization to historical gradient noise and degrading validation perplexity by full tenths of a point. Always use decoupled **AdamW**.
- **Decaying RMSNorm Scales**: Forgetting to filter 1D parameters out of the decay group continually pulls normalization gains toward zero, destabilizing residual variance and fighting downstream projection matrices.
- **Clipping Per Micro-Batch**: When accumulating gradients across `K` micro-batches ([19 — Mixed Precision, Accumulation, and Checkpointing](/llm/19-mixed-precision-accumulation-checkpointing)), clipping after each individual micro-batch changes the mathematical direction of the summed gradient and biases updates away from hard examples. Accumulate all `K` micro-batches first, unscale if needed, clip **once** globally, then step.
- **Forgetting `/ K` on Accumulated Gradients**: Summing `K = 8` micro-batch mean losses without dividing by `8` inflates raw gradients 8×. Even though AdamW normalizes `m / sqrt(v)`, the sudden scale mismatch wrecks gradient clipping thresholds (your `max_norm = 1.0` effectively becomes `0.125`!) and distorts `eps` stability.
- **Training Past Cosine `total_steps`**: Many naive cosine formulas mirror back *upward* once `step > total_steps` because `cos(pi × 1.2)` starts rising again! Always clamp the schedule strictly to `min_lr` for any steps beyond `total_steps`.
- **Double-Registering Tied Embeddings**: If input embeddings and the output LM head point to the same matrix, passing poorly deduplicated parameter lists applies weight decay twice per step on vocabulary vectors.

---

## 🧠 Quick Quiz

You are pretraining an 8B dense Transformer with `peak_lr = 3e-4`, global batch size of 4M tokens (achieved via gradient accumulation `K = 8`), and cosine decay over 100,000 planned steps. At step 14,200, your validation loss looks healthy, when suddenly training loss jumps from `2.15` to `6.80` over four steps. Looking at your logs, you notice two strange things: (1) your logged `grad_norm` never exceeded `1.0000` even during the explosion, and (2) your warmup finished at optimizer step `250` even though you configured `warmup = 2000`.

What two bugs are hiding in your setup, and how should you recover the run?

<details>
<summary>Answer</summary>

1. **Bug 1 — Logging post-clip gradient norm**: Your logged `grad_norm` capped cleanly at `1.0000` because you measured the norm *after* clipping rather than capturing the pre-clip norm returned by the clipper. You blinded yourself to a massive `50×` pre-clip gradient spike warning on step 14,199.
2. **Bug 2 — Stepping the scheduler on micro-batches instead of optimizer steps**: With `K = 8` gradient accumulation, ticking the scheduler every micro-batch burned through `warmup = 2000` in `2000 / 8 = 250` actual optimizer steps — and worse, your 100,000-step cosine curve will bottom out at step `12,500` (meaning by step 14,200, an unclamped cosine formula has already started **climbing back up** past the minimum!).
3. **Recovery**: Do not continue from step 14,204 — AdamW's `m` and `v` buffers are corrupted. Fix the scheduler to tick once per optimizer step, clamp steps `> total_steps` to `min_lr`, log pre-clip norms, reload the last clean checkpoint (e.g., step 14,000) *with its saved optimizer state*, and inspect the data shard around step 14,200 for malformed outlier sequences.

</details>
