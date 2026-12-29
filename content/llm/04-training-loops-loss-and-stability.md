---
title: "04 — Training Loops, Loss, and Stability"
description: "The operational heartbeat of LLM training: shifted token windows, document-level leakage prevention, SGD vs. AdamW moment mechanics, gradient accumulation, global norm clipping, and systematic NaN diagnosis."
section: "Foundations"
tags: ["training-loop", "adamw", "gradient-clipping", "accumulation", "data-leakage", "stability", "nan-debugging"]
---

# 04 — Training Loops, Loss, and Stability

Picture two LLM engineers running their first pretraining experiments over a weekend.

Engineer A wakes up ecstatic: training loss plunged from `10.8` to `0.9`, and held-out validation loss plunged right alongside it to `0.95`! Yet when tested on a fresh paragraph written that morning, the model outputs incoherent gibberish. Why? Engineer A concatenated all raw text files into one giant token list, sliced `512`-token overlapping windows, and *then* randomly assigned 90% of windows to Train and 10% to Validation—meaning 511 out of 512 tokens in almost every validation window had just been memorized inside an adjacent training window!

Engineer B split documents cleanly first, launched a deeper 24-layer run, watched loss drop nicely for 800 steps, and then hit a vertical spike to `NaN` at step 801 because they accumulated 8 micro-batches without dividing each micro-batch loss by `8` and clipped gradients *before* unscaling FP16 loss values.

An LLM training loop is **an unforgiving state machine**. Every single optimizer step executes an exact sequence of contracts—from how token blocks are shifted and split, to how old gradients are cleared, how micro-batches accumulate, how global gradient norms are clipped, and how **AdamW** updates weights using running moment estimates. Break one contract, and weeks of GPU compute produce either silent memorization or instant divergence.

::request-flow{steps="Shifted Token Batch/Masked Mean Loss/Accumulate & Clip/AdamW Weight Step" actions="Forward & Score,Backward (÷ K),Clip & Update" notes="A chunk of T+1 tokens [4, 19, 82, 7, 2] splits into Input x = [4, 19, 82, 7] and shifted Target y = [19, 82, 7, 2].|Cross-entropy scores all B × T predictions in parallel, summing valid losses and dividing strictly by non-ignored token count.|Gradients accumulate across K micro-batches (each loss ÷ K); then global L2 norm across all parameters is clipped to 1.0.|AdamW updates moments m and v in FP32, applies adaptive step + decoupled weight decay, and clears grad buffers to None."}
::

::scale-bars{title="Gradient vote share per micro-batch under exact token weighting" bars="Micro-Batch 1 (180 valid tokens),45,naive split votes 25|Micro-Batch 2 (160 valid tokens),40,naive split votes 25|Micro-Batch 3 (10 valid tokens - short reply),2.5,naive split still votes 25|Micro-Batch 4 (50 valid tokens),12.5,naive split votes 25"}
::

## Quick Thought Experiment

Suppose your single 80 GB GPU can only fit a micro-batch of `4` sequences at context length `4,096` (`16,384` tokens), while your target stable pretraining batch size is `32` sequences (`131,072` tokens)—requiring **`K = 8` gradient accumulation micro-steps** per optimizer update.

A teammate sets up the 8-step accumulation loop in two seemingly sensible ways:
1. They compute standard mean cross-entropy loss on each micro-batch and run backward 8 times **without dividing each micro-batch loss by `8`**, thinking *"AdamW normalizes gradient magnitudes using `m / √v` anyway, so an 8× factor cancels out!"*
2. To be extra safe against spikes, they apply `clip_grad_norm(max_norm = 1.0)` **at the end of every micro-step (all 8 times)** instead of once right before the optimizer step.

Which of those two choices actually changes the mathematical training algorithm—and what breaks?

<details>
<summary>Check your reasoning</summary>

**Both choices break the mathematics, in two distinct ways!**

1. **Forgetting to divide by `K = 8` does NOT fully cancel out**: While AdamW's ratio `m / (√v + ε)` is nearly scale-invariant once `√v >> ε`, three crucial things break immediately:
   - Your **global gradient norm** before clipping becomes **8× larger**, triggering constant aggressive clipping at `1.0` even on completely normal batches!
   - Wherever gradients are tiny (so `√v` is comparable to `ε = 10^-8`), an 8× inflated numerator takes 8× larger steps.
   - Any logged gradient-norm telemetry becomes off by 8×.
2. **Clipping inside every micro-step changes the gradient direction**: The true large-batch gradient is the average `g_total = (g_1 + g_2 + ... + g_8) / 8`, where noisy outliers in micro-batch 3 cancel against opposite noise in micro-batch 7 before you measure `||g_total||`. If you clip `g_1` after step 1, then clip `g_1 + g_2` after step 2, and so on, early micro-batches get shrunk repeatedly (`8` times for `g_1` vs. `1` time for `g_8`!), heavily biasing updates toward whichever sequence happened to sit in the final micro-batch! **Always divide loss by `K` (or normalize over total valid tokens across all `K` micro-batches) and clip global norm exactly ONCE right before `optimizer.step()`.**

</details>

## 1. Shifted Token Windows and Split Hygiene (Zero Leakage)

How does a raw corpus of documents turn into supervised `(Input, Target)` batches when nobody manually labeled millions of words?

Through a **one-position causal shift**. Take a 6-token stream `[101, 45, 892, 12, 77, 2]` (representing `"<bos> Light travels very fast <eos>"`) and set context block size `T = 5`:
- **Input sequence `x` (first `T` tokens)**: `[101,  45, 892,  12,  77]`
- **Target sequence `y` (last `T` tokens)**: `[ 45, 892,  12,  77,   2]`

Read each vertical column pair: slot 0 sees `[101]` and targets `45`; slot 1 sees `[101, 45]` and targets `892`; slot 4 sees `[101, 45, 892, 12, 77]` and targets `2` (`<eos>`). Every chunk of length `T + 1` automatically creates `T` dense prediction targets!

### The Four Laws of Data Split Hygiene

Because language models have massive memorization capacity, splitting data carelessly makes validation curves completely fraudulent. Compare what happens under naive splits versus production protocol:

| Splitting Mistake | What Actually Happened Mechanically | Symptom on Train / Val Curves | Production Fix |
|---|---|---|---|
| **1. Window First, Split Second** | Overlapping or adjacent chunks from the exact same article land in both Train and Val | Val loss tracks Train loss down to `0.5`, yet live generation fails on new topics | **Split whole documents first** (by deterministic document hash), *then* tokenize and pack independently inside each split |
| **2. Line/Random Split Without Dedup** | Web dumps often contain 50 near-identical copies of boilerplate articles or GitHub forks across both sides | Val perplexity looks artificially low because heavily duplicated clusters dominate average tokens | Run **exact + MinHash fuzzy deduplication** ([Ch 15](/llm/15-pretraining-data-pipelines)) before assigning document clusters to Train vs. Val |
| **3. Tuning Hyperparameters on Test** | Running 40 sweeps and reporting the run with lowest Val perplexity as "generalization" | Subtle overfitting to the validation slice (especially on small domain corpora) | Maintain **three strict partitions**: `Train` (gradients), `Validation` (hyperparameter & checkpoint sweeps), and locked `Test` (touched once) |
| **4. Mean of Batch Means** | Averaging `loss_batch_1` (4,096 valid tokens) equally with `loss_last_batch` (80 valid tokens) | Validation score jitters whenever batch size changes! | Accumulate **`total_nll_sum / total_valid_tokens`** across the entire validation pass (`shuffle = False`) |

## 2. The Exact Anatomy of One Training Step (And What Breaks If Out of Order)

Every modern LLM training step executes **seven sequential operations**. Swap the order of even two adjacent steps, and subtle corruption enters the run:

| Step # | Exact Action Performed | Why This Exact Position Is Mandatory | What Happens If You Skip or Misorder It |
|---|---|---|---|
| **1** | **Set Train Mode** (activates dropout if used) | Ensures stochastic layers match training behavior | Leaving model in `eval()` disables regularizers; leaving `train()` on during validation adds random dropout noise to val perplexity! |
| **2** | **Clear Old Gradients (`None`)** | Resets `.grad` pointers before fresh accumulation starts | Gradients add endlessly onto previous steps' leftovers, acting like exploding momentum + corrupt directions |
| **3** | **Micro-Batch Loop (`1..K`)**: Forward → Valid-Token Loss (`÷ K`) → Finite Check → Backward | Computes exact large-batch mean gradient in bounded activation memory | Skipping the **pre-backward finite check** lets one `NaN` batch overwrite healthy `.grad` buffers before you can log the culprit batch! |
| **4** | **Unscale Gradients** *(only if using FP16 dynamic loss scaling)* | Divides artificially scaled FP16 gradients back to true physical units | Clipping *before* unscaling compares `65536 × ||g||` against threshold `1.0`, shrinking updates `65,536×` too small! |
| **5** | **Clip Global Gradient L2 Norm** (typically `max_norm = 1.0`) | Rescales the entire model's combined gradient vector uniformly if `||g|| > 1.0` | Clipping per-tensor instead of **global norm** distorts relative layer update directions; skipping clipping lets one noisy web document blow up weights |
| **6** | **Update Learning Rate Schedule** (Warmup / Cosine / WSD for step *t*) | Sets exact `lr_t` for the current optimizer step (not per micro-batch!) | Stepping scheduler every micro-batch finishes your 100,000-step cosine decay **8× too early** at step 12,500! |
| **7** | **Optimizer Step (`AdamW`)** | Updates FP32 moments `m`, `v`, master weights, and casts down to BF16 weights | Stepping inside validation (`opt.step()` without `no_grad()`) literally trains on your held-out evaluation benchmark! |

## 3. Optimizers Demystified: Why AdamW Beat SGD and Plain Adam

Why can't we train a 70B Transformer with classic **Stochastic Gradient Descent (`SGD`)**—which needs zero extra optimizer moment memory (`0 GB` instead of `56 GB` on a 7B model!)?

Because different parts of a Transformer live on wildly different curvature landscapes simultaneously:
- Rare token rows in the `128,000`-word embedding table might appear once every 500 batches (needing a decisive step when they finally show up), while `"the"` appears 200 times in every batch.
- Attention Query/Key dot-product gradients scale very differently from RMSNorm scale vectors and SwiGLU down-projections.

A single global scalar learning rate `lr` in SGD is either far too slow for rare embeddings and early attention projections, or so large that frequent projections explode. **AdamW** solves this by maintaining two running exponential moving averages in FP32 for **every individual parameter** in the network:
1. **First Moment `m_t`** (typically `β1 = 0.9`): Smooths recent gradients (`0.9 × m_{t-1} + 0.1 × g_t`), acting like momentum so noisy zig-zags cancel out while steady directions build speed.
2. **Second Moment `v_t`** (typically `β2 = 0.95` in modern LLMs, down from `0.999`!): Tracks recent *squared* gradients (`0.95 × v_{t-1} + 0.05 × g_t^2`), measuring local gradient volatility.

### Concrete Worked Math: SGD vs. Adam vs. AdamW on One Weight

Suppose a single weight currently sits at **`w = 2.000`**, receives a steady gradient **`g = +0.100`** after warmup (so bias-corrected `m = 0.100` and `v = 0.010`, meaning `√v = 0.100`), with learning rate **`lr = 0.001`** (`10^-3`) and weight decay **`λ = 0.1`**:

| Optimizer | Exact Update Rule | Adaptive Gradient Step | Weight Decay Shrink | New Weight `w_new` | Why Modern LLMs Use / Avoid It |
|---|---|---|---|---|---|
| **SGD + L2** | `w - lr × (g + λ w)` | `0.001 × 0.100 = 0.0001` | `0.001 × (0.1 × 2.0) = 0.0002` | **`1.9997`** | **Avoided for LLMs**: step depends linearly on raw `g`; rare/flat parameters barely move while steep attention layers diverge |
| **Plain Adam + L2** (Coupled Bug!) | Folds `λ w` *into* `g_eff = g + λ w = 0.300` before `m / √v`! | `(m_eff / √v_eff) = 0.300 / 0.300 = +1.000`! Total move = `0.001 × 1.0 = 0.0010` | **Swallowed inside `√v`!** Large gradients drown out weight decay; zero gradients still get normalized to full `±lr`! | **`1.9990`** | **Broken Regularization**: coupling L2 penalty inside `g` means parameters with large data gradients receive *almost zero* effective weight decay! |
| **AdamW** (Decoupled Standard) | `w - lr × (m / (√v + ε)) - (lr × λ × w)` | `0.001 × (0.100 / 0.100) =` **`0.0010`** (normalized unit step!) | `0.001 × 0.1 × 2.000 =` **`0.0002`** (cleanly proportional to `w`!) | **`1.9988`** | **Universal Baseline**: every weight shrinks gently toward zero at exact rate `lr × λ` regardless of gradient scale! *(Note: 1D norms & biases exclude decay: `λ = 0`)* |

Look closely at two critical insights in that AdamW column:
1. **Why Warmup Is Non-Negotiable ([Ch 18](/llm/18-optimizers-schedules-and-dynamics))**: Because `m / √v` divides a gradient by its own magnitude (`0.100 / 0.100 = 1.0`, and even `50.0 / 50.0 = 1.0`!), on step 1 of training when `v` has only seen a single noisy random batch, AdamW moves *every* parameter by nearly full `±lr` regardless of curvature! Starting `lr` near `0` and ramping linearly over `1,000–2,000` steps lets `v` stabilize before full-sized steps fire.
2. **Why Modern LLMs Use `β2 = 0.95` Instead of `0.999`**: With `β2 = 0.999`, `v` averages over the past `~1,000` steps (`1 / (1 - 0.999)`). If a rare loss spike hits at step 10,000, `v` stays bloated for a thousand steps afterward—or adapts too sluggishly when entering a sharp region. Setting **`β2 = 0.95`** (averaging over `~20` steps) lets the denominator adapt 50× faster to sudden curvature shifts, dramatically improving recovery from pretraining spikes!

## 4. Global Gradient Norm Clipping Explained Simply

Imagine your model has just two weights whose gradients on a normal batch are `[0.3, 0.4]` (global L2 length = `√(0.3^2 + 0.4^2) = 0.5`). On batch #4,192, a corrupted 8,000-token HTML table produces freak gradients `[300.0, 400.0]` (global L2 length = **`500.0`**).

Without **Global Norm Clipping (`max_norm = 1.0`)**:
- Those `300` and `400` shocks slam straight into `m_t`, potentially kicking weights far outside the stable basin in a single step.

With **Global Norm Clipping (`max_norm = 1.0`)**:
- We measure one combined length `||g||` across **every trainable parameter in the entire 70B model**.
- Since `500.0 > 1.0`, we multiply *every* parameter's gradient by the exact same scalar factor `1.0 / 500.0 = 0.002`, turning `[300.0, 400.0]` into **`[0.6, 0.8]`** (new global length = `√(0.36 + 0.64) = 1.00`, **exact same `3:4` direction preserved!**).

Pro diagnostic trick: **Always log the *unclipped* global gradient norm right before clipping!** If your unclipped norm normally cruises around `0.25–0.60` and suddenly hovers at `15.0` every single step, clipping at `1.0` is keeping the patient on life support while an impending architectural instability (exploding QK logits or excessive learning rate) brews underneath.

### Worked End-to-End Trace: 4 Micro-Batches With Variable Padding Masks

Because masked token counting inside gradient accumulation trips up even experienced engineers, let us walk through exact numbers for **1 global optimizer step** split across **`K = 4` micro-batches** (where each micro-batch holds `2` sequences of length `100` = `200` total token slots, some of which are masked user prompt or padding tokens):

| Micro-Batch | Total Slots | Valid Target Tokens (*N_i*) | Sum of Raw Valid Losses (*S_i*) | Per-Micro-Batch Mean (`S_i / N_i`) | Naive `(S_i / N_i) ÷ 4` Weight per Valid Token | Exact Token-Weighted Formula (`S_i ÷ N_global`) |
|---|---|---|---|---|---|---|
| **Micro-Batch 1** | `200` | `180` tokens (long answer) | `360.0` | `2.00` | `1 / (4 × 180) =` **`0.00139`** | `1 / 400 =` **`0.00250`** |
| **Micro-Batch 2** | `200` | `160` tokens (long answer) | `320.0` | `2.00` | `1 / (4 × 160) =` **`0.00156`** | `1 / 400 =` **`0.00250`** |
| **Micro-Batch 3** | `200` | **`10` tokens** (short `"Yes."` reply!) | `20.0` | `2.00` | `1 / (4 × 10) =` **`0.02500`** (**18× over-weighted!**) | `1 / 400 =` **`0.00250`** |
| **Micro-Batch 4** | `200` | `50` tokens (medium answer) | `100.0` | `2.00` | `1 / (4 × 50) =` **`0.00500`** | `1 / 400 =` **`0.00250`** |
| **Global Step Total** | `800` | **`N_global = 400` valid tokens** | **`S_global = 800.0`** | True Global Mean = **`800 / 400 = 2.00`** | Unequal token votes cause erratic gradient spikes on short replies! | **Every single valid token across all 4 micro-batches gets exact `1 / 400` weight!** |

That small table makes a subtle production bug obvious at a glance: during **dense pretraining** (where sequences are packed edge-to-edge with zero padding, so `N_1 = N_2 = N_3 = N_4 = 200`), naive `mean_loss ÷ K` and exact `sum_loss ÷ N_global` are mathematically identical. The moment you transition to **loss-masked SFT or padded sequences** ([Chapter 24](/llm/24-supervised-fine-tuning-and-chat-templates)), `N_i` varies wildly across micro-batches, and pre-counting `N_global = 400` across the 4 micro-batches before dividing eliminates mysterious SFT gradient spikes overnight!

💡 **In plain English**: Every valid token deserves exactly one vote in the gradient. Naive per-microbatch averaging accidentally gives short answers more votes than long ones. Sum all token losses globally, then divide once by the total valid-token count.

## 5. Systematic NaN Forensics: Finding the Exact Culprit in 5 Minutes

When a training loop hits `NaN`, amateurs tweak random hyperparameters and restart for another 12 hours. Staff engineers run a deterministic isolation checklist because every `NaN` leaves a distinct forensic fingerprint:

| When & Where `NaN` Appears | First Value That Turned Non-Finite | Root Mechanical Cause | Exact Fix |
|---|---|---|---|
| **Step 0 Forward Pass** (before any weight update!) | Loss is `NaN` while all initial weights are finite | **Empty valid-token mask** (`0 / 0` all-`-100` batch), **all-masked attention row** (`-Inf - (-Inf)`), or corrupt `NaN` input tensor | Assert `valid_token_count > 0` per batch; use finite large negative mask fill (`-1e4` / `-1e9`) or unmask dummy pad self-attention |
| **Step 1–50 Forward/Backward** (only in FP16, vanishes in BF16) | Forward activation or unscaled gradient hits `Inf` | **FP16 Dynamic Range Overflow (`> 65,504`)** inside SwiGLU products, large QK dot products, or too-high initial loss scale | Switch training compute dtype to **`BF16`** (or lower initial `GradScaler` factor and accumulate norms/softmax in `FP32`) |
| **Step 200–2,000 During Warmup** | Unclipped `grad_norm` climbs `0.5 → 8.0 → 400 → Inf`, then next step weights turn `NaN` | **Peak Learning Rate too high** for model width/depth, missing warmup, or forgotten `÷ K` in gradient accumulation | Verify `loss / K` scaling, extend linear warmup to `1–2%` of steps, lower peak `lr`, and exclude 1D RMSNorm weights from weight decay |
| **Step 40,000 Mid-Run Spike** | Sudden 1-step `grad_norm` jump from `0.3` to `5,000` on one specific batch | **Toxic Data Batch** (e.g., 128k repeated tokens `"AAAA..."` concentrating 100% attention mass) or **Attention Logit Growth** | Inspect the exact deterministic data seed at step 40,000; apply **QK-Norm** (normalizing Queries and Keys before dot product) and `z-loss` |

## 6. Checkpointing, Reproducibility, and Reading Real Training Telemetry

A real pretraining or fine-tuning job rarely runs uninterrupted on a single process. Hardware nodes preempt, spot instances recycle, and engineers pause runs to inspect intermediate checkpoints. A production training loop is only as trustworthy as its **resume determinism** and **telemetry dashboard**.

### What Must Be Saved Inside a Resumable Training Checkpoint?

Beginners save only the **BF16 model weights** (`14 GB` for a 7B model) and think they can resume training smoothly if a node crashes at step 25,000. Watch what happens when you reload *only* the BF16 weights at step 25,001:
1. Your **FP32 Master Weights** lose all accumulated sub-BF16 precision deltas.
2. Worse, your **AdamW `m` and `v` buffers reset to `0.0`**, while the learning-rate schedule resumes mid-flight at full peak `lr` without warmup! On step 25,001, `m / √v` fires uncalibrated maximum-size `±lr` shocks across every parameter in the 7B model—causing a massive loss jump that can take 2,000+ steps to heal!
3. If your **data loader cursor** resets to index `0`, the model trains twice on the first 25,000 batches (overfitting early shards) and never sees the tail of the corpus!

Compare a **Serve-Only Export** against a **Full Resumable Training Checkpoint** (for a 7B dense model):

| State Component | Included in Training Checkpoint? | Included in Serve Export? | Approximate Size (7B) | Consequence If Omitted on Training Resume |
|---|---|---|---|---|
| **BF16 Model Weights** | Yes (or derived from FP32 master) | **Yes** (only file needed + tokenizer/config!) | `14 GB` | Cannot run model at all |
| **FP32 Master Weights + AdamW `m` & `v`** | **Mandatory** | No (`0 GB`) | `84 GB` | **Severe Resume Loss Spike** (`v = 0` shock at high `lr`) + lost sub-BF16 precision |
| **LR Scheduler Step Counter** | **Mandatory** | No | `< 1 KB` | Restarts warmup from 0 or jumps straight to wrong decay phase |
| **Exact Data Stream Cursor / Shard Offset** | **Mandatory** | No | `< 10 KB` | Repeats early data twice (memorization skew) & starves unseen shards |
| **PRNG States (CPU, GPU, Data Shuffler)** | **Mandatory** | No | `< 100 KB` | Cannot replay a step-34,812 spike deterministically during debugging |

### Reading the Six Vital Signs on Your Training Dashboard

When a Staff LLM Engineer glances at a live training dashboard, they never look at `train_loss` in isolation. They read **six coupled curves together**—because every failure pattern has a unique multi-curve signature:

| Telemetry Pattern Observed Across Curves | What Beginners Assume | What Is Actually Happening Mechanically | Immediate Engineering Action |
|---|---|---|---|
| `train_loss` drops fast (`4.0 → 0.8`); `val_loss` climbs (`4.0 → 4.6`); `grad_norm` rises | "Model is still learning fast!" | **Classic Memorization / Overfitting**: dataset is too small or heavily duplicated; model is memorizing specific token sequences | Stop adding epochs; deduplicate data, add data diversity, lower epoch count to 1–2, or apply stronger weight decay / LoRA regularization |
| `train_loss` AND `val_loss` both plunge to `0.15` within 300 steps on open text | "Our new architecture is a breakthrough!" | **Causal Mask Breach or Unshifted Labels (`x == y`)** or severe Train→Val document leakage | Halt immediately! Run a causal-perturbation test (change token 10 and verify logits 0..8 do not change by a single bit!) and audit split hashes |
| `train_loss` plateaus flat at `~7.2`; `grad_norm` is `0.0003` on layers 1–20, `1.4` on head | "Needs a bigger model or more data" | **Broken Residual Highway / Dead Early Layers**: only the output unembedding table is fitting unigram frequencies | Audit Pre-Norm vs. Post-Norm wiring, initialization scale, and attention scaling (`1/√d_k`) |
| `train_loss` looks smooth, but **unclipped `grad_norm`** slowly creeps up (`0.3 → 1.2 → 4.5 → 18.0`) | "Clip is set to `1.0`, so we're totally fine" | **Pre-Explosion Warning**: QK attention logits or residual norms are drifting unboundedly; a catastrophic `NaN` spike is imminent | Do not wait for the crash—inspect max attention pre-softmax logits and weight norms; lower peak `lr` or enable QK-Norm / `z-loss` |
| `val_loss` is **lower** than `train_loss` (`val = 2.45`, `train = 2.68`) throughout Epoch 1 | "Validation split must be leaked!" | **Often Completely Normal!** `train_loss` is measured with active **dropout** (and averaged over earlier worse weights mid-window), whereas `val_loss` runs in clean deterministic `eval` mode at window end | Verify split hashes once; if clean (or if pretraining with `dropout = 0` on improving weights), a slightly lower end-of-interval `val_loss` is expected! |

### How Modern Training Loops Differ From Legacy Deep Learning Loops

To tie every piece of Chapter 04 together, compare how classic pre-LLM training recipes operated versus the standard modern LLM training loop used across frontier pretraining and post-training stacks today:

| Loop Component | Legacy Deep Learning Recipe | Modern LLM Production Standard | Why Modern LLMs Changed It |
|---|---|---|---|
| **Epoch Structure** | 50–300 epochs over a small dataset with epoch-level validation | **1-epoch streaming token budget** (or 1–3 epochs max for SFT), evaluated every *N* optimizer steps | Huge models memorize repeated text immediately; second-epoch repetition degrades generalization fast |
| **Precision & Scaling** | FP32 everywhere, or FP16 + dynamic `GradScaler` | **BF16 compute + FP32 master weights/moments** (or **FP8 micro-scaled** matmuls on H100/B200) | BF16 eliminates FP16 overflow restarts without needing loss-scale tuning |
| **Optimizer & Hyperparams** | SGD + Momentum, or Adam (`β2 = 0.999`, coupled L2 across all params) | **AdamW** (`β1 = 0.9, β2 = 0.95`, `weight_decay = 0.1` on 2D matrices only, `0.0` on 1D norms/biases) | Decoupled decay regularizes cleanly; `β2 = 0.95` recovers 50× faster from transient gradient spikes |
| **Batching & Padding** | Pad every example in batch to longest item; naive batch mean loss | **Document-packed contiguous token streams** with cross-document attention masks & exact global valid-token denominator | Eliminates 40–70% wasted pad FLOPs and prevents short-sequence gradient weighting spikes |
| **Dropout Usage** | `dropout = 0.1–0.5` on every attention and FFN sublayer | **`dropout = 0.0`** during single-pass pretraining (kept low `0.0–0.05` only on multi-epoch small SFT) | On trillions of unique single-pass tokens, dropout never sees a repeated example to regularize and simply wastes capacity |

With these four foundational chapters mastered—the **LLM Stack ([01](/llm/01-introduction-and-the-llm-stack))**, **Numerical Math ([02](/llm/02-math-for-language-models))**, **Backpropagation & Parameter Sizing ([03](/llm/03-neural-networks-and-backpropagation))**, and **Bulletproof Training Loops (04)**—you now possess the exact mathematical and operational toolkit used on frontier clusters. Next, in **Part II ([Chapter 05 — Language Modeling and N-grams](/llm/05-language-modeling-and-ngrams))**, we apply this toolkit directly to language sequences and watch why count models, embeddings, and recurrent networks led straight to the Transformer revolution.

## 💡 Tips & Tricks

- **Run the "32-Token Overfit Sanity Test" Before Every Big Run**: Before launching a multi-day training job, feed your trainer **one single fixed batch of 32 tokens** repeatedly for 200 steps (with dropout off). A healthy model + loss + optimizer loop **must** drive training loss down near `0.001` and recite those 32 tokens verbatim. If it plateaus at `2.5`, you have a shifted-label bug, a double-softmax bug, or frozen parameters—and you found it in 4 seconds instead of 48 hours!
- **Clear Gradients to `None`, Not `0.0`**: Setting `.grad = None` instead of writing zeros across 70 billion floats eliminates an entire memory-write pass every step and temporarily frees gradient VRAM between backward passes.
- **Exclude 1D Tensors from Weight Decay**: Never apply AdamW weight decay (`λ = 0.1`) to 1D RMSNorm/LayerNorm scale gains or biases! Shrinking normalization scale parameters toward `0.0` fights directly against the variance stabilization those layers were placed there to enforce. Partition parameter groups into `2D+ matrices (weight_decay = 0.1)` and `1D vectors (weight_decay = 0.0)`.
- **Deterministic Data Loader Cursors**: Seed not just model initialization, but the **exact data-stream cursor** by global step index. If a run spikes at step 34,812, being able to reload checkpoint 34,800 and replay the *exact* 12 batches leading into 34,812 turns guesswork into reproducible science.
- **Track Tokens-Per-Second & MFU Alongside Loss**: Always log **Tokens/sec** and **Model FLOPs Utilization (MFU)** next to `train_loss`, `val_loss`, `unclipped_grad_norm`, and `lr`. An accidental synchronous CPU-GPU status check inside the micro-batch loop won't hurt loss accuracy, yet can silently cut cluster throughput by 40%.

## ⚠️ Edge Cases & Gotchas

- **Off-by-One Unshifted Labels (Zero-Loss Miracle)**: If you accidentally pass `x = chunk` and `y = chunk` (forgetting the `[:-1]` vs `[1:]` shift!), token `t` gets to look directly at itself in causal self-attention and predict itself! Loss rockets down to `0.0001` in 50 steps, validation loss *also* hits `0.0001` (because validation has the same unshifted bug!), and at live generation time the model simply repeats the last prompt token `"?" → "?????"` forever. **Whenever loss drops below `1.0` unusually fast on real language, check label shifting first!**
- **Validation Without Disabling Graph Tracking**: Calling `model.eval()` switches off dropout, **not** autodiff graph recording! Running 500 validation batches while forgetting to disable gradient graph tracking stores every validation batch's intermediate activations in VRAM until an Out-Of-Memory crash kills your training run right at the first checkpoint evaluation.
- **Micro-Batch Loss Averaging Skew with Variable Masks**: Suppose micro-batch 1 has `4,000` valid assistant target tokens and micro-batch 2 has only `40` valid assistant target tokens (the rest masked `-100`). If you compute `mean_loss_1 / 2 + mean_loss_2 / 2`, each of the 40 tokens in micro-batch 2 receives **100× more gradient weight** than each token in micro-batch 1! In masked SFT, always sum raw token losses across all `K` micro-batches and divide by the **total valid token count across the entire global step**.
- **Scheduler Stepped Per Micro-Batch**: If `K = 16` accumulation steps make `1` optimizer step, calling `scheduler.step()` inside the micro-batch loop advances the learning-rate clock 16× too fast—collapsing your learning rate to its minimum floor 6% of the way through training while leaving the remaining 94% of GPU hours barely moving weights.
- **Skipping `NaN` Batches Without Checking Weights**: Some training scripts wrap `if isnan(loss): continue`. That only works if caught *before* `optimizer.step()`. If an undetected `Inf` gradient already stepped into `AdamW`'s `m` or `v` buffers on the *previous* step, every future batch will forever output `NaN` even on clean data—your loop will silently skip 100,000 batches in three minutes and declare training "finished"!

## 🧠 Quick Quiz

An engineer launches an SFT training run on a 7B model using `K = 8` gradient accumulation micro-batches (`micro_batch = 2` sequences, target global batch = `16` sequences) for `1,000` planned optimizer steps (`8,000` micro-batches total), with `100` warmup steps and cosine decay down to `0`.

Halfway through the run, they notice three strange anomalies in their logs:
1. Their learning rate hit `0.0` and stayed completely dead after just **`125` optimizer steps** (12.5% of the run!).
2. During those first 125 steps, their logged **validation perplexity jumped wildly up and down** (`8.4 → 9.1 → 8.3 → 9.0`) even when evaluated twice in a row on the exact same frozen checkpoint!
3. Micro-batches that happened to contain short 15-token assistant replies caused massive unclipped gradient spikes compared to micro-batches with long 1,500-token assistant replies.

Name the **exact three training-loop bugs** causing anomalies 1, 2, and 3.

<details>
<summary>Answer</summary>

1. **Scheduler Stepped Per Micro-Batch Instead of Per Optimizer Step**: `1,000` planned steps ÷ `8` micro-batches per step = **`125` optimizer steps**! Calling the learning-rate schedule update inside the `K = 8` micro-batch loop burned through all `1,000` schedule ticks in the first `125` actual weight updates, freezing the learning rate at `0.0` for the remaining 87.5% of training.
2. **Validation Run in `train()` Mode (or Shuffled With Dropout Active)**: A frozen checkpoint returning different validation perplexities on two identical back-to-back evaluations means **stochastic dropout layers remained active** because the evaluation loop forgot to switch the model from `train` mode to deterministic `eval` mode (potentially compounded by leaving `shuffle = True` with dropped tail batches on the validation loader).
3. **Per-Micro-Batch Mean Loss (`loss / K`) on Highly Uneven Valid Token Counts**: Averaging each micro-batch independently (`sum_valid_loss_i / N_valid_i / 8`) gives a micro-batch with only `N_valid = 15` unmasked assistant tokens the exact same `1/8` total vote as a micro-batch with `N_valid = 3,000` unmasked assistant tokens—inflating per-token gradient scale by **200×** on short-answer micro-batches! Summing unreduced token losses across all 8 micro-batches and dividing by the combined valid token count (`sum_all_8_losses / total_valid_tokens_in_global_step`) eliminates those artificial spikes immediately.

</details>
