---
title: "18 — Optimizers, Schedules, and Dynamics"
description: "AdamW vs Adam, weight-decay exclusions, warmup, cosine and linear decay, batch size vs learning rate, gradient accumulation, loss spikes, and gradient-norm telemetry."
section: "Building a GPT"
tags: ["adamw", "warmup", "cosine-decay", "weight-decay", "gradient-norm", "batch-size"]
---

# 18 — Optimizers, Schedules, and Dynamics

You train the tiny GPT from [16 — GPT from Scratch](/llm/16-gpt-from-scratch) with Adam, learning rate `3e-3`, no warmup, and weight decay on every parameter. Loss falls for a few dozen steps, then spikes. The global gradient norm jumped on the previous step. The data pipeline is unchanged. The update rule, the schedule, and the decay groups decide whether those gradients become a stable run or a NaN.

**Practice goal** · Split parameters into decay and no-decay groups, then compute the learning rate at each step of warmup plus cosine decay.

::request-flow{steps="Gradient/Moment estimates/Learning rate/Parameter step" actions="Accumulate,Schedule,Apply" notes="Measure the gradient after aggregating a complete update. A spike can reflect one unusual batch.|Adam tracks running first and second moments. Bias correction matters most near initialization.|Warm up by optimizer steps. Changing gradient accumulation changes how many tokens each step represents.|Apply the adaptive step and decoupled weight decay with AdamW. Restore moments and scheduler position when resuming."}
::

## Quick prediction

AdamW uses `lr = 1e-3` and `weight_decay = 0.1`. A bias parameter has gradient `0` on this step. Does AdamW still change that bias? Does Adam with L2 regularization change it?

::code-wrapper{language="python"}
```python
# bias.grad is 0
# AdamW:  p = p - lr * (adam_update + weight_decay * p)   ? 
# Adam+L2: gradient := gradient + weight_decay * p, then Adam
```
::

<details>
<summary>Check your reasoning</summary>

AdamW still shrinks the bias toward zero because decay is applied to the parameter, not mixed into the gradient. Classic Adam with L2 adds `weight_decay * p` to the gradient, so a zero task gradient still produces a nonzero Adam update, and Adam's second-moment scaling changes how that decay behaves. For GPT training, use AdamW and usually **exclude** biases from decay entirely.

</details>

<details>
<summary>Compare your solution</summary>

::code-wrapper{language="python"}
```python
import torch

p = torch.nn.Parameter(torch.tensor([2.0]))
opt = torch.optim.AdamW([p], lr=1e-3, weight_decay=0.1)
p.grad = torch.zeros_like(p)
opt.step()
print(p.item())    # slightly below 2.0 — decay moved it

p = torch.nn.Parameter(torch.tensor([2.0]))
opt = torch.optim.Adam([p], lr=1e-3, weight_decay=0.1)  # L2-style in Adam
p.grad = torch.zeros_like(p)
opt.step()
print(p.item())    # also moves, but through Adam's moments
```
::

The two updates are not the same. Do not treat `Adam(..., weight_decay=0.1)` as AdamW.

</details>

## AdamW vs Adam

Adam keeps a first moment (mean of gradients) and a second moment (mean of squared gradients) per parameter. The update divides by the square root of the second moment, so rarely used coordinates can still move.

**Adam + L2** adds `wd * p` to the gradient. That term then enters the moments. Parameters with large historical gradients get a smaller effective decay.

**AdamW** applies decay as a separate shrink of the weights after (or alongside) the Adam step. Decay strength is not rewritten by the second moment.

::code-wrapper{language="python"}
```python
import torch

model = torch.nn.Linear(8, 8)
opt = torch.optim.AdamW(model.parameters(), lr=3e-4, betas=(0.9, 0.95), weight_decay=0.1)
# betas: GPT-style runs often use 0.9 and 0.95 rather than 0.999
```
::

`betas[1] = 0.95` makes the second moment forget faster than the default `0.999`. That can help when gradient scale changes during warmup. Copy the betas from the recipe you claim to follow.

AdamW does not replace gradient clipping, a correct loss, or sane init from [17 — Initialization and Residual Scaling](/llm/17-initialization-and-residual-scaling). It is the default optimizer for dense GPT pretraining because it handles heterogeneous gradient scales better than plain SGD on these models.

SGD with momentum can train transformers with careful schedules. If your GPT loss does not move under SGD, switch to AdamW before you rewrite the model.

## Weight Decay Exclusions

Weight decay is a prior that large weights are costly. It is usually applied to **matrices**: attention projections, FFN weights, and sometimes embeddings. It is usually **not** applied to:

- biases
- LayerNorm / RMSNorm weights and biases
- sometimes embeddings, depending on the recipe

::code-wrapper{language="python"}
```python
def adamw_groups(model, weight_decay):
    decay, no_decay = [], []
    for name, p in model.named_parameters():
        if not p.requires_grad:
            continue
        if p.ndim < 2 or name.endswith(".bias") or "ln" in name or "norm" in name:
            no_decay.append(p)
        else:
            decay.append(p)
    return [
        {"params": decay, "weight_decay": weight_decay},
        {"params": no_decay, "weight_decay": 0.0},
    ]

# opt = torch.optim.AdamW(adamw_groups(model, 0.1), lr=3e-4, betas=(0.9, 0.95))
```
::

The `ndim < 2` rule catches biases and 1-D norm weights. Name checks catch modules whose names do not contain `ln`. Print the two groups and their parameter counts before the first step. A bug that puts every parameter in `no_decay` silently disables decay. A bug that decays LayerNorm scales can fight the norm.

::code-wrapper{language="python"}
```python
groups = adamw_groups(model, 0.1)
n_decay = sum(p.numel() for p in groups[0]["params"])
n_nodecay = sum(p.numel() for p in groups[1]["params"])
print(n_decay, n_nodecay)
```
::

Tied embedding/LM-head weights must appear **once**. If both modules list the same tensor, `named_parameters()` by default yields it once. If you built groups from `modules()` carelessly, you can insert the tied weight twice and decay it twice.

Weight decay is not a substitute for dropout. Large pretrained GPTs often use decay and little or no dropout. Tiny overfit demos may use dropout and small decay. Do not copy both from different recipes without measuring.

## Warmup

At step 0, Adam's second-moment estimates are empty. A large learning rate on the first updates can throw the model into a bad region. **Warmup** starts the LR near zero and raises it to the peak over a fixed number of steps.

::code-wrapper{language="python"}
```python
def lr_warmup(step, warmup_steps, peak_lr):
    if warmup_steps <= 0:
        return peak_lr
    if step < warmup_steps:
        return peak_lr * (step + 1) / warmup_steps
    return peak_lr

print([round(lr_warmup(s, 4, 1e-3), 6) for s in range(6)])
# rises across 4 steps, then stays at peak until decay begins
```
::

Linear warmup is the usual choice. The first step uses a small fraction of peak LR, not zero, unless you intend a no-op first step.

Warmup length is counted in **optimizer steps**, not micro-batches. If you accumulate gradients, one optimizer step is several forward passes. Mixing those units makes warmup 8× too short or too long.

::code-wrapper{language="python"}
```python
# BAD: warmup_steps = 2000 microbatches while accum = 8
# GOOD: decide optimizer-step count, then convert if you log microbatches
```
::

Deep models and large peak LRs need warmup more than a 2-layer CPU demo. A tiny overfit test can run without warmup. A real pretraining run that NaNs in the first hundred steps should add warmup before you change the architecture.

## Cosine and Linear Decay

After warmup, the LR usually **decays** toward a floor (often 10% of peak, or a small constant). Two common shapes:

- **linear decay** — straight line from peak to floor
- **cosine decay** — half-cosine from peak to floor, slower at the start and end

::code-wrapper{language="python"}
```python
import math

def lr_schedule(step, warmup, total, peak, floor_ratio=0.1, kind="cosine"):
    if step < warmup:
        return peak * (step + 1) / max(warmup, 1)
    if step >= total:
        return peak * floor_ratio
    progress = (step - warmup) / max(total - warmup, 1)
    floor = peak * floor_ratio
    if kind == "linear":
        return peak + (floor - peak) * progress
    # cosine
    cosine = 0.5 * (1.0 + math.cos(math.pi * progress))
    return floor + (peak - floor) * cosine

for s in (0, 10, 50, 90, 100):
    print(s, lr_schedule(s, warmup=10, total=100, peak=3e-4))
```
::

`total` is the planned number of optimizer steps. If you stop early, you never reach the floor. If you train past `total` without extending the schedule, a naive implementation may jump or stick. Define the behavior after `total` explicitly.

::code-wrapper{language="python"}
```python
def set_lr(opt, lr):
    for group in opt.param_groups:
        group["lr"] = lr

# each optimizer step:
# set_lr(opt, lr_schedule(step, warmup, total, peak))
# opt.step()
```
::

Cosine is popular for GPT pretraining because the LR stays relatively high through the middle of the run and eases down at the end. Linear decay is simpler to reason about. Neither repairs a peak LR that is already too high.

Log the LR every step or every few steps. A schedule bug is invisible in the loss until it is expensive.

## Batch Size vs Learning Rate

The batch size is the number of tokens (or sequences) that contribute to one optimizer step. Larger batches average more gradient noise. The peak LR that works at one batch size often fails at another.

A common heuristic is to scale LR with batch size: linear scaling or square-root scaling. Treat that as a starting guess, not a law. Transformer pretraining also depends on warmup, Adam moments, and token packing.

::code-wrapper{language="python"}
```python
def tokens_per_step(batch_seqs, seq_len, accum, world_size=1):
    return batch_seqs * seq_len * accum * world_size

print(tokens_per_step(8, 1024, accum=4, world_size=2))
```
::

Count **tokens**, not sequences, when sequence length changes. Doubling `block_size` at fixed sequence batch doubles tokens per step and changes the gradient estimate.

If you increase batch size and keep LR fixed, training can become more stable and sometimes slower in wall-clock progress per token. If you increase LR with batch size and skip warmup, the first steps can spike. Change one of {batch, LR, warmup} at a time.

This course does not quote published optimal LRs for named models. Sweep a small grid on your width and batch, and keep the run that stays finite with a falling loss.

## Gradient Accumulation Interaction

Gradient accumulation runs several micro-batches, sums or averages their gradients, then calls `opt.step()`. It simulates a larger batch when memory cannot hold that batch.

::code-wrapper{language="python"}
```python
def train_accum(model, opt, microbatches, accum):
    model.train()
    opt.zero_grad(set_to_none=True)
    total = 0.0
    for i, (x, y) in enumerate(microbatches):
        _, loss = model(x, y)
        (loss / accum).backward()          # average, not sum
        total += loss.item()
        if (i + 1) % accum == 0:
            opt.step()
            opt.zero_grad(set_to_none=True)
    return total / len(microbatches)
```
::

Divide the loss by `accum` before `backward`. If you forget, the accumulated gradient is `accum` times too large, which is the same as multiplying the LR by `accum`.

The schedule must advance on optimizer steps. Warmup of 1000 means 1000 `opt.step()` calls, which is `1000 * accum` micro-batches.

::code-wrapper{language="python"}
```python
# micro_step counts forward/backward
# if (micro_step + 1) % accum == 0:
#     opt_step += 1
#     set_lr(opt, lr_schedule(opt_step, ...))
#     opt.step()
```
::

Do not clip on every micro-batch unless you intend a different algorithm. Clip the accumulated gradient once, before `opt.step()`. Clipping is in the earlier training-loop chapter; the interaction here is that accumulation changes the tensor you clip.

Uneven last accumulation (leftover micro-batches) needs the same averaging policy. Dropping the remainder is simpler than a partial step with a different scale.

More detail on accumulation with mixed precision is in [19 — Mixed Precision, Accumulation, and Checkpointing](/llm/19-mixed-precision-accumulation-checkpointing).

## Loss Spikes

A **loss spike** is a sudden rise after a period of healthy decline. Causes include:

- a bad batch (corrupt tokens, extreme lengths, wrong labels)
- LR too high for the current curvature
- skipped warmup
- gradient explosion after a long stable stretch
- data-mixture shift when a new shard starts
- non-finite activations from overflow

::code-wrapper{language="python"}
```python
def is_spike(loss, ema, factor=1.5):
    return loss > factor * ema

ema = None
# after each step:
# ema = loss if ema is None else 0.98 * ema + 0.02 * loss
# if is_spike(loss, ema): log batch ids, lr, grad_norm
```
::

When a spike hits, log the learning rate, global grad norm, whether clipping fired, and a hash of the batch. Reload the last good checkpoint if the spike becomes NaN. Skipping a single bad batch is reasonable if you can prove the batch is corrupt. Silently skipping every hard batch biases the data.

Do not immediately raise warmup and lower LR and change the tokenizer in one edit. Restore the last finite checkpoint, reproduce the spike, then change one control.

Init problems often spike at the **start**. Data or LR problems often spike **later**, sometimes at a shard boundary. The step index is evidence.

## Gradient Norms as Telemetry

The global gradient norm is a single number per optimizer step: the L2 norm of all parameter gradients concatenated. It is the cheapest health signal after the loss.

::code-wrapper{language="python"}
```python
import torch

def grad_global_norm(model):
    total = 0.0
    for p in model.parameters():
        if p.grad is not None:
            total += p.grad.detach().float().pow(2).sum().item()
    return total ** 0.5

# after backward, before clip:
# gn = grad_global_norm(model)
# torch.nn.utils.clip_grad_norm_(model.parameters(), max_norm=1.0)
```
::

Healthy runs show a grad norm that may be high at the start, then settles into a band. Watch for:

- **sudden 10× jumps** — often precede a loss spike
- **clipping every step** — peak LR or init scale is too high, or `max_norm` is too low
- **norm near zero** — frozen parameters, detached graph, or LR schedule stuck at 0
- **NaN norm** — already non-finite gradients; stop and inspect the last finite step

::code-wrapper{language="python"}
```python
def clip_and_log(model, max_norm=1.0):
    gn = torch.nn.utils.clip_grad_norm_(model.parameters(), max_norm)
    return float(gn)    # pre-clip norm
```
::

`clip_grad_norm_` returns the norm **before** clipping. Log that value. If you log after clipping, every large step looks like `max_norm` and you lose the spike magnitude.

Per-layer norms help when the global norm jumps. A single block with a huge norm points to that block's residual write or a bad batch that only some positions use. Global telemetry tells you **when**. Per-layer telemetry tells you **where**.

## Tips & Tricks

- Build AdamW param groups once, print counts, and assert the tied weight appears in exactly one group.
- Advance the LR schedule on optimizer steps. Write `opt_step` in the log line next to `micro_step`.
- Divide accumulated loss by `accum` before backward. Assert gradient scale by comparing one full batch to `accum` micro-batches on a tiny model.
- Log `loss`, `lr`, `grad_norm_preclip`, and `clip_fired` together. One of those four usually explains a spike.
- After a NaN, do not resume from the NaN checkpoint. Load the last finite weights and optimizer state.
- Sweep peak LR on a short run before a long run. A schedule cannot save a peak that explodes at step 20.

## Edge Cases & Gotchas

- **`Adam` vs `AdamW`** — `weight_decay` on `torch.optim.Adam` is L2 in the gradient. Use `AdamW` for decoupled decay.
- **Decay on norms** — shrinking LayerNorm scales changes the residual stream. Exclude 1-D norm parameters unless the recipe says otherwise.
- **Tied weights in two groups** — double decay and double Adam state. Use `named_parameters()`.
- **Warmup in micro-batches** — accumulation makes warmup finish too early.
- **Schedule `total` shorter than the run** — LR hits the floor early or the code indexes past the plan.
- **Forgetting `/ accum`** — effective LR multiplies by the accumulation count.
- **Clipping every micro-batch** — not the same as clipping the accumulated gradient.
- **`betas=(0.9, 0.999)` copied from vision** — many GPT recipes use `0.95` for the second moment. Mismatch changes dynamics.
- **Zero LR from a finished schedule** — resuming with `step >= total` can freeze training if the schedule returns the floor or zero without a resume policy.
- **Grad norm after `zero_grad`** — you will log zeros and miss the spike. Measure after backward, before the next clear.

## Quick Quiz

You accumulate 8 micro-batches, forget to divide the loss by 8, warmup for 100 **micro-batches**, and apply Adam with `weight_decay=0.1` to all parameters including LayerNorm. Loss spikes at optimizer step 20. What should you fix first?

<details>
<summary>Answer</summary>

Fix the update contract before retuning the architecture.

1. Switch to AdamW and exclude LayerNorm and biases from decay.
2. Divide each micro-batch loss by 8 so the accumulated gradient matches a mean, not a sum. The forgotten divide made the effective step 8× larger.
3. Count warmup in optimizer steps. 100 micro-batches is only 12.5 optimizer steps, so warmup ended before step 20. Set warmup in optimizer steps and lengthen it if the peak LR is high.

Then log pre-clip grad norms. If the spike remains after these three fixes, inspect the batch at that step and the peak LR.

</details>

## Key Takeaways

- AdamW decouples weight decay from Adam's second-moment scaling. `Adam(weight_decay=...)` does not.
- Decay matrices. Usually exclude biases and norm parameters. Keep tied weights in one group.
- Warm up the learning rate, then decay with cosine or linear schedules counted in optimizer steps.
- Batch size, token count, and LR interact. Change one at a time and measure.
- Gradient accumulation must average the loss and step the schedule once per optimizer update.
- Loss spikes need logs of LR, batch identity, and pre-clip grad norms. Resume from the last finite checkpoint.
- Next systems constraints — mixed precision, accumulation, and checkpointing — are in [19 — Mixed Precision, Accumulation, and Checkpointing](/llm/19-mixed-precision-accumulation-checkpointing).
