---
title: "02 — Math for Language Models"
description: "The exact numerical engine behind every LLM: tensor shapes, matrix multiplications, broadcasting traps, max-shifted softmax, log-sum-exp, cross-entropy loss, and the gradient p - y."
section: "Foundations"
tags: ["math", "tensors", "matmul", "broadcasting", "softmax", "log-sum-exp", "cross-entropy"]
---

# 02 — Math for Language Models

Picture this: you design a clean transformer architecture, launch your first pretraining run, and watch steps 1 and 2 log sensible losses of `10.8` and `10.4`. On step 3, the loss prints `NaN` (Not a Number), every weight turns into `NaN`, and your checkpoint is ruined.

Nothing was wrong with your data or your architecture diagram. Inside your probability calculation, one raw logit score happened to reach `90.0`. In standard 32-bit floating-point arithmetic (`FP32`), `e^90` exceeds `3.4 × 10^38`, overflowing into `Infinity` (and in 16-bit `FP16`, `e^12` already overflows `65,504`!). Once the numerator and denominator both hit `Infinity`, `Infinity / Infinity` evaluates to `NaN`, poisoning every downstream gradient in milliseconds.

Here is the liberating secret about LLM mathematics: **you do not need exotic calculus to understand transformers**. Ninety-nine percent of an LLM consists of just two operations repeated at massive scale:
1. **Matrix multiplication** (mixing and projecting features across named tensor axes).
2. **Numerical reductions** (norms, max-shifted softmax, log-sum-exp, and cross-entropy loss).

Master the exact shapes of the matrices and the numerical stability tricks of the reductions, and every equation in modern AI papers becomes transparent—and every `NaN` crash becomes trivial to diagnose.

::request-flow{steps="Hidden Vector (d)/Unembedding Matmul/Raw Logits (V)/Stable Softmax & Loss" actions="Project (d → V),Shift by Max,Log-Prob Loss" notes="A token's contextual state arrives as a dense row of d features (for example, [1.0, 2.0, -1.0] where d = 3).|Multiplying by a d × V weight matrix scores every vocabulary candidate via dot products, yielding V raw logits.|Raw logits like [1000, 1001, 999] can be negative or huge. Subtracting max (1001) shifts them safely to [-1, 0, -2].|Exponentiating and normalizing produces valid probabilities [0.245, 0.665, 0.090]; -ln(p_gold) yields the exact training loss."}
::

::scale-bars{title="Max-shifted softmax probability mass on the toy 3-token vocab" bars="Candidate A 24.5,prob 0.245 from raw logit 1000|Candidate B 66.5,prob 0.665 from logit 1001|Candidate C 9.0,prob 0.090 from logit 999"}
::

## Quick Thought Experiment

Suppose you have a horizontal row of 3 numbers: `[1, 2, 3]` (shape `1 × 3`), and a vertical column of 3 numbers: `[10, 20, 30]` stacked top-to-bottom (shape `3 × 1`).

In tensor libraries used across all LLM frameworks, if you accidentally add a `3`-element row shape to a `3 × 1` column shape—for instance, while trying to add a per-token bias or an attention mask—does the system throw a shape-mismatch error, or does it succeed? If it succeeds, how many numbers are in the result?

<details>
<summary>Check your reasoning</summary>

**It succeeds silently—and produces a `3 × 3` grid of 9 numbers instead of 3!**

Under **broadcasting rules**, tensor engines align dimensions from right to left and stretch any axis of size `1` to match the other tensor. Comparing `(1, 3)` (or `(3,)`) against `(3, 1)`, the engine stretches the row downward 3 times and stretches the column sideways 3 times, producing:
- Row 1: `[11, 12, 13]`
- Row 2: `[21, 22, 23]`
- Row 3: `[31, 32, 33]`

No error or warning is raised. Silent broadcasting mismatches—especially when sequence length *T* happens to equal batch size *B* or head count *H*—are among the nastiest silent quality killers in LLM implementations because training still runs and loss still moves, just on scrambled connections.

</details>

## 1. Named Tensor Axes and Shape Discipline

Beginners think of math in terms of isolated numbers or generic matrices *A* and *B*. Staff LLM Engineers think in **named axes**. Almost every tensor flowing through a language model carries a subset of five standard dimensions:

| Symbol | Axis Name | Typical Frontier Size | What One Index Along This Axis Represents |
|---|---|---|---|
| **B** | **Batch** | `1` to `4,096` sequences | One independent sequence processed in parallel |
| **T** (or **S**) | **Time / Sequence** | `512` to `131,072` tokens | One token position from left (`0`) to right (`T - 1`) |
| **d** (or **D**) | **Hidden / Model Width** | `768` to `8,192` features | The dense feature vector describing a single token's current state |
| **H** & **d_h** | **Heads & Head Width** | e.g., `H = 64`, `d_h = 128` | Sub-slices of width *d* (`H × d_h = d`) used inside Multi-Head Attention |
| **V** | **Vocabulary** | `32,000` to `256,000` IDs | One candidate subword token in the tokenizer dictionary |

When a token enters a model, it is looked up as a vector of length *d*. Stack *T* tokens in a sentence and *B* sentences in a batch, and your activation tensor has shape **(B, T, d)**—think of *B* spreadsheet pages, each holding *T* rows (one per token in time) and *d* columns (features).

### How Matrix Multiplication Reshapes Features

Matrix multiplication (`MatMul`) only cares about matching the **inner dimensions**:
- If an input matrix has shape **(M × K)** and a weight matrix has shape **(K × N)**, their inner size *K* matches and collapses via dot products, yielding output shape **(M × N)**.
- When your input is a 3D batched tensor **(B, T, d_in)** and you multiply by a weight matrix **(d_in, d_out)**, the leading axes *(B, T)* simply ride along untouched! Every single token across every batch item independently has its `d_in` features remixed into `d_out` features, producing **(B, T, d_out)**.

Let us verify this with tiny concrete numbers (`T = 2` tokens, `d_in = 3` features, `V = 2` candidate vocabulary tokens):
- Token 0 hidden vector: `[1, 2, -1]`
- Token 1 hidden vector: `[0, 3, 2]`
- Unembedding columns for Vocab Token A (`[2, 0, -1]`) and Vocab Token B (`[-1, 1, 2]`):
  - **Token 0 score for A**: `(1 × 2) + (2 × 0) + (-1 × -1) = 2 + 0 + 1 = 3`
  - **Token 0 score for B**: `(1 × -1) + (2 × 1) + (-1 × 2) = -1 + 2 - 2 = -1`
  - **Token 1 score for A**: `(0 × 2) + (3 × 0) + (2 × -1) = 0 + 0 - 2 = -2`
  - **Token 1 score for B**: `(0 × -1) + (3 × 1) + (2 × 2) = 0 + 3 + 4 = 7`

Shape `(2, 3)` multiplied by `(3, 2)` cleanly yielded logits `(2, 2)`: `[[3, -1], [-2, 7]]`. Notice what each logit actually is: **the dot product (alignment) between the token's current hidden vector and that candidate word's column vector**.

## 2. Dot Product vs. L2 Norm vs. Cosine Similarity

Because dot products sit inside every linear layer, unembedding head, and attention score, you must clearly separate **vector length (norm)** from **vector direction (angle)**.

Take three 2D token vectors:
- Vector **u** (`"dog"`): `[3, 4]`
- Vector **v** (`"hound"`, rare word): `[3, 4]` (identical direction, normal length)
- Vector **w** (`"the"`, ultra-frequent word): `[30, 40]` (identical direction, 10× longer!)
- Vector **z** (`"database"`, unrelated): `[4, -3]` (perpendicular / 90° angle)

Let us compute their **L2 Norm** (Euclidean length = square root of sum of squared entries), their **Dot Product**, and their **Cosine Similarity** (dot product divided by both lengths):

| Pair Compared | Raw Dot Product (`sum(a_i × b_i)`) | Length of First × Length of Second | Cosine Similarity (`Dot / Lengths`) | What Each Metric Tells You |
|---|---|---|---|---|
| **u** (`[3, 4]`) vs **v** (`[3, 4]`) | `(3×3) + (4×4) = 25` | `5 × 5 = 25` | `25 / 25 = +1.00` | Identical direction, moderate dot score |
| **u** (`[3, 4]`) vs **w** (`[30, 40]`) | `(3×30) + (4×40) = 250` | `5 × 50 = 250` | `250 / 250 = +1.00` | Raw dot product is **10× larger** purely from norm inflation; cosine sees identical angle (`+1.00`) |
| **u** (`[3, 4]`) vs **z** (`[4, -3]`) | `(3×4) + (4×-3) = 0` | `5 × 5 = 25` | `0 / 25 = 0.00` | Completely orthogonal (unrelated features) |

Why do pros care so deeply about this distinction?
- **Inside Transformer Attention & Unembedding**: Models use **scaled dot products**, not pure cosine similarity, because allowing a network to vary vector magnitude gives it a built-in knob to express confidence or sharpen attention spikes (though runaway query/key norms in deep layers can destabilize training, motivating **QK-Norm** in modern architectures!).
- **Inside Embedding Retrieval (RAG)**: If you search document embeddings using raw dot products without normalizing vector lengths to `1.0`, long or high-norm vectors hijack top search results regardless of semantic angle.

💡 **In plain English**: The dot product asks "how aligned *and* how loud are these two vectors?" Cosine asks only "which direction are they facing, ignoring loudness?" Retrieval usually wants one; attention wants the other.

## 3. Broadcasting Rules and the Silent Axis Trap

Whenever two tensors do not have identical shapes during elementwise addition or multiplication (like adding a bias vector or masking out future tokens), frameworks apply **Right-Aligned Broadcasting**:

1. Write both shapes flush against the **right margin**.
2. Pad the shorter shape with leading `1`s on the **left**.
3. Scanning column by column, two sizes are compatible **only if they are equal OR one of them is `1`**.

Watch how easily a missing `1` causes disaster when sequence length *T* happens to equal another dimension:

| Operation You Wanted | Tensor A Shape | Tensor B Shape (Right-Aligned) | Broadcast Result | Verdict & Consequence |
|---|---|---|---|---|
| Add vocab bias to batched logits | `(B=2, T=4, V=50000)` | `(1, 1, V=50000)` from `(50000,)` | `(2, 4, 50000)` | **Safe** — bias applies cleanly across all batch and time slots |
| Mask out **Key** columns in attention | `(B=2, H=8, T_q=64, T_k=64)` | `(1, 1, 1, 64)` from `(64,)` | `(2, 8, 64, 64)` | **Dangerous Luck** — hits last axis (`T_k`), only works by coincidence |
| Mask out **Query** rows in attention | `(B=2, H=8, T_q=64, T_k=64)` | `(64,)` (forgot trailing `× 1`!) | `(2, 8, 64, 64)` | **Silent Bug!** Mask hits *Keys* (`T_k`) instead of *Queries* (`T_q`), yet shape matches `64 == 64` without error! |
| Explicit rank-matched Query mask | `(B=2, H=8, T_q=64, T_k=64)` | `(B=2, 1, T_q=64, 1)` | `(2, 8, 64, 64)` | **Pro Standard** — explicit `1`s lock every axis unambiguously |

The same precision applies to **reductions** (sums and means). If a batch of 2 sequences of length 4 has 3 real tokens in sequence 1 and 1 padding token at the end (`[valid, valid, valid, PAD]`), taking a naive average over all `2 × 4 = 8` slots divides by `8` instead of the `7` real tokens—silently shrinking gradients whenever a batch contains heavy padding! Always zero out padded losses *and* divide strictly by the count of non-pad tokens.

## 4. Softmax, Shift-Invariance, and Temperature

Once the final layer outputs *V* raw logits—which can range anywhere from `-50` to `+1000`—we need a valid probability distribution where every entry is non-negative and all *V* entries sum to `1.0`. **Softmax** exponentiates each score (`e^z`) and divides by the sum of all exponentiated scores.

Why does our opening step-3 `NaN` crash happen, and why does **subtracting the maximum logit** rescue it cleanly without changing a single digit of probability?

Because of an elementary algebra rule: `e^(z - m) = e^z / e^m`. If you subtract any constant *m* from *every* logit in a row, every numerator gets divided by `e^m`, and every term in the denominator sum also gets divided by `e^m`—so the `1 / e^m` factor cancels out identically!

Let us prove this by hand on extreme logits `[1000, 1001, 999]` that immediately crash naive `FP32` and `FP64` computers:

| Candidate Token | Raw Logit (*z*) | Naive `e^z` (Crashes!) | Max-Shifted (`z - 1001`) | Safe `e^(z - 1001)` | Final Probability (`Safe Exp / 1.5032`) |
|---|---|---|---|---|---|
| **Token 0** | `1000` | `Infinity` (Overflow!) | `-1` | `e^-1 = 0.3679` | `0.3679 / 1.5032 =` **24.47%** |
| **Token 1** | `1001` | `Infinity` (Overflow!) | `0` | `e^0  = 1.0000` | `1.0000 / 1.5032 =` **66.52%** |
| **Token 2** | `999` | `Infinity` (Overflow!) | `-2` | `e^-2 = 0.1353` | `0.1353 / 1.5032 =` **9.00%** |
| **Row Summary** | Max *m* = `1001` | `Inf / Inf = NaN` | Largest shifted value is **always `0`** | Sum = `1.5032` (between `1` and *V*) | Sum = **100.0%** (Exact!) |

Notice two deep truths inside that table:
1. **Only differences between logits matter**: Logits `[1000, 1001, 999]` and logits `[0, 1, -1]` produce the **exact same probabilities** (`24.5%`, `66.5%`, `9.0%`) because their pairwise gaps (`-1`, `0`, `-2`) are identical!
2. **Temperature (*τ*) scales those gaps**: Dividing logits by temperature *τ* before softmax (`z / τ`) stretches or compresses the gaps.
   - Take `[0, 1, -1]` at **τ = 0.5** (sharper): gaps double to `[0, 2, -2]`, pushing Token 1 from **66.5%** up to **86.7%**.
   - Take `[0, 1, -1]` at **τ = 2.0** (flatter): gaps halve to `[0, 0.5, -0.5]`, flattening Token 1 down to **50.6%** so runner-up tokens get sampled more often.
   - Setting **τ = 0** directly would divide by zero (`NaN`), so production engines branch `temperature == 0` straight to **argmax** (greedy selection without running softmax at all).

## 5. Log-Sum-Exp, Cross-Entropy Loss, and the Miracle Gradient `p - y`

Max-shifted softmax prevents **overflow** (`Infinity`), yet a second numerical trap waits one line later during training: **underflow** (`0.0`).

Suppose the model is terribly wrong about a rare target word: its shifted logit is `-120`, while the winning logit is `0`. In 32-bit floating point:
- If you compute `p = softmax(z)` first, `e^-120` underflows to exact **`0.0`**.
- Next, cross-entropy loss tries to compute `-ln(p_gold) = -ln(0.0)`, which explodes to **`+Infinity`** (and generates `NaN` gradients!).

How do modern LLM kernels stay completely immune to underflow even when a logit sits at `-500`? They **never leave log space**—using the **Log-Sum-Exp (LSE)** identity!

Because `ln(e^z_gold / sum(e^z_j))` algebraically equals `z_gold - ln(sum(e^z_j))`, and factoring out the maximum logit *m* gives:
- **Log-Sum-Exp(z)** = `m + ln( sum( e^(z_j - m) ) )`
- **Cross-Entropy Loss for gold token** = `Log-Sum-Exp(z) - z_gold`

Watch what happens to our catastrophic `-120` logit now (against `[0, -120]` where max `m = 0`):
- Naive two-step `softmax` then `-ln(p)`: `p_gold = 0.0` → `-ln(0.0) = Infinity` (**Crash!**).
- Fused `Log-Sum-Exp - z_gold`: `LSE = 0 + ln(e^0 + e^-120) = 0 + ln(1 + 0) = 0`. Then `Loss = 0 - (-120) =` **`120.0`** (Completely finite, smooth, and exact to 7 decimal places!).

### How Today's Numerical Primitives Differ

| Numerical Task | Naive Formula (Breaks in LLMs) | Production Fused Primitive (Used Today) | Why Naive Breaks in BF16 / FP16 Training |
|---|---|---|---|
| **Probabilities from Logits** | `e^z / sum(e^z)` | **Max-Shifted Softmax**: `e^(z - max) / sum(e^(z - max))` | `e^z` overflows to `Inf` at `z = 11.1` in FP16 and `z = 88.8` in FP32 |
| **Next-Token Training Loss** | `-ln( softmax(z)[gold] )` | **Fused Cross-Entropy via LSE**: `m + ln(sum(e^(z - m))) - z_gold` | Rare gold probabilities underflow to `0.0`, making `-ln(0.0) = Inf`; also wastes gigabytes materializing full `(B×T×V)` probability tables |
| **Attention Masking** | Multiply post-softmax probs by `0` and renormalize | **Additive Pre-Softmax Mask**: add large negative fill (`-1e4` in FP16 / `-1e9` in BF16/FP32) before softmax | If an entire row gets masked with `-Inf`, `(-Inf) - (-Inf)` inside max-shift yields `NaN` |
| **Token Normalization** | Standard LayerNorm (mean center + variance divide in FP16) | **RMSNorm accumulated in FP32** (root-mean-square scale only, cast back to BF16) | Squaring large activations in FP16 overflows variance sums; skipping mean subtraction saves memory bandwidth |

### The Most Elegant Gradient in Deep Learning: `p - y`

When we differentiate that fused cross-entropy loss with respect to the raw logit vector *z*, all the logarithms and exponentials collapse into a breathtakingly simple formula:

**Gradient with respect to logits = `p - y`** (Predicted Probability vector minus One-Hot Target vector).

Trace our 4-token example from Chapter 01 where logits `[0.2, -1.0, 2.4, 0.1]` gave probabilities `p = [0.089, 0.027, 0.804, 0.081]`, and suppose the true target word is **ID 2** (`y = [0, 0, 1, 0]`):

| Vocab ID | Predicted Prob (*p*) | True Target (*y*) | Gradient `dL / dz = p - y` | What Gradient Descent (`z_new = z - lr × grad`) Does |
|---|---|---|---|---|
| **ID 0** | `0.089` | `0` | **`+0.089`** | Pushes wrong logit **down** lightly (proportional to its false probability) |
| **ID 1** | `0.027` | `0` | **`+0.027`** | Barely touches ID 1 because model already knew it was unlikely |
| **ID 2 (Gold)** | `0.804` | `1` | **`-0.196`** | Pushes gold logit **up** by `0.196` (the exact probability mass still missing!) |
| **ID 3** | `0.081` | `0` | **`+0.081`** | Pushes wrong logit **down** lightly |

Notice that the four gradients (`+0.089 + 0.027 - 0.196 + 0.081`) sum to **exact zero (`0.000`)**: every bit of upward pull on the true token is balanced across the wrong tokens strictly in proportion to how much probability mass each wrong rival was stealing! If the model were already 99.9% sure of ID 2, `p - y` would shrink near zero (`-0.001`), naturally braking the update. If a noisy distractor had 95% probability while gold had 1%, `p - y` slams the distractor down with `+0.95` and yanks gold up with `-0.99`.

💡 **In plain English**: `p - y` is a tug-of-war. The gold token pulls up by exactly the probability you're missing; every rival pulls down by exactly how loudly it's pretending to be the answer.

## 6. Floating-Point Formats & Precision Traps (`FP32` vs `FP16` vs `BF16` vs `FP8`)

Every mathematical formula above assumes real numbers with infinite precision. Real GPUs store numbers in fixed **sign + exponent + mantissa** bit budgets—and choosing the wrong number format for the wrong operation is the fastest way to blow up a training run.

Think of the **Exponent bits** as controlling **Dynamic Range** (how huge or tiny a number can get before overflowing to `Inf` or underflowing to `0`), and the **Mantissa (fraction) bits** as controlling **Precision** (how many fine decimal digits distinguish `1.000` from `1.001`).

Compare the four floating-point formats used across modern LLM training and serving:

| Format | Total Bits | Bit Split (Sign / Exponent / Mantissa) | Max Finite Value (Overflow Ceiling) | Approximate Decimal Precision | Where Pros Use It in an LLM Stack Today | Classic Failure Mode if Misused |
|---|---|---|---|---|---|---|
| **FP32** | 32 bits (4 B) | `1 / 8 / 23` | `~3.4 × 10^38` (`e^88.7`) | ~7.2 decimal digits (`step ≈ 10^-7` near `1.0`) | **Master weights, AdamW `m` & `v` states, Softmax / LSE / RMSNorm reductions, RoPE angles** | Too slow & memory-heavy (`4 bytes` + non-Tensor-Core throughput unless TF32) for main `d × d` weight matmuls |
| **FP16** | 16 bits (2 B) | `1 / 5 / 10` | **`65,504`** (`e^11.09`!) | ~3.3 decimal digits (`step ≈ 0.001` near `1.0`) | Legacy mixed-precision training (with `GradScaler`); still fine for well-bounded inference engines | **Overflow NaNs!** SwiGLU products, unscaled QK scores, or squared norms `> 65,504` instantly hit `Inf` |
| **BF16** (Brain Float) | 16 bits (2 B) | `1 / 8 / 7` | **`~3.4 × 10^38`** (Same 8-bit exponent as FP32!) | ~2.4 decimal digits (`step = 0.0078` near `1.0`; **`step = 2.0` at `256.0`!**) | **Universal standard for LLM forward/backward activations & active matmul weights** | **Swallowed updates!** Adding a tiny step `-0.0001` directly onto a BF16 weight `1.00` rounds right back to `1.00` (stalling training without FP32 master weights!) |
| **FP8 (E4M3 / E5M2)** | 8 bits (1 B) | `1 / 4 / 3` (`E4M3`) or `1 / 5 / 2` (`E5M2`) | **`448`** (`E4M3`) / `57,344` (`E5M2`) | ~1.0–1.2 decimal digits (coarse grid, needs per-tile/per-channel scaling!) | **H100/B200 high-throughput pretraining & serving** (`E4M3` forward weights/acts, `E5M2` backward grads with per-block scaling factors) | Without per-tensor or `1×128` micro-block dynamic scaling (DeepSeek-V3 style), outlier channels clip hard at `448` and ruin loss! |

### Concrete Proof: Why BF16 Weights Freeze Solid Without FP32 Master Copies

Look at `BF16`'s 7-bit mantissa near the number **`1.0`**. Between `1.0` and `2.0`, 7 bits divide the interval into `2^7 = 128` steps, so the smallest representable gap between two adjacent BF16 numbers near `1.0` is `1 / 128 =` **`0.0078125`**.

Now watch what happens on a perfectly healthy AdamW training step at learning rate `lr = 0.0003` (`3 × 10^-4`):
- Current weight value: `w = 1.000000`
- Computed AdamW update: `Δw = -0.000300`
- **If you update directly in BF16** (`1.000000 - 0.000300 = 0.999700`): Because `0.000300` is **26× smaller** than half a BF16 grid step (`0.0039`), hardware rounding snaps `0.999700` right back to **`1.000000`**! Across 100,000 steps, the weight **never moves once**!
- **With an FP32 Master Weight** (`step ≈ 0.00000012` near `1.0`): Every `-0.000300` update accumulates faithfully (`0.9997 → 0.9994 → ...`), and after 13 steps (`0.9961`), when rounded down to BF16 for the fast Tensor Core forward pass, the BF16 weight cleanly clicks down to the next notch (`0.9921875`)!

That single calculation connects hardware bit layouts directly back to our `28 GB` FP32 Master Weights line item in Chapter 01—and previews why [Chapter 19](/llm/19-mixed-precision-accumulation-checkpointing) and [Chapter 30](/llm/30-quantization-and-compression) obsess over dynamic range and outlier scaling.

💡 **In plain English**: BF16 has enormous dynamic range but only 7 decimal digits of precision. It's great for *carrying* numbers quickly but terrible for *recording small changes*. That's why FP32 master weights exist—they do the delicate arithmetic that BF16 can't hear.

## 💡 Tips & Tricks

- **Stay in Log Space Until the Final Millisecond**: Never convert logits into raw probabilities during training loss calculation or beam-search scoring. Sum log-probabilities (which equals multiplying probabilities without ever underflowing to `0.0`), and only exponentiate when an actual random coin flip is needed at sampling time.
- **Check Initial Untrained Loss Against `ln(V)`**: At step 0 of pretraining, a properly initialized LLM assigns roughly uniform `1 / V` probability to every token, so initial cross-entropy loss **must equal approximately `ln(V)`**! For `V = 50,257`, `ln(50257) ≈ 10.82`; for `V = 128,256`, `ln(128256) ≈ 11.76`. If your step-0 loss is `28.0` or `2.1`, stop immediately—your initialization scale or loss reduction is broken.
- **Convert Loss to Perplexity (`e^Loss`) for Intuition**: Cross-entropy loss of `2.30` nats sounds abstract, whereas `e^2.30 ≈ 10.0` perplexity has a crystal-clear physical meaning: on average, the model is as uncertain at each token as if rolling a fair **10-sided die** among plausible next words.
- **Accumulate Reductions in FP32**: Even when weights and matrix multiplications run in fast `BF16` or `FP8`, always compute softmax sums, `Log-Sum-Exp`, and `RMSNorm` squares in **`FP32` registers**. Reductions cost less than 2% of runtime FLOPs yet account for 90% of precision-related instabilities.
- **Chunked / Fused Cross-Entropy Saves Gigabytes**: For batch `B = 8`, context `T = 8192`, and vocabulary `V = 128,256`, a single FP32 logit tensor `B × T × V` takes `8 × 8192 × 128256 × 4 bytes ≈` **33.6 GB of VRAM**! Modern trainers use fused chunked linear-cross-entropy kernels that project and score small token slices directly into scalar loss without ever materializing the 33.6 GB logit cube.
- **Explicit Singleton Axes Beat Implicit Broadcasting**: Always reshape 1D or 2D masks to match full 4D attention rank `(B, 1, T_q, T_k)` before adding them to scores. Never leave axis alignment to chance.

## ⚠️ Edge Cases & Gotchas

- **The Double-Softmax Bug**: Standard framework cross-entropy functions expect **raw unnormalized logits**, because they fuse `log_softmax` internally for numerical stability. If an engineer passes `softmax(logits)` probabilities into cross-entropy, softmax runs *twice*—compressing every probability into a narrow band (`1/e` to `e` range), preventing loss from ever approaching zero even when the model is 100% confident!
- **All-Ignored Batch `NaN`**: When using an ignore marker (like `-100`) to mask user prompts and padding out of SFT loss, standard mean reduction divides total loss by `count(valid_tokens)`. If one packed micro-batch happens to contain a giant system prompt whose assistant answer spilled into the next chunk—leaving **zero valid target tokens**—the loss computes `0.0 / 0 = NaN` and destroys the entire training run on a single edge-case row.
- **All-Masked Attention Row (`-Inf - (-Inf)`)**: If padding masks plus causal masks accidentally block *every* key position for a padded query token using `-Infinity`, max-shifting that row computes `-Infinity - (-Infinity) = NaN`. Even if you mask that padded token out of the final loss later, `NaN × 0` in IEEE floating-point still equals `NaN` during backward propagation!
- **Linear Weight Transpose Confusion**: Neural libraries typically store a linear projection from `d_in` to `d_out` with weight memory shape **`(d_out, d_in)`** (for cache-friendly row products during `x @ W^T`), whereas textbook math writes **`(d_in, d_out)`**. Whenever `d_in == d_out` (like square `d × d` attention projections), forgetting a transpose when loading external checkpoints causes zero shape errors while scrambling every feature weight!
- **Cosine Collapse Near the Zero Vector**: Dividing by `||a|| × ||b|| + 1e-12` protects against division-by-zero crashes, but if a dead layer or zero-initialized adapter outputs vectors of length `1e-15`, the `1e-12` guard dominates and silently reports `0.0` similarity regardless of true direction.
- **Logit Z-Loss Drift at Extreme Scale**: Because softmax only cares about *differences* (`[1000, 1001]` equals `[0, 1]`), nothing in plain cross-entropy stops all logits in a 70B FP8/BF16 run from slowly drifting upward toward `+500` over trillions of tokens. Modern pretraining adds a tiny `z-loss` penalty (`λ × log(Sum(exp(z)))²`) anchoring the overall logit scale near zero and keeping the BF16 softmax denominator in a numerically safe range.

## 🧠 Quick Quiz

A teammate runs pretraining on a brand-new decoder with `V = 32,000`. Step 0 logs **loss = 7.2**. On step 42 the loss spikes to `NaN`. They propose "lower the learning rate" and "add dropout" as fixes.

Which single number would you *expect* to see at step 0 for a correctly initialized model with this vocabulary, and which of these two bugs is the *only* plausible root cause of the step-42 `NaN` given that step-0 loss looked perfect?

<details>
<summary>Answer</summary>

**Step-0 loss should be `ln(32,000) ≈ 10.37`, not `7.2`!**

`7.2` is far too low for a correctly initialized decoder. Mechanically, a step-0 cross-entropy below `ln(V)` means the model already assigns non-uniform probability to some tokens before any training—which happens when:
- The **output head** (`lm_head`) was initialized with a small std (like `0.02`) while the **input embedding** row norms are near `1.0`, making most logits near zero *except* a few large random ones; or
- The **embedding lookup** accidentally reuses a *pretrained* checkpoint (contamination!) while the rest is random.

Given that step-0 looked "fine" but step-42 NaNs, the single most likely root cause is **FP16 / BF16 precision overflow inside a reduction**—e.g., computing softmax without subtracting the max, or accumulating a sum of exponentials in FP16 where a rare outlier logit pushed one term to `Infinity` and the denominator to `0` through `-Inf - (-Inf) = NaN`. Learning rate and dropout have **no effect on step-0 forward activations**—only precision and numerical masking choices influence the step-42 crash. So the fix is: **upcast all reductions to FP32**, use max-shifted softmax, and add a finite large-negative attention mask (`-1e4` in FP16) rather than pure `-Infinity` on every masked row.

</details>
