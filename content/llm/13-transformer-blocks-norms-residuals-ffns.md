---
title: "13 — Transformer Blocks: Norms, Residuals, FFNs"
description: "Pre-LN vs Post-LN, LayerNorm vs RMSNorm, residual streams, FFN expansion, GELU vs SwiGLU, dropout placement, and fused kernels."
section: "Transformers"
tags: ["transformer", "layernorm", "rmsnorm", "residual", "ffn", "swiglu"]
---

# 13 — Transformer Blocks: Norms, Residuals, FFNs

You copy a working attention module into a 12-layer decoder. The first step looks fine. By step 200 the residual stream at layer 11 has values in the hundreds, softmax saturates, and the loss jumps. The attention math is correct. The block around it is not: norm placement, residual addition, and the feed-forward network decide whether those 12 layers stay trainable.

**Practice goal** · Build a Pre-LN block with RMSNorm and a SwiGLU FFN, then print the residual-stream RMS after attention and after the FFN.

::request-flow{steps="Residual stream/Pre-normalization/Branch output/Residual sum" actions="Normalize,Transform,Add" notes="Keep a copy of the incoming hidden vector x. It will bypass the transformation.|Normalize the branch input across features. The untouched residual still carries the original scale.|Apply attention or a feed-forward network. The branch must return to the original width before addition.|Add the update to x. When the branch outputs zero the block preserves x exactly. Repeat for the next sublayer."}
::

## Quick prediction

A tensor `x` of shape `(2, 4, 8)` enters this block. What is the shape of `y`, and which path carries the original `x` unchanged?

::code-wrapper{language="python"}
```python
import torch
import torch.nn as nn

x = torch.randn(2, 4, 8)
ln = nn.LayerNorm(8)
ffn = nn.Sequential(nn.Linear(8, 32), nn.GELU(), nn.Linear(32, 8))
y = x + ffn(ln(x))
print(y.shape)
print(torch.allclose(y - ffn(ln(x)), x))
```
::

<details>
<summary>Check your reasoning</summary>

`y` has shape `(2, 4, 8)`. The identity path is the residual add: `y - ffn(ln(x))` recovers `x` up to floating-point noise. LayerNorm and the FFN sit on the branch, not on the skip.

</details>

<details>
<summary>Compare your solution</summary>

::code-wrapper{language="python"}
```python
import torch
import torch.nn as nn

x = torch.randn(2, 4, 8)
ln = nn.LayerNorm(8)
ffn = nn.Sequential(nn.Linear(8, 32), nn.GELU(), nn.Linear(32, 8))
branch = ffn(ln(x))
y = x + branch
print(tuple(y.shape))                 # (2, 4, 8)
print((y - branch - x).abs().max())   # ~0, residual identity
```
::

If you had written `y = ln(x + ffn(x))`, the skip would pass through LayerNorm. That is Post-LN. The identity check would fail.

</details>

## The Residual Stream

A decoder stack does not replace the hidden state at each layer. It **adds** a correction. Call the tensor that travels from embeddings to the LM head the **residual stream**. Each sublayer reads a copy of that stream, computes a delta, and writes the delta back with addition.

::code-wrapper{language="python"}
```python
import torch

torch.manual_seed(0)
x = torch.randn(1, 3, 4)          # (B, T, C) residual stream
delta_attn = 0.1 * torch.randn_like(x)
delta_ffn = 0.1 * torch.randn_like(x)

x = x + delta_attn                # attention writes into the stream
x = x + delta_ffn                 # FFN writes into the same stream
print(x.shape)                    # (1, 3, 4) — width never changes
```
::

Width stays `C` because every write is an add of a `(B, T, C)` tensor. If a sublayer changed the last dimension, you could not add. That is why attention output projections and FFN down-projections both return to `n_embd`.

The skip is also the gradient highway. During backprop, `dL/dx` at a residual add splits into the skip gradient and the branch gradient. Deep stacks stay trainable because the skip can carry gradient even when a branch is poorly conditioned. See [10 — The Transformer Architecture](/llm/10-the-transformer-architecture) for the full encoder-decoder picture; this chapter is the block interior.

## Pre-LN vs Post-LN

The original Transformer used **Post-LN**: `x = LayerNorm(x + Sublayer(x))`. Most GPT-style models use **Pre-LN**: `x = x + Sublayer(LayerNorm(x))`.

::code-wrapper{language="python"}
```python
import torch
import torch.nn as nn

class PostLN(nn.Module):
    def __init__(self, c):
        super().__init__()
        self.ln = nn.LayerNorm(c)
        self.ff = nn.Linear(c, c)

    def forward(self, x):
        return self.ln(x + self.ff(x))   # norm AFTER the add

class PreLN(nn.Module):
    def __init__(self, c):
        super().__init__()
        self.ln = nn.LayerNorm(c)
        self.ff = nn.Linear(c, c)

    def forward(self, x):
        return x + self.ff(self.ln(x))   # norm BEFORE the branch
```
::

Post-LN normalizes the stream after every add. Early in training the residual path is rescaled at every layer, so deep Post-LN models often need warmup and careful init. Pre-LN leaves the residual stream unnormalized between blocks. A final LayerNorm (or RMSNorm) before the LM head still stabilizes the logits.

::code-wrapper{language="python"}
```python
import torch
import torch.nn as nn

torch.manual_seed(0)
x = torch.randn(2, 5, 16)
pre = PreLN(16)
post = PostLN(16)

h_pre, h_post = x, x
for _ in range(8):
    h_pre = pre(h_pre)
    h_post = post(h_post)

print(h_pre.std().item())    # stream can grow with depth
print(h_post.std().item())   # last LayerNorm forces unit-ish scale
```
::

Pre-LN streams often grow with depth because each block adds a branch. That growth is expected. You still apply a final norm. Do not "fix" growth by inserting Post-LN into a Pre-LN recipe without retuning init and warmup. Residual scaling for deep Pre-LN stacks is covered in [17 — Initialization and Residual Scaling](/llm/17-initialization-and-residual-scaling).

A full Pre-LN decoder block is two residual writes:

::code-wrapper{language="python"}
```python
def block_forward(x, ln1, attn, ln2, ffn):
    x = x + attn(ln1(x))   # attention residual
    x = x + ffn(ln2(x))    # FFN residual
    return x
```
::

Each sublayer has its own norm. Sharing one LayerNorm across attention and FFN couples two different input distributions.

## LayerNorm vs RMSNorm

**LayerNorm** centers and scales each token vector independently:

::code-wrapper{language="python"}
```python
import torch

def layer_norm(x, weight, bias, eps=1e-5):
    # x: (..., C) — normalize over the last dim only
    mean = x.mean(dim=-1, keepdim=True)
    var = x.var(dim=-1, keepdim=True, unbiased=False)
    xhat = (x - mean) / torch.sqrt(var + eps)
    return xhat * weight + bias
```
::

**RMSNorm** drops the mean subtraction and the bias. It only rescales by the root-mean-square:

::code-wrapper{language="python"}
```python
import torch

def rms_norm(x, weight, eps=1e-6):
    # x: (..., C)
    rms = torch.sqrt(x.pow(2).mean(dim=-1, keepdim=True) + eps)
    return (x / rms) * weight
```
::

::code-wrapper{language="python"}
```python
import torch
import torch.nn as nn

x = torch.tensor([[[1.0, 2.0, 3.0, 4.0]]])   # (1, 1, 4)
ln = nn.LayerNorm(4, elementwise_affine=False)
print(ln(x))
# mean ~0, variance ~1

rms = torch.sqrt(x.pow(2).mean(dim=-1, keepdim=True) + 1e-6)
print(x / rms)
# not zero-mean; length is ~1
```
::

LayerNorm is invariant to a shift of all channels. RMSNorm is not. In practice many decoder LLMs use RMSNorm because the extra mean and bias add little quality and cost extra memory traffic. Match the checkpoint: loading LayerNorm weights into an RMSNorm module (or the reverse) silently changes the function.

`nn.LayerNorm` uses `eps` inside the square root of variance. Some RMSNorm implementations put `eps` under the square root of the mean square; others add `eps` after. Copy the formula from the model you claim to reproduce.

## The FFN: Expansion, GELU, SwiGLU

Attention mixes tokens. The **feed-forward network** (FFN, also called MLP) transforms each token independently. The classic GPT FFN expands by 4, applies a nonlinearity, then projects back:

::code-wrapper{language="python"}
```python
import torch.nn as nn

class GELUFFN(nn.Module):
    def __init__(self, c, expansion=4):
        super().__init__()
        hidden = expansion * c
        self.fc = nn.Linear(c, hidden)     # (C) -> (4C)
        self.proj = nn.Linear(hidden, c)   # (4C) -> (C)
        self.act = nn.GELU()

    def forward(self, x):
        # x: (B, T, C) — Linear applies to the last dim
        return self.proj(self.act(self.fc(x)))
```
::

GELU is smooth and unbounded above. ReLU is cheaper and zeros half the units; older models used it. For new GPT-style code, GELU or SwiGLU is the usual choice.

**SwiGLU** replaces the single expansion with a gated product. One projection produces a gate, another produces a value, SiLU (swish) activates the gate, and the product is projected down:

::code-wrapper{language="python"}
```python
import torch
import torch.nn as nn
import torch.nn.functional as F

class SwiGLU(nn.Module):
    def __init__(self, c, hidden):
        super().__init__()
        self.w_gate = nn.Linear(c, hidden, bias=False)
        self.w_up = nn.Linear(c, hidden, bias=False)
        self.w_down = nn.Linear(hidden, c, bias=False)

    def forward(self, x):
        # x: (B, T, C)
        return self.w_down(F.silu(self.w_gate(x)) * self.w_up(x))
```
::

A 4× GELU FFN has two matrices: `C×4C` and `4C×C`. SwiGLU has three. To keep parameter count close, set `hidden ≈ (8/3) C` and often round to a multiple of 64 or 256 for kernel efficiency.

::code-wrapper{language="python"}
```python
def swiglu_hidden(c, multiple=64):
    raw = int((8 / 3) * c)
    return multiple * ((raw + multiple - 1) // multiple)

print(swiglu_hidden(768))    # rounded hidden width
print(swiglu_hidden(4096))
```
::

Do not keep `hidden = 4C` when you switch from GELU to SwiGLU unless you intend a larger FFN. Parameter count, activation memory, and FLOPs all jump.

Bias terms are optional. Many modern decoder FFNs omit bias. If you load a checkpoint, match `bias=True/False` exactly.

## Dropout Placement

Dropout is a training-time regularizer. Placement matters because dropping the residual stream is not the same as dropping a branch.

Typical GPT-style sites:

- attention probability dropout, after softmax, before the value mix
- residual dropout on the attention output projection
- residual dropout on the FFN output
- optional embedding dropout after token+position add

::code-wrapper{language="python"}
```python
import torch.nn as nn

class ResidualDropout(nn.Module):
    def __init__(self, p):
        super().__init__()
        self.drop = nn.Dropout(p)

    def forward(self, x, branch):
        # drop the BRANCH, then add to the clean stream
        return x + self.drop(branch)
```
::

Do not write `x = drop(x + branch)`: that zeros parts of the skip path. At inference, `model.eval()` disables dropout. If you forget, sampling becomes noisy in a way that is not temperature. Do not copy a 0.1 dropout rate into a recipe that trained with 0.0 and expect the same loss curve.

## Fused vs Naive Implementations

A naive block is a chain of separate kernels: LayerNorm, QKV matmul, attention, output matmul, residual add, LayerNorm, FFN up, GELU, FFN down, residual add. Each kernel reads and writes the full `(B, T, C)` activation. Memory bandwidth dominates. Fused kernels combine adjacent ops so intermediates stay in registers or shared memory. Common fusions:

- RMSNorm / LayerNorm fused with the following linear
- SwiGLU gate, up, SiLU, and multiply in one kernel
- FlashAttention-style tiled attention (see [11 — Multi-Head Attention, Masks, and KV Cache](/llm/11-multi-head-attention-masks-and-kv-cache))
- residual add fused into the previous epilogue

::code-wrapper{language="python"}
```python
import torch
import torch.nn.functional as F

def naive_swiglu(x, w_gate, w_up, w_down):
    gate = F.silu(x @ w_gate)     # write hidden
    up = x @ w_up                 # write hidden again
    return (gate * up) @ w_down   # read both hiddens

# A fused kernel would compute silu(gate)*up without storing both
# full hidden tensors to HBM. Numerics should match within dtype error.
```
::

Fusion must not change the math you trained. Compare a fused path against the naive path on a fixed batch: max abs error should sit near the dtype tolerance (`~1e-5` in fp32, larger in bf16). If fused attention ignores your causal mask or padding mask, you will train on future tokens. Always test the mask, not only the unmasked output. `torch.compile` can fuse some of the naive chain. It is not a substitute for a correct mask or a correct Pre-LN residual.

## Putting a Block Together

::code-wrapper{language="python"}
```python
import torch
import torch.nn as nn
import torch.nn.functional as F

class RMSNorm(nn.Module):
    def __init__(self, c, eps=1e-6):
        super().__init__()
        self.eps = eps
        self.weight = nn.Parameter(torch.ones(c))

    def forward(self, x):
        rms = torch.sqrt(x.pow(2).mean(-1, keepdim=True) + self.eps)
        return self.weight * (x / rms)

class Block(nn.Module):
    def __init__(self, c, n_head, hidden, dropout=0.0):
        super().__init__()
        self.ln1 = RMSNorm(c)
        self.attn = nn.MultiheadAttention(c, n_head, dropout=dropout, batch_first=True)
        self.ln2 = RMSNorm(c)
        self.ffn = SwiGLU(c, hidden)
        self.drop = nn.Dropout(dropout)

    def forward(self, x, attn_mask):
        # x: (B, T, C)
        h = self.ln1(x)
        a, _ = self.attn(h, h, h, attn_mask=attn_mask, need_weights=False)
        x = x + self.drop(a)
        x = x + self.drop(self.ffn(self.ln2(x)))
        return x
```
::

`nn.MultiheadAttention` is enough for a teaching block. Production GPT code usually writes QKV explicitly so causal masks, KV cache, and RoPE stay under your control. The residual and norm structure stays the same. While debugging, print residual-stream RMS after each write. If RMS jumps by orders of magnitude at one sublayer, inspect that sublayer's init and whether Pre-LN is actually applied.

## Tips & Tricks

- Keep Pre-LN or Post-LN consistent from the first block through the last. Mixed placement is a silent architecture bug.
- Apply a final norm before the LM head in Pre-LN models. The residual stream is not unit-scale at the top.
- When you switch GELU-4× to SwiGLU, recompute hidden width. Do not keep `4C` by habit.
- Match `eps`, affine weights, and bias flags to the checkpoint. Norms are small modules with large effects.
- In `eval()`, confirm dropout modules report `training is False`. A leftover train-mode dropout looks like sampling noise.
- Compare fused and naive blocks on one batch before a long run. Check the causal mask with a future-token probe: changing token `t+1` must not change logits at `t`.

## Edge Cases & Gotchas

- **Post-LN identity** — `LayerNorm(x + f)` is not `x + something`. Residual scaling analysis from Pre-LN papers does not transfer unchanged.
- **RMSNorm vs LayerNorm load** — missing bias or a mean-center step changes every activation. Loss may still fall, toward a different model.
- **`unbiased=False`** — LayerNorm uses the population variance (divide by `C`, not `C-1`). A hand-written norm that uses `tensor.var()` defaults can disagree with `nn.LayerNorm`.
- **SwiGLU parameter count** — three matrices at `hidden=4C` is a much larger FFN than GELU-4×. Memory and LR that worked before may fail.
- **Dropout on the stream** — `drop(x + branch)` can zero residual channels. Drop the branch only.
- **Shared norm** — one LayerNorm feeding both attention and FFN is a different model from two norms.
- **Mask dtype** — additive masks use `-inf` (or a large negative). Boolean masks in some APIs mean "ignore" and in others "keep". Print a 4×4 attention map once.
- **Final block without final norm** — Pre-LN logits then see a stream whose scale grew with depth. Softmax saturates.

## Quick Quiz

A Pre-LN block uses RMSNorm and SwiGLU. You set FFN `hidden = 4 * n_embd` after switching from a GELU FFN that already used `4 * n_embd`. You also apply dropout as `x = drop(x + ffn(...))`. Training uses `model.train()`. Generation uses the same mode. What is wrong?

::code-wrapper{language="python"}
```python
hidden = 4 * n_embd          # after switching GELU -> SwiGLU
x = drop(x + ffn(ln(x)))     # dropout after residual add
# generate() never calls model.eval()
```
::

<details>
<summary>Answer</summary>

Three separate bugs:

1. SwiGLU with `hidden = 4C` has three large matrices. Parameter count and activation memory jump versus GELU-4×. Use about `(8/3)C` if you want a similar budget.
2. Dropout after the add drops the residual stream, including the skip. Drop the branch, then add.
3. Generation in train mode leaves dropout active. Call `model.eval()` (and usually `torch.no_grad()`).

The Pre-LN and RMSNorm choices can be correct while these three mistakes still ruin the run.

</details>

## Key Takeaways

- The residual stream is an additive highway of width `C`. Sublayers write deltas; they do not replace the stream.
- Pre-LN norms the branch input and leaves the skip clean. Post-LN norms after the add. Do not mix them.
- LayerNorm centers and scales. RMSNorm only rescales. Match the formula and `eps` to the checkpoint.
- GELU FFNs typically expand 4×. SwiGLU uses a gated pair and a narrower hidden size to hold parameter count.
- Drop branch outputs, not the residual stream. Disable dropout at generation.
- Fused kernels must match naive math, including the causal mask. Check one batch before trusting a long run.
- Next: tokens enter this stack only after [14 — Tokenization](/llm/14-tokenization). The full assembled decoder is [16 — GPT from Scratch](/llm/16-gpt-from-scratch).
