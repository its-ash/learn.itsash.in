---
title: "02 — Math for Language Models"
description: "Vectors, matmul shapes, broadcasting, softmax, log-sum-exp, and cross-entropy — the numerical core of every later chapter."
section: "Foundations"
tags: ["math", "vectors", "matmul", "softmax", "cross-entropy", "numerics"]
---

# 02 — Math for Language Models

You implement a two-layer net. Training loss prints `nan` on step 3. The weights look ordinary. The bug is a softmax written as `exp(logits) / exp(logits).sum()` on logits whose max is 90. In float32, `exp(90)` overflows to `inf`, `inf/inf` is `nan`, and the rest of the stack is innocent. Language-model math is mostly linear algebra plus a handful of reductions. The reductions are where silent failures live.

**Practice goal** · Rewrite an unstable softmax + log loss so it stays finite on logits `[1000, 1001, 999]`, and check that the probabilities still sum to 1.

::request-flow{steps="Features/Linear map/Logits/Probabilities" actions="Multiply,Score,Normalize" notes="Represent one token with three features. Keep the feature dimension last so batches use the same operation.|Multiply a row of width 3 by a matrix with 3 rows and 2 columns. Each column describes one candidate.|Two scores such as 2 and 1 can be negative or exceed one. Only their difference matters to softmax.|Subtract the maximum before exponentiating. Dividing by the sum gives about 73% and 27% here."}
::

## Quick prediction

What does this print, and why is the second line a trap?

::code-wrapper{language="python"}
```python
import numpy as np
a = np.array([1.0, 2.0, 3.0])
b = np.array([10.0, 20.0, 30.0])
print(a + b)
print(a + np.array([[10.0], [20.0], [30.0]]))
```
::

<details>
<summary>Check your reasoning</summary>

First line: `[11. 22. 33.]`. Second line: a `(3, 3)` matrix, not a length-3 vector. `a` has shape `(3,)`. The column has shape `(3, 1)`. Broadcasting stretches both to `(3, 3)`. No error is raised. A bias add that "works" can still be the wrong tensor.

</details>

<details>
<summary>Compare your solution</summary>

::code-wrapper{language="python"}
```python
import numpy as np
W = np.ones((2, 3))          # (out, in) if you use x @ W.T later
x = np.array([1.0, 2.0, 3.0])
print((x @ W.T).shape)       # (2,)
print((W @ x).shape)         # (2,)
print((x @ W).shape)         # error: (3,) @ (2, 3)
```
::

`x @ W.T` and `W @ x` both yield `(2,)`. `x @ W` fails because inner dimensions 3 and 2 disagree. Shape errors that do *not* fail are more dangerous than the ones that throw.

</details>

## Vectors, Norms, and Axes

A token embedding is a vector in `R^d`. A batch of them is a matrix. Language models almost never operate on a single unnamed list of numbers; they operate on tensors with named axes: batch `B`, time `T`, channel `d`, vocab `V`.

::code-wrapper{language="python"}
```python
import numpy as np

v = np.array([3.0, 4.0])
print(np.linalg.norm(v))          # 5.0  — L2
print(np.abs(v).sum())            # 7.0  — L1
print(v / np.linalg.norm(v))      # unit vector
```
::

The L2 norm is `sqrt(sum_i v_i^2)`. Cosine similarity divides by both norms. If you forget the norms, you are computing a dot product, which mixes direction and length. Length often tracks frequency, not meaning. Chapter [06](/llm/06-embeddings-and-representation-geometry) returns to that trap.

**Tricky**: `np.linalg.norm` on a matrix defaults to a matrix norm, not row-wise L2.

::code-wrapper{language="python"}
```python
import numpy as np
X = np.array([[3.0, 4.0], [0.0, 5.0]])
print(np.linalg.norm(X))                 # Frobenius: sqrt(9+16+0+25) = sqrt(50)
print(np.linalg.norm(X, axis=1))         # [5. 5.] — per-row L2, what you usually want
```
::

Always pass `axis=` when you mean "per example" or "per token".

## Matrix Multiply and Shape Discipline

If `X` is `(B, d_in)` and `W` is `(d_in, d_out)`, then `X @ W` is `(B, d_out)`. Each output row is a linear combination of input features. A linear layer in a transformer is this operation, plus a bias.

::code-wrapper{language="python"}
```python
import numpy as np

B, T, d, V = 2, 4, 8, 11
h = np.random.randn(B, T, d)     # hidden states
W = np.random.randn(d, V)        # unembedding
logits = h @ W                   # (B, T, V) — NumPy matmul broadcasts batch dims
print(logits.shape)
```
::

`h @ W` works because the last axis of `h` matches the first axis of `W`. The leading axes ride along. That is convenient and easy to misuse: a weight stored as `(V, d)` needs a transpose.

::code-wrapper{language="python"}
```python
# PyTorch nn.Linear stores weight as (out_features, in_features)
import torch
import torch.nn as nn

lin = nn.Linear(8, 11, bias=False)
print(lin.weight.shape)                  # (11, 8)
h = torch.randn(2, 4, 8)
print(lin(h).shape)                      # (2, 4, 11) — applies h @ W.T
print((h @ lin.weight.T).shape)          # same
```
::

Write the shapes in a comment the first time you wire a new tensor. After that, assert them.

## Broadcasting Bugs

Broadcasting aligns shapes from the **right**. Dimensions are compatible if they are equal or one of them is 1.

::code-wrapper{language="python"}
```python
import numpy as np

logits = np.zeros((2, 4, 11))    # (B, T, V)
bias = np.arange(11)             # (V,)
print((logits + bias).shape)     # (2, 4, 11) — intended

bad = np.arange(4)               # (T,) — wrong axis
# print((logits + bad).shape)    # ValueError: (2, 4, 11) vs (4,)
```
::

`(2, 4, 11) + (4,)` aligns `4` with `11` and throws. The silent case is `T == V`: a length-`T` vector then adds cleanly and still hits the wrong axis.

::code-wrapper{language="python"}
```python
import numpy as np

scores = np.ones((2, 3, 3))      # (B, T, T) attention scores
# Want to mask key positions: mask shape should be (B, 1, T) or (1, 1, T)
mask_wrong = np.array([0.0, 0.0, 1.0])          # (T,)
mask_right = mask_wrong.reshape(1, 1, 3)        # (1, 1, T)
print((scores + mask_wrong).shape)             # (2, 3, 3) — looks fine
print((scores + mask_right).shape)             # (2, 3, 3) — also fine
# For square scores, (T,) broadcasts over the LAST axis: keys. Lucky.
# If you meant to mask queries, you needed (T, 1). Same shape success, different semantics.
```
::

When `T` equals another axis, broadcasting will not save you. Reshape masks explicitly. Chapter [09](/llm/09-attention-from-first-principles) uses this constantly.

Another classic: mean over the wrong axis.

::code-wrapper{language="python"}
```python
import numpy as np
loss = np.array([[1.0, 2.0, 3.0],
                 [4.0, 5.0, 6.0]])   # (B=2, T=3)
print(loss.mean())                   # 3.5 — scalar, usually what you want
print(loss.mean(axis=0))             # [2.5 3.5 4.5] — mean over batch
print(loss.mean(axis=1))             # [2. 5.] — mean over time
```
::

If padding makes some positions invalid, a plain `.mean()` averages pad tokens into the loss. Mask first, then sum, then divide by the count of valid tokens.

## Softmax

Softmax maps a vector of logits to a probability distribution:

`softmax(z)_i = exp(z_i) / sum_j exp(z_j)`

It is invariant to adding a constant to every logit: `softmax(z) = softmax(z + c)`. That identity is the numerical fix.

::code-wrapper{language="python"}
```python
import numpy as np

def softmax(z, axis=-1):
    z = z - np.max(z, axis=axis, keepdims=True)
    e = np.exp(z)
    return e / np.sum(e, axis=axis, keepdims=True)

z = np.array([1000.0, 1001.0, 999.0])
print(softmax(z))
print(softmax(z).sum())
```
::

Without the max subtraction, `np.exp(1000)` is `inf` in float64 as well as float32. Subtracting `max(z)` makes the largest exponent `exp(0) = 1`. The distribution is unchanged.

**Tricky**: softmax over the wrong axis.

::code-wrapper{language="python"}
```python
import numpy as np
logits = np.array([[1.0, 2.0, 3.0],
                   [1.0, 1.0, 1.0]])  # (T=2, V=3)
print(softmax(logits, axis=-1).sum(axis=-1))  # [1. 1.] — correct: dist over vocab
print(softmax(logits, axis=0).sum(axis=-1))  # not a vocab distribution
```
::

Language-model softmax is over `V`, the last axis. Softmax over `T` is a different algorithm.

Temperature divides logits before softmax: `softmax(z / τ)`. `τ < 1` sharpens; `τ > 1` flattens. `τ → 0` approaches argmax. Do not set `τ = 0` in code; branch to greedy.

## Log-Sum-Exp

Cross-entropy needs `log softmax(z)_i = z_i - log sum_j exp(z_j)`. The log-sum-exp is

`LSE(z) = log sum_j exp(z_j) = m + log sum_j exp(z_j - m)` where `m = max(z)`.

::code-wrapper{language="python"}
```python
import numpy as np

def logsumexp(z, axis=-1):
    m = np.max(z, axis=axis, keepdims=True)
    return np.squeeze(m, axis=axis) + np.log(np.sum(np.exp(z - m), axis=axis))

def log_softmax(z):
    return z - logsumexp(z)

z = np.array([1000.0, 1001.0, 999.0])
print(log_softmax(z))
print(np.exp(log_softmax(z)).sum())
```
::

Never compute `log(softmax(z))` by calling softmax and then log. If a probability underflows to 0, `log(0)` is `-inf`. `log_softmax` stays finite for ordinary logits.

## Cross-Entropy, One-Hot, and Class Index

For a one-hot target `y` and predicted distribution `p`, cross-entropy is `-sum_i y_i log p_i`. Because `y` is one-hot, this collapses to `-log p_gold`. You do not need to materialize the one-hot vector.

::code-wrapper{language="python"}
```python
import numpy as np

def nll_from_logits(logits, gold):
    # logits: (V,), gold: int
    return float(-log_softmax(logits)[gold])

logits = np.array([0.2, -1.0, 2.4, 0.1])
print(nll_from_logits(logits, 2))
print(nll_from_logits(logits, 1))
```
::

One-hot form is still useful as a check:

::code-wrapper{language="python"}
```python
import numpy as np

def one_hot(i, V):
    y = np.zeros(V)
    y[i] = 1.0
    return y

logits = np.array([0.2, -1.0, 2.4, 0.1])
p = softmax(logits)
y = one_hot(2, 4)
print(float(-(y * np.log(p)).sum()))
print(nll_from_logits(logits, 2))     # same value
```
::

**Tricky**: `torch.nn.functional.cross_entropy` expects **logits**, not probabilities, and class **indices**, not one-hot, unless you pass probabilities with a different API. Passing softmax outputs into `cross_entropy` applies softmax twice.

::code-wrapper{language="python"}
```python
import torch
import torch.nn.functional as F

logits = torch.tensor([[0.2, -1.0, 2.4, 0.1]])
target = torch.tensor([2])
print(F.cross_entropy(logits, target))
print(F.cross_entropy(F.softmax(logits, dim=-1), target))  # WRONG — double softmax
print(F.nll_loss(F.log_softmax(logits, dim=-1), target))   # correct pair
```
::

For a batch of sequences, flatten `(B, T, V)` to `(B*T, V)` and `(B, T)` to `(B*T,)`. Set `ignore_index=-100` for prompt or pad positions.

::code-wrapper{language="python"}
```python
import torch
import torch.nn.functional as F

B, T, V = 2, 3, 5
logits = torch.randn(B, T, V)
targets = torch.tensor([[1, 2, 3],
                        [0, 4, -100]])  # last position padded
loss = F.cross_entropy(logits.reshape(B * T, V), targets.reshape(B * T), ignore_index=-100)
print(loss.shape)  # scalar mean over the 5 valid positions, not 6
```
::

Mean reduction divides by the number of non-ignored targets. If every target is ignored, you get `nan`. That happens with an empty batch or a mask that wiped the whole sequence.

## Numerical Overflow and Underflow

float32 max is about `3e38`. `exp(89)` already overflows float32. float16 overflows even earlier. A very negative logit underflows to probability 0, which is usually fine for sampling and fatal if you then take `log(p)`. Stay in log space.

`0 * inf` appears when a mask uses `0 * log(p)` and `p` is 0. Use `ignore_index` or add a large negative number to masked logits *before* softmax, rather than multiplying after.

::code-wrapper{language="python"}
```python
import numpy as np

logits = np.array([1.0, 2.0, 3.0])
mask = np.array([1.0, 1.0, 0.0])          # drop last class
masked = np.where(mask == 1.0, logits, -1e9)
print(softmax(masked))                    # last class ~ 0, first two renormalized
```
::

Use `-1e9` rather than `-inf` if a later op might compute `inf - inf`. Attention masks in float16 often use a large negative finite value for that reason.

## Dot Product vs Cosine

The dot product `a · b = sum_i a_i b_i` equals `|a| |b| cos θ`. Attention scores are dots (then scaled). Retrieval and embedding eval often want cosine, which removes length.

::code-wrapper{language="python"}
```python
import numpy as np

def cosine(a, b):
    return float(a @ b / (np.linalg.norm(a) * np.linalg.norm(b) + 1e-12))

a = np.array([1.0, 0.0])
b = np.array([10.0, 0.0])     # same direction, longer
c = np.array([0.0, 1.0])      # orthogonal
print(a @ b, cosine(a, b))    # 10.0 , 1.0
print(a @ c, cosine(a, c))    # 0.0  , 0.0
```
::

If you rank neighbors by raw dot product, frequent tokens with large norms can win even when the angle is worse. If you rank by cosine, a near-zero vector is unstable: the `1e-12` guard dominates. Drop or special-case zero vectors.

**Tricky**: cosine of uncentered embeddings. If every vector shares a large common component, every pair looks similar. Subtract the mean, or use a method that does not assume isotropy. Chapter [06](/llm/06-embeddings-and-representation-geometry) shows this with a tiny table.

## Gradients You Will See Again

Softmax plus NLL has gradient `p - y` with respect to logits, where `y` is one-hot. Gold logit goes up; others go down in proportion to current `p`. A wrong target index produces a dense, wrong gradient. Chapter [03](/llm/03-neural-networks-and-backpropagation) derives this on the graph.

::code-wrapper{language="python"}
```python
logits = np.array([0.2, -1.0, 2.4, 0.1])
p = softmax(logits)
y = one_hot(2, 4)
print(p - y)   # dL/dlogits for NLL
```
::

This reduction is the training objective in [04](/llm/04-training-loops-loss-and-stability) and [05](/llm/05-language-modeling-and-ngrams). Keep it in log space, keep the mask, keep the axis. See [01](/llm/01-introduction-and-the-llm-stack) for where the loss sits, and [16](/llm/16-gpt-from-scratch) for the same mean inside a trainer.

## Tips & Tricks

- Subtract the max before every `exp`. If a library already does this, still know that it does.
- Prefer `log_softmax` + gather over `log(softmax)`. Underflow becomes `-inf` after the extra `log`.
- Assert shapes at module boundaries: `(B, T, d)`, `(B, T, V)`, `(B, T)`.
- Reshape masks to the rank of the tensor they modify. Do not rely on `T == V` luck.
- When a loss is `nan`, print `logits.max()`, `logits.min()`, and the count of valid targets before you change the optimizer.

## Edge Cases & Gotchas

- **Broadcast silence.** `(3,) + (3, 1)` is `(3, 3)`. NumPy will not warn.
- **`nn.Linear` weight layout.** Stored as `(out, in)`. Manual matmul needs `.T`.
- **Double softmax.** `cross_entropy` already applies log-softmax. Feed logits.
- **All-ignored batch.** Mean over zero tokens is `nan`. Guard empty masks.
- **`axis` defaults.** `norm`, `softmax`, and `mean` without `axis` reduce more than you think, or reduce the wrong way.
- **Temperature 0.** Division by zero. Use argmax.
- **`-inf` masks.** `(-inf) - (-inf)` is `nan`. Prefer a large negative finite fill if later math can touch both sides.
- **Zero vectors and cosine.** Division by a near-zero norm invents similarity.

## Quick Quiz

What is wrong here?

::code-wrapper{language="python"}
```python
import torch
import torch.nn.functional as F

logits = torch.tensor([[2.0, 0.5, -1.0]])
probs = F.softmax(logits, dim=-1)
target = torch.tensor([0])
loss = F.cross_entropy(probs, target)
print(float(loss), float(probs[0, 0]))
```
::

<details>
<summary>Answer</summary>

`F.cross_entropy` treats its first argument as logits and applies log-softmax internally. `probs` is already a distribution, so the loss is computed on the wrong scores. The printed probability `probs[0, 0]` may look reasonable while `loss` does not equal `-log p_gold`.

::code-wrapper{language="python"}
```python
loss = F.cross_entropy(logits, target)
print(float(loss), float(-torch.log(F.softmax(logits, dim=-1)[0, 0])))
```
::

Those two numbers match.

</details>

## Key Takeaways

- Name every axis. Most tensor bugs are shape bugs that broadcasting failed to reject.
- Softmax and log-sum-exp must subtract the max. Overflow is a math bug, not a hardware mystery.
- Cross-entropy on a class index is `-log p_gold`. One-hot is optional; double softmax is not.
- `cross_entropy` wants logits and integer targets. `nll_loss` wants log-probabilities.
- Dot product mixes length and angle. Cosine removes length and becomes unstable near zero.
- Stay in log space until you must sample or report a probability.
