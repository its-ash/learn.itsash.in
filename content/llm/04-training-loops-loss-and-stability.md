---
title: "04 — Training Loops, Loss, and Stability"
description: "Batches, leakage, SGD vs AdamW, gradient clipping, NaNs, seeds, and the train/eval switch every later trainer reuses."
section: "Foundations"
tags: ["training", "dataloader", "adamw", "clipping", "nan", "reproducibility"]
---

# 04 — Training Loops, Loss, and Stability

Your tiny LM's training loss falls from 4.2 to 0.3 in two epochs. Validation loss sits at 3.9 and does not move. The model memorized the train file. Then you notice the validation file is a shuffle of the same lines. The loop was stable. The split was not. A training loop is a contract: sample a batch, compute a masked loss, backward, clip, step, and evaluate on data the optimizer never saw. Break any clause and the number on the screen is not a learning curve.

**Practice goal** · Write a train/val loop that reports both losses, uses `model.train()` and `model.eval()` correctly, and refuses to step if the loss is not finite.

::request-flow{steps="Sequence/Shifted pairs/Mean loss/Update" actions="Shift,Score,Step" notes="Take the three IDs 4, 8 and 2. Keep adjacent tokens from the same training example together.|Feed 4 and 8 as inputs. The desired outputs are 8 and 2, shifted by one position.|Compute negative log probability at each valid target. Exclude padding from both the sum and the denominator.|Clear old gradients, differentiate the loss, check the gradient norm and apply one optimizer step."}
::

## Quick prediction

What is wrong with this step, even if the loss looks finite?

::code-wrapper{language="python"}
```python
loss = criterion(model(x), y)
loss.backward()
opt.step()
print(float(loss))
```
::

<details>
<summary>Check your reasoning</summary>

`.grad` was never zeroed, so this step adds to leftover gradients from the previous batch. The update is not the gradient of the current loss. Also `opt.step()` ran with no `zero_grad` after it. Call `opt.zero_grad(set_to_none=True)` before `backward()`.

</details>

<details>
<summary>Compare your solution</summary>

::code-wrapper{language="python"}
```python
model.train()
opt.zero_grad(set_to_none=True)
loss = criterion(model(x), y)
if not torch.isfinite(loss):
    raise RuntimeError("non-finite loss")
loss.backward()
torch.nn.utils.clip_grad_norm_(model.parameters(), 1.0)
opt.step()
```
::

Train mode, zero, finite check, backward, clip, step. Eval uses `model.eval()` and `torch.no_grad()`, and never calls `opt.step()`.

</details>

## Dataset and DataLoader Ideas

A dataset maps an index to one example. A loader groups examples into batches, optionally shuffles, and optionally uses worker processes. You can train without `DataLoader`. You cannot train without a clear definition of "one example" and "one batch".

For a language model, one example is usually a block of token ids of length `T+1`. Input is `ids[:-1]`, target is `ids[1:]`. That shift is the next-token objective from [01](/llm/01-introduction-and-the-llm-stack) and [05](/llm/05-language-modeling-and-ngrams).

::code-wrapper{language="python"}
```python
import torch
from torch.utils.data import Dataset, DataLoader

class BlockDataset(Dataset):
    def __init__(self, ids, block):
        self.ids = torch.tensor(ids, dtype=torch.long)
        self.block = block

    def __len__(self):
        return max(0, len(self.ids) - self.block)

    def __getitem__(self, i):
        chunk = self.ids[i : i + self.block + 1]
        return chunk[:-1], chunk[1:]

ids = list(range(20))
loader = DataLoader(BlockDataset(ids, block=4), batch_size=2, shuffle=True)
x, y = next(iter(loader))
print(x.shape, y.shape)   # (2, 4) (2, 4)
print(x[0], y[0])         # y is x shifted by one position in the source stream
```
::

**Tricky**: overlapping windows. Index `i` and `i+1` share almost all tokens. `__len__` looks large. The examples are not independent. That is normal for LM pretraining. It is not a license to put overlapping windows from the same document on both sides of a split.

`shuffle=True` on the training loader. `shuffle=False` on validation, so eval is deterministic. Drop the last incomplete batch or pad it; do not mix the two policies between train and val.

::code-wrapper{language="python"}
```python
# Collate is where pad masks are born. If you pad, return the mask with the batch.
def collate(batch):
    xs, ys = zip(*batch)
    return torch.stack(xs), torch.stack(ys)
```
::

On CPU, `num_workers=0` is the sane default. Workers help I/O-bound GPU runs and add seed complexity.

## Train/Val Split and Leakage

Split **before** you fit anything that looks at the data: tokenizer merges, normalization stats, dedup hashes, hyperparameter search. A tokenizer trained on the full corpus has seen validation strings. That leak is small for BPE counts and large for "I tuned until val perplexity looked good, then reported val perplexity".

::code-wrapper{language="python"}
```python
import hashlib

def doc_split(docs, val_frac=0.1, seed=0):
    train, val = [], []
    for d in docs:
        h = int(hashlib.md5(f"{seed}:{d}".encode()).hexdigest(), 16)
        (val if (h % 1000) < int(val_frac * 1000) else train).append(d)
    return train, val
```
::

Hash the document, not the line number. Near-duplicates must share a split. If the same paragraph appears twice with one character changed, a random line split puts one copy in train and one in val. Val loss then measures memorization.

**Tricky**: splitting after you concatenate everything into one id stream. A window that straddles the cut contains tokens from both sides. Split documents first, then tokenize, then window inside each split.

Never report the best val score from a sweep as if it were a test score. Keep a third file, or stop calling the tuned split "held out".

## The Loop

::code-wrapper{language="python"}
```python
import torch
import torch.nn.functional as F

def run_epoch(model, loader, opt=None, clip=1.0):
    train = opt is not None
    model.train(train)
    total, ntok = 0.0, 0
    ctx = torch.enable_grad() if train else torch.no_grad()
    with ctx:
        for x, y in loader:
            logits = model(x)                       # (B, T, V)
            B, T, V = logits.shape
            loss = F.cross_entropy(logits.reshape(B * T, V), y.reshape(B * T))
            if train:
                if not torch.isfinite(loss):
                    raise RuntimeError("non-finite train loss")
                opt.zero_grad(set_to_none=True)
                loss.backward()
                torch.nn.utils.clip_grad_norm_(model.parameters(), clip)
                opt.step()
            n = y.numel()
            total += float(loss) * n
            ntok += n
    return total / max(ntok, 1)
```
::

Weight the logged loss by token count. A mean of batch means is wrong when the last batch is smaller.

`cross_entropy` here assumes no pad. If you pad, pass `ignore_index` and count only valid tokens. Chapter [02](/llm/02-math-for-language-models) is the reduction.

## SGD vs AdamW

SGD updates `θ ← θ - lr * g`. It needs a well-scaled `lr` and often momentum. Adam keeps per-parameter first and second moment estimates and adapts the step. AdamW applies weight decay as a decoupled shrink, not as L2 inside the adaptive gradient. For transformer LMs, AdamW is the default starting point.

::code-wrapper{language="python"}
```python
import torch

p = torch.nn.Parameter(torch.tensor([1.0, -2.0]))
sgd = torch.optim.SGD([p], lr=0.1, momentum=0.9)
adamw = torch.optim.AdamW([p], lr=3e-4, weight_decay=0.01)
print(sgd, adamw)
```
::

**Tricky**: `Adam` with `weight_decay` is not AdamW. In PyTorch, `AdamW` decouples decay from the adaptive step. Do not swap them and expect the same run.

Learning rate is not portable across batch size, width, or optimizer. A rate that trains a 2-layer CPU model can explode a deeper one. Warmup exists because Adam's second-moment estimate is unreliable in the first steps. This chapter uses a constant rate so you can see instability. Schedules come later.

::code-wrapper{language="python"}
```python
# One parameter, two optimizers, same gradient. Steps differ.
def step_once(opt_cls, **kw):
    w = torch.nn.Parameter(torch.tensor([0.0]))
    opt = opt_cls([w], **kw)
    loss = (w - 1.0) ** 2
    loss.backward()
    opt.step()
    return float(w)

print(step_once(torch.optim.SGD, lr=0.1))                 # 0.2
print(step_once(torch.optim.AdamW, lr=0.1, weight_decay=0.0))  # ~0.1, adaptive
```
::

Adam's first step is approximately `lr` in magnitude, almost independent of gradient size, until moments warm up. That is useful and dangerous: a huge first gradient still moves by about `lr`.

## Gradient Clipping and Loss Scale

Clip the **global** norm of all gradients:

`if ||g|| > c: g ← g * (c / ||g||)`

::code-wrapper{language="python"}
```python
import torch

g = torch.tensor([3.0, 4.0])     # norm 5
c = 1.0
n = g.norm()
g_clipped = g * (c / n) if n > c else g
print(float(g_clipped.norm()))   # 1.0
```
::

Clip after `backward()` and before `step()`. Clip after unscaling if you use mixed-precision loss scaling. Clipping does not fix a loss that is already `nan`. It limits one exploding batch.

Loss scaling (fp16 training) multiplies the loss by a large factor so small gradients do not underflow to zero in float16, then divides the gradients before the optimizer step. If you forget to unscale before clipping, you clip the scaled grads and the threshold means something else. bf16 usually does not need a scaler. Mixed precision is a later chapter; the rule here is: know whether your backward saw a scaled loss.

::code-wrapper{language="python"}
```python
# Gradient accumulation: scale the loss so the mean matches a large batch.
accum = 4
opt.zero_grad(set_to_none=True)
for i, (x, y) in enumerate(loader):
    loss = F.cross_entropy(model(x).reshape(-1, V), y.reshape(-1)) / accum
    loss.backward()
    if (i + 1) % accum == 0:
        torch.nn.utils.clip_grad_norm_(model.parameters(), 1.0)
        opt.step()
        opt.zero_grad(set_to_none=True)
```
::

If you forget to divide by `accum`, you take a step `accum` times too large. If you clip every micro-batch instead of every optimizer step, you change the algorithm.

## NaN Sources

A `nan` loss is a symptom. Common causes:

- Softmax overflow from un-normalized logits. Fix the math, chapter [02](/llm/02-math-for-language-models).
- Learning rate too high: weights become `inf`, next forward is `nan`.
- `log(0)` from `log(softmax(x))` after underflow.
- Division by zero: empty valid-token count, zero vector norm, temperature 0.
- `0 * inf` from a careless mask.
- Integer overflow is rare in PyTorch ids; float overflow is not.
- Corrupt batch: `nan` already in the input features. Token ids should be integers.

::code-wrapper{language="python"}
```python
import torch

logits = torch.tensor([90.0, 0.0, 0.0], dtype=torch.float32)
p = torch.softmax(logits, dim=0)          # stable in PyTorch
print(p)
bad = torch.exp(logits) / torch.exp(logits).sum()
print(bad)                                # nan — overflow then inf/inf
```
::

When you see `nan`, stop. Print `loss`, `logits.max()`, `grad` norms, and whether any parameter is non-finite. Do not "skip the batch" in a loop that then reports a pretty average.

::code-wrapper{language="python"}
```python
def assert_finite(model, loss):
    if not torch.isfinite(loss):
        raise RuntimeError("loss")
    for n, p in model.named_parameters():
        if p.grad is not None and not torch.isfinite(p.grad).all():
            raise RuntimeError(f"grad {n}")
        if not torch.isfinite(p).all():
            raise RuntimeError(f"param {n}")
```
::

## Seeds and Reproducibility

Set seeds for Python, NumPy, and PyTorch. Disable nondeterministic algorithms if you need bitwise repeatability, and accept that some GPU kernels will then slow down or refuse to run.

::code-wrapper{language="python"}
```python
import os, random
import numpy as np
import torch

def seed_all(seed):
    os.environ["PYTHONHASHSEED"] = str(seed)
    random.seed(seed)
    np.random.seed(seed)
    torch.manual_seed(seed)
    torch.cuda.manual_seed_all(seed)
```
::

`DataLoader(shuffle=True)` needs a `generator` if you want the same order:

::code-wrapper{language="python"}
```python
g = torch.Generator()
g.manual_seed(0)
loader = DataLoader(BlockDataset(ids, 4), batch_size=2, shuffle=True, generator=g)
```
::

Reproducibility is not the same as correctness. A deterministic leak is still a leak. Use seeds so a NaN on step 17 happens again while you debug.

Dropout, if present, makes train-mode forwards stochastic. Eval mode turns dropout off. Comparing two train-mode losses without a seed is noise.

## `model.train()` vs `model.eval()`

`train()` and `eval()` flip module flags. They do not freeze weights. Dropout and batch-norm read the flag. LayerNorm does not change behavior between the two, but dropout does. A transformer with dropout evaluated in train mode reports a pessimistic, noisy loss.

::code-wrapper{language="python"}
```python
import torch.nn as nn

drop = nn.Dropout(0.5)
x = torch.ones(8)
drop.train(); print(drop(x))
drop.eval();  print(drop(x))   # all ones
```
::

Always pair eval with `no_grad()`. Building a graph on the val set wastes memory and can OOM a run that trained fine.

::code-wrapper{language="python"}
```python
model.eval()
with torch.no_grad():
    val_loss = run_epoch(model, val_loader, opt=None)
model.train()
```
::

If `run_epoch` already sets `model.train(opt is not None)`, the outer `eval()` is redundant but harmless. What is not harmless is calling `opt.step()` during validation.

## Putting a Tiny Run Together

::code-wrapper{language="python"}
```python
import torch.nn as nn

class TinyLM(nn.Module):
    def __init__(self, V, d=32):
        super().__init__()
        self.emb = nn.Embedding(V, d)
        self.out = nn.Linear(d, V)
    def forward(self, x):
        return self.out(self.emb(x))

# ids, train/val loaders, model, AdamW, then:
# for epoch in range(5):
#     tr = run_epoch(model, train_loader, opt)
#     va = run_epoch(model, val_loader, opt=None)
#     print(epoch, tr, va)
```
::

This model has no context mixing. It is a unigram-with-embeddings baseline. If train loss falls and val loss does not, you still learned the loop. Sequence models start at [07](/llm/07-recurrent-networks-and-bptt). The full trainer is [16](/llm/16-gpt-from-scratch). Backprop details are in [03](/llm/03-neural-networks-and-backpropagation).

Log train loss, val loss, grad norm, learning rate, and tokens seen. A single training-loss curve cannot show leakage or a dead eval mode.

## Tips & Tricks

- `zero_grad(set_to_none=True)` saves memory and makes "forgot to backward" show up as `None` rather than a stale tensor.
- Weight logged loss by token count. Last-batch size lies.
- Hash documents into splits. Do not split a concatenated id stream.
- Clip global norm, after unscale, once per optimizer step.
- Raise on non-finite loss. Skipping NaN batches hides the first bad step.
- Seed the DataLoader generator, not only `torch.manual_seed`.
- Keep a one-batch overfit test: if the model cannot drive train loss near zero on 32 tokens, the loop or the labels are wrong.

## Edge Cases & Gotchas

- **Stale grads.** Missing `zero_grad` accumulates. Looks like a high learning rate.
- **Val in train mode.** Dropout makes val loss noisy and high. You "fix" it with more regularization you did not need.
- **Leak after concat.** Windows straddle the cut. Val tokens appeared in train inputs.
- **Tokenizer fit on all data.** Mild leak for counts; still the wrong protocol.
- **Adam vs AdamW decay.** Same `weight_decay` argument, different update.
- **Clip before unscale.** Threshold applied to scaled grads.
- **Mean of means.** Unequal batch sizes bias the epoch loss.
- **`ignore_index` and empty rows.** All-pad batch → `nan` mean.
- **`eval()` without `no_grad()`.** Memory grows on the validation pass.
- **Shuffle on val.** Eval numbers jitter; you cannot compare epochs.

## Quick Quiz

Train loss is 0.4. Val loss is 0.41. You then find this split:

::code-wrapper{language="python"}
```python
ids = list(range(1000))
train_ids = ids[:900]
val_ids = ids[850:]     # overlap 850..899
```
::

<details>
<summary>Answer</summary>

The split leaks 50 tokens, and every overlapping window near the cut shares context. Close train and val losses do not show generalization. Split by document before windowing, with no shared span.

::code-wrapper{language="python"}
```python
train_ids = ids[:850]
val_ids = ids[850:]     # still weak if windows were cut from one stream of one document
```
::

Even a clean index cut is wrong if `ids` is one concatenated corpus and a document crosses 850. Split documents, then tokenize.

</details>

## Key Takeaways

- A batch is shifted token blocks. Overlap is normal; leakage across the split is not.
- Fit tokenizers and tune hyperparameters without looking at the reported held-out set.
- Zero grads, check finiteness, backward, clip, step. Eval never steps.
- AdamW is the usual LM optimizer. SGD is the baseline you should still be able to run.
- NaNs come from overflow, empty reductions, bad masks, and exploded weights. Stop and print.
- Seeds, `train()`/`eval()`, and token-weighted logs make the curves mean something.
