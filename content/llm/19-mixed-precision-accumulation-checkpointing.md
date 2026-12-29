---
title: "19 — Mixed Precision, Accumulation, and Checkpointing"
description: "Why BF16 killed FP16 loss scaling, how FP8 training works today, exact token-weighted gradient accumulation math, activation checkpointing memory tradeoffs, and crash-proof checkpoints."
section: "Building a GPT"
tags: ["mixed-precision", "bf16", "fp16", "fp8", "accumulation", "activation-checkpointing", "safetensors"]
---

# 19 — Mixed Precision, Accumulation, and Checkpointing

In [18 — Optimizers, Schedules, and Training Dynamics](/llm/18-optimizers-schedules-and-dynamics), we uncovered a sobering piece of arithmetic: static weights, gradients, and FP32 AdamW states for a modest 7B-parameter model already consume **84 GB of VRAM** — before a single token of training data flows through the layers. Once you feed a batch of 4,096-token sequences forward, every layer caches intermediate hidden vectors, attention projections, and SwiGLU gating activations so backpropagation can compute derivatives later. Left unchecked in 32-bit floating point (FP32), activation memory explodes into hundreds of gigabytes, and your expensive GPU Tensor Cores sit starved waiting on memory bandwidth.

To train modern LLMs at speed without running out of memory, systems engineers combine four foundational techniques:
1. **Mixed-Precision Arithmetic (BF16 and FP8)** to halve or quarter tensor bandwidth and unlock Tensor Core throughput without overflowing or rounding tiny weight updates to zero.
2. **Gradient Accumulation** to simulate massive multi-million-token global batches using small, VRAM-friendly micro-batches.
3. **Activation (Gradient) Checkpointing** to trade ~33% extra forward compute for an 70–85% drop in stored activation memory.
4. **Stateful Distributed & Safe Checkpointing** so an inevitable hardware failure on Day 19 of a 30-day run resumes seamlessly without a loss jump or arbitrary-code security vulnerability.

::request-flow{steps="BF16 or FP8 Forward/Token-Weighted Micro-Backward/FP32 Master Weight Step/Atomic State Checkpoint" actions="Recompute,Accumulate,Persist" notes="Cast weights to BF16 or FP8 for Tensor Core matmuls while discarding non-boundary activations to save VRAM.|Recompute block activations on-the-fly during backward and sum gradients normalized by total valid non-pad tokens.|Apply accumulated gradients into FP32 master weights using FP32 AdamW moments so sub-0.001 updates never vanish.|Write weights to memory-mapped safetensors alongside sharded optimizer moments, scheduler step, and data loader cursor."}
::

💡 **In plain English**: A training step has four phases. (1) Do the math fast in low precision. (2) Walk backward, adding gradients together and normalizing by the number of real tokens. (3) Commit changes to a high-precision master copy so small updates actually stick. (4) Save everything atomically so a crash never corrupts your work.

::scale-bars{title="Activation VRAM per memory strategy (7B at B=2 T=4096)" bars="No checkpointing,26.0 GB,0 percent extra compute|Selective checkpointing,8.5 GB,5–10 percent extra compute|Full block checkpointing,2.15 GB,33 percent extra compute"}
::

## Quick Thought Experiment

Imagine two numerical tests during a training step:
- **Test A (Large Logit / Activation)**: An unnormalized attention score or SwiGLU product briefly hits **`70,000.0`**. What happens to this number in **FP16** versus **BF16**?
- **Test B (Tiny Weight Update)**: A weight currently sits at **`1.0000`**, and AdamW calculates a valid update of **`-0.0020`** (`lr × step`), which should move the weight to `0.9980`. What happens if you apply that update directly to a **BF16** weight without keeping an **FP32 Master Weight**?

<details>
<summary>Check your reasoning</summary>

- **Test A (`70,000.0`)**: In **FP16**, the maximum representable finite value is **`65,504`**. `70,000.0` immediately overflows to **`Infinity` (`Inf`)**, which turns the next softmax or residual addition into permanent **`NaN`**, crashing the run. In **BF16**, the 8-bit exponent matches FP32's massive dynamic range (up to `~3.4 × 10³⁸`), so `70,000.0` stays completely finite (`70,144.0` after rounding).
- **Test B (`1.0000 - 0.0020`)**: Because BF16 spends 8 bits on the exponent, it only has **7 mantissa bits** left for precision. Around `1.0`, the spacing between adjacent representable BF16 numbers is `2⁻⁷ = 1/128 ≈ 0.0078125`! An update of `-0.0020` is smaller than half a step (`0.0039`), so **`1.0000 - 0.0020` rounds straight back to `1.0000`**. The model silently freezes! That is why **FP32 master weights** (where spacing near `1.0` is `~1.19 × 10⁻⁷`) are non-negotiable even when forward/backward passes run in BF16 or FP8.

</details>

---

## 1. Anatomy of Floating-Point Numbers: Range vs Precision

Every floating-point number splits its bits into three parts: **1 Sign bit**, **Exponent bits** (which control *dynamic range* — how huge or tiny a number can be before hitting `Inf` or `0`), and **Mantissa / Fraction bits** (which control *precision* — how many significant digits fit between two powers of two).

Look closely at how today's training formats spend their bit budgets:

| Format | Total Bits | Sign / Exponent / Mantissa | Max Finite Value | Smallest Normal Value | Precision Gap Near `1.0` | Primary Role in Modern LLM Training |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| **FP32** | 32 | `1 / 8 / 23` | `~3.4 × 10³⁸` | `~1.18 × 10⁻³⁸` | `~0.00000012` | Master weights, AdamW `m` & `v`, softmax/norm reductions, cross-entropy loss |
| **TF32** | 19 (in 32B) | `1 / 8 / 10` | `~3.4 × 10³⁸` | `~1.18 × 10⁻³⁸` | `~0.00098` | Internal Tensor Core mode for "FP32" matmuls on Ampere+ GPUs |
| **FP16** | 16 | `1 / 5 / 10` | **`65,504`** | `~6.10 × 10⁻⁵` | `~0.00098` | Legacy pre-Ampere mixed precision; requires dynamic `GradScaler` |
| **BF16** | 16 | `1 / 8 / 7` | `~3.4 × 10³⁸` | `~1.18 × 10⁻³⁸` | **`~0.00781`** | **Universal baseline** for LLM forward/backward activations and live weights |
| **FP8 (E4M3)** | 8 | `1 / 4 / 3` | **`448`** | `~0.0156` | `~0.125` | Hopper/Blackwell forward-pass linear matmuls (higher precision: 3 mantissa bits) |
| **FP8 (E5M2)** | 8 | `1 / 5 / 2` | **`57,344`** | `~6.10 × 10⁻⁵` | `~0.250` | Hopper/Blackwell backward-gradient matmuls (wider range: 5 exponent bits) |

### Why BF16 Killed FP16 Loss Scaling — and How FP8 Works Today

When early deep learning moved from FP32 to **FP16**, engineers hit two walls simultaneously: activations above `65,504` overflowed to `Inf`, while small deep-layer gradients below `~6 × 10⁻⁸` (subnormal floor) flushed silently to `0.0`. To survive FP16, frameworks invented **Dynamic Loss Scaling (`GradScaler`)**: multiply the loss by `65,536` before backprop to shift tiny gradients upward into FP16's narrow window, divide gradients back down by `65,536` before clipping and stepping, and if *any* single tensor coordinate overflowed to `Inf`, discard the entire step and halve the scale factor. At 70B scale, deep SwiGLU spikes and tiny gradients regularly collided until no valid FP16 window existed at all!

### Tracing Dynamic Loss Scaling vs BF16 vs Block-Scaled FP8 on One Tensor

To feel viscerally why FP16 caused so many 3 a.m. pager alerts — and why BF16 and block-scaled FP8 replaced it — trace three gradient values sitting inside the **exact same layer** on Step 5,000:
- Coordinate A (quiet deep attention head): **`2.0 × 10⁻⁷`**
- Coordinate B (normal FFN weight): **`0.015`**
- Coordinate C (outlier SwiGLU activation channel): **`12.0`**

| Precision Regime | What Happens to Coordinate A (`2e-7`) | What Happens to Coordinate C (`12.0`) | Net Result on Optimizer Step |
| :--- | :--- | :--- | :--- |
| **Raw Unscaled FP16** | Underflows `< 6e-8` → **`0.0` (Dead!)** | Stays `12.0` | Quiet attention heads silently stop learning! |
| **FP16 + `GradScaler` (`S = 8,192`)** | `2e-7 × 8,192 = 0.00164` (Survives!) | **`12.0 × 8,192 = 98,304` → `Inf` (> 65,504)!** | **Step aborted!** `GradScaler` drops update & halves `S` to `4,096`! |
| **BF16 (No Scaler Needed)** | `2.0 × 10⁻⁷` fits easily inside `[1e-38, 3e38]`! | `12.0` fits easily inside `[1e-38, 3e38]`! | **Clean 1-pass update!** Zero aborted steps, zero scaling tuning. |
| **Tensor-Wide FP8 (Naive 1 Scale)** | Crushed to `0.0` because scale must fit `12.0` into `448` (`3-bit` mantissa) | Fits cleanly inside `448` | Coarse tensor-wide quantization loses small signals on outlier layers. |
| **Tile/Block-Scaled FP8 (`1×128` tiles)** | Tile 1 gets high local scale → **Survives cleanly!** | Tile 9 gets separate local scale → **Survives cleanly!** | **Near-BF16 convergence quality at ~2× Hopper/Blackwell matmul speed!** |

**BF16 (Brain Float 16)** solved this overnight by keeping all **8 exponent bits** of FP32 and trimming the mantissa to 7 bits. Neural network matrix multiplications tolerate coarse 7-bit rounding noise effortlessly during forward/backward passes, while the FP32-wide exponent eliminates overflow/underflow headaches — **no `GradScaler` needed**.

Today on Hopper (H100/H200) and Blackwell (B200) clusters, frontier labs push even further into **FP8 Mixed-Precision Training** (as pioneered in Transformer Engine and DeepSeek-V3):
- **Hybrid FP8 Formats**: Forward matrix multiplies use **E4M3** (extra mantissa bit for clean representations), while backward gradient matrix multiplies use **E5M2** (extra exponent bit for volatile gradient ranges).
- **Per-Tile / Blockwise Scaling**: Because E4M3 maxes out at `448`, you cannot use one tensor-wide scale when a single outlier channel hits `2,000` (which would crush normal values to zero). Modern FP8 training scales activations in small `1 × 128` token-channel tiles and weights in `128 × 128` blocks in FP32 right before feeding the FP8 Tensor Cores, achieving nearly **2× matmul throughput** over BF16 while keeping sensitive layers (embeddings, RMSNorm, RoPE, attention softmax, MoE routers, and master weights) in BF16/FP32.

---

## 2. Mixed-Precision Operator Placement: What Stays FP32?

"Mixed precision" never means casting the entire model blindly to 16-bit or 8-bit. Inside every single Transformer block, high-throughput matrix multiplications drop to low precision while numerically fragile reductions promote automatically to FP32:

| Operation Inside the Model | Compute Precision | Why Pros Enforce This Exact Precision Boundary |
| :--- | :--- | :--- |
| **QKV, Output, and SwiGLU Linear Matmuls** | BF16 or FP8 | Dominates 95%+ of FLOPs; Tensor Cores run 2×–4× faster with massive bandwidth savings |
| **Residual Stream Additions (`x + sublayer(x)`)** | FP32 (or BF16 w/ care) | Adding tiny deep-layer outputs (`0.002`) to a large residual stream (`2.0`) in BF16 suffers mantissa truncation ("swamping") |
| **RMSNorm Variance Sum-of-Squares** | **FP32** | Squaring large hidden values overflows low exponents; `1 / sqrt(mean(x²) + eps)` requires crisp precision |
| **RoPE Trigonometric Rotations (`cos`, `sin`)** | **FP32** | At long context positions (`pos = 65,536`), BF16 loses integer phase accuracy (`65,536 + 1` rounds to `65,536` in BF16!) |
| **Attention Softmax (`exp(score - max)`)** | **FP32** | Exponential functions amplify tiny rounding errors and underflow/overflow easily |
| **Final Vocabulary Logits & Cross-Entropy Loss** | **FP32** | Summing `exp(logit)` across 128,256 vocabulary tokens loses calibration and causes loss spikes in 16-bit |

---

## 3. Gradient Accumulation & The Variable-Token Trap

Suppose your target recipe calls for a **4-million-token batch**, and you have 16 GPUs. Each GPU is responsible for `4,000,000 / 16 = 250,000` tokens per optimizer step. At sequence length `4,096`, holding 64 sequences (`262,144` tokens) simultaneously on one GPU would consume over 120 GB of activations alone and trigger an immediate Out-Of-Memory (OOM) crash.

Instead, you process **1 micro-batch of 4 sequences (`16,384` tokens)** at a time, run forward and backward to add its gradients into the gradient buffer, immediately **free that micro-batch's activations**, and repeat for `K = 16` micro-steps (`16 × 16,384 = 262,144` tokens per GPU) before stepping AdamW once.

- **Peak Activation VRAM** scales only with **1 micro-batch** (`4` sequences).
- **Mathematical Update Quality** matches the **full global batch** (`16 × 16 × 4 = 1,024` sequences across the cluster) — *provided you normalize token counts properly!*

### Worked Math: Why Naive `/ K` Breaks on Variable-Length Batches

During Supervised Fine-Tuning ([24 — Supervised Fine-Tuning and Chat Templates](/llm/24-supervised-fine-tuning-and-chat-templates)), prompt tokens and padding tokens are masked out so loss is only computed on assistant response tokens. Watch what happens when you accumulate `K = 2` micro-batches with unequal valid assistant tokens:

- **Micro-batch 1** has **100 valid response tokens**, each with token loss `2.0` (total token loss sum = `200.0`; micro-batch mean = `2.0`).
- **Micro-batch 2** has **10 valid response tokens** (short `"Yes."` answer, rest masked/padded), each with token loss `5.0` (total token loss sum = `50.0`; micro-batch mean = `5.0`).

What is the **true combined average loss** across all 110 valid tokens?
- **True Full-Batch Mean**: `(200.0 + 50.0) / (100 + 10) = 250.0 / 110` = **`2.2727`**. Every one of the 110 valid tokens receives equal weight (`1 / 110`).
- **Naive `(mean_1 + mean_2) / K`**: `(2.0 + 5.0) / 2` = **`3.5000`**! Because you averaged two *means* of wildly different sizes, each token in Micro-batch 2 got weighted `1 / (2 × 10) = 1/20`, while each token in Micro-batch 1 got weighted `1 / (2 × 100) = 1/200`. Your short `"Yes."` examples silently hijack the gradient **10× harder per token** than long reasoning traces!

**The Pro Rule**: Always compute **summed** token loss across each micro-batch (`sum_loss_k`), count total valid non-masked tokens across the entire global step (`N_valid_global` across all `K` micro-batches and all GPUs), and divide by `N_valid_global`. Every real target token contributes `1 / N_valid_global` uniformly.

---

## 4. Activation Checkpointing: Trading 33% Compute for 80% Activation Savings

Even at micro-batch size `1`, long contexts (e.g., `32,768` or `131,072` tokens) or 80-layer models blow past 80 GB of VRAM because standard backpropagation caches every intermediate tensor inside every layer during the forward pass.

Let's size the activations of a **7B dense model** (`L = 32` layers, `d_model = 4,096`, SwiGLU `d_ff = 11,008`, using FlashAttention so we never materialize the giant `T × T` score matrix) on a modest micro-batch of `B = 2` sequences at `T = 4,096` tokens (`8,192` tokens in BF16):

- Without checkpointing, each Transformer block caches roughly **10 to 14 hidden-dimension equivalents** per token (norm inputs, QKV inputs/outputs, attention projection inputs, SwiGLU gate/up/silu intermediates). For our 7B model at `8,192` tokens, storing ~35–45 MB per token-layer across 32 layers consumes roughly **22 to 32 GB of activation VRAM** at `B = 2` — and scales linearly to **176+ GB** at `T = 32,768`!

### How Today's Activation Memory Strategies Differ

| Strategy | What Gets Stored in Forward Pass | Activation VRAM (7B, `B=2, T=4096`) | Extra Compute Cost | When Pros Use It Today |
| :--- | :--- | :--- | :--- | :--- |
| **No Checkpointing** | Every intermediate tensor inside all 32 layers | ~26.0 GB | **0%** (1.0× forward) | Short-context (`≤2K`) runs with spare HBM where max MFU speed matters |
| **Selective Checkpointing** | Fast matmul outputs kept; cheap memory-heavy elementwise/SwiGLU/softmax intermediates discarded & recomputed | ~8.5 GB | **~5–10%** | **Production sweet spot** (Megatron-LM / TorchTitan) when paired with FlashAttention |
| **Full Block Checkpointing** | **Only the single input vector `[B, T, d_model]` at each of the 32 block boundaries** (`32 × 8192 × 4096 × 2B`) | **~2.15 GB** (~92% drop!) | **~33%** (+1 extra forward per block during backward) | Long-context (`16K–128K`), single-node fine-tuning, and memory-bound dense/MoE stages |

Think about why Full Block Checkpointing works: during the forward pass, Layer 1 computes its output, passes it to Layer 2, and *immediately throws away* all its internal QKV and SwiGLU buffers, keeping only Layer 1's 67 MB input tensor. Later, when backpropagation reaches Layer 15, the engine takes Layer 15's saved 67 MB boundary input, **re-runs Layer 15's forward pass on the fly** to regenerate its internal buffers right before computing Layer 15's backward pass, and immediately frees them again! Since backward already costs ~2× a forward pass (`4ND` vs `2ND`), adding one recomputed forward pass (`+2ND`) raises total step FLOPs from `6ND` to `8ND` — a **33% compute tax** in exchange for shrinking activation memory by an order of magnitude.

---

## 5. Crash-Proof Checkpointing & The Safetensors Standard

At cluster scale with hundreds of GPUs, hardware failures (ECC memory errors, InfiniBand link flaps, thermal throttling) are routine statistical certainties, not rare accidents. What separates an amateur checkpoint from a production checkpoint is **completeness, atomicity, and safety**.

### Weights File vs Full Resumable Training State

Never confuse **shipping a model** with **saving a training run**:
1. **Inference / Export Checkpoint (`model.safetensors`)**: Contains **only** the model parameters (typically cast to BF16, 14 GB for a 7B model), stored in the **`safetensors`** format. Unlike legacy Python `pickle` files (`.pt` / `.bin`) — which execute arbitrary embedded Python bytecode upon loading and have caused real supply-chain compromises — `safetensors` uses a pure declarative JSON header of tensor shapes and byte offsets followed by raw contiguous tensor bytes. Even better, `safetensors` supports zero-copy `mmap` loading straight from NVMe disk into RAM/GPU in milliseconds.
2. **Resumable Training Checkpoint (`step_045000/`)**: Must capture **every mutable piece of training state** so step `45,001` after a reboot produces bit-identical (or statistically seamless) dynamics to an uninterrupted run:
   - **FP32 Master Weights** and **FP32 AdamW `m` and `v` buffers** (often saved as distributed per-rank shards so 64 GPUs write to NVMe/object storage simultaneously in seconds rather than bottlenecking through Rank 0).
   - **Exact Optimizer Step & Scheduler Position** (plus `GradScaler` scale factor if legacy FP16 is ever used).
   - **Deterministic Data Loader Cursor** (exact shard ID, document offset, and shuffle epoch seed — otherwise resuming replays the first 45,000 batches of data from the start of your corpus and silently overfits early shards!).
   - **CPU & GPU Random Number Generator (RNG) States** (for dropout, data sampling, or MoE router noise).

What happens if you reload weights at step `45,000` into a **freshly initialized AdamW** (`m = 0, v = 0`) without re-warming the learning rate? Just like Step 1 in Chapter 18, `m̂ / sqrt(v̂)` jumps back to `±1.0` across billions of already-converged weights at mid-run learning rate — violently kicking the model out of its learned basin and spiking validation loss for thousands of steps!

---

## 6. Putting It All Together: Complete Single-GPU & 8-GPU VRAM Worksheet

Before launching any run, build a back-of-the-envelope **VRAM Budget Table** so you never play trial-and-error with Out-Of-Memory crashes. Let's walk through a **7B Dense Model** (`L = 32, d_model = 4,096`, BF16 compute + FP32 AdamW) across four realistic hardware configurations at sequence length `T = 4,096`, targeting a **global batch of 2,097,152 (~2.1M) tokens** (`512` sequences globally):

| Configuration | Micro-Batch `B` per GPU | Grad Accum `K` | Static State per GPU (Weights + Grads + AdamW) | Peak Activations per GPU (`T = 4,096`) | Framework / Buffer Overhead (~2–4 GB) | Total Peak VRAM per GPU | Verdict on 80 GB GPU |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| **1× GPU, Naive DDP, No Checkpointing** | `B = 2` | `K = 256` | **84.0 GB** | ~26.0 GB | ~3.5 GB | **~113.5 GB** | ❌ **Immediate OOM!** |
| **8× GPUs, Naive DDP, Full Block Checkpointing** | `B = 2` | `K = 32` | **84.0 GB** (unsharded!) | ~2.2 GB | ~3.5 GB | **~89.7 GB** | ❌ **Still OOMs on 80 GB!** |
| **8× GPUs, FSDP (ZeRO-3), No Checkpointing** | `B = 4` | `K = 16` | **10.5 GB** (`84 ÷ 8` + 1 live layer ~0.5 GB) | ~52.0 GB (`B = 4`) | ~4.0 GB | **~67.0 GB** | ✅ **Fits fast at 0% recompute tax!** |
| **8× GPUs, FSDP (ZeRO-3) + Selective Checkpointing** | `B = 8` | `K = 8` | **11.0 GB** | ~34.0 GB (`B = 8`) | ~4.0 GB | **~49.0 GB** | ✅ **Sweet spot: large micro-batch + 31 GB headroom for 16K–32K context!** |

Look how transparent system tuning becomes once you separate the levers:
- **FSDP / ZeRO Sharding** attacks **Static Parameter & Optimizer Memory** (`84 GB → 11 GB`).
- **Activation Checkpointing** and **Micro-Batch Size (`B`)** attack **Dynamic Activation Memory** (`52 GB → 4 GB`).
- **Gradient Accumulation (`K`)** decouples your small VRAM-safe micro-batch `B` from the huge mathematically optimal global token batch (`B × T × K × GPUs`)!

### Sequence Packing vs Padded Micro-Batches: Don't Waste Half Your BF16 Compute on `[PAD]`!

Even when your mixed-precision math and token-weighted accumulation are 100% bug-free, **padding variable-length sequences up to the longest example in a micro-batch** quietly destroys throughput:
- Suppose a micro-batch holds 4 conversations of lengths `3,900`, `450`, `300`, and `250` tokens.
- A **padded tensor** allocates `[4, 3900] = 15,600` token slots — yet only `4,900` tokens (`31.4%`!) contain real text! Your Tensor Cores burn **68.6% of their BF16 FLOPs and activation VRAM** multiplying meaningless `[PAD]` vectors that get masked out at the end!
- **Sequence Packing (Concatenated Document Packing with Block-Diagonal Attention Masks)**: Modern training pipelines pack multiple documents end-to-end into a single dense `4,096`-token row (`[Doc A (2,100 tok) | EOS | Doc B (1,400 tok) | EOS | Doc C (596 tok)]`) and pass document-boundary offsets into FlashAttention (`varlen` / `cu_seqlens`) plus reset RoPE `position_ids` back to `0` at every `EOS` boundary!
  - **Result**: **~99%+ valid-token utilization**, zero wasted `[PAD]` FLOPs, uniform valid token counts across micro-batches, and zero cross-document attention contamination!

### Checkpoint Format Comparison

| Format | Underlying Layout | Arbitrary Code Execution Risk? | Load Mechanism | Best Used For |
| :--- | :--- | :--- | :--- | :--- |
| **Legacy Pickle (`.pt` / `.bin`)** | Serialized Python objects + raw tensor blobs | **HIGH** (unpickling untrusted files runs arbitrary OS commands!) | Parses Python object graph into RAM, then copies to GPU | Legacy internal scripts only (always set `weights_only=True` if forced to read) |
| **`safetensors`** | Length-prefixed JSON header + 64-byte aligned raw tensor buffers | **ZERO** (pure declarative shape/dtype/offset metadata) | Zero-copy OS `mmap` straight from NVMe to CPU/GPU pages | **Universal standard** for publishing, archiving, and serving model weights |
| **Distributed Checkpoint (`DCP` / Sharded)** | Per-rank chunked binary tensor files + global shard topology manifest | Safe tensor chunks | Parallel multi-rank NVMe/S3 reads with automatic resharding (e.g., save on 64 GPUs, resume on 32 GPUs!) | **Multi-node pretraining checkpoints** (weights + FP32 AdamW `m` and `v` shards) |

---

## 💡 Tips & Tricks

- **Precision Default**: Default to **BF16 mixed precision with FP32 master weights and FP32 reductions** on any Ampere (A100/RTX 30-series) or newer GPU; upgrade linear matmuls to **block-scaled FP8** on Hopper/Blackwell once baseline BF16 curves are verified.
- **RoPE Precision**: Always compute RoPE positional angle multiplications (`position_id × inv_freq`) and `sin`/`cos` rotations in **FP32** before casting Q and K back to BF16. Above position `256`, BF16 integer positions start skipping numbers; by `65,536`, BF16 spacing is `512` tokens wide!
- **Selective Activation Checkpointing**: Before enabling full block checkpointing (33% FLOP overhead), try **selective checkpointing** — FlashAttention already avoids storing the `T × T` attention matrix, so recomputing just SwiGLU activation intermediates often recovers 60%+ of activation memory for under 10% extra time.
- **Atomic Checkpoint Writes**: Always write checkpoints to a temporary directory (`step_045000.tmp/`) and perform an atomic directory rename (`step_045000/`) only after every distributed rank confirms disk flush. A crash mid-write otherwise leaves a half-written file that corrupts your only recovery point.
- **Log True Unscaled Loss**: When dividing each micro-batch loss by `K` for accumulation, multiply the scalar back by `K` (or log `total_token_loss / total_valid_tokens`) for your dashboard — otherwise changing `K` from `4` to `8` makes your plotted loss drop artificially by 50%!

---

## ⚠️ Edge Cases & Gotchas

- **Swamping in BF16 Residual Streams**: Deep networks (60+ layers) accumulate residual magnitudes where `x` sits around `4.0` while a fine-grained layer update sits around `0.01`. In BF16, `4.0 + 0.01` rounds straight back to `4.0` (`2² × 2⁻⁷ = 0.03125` minimum grid step!). Keep residual stream accumulations or master weight steps in FP32.
- **Clipping Before Unscaling (Legacy FP16)**: If maintaining an older V100/T4 FP16 pipeline with `GradScaler` (scale `S = 32,768`), clipping gradients *before* unscaling clips against `1.0 / 32,768`, throttling updates to near-zero. Unscale once first, clip true gradients, then step.
- **Leaving Activation Checkpointing On During Inference**: Activation checkpointing exists solely to save memory for `backward()`. Leaving checkpoint wrappers active during validation or generation runs pointless duplicate forward passes or breaks KV-cache state mutations.
- **Replaying Data Shards After Resume**: Resuming weights and optimizer at step `40,000` while resetting a non-stateful streaming data loader back to `shard_0000` trains the model twice on the beginning of your dataset and never reaches the tail shards, inflating apparent training loss drops while hurting downstream generalization.
- **Silent `strict=False` Checkpoint Loading**: Using permissive key matching when resuming after refactoring a layer name (e.g., renaming `output_proj` to `o_proj`) silently leaves the renamed matrix **randomly initialized** inside a half-trained model, producing mysterious perplexity collapse. Always assert zero missing and zero unexpected keys.
- **Desynchronizing Tied Weights on Load**: Exporting tied `tok_embeddings` and `lm_head` as two separate independent tensors in a poorly configured checkpoint loader can double VRAM usage on reload and split them into diverging matrices during continued training.

---

## 🧠 Quick Quiz

Your team is SFT-training a 14B model on an 8×H100 node using BF16 compute, `K = 8` gradient accumulation, and dynamic sequence lengths (ranging from 128-token short chat replies to 16,384-token code generation traces, padded per micro-batch). Two mysteries appear:
1. The model becomes weirdly obsessed with short 1-sentence answers and degrades badly on long multi-file coding prompts, even though 80% of the dataset tokens are long code traces.
2. At night, a node reboot at step `3,000` auto-resumed from your `step_03000.safetensors` file, and immediately at step `3,001` the training loss jumped from `0.92` up to `2.45`.

Explain the exact mechanical root cause of **both** bugs and how to fix them.

<details>
<summary>Answer</summary>

1. **Bug 1 — Per-micro-batch mean averaging instead of global valid-token normalization**: You computed the mean cross-entropy loss inside each micro-batch first and divided by `K = 8`. A micro-batch with only 150 valid response tokens (short chat) gives each token `1 / (8 × 150) = 1/1,200` weight, whereas a micro-batch packed with 15,000 valid code tokens gives each token `1 / (8 × 15,000) = 1/120,000` weight — over **100× less gradient influence per code token**! **Fix**: Sum raw cross-entropy over valid non-masked target tokens across all 8 micro-batches (and across all 8 GPUs via all-reduce of the token count) and divide by total global valid tokens `N_valid_global`.
2. **Bug 2 — Resuming from weights-only `safetensors` without optimizer moments & scheduler state**: `step_03000.safetensors` only saved the 14B BF16 model weights. On restart, your script initialized fresh FP32 AdamW buffers (`m = 0, v = 0`) — and likely reset the LR scheduler or data cursor too! Without historical variance `v`, step `3,001` applied massive uncalibrated `±lr` sign-like updates across already-converged weights, blasting the model out of its valley. **Fix**: Save a complete training state directory alongside `safetensors` containing FP32 master weights, AdamW `m` and `v` shards, exact scheduler step `3,000`, and the data loader cursor.

</details>
