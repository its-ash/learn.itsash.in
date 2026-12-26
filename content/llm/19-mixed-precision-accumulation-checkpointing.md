---
title: "19 — Mixed Precision, Accumulation, and Checkpointing"
description: "fp32, fp16, and bf16 training, GradScaler for fp16, gradient accumulation math, activation checkpointing, and resume-safe checkpoints."
section: "Building a GPT"
tags: ["mixed-precision", "fp16", "bf16", "gradscaler", "accumulation", "checkpointing", "safetensors"]
---

# 19 — Mixed Precision, Accumulation, and Checkpointing

You train the GPT from [chapter 16](/llm/16-gpt-from-scratch) in fp32 at micro-batch 2. The run fits. You switch the same loop to fp16, keep the learning rate from [chapter 18](/llm/18-optimizers-schedules-and-dynamics), and the loss becomes NaN after a few hundred steps. A second attempt uses bf16, accumulates four micro-batches, and later resumes from a checkpoint that restored weights but reset Adam. The loss jumps. Each failure is a dtype, a scale, or a missing state tensor.

**Practice goal** · Accumulate four micro-batches so one optimizer step matches a single batch four times larger.

::request-flow{steps="Microbatch/Scaled loss/Gradient buffer/Optimizer" actions="Divide,Accumulate,Update" notes="Split a batch of 32 examples into four groups of eight when activations exceed memory.|For equal valid token counts divide each mean loss by four. With unequal counts weight losses by valid tokens.|Accumulate without clearing between groups. With FP16 loss scaling, unscale before clipping.|Step once and clear gradients. Activation checkpointing saves more memory by recomputing selected forward operations."}
::

## Quick prediction

What happens here, and why?

::code-wrapper{language="python"}
```python
import torch

x = torch.tensor([1e-8], dtype=torch.float16)
print(x)
print(x.dtype)
print((x * 0).dtype)
```
::

<details>
<summary>Check your reasoning</summary>

Prints `tensor([0.], dtype=torch.float16)`, then `torch.float16`, then `torch.float16`. The value `1e-8` underflows fp16, whose smallest positive normal is about `6e-5` and whose smallest positive subnormal is about `6e-8`. Gradients that small become exact zeros. That is why fp16 training needs loss scaling.

</details>

<details>
<summary>Compare your solution</summary>

::code-wrapper{language="python"}
```python
import torch
import torch.nn as nn

torch.manual_seed(0)
model = nn.Linear(4, 1, bias=False)
x, y = torch.randn(8, 4), torch.randn(8, 1)

model.zero_grad()
nn.functional.mse_loss(model(x), y).backward()
g_full = model.weight.grad.detach().clone()

model.zero_grad()
for i in range(4):
    sl = slice(i * 2, (i + 1) * 2)
    (nn.functional.mse_loss(model(x[sl]), y[sl]) / 4).backward()
g_acc = model.weight.grad.detach().clone()
print(torch.allclose(g_full, g_acc, atol=1e-6))
```
::

The print is `True`. Mean loss on each micro-batch, divided by the accumulation count, sums to the mean loss on the full batch when every micro-batch has the same size.

</details>

## Three Floating-Point Formats

Training uses three common IEEE-style formats. The names hide two independent choices: **range** (exponent bits) and **precision** (mantissa bits).

| Format | Bits | Exponent | Mantissa | Typical role |
|---|---|---|---|---|
| fp32 | 32 | 8 | 23 | Master weights, optimizer state, loss reductions |
| fp16 | 16 | 5 | 10 | Fast matmul on older Tensor Cores; needs loss scaling |
| bf16 | 16 | 8 | 7 | Fast matmul with fp32-like range; usually no scaler |

fp16 and bf16 both store 16 bits. They spend those bits differently.

::code-wrapper{language="python"}
```python
import torch

def show(name, t):
    print(name, t.dtype, float(t), "finite" if torch.isfinite(t) else "not finite")

big = torch.tensor(1e5, dtype=torch.float32)
show("fp32", big)
show("fp16", big.to(torch.float16))   # inf — fp16 max is 65504
show("bf16", big.to(torch.bfloat16))  # 99840 — same exponent range as fp32, coarse mantissa

tiny = torch.tensor(1e-8, dtype=torch.float32)
show("fp32 tiny", tiny)
show("fp16 tiny", tiny.to(torch.float16))  # 0.0
show("bf16 tiny", tiny.to(torch.bfloat16)) # 0.0 as well — bf16 still has a 16-bit floor
```
::

**Tricky**: bf16 survives `1e5` and still underflows `1e-8`. Range and precision are separate. bf16 keeps the fp32 exponent, so overflow is rare. Its 7-bit mantissa rounds more aggressively than fp16's 10-bit mantissa. Many training stacks keep **fp32 master weights** and cast activations and matmuls down for the forward and backward kernels.

::code-wrapper{language="python"}
```python
import torch

a = torch.tensor(1.0, dtype=torch.bfloat16)
b = torch.tensor(0.003, dtype=torch.bfloat16)
print(a + b)                 # tensor(1.0, dtype=torch.bfloat16) — 0.003 vanished
print((a.float() + b.float()).to(torch.bfloat16))
```
::

A residual add in bf16 can drop a small update. That is one reason residual streams and LayerNorm statistics often stay in fp32 even when the matmul is bf16. Autocast implements that split for you.

## Autocast and GradScaler

`torch.autocast` chooses a lower dtype per operator. Matrix multiplies and convolutions run in fp16 or bf16. Reductions that need range, such as softmax and some norms, stay wider.

::code-wrapper{language="python"}
```python
import torch
import torch.nn as nn

model = nn.Linear(8, 8)
x = torch.randn(2, 8)
device = "cuda" if torch.cuda.is_available() else "cpu"
model = model.to(device)
x = x.to(device)

# bf16 path: no GradScaler
opt = torch.optim.AdamW(model.parameters(), lr=1e-3)
with torch.autocast(device_type=device, dtype=torch.bfloat16, enabled=(device == "cuda")):
    y = model(x)
    loss = y.pow(2).mean()
loss.backward()
opt.step()
opt.zero_grad(set_to_none=True)
print(loss.dtype)  # often fp32 — the mean reduction promotes
```
::

fp16 needs a second object: `GradScaler`. Multiply the loss by a large scale `S` before `backward`. Gradients become `S` times larger, so small values stay inside the fp16 range. Before the optimizer step, divide the gradients by `S`. If any gradient is Inf or NaN, skip the step and reduce `S`.

::code-wrapper{language="python"}
```python
import torch
import torch.nn as nn

device = "cuda" if torch.cuda.is_available() else "cpu"
model = nn.Linear(8, 8).to(device)
opt = torch.optim.AdamW(model.parameters(), lr=1e-3)
scaler = torch.amp.GradScaler(device, enabled=(device == "cuda"))
x = torch.randn(4, 8, device=device)

opt.zero_grad(set_to_none=True)
with torch.autocast(device_type=device, dtype=torch.float16, enabled=(device == "cuda")):
    loss = model(x).pow(2).mean()
scaler.scale(loss).backward()
scaler.step(opt)     # unscales, checks inf/nan, then steps or skips
scaler.update()      # raises or lowers the scale for the next iteration
print(float(scaler.get_scale()))
```
::

**Tricky**: `GradScaler` belongs to the fp16 path. bf16 already has fp32's exponent range, so the usual recipe leaves the scaler off. Enabling a scaler on bf16 is legal and usually pointless. Disabling the scaler on fp16 is the NaN recipe from the opening.

Order matters when you clip gradients:

::code-wrapper{language="python"}
```python
# Correct fp16 order with clipping:
# 1. scaler.scale(loss).backward()
# 2. scaler.unscale_(opt)          # gradients back to true magnitude
# 3. clip_grad_norm_(params, 1.0)  # clip the true gradients
# 4. scaler.step(opt)
# 5. scaler.update()
#
# If you clip BEFORE unscale, you clip the scaled values.
# A clip of 1.0 then acts like a clip of 1.0 / S, which is far too tight.
```
::

`scaler.step(opt)` calls `unscale_` itself if you have not already done so. After an explicit `unscale_`, a second unscale inside `step` is skipped. Call `unscale_` once per step, then clip, then `step`.

## Gradient Accumulation Math

A GPU that holds micro-batch `B` can still train with effective batch `K * B`. Run `K` forward-backward passes, **sum** the gradients, then call `optimizer.step()` once.

The loss you backpropagate must match the reduction you would have used on the large batch. If each micro-batch loss is a **mean** over its tokens, divide by `K`:

::code-wrapper{language="python"}
```python
# g = (1/K) * sum_{k=1..K} grad(mean_loss(microbatch_k))
K = 4
print("scale each mean micro-batch loss by", 1 / K)
```
::

That equals `grad(mean_loss(concatenated microbatches))` only when every micro-batch has the same number of tokens. Packed language-model batches often have different valid-token counts. Then weight each micro-batch by its token count.

::code-wrapper{language="python"}
```python
import torch
import torch.nn.functional as F

def token_mean_backward(logits, targets, ignore_index=-100):
    # logits: [B, T, V], targets: [B, T]
    loss_sum = F.cross_entropy(
        logits.reshape(-1, logits.size(-1)),
        targets.reshape(-1),
        ignore_index=ignore_index,
        reduction="sum",
    )
    n = (targets != ignore_index).sum()
    return loss_sum, n

# Across K micro-batches, accumulate loss_sum and n, then:
# (total_loss_sum / total_n).backward()
# or equivalently backward each (loss_sum_k / total_n) if total_n is known first.
print("use sum reduction when token counts differ")
```
::

**Tricky**: forgetting the `/ K` multiplies the gradient by `K`. With SGD that is the same as multiplying the learning rate by `K`. With Adam the effect is smaller because Adam normalizes by a running second moment, and still wrong: the first steps after a change in `K` see a different gradient scale than the schedule in [chapter 18](/llm/18-optimizers-schedules-and-dynamics) assumed.

A leftover partial group at the end of an epoch is another silent bug.

::code-wrapper{language="python"}
```python
accum = 4
pending = 0
# for each micro-batch:
#   (loss / accum).backward()
#   pending += 1
#   if pending == accum:
#       opt.step(); opt.zero_grad(); pending = 0
#
# If the loader ends with pending == 2, those two micro-batches
# were divided by 4, so their contribution is half strength.
# Either drop the tail, or divide by `pending` on the last step.
```
::

Accumulation does **not** reduce activation memory. Each micro-batch still builds a full autograd graph until `backward` finishes. Peak memory follows micro-batch size and sequence length. Effective batch size follows `K * B`.

## Activation Checkpointing

A transformer block stores activations for every residual, attention score, and MLP hidden state so backward can reuse them. Activation checkpointing (also called gradient checkpointing) stores only the block input, then **recomputes** the block forward during backward.

Memory falls. Compute rises by roughly one extra forward through the checkpointed region. Use it when sequence length or depth OOMs, after you have already chosen a sane micro-batch.

::code-wrapper{language="python"}
```python
import torch
import torch.nn as nn
from torch.utils.checkpoint import checkpoint

class Block(nn.Module):
    def __init__(self, d=32):
        super().__init__()
        self.ff = nn.Sequential(nn.LayerNorm(d), nn.Linear(d, 4 * d), nn.GELU(), nn.Linear(4 * d, d))

    def forward(self, x):
        return x + self.ff(x)

blocks = nn.ModuleList(Block() for _ in range(4))
x = torch.randn(2, 16, 32, requires_grad=True)
for block in blocks:
    x = checkpoint(block, x, use_reentrant=False) if block.training else block(x)
x.pow(2).mean().backward()
print(x.shape)
```
::

**Tricky**: checkpointing changes the random stream. Dropout inside a recomputed block draws new masks unless you preserve RNG state. `torch.utils.checkpoint.checkpoint(..., use_reentrant=False)` is the current default path and preserves RNG for dropout when configured to do so. Eval mode must skip checkpointing: there is no backward, so recomputation only wastes time. The `block.training` check above handles that.

Checkpointing also interacts with autocast. The recomputed forward must run under the same autocast dtype as the original forward. Call `checkpoint` **inside** the `autocast` region, or pass a context function that re-enters autocast.

## Saving Weights: safetensors, Pickle, and `weights_only`

A training checkpoint is a bag of tensors plus Python objects. `torch.save` uses pickle. Unpickling a hostile file can run arbitrary code. Load untrusted `.pt` files only with restrictions.

::code-wrapper{language="python"}
```python
import torch
import torch.nn as nn

model = nn.Linear(4, 2)
path = "/tmp/linear_weights.pt"
torch.save(model.state_dict(), path)

# Safe default for a pure state dict of tensors:
state = torch.load(path, map_location="cpu", weights_only=True)
model.load_state_dict(state)
print(sorted(state))
```
::

`weights_only=True` refuses arbitrary pickled objects. Optimizer state dicts are nested dicts of tensors and Python scalars; recent PyTorch versions can load those with `weights_only=True` as well. If a load fails, inspect the file. Do not flip to `weights_only=False` for a file you did not write.

`safetensors` stores named tensors and a JSON header. It does not execute code on load. It also memory-maps, so a large weight file can be read without a full pickle parse.

::code-wrapper{language="python"}
```python
# pip install safetensors
from safetensors.torch import save_file, load_file
import torch.nn as nn

model = nn.Linear(4, 2)
save_file(model.state_dict(), "/tmp/linear.safetensors")
state = load_file("/tmp/linear.safetensors")
model.load_state_dict(state)
print(state["weight"].shape)
```
::

Ship **weights** as safetensors. Keep a separate training checkpoint for optimizer, scheduler, scaler, step counter, and RNG. A weights-only file cannot resume a run; it can only start a new optimizer from cold moments.

## Resume the Optimizer, Scheduler, and Scaler

AdamW stores first and second moments for every parameter. After thousands of steps those moments dominate the update. Loading weights and constructing a fresh optimizer throws that history away. The next step behaves like step 0 of a new run, often with a large effective update.

::code-wrapper{language="python"}
```python
import torch
import torch.nn as nn

model = nn.Linear(4, 2)
opt = torch.optim.AdamW(model.parameters(), lr=1e-3)
sched = torch.optim.lr_scheduler.LambdaLR(opt, lambda s: 1.0)
x = torch.randn(3, 4)
for _ in range(5):
    opt.zero_grad(); model(x).pow(2).mean().backward(); opt.step(); sched.step()

torch.save({"model": model.state_dict(), "opt": opt.state_dict(),
            "sched": sched.state_dict(), "step": 5,
            "torch_rng": torch.get_rng_state()}, "/tmp/train_resume.pt")

model2 = nn.Linear(4, 2)
opt2 = torch.optim.AdamW(model2.parameters(), lr=1e-3)
sched2 = torch.optim.lr_scheduler.LambdaLR(opt2, lambda s: 1.0)
blob = torch.load("/tmp/train_resume.pt", map_location="cpu", weights_only=True)
model2.load_state_dict(blob["model"]); opt2.load_state_dict(blob["opt"])
sched2.load_state_dict(blob["sched"]); torch.set_rng_state(blob["torch_rng"])
print(blob["step"], int(opt2.state[model2.weight]["step"]))
```
::

Keep `weights_only=True` for this checkpoint: it stores tensors, nested optimizer state, and Python scalars. Prefer splitting anyway: safetensors for weights, a second file for trainer state that you wrote yourself. Also restore the GradScaler state dict on the fp16 path.

**Tricky**: `opt.load_state_dict` maps state by **parameter order**, then by name in recent versions. If you resume into a model whose parameter list changed (tied weights broken, a new adapter, a renamed module), moments attach to the wrong tensors or the load raises. Print `model.state_dict().keys()` on both sides before a long resume.

Also restore:

- global step, so the schedule in [chapter 18](/llm/18-optimizers-schedules-and-dynamics) continues
- GradScaler scale and growth tracker, for fp16
- data-loader offset or epoch, so you do not replay the same tokens
- CUDA RNG if you train on GPU (`torch.cuda.get_rng_state_all()`)

Log the **unscaled** loss. After you divide by `K` for accumulation, multiply the logged value back by `K`. Otherwise the dashboard shows a loss `K` times too small.

## Tips & Tricks

- Prefer **bf16 autocast** on hardware that supports it. Keep GradScaler for fp16.
- Keep optimizer state in **fp32**. Casting Adam moments to fp16 is a common source of stalled training.
- Divide the micro-batch **mean** loss by `K`. If token counts differ, accumulate a **sum** and divide by the total token count once.
- Call `scaler.unscale_(opt)` before `clip_grad_norm_` on the fp16 path.
- Checkpoint **blocks**, and only in `model.training`. Recompute under the same autocast dtype.
- Save weights with safetensors. Save optimizer, scheduler, scaler, step, and RNG in a trainer checkpoint you control.
- Load unknown `.pt` files with `weights_only=True`. Treat `weights_only=False` as running the file author's code.
- After resume, run one step and compare loss to the pre-crash log. A jump of several tenths usually means missing optimizer state or a reset schedule.

## Edge Cases & Gotchas

- **fp16 overflow** — a logit of `1e5` becomes Inf in fp16. Softmax then yields NaN. bf16 holds that value.
- **fp16 underflow** — gradients near `1e-8` become zero without loss scaling. The model appears to train because large gradients still flow.
- **Scaler skip** — `scaler.step` may skip the optimizer. Still call `scaler.update()`. Still zero the gradients. Still advance your micro-batch counter consistently.
- **Accumulation and BatchNorm** — GPT uses LayerNorm, which is per token. BatchNorm would see micro-batch statistics, and accumulation would not recover full-batch statistics.
- **`loss.backward()` twice** — the second call without `retain_graph=True` raises. Accumulation needs a fresh forward per micro-batch.
- **Tied embeddings** — `lm_head.weight` and `tok.weight` are one parameter. Saving both names in a naive dict can desynchronize them on load. Save `state_dict()` from the module, which records the tie.
- **CPU `GradScaler`** — CUDA fp16 is the intended path. CPU autocast is limited. Do not copy a CUDA fp16 recipe onto CPU and expect the same kernels.
- **Partial checkpoint** — `strict=False` on `load_state_dict` hides missing keys. A randomly initialized `lm_head` after a "successful" resume looks like a data bug.

## Quick Quiz

What does each line print, or which statement is true?

::code-wrapper{language="python"}
```python
import torch

print(torch.tensor(70000.0).to(torch.float16))
print(torch.tensor(70000.0).to(torch.bfloat16).float() > 0)

# Q3: fp16 training, you clip gradients before scaler.unscale_(opt).
# Q4: four micro-batches, each loss.backward() with no division by 4.
```
::

<details>
<summary>Answer</summary>

1. `tensor(inf, dtype=torch.float16)` — 70000 exceeds the fp16 maximum of 65504.
2. `True` — bf16 keeps the fp32 exponent range, so 70000 stays finite (rounded).
3. Clipping runs on **scaled** gradients. The clip threshold is effectively divided by the current loss scale, so updates shrink far more than you intended. Unscale first, then clip.
4. The accumulated gradient is about **4 times** the full-batch mean gradient. For SGD that matches a 4× learning rate. Divide each mean micro-batch loss by 4, or use a token-sum reduction.

</details>

## Key Takeaways

- fp16 has a narrow exponent range. bf16 keeps fp32 range and spends fewer bits on the mantissa.
- Use autocast for both. Use `GradScaler` for fp16. Leave the scaler off for bf16 in the usual recipe.
- Unscale fp16 gradients before clipping. Log the unscaled, un-accumulated loss.
- Gradient accumulation matches a large batch only when you scale the loss by `1/K` (or by token counts) and step once per `K` micro-batches.
- Activation checkpointing trades a recomputed forward for lower activation memory. Run it in train mode under the same autocast context.
- Resume Adam moments, the schedule, the scaler, the step counter, and RNG. Weights alone start a different run.
- Prefer safetensors for weight files. Load pickle checkpoints with `weights_only=True` unless you wrote the file and need trainer objects.
- Next: [chapter 20](/llm/20-scaling-laws-and-compute-budgets) turns these training costs into a compute budget.
