---
title: "13 — Transformer Blocks: Norms, Residuals, FFNs"
description: "Inside the modern LLM block: why Pre-RMSNorm beat Post-LayerNorm, how SwiGLU gated FFNs act as associative key-value memories, exact width-rounding math, and kernel fusion."
section: "Transformers"
tags: ["transformer", "layernorm", "rmsnorm", "residual", "ffn", "swiglu"]
---

# 13 — Transformer Blocks: Norms, Residuals, FFNs

If you take the original 2017 Transformer paper's exact block wiring and try to scale it up to **80 layers** on modern GPUs without meticulous learning-rate gymnastics, your training run will explode into `NaN`s before step 500.

Look inside any frontier open-weights model released today—Llama-3/4, Qwen-2.5/3, DeepSeek-V3, Mistral, or Gemma—and you will notice three quiet architectural upgrades inside every single block compared to 2017–2019 GPTs:
1. **Norm Placement moved** from *after* the residual addition (**Post-Norm**) to *before* each branch (**Pre-Norm**), plus a final norm right before the vocabulary head.
2. **LayerNorm was replaced by RMSNorm**—dropping mean-centering and bias vectors to slash memory-bandwidth stalls.
3. **The 2-matrix ReLU/GELU Feed-Forward Network was replaced by a 3-matrix gated SwiGLU FFN**, sized carefully around `(8/3) × d_model` and rounded to GPU Tensor Core multiples (`256`).

None of these three changes look flashy in isolation. Put them together across 32 to 80 layers, however, and they explain **why modern LLMs train stably at high learning rates, store vastly denser world knowledge per parameter, and saturate H100/B200 hardware**.

::request-flow{steps="Residual stream/Pre-normalization/Branch output/Residual sum" actions="Normalize,Transform,Add" notes="The incoming hidden vector x (width d_model) splits: one clean copy continues straight along the untouched residual bypass highway.|RMSNorm rescales the branch copy to unit root-mean-square magnitude so attention or the FFN always sees well-conditioned inputs.|Causal Attention or the gated SwiGLU FFN computes an update delta and projects back to exact width d_model.|Add the branch update directly onto the untouched residual vector x. Repeat for both sublayers across all L blocks, ending with a final RMSNorm."}
::

::residual-diagram{title="One complete Pre-RMSNorm SwiGLU block (Llama-style)" layers="x_in|Residual entry|shape (4 × 2048 × 4096);RMSNorm 1|Pre-branch normalize|FP32 accum;Attention|GQA + RoPE + Flash;W_o projection|4096 × 4096;Add|First residual add|x_in + Attn_out;RMSNorm 2|Pre-FFN normalize|separate gamma;SwiGLU|Gate + Up + SiLU|x → 14336 → x;Add|Second residual add|shape unchanged"}
::

::scale-bars{title="Signal survival of the first token x_0 at Layer 32" bars="Post-Norm (unscaled),0,1/2^64 - dead from step 1|Pre-Norm (unscaled),1.5,stream RMS grows to 8.1|Depth-Scaled Pre-Norm,50,stream RMS 1.41 - clean gradients"}
::

## Quick Thought Experiment

You are upgrading a custom **7B** decoder architecture (`d_model = 4,096`, `32` layers) from an older **2-matrix GELU FFN** (`d_ff = 4 × d_model = 16,384`) to a modern **3-matrix SwiGLU FFN** (`W_gate`, `W_up`, and `W_down`).

An engineer on your team changes the activation block to SwiGLU while leaving the intermediate width config untouched at **`d_ff = 16,384`** (`4 × d_model`). By how many **billions of parameters** did your "7B" model just silently bloat—and what intermediate width *should* you pick so the SwiGLU block matches the exact parameter budget of the `4×` GELU block while aligning cleanly with 256-wide GPU Tensor Core tiles?

<details>
<summary>Check your reasoning</summary>

1. **The Silent Parameter Bloat**:
   - A 2-matrix GELU FFN at `d_ff = 16,384` costs `2 × (4,096 × 16,384)` = **`134,217,728` params/layer** (`4.295B` across 32 layers).
   - A 3-matrix SwiGLU FFN at that same `d_ff = 16,384` costs `3 × (4,096 × 16,384)` = **`201,326,592` params/layer** (`6.442B` across 32 layers)—silently adding **`2.15 Billion` extra parameters** (`+50%` FFN bloat, `+4.3 GB` BF16 weight VRAM, and `33%` slower tokens/sec)!
2. **The Parameter-Matched Width Formula (`(8/3) × d_model`, Rounded to `256`)**:
   - Set `3 × d_model × d_ff_swiglu = 8 × d_model²` → **`d_ff_swiglu = (8 / 3) × d_model`**.
   - For `d_model = 4,096`: `(8 / 3) × 4,096` = **`10,922.67`**.
   - Round up to the nearest clean multiple of **`256`** for peak GPU matmul efficiency: `43 × 256` = **`11,008`**! (Look back at Llama-1/2-7B's official config file: `intermediate_size = 11008`—now you know the exact equation that produced that seemingly strange number!)

</details>

## 1. Pre-Norm vs Post-Norm: Protecting the Gradient Highway

Why does moving a tiny normalization step by two centimeters on an architecture diagram determine whether an 80-layer LLM converges or explodes? Trace the forward and backward paths of both designs:

### Post-Norm (Original 2017 Transformer & BERT): `x_next = Norm(x + Sublayer(x))`
In Post-Norm, **the normalization wraps the entire sum—including the main residual highway itself!**
- **What happens at initialization in an 80-layer model**: At step 0, `x` and `Sublayer(x)` have roughly similar variance (~ 1.0), so their sum has variance roughly `2.0`. Applying Post-Norm divides that sum by some scalar `γ ≈ 1.4`. **The gradient of `x_next` wrt `x` is therefore `γ × (1 + dSub/dx)`, never exactly `1.0`.**
- **The Fatal Chain Effect**: Across 80 layers, the cumulative product `(1.0 + dSub/dx)^80` shrinks or *explodes* uncontrollably. When `dSub/dx` is slightly small (say `0.3`), the product `(1.3)^80 ≈ 10^8`—but then when `dSub/dx` becomes small *negative* (say `-0.3`), the product `(0.7)^80 ≈ 10^-13`—**vanishing!** The exact gradient amplitude wildly fluctuates with each layer's state.
- **Consequence**: Deep Post-Norm models **cannot start training without a long, fragile learning-rate warmup**, and still frequently diverge past 24–36 layers unless stabilized by specialized fixes (like DeepNorm or Sandwich-Norm).

### Pre-Norm (GPT-2/3, Llama, Qwen, DeepSeek): `x_next = x + Sublayer(Norm(x))`
In Pre-Norm, **nothing ever touches the main residual highway `x` except pure `+` signs!**
- From the input embedding all the way to Layer 80:
  **`x_80 = x_0 + Δ_attn1 + Δ_ffn1 + Δ_attn2 + ... + Δ_ffn80`**
- **During Backpropagation**: Because the derivative of `x + f(x)` with respect to `x` is **`1 + f'(x)`**, that clean **`1`** travels straight from the final loss at Layer 80 down to Layer 1 with **zero attenuation and zero multiplication by small numbers**! Layer 1 receives healthy gradients from the very first optimizer step.
- **The One Tradeoff (Variance Growth With Depth)**: Because `160` independent updates (`Δ`) add onto `x_0` without rescaling the highway, the magnitude (RMS) of `x` naturally grows proportional to `√L` as you go deeper. Two mandatory rules handle that cleanly:
  1. **Always place one final `RMSNorm` right before the LM Head** so the final vocabulary logits see a unit-scale vector instead of a giant `10×`-inflated vector that would saturate cross-entropy softmax!
  2. **Scale down residual output projections (`W_o` and `W_down`) at initialization** by `1 / √(2L)` (covered deeply in [Initialization and Residual Scaling](/llm/17-initialization-and-residual-scaling)).

💡 **In plain English**: In Pre-Norm, the main signal path is an untouched conveyor belt; each branch adds a "patch" onto it without ever touching the original. In Post-Norm, every pass through the layer *touches* and *rescales* the main signal, so 80 layers of touching multiply into exponential chaos.

### Tracing Residual Variance Across 32 Layers by the Numbers
To see Pre-Norm vs Post-Norm vs Depth-Scaled Pre-Norm in concrete numbers, trace the variance (`RMS²`) of the main residual stream `x` from Layer `0` to Layer `32` (`64` sublayer additions total) at **Step 0 of pretraining**:

| Architecture & Init Recipe | Stream Variance at Layer 0 | Stream Variance at Layer 16 | Stream Variance at Layer 32 | Signal Survival of Original Token `x_0` at Layer 32 |
| :--- | :--- | :--- | :--- | :--- |
| **Post-Norm (`Norm(x + f(x))`, unscaled)** | `1.0` | `1.0` | `1.0` | **`(1/2)^64 ≈ 5.4 × 10^(-20)` (`0.000...%` — Dead!)** |
| **Unscaled Pre-Norm (`x + f(Norm(x))`, `std=1`)** | `1.0` | `1.0 + 32 = 33.0` (`RMS 5.7`) | `1.0 + 64 = 65.0` (`RMS 8.1`) | **`1 / 65 ≈ 1.5%` (Alive, clean `1.0` backprop gradient!)** |
| **Depth-Scaled Pre-Norm (`W_o, W_down ÷ √(2L)`)** | `1.0` | `1.0 + 32×(1/64) = 1.5` (`RMS 1.22`) | **`1.0 + 64×(1/64) = 2.0` (`RMS 1.41`)** | **`1 / 2 = 50.0%` (Balanced signal + clean `1.0` gradient!)** |

Look at that third row: **Pre-Norm + `1 / √(2L)` output scaling + Final RMSNorm** keeps the residual highway sitting gracefully between `RMS = 1.00` and `RMS = 1.41` across 32, 80, or even 200 layers while preserving 50% of the initial token identity and an unbroken `1.0` gradient highway!

## 2. Worked Numerical Walkthrough: LayerNorm vs RMSNorm

Why did modern LLMs replace standard **LayerNorm** with **RMSNorm** (Zhang & Sennrich, 2019)? Let us work through both formulas by hand on a single 4-channel token vector:
**`x = [1.0, 2.0, 3.0, 6.0]`** (assuming initial learned scale weights `γ = [1, 1, 1, 1]`, bias `β = [0, 0, 0, 0]`, and `eps ≈ 0` for clean arithmetic).

| Step | Classic LayerNorm | Modern RMSNorm | Why It Matters on GPUs |
| :--- | :--- | :--- | :--- |
| **1. Mean (`μ`)** | `(1 + 2 + 3 + 6) / 4` = **`3.0`** | *Skipped entirely!* | Saves an entire reduction pass across `4,096` channels in GPU memory! |
| **2. Centered (`x − μ`)** | `[-2.0, -1.0, 0.0, +3.0]` | *Skipped entirely!* | Preserves directional sign relative to origin; fewer elementwise ops. |
| **3. Scale Statistic** | Variance `σ² = (4 + 1 + 0 + 9) / 4 = 3.5` → **`σ = √3.5 ≈ 1.871`** | Mean Square `= (1 + 4 + 9 + 36) / 4 = 12.5` → **`RMS = √12.5 ≈ 3.536`** | Single reduction pass (`mean(x²)`), then `1 / √(ms + eps)` (`rsqrt`). |
| **4. Normalized Vector** | `[-1.069, -0.535, 0.000, +1.604]` *(mean = 0, std = 1)* | **`[0.283, 0.566, 0.849, 1.697]`** *(RMS = 1, length = `√d = 2.0`)* | Both bound vector magnitude tightly so subsequent dot products never explode! |
| **5. Learned Parameters** | Scale `γ` (`d_model`) **+ Bias `β` (`d_model`)** | **Scale `γ` (`d_model`) ONLY (no bias)** | Halves norm parameters & HBM reads (`10%–40%` faster norm kernel execution!). |

### Why Dropping Mean-Centering Costs Zero Quality
Empirically, researchers discovered that LayerNorm's stability magic never came from forcing the mean of channels to `0.0`—it came almost **100% from rescaling the vector's Euclidean norm to `√d_model`** (scaling invariance)! Even though RMSNorm represents less than `0.2%` of total FLOPs, normalization is **100% memory-bandwidth bound** (every layer must read `4,096` numbers from HBM, reduce across channels, and write `4,096` numbers back). Removing the mean pass and the bias vector trims **7%–15% off end-to-end wall-clock training and inference latency** for free!

## 3. Inside the FFN: Associative Key-Value Memories & Why SwiGLU Won

Remember from [The Transformer Architecture](/llm/10-the-transformer-architecture) that **~70% of an LLM's parameters live inside the Feed-Forward Networks**. What are those `5.6 Billion` numbers in an 8B model's FFNs actually *doing*?

Mechanistic interpretability research (Geva et al.) revealed a stunning mental model: **an FFN is a massive static Key-Value Memory Bank of world knowledge and pattern detectors**!
- In a classic 2-matrix FFN (`Down(Activation(Up(x)))`), think of the `16,384` columns of **`W_up`** as `16,384` static **pattern-detector "keys"**. Detector `#4,102` might fire strongly whenever the incoming residual vector `x` contains `"Eiffel + Tower + located + in"`.
- Once the non-linear activation zeroes out irrelevant detectors, Detector `#4,102` multiplies its firing strength by row `#4,102` of **`W_down`** (its stored **"value" fact**)—injecting `"Paris"` logits straight onto the residual highway!
- **Attention retrieves dynamic facts from the current user prompt; FFNs retrieve static world facts memorized during pretraining.**

### How Gated SwiGLU Sharpens That Memory Bank
In a standard 2-matrix **ReLU** or **GELU** FFN, a single projection `x · W_up` has to do two conflicting jobs at once: decide *whether* Detector `#4,102` should switch on, **and** carry the *linear magnitude* of the signal to pass through.

**SwiGLU (Swish-Gated Linear Unit, Shazeer 2020)** splits those two jobs into **two parallel projections** multiplied elementwise before projecting down:
1. **The Gate Path (`SiLU(x · W_gate)`)**: Computes `z × sigmoid(z)` (the smooth **Swish / SiLU** curve), acting as a continuous, differentiable **valve / router** (`0.0` = shut off completely, `1.0`+ = pass through, slight `-0.28` dip = subtle inhibition).
2. **The Value/Up Path (`x · W_up`)**: Remains completely linear, preserving crisp signal amplitude without activation distortion.
3. **Elementwise Product + Down Projection (`(SiLU(Gate) ⊙ Up) · W_down`)**: Only when *both* the Gate valve opens *and* the Up feature aligns does the product fire strongly into `W_down`! That multiplicative bilinear interaction gives each neuron dramatically sharper logical AND-gating (`"Eiffel"` **AND** `"capital/city"` rather than half-firing on `"Eiffel"` alone), consistently beating ReLU and GELU at identical parameter and FLOP budgets!

### Worked Mini-Walkthrough: Why Multiplicative Gating Beats Plain ReLU
Trace a single hidden detector neuron looking for **`"apple"` (Fruit vs Tech Company)** across two inputs:
- Suppose **Input A (`"apple orchard"`)** yields `Up = +2.0` (strong `"apple"` word presence) and `Gate = -3.0` (not tech context).
- Suppose **Input B (`"Apple keynote"`)** yields `Up = +2.0` (strong `"apple"` word presence) and `Gate = +3.0` (strong tech context).

| Activation Architecture | Response on `"apple orchard"` (`Up = +2.0, Gate = -3.0`) | Response on `"Apple keynote"` (`Up = +2.0, Gate = +3.0`) | Why SwiGLU Wins |
| :--- | :--- | :--- | :--- |
| **Single-Matrix ReLU** *(averages `Up + Gate`)* | `ReLU(2.0 - 3.0) = ReLU(-1.0)` = **`0.00`** *(dead `0` gradient!)* | `ReLU(2.0 + 3.0)` = **`+5.00`** *(distorts amplitude by adding gate score!)* | Cannot switch off `"apple"` cleanly without killing gradients or contaminating payload strength. |
| **Gated SwiGLU (`SiLU(Gate) × Up`)** | `SiLU(-3.0) × 2.0 = (-0.142) × 2.0` = **`-0.285`** *(quiet, non-zero gradient!)* | `SiLU(+3.0) × 2.0 = (2.858) × 2.0` = **`+5.715`** *(clean multiplicative pass-through!)* | **Separates routing from payload**: `Gate` acts as a soft contextual switch while `Up` carries uncorrupted feature scale! |

## 4. How Today's Block Components Differ

Here is the complete evolutionary map of Transformer block design from 2017 to modern frontier recipes:

| Block Design Choice | Legacy Approach (2017–2020) | Modern Standard (Llama / Qwen / DeepSeek) | Frontier Variations (Gemma-2 / Cohere / Scale) | Failure Mode if Misused |
| :--- | :--- | :--- | :--- | :--- |
| **Norm Placement** | **Post-Norm**: `Norm(x + Sublayer(x))` | **Pre-Norm**: `x + Sublayer(Norm(x))` + Final Norm | **Peri-Norm / Sandwich-Norm**: Pre-Norm *plus* Post-branch Norm (`x + Norm2(Sublayer(Norm1(x)))`) for extreme depth/multimodal stability. | Forgetting the **Final Norm** before the LM head in Pre-Norm feeds giant unscaled activations into vocabulary logits, spiking initial loss to `30+`! |
| **Normalization Math** | **LayerNorm** (`mean` + `variance`, `γ` + `β`, `eps=1e-5`) | **RMSNorm** (`RMS` only, `γ` only, `eps=1e-6` or `1e-5`) | **Zero-Centered RMSNorm** (`weight = 1 + Δw` initialized at `0`, used in Gemma so weight decay pulls toward `1.0`, not `0.0`!). | Applying standard `0.1` AdamW weight decay to ordinary `γ=1` RMSNorm weights shrinks every norm scale toward `0.0`! Exempt 1D norm weights from weight decay. |
| **FFN Activation & Matrices** | **2-Matrix ReLU or GELU** (`d_ff = 4 × d_model`) | **3-Matrix SwiGLU** (or **GeGLU** in Gemma), `d_ff ≈ (8/3) × d_model` rounded to `256` | **ReLU² (Squared ReLU)** or **Fine-Grained MoE SwiGLU** (`64–256` routed mini-experts; see [Mixture of Experts](/llm/21-mixture-of-experts)). | Keeping `d_ff = 4 × d_model` with 3-matrix SwiGLU silently inflates FFN params and VRAM by **50%**; leaving ReLU unchecked causes "dead neurons" (`0` gradient forever). |
| **Linear Layer Biases** | **`bias = True`** on every QKV, Output, and FFN matrix | **`bias = False`** everywhere (or optional QKV bias only in Qwen-2) | **`bias = False`** universally for cleaner FP8 quantization and slightly better length generalization. | Loading a `bias=True` checkpoint with `strict=False` into a `bias=False` skeleton drops calibrated offsets and subtly degrades math/coding accuracy. |
| **Dropout Regularization** | **`dropout = 0.1`** on attention weights, residuals, and embeddings | **`dropout = 0.0`** during single-epoch massive pretraining (`10T+` unique tokens) | Small `0.05–0.1` dropout used *only* during multi-epoch SFT on tiny datasets. | Placing dropout *after* the residual add (`Drop(x + branch)`) randomly punches zero-holes through the sacred identity highway! Always drop the branch only. |
| **Sublayer Wiring** | Sequential: Attention first, then FFN | **Sequential** (dominant at `7B–70B` for slightly better quality per parameter) | **Parallel Block** (`x + Attn(Norm(x)) + FFN(Norm(x))`, used in PaLM / Cohere / ViT-22B) — fuses `W_qkv` and `W_gate_up` into one giant matmul (`~15%` faster!). | Parallel blocks lose `1` sequential reasoning hop per layer (FFN at layer `l` cannot read Attention `l`'s output until layer `l+1`). |

## 5. Kernel Fusion & Activation Memory Reality

If you draw a single Pre-RMSNorm SwiGLU Transformer block as individual math steps, it looks tiny—about 12 elementary operations. Yet on a real GPU, **naive unfused execution spends 70% of its runtime just waiting on memory traffic**!

Trace what happens to a single batch tensor (`Batch = 4`, `Seq = 4,096`, `d_model = 4,096` in BF16 = **`134 MB`**) inside an **unfused** SwiGLU FFN (`d_ff = 14,336` → **`470 MB` per intermediate tensor!**):
1. Kernel 1 reads `x` (`134 MB`), computes RMS, writes normalized `h` (`134 MB`) back to off-chip HBM.
2. Matmul 1 & 2 write **both** `Gate` (`470 MB`) and `Up` (`470 MB`) to HBM (`940 MB` written!).
3. Kernel 3 reads `Gate` (`470 MB`), runs `SiLU`, writes `470 MB` back to HBM.
4. Kernel 4 reads `SiLU(Gate)` (`470 MB`) and `Up` (`470 MB`), multiplies them, writes `470 MB` back to HBM!
5. Notice the disaster: **over `3.4 GB` of slow off-chip HBM read/write traffic per single layer**—and during training, autograd has to keep those massive `470 MB` intermediate tensors stashed in VRAM across all `32` layers for backpropagation (`32 × ~1.5 GB ≈ 48 GB` of pure FFN activation VRAM!).

### How Production Engines Fuse the Block
1. **Fused Residual + RMSNorm Kernel**: Adds the previous sublayer's output onto `x` *and* computes the next RMSNorm in **one single HBM pass**, keeping sums in FP32 GPU registers.
2. **Fused Gate-Up Matmul + SwiGLU Epilogue**: Concatenates `W_gate` and `W_up` into one `4,096 × 28,672` matrix multiply, and fuses `SiLU(Gate) × Up` into a single CUDA/Triton kernel so only the final `470 MB` gated vector hits HBM (cutting HBM traffic by >50%!).
3. **Selective Activation Checkpointing**: During 70B training, frameworks discard the `SiLU(Gate) × Up` elementwise intermediates during the forward pass and recompute that cheap elementwise multiply on the fly during backprop, slashing activation VRAM without re-running expensive matmuls (detailed in [Mixed Precision, Accumulation, and Checkpointing](/llm/19-mixed-precision-accumulation-checkpointing)).

### Worked SwiGLU Width & Activation Memory Table Across Scales
Use this quick engineering reference whenever sizing a new Pre-RMSNorm SwiGLU architecture (`d_ff = round_up_256((8/3) × d_model)` vs slightly wider frontier over-parameterized ratios like `3.5×` in Llama-3):

| Model Scale | `d_model` | Exact `(8/3) × d_model` | Rounded `256`-Aligned `d_ff` | `3.5×` Frontier `d_ff` | SwiGLU Params / Layer (`3 × d × d_ff`) | Unfused FFN Intermediates (`B=4, T=4096`, BF16) |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| **Tiny (`~1.5B`)** | `2,048` | `5,461.3` | **`5,632`** (`22 × 256`) | `7,168` (`28 × 256`) | `34.6M` (at `5,632`) | `~553 MB` / layer |
| **Medium (`~7B–8B`)** | `4,096` | `10,922.7` | **`11,008`** (`43 × 256`) | `14,336` (`56 × 256`) | `135.3M` (at `11,008`) / `176.2M` (at `14,336`) | `~1.08 GB` – `1.41 GB` / layer |
| **Large (`~32B`)** | `5,120` | `13,653.3` | **`13,824`** (`54 × 256`) | `27,648` (`108 × 256`) | `212.3M` (at `13,824`) | `~1.36 GB` / layer |
| **Flagship (`~70B`)** | `8,192` | `21,845.3` | **`22,016`** (`86 × 256`) | `28,672` (`112 × 256`) | `541.1M` (at `22,016`) / `704.6M` (at `28,672`) | `~2.16 GB` – `2.82 GB` / layer |

Look at that right-hand column: **at `70B` scale (`80` layers), storing unfused FFN intermediate activations across `80` layers for a tiny `Batch = 4, T = 4096` micro-batch consumes `80 × 2.82 GB ≈ 225 GB` of activation VRAM!** That single row explains why **fused SwiGLU kernels + activation checkpointing** are mandatory survival tools rather than optional micro-optimizations.

## 6. Putting the Complete Modern Block Together: End-to-End Tensor Trace

Let us walk one single token batch of **`4` sequences × `2,048` tokens × `4,096` hidden width** (`(4, 2048, 4096)`, occupying **`67.1 MB`** in BF16) through one complete modern **Llama-3 / Qwen-style Decoder Block** from entry to exit so every piece connects cleanly:

1. **Entry (`x_in`, shape `4 × 2048 × 4096`)**: Arrives on the untouched residual highway. Keep `x_in` pinned in memory for the skip addition.
2. **Attention Pre-Norm (`h_1 = RMSNorm_1(x_in)`)**: Upcast per-token channels to FP32, divide by `√(mean(h²) + 1e-5)`, multiply by learned `4,096`-wide `γ_1`, cast back to BF16 (`4 × 2048 × 4096`).
3. **Grouped-Query Projections + RoPE**:
   - `Q = h_1 · W_q` → split & transpose to `(4, 32, 2048, 128)` → rotate 64 2D pairs via FP32 RoPE angles.
   - `K = h_1 · W_k` → split & transpose to `(4, 8, 2048, 128)` → rotate 64 2D pairs via FP32 RoPE angles.
   - `V = h_1 · W_v` → split & transpose to `(4, 8, 2048, 128)` *(unrotated!)*.
4. **FlashAttention + Output Projection**: Broadcast `8` KV heads across `32` Query groups inside on-chip SRAM with causal mask (`j ≤ i`) and `1 / √128` scale → merge heads back to `(4, 2048, 4096)` → multiply by `W_o` (`4096 × 4096`) → `Δ_attn`.
5. **First Residual Add (`x_mid = x_in + Δ_attn`)**: Add directly onto the untouched highway (`4 × 2048 × 4096`).
6. **FFN Pre-Norm (`h_2 = RMSNorm_2(x_mid)`)**: Normalize the updated stream using independent `γ_2` (`4 × 2048 × 4096`).
7. **Fused Gated SwiGLU FFN**:
   - Project `Gate` and `Up` to width `14,336` (`4 × 2048 × 14336`), compute `SiLU(Gate) ⊙ Up` in registers, and project back down via `W_down` (`14336 × 4096`) → `Δ_ffn`.
8. **Second Residual Add (`x_out = x_mid + Δ_ffn`)**: Emit `(4, 2048, 4096)` straight into the next layer—exact same shape, cleaner features, unbroken gradient path!

## 💡 Tips & Tricks

- **Accumulate RMSNorm Squares in FP32**: Even when activations travel in BF16 or FP8, squaring large outlier channels (`x_i = 300 → x_i² = 90,000`) immediately overflows FP16 (`max 65,504 → Inf → 0.0` output!) and loses precision in BF16. Always upcast inside the RMSNorm kernel to FP32 for `mean(x²)` and `rsqrt`, then cast back down on write.
- **Exclude 1D Norm Scales (`γ`) from Weight Decay**: AdamW weight decay (`λ = 0.1`) is meant to regularize 2D projection matrices (`W_q`, `W_up`, etc.). Applying weight decay to `RMSNorm.weight` pulls a vector initialized at `1.0` relentlessly toward `0.0`, fighting the entire rest of the optimizer! Put all 1D norm and bias parameters in a `weight_decay = 0.0` parameter group (or use Gemma's `1 + Δw` parameterization).
- **Round `d_ff` to Multiples of `256`**: GPU Tensor Cores tile matrix multiplications in `128 × 256` blocks. An awkward unrounded width like `10,923` forces slow edge-padding paths inside cuBLAS/CUTLASS—rounding `10,923` up to `11,008` (`43 × 256`) actually runs **faster** despite having `1%` more parameters!
- **Never Share One Norm Instance Across Attention and FFN**: Attention and FFN expect completely different channel scaling profiles (`γ_1` vs `γ_2`). Every block needs two separate independent `RMSNorm` parameter vectors (`norm_attn` and `norm_ffn`), plus one `final_norm` at the top of the model.
- **Verify `eval()` Mode When Dropout > 0**: If fine-tuning with `dropout = 0.05`, forgetting to disable dropout during evaluation or serving injects permanent random zero-noise into every block's branch output, silently degrading accuracy by 5–15 points while looking superficially like sampling temperature!

## ⚠️ Edge Cases & Gotchas

- **Missing Final RMSNorm Before the LM Head**: Beginners building a Pre-Norm GPT often normalize before every block's Attention and FFN, then feed the raw top residual stream `x_L` straight into `LM_Head(x_L)`. Because Pre-Norm residual variance grows across `L` layers (`RMS ≈ 5–15` at Layer 32), raw logits swing between `-80` and `+80` at step 1, saturating cross-entropy softmax and causing violent early loss spikes! Always apply `LM_Head(Final_RMSNorm(x_L))`.
- **Epsilon (`eps`) Mismatch Across Checkpoints (`1e-5` vs `1e-6`)**: Llama-1/2 used `rms_norm_eps = 1e-6` or `1e-5` depending on variant (Llama-3 uses **`1e-5`**, Gemma uses **`1e-6`**). While `1e-5` vs `1e-6` sounds negligible, on near-zero residual vectors or quantized activations across 80 layers, mismatching `eps` accumulates measurable logit drift that breaks deterministic speculative decoding and unit-test parity! Always read `rms_norm_eps` directly from the checkpoint metadata.
- **Loading LayerNorm Checkpoints Into RMSNorm (or Vice Versa)**: An older GPT-2/Pythia/Falcon checkpoint trained with mean-subtracting LayerNorm shifts every layer's internal feature coordinates around `mean = 0`. Swapping in RMSNorm removes mean-centering—even if tensor shapes match after dropping the bias vector, internal activations shift off-manifold and perplexity jumps catastrophic amounts.
- **Unbiased Sample Variance Trap (`N − 1` vs `N`)**: If implementing classic LayerNorm manually, statistics textbooks divide variance by `d_model − 1` (Bessel's correction), whereas **every deep learning LayerNorm divides by exact `d_model`** (population variance). Using `d_model − 1` disagrees slightly at every single layer and breaks exact checkpoint reproduction.
- **Outlier Channels Crushing Naive INT8 Quantization**: Around `6B–7B` scale, Transformer residual streams spontaneously develop **3 to 10 "massive outlier channels"** whose magnitudes hit `100.0+` while the other `4,090` channels sit around `0.8`! Those outlier channels arise from residual accumulation interacting with norms and attention sinks—and if you naively quantize the entire `4,096`-wide activation vector to one uniform INT8 scale, `99.8%` of normal channels get rounded to `0`, destroying the model (which is why modern activation-aware quantization like AWQ and SmoothQuant exists in [Quantization and Compression](/llm/30-quantization-and-compression)).

## 🧠 Quick Quiz

You are troubleshooting a new **48-layer** Pre-RMSNorm decoder pretraining run (`d_model = 4,096`, SwiGLU FFN). At step 1, initial cross-entropy loss on a `128,256`-token vocabulary is **`29.4`** (Wait—uniform random guessing across `128,256` tokens should give `ln(128,256) ≈ 11.76`!), and by step 40 gradient norms spike to `8,500` and the run crashes with `NaN`.

You print the RMS magnitude of the residual stream across layers at step 1:
- After Embedding: `RMS = 1.00`
- After Layer 12: `RMS = 3.85`
- After Layer 24: `RMS = 5.42`
- After Layer 48 (fed straight into the `4,096 × 128,256` LM Head): `RMS = 7.68`

Why is initial loss **`29.4`** instead of **`11.76`**, and what **two architectural/initialization fixes** cure both the step-1 loss inflation and the step-40 explosion?

<details>
<summary>Answer</summary>

1. **Why Initial Loss Is `29.4` Instead of `ln(128,256) ≈ 11.76`**:
   - At step 1, random guessing only produces loss `11.76` when output logits sit tightly near `0.0` (standard deviation `≤ 1.0`).
   - Here, because `96` unscaled Pre-Norm sublayer outputs (`2 × 48` layers) accumulated onto the residual highway, the vector entering the LM Head grew to **`RMS = 7.68`** (`variance ≈ 59×` larger than unit scale!).
   - Multiplying an unnormalized `7.68`-RMS vector against the LM Head produces massive **wildly overconfident random logits** (swinging from `-35` to `+35`). Assigning `99.999999%` probability to a *wrong* random token gives cross-entropy loss around **`25–35`** instead of `11.76`, generating gigantic step-1 gradients that blow up the run by step 40!

2. **The Two Fixes**:
   - **Add the Final `RMSNorm` right before the LM Head** (`logits = LM_Head(Final_RMSNorm(x_48))`), instantly restoring the vector entering the vocabulary projection to `RMS = 1.00` and bringing step-1 loss right onto `~11.76`!
   - **Apply Depth-Scaled Residual Initialization (`1 / √(2L)`)** to every block's residual-writing matrices (`W_o` in Attention and `W_down` in SwiGLU FFN, scaling their initial `std` by `1 / √96 ≈ 0.102`), keeping residual stream growth controlled across all 48 layers from step 1! (Next up: tokens enter this stack via [Tokenization](/llm/14-tokenization), and we assemble the full model in [GPT from Scratch](/llm/16-gpt-from-scratch).)

</details>
