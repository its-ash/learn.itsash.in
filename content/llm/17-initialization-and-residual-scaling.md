---
title: "17 — Initialization and Residual Scaling"
description: "Xavier and Kaiming intuition, GPT-style normal init, residual branch scaling by 1/sqrt(2L), embedding and head init, and symptoms of bad initialization."
section: "Building a GPT"
tags: ["initialization", "xavier", "kaiming", "residual-scaling", "gpt"]
---

# 17 — Initialization and Residual Scaling

You assemble the GPT from [16 — GPT from Scratch](/llm/16-gpt-from-scratch) and leave PyTorch defaults in place. A 2-layer model trains. You raise `n_layer` to 24 with the same width. At step 0 the logits already have a huge spread, softmax is nearly one-hot on random IDs, and the first backward pass produces gradient norms that clip every step. The architecture is unchanged. The scale of the residual stream at init is not.

**Practice goal** · Measure residual-stream RMS after each block at init, then rescale residual projections by `1/sqrt(2 * n_layer)` and measure again.

::request-flow{steps="Random weights/Branch updates/Residual depth/Scale check" actions="Initialize,Stack,Measure" notes="Set weight scale using fan-in. Symmetric identical initial weights can keep units learning identical features.|Each residual branch adds an update. Large independent updates accumulate variance as depth grows.|For two residual branches per layer, a common initialization scales their output weights by one over the square root of twice the layer count.|Compare activation and gradient norms in early and late blocks before committing to a long run."}
::

## Quick prediction

A Pre-LN stack adds two residual branches per block (attention and FFN). If each branch output has variance `v` at init, and branches are independent of the stream, how does stream variance grow after `L` blocks if you do **not** scale the branches?

::code-wrapper{language="python"}
```python
# var(x_{l+1}) ≈ var(x_l) + var(branch)
# two branches per block, L blocks
```
::

<details>
<summary>Check your reasoning</summary>

Each block adds about `2v`. After `L` blocks the stream variance is about `var(x_0) + 2 L v`. Depth multiplies the added variance. Without scaling, deep Pre-LN streams start wide, and the final norm and LM head see large activations.

</details>

<details>
<summary>Compare your solution</summary>

::code-wrapper{language="python"}
```python
import torch

torch.manual_seed(0)
L, v = 24, 0.02
stream_var = 1.0
for _ in range(L):
    stream_var = stream_var + 2 * v     # attn + FFN, unscaled
print(stream_var)                       # 1 + 48 * 0.02 = 1.96

# scale each branch by 1/sqrt(2L) so added variance per branch is v / (2L)
scale = 1.0 / (2 * L) ** 0.5
stream_var = 1.0
for _ in range(L):
    stream_var = stream_var + 2 * (v * scale ** 2)
print(stream_var)                       # about 1 + v
```
::

The `1/sqrt(2L)` factor is on the **branch output** (or on the residual projection weights). It keeps the total added variance from growing linearly with depth.

</details>

## Xavier and Kaiming Intuition

A linear layer `y = x W` changes activation scale. If inputs have variance 1 and weights are too large, outputs explode with width and depth. If weights are too small, signals vanish.

**Xavier / Glorot** init targets layers whose activations are roughly symmetric around zero (tanh, and as a rough guide, linear bottlenecks). For a weight with `fan_in` inputs and `fan_out` outputs, one common form draws from a normal with `std = sqrt(2 / (fan_in + fan_out))`.

**Kaiming / He** init targets ReLU-like activations that zero about half the units. The forward-pass form is `std = sqrt(2 / fan_in)`.

::code-wrapper{language="python"}
```python
import torch
import torch.nn as nn

def fan_in_out(linear):
    return linear.in_features, linear.out_features

lin = nn.Linear(256, 256, bias=False)
nn.init.xavier_normal_(lin.weight)
x = torch.randn(1024, 256)
print(x.std().item(), lin(x).std().item())   # output std stays near input std

nn.init.kaiming_normal_(lin.weight, nonlinearity="relu")
y = torch.relu(lin(x))
print(y.std().item())
```
::

These formulas assume a single path. A transformer block is not a single path. It has a residual add, a norm, and two branches. Xavier on every `nn.Linear` is a starting point, not a complete GPT recipe.

Width still matters. Attention logits are dots of vectors of length `head_size`. That is why attention divides by `sqrt(head_size)` even when weights are well scaled. Init and that scale factor solve different problems.

## GPT-Style Initialization

Many GPT implementations draw linear and embedding weights from `Normal(0, 0.02)` and set biases to zero. The constant `0.02` is an empirical default for the widths those models used. It is not derived from fan-in.

::code-wrapper{language="python"}
```python
import torch.nn as nn

def gpt_init(module, std=0.02):
    if isinstance(module, nn.Linear):
        nn.init.normal_(module.weight, mean=0.0, std=std)
        if module.bias is not None:
            nn.init.zeros_(module.bias)
    elif isinstance(module, nn.Embedding):
        nn.init.normal_(module.weight, mean=0.0, std=std)
    elif isinstance(module, nn.LayerNorm):
        nn.init.ones_(module.weight)
        if module.bias is not None:
            nn.init.zeros_(module.bias)
```
::

LayerNorm (or RMSNorm) weights start at 1 and biases at 0 so the first normalized activations pass through unchanged in scale. If you zero the norm weight, you zero the branch input and the block becomes a pure skip at init.

::code-wrapper{language="python"}
```python
import torch
import torch.nn as nn

ln = nn.LayerNorm(8)
print(ln.weight[:3], ln.bias[:3])   # ones and zeros by default

# GPT apply:
# model.apply(lambda m: gpt_init(m))
```
::

`0.02` on a very wide layer is smaller than Kaiming `sqrt(2 / fan_in)`. For `fan_in = 4096`, Kaiming std is about `0.022`. For `fan_in = 256`, Kaiming std is about `0.088`, larger than `0.02`. Copying `0.02` to every width is a convention. When you change width by a large factor, measure activation RMS at init instead of assuming the constant still fits.

Apply init **after** weight tying. Tied embeddings and LM head must remain one tensor. Init the embedding once; the head shares it.

## Residual Branch Scaling by 1/sqrt(2L)

In a Pre-LN block the residual stream is `x = x + attn(ln1(x))`, then `x = x + ffn(ln2(x))`.

Each block writes twice. GPT-2 scaled the residual projections — attention output `c_proj` and FFN output `proj` — by `1/sqrt(2 * n_layer)` at init. The factor `2L` counts the two writes in each of `L` blocks.

::code-wrapper{language="python"}
```python
import math
import torch.nn as nn

def scale_residual_projections(model, n_layer):
    scale = 1.0 / math.sqrt(2 * n_layer)
    for name, p in model.named_parameters():
        if name.endswith("c_proj.weight") or name.endswith("mlp.proj.weight"):
            p.data.mul_(scale)
        # SwiGLU down-projection would be the FFN residual write
```
::

Scale the tensors that **write into the residual stream**, not the QKV projection and not the FFN up-projection. Those inner layers change branch internals. The residual add sees the output projection.

::code-wrapper{language="python"}
```python
import torch

def stream_rms(model, idx):
    model.eval()
    x = model.emb(idx)
    rms = [x.pow(2).mean().sqrt().item()]
    with torch.no_grad():
        for block in model.blocks:
            x = block(x)
            rms.append(x.pow(2).mean().sqrt().item())
    return rms

# print(stream_rms(model, idx))
# unscaled deep Pre-LN: RMS often rises with depth
# after 1/sqrt(2L): rise is milder
```
::

This scaling is an init-time multiply. Training can still grow the stream. The final norm remains necessary. Post-LN models normalize after every add, so this exact factor does not transfer. Match the recipe to the block type in [13 — Transformer Blocks: Norms, Residuals, FFNs](/llm/13-transformer-blocks-norms-residuals-ffns).

Some later models use other depth scales, including `1/sqrt(n_layer)` on selected projections, or they rely on better residual parameterizations. If you reproduce a paper, copy its init, not a mixture of GPT-2 scaling and a different block.

## Embedding Initialization

Token embeddings are rows looked up by ID. At init, each row is a random vector. With `Normal(0, 0.02)`, RMS of a row is about `0.02`, independent of length. The **sum of squares** grows with `n_embd`, so L2 length grows with `sqrt(n_embd)`. LayerNorm after the stack cares about per-coordinate scale; cosine geometry cares about length.

::code-wrapper{language="python"}
```python
import torch
import torch.nn as nn

emb = nn.Embedding(1000, 128)
nn.init.normal_(emb.weight, std=0.02)
row = emb.weight[0]
print(row.std().item())            # ~0.02
print(row.norm().item())           # ~0.02 * sqrt(128)
```
::

Position embeddings add to token embeddings. If both are `Normal(0, 0.02)`, the sum has larger variance than either table. That is acceptable if the first LayerNorm sees the sum. If you use Pre-LN, the first block norms the sum before attention. If you skip that norm, attention sees the raw sum.

::code-wrapper{language="python"}
```python
tok = torch.randn(4, 16, 32) * 0.02
pos = torch.randn(1, 16, 32) * 0.02
x = tok + pos
print(tok.std().item(), x.std().item())   # sum is wider than tok alone
```
::

Do not init embeddings to all zeros. Every token would start identical, and the first layers would have no ID signal except positions. Do not init with a huge std. The first residual stream would start already saturated.

Special tokens (EOS, pad) are ordinary rows unless you choose otherwise. They train like any other ID. Their init does not need a separate distribution for a tiny GPT.

## Output Head Initialization

The LM head maps `(B, T, C)` to `(B, T, V)`. With weight tying, the head **is** the embedding matrix. Init of the embedding is init of the head. Logits are `h @ E^T` (plus optional bias). If hidden states and embedding rows are large, logits are large, softmax saturates, and cross-entropy starts poorly.

::code-wrapper{language="python"}
```python
import torch
import torch.nn.functional as F

torch.manual_seed(0)
h = torch.randn(2, 4, 32) * 5.0          # oversized residual
E = torch.randn(100, 32) * 0.02
logits = h @ E.T                         # (2, 4, 100)
print(logits.std().item())
print(F.softmax(logits, dim=-1).max(dim=-1).values.mean().item())
```
::

A final LayerNorm brings `h` back to a controlled scale before the head. That is why Pre-LN GPTs keep `ln_f`. Untied heads are sometimes initialized with a smaller std than hidden linears so that initial logits stay near zero and the initial loss sits near `log(V)`.

::code-wrapper{language="python"}
```python
import math
V = 256
print(math.log(V))    # expected CE if the model is uniform
```
::

At step 0, measure mean loss on a real batch. For a byte model, a value far above `log(256)` with huge logit std usually means init or a missing final norm. A value near zero at step 0 means label leakage or a broken shift, not "good init".

If the head is untied, include it in the same init pass as other linears, then optionally shrink it. If the head is tied, shrinking only `lm_head.weight` also shrinks the embeddings.

## Symptoms of Bad Init

Read these at step 0 and over the first few dozen steps. They are cheaper than a full run.

**Logit scale.** Print `logits.std()` and `logits.abs().max()`. Softmax that is already one-hot on random tokens means the head sees oversized activations.

**Initial loss.** Compare to `log(vocab_size)`. Uniform predictions land near that value. Much higher loss with confident wrong predictions points to scale. Near-zero loss points to leakage.

**Residual RMS vs depth.** Plot the list from `stream_rms`. A steep climb with depth on a Pre-LN stack means residual writes are too large for this `L`.

**Gradient norms.** A first-step global grad norm that is orders of magnitude above later healthy steps often comes from saturated softmax or exploding activations. Clipping then fires every step and training crawls. Telemetry is in [18 — Optimizers, Schedules, and Dynamics](/llm/18-optimizers-schedules-and-dynamics).

**Dead or identical tokens.** If embedding rows are zero, nearest-neighbor checks on embeddings are meaningless and the model ignores IDs.

::code-wrapper{language="python"}
```python
import math
import torch

@torch.no_grad()
def init_report(model, x, y):
    model.eval()
    logits, loss = model(x, y)
    V = logits.size(-1)
    print("loss", float(loss), "vs logV", math.log(V))
    print("logit std", float(logits.std()), "max", float(logits.abs().max()))
    pred = logits.argmax(-1)
    print("unique argmax", int(pred.unique().numel()))
```
::

**NaNs on the first backward.** Exploding activations plus fp16 can NaN immediately. Fix scale before you blame the data. Mixed precision is in [19 — Mixed Precision, Accumulation, and Checkpointing](/llm/19-mixed-precision-accumulation-checkpointing).

**Only deep models fail.** If `n_layer=2` trains and `n_layer=24` does not, suspect residual growth and missing depth scaling, not the tokenizer.

## Tips & Tricks

- Run `init_report` and `stream_rms` on every architecture change: depth, width, tying, Pre-LN vs Post-LN.
- Scale residual output projections after the base GPT init, not before a later `normal_` that would overwrite the scale.
- Keep LayerNorm weights at 1. Zeroing them disables branches at init.
- Tie weights, then init, then construct the optimizer.
- Compare initial loss to `log(V)` on the same vocab you train. A 50k vocab has a higher uniform loss than a byte vocab.
- When you copy a public init, copy residual scaling and final-norm placement with it.

## Edge Cases & Gotchas

- **Default `nn.Linear` init** — PyTorch uses Kaiming uniform with `a=sqrt(5)`, not GPT `0.02`. A from-scratch GPT that skips custom init is a different model at step 0.
- **Scaling QKV by `1/sqrt(2L)`** — that shrinks attention internals, not the residual write. Scale `c_proj`.
- **Double scaling** — applying `1/sqrt(2L)` and also a second depth factor makes branches too small. Deep models then act like shallow ones for many steps.
- **Post-LN plus Pre-LN scaling** — Post-LN already renormalizes. Extra shrink can slow learning.
- **Tied head counted twice** — init that walks `modules()` is fine. Init that adds a second head matrix breaks tying.
- **`std=0.02` on RMSNorm weight** — norm weights should start at 1, not at a small random value.
- **fp16 init overflow** — rare at `0.02`, possible if you skip scaling and depth is large. Check finite logits at step 0.
- **Position table longer than trained context** — extra rows stay at init if never indexed. That is fine. Indexing them at serve without training is not.

## Quick Quiz

A 32-layer Pre-LN GPT uses GPT `Normal(0, 0.02)` init, weight tying, and a final LayerNorm. Residual projections are **not** scaled. At step 0, loss is much larger than `log(V)`, logit std is huge, and residual RMS rises through the stack. A 2-layer copy of the same code trains. What is the first init fix to try?

<details>
<summary>Answer</summary>

Scale the residual output projections by `1/sqrt(2 * n_layer)` after the base init. Depth 32 writes 64 residual branches. Unscaled writes let stream RMS grow, the final norm may not fully hide that at the head if internals already saturated, and logits explode.

Also confirm the final LayerNorm is present and that you did not zero its weight. Do not "fix" this by lowering the learning rate alone. LR does not change step-0 activations.

Re-run the init report. Loss should move toward `log(V)` and residual RMS should climb less steeply. Then start training with warmup as usual.

</details>

## Key Takeaways

- Xavier and Kaiming keep single-layer activations in range. Transformer blocks also need residual-aware init.
- GPT-style code often uses `Normal(0, 0.02)` for linears and embeddings, zeros for biases, and ones for norm weights.
- Pre-LN streams accumulate variance with depth. Scale residual writes by `1/sqrt(2L)` unless you follow a different published recipe.
- Embeddings set the input scale. With tying, they also set the output head.
- At step 0, check loss against `log(V)`, logit std, residual RMS by depth, and grad norms.
- Bad init shows up as saturated logits, exploding streams, and clipping on step 1. Next, set the optimizer and schedule in [18 — Optimizers, Schedules, and Dynamics](/llm/18-optimizers-schedules-and-dynamics).
