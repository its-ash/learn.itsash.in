---
title: "30 — Quantization and Compression"
description: "Absmax and zero-point, per-tensor vs per-channel, INT8, INT4 GPTQ/AWQ, FP8, GGUF, KV quant, outliers, and eval after quant."
section: "Inference"
tags: ["quantization", "int8", "int4", "fp8", "gguf", "compression"]
---

# 30 — Quantization and Compression

You convert a 7B bf16 checkpoint to INT4 so it fits a 24 GB card with room for KV cache. Perplexity barely moves. The JSON tool-call eval drops 12 points. Quantization changed the logits enough to flip rare format tokens. You re-run the product eval, find an outlier channel in `down_proj`, and switch from per-tensor INT4 to a scheme that protects that channel.

**Practice goal** · Quantize a vector with absmax INT8, dequantize it, and show that one outlier inflates error on the small values.

::request-flow{steps="Weight block/Scale/Integer codes/Kernel output" actions="Calibrate,Round,Compute" notes="Inspect the range of a group of weights. A single outlier can dominate the whole group.|Choose a scale mapping real values into the usable integer range. Handle an all-zero block explicitly.|Divide by the scale, round and clip. Smaller groups can reduce error while adding scale metadata.|A compatible kernel uses the codes and scales to compute outputs. Compare quality and latency on the actual device."}
::

## Quick prediction

What happens here, and why?

::code-wrapper{language="python"}
```python
import torch
w = torch.tensor([0.1, -0.2, 0.15, 8.0])
scale = w.abs().max() / 127
q = torch.round(w / scale).clamp(-128, 127)
print(scale.item() > 0.06)
print(int(q[-1]))
```
::

<details>
<summary>Check your reasoning</summary>

Prints True, then 127. Absmax scale is `8/127 ≈ 0.063`. The outlier maps to the extreme code. Small weights share that coarse scale, so their reconstruction error grows.

</details>

<details>
<summary>Compare your solution</summary>

::code-wrapper{language="python"}
```python
import torch

def absmax_int8(w):
    scale = w.abs().max().clamp_min(1e-8) / 127
    q = torch.round(w / scale).clamp(-127, 127)
    return q, scale

def dequant(q, scale):
    return q * scale

w = torch.tensor([0.10, -0.20, 0.15, 0.12])
w_out = torch.tensor([0.10, -0.20, 0.15, 8.00])
for name, t in [("clean", w), ("outlier", w_out)]:
    q, s = absmax_int8(t)
    err = (dequant(q, s) - t).abs()[:3].mean()
    print(name, round(err.item(), 4))
```
::

The clean vector reconstructs small values closely. The outlier vector uses a much larger scale, so the first three values pick up more error. That is the outlier-channel problem in one dimension.

</details>

## Absmax and Zero-Point

Uniform quantization maps floats to integers with a scale and optional zero-point.

**Symmetric absmax** (zero-point 0):

`scale = max(|w|) / qmax`, `q = clip(round(w / scale), qmin, qmax)`, `ŵ = q · scale`

**Asymmetric zero-point** maps `[min, max]` onto `[qmin, qmax]`:

`scale = (max - min) / (qmax - qmin)`, `zp = round(qmin - min / scale)`

::code-wrapper{language="python"}
```python
import torch

def asym_quant(w, qmin=0, qmax=255):
    lo, hi = w.min(), w.max()
    scale = (hi - lo).clamp_min(1e-8) / (qmax - qmin)
    zp = torch.round(qmin - lo / scale).clamp(qmin, qmax)
    q = torch.round(w / scale + zp).clamp(qmin, qmax)
    return q, scale, zp

def asym_dequant(q, scale, zp):
    return (q - zp) * scale

w = torch.tensor([0.0, 0.5, 1.0, 1.5])  # all non-negative — asymmetric uses the range
q, s, zp = asym_quant(w)
print(asym_dequant(q, s, zp).tolist())
```
::

Activations after ReLU/SiLU are often one-sided; zero-point helps. Weights are roughly symmetric around zero; absmax is the usual default.

**Tricky**: `round` ties and `clamp` bounds must match the kernel. INT8 often uses `[-127, 127]` so that `-128` stays unused and negation is safe.

## Per-Tensor vs Per-Channel

**Per-tensor**: one scale for the whole matrix. Cheap, and one outlier sets the scale for every entry.

**Per-channel**: one scale per output channel (row or column, depending on layout). Outliers stay local.

**Per-group**: one scale per group of `g` weights along a row (GPTQ/AWQ often use `g = 128`). Finer than per-channel, more scale storage.

::code-wrapper{language="python"}
```python
import torch

def per_channel_absmax(W):
    # W: (out, in) — scale per output row
    scale = W.abs().amax(dim=1, keepdim=True).clamp_min(1e-8) / 127
    q = torch.round(W / scale).clamp(-127, 127)
    return q, scale

W = torch.tensor([
    [0.1, -0.2, 0.05],
    [3.0, -4.0, 2.5],  # large channel
])
q, s = per_channel_absmax(W)
print(s.squeeze().tolist())
print((q * s - W).abs().mean().item() < 0.02)
```
::

Per-tensor on this matrix would scale both rows by the large channel and wreck the first row. Always state the axis when you say "per-channel."

## INT8

INT8 weight-only quantization stores `W` as int8 plus scales and dequantizes before or inside the matmul. INT8 activations (W8A8) also quantize the activation tensor, which needs calibration or dynamic per-token scales because activation ranges move with the input.

::code-wrapper{language="python"}
```python
import torch

def int8_linear(x, W, scale_w):
    # weight-only: dequant W, then matmul in fp32 for the toy
    W_hat = W.to(torch.float32) * scale_w
    return x @ W_hat.T

torch.manual_seed(0)
W = torch.randn(4, 8)
scale = W.abs().amax() / 127
W_q = torch.round(W / scale).clamp(-127, 127)
x = torch.randn(2, 8)
y_q = int8_linear(x, W_q, scale)
y = x @ W.T
print(round((y_q - y).abs().mean().item(), 4))
```
::

SmoothQuant and similar methods migrate activation outliers into weights so W8A8 becomes feasible. For LLM decode, weight-only INT8 already cuts weight traffic in half versus fp16, which helps the bandwidth-bound decode path in [29 — Inference Systems: KV Cache, Batching, Speculation](/llm/29-inference-systems-kv-batching-speculation).

## INT4: GPTQ and AWQ Intuition

INT4 has 16 codes. Naive absmax INT4 is usually too crude for LLM weights. Two widely used post-training methods:

**GPTQ** quantizes weights layer by layer, using a calibration set and an approximate Hessian (from activations) to decide rounding. When it rounds one weight, it updates the remaining weights in the layer to compensate the output error. Group size and a small calibration set matter.

**AWQ** (Activation-aware Weight Quantization) observes that a few weight channels aligned with large activations matter more. It scales those channels up before quantization (and scales activations down equivalently) so the important weights get more of the INT4 grid.

::code-wrapper{language="python"}
```python
import torch

def int4_absmax(w):
    scale = w.abs().max().clamp_min(1e-8) / 7
    q = torch.round(w / scale).clamp(-8, 7)
    return q * scale, scale

w = torch.tensor([0.05, 0.90])  # 0.05 is salient but small vs the max
recon, scale = int4_absmax(w)
print(round(scale.item(), 4), [round(x, 3) for x in recon.tolist()])

# AWQ-style: scale the salient weight up, quantize, then undo the scale
salient = w.clone()
salient[0] *= 4
recon_s = int4_absmax(salient)[0][0] / 4
print(round((recon_s - w[0]).abs().item(), 4) < round((recon[0] - w[0]).abs().item(), 4))
```
::

The toy scale-up is not full AWQ; it shows the idea: change the grid so important values land closer to representable codes.

QLoRA NF4 from [25 — LoRA, QLoRA, and PEFT](/llm/25-lora-qlora-and-peft) is a training-time 4-bit base. GPTQ/AWQ are usually serve-time compression of an already trained model.

## FP8

FP8 stores floats with a small exponent and mantissa. Two common layouts:

- **E4M3**: more mantissa, smaller range — typical for weights and forward activations.
- **E5M2**: more exponent, less mantissa — typical for gradients.

Unlike INT4, FP8 keeps floating-point scaling. Per-tensor scales still help because the exponent range is limited. Hopper-class GPUs run FP8 tensor cores; the win is throughput and memory, not only disk size.

::code-wrapper{language="python"}
```python
import torch

x = torch.tensor([0.1, 1.0, 10.0, 100.0], dtype=torch.float32)
# Simulate coarse E4M3-like rounding with torch.float8 if available
if hasattr(torch, "float8_e4m3fn"):
    y = x.to(torch.float8_e4m3fn).to(torch.float32)
    print([round(v, 3) for v in y.tolist()])
else:
    print("float8 dtype not in this build")
print(torch.finfo(torch.float16).max > 100)
```
::

**Tricky**: FP8 overflow saturates or becomes NaN depending on the kernel. Calibration scales that worked for INT8 are not automatically valid for FP8.

## GGUF for Local Inference

GGUF is a file format used by llama.cpp and related local runtimes. It packs tensors, tokenizer metadata, and architecture hyperparameters in one file. Quant types (`Q4_K_M`, `Q5_K_S`, `Q8_0`, …) are block schemes with per-block scales, not a single INT4 absmax.

::code-wrapper{language="python"}
```python
# GGUF is a container. This toy only shows block scales, not the real format.
import torch

def block_q4(w, block=4):
    out = []
    for i in range(0, w.numel(), block):
        chunk = w[i:i + block]
        scale = chunk.abs().max().clamp_min(1e-8) / 7
        q = torch.round(chunk / scale).clamp(-8, 7)
        out.append((q, scale))
    return out

w = torch.tensor([0.1, -0.2, 0.0, 0.15, 3.0, -2.5, 2.8, -3.1])
blocks = block_q4(w)
print(len(blocks), round(blocks[0][1].item(), 4), round(blocks[1][1].item(), 4))
```
::

Local GGUF inference is convenient. It is still a different numeric path from your GPU bf16 server. Eval the GGUF file you ship, with the sampler you ship ([28 — Decoding and Sampling](/llm/28-decoding-and-sampling)).

## KV Cache Quantization

Weights are not the only memory. KV cache grows with batch and context (chapter 29). INT8 or FP8 KV cuts that term. Keys are often more sensitive than values; some stacks keep K in a higher precision than V.

::code-wrapper{language="python"}
```python
def kv_bytes(batch, layers, kv_heads, head_dim, seq, bytes_per):
    return batch * layers * 2 * kv_heads * head_dim * seq * bytes_per

fp16 = kv_bytes(4, 32, 8, 128, 8192, 2)
int8 = kv_bytes(4, 32, 8, 128, 8192, 1)
print(fp16 // (1024 ** 2), int8 // (1024 ** 2))
```
::

KV quant error accumulates across decode steps because every new query attends to quantized past keys. Long-context eval is mandatory. Per-channel or per-token scales on K/V beat one scale for the whole cache.

## Always Re-Eval After Quant

A small perplexity change can hide a large task change. After any quant or format conversion:

- Run the same held-out task suite as bf16 ([32 — Evaluation, Benchmarks, and Contamination](/llm/32-evaluation-benchmarks-and-contamination)).
- Check format-sensitive slices: JSON, code, tool calls, EOS.
- Compare greedy generations on a fixed prompt list.
- Measure latency and memory; a slower INT4 kernel can lose the point of quant.
- If you merged LoRA then quantized, eval that exact artifact, not the bf16 adapter.

::code-wrapper{language="python"}
```python
def flipped(a, b):
    return sum(x != y for x, y in zip(a, b))

bf16_tokens = [12, 44, 9, 2]
int4_tokens = [12, 44, 7, 2]
print(flipped(bf16_tokens, int4_tokens))
```
::

One flipped token early in a completion changes every later token. Token-level agreement is a useful smoke test, not a full eval.

## Outlier Channels

LLM activations and some weight rows have channels with huge magnitude. A single outlier forces a large absmax scale. Symptoms: INT8/INT4 quality collapse on one layer, especially `down_proj` or residual-adjacent projections.

::code-wrapper{language="python"}
```python
import torch

W = torch.randn(8, 16) * 0.02
W[3] *= 40  # outlier output channel
per_tensor = W.abs().max() / 127
per_chan = W.abs().amax(dim=1) / 127
print(per_tensor.item() / per_chan.median().item() > 10)
```
::

Mitigations: per-channel or per-group scales, AWQ-style protection, SmoothQuant migration, keeping outlier layers in fp16 (mixed precision quant), or clipping with a calibrated percentile instead of true max (risky — measure).

Training-time issues (loss spikes, residual scale) are a different chapter. Here the issue is numeric range at compress time.

## Tips & Tricks

- Record scheme, group size, calibration set, and dtype of scales in the model card.
- Calibrate on data that looks like serve traffic, not on random tokens.
- Keep embeddings and the LM head in higher precision if format tokens flip.
- Dequantize in fp32 for reference checks; serve kernels may accumulate in fp16/fp32.
- After GPTQ/AWQ, run a merge-and-quant order experiment if you also use LoRA: merge then quant, or quant then adapter — they are not the same.
- GGUF `Q4_K_M` is not interchangeable with GPTQ INT4. Different grids, different eval.
- KV INT8 needs its own quality pass at the max context you advertise.

## Edge Cases & Gotchas

- **Zero tensor** — absmax scale is 0. Clamp the scale to a tiny epsilon.
- **Wrong axis** — per-channel on `dim=0` vs `dim=1` silently uses the wrong scale vector at load.
- **Packed INT4** — two values per byte. A nibble-order bug looks like random weights.
- **Calibration leak** — calibrating on the eval set inflates scores. Treat calibration like training data.
- **Tokenizer in GGUF** — a mismatched vocab makes "quant quality" look like garbage text.
- **FP8 vs INT8 memory** — both are 1 byte per value; kernel support decides speed.
- **Dynamic activation quant** — per-token scales add overhead; include them in latency tests.
- **Stochastic rounding** — useful in training; serve-time quant is usually deterministic round-to-nearest.

## Quick Quiz

What does each line print?

::code-wrapper{language="python"}
```python
import torch
w = torch.tensor([-2.0, 0.0, 2.0])
scale = w.abs().max() / 127
print(round(scale.item(), 5))
print(int(torch.round(w[0] / scale)))
W = torch.tensor([[1.0, 1.0], [10.0, 10.0]])
print(W.abs().amax().item(), W.abs().amax(dim=1).tolist())
print(2 * 1)  # bytes per fp16 vs int8 value ratio
```
::

<details>
<summary>Answer</summary>

::code-wrapper{language="python"}
```python
print(0.01575)
print(-127)
print(10.0, [1.0, 10.0])
print(2)
```
::

1. Absmax scale is `2/127 ≈ 0.01575`.
2. `-2 / scale` rounds to `-127`.
3. Per-tensor max is 10; per-channel maxima are 1 and 10.
4. fp16 uses twice the bytes of INT8 per value.

</details>

## Key Takeaways

- Quantization stores a scale (and maybe a zero-point) plus low-bit codes. Dequant reconstructs an approximation.
- Per-tensor scales let one outlier set the grid for everyone. Per-channel and per-group scales localize the damage.
- INT8 is the conservative cut. INT4 needs GPTQ, AWQ, or a block format such as GGUF K-quants.
- FP8 keeps a float grid and needs hardware support plus sane scales.
- KV cache quant saves context memory and needs long-context eval.
- Outlier channels are the usual quality cliff. Always re-eval the artifact you ship.
- Next: production SLOs in [31 — Serving, SLOs, and Production Inference](/llm/31-serving-slos-and-production-inference). Course map: [LLM from Scratch](/llm).
