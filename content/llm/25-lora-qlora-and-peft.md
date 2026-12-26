---
title: "25 — LoRA, QLoRA, and PEFT"
description: "Low-rank adapters, rank and alpha, target modules, merge vs serve, QLoRA NF4, and eval after merge."
section: "Post-Training"
tags: ["lora", "qlora", "peft", "adapters", "fine-tuning"]
---

# 25 — LoRA, QLoRA, and PEFT

You fine-tune a 7B chat model on 8k support tickets. Full SFT needs optimizer state for every weight and still overwrites general chat skill. You freeze the base, train two small matrices per linear layer, and ship either a merged checkpoint or the adapter files. The quality you measure after merge is the quality you actually serve.

**Practice goal** · Implement `W + (alpha/r) * B @ A` and show that rank-1 cannot fit an arbitrary 4×4 update.

::request-flow{steps="Frozen layer/Low-rank update/Combined output/Adapter save" actions="Adapt,Add,Export" notes="Keep the original projection fixed. A square width-512 matrix contains 262,144 weights.|Two rank-eight factors add 512 × 8 plus 8 × 512 trainable weights, or 8,192.|Add the scaled adapter result to the base output. QLoRA stores the frozen base in a quantized form.|Save the factors, target layer names and compatible base revision. Test reload on the same prompt."}
::

## Quick prediction

What happens here, and why?

::code-wrapper{language="python"}
```python
import torch
W = torch.eye(4)
A = torch.randn(1, 4)
B = torch.zeros(4, 1)
print(torch.equal(W, W + B @ A))
```
::

<details>
<summary>Check your reasoning</summary>

Prints True. `B` is zeros, so `B @ A` is the zero matrix. LoRA starts as a no-op: `A` is random, `B` is zero, and the frozen `W` is unchanged until training moves `B`.

</details>

<details>
<summary>Compare your solution</summary>

::code-wrapper{language="python"}
```python
import torch

def lora_forward(x, W, A, B, alpha, r):
    scale = alpha / r
    return x @ W.T + scale * (x @ A.T) @ B.T

torch.manual_seed(0)
x = torch.randn(2, 4)
W = torch.randn(4, 4)
A = torch.randn(1, 4)
B = torch.zeros(4, 1)
print(torch.allclose(lora_forward(x, W, A, B, alpha=8, r=1), x @ W.T))

target = torch.arange(16, dtype=torch.float32).reshape(4, 4)
u, s, vh = torch.linalg.svd(target, full_matrices=False)
rank1 = s[0] * torch.outer(u[:, 0], vh[0])
print(torch.linalg.matrix_rank(target).item(), round((target - rank1).norm().item(), 3))
```
::

The first print is True because `B` is zero. `target` has rank 2, so the best rank-1 matrix still leaves a nonzero residual. A rank-1 adapter cannot represent that update.

</details>

## LoRA Math: `W + BA`

A linear layer computes `y = x W^T` (or `W x`, depending on layout). LoRA keeps `W` frozen and adds a low-rank residual:

`W' = W + (α / r) · B A`

- `A` has shape `(r, d_in)` — projects the input down to rank `r`.
- `B` has shape `(d_out, r)` — projects back up.
- `r` is the rank. `α` is the LoRA alpha. The scale `α / r` keeps the update magnitude stable when you change rank.

Parameter count for one layer drops from `d_in · d_out` to `r · (d_in + d_out)`. For a 4096×4096 projection and `r = 16`, that is 131k trainable weights instead of 16.8M.

::code-wrapper{language="python"}
```python
import torch
import torch.nn as nn

class LoRALinear(nn.Module):
    def __init__(self, in_f, out_f, r=8, alpha=16):
        super().__init__()
        self.base = nn.Linear(in_f, out_f, bias=False)
        self.base.weight.requires_grad_(False)
        self.A = nn.Parameter(torch.empty(r, in_f))
        self.B = nn.Parameter(torch.zeros(out_f, r))
        nn.init.kaiming_uniform_(self.A, a=5 ** 0.5)
        self.scale = alpha / r

    def forward(self, x):
        return self.base(x) + self.scale * (x @ self.A.T) @ self.B.T

layer = LoRALinear(16, 16, r=4, alpha=8)
x = torch.randn(3, 16)
print(layer(x).shape)
print(sum(p.numel() for p in layer.parameters() if p.requires_grad))
```
::

**Tricky**: if you initialize both `A` and `B` randomly, the residual is nonzero at step 0 and the model is no longer the base model. Standard LoRA zeros `B` (or sometimes `A`) so training starts from the pretrained function.

::code-wrapper{language="python"}
```python
import torch
A = torch.randn(4, 8)
B = torch.randn(8, 4)
print((B @ A).abs().mean().item() > 0)  # True — random B breaks the no-op start
B.zero_()
print((B @ A).abs().max().item())       # 0.0
```
::

The GPT you trained in [16 — GPT from Scratch](/llm/16-gpt-from-scratch) uses the same linear maps. LoRA wraps those maps; it does not change attention math from [11 — Multi-Head Attention, Masks, and KV Cache](/llm/11-multi-head-attention-masks-and-kv-cache).

## Rank and Alpha

Rank `r` is the capacity of the adapter. Alpha `α` is a gain on that adapter. People often set `α = 2r` or `α = r`. The ratio `α / r` is what multiplies `B A`. Doubling `r` and doubling `α` together keeps the scale constant and adds capacity.

::code-wrapper{language="python"}
```python
import torch

def effective_update(B, A, alpha, r):
    return (alpha / r) * (B @ A)

torch.manual_seed(1)
A = torch.randn(8, 16)
B = torch.randn(16, 8)
u_r8 = effective_update(B, A, alpha=16, r=8)
u_r8_same_scale = effective_update(B, A, alpha=8, r=8)
print(torch.allclose(u_r8, 2 * u_r8_same_scale))
```
::

Too small a rank underfits the task. Too large a rank approaches full fine-tuning cost and can forget more of the base skill. Start at `r = 8` or `16` for instruction SFT on a 7B model. Raise rank only after eval shows the adapter cannot fit the target format.

**Tricky**: some libraries store `lora_alpha` and apply `α / r` at forward time. If you merge with the wrong scale, the served model is a different function from the one you trained.

::code-wrapper{language="python"}
```python
import torch
W = torch.zeros(2, 2)
A = torch.tensor([[1.0, 0.0]])
B = torch.tensor([[2.0], [0.0]])
trained = W + (16 / 8) * (B @ A)   # scale 2
wrong_merge = W + (B @ A)          # forgot alpha/r
print(trained[0, 0].item(), wrong_merge[0, 0].item())  # 4.0  2.0
```
::

## Which Modules to Target

Attention has `q_proj`, `k_proj`, `v_proj`, `o_proj`. The MLP has `gate_proj`, `up_proj`, `down_proj` (names vary). Early LoRA papers often adapted only `q` and `v`. Modern SFT usually targets all attention projections, and often the MLP as well.

::code-wrapper{language="python"}
```python
targets_qv = ["q_proj", "v_proj"]
targets_attn = ["q_proj", "k_proj", "v_proj", "o_proj"]
targets_all = targets_attn + ["gate_proj", "up_proj", "down_proj"]

def trainable(d_model, d_ff, r, names):
    sizes = {
        "q_proj": (d_model, d_model),
        "k_proj": (d_model, d_model),
        "v_proj": (d_model, d_model),
        "o_proj": (d_model, d_model),
        "gate_proj": (d_model, d_ff),
        "up_proj": (d_model, d_ff),
        "down_proj": (d_ff, d_model),
    }
    n = 0
    for name in names:
        din, dout = sizes[name]
        n += r * (din + dout)
    return n

print(trainable(4096, 11008, 16, targets_qv))
print(trainable(4096, 11008, 16, targets_all))
```
::

Targeting only `q` and `v` is cheaper and sometimes enough for style. Format-heavy tasks (JSON, tool calls, a new chat template) usually need more modules. Embeddings and the LM head are optional: adapting them helps a new tokenizer vocabulary and hurts if you only have a few thousand examples.

Do not adapt LayerNorm / RMSNorm scales unless you know why. Those tensors are tiny, and changing them shifts every residual stream.

## Merge vs Unmerged Serve

After training you have two serving options:

1. **Unmerged**: keep `W` and the adapter `(A, B)`. Forward is `W x + scale · B (A x)`. You can swap adapters per request. Extra matmuls add latency.
2. **Merged**: write `W ← W + scale · B A` into the base weights. Serve one dense model. You lose cheap adapter swapping.

::code-wrapper{language="python"}
```python
import torch

def unmerged(x, W, A, B, scale):
    return x @ W.T + scale * (x @ A.T) @ B.T

def merge(W, A, B, scale):
    return W + scale * (B @ A)

torch.manual_seed(0)
x = torch.randn(5, 8)
W = torch.randn(6, 8)
A = torch.randn(2, 8)
B = torch.randn(6, 2)
scale = 16 / 2
y1 = unmerged(x, W, A, B, scale)
y2 = x @ merge(W, A, B, scale).T
print(torch.allclose(y1, y2, atol=1e-5))
```
::

**Tricky**: merge in the same dtype you will serve. Merging in fp32 and then casting to bf16 is fine. Merging after the base is already INT4 is a different pipeline — QLoRA merge usually dequantizes, adds `BA`, then optionally requantizes. See [30 — Quantization and Compression](/llm/30-quantization-and-compression).

Unmerged serve is the right default when you host many task adapters on one base. Merged serve is the right default when you have one production model and want the simplest kernel path. Production latency details live in [31 — Serving, SLOs, and Production Inference](/llm/31-serving-slos-and-production-inference).

## QLoRA and NF4

QLoRA freezes the base in 4-bit NormalFloat (NF4), keeps LoRA adapters in bf16/fp16, and backpropagates through the dequantized weights into `A` and `B`. Memory drops because the frozen 7B weights occupy ~0.5 bytes per parameter instead of 2.

NF4 is a 4-bit codebook whose 16 levels follow a normal distribution, which matches typical weight histograms better than uniform INT4. Each block of weights also stores a scale (and sometimes a second-level scale).

::code-wrapper{language="python"}
```python
import torch

# Toy NF4-like quant: map a block onto 16 normal-quantile levels
NF4 = torch.tensor([
    -1.0, -0.6962, -0.5251, -0.3949, -0.2844, -0.1848, -0.0911, 0.0,
     0.0796, 0.1609, 0.2461, 0.3379, 0.4407, 0.5626, 0.7230, 1.0,
])

def nf4_quantize(w):
    scale = w.abs().max().clamp_min(1e-8)
    z = (w / scale).clamp(-1, 1)
    idx = (z.unsqueeze(-1) - NF4).abs().argmin(dim=-1)
    return idx, scale

def nf4_dequantize(idx, scale):
    return NF4[idx] * scale

w = torch.tensor([0.02, -0.51, 0.88, -0.11, 0.33])
idx, scale = nf4_quantize(w)
w_hat = nf4_dequantize(idx, scale)
print(idx.tolist())
print(torch.round(w_hat, decimals=3).tolist())
```
::

QLoRA does **not** train the 4-bit codes. Gradients flow through the dequantized `W` into the adapters only. Paged optimizers and double quantization (quantizing the scale factors) are memory tricks on top of the same idea.

**Tricky**: QLoRA quality is close to 16-bit LoRA on many SFT tasks, but it is not identical. Always compare against a 16-bit LoRA run on a held-out set before you declare QLoRA "the same."

## DoRA and Other Adapters, Briefly

**Adapters** (Houlsby-style) insert small bottleneck MLPs between transformer sublayers. They add serial depth and extra latency at serve time unless you merge a redesigned graph.

**DoRA** (Weight-Decomposed Low-Rank Adaptation) splits a weight into magnitude and direction. It trains a magnitude vector plus a LoRA update on the direction. The extra magnitude parameters are few; the claim is closer behavior to full fine-tuning at similar rank.

::code-wrapper{language="python"}
```python
import torch

def dora_weight(W, A, B, m, scale):
    # direction from W + scale*BA, then rescale rows by learned magnitude m
    V = W + scale * (B @ A)
    direction = V / V.norm(dim=1, keepdim=True).clamp_min(1e-8)
    return m.unsqueeze(1) * direction

W = torch.randn(4, 6)
A = torch.randn(2, 6)
B = torch.zeros(4, 2)
m = W.norm(dim=1)
W_dora = dora_weight(W, A, B, m, scale=1.0)
print(torch.allclose(W_dora, W, atol=1e-5))  # B=0 and m=||W_row|| recovers W
```
::

Use plain LoRA first. Reach for DoRA or IA3 when LoRA eval plateaus and you still cannot afford full SFT. Prompt tuning and prefix tuning train even fewer parameters and usually lose on hard format tasks.

## Catastrophic Forgetting vs Full SFT

Full SFT updates every weight. It can fit a narrow dataset and erase pretraining skills: arithmetic, other languages, refusal style, or the chat template from [24 — Supervised Fine-Tuning and Chat Templates](/llm/24-supervised-fine-tuning-and-chat-templates). LoRA limits the update to a low-rank subspace, which reduces forgetting but does not remove it.

::code-wrapper{language="python"}
```python
import torch
import torch.nn.functional as F

# Shared inputs, conflicting targets. Full SFT on B overwrites A.
torch.manual_seed(0)
W = torch.eye(2)
x = torch.tensor([[1.0, 0.0], [0.0, 1.0], [1.0, 1.0], [0.5, -0.5]])
y_a, y_b = x.clone(), -x

def loss(W, x, y):
    return F.mse_loss(x @ W.T, y)

W_full = W.clone().requires_grad_(True)
opt = torch.optim.SGD([W_full], lr=0.3)
for _ in range(40):
    opt.zero_grad()
    loss(W_full, x, y_b).backward()
    opt.step()
print("full task A", round(loss(W_full, x, y_a).item(), 4))

A = torch.randn(1, 2, requires_grad=True)  # LoRA: random A, zero B
B = torch.zeros(2, 1, requires_grad=True)
opt = torch.optim.SGD([A, B], lr=0.5)
for _ in range(80):
    opt.zero_grad()
    loss(W + B @ A, x, y_b).backward()
    opt.step()
print("lora task A", round(loss(W + B @ A, x, y_a).item(), 4))
```
::

Mitigations that still matter with LoRA: mix a slice of general instruction data, keep learning rate modest, stop on held-out general eval, and do not train for dozens of epochs on a tiny set. Alignment after SFT is a separate stage — [26 — Alignment: RLHF, DPO, and GRPO](/llm/26-alignment-rlhf-dpo-grpo).

## Eval After Merge

Train-time loss on the adapter is not serve-time quality. After merge (or after you load unmerged adapters into the inference stack), rerun:

- The task metric on a held-out split.
- A general capability slice (the same prompts you used before SFT).
- Format checks: EOS, stop strings, chat template tokens.
- A bitwise or numeric check that merged forward matches unmerged forward within dtype tolerance.

::code-wrapper{language="python"}
```python
import torch

def max_abs_diff(y_unmerged, y_merged):
    return (y_unmerged - y_merged).abs().max().item()

torch.manual_seed(0)
x = torch.randn(4, 8)
W = torch.randn(8, 8)
A = torch.randn(4, 8)
B = torch.randn(8, 4)
scale = 2.0
y_u = x @ W.T + scale * (x @ A.T) @ B.T
W_m = (W + scale * (B @ A)).to(torch.bfloat16).to(torch.float32)
y_m = x @ W_m.T
print(max_abs_diff(y_u, y_m) < 0.05)  # bf16 merge is close, not exact
```
::

If merged and unmerged disagree beyond dtype noise, the scale, transpose, or target-module list is wrong. If they agree and task quality dropped, the adapter overfit or the merge dtype clipped the update. Benchmark hygiene is [32 — Evaluation, Benchmarks, and Contamination](/llm/32-evaluation-benchmarks-and-contamination).

## Tips & Tricks

- Zero `B`, not both matrices. Confirm step-0 logits match the base model on a fixed prompt.
- Log trainable parameter count and the exact target module list in the run config.
- Keep `α / r` consistent between training, merge, and the inference loader.
- Prefer bf16 adapters even when the base is NF4. fp16 adapters need loss scaling more often.
- Save adapter-only checkpoints during training. Merge only the candidate you will ship.
- For multi-adapter serving, measure the extra GEMM cost; merge the hottest adapter if it dominates traffic.
- After any merge, regenerate a few greedy completions and compare them to the unmerged path. Sampling details are in [28 — Decoding and Sampling](/llm/28-decoding-and-sampling).

## Edge Cases & Gotchas

- **Tied embeddings** — if `lm_head` shares weights with `embed_tokens`, adapting one without the other splits the tie and changes both logits and inputs.
- **`fan_in_fan_out`** — some GPT-2-style layers store `W` as `(d_in, d_out)`. A LoRA merge that assumes `(d_out, d_in)` silently transposes the update.
- **Dropout on LoRA** — adapter dropout is a train-time regularizer. Leaving it on at eval adds noise that looks like a quality regression.
- **Gradient checkpointing + LoRA** — works, but the frozen base still stores activations unless you checkpoint. QLoRA memory wins come from 4-bit weights, not from LoRA alone.
- **rsLoRA** — scales by `α / sqrt(r)` instead of `α / r`. Mixing the two conventions changes the effective learning rate.
- **Partial load** — loading an adapter trained on `q,v` into a model configured for all linear layers leaves missing keys. Fail the load; do not skip silently.
- **Continued pretraining vs SFT** — LoRA on raw next-token data is a different objective from chat SFT. Loss masks still matter.

## Quick Quiz

What does each line print?

::code-wrapper{language="python"}
```python
import torch
r, alpha = 4, 8
print(alpha / r)
A = torch.ones(2, 3)
B = torch.zeros(3, 2)
print((B @ A).sum().item())
W = torch.eye(3)
print(torch.linalg.matrix_rank(W + B @ A).item())
print(2 * (3 + 5))  # LoRA params for r=2, d_in=3, d_out=5
```
::

<details>
<summary>Answer</summary>

::code-wrapper{language="python"}
```python
print(2.0)
print(0.0)
print(3)
print(16)
```
::

1. Scale is `α / r = 8 / 4 = 2`.
2. Zero `B` makes `BA` the zero matrix, so the sum is 0.
3. `W` is identity rank 3; adding zero does not change rank.
4. LoRA stores `A` (`r × d_in`) and `B` (`d_out × r`): `2 * (3 + 5) = 16`.

</details>

## Key Takeaways

- LoRA freezes `W` and learns `W + (α / r) BA` with rank `r`. Zero-init `B` so training starts at the base model.
- Rank is capacity; `α / r` is gain. Changing one without the other changes the effective step size.
- Target modules decide what the adapter can rewrite. `q,v` is a floor, not a law.
- Unmerged serve swaps adapters. Merged serve is one dense model. Check they match after merge.
- QLoRA keeps the base in NF4 and trains bf16 adapters. Re-eval; 4-bit is not free.
- LoRA reduces forgetting versus full SFT. It does not replace held-out eval, mixed data, or a correct chat template.
- Next: preference optimization in [26 — Alignment: RLHF, DPO, and GRPO](/llm/26-alignment-rlhf-dpo-grpo). Course map: [LLM from Scratch](/llm).
