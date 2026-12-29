---
title: "30 — Quantization and Compression"
description: "How modern LLMs shrink from BF16 to FP8, INT8, and INT4 without losing intelligence: scale math, outlier channels, AWQ vs GPTQ vs GGUF, KV cache quantization, and post-quantization evaluation."
section: "Inference"
tags: ["quantization", "int8", "int4", "fp8", "gguf", "compression"]
---

# 30 — Quantization and Compression

You have pretrained, instruction-tuned, and aligned a 70-billion-parameter language model ([24 — Supervised Fine-Tuning and Chat Templates](/llm/24-supervised-fine-tuning-and-chat-templates), [26 — Alignment: RLHF, DPO, and GRPO](/llm/26-alignment-rlhf-dpo-grpo)). In standard 16-bit brain float (BF16), its weights alone occupy 140 GB of GPU memory—too large for a single 80 GB datacenter GPU, and utterly impossible for a 24 GB workstation card or a laptop. Even worse, as we saw in [29 — Inference Systems: KV Cache, Batching, Speculation](/llm/29-inference-systems-kv-batching-speculation), autoregressive token generation is bottlenecked by memory bandwidth: every single output token requires hauling all 140 GB of weights from High-Bandwidth Memory (HBM) into the GPU's compute cores.

💡 **In plain English**: Quantization is compression with consequences. You shrink the file so you can stream it faster (fewer bytes = faster decode) and fit more users per GPU (more free VRAM for KV cache). But you introduce rounding errors that show up first in rare structural tokens (JSON braces, rare IDs) and almost never in the average perplexity score. Always test on your actual workload, not a generic benchmark.

**Quantization** solves both problems at once — with one famous trap:

- **The win**: compress continuous 16-bit weights (and often activations and KV caches) into 8-bit or 4-bit representations. A `140 GB` model shrinks to `~37 GB`, fits a single 80 GB GPU with room for concurrent users, and cuts per-token memory traffic by up to `3.7x`.
- **The trap**: you verify validation perplexity barely moved (`0.05`), ship to production—and watch structured JSON tool calls drop by **15 percentage points overnight**.
- **The skill**: understanding *why* that happens, and how modern techniques like FP8, AWQ, GPTQ, and GGUF K-quants prevent it. That separation is exactly what separates casual model users from Staff LLM Engineers.

::request-flow{steps="Weight Group/Scale Factor/Low-Bit Grid/Fused Matmul" actions="Calibrate,Quantize,Reconstruct" notes="Inspect weight magnitudes and activation salience across a local group so a single outlier cannot hijack the entire matrix.|Compute a scale factor (and optional zero-point) mapping continuous 16-bit values onto discrete 8-bit or 4-bit codes.|Round and clip each weight onto the target grid while storing compact scale metadata alongside packed blocks.|Stream compressed bytes over HBM and dequantize inside registers right before multiplication to cut memory bandwidth."}
::

## Quick Thought Experiment

Suppose you want to quantize a tiny group of four weights into symmetric 8-bit integers (which provide integer slots from `-127` to `+127`). Compare two groups of weights:

- **Group A (Normal weights)**: `[+0.10, -0.20, +0.15, +0.12]`
- **Group B (Contains one outlier)**: `[+0.10, -0.20, +0.15, +8.00]`

In symmetric absolute-maximum (absmax) quantization, the step size (scale) is the largest absolute value divided by `127`. Before opening the answer, calculate the step size for Group A and Group B, and determine what happens to the first three weights (`+0.10, -0.20, +0.15`) in Group B when they are rounded to integers and reconstructed.

<details>
<summary>Check your reasoning</summary>

1. **Group A**: The maximum absolute value is `0.20`. The step size is `0.20 / 127 = 0.001575`.
   - `+0.10 / 0.001575 = 63.5` → rounds to `64` → reconstructs to `64 × 0.001575 = +0.1008` (error: `0.0008`).
   - `-0.20 / 0.001575 = -127.0` → rounds to `-127` → reconstructs to `-0.2000` (error: `0.0000`).
   - `+0.15 / 0.001575 = 95.2` → rounds to `95` → reconstructs to `+0.1496` (error: `0.0004`).
   Average reconstruction error on the first three weights is **0.0004**—virtually lossless.

2. **Group B**: The outlier `8.00` hijacks the maximum! The step size explodes 40x to `8.00 / 127 = 0.06299`.
   - `+0.10 / 0.06299 = 1.59` → rounds to `2` → reconstructs to `2 × 0.06299 = +0.1260` (error: `0.0260`, off by 26%!).
   - `-0.20 / 0.06299 = -3.18` → rounds to `-3` → reconstructs to `-0.1890` (error: `0.0110`).
   - `+0.15 / 0.06299 = 2.38` → rounds to `2` → reconstructs to `+0.1260` (error: `0.0240`, identical to `+0.10`!).

Notice the disaster: in Group B, `+0.10` and `+0.15` collapsed onto the **exact same integer code (`2`)**, and integer slots `4` through `126` sat completely empty! One outlier crushed 99% of the weights into just seven integer buckets near zero. Now imagine doing that with 4-bit quantization, where you only have integers from `-7` to `+7` (`8.00 / 7 = 1.14` step size): every single normal weight (`+0.10, -0.20, +0.15`) rounds straight to **zero**!

</details>

---

## 1. The Core Math of Quantization: Grids, Scales, and VRAM Budgets

Think of quantization like replacing a smooth dimmer slider with a clicked rotary knob. A 16-bit BF16 number has 65,536 possible bit patterns; an 8-bit integer has 256 clicks; a 4-bit integer has just **16 clicks**. To store real neural network weights using 16 clicks, we record two things: the **low-bit integer codes** (which click each weight landed on) and a high-precision **scale factor** (how far apart the clicks are in real numerical space).

There are two fundamental ways to lay out those clicks across a range of numbers:

- **Symmetric (Absmax) Quantization**: Centers `0` directly at integer `0`. If `q_max` is the maximum positive integer (`127` for INT8, `7` for symmetric INT4), the scale is `max(|w|) / q_max`. Every value `w` maps to `round(w / scale)`, clipped to `[-q_max, +q_max]`, and reconstructs as `code × scale`. Because neural network weights are roughly bell-shaped and centered around zero, symmetric scaling avoids storing an extra offset while guaranteeing that an exact `0.0` weight stays `0.0`.
- **Asymmetric (Zero-Point) Quantization**: Maps the exact minimum and maximum `[w_min, w_max]` onto the full unsigned integer range `[0, 2^b - 1]` (such as `0` to `255` for 8-bit or `0` to `15` for 4-bit). The scale is `(w_max - w_min) / (2^b - 1)`, and an integer **zero-point** records which integer click represents real zero (`round(-w_min / scale)`). If an activation distribution is heavily skewed—for example, outputs after a gated activation where values sit mostly between `-0.2` and `+6.0`—symmetric quantization wastes nearly half its negative clicks on empty air, whereas asymmetric quantization packs all 16 or 256 clicks tightly over the active range.

### Concrete Memory and Decode Speed Math (70B Model)

Why do production teams obsess over every bit? Let us trace an actual 70-billion-parameter dense LLM on a single 80 GB GPU with **3,350 GB/s (3.35 TB/s)** of HBM3 memory bandwidth during single-user autoregressive decode (where reading weights once per generated token sets the speed ceiling):

| Format | Bits / Weight (incl. scale metadata) | Total Weight VRAM (70B) | Fits Single 80 GB GPU? | Theoretical Peak Decode Speed (Batch = 1) |
|---|---|---|---|---|
| **FP32** (Master weights) | 32.0 bits (4.00 bytes) | 280.0 GB | No (needs 4× 80 GB) | ~12 tokens/s (across 4 GPUs: ~48 tok/s) |
| **BF16 / FP16** (Standard baseline) | 16.0 bits (2.00 bytes) | 140.0 GB | No (needs 2× 80 GB) | ~24 tokens/s (across 2 GPUs: ~48 tok/s) |
| **FP8 / INT8** (Per-channel scales) | ~8.01 bits (1.00 byte) | 70.1 GB | Barely (only ~9 GB left for KV cache) | ~47 tokens/s on 1 GPU |
| **INT4 Group-128** (Symmetric, BF16 scale) | 4.125 bits (0.516 bytes) | 36.1 GB | Yes (~43 GB free for KV cache!) | ~92 tokens/s on 1 GPU |
| **INT4 Group-128** (Asymmetric, BF16 scale + 4-bit zero-point) | 4.156 bits (0.520 bytes) | 36.4 GB | Yes (~43 GB free for KV cache!) | ~91 tokens/s on 1 GPU |

Look closely at the **4.125 bits** entry—beginners often forget metadata overhead! If you quantize 128 weights to 4 bits each (`128 × 4 = 512 bits`) and store one 16-bit BF16 scale factor for that group (`+16 bits`), the block costs `528 bits / 128 weights = 4.125 bits per weight`. Shrinking the group size to 32 weights cuts quantization error further, but raises the metadata tax to `16 / 32 = 0.5 bits`, yielding **4.5 bits per weight** (39.4 GB for a 70B model).

---

## 2. Granularity and the Outlier Channel Problem

Once transformer models scale past roughly 6 billion parameters, an emergent phenomenon appears inside their hidden states: **systematic outlier features**. A handful of specific feature dimensions (often 0.1% to 1% of channels, appearing consistently across tokens and concentrated around feed-forward `down_proj` layers and attention projections) carry activation magnitudes **20x to 100x larger** than all other channels.

If you use a single scale factor for an entire weight matrix (**per-tensor quantization**), one outlier row or column stretches the grid across the whole matrix, recreating the exact collapse we saw in our Quick Thought Experiment. Modern LLM quantization defeats outliers by shrinking the **granularity** over which each scale is computed, and by aligning that granularity with how matrix multiplication works:

| Granularity | How Scales Are Assigned | Metadata Overhead (BF16 Scale) | Outlier Protection | Hardware Kernel Friendliness |
|---|---|---|---|---|
| **Per-Tensor** | 1 scale for an entire `4096 × 4096` matrix | Negligible (~0.000001 bits/weight) | Poor — one outlier ruins 16.7 million weights | Very fast (single scalar multiply after matmul) |
| **Per-Channel** | 1 scale per output row (`4096` scales) | Tiny (`16 / 4096 ≈ 0.004` bits/weight) | Good for weight rows; still exposed to input-channel spikes | Fast — scale multiplies the output vector post-matmul |
| **Per-Group (`g = 128`)** | 1 scale per 128 contiguous input weights along a row | Low (`0.125` bits/weight) | Strong — isolates input-dimension outliers locally | Standard for W4A16; dequantizes inside inner tile loop |
| **Super-Block (`K-quants`)** | Nested scales: 8-bit/6-bit sub-block scales inside a 256-weight super-block | Ultra-low (`~0.08–0.20` bits/weight even at `g = 32`) | Very strong at 3–5 bits | Optimized for CPU SIMD and Apple Metal (llama.cpp) |

### Weight-Only (W4A16) vs Weight-and-Activation (W8A8 / FP8)

There is a crucial systems distinction between compressing **only the weights** versus compressing **both weights and activations**:

1. **Weight-Only Quantization (e.g., W4A16)**: Weights sit in HBM as 4-bit integers, stream into GPU registers at 4x lower bandwidth cost, dequantize on the fly to BF16/FP16 inside SRAM, and multiply against 16-bit activations using 16-bit Tensor Cores. Because small decode batches (`batch = 1` to `16`) starve Tensor Cores waiting for HBM bytes, W4A16 gives massive speedups for low-concurrency serving and local devices. However, during huge prefills or high-concurrency batches (`batch = 64+`), the GPU becomes **compute-bound**: 16-bit Tensor Cores do the exact same FLOPs plus extra dequantization arithmetic, so W4A16 can actually run *slower* than native 16-bit or 8-bit compute!
2. **Weight-and-Activation Quantization (W8A8 INT8 or FP8)**: Both weights and incoming activations are 8-bit, unlocking **8-bit Tensor Cores** that execute twice the raw matrix TFLOP/s of BF16 Tensor Cores! That accelerates *both* compute-bound prefill and bandwidth-bound decode. The catch? Activations change dynamically with every user prompt and contain those 100x outlier channels! Techniques like **SmoothQuant** solve this mathematically by dividing outlier activation channels by a smoothing factor `s` and multiplying the corresponding weight column by `s` offline before serving—migrating variance out of wild activations and onto static weights where per-channel/group scales absorb it cleanly.

---

## 3. How Today's Quantization Techniques Differ

When you choose a quantization scheme for an LLM build today, you are choosing among five dominant engineering designs. Notice how each targets a different hardware regime and failure mode:

| Technique | How It Works | Memory / Compute Tradeoff | When Pros Use It Today | Failure Mode if Misused |
|---|---|---|---|---|
| **FP8 (E4M3)** | 8-bit floating point (1 sign, 4 exponent, 3 mantissa bits) with per-tensor or per-block dynamic/static scales; runs natively on Hopper/Blackwell FP8 Tensor Cores | 2x smaller than BF16; **up to 2x faster compute** in both prefill and high-batch decode | Default datacenter production format on H100/H200/B200 clusters for 8B–405B models | Static per-tensor FP8 scales clip unseen activation spikes to `±448` (E4M3 max) or `NaN`; use dynamic per-token/per-tile scaling |
| **AWQ (INT4 W4A16)** | Inspects calibration activations, identifies the ~1% of weight channels multiplied by huge activations, and scales those salient channels up before 4-bit group rounding | ~3.8x smaller than BF16; fast low-batch decode via fused W4A16 kernels (Marlin) | Serving 30B–70B+ models on fewer GPUs or lower batch sizes where VRAM capacity dominates | At high batch sizes (`64+`), dequantization overhead makes W4A16 slower per FLOP than native FP8 |
| **GPTQ (INT4 W4A16)** | Quantizes weights column-by-column using second-order Hessian curvature from a calibration set, adjusting unquantized weights in the layer to cancel rounding error | ~3.8x smaller than BF16; identical runtime footprint to AWQ when using group-128 | Mature W4A16 compression when you have a clean domain-matched calibration set | Overfits to a narrow or unrepresentative calibration dataset (e.g., quantizing a code/math model using random Wikipedia snippets) |
| **GGUF K-Quants (`Q4_K_M`, `Q5_K_M`)** | Two-level block hierarchy (super-blocks of 256 weights containing quantized sub-block scales) with mixed precision (allocating 5–6 bits to sensitive attention/down_proj tensors) | 3.0x–3.6x compression; zero external calibration required for standard K-quants (or optional importance matrix `imatrix` for ultra-low 2–3 bit quants) | Local inference on Apple Silicon Unified Memory, consumer GPUs, and edge CPUs | Extreme sub-3-bit quants (`Q2_K`) without an importance matrix suffer severe repetition loops and reasoning collapse |
| **QLoRA NF4** ([25](/llm/25-lora-qlora-and-peft)) | Maps normalized weights onto 16 fixed non-uniform quantiles of a standard normal distribution (`NormalFloat4`) with double-quantized block-64 scales | ~3.7x base weight compression, but slow runtime dequantization (built for memory savings, not serving speed) | Fine-tuning large base models with LoRA adapters on 16–48 GB GPUs | Deploying unmerged NF4 + LoRA directly to production users instead of serving FP8, AWQ, or GGUF kernels |

### Why AWQ Outperforms Naive Weight Inspection (Worked Math)

Beginners often assume the "most important" weights to protect during 4-bit compression are the weights with the *largest absolute magnitudes*. AWQ proved the opposite: importance depends on the product of **weight × incoming activation**. Trace a tiny two-weight row `[w_1 = 0.06, w_2 = 0.84]` multiplying a typical activation vector `[x_1 = 40.0, x_2 = 1.0]` (where channel 1 is a massive activation outlier!). The true exact dot product is:

- **Exact BF16 Output**: `(0.06 × 40.0) + (0.84 × 1.0) = 2.40 + 0.84 = 3.24`.

Now compare what happens under **Naive Symmetric INT4** (`codes -7 to +7`) versus **AWQ Salient-Channel Scaling (`α = 4`)**:

| Step | Naive Symmetric INT4 | AWQ Salient Scaling (`scale channel 1 by 4×`) |
|---|---|---|
| **Pre-scaled weights** | `[0.06, 0.84]` | `[0.06 × 4, 0.84] = [0.24, 0.84]` |
| **Compensated activations** | `[40.0, 1.0]` | `[40.0 / 4, 1.0] = [10.0, 1.0]` |
| **Group INT4 step size (`max / 7`)** | `0.84 / 7 = 0.120` | `0.84 / 7 = 0.120` |
| **Rounded INT4 integer codes** | `[round(0.06/0.12), round(0.84/0.12)] = [0, 7]` | `[round(0.24/0.12), round(0.84/0.12)] = [2, 7]` |
| **Reconstructed weights** | `[0.00, 0.84]` (salient weight wiped out!) | `[0.24, 0.84]` (both weights preserved!) |
| **Final layer dot product** | `(0.00 × 40.0) + (0.84 × 1.0) = 0.84` | `(0.24 × 10.0) + (0.84 × 1.0) = 3.24` |
| **Output Error vs BF16 (`3.24`)** | **`2.40` (74% error!)** | **`0.00` (Exact match!)** |

Look at why that worked: scaling channel 1 up by `4×` didn't even increase the group maximum (`0.24` is still smaller than `0.84`!), so channel 2 suffered zero extra rounding error while channel 1 jumped from integer bucket `0` onto bucket `2`. Even better, folding `1/4` into the preceding layer norm means **every channel still runs in uniform 4-bit integer math** at runtime without slow mixed-precision branches!

---

## 4. Compressing the Other Half of VRAM: KV Cache Quantization

Compressing weights from 16 bits to 4 bits shrinks a 70B model to 36.1 GB—leaving ~43 GB free on an 80 GB GPU. Does that mean you can easily serve 32 users at a 16,384-token context window? Let us check the KV cache math from [11 — Multi-Head Attention, Masks, and KV Cache](/llm/11-multi-head-attention-masks-and-kv-cache) and [29 — Inference Systems: KV Cache, Batching, Speculation](/llm/29-inference-systems-kv-batching-speculation)!

Suppose our 70B model uses Grouped-Query Attention (GQA) with `80` layers, `8` KV heads, and head dimension `128`. Each token stores both a Key vector and a Value vector (`2` tensors) per layer:

- **Elements per token across all layers**: `80 layers × 2 (K & V) × 8 heads × 128 dim = 163,840 numbers per token`.
- **In BF16 (2 bytes per number)**: `163,840 × 2 bytes = 327,680 bytes = 320 KB per token`.
- **For 1 user at 16,384 tokens**: `16,384 × 320 KB = 5.0 GB`!
- **For 32 concurrent users at 16,384 tokens**: `32 × 5.0 GB = 160.0 GB` of KV cache—**more than 4x larger than the quantized 70B weights**, instantly crashing our 80 GB GPU!

Quantizing the KV cache from BF16 down to **FP8 or INT8** (`1 byte per number`, or `160 KB per token`) immediately cuts that 5.0 GB per conversation down to **2.5 GB**, doubling maximum concurrency and cutting attention memory bandwidth in half during long-context decode. Pushing further to **INT4 KV cache** drops it to **1.25 GB** per 16k conversation, allowing 30+ concurrent long-context streams alongside 36 GB weights on a single GPU.

### Why Keys Break Before Values

If you quantize Keys and Values naively with the same scheme, long-context retrieval ("needle in a haystack") degrades sharply before short-chat benchmarks notice. Why?
1. **Softmax amplifies Key errors**: Attention scores compute `exp((Q · K) / sqrt(d))`. Small rounding errors in `K` sit inside an exponential function across thousands of competing past tokens, shifting attention mass onto the wrong sentence. Errors in `V` only linearly average after softmax has already chosen where to look.
2. **RoPE creates channel-wise Key outliers**: Low-frequency Rotary Positional Embedding ([12 — Positional Encodings](/llm/12-positional-encodings)) dimensions in Key vectors exhibit strong channel-specific bias across positions, whereas Value vectors vary mostly per token.

Consequently, production engines quantize **Keys per-channel** (or in fine per-token/head FP8 blocks) and **Values per-token**, and many stacks run **FP8 KV cache** as a near-lossless 2x win while reserving INT4 KV cache only when calibrated and verified on 32k+ needle-in-a-haystack retrieval tasks.

### How Architecture + KV Quantization Compound (70B Model, 16 Users × 32,768 Tokens)

Look at how modern attention architectures ([11 — Multi-Head Attention, Masks, and KV Cache](/llm/11-multi-head-attention-masks-and-kv-cache), [22 — Long Context and Efficient Attention](/llm/22-long-context-and-efficient-attention)) combine multiplicatively with KV cache quantization across `524,288` active cached tokens (`16 users × 32k context`, `80` layers):

| Attention & KV Precision Stack | KV Bytes / Token | Total KV VRAM (`16 × 32k` tokens) | Fits Single 80 GB GPU Alongside 36.4 GB INT4 Weights? | Long-Context Quality Profile |
|---|---|---|---|---|
| **Legacy MHA (`64` KV heads) + BF16 KV** | `2,560 KB` | **`1,280.0 GB`** | Impossible (needs 16+ GPUs just for KV!) | Lossless baseline, prohibitive memory |
| **Modern GQA (`8` KV heads) + BF16 KV** | `320 KB` | **`160.0 GB`** | No (exceeds 80 GB by 2.4x) | Lossless baseline |
| **Modern GQA (`8` KV heads) + FP8 KV** | `160 KB` | **`80.0 GB`** | No (`36.4 + 80.0 = 116.4 GB`, fits 2×80 GB or 1×141 GB H200) | Near-lossless (`< 0.2%` retrieval delta) |
| **Modern GQA (`8` KV heads) + Calibrated INT4 KV** | `80 KB` | **`40.0 GB`** | **Yes!** (`36.4 + 40.0 = 76.4 GB` fits 1×80 GB GPU!) | Requires per-channel Key scales & 32k needle eval |
| **Multi-Head Latent Attention (MLA) + FP8 Compressed Latent** | `~36 KB` | **`~18.0 GB`** | **Yes, with 25 GB headroom!** | Near-lossless; latent projection adds slight compute |

---

## 5. What Breaks After Quantization: Why Perplexity Lies

Why did our opening hook warn that validation perplexity can move by just `0.05` while JSON tool-calling collapses by 15 points?

Perplexity averages negative log-likelihood across *every* token in natural prose. On 95% of tokens—words like `"the"`, `"of"`, or obvious completions—the top logit sits far above runner-up tokens (e.g., logit `14.2` vs `8.1`), so shifting logits by `±0.3` from 4-bit rounding changes average log-probability by pennies.

**Fragile decision boundaries**, however, live in the remaining 5% of tokens:
- Choosing whether to emit a closing quote and brace `"}` versus adding another optional JSON field.
- Carrying a digit in multi-step arithmetic (`78 × 49`: picking `"3"` vs `"2"` on the thousands digit).
- Deciding between emitting the End-of-Turn (`EOS`) token versus rambling into a self-contradiction.
- Selecting exact rare identifier tokens in code or multilingual scripts.

When 4-bit rounding nudges a razor-thin logit margin by `0.25`, a single flipped structural token early in generation alters every subsequent conditioning step ([28 — Decoding and Sampling](/llm/28-decoding-and-sampling)). Therefore, **never sign off on a quantized artifact using perplexity alone**:

1. **Audit the exact deployed artifact and kernel**: GGUF `Q4_K_M`, AWQ INT4, GPTQ INT4, and H100 FP8 all produce different numerical trajectories. Evaluate the exact quantized checkpoint inside the exact serving engine you will ship ([31 — Serving, SLOs, and Production Inference](/llm/31-serving-slos-and-production-inference)).
2. **Test fragile slices explicitly**: Run strict schema-validated JSON/tool-call suites, exact-match math/code tests, multilingual slices, and max-context retrieval tests ([32 — Evaluation, Benchmarks, and Contamination](/llm/32-evaluation-benchmarks-and-contamination)).
3. **Protect boundary layers**: Almost all modern quantizers keep **token embeddings, RMSNorm scales, MoE router gates, and the final `lm_head` output projection in BF16/FP16**. Those layers make up a small fraction of total parameters (especially in 30B–70B+ models) yet disproportionately control rare token logits and expert routing stability!

---

## 6. Choosing Your Production Compression Blueprint

When designing an end-to-end deployment, match your quantization format directly to your hardware memory ceiling, Tensor Core capabilities, and expected batch concurrency:

| Deployment Target | Hardware Profile | Recommended Weight Format | Recommended KV Cache Format | Why This Pairing Wins |
|---|---|---|---|---|
| **High-Throughput Cloud API (8B–70B)** | Hopper / Blackwell GPUs (H100, H200, B200) | **FP8 (`E4M3` dynamic/block)** | **FP8** | Unlocks 2x native 8-bit Tensor Core TFLOP/s for both heavy prefill and large-batch decode with virtually zero quality drop |
| **VRAM-Constrained Cloud API (70B on 1 GPU)** | Single 80 GB A100 or H100 | **AWQ or GPTQ INT4 (`g = 128`, Marlin kernel)** | **FP8 or INT8** | Shrinks 140 GB weights to ~36.4 GB so 1 GPU holds weights + 40 GB of concurrent KV cache without tensor-parallel cross-GPU overhead |
| **Giant Frontier MoE (200B–670B)** | Multi-GPU / Multi-Node NVLink Cluster | **FP8 experts + BF16 routers & norms** (or INT4 experts for single-node fit) | **FP8** (or MLA compressed cache) | Keeps sensitive router gates exact in BF16 ([21](/llm/21-mixture-of-experts)) while halving all-to-all/memory cost across hundreds of routed experts |
| **Local Workstation / Laptop (3B–32B)** | Apple Silicon Unified Memory or 16–24 GB Consumer GPU | **GGUF `Q4_K_M` or `Q5_K_M`** (`Q6_K` for `≤ 3B` models) | **FP16 or `Q8_0`** | Mixed-precision super-blocks maximize token/s over unified CPU/GPU memory bandwidth without needing datacenter FP8 hardware |
| **Adapter Fine-Tuning Rig** | Single 16–48 GB GPU | **QLoRA `NF4` base + BF16 LoRA adapters** ([25](/llm/25-lora-qlora-and-peft)) | **N/A (Training activations in BF16)** | Maximizes training memory savings; merge to BF16 after training and re-export to FP8, AWQ, or GGUF for fast serving |

---

## 💡 Tips & Tricks

- **Architecture Choice**: On Hopper/Blackwell GPUs (H100/H200/B200), default to **FP8 (W8A8 + FP8 KV cache)** first—it delivers near-BF16 accuracy while accelerating *both* compute-bound prefill and bandwidth-bound decode. Drop to **AWQ INT4 (W4A16)** only when VRAM capacity forces a large model onto fewer GPUs or concurrency is low.
- **VRAM Math**: Always budget **4.15 to 4.5 bits per parameter** (not 4.0!) for INT4 group quantization to account for group scales, zero-points, and unquantized BF16 norms, embeddings, and `lm_head` tensors.
- **Calibration Hygiene**: Calibrate GPTQ, AWQ, or static FP8 scales on 128–512 diverse prompts drawn from your **actual target distribution** (chat templates, tool schemas, code, target languages)—never on raw English Wikipedia if you serve a multilingual coding agent.
- **MoE Quantization**: In Mixture-of-Experts models ([21 — Mixture of Experts](/llm/21-mixture-of-experts)), **never quantize the router gate weights below BF16/FP32**. Router matrices are tiny, and rounding noise flips top-k expert assignments, compounding error across layers.
- **LoRA + Quantization Order**: If you trained a LoRA adapter ([25 — LoRA, QLoRA, and PEFT](/llm/25-lora-qlora-and-peft)) and want maximum serving speed, upcast/merge the adapter into the **16-bit base weights first**, and then run AWQ/FP8 quantization on the merged BF16 model—never merge a LoRA adapter directly into lossy 4-bit integer blocks without re-calibrating.
- **Serving Kernel Alignment**: Weight-only INT4 is only fast if paired with an optimized fused kernel (such as Marlin or TensorRT-LLM W4A16). An unoptimized fallback kernel that unpacks INT4 to FP16 in global HBM memory before calling a standard matmul will run *slower* than unquantized BF16!

---

## ⚠️ Edge Cases & Gotchas

- **Small Models Degrade Faster Than Giant Models**: Compressing a 70B model to INT4 typically loses `< 1%` on reasoning benchmarks because massive models carry high representation redundancy. Compressing a tightly packed overtrained 1B–3B model (trained on 10T+ tokens!) to INT4 causes a sharp intelligence cliff because every parameter channel is saturated with dense information—prefer FP8 or `Q6_K`/`INT8` for sub-4B models.
- **Calibration Set Leakage**: Including benchmark test questions inside your GPTQ or AWQ calibration sample tunes the layer-wise rounding compensation directly toward test activations, artificially inflating benchmark scores ([32 — Evaluation, Benchmarks, and Contamination](/llm/32-evaluation-benchmarks-and-contamination)). Treat calibration data with the same split discipline as training data.
- **FP8 Static Scale Saturation (`E4M3` Max = 448)**: Unlike BF16 (which reaches `3.4 × 10^38`), `FP8 E4M3` tops out at **448**. If a long prompt triggers an unseen activation spike of `900` under a static per-tensor scale calibrated on short prompts, values saturate or turn into `NaN`, corrupting every subsequent token in the sequence. Dynamic per-token or per-block FP8 scaling prevents this.
- **KV Cache Quantization Drift at 64k+ Context**: A 4-bit KV cache that scores identically to BF16 on 2,000-token chat prompts can fail dramatically on 64,000-token multi-hop document extraction because attention softmax noise accumulates across tens of thousands of quantized keys. Always validate KV quantization at the maximum advertised `max_model_len`.
- **Nibble Packing & Scale Axis Mismatches**: When converting checkpoints across frameworks (e.g., Hugging Face AWQ to TensorRT-LLM or GGUF), two 4-bit integers share a single byte (`low nibble` vs `high nibble`), and per-channel scales must align with the exact input/output transpose axis. A mismatch loads without crashing and produces gibberish or subtle accuracy loss—always run a deterministic greedy smoke test on 10 prompts after format conversion.
- **EOS Amnesia Under Aggressive Compression**: Heavy 2-bit or 3-bit quantization sometimes depresses the `EOS` / `<|eot_id|>` logit relative to common punctuation tokens, causing a formerly well-behaved chat model to ramble endlessly until hitting `max_tokens`. Keeping `lm_head` at higher precision (`Q6_K`, `INT8`, or `BF16`) cures it immediately.

---

## 🧠 Quick Quiz

Your team serves an 8B tool-calling agent on a single H100 (80 GB) GPU. Hoping to maximize speed, an engineer switches the model from **FP8 (W8A8)** to **INT4 AWQ (W4A16, calibrated on 128 English news articles)**. In a single-user laptop test (`batch = 1`), token generation speeds up by 1.6x and English prose perplexity looks great (`6.41` vs `6.36`). Yet when deployed to production under **96 concurrent requests** emitting strict nested JSON tool calls, two alarms fire:
1. Total cluster token throughput (tokens/sec) is **25% lower** than the FP8 deployment!
2. Valid JSON schema pass rate drops from **98.4% to 84.1%**.

Explain the exact hardware and mathematical mechanism behind *both* failures, and how you would fix them.

<details>
<summary>Answer</summary>

1. **Why throughput dropped at batch size 96**: AWQ INT4 (`W4A16`) is **weight-only** quantization—it cuts HBM weight memory traffic in half compared to FP8, which wins at `batch = 1` where the GPU is strictly **memory-bandwidth-bound**. However, at `batch = 96` (plus interleaved prompt prefills), arithmetic intensity rises past the GPU's ridge point and execution becomes **compute-bound**. In `W4A16`, weights must be unpacked and dequantized into 16-bit registers to run on **16-bit Tensor Cores**, whereas `FP8 (W8A8)` executes directly on **H100 8-bit FP8 Tensor Cores**, which have **2x the peak compute TFLOP/s** of 16-bit Tensor Cores and zero dequantization tax!
2. **Why JSON schema validity plunged despite tiny perplexity change**: An 8B dense model has far less parameter redundancy than a 70B model, and calibrating AWQ on **English news articles** completely missed the activation salience channels triggered by JSON syntax (`{`, `"`, `:`, nested brackets, tool parameter tokens). Perplexity averaged over easy prose tokens masked logit margin flips on rare structural JSON delimiters.
3. **The Fix**: On an H100 with 80 GB VRAM serving an 8B model at high concurrency (where weights take only ~8 GB in FP8 anyway!), **switch back to dynamic-scaled FP8 (`W8A8`) with FP8 KV cache** to unlock 2x Tensor Core compute and preserve near-BF16 structural accuracy. If INT4 must ever be used on smaller GPUs, calibrate on actual multi-turn JSON tool-call transcripts and keep `lm_head` and norms in BF16.

</details>

---

## Where This Fits Next

### Key Takeaways to Carry Forward

- **Quantization accelerates bandwidth-bound decode** because hauling 4-bit or 8-bit weights across HBM cuts memory traffic by 2x to 3.8x—not merely disk footprint.
- **Outlier channels destroy coarse grids**: per-group scaling (`g = 128`), SmoothQuant activation migration, and AWQ salient-channel protection prevent 1% of giant activations from wiping out 99% of normal weights.
- **Match precision to hardware regime**: `FP8 (W8A8)` wins high-concurrency prefill and decode on Hopper/Blackwell Tensor Cores; `AWQ/GPTQ (W4A16)` wins VRAM-constrained GPU deployments; `GGUF K-quants` win unified-memory local hardware.
- **KV cache quantization (`FP8` / calibrated `INT4`)** is mandatory for high-concurrency long context, and Keys require finer protection than Values because attention softmax exponentiates Key errors.
- **Perplexity hides structural regressions**: always re-evaluate the exact deployed quantized checkpoint on strict JSON/tool schemas, math/code verifiers, and max-context retrieval.

Now that your model fits cleanly inside VRAM and streams compressed weights efficiently over HBM, the next engineering challenge is orchestrating thousands of concurrent user streams without breaking latency promises. Continue to [31 — Serving, SLOs, and Production Inference](/llm/31-serving-slos-and-production-inference), or return to the [LLM Course Map](/llm).
