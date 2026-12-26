---
title: "06 — Embeddings and Representation Geometry"
description: "Embedding tables, one-hot matmul equivalence, cosine pitfalls, anisotropy, rare-token undertraining, and tied output weights."
section: "Sequence Models"
tags: ["embeddings", "cosine", "anisotropy", "rare-tokens", "tied-embeddings"]
---

# 06 — Embeddings and Representation Geometry

You train a tiny LM. Nearest neighbors of `"paris"` by cosine similarity are `"the"`, `"of"`, and `","`. The vectors are not broken in the sense of NaNs. They share a large common direction, so every pair looks related. A second bug sits next to it: `"Zürich"` appeared twice in training, its row barely moved from init, and sampling never emits it. Embeddings are a lookup table with geometry. If you cannot measure that geometry, you will misread both retrieval demos and rare-token failures.

**Practice goal** · Build an embedding table, show it equals a one-hot matmul, then compare raw cosine neighbors with mean-centered cosine neighbors on a toy set that has a shared bias direction.

::request-flow{steps="Token ID/Embedding row/Vector space/Nearest tokens" actions="Lookup,Compare,Rank" notes="Treat ID 7 as an address. No arithmetic relationship between IDs 7 and 8 is implied.|A table with 100 rows and width 8 stores 800 learned numbers. Look up the eight entries in row 7.|A dot product reflects both length and direction. Normalize nonzero vectors before comparing angles.|Rank cosine similarities after excluding the query itself. Inspect neighbors for several meanings of a word."}
::

## Quick prediction

`E` has shape `(V=4, d=2)`. What does this print, and why is the second index a trap?

::code-wrapper{language="python"}
```python
import numpy as np
E = np.arange(8, dtype=float).reshape(4, 2)
ids = np.array([0, 2, 2])
print(E[ids])
print(E[ids, 0])
```
::

<details>
<summary>Check your reasoning</summary>

`E[ids]` is shape `(3, 2)`: rows 0, 2, 2. `E[ids, 0]` is shape `(3,)`: the first coordinate of those rows. Using a 1-D index on axis 0 is lookup. Mixing in a second index selects a feature, not a token. A batch of ids must stay an integer tensor; a float id tensor is a different bug.

</details>

<details>
<summary>Compare your solution</summary>

::code-wrapper{language="python"}
```python
one_hot = np.eye(4)[ids]     # (3, 4)
print(one_hot @ E)           # same as E[ids]
print((one_hot @ E).shape)
```
::

Lookup is one-hot times the table. Autodiff uses the sparse form because the dense one-hot is wasteful. The math is the same: the gradient of a lookup writes only into the selected rows.

</details>

## Embedding Tables

An embedding table `E ∈ R^{V × d}` maps token id `i` to row `E[i]`. The first layer of a language model is this lookup. The last layer is often a projection `h @ E_out^T` that produces vocabulary logits. Chapter [01](/llm/01-introduction-and-the-llm-stack) named that contract. Chapter [02](/llm/02-math-for-language-models) named the shapes.

::code-wrapper{language="python"}
```python
import torch
import torch.nn as nn

V, d = 11, 8
emb = nn.Embedding(V, d)
ids = torch.tensor([[1, 4, 4, 0],
                    [2, 2, 7, 3]])     # (B=2, T=4)
h = emb(ids)
print(h.shape)                         # (2, 4, 8)
print(torch.equal(h[0, 1], h[0, 2]))   # True — same id, same row
```
::

`nn.Embedding` stores `weight` as `(V, d)`. Padding idx, if set, keeps that row at zero and skips its gradient. If pad id `0` is also a real token, you just froze a real word. Pick a pad id that is not content, or do not use `padding_idx`.

Init scale matters. Default `nn.Embedding` is `N(0, 1)`, which is large compared with many transformer recipes that use `N(0, 0.02)` or `1/sqrt(d)`. Huge embeddings make the first residual stream huge. You will see that when you build the GPT in [16](/llm/16-gpt-from-scratch).

::code-wrapper{language="python"}
```python
print(float(emb.weight.std()))     # around 1.0 at default init
with torch.no_grad():
    emb.weight.mul_(0.02)
print(float(emb.weight.std()))
```
::

## One-Hot Matmul Equivalence

If `x` is a one-hot row of length `V`, then `x @ E` is the selected row. A batch of one-hots is a matrix multiply. This is why people say "embedding is a linear layer without bias" on one-hot inputs.

::code-wrapper{language="python"}
```python
import numpy as np

E = np.array([[0.0, 1.0],
              [2.0, 3.0],
              [4.0, 5.0]])
ids = np.array([2, 0, 2])
X = np.eye(3)[ids]          # (3, 3)
print(X @ E)
print(E[ids])
```
::

The backward of `h = E[ids]` is a scatter-add into `E`. If the same id appears twice in the batch, the two gradient rows **add**. Frequent tokens receive more updates per step than rare tokens. That is not a bug. It is the training dynamics behind rare-token undertraining.

::code-wrapper{language="python"}
```python
import torch
E = torch.nn.Embedding(3, 2)
ids = torch.tensor([2, 0, 2])
h = E(ids)
h.sum().backward()
print(E.weight.grad)
# row 2 got 2.0 in both dims; row 0 got 1.0; row 1 got 0.0
```
::

**Tricky**: `h.sum().backward()` sends a gradient of ones into every looked-up row. Row 2 appears twice, so its grad is twice as large. SGD then moves frequent rows farther. Adam's per-parameter scaling reduces but does not erase the frequency effect.

A linear layer `nn.Linear(V, d, bias=False)` applied to one-hots computes the same forward. It also computes a dense backward into a `(d, V)` weight. Embedding lookup exists to avoid materializing one-hots and to update only touched rows.

## Cosine Similarity and Its Pitfalls

Cosine is `(a · b) / (|a| |b|)`. It ignores length. Dot product does not. Chapter [02](/llm/02-math-for-language-models) showed a long vector winning a dot ranking. Embedding eval usually wants cosine, then still has traps.

::code-wrapper{language="python"}
```python
import numpy as np

def cosine(a, b, eps=1e-12):
    return float(a @ b / (np.linalg.norm(a) * np.linalg.norm(b) + eps))

a = np.array([1.0, 0.1])
b = np.array([1.0, 0.0])
c = np.array([-1.0, -0.1])
print(cosine(a, b), cosine(a, c))
```
::

Pitfall 1: **near-zero norms**. A rare token that never moved from a near-zero init has an unstable cosine. Neighbors become noise.

Pitfall 2: **using cosine on unnormalized logits**. Logits are not embeddings. Cosine of two logit vectors is not a next-token score.

Pitfall 3: **assuming high cosine means synonymy**. Cosine measures angle in the trained space. Two tokens that appear in the same contexts can be close even if they are antonyms (`"good"` / `"bad"` often share neighbors in distributional models).

Pitfall 4: **comparing across models**. Two independently trained tables have no shared axes. Cosine between model A's `"cat"` and model B's `"cat"` is meaningless without an alignment.

::code-wrapper{language="python"}
```python
# Same word, two random tables: cosine is accidental.
rng = np.random.default_rng(0)
u = rng.normal(size=8)
v = rng.normal(size=8)
print(cosine(u, v))
```
::

Normalize rows before a large neighbor search: then cosine is a dot product, and you can use a matrix multiply. Do not normalize in place if training still needs the original lengths.

## Anisotropy

Anisotropy means the embedding cloud is not directionally uniform. Vectors occupy a narrow cone. Average cosine between random pairs is high, so "similarity" loses contrast.

::code-wrapper{language="python"}
```python
import numpy as np

rng = np.random.default_rng(1)
# Isotropic: random directions, mean cosine near 0 in high d
iso = rng.normal(size=(200, 32))
iso /= np.linalg.norm(iso, axis=1, keepdims=True)
pairs = (iso[:100] * iso[100:]).sum(axis=1)
print(float(pairs.mean()))

# Anisotropic: shared bias + small noise
bias = np.zeros(32); bias[0] = 5.0
ani = bias + 0.3 * rng.normal(size=(200, 32))
ani /= np.linalg.norm(ani, axis=1, keepdims=True)
pairs = (ani[:100] * ani[100:]).sum(axis=1)
print(float(pairs.mean()))   # much closer to 1
```
::

Ethayarajh, *How Contextual are Contextualized Word Representations?*, measured anisotropy in contextual models. Mu and Viswanath, *All-but-the-Top*, studied a dominant common direction in static embeddings. You do not need those papers' numbers. You need the diagnostic: if random pairs already have high cosine, raw nearest neighbors are not evidence of meaning.

A cheap fix for analysis: subtract the mean vector, then renormalize.

::code-wrapper{language="python"}
```python
def center_and_norm(X):
    Y = X - X.mean(axis=0, keepdims=True)
    n = np.linalg.norm(Y, axis=1, keepdims=True)
    return Y / np.clip(n, 1e-12, None)

ani_c = center_and_norm(ani)
pairs = (ani_c[:100] * ani_c[100:]).sum(axis=1)
print(float(pairs.mean()))
```
::

Centering is an eval transform. Do not silently center the table inside a trained model unless the rest of the net was trained that way. The unembedding expects the geometry training produced.

**Tricky**: mean-centering a set that includes the query and the gallery together leaks gallery statistics into the query. For a fair neighbor demo, fit the mean on the gallery only, or accept that you are doing a closed-set analysis.

## Rare-Token Undertraining

A token that appears once gets one scatter-add into its row per epoch, plus whatever the output side contributes. A token that appears a million times gets a million. After a short run, rare rows sit near init. Their logits are poorly calibrated. Sampling rarely emits them, which starves them further.

::code-wrapper{language="python"}
```python
import torch
import torch.nn as nn

V, d = 6, 4
emb = nn.Embedding(V, d)
# fake counts: id 0 very frequent, id 5 rare
counts = torch.tensor([1000, 50, 20, 10, 5, 1])
print(counts)
# After training, inspect row movement from a frozen init copy.
init = emb.weight.detach().clone()
# ... train ...
delta = (emb.weight.detach() - init).norm(dim=1)
print(delta)   # expect smaller movement on rare ids, all else equal
```
::

Weight tying, more data, or a lower `min_count` with `<unk>` (chapter [05](/llm/05-language-modeling-and-ngrams)) change the problem. They do not create information that was never in the corpus. If a name appears twice, no geometry trick will make its vector reliable.

Inspect rare rows:

::code-wrapper{language="python"}
```python
# Cosine of a rare row to its init: near 1 means the row barely trained.
def row_moved(init_row, now_row):
    return cosine(init_row, now_row)

print(row_moved(np.array([0.1, 0.0]), np.array([0.1, 0.01])))
```
::

Frequency also affects norms. In some trained tables, frequent tokens have larger norms. Dot-product neighbors then prefer frequent tokens. Report both cosine neighbors and the token's count.

## Tied Embeddings Preview

Weight tying sets the output projection equal to the input embedding table: logits `= h @ E^T`. The same matrix is read as rows at the input and as class vectors at the output. Press and Wolf, *Using the Output Embedding to Improve Language Models*, studied this sharing. Parameter count drops by `V * d`. Gradients from the input lookup and from the output logits both write into `E`.

::code-wrapper{language="python"}
```python
import torch
import torch.nn as nn

class TiedLM(nn.Module):
    def __init__(self, V, d):
        super().__init__()
        self.E = nn.Embedding(V, d)
    def forward(self, ids):
        h = self.E(ids)                  # (B, T, d)
        return h @ self.E.weight.T       # (B, T, V) — tied unembedding

m = TiedLM(11, 8)
print(sum(p.numel() for p in m.parameters()))  # 11*8, not 2*11*8
```
::

**Tricky**: tying is not free semantically. The input row for token `i` must also serve as the class vector that scores "next token is `i`". That constraint helps some models and hurts others. If you tie, do not also allocate a separate `nn.Linear(d, V)` and then wonder why the parameter count doubled.

If you scale embeddings at init, the tied output scale changes too. Untied models can use different inits for the two matrices. Tied models cannot.

::code-wrapper{language="python"}
```python
# Untied: two matrices, two inits, two gradient paths.
untied_in = nn.Embedding(11, 8)
untied_out = nn.Linear(8, 11, bias=False)
print(untied_in.weight.shape, untied_out.weight.shape)
```
::

GPT-style models often tie. Encoder models that never emit vocabulary logits have nothing to tie. Know which matrix you are inspecting when you plot "the embeddings".

## Geometry You Can Measure on CPU

::code-wrapper{language="python"}
```python
import numpy as np

def nearest(E, idx, k=3, center=False):
    X = center_and_norm(E) if center else E / np.clip(np.linalg.norm(E, axis=1, keepdims=True), 1e-12, None)
    sims = X @ X[idx]
    order = np.argsort(-sims)
    return [(int(i), float(sims[i])) for i in order if i != idx][:k]

rng = np.random.default_rng(0)
E = rng.normal(size=(20, 8))
E += 2.0                     # inject a shared direction
print(nearest(E, 0, center=False))
print(nearest(E, 0, center=True))
```
::

If the two neighbor lists disagree, anisotropy was driving the first list. Run this check on a trained table before you write a blog post about "the model knows capitals".

Sequence models that consume these vectors start at [07](/llm/07-recurrent-networks-and-bptt). Attention will treat embeddings as the residual stream's initial value; see [09](/llm/09-attention-from-first-principles). The lookup itself stays a table.

## Tips & Tricks

- Keep ids as `int64`. A float id tensor will not look up.
- Freeze a copy of init weights. Rare-row movement is `||E_now - E_init||`, not a vibe.
- L2-normalize before neighbor search. Use a matrix multiply for the gallery.
- Report token counts next to neighbors. A rare neighbor with cosine 0.99 is often an undertrained twin of init, not a synonym.
- Center only for analysis, and say so.
- If you set `padding_idx`, confirm that id is never a real token.
- Count parameters with and without tying. A silent extra `Linear(d, V)` is a common GPT bug.

## Edge Cases & Gotchas

- **Duplicate ids in a batch.** Gradients add. Frequent rows move more.
- **Pad equals content.** `padding_idx=0` freezes token 0.
- **Default init scale.** `N(0, 1)` embeddings can dominate a residual stream.
- **Zero-norm cosine.** Untrained or zeroed rows make neighbors meaningless.
- **Anisotropy.** High cosine between random pairs. Center before you interpret.
- **Cross-model cosine.** Axes are not aligned.
- **Antonyms as neighbors.** Distributional closeness is not synonymy.
- **Tied vs untied inspect.** Plotting `lm_head.weight` on a tied model is plotting `E`.
- **Rare-token starve.** Low count → small updates → low sample rate → even fewer effective updates at generation time. Training still sees gold ids; do not confuse that with sampling frequency.
- **In-place normalize.** Destroys lengths the rest of the net may use.

## Quick Quiz

After this backward, which rows of `E.weight.grad` are nonzero, and what is special about row 1?

::code-wrapper{language="python"}
```python
import torch
import torch.nn as nn
E = nn.Embedding(4, 2)
ids = torch.tensor([1, 3, 1])
E(ids).pow(2).sum().backward()
print(E.weight.grad)
```
::

<details>
<summary>Answer</summary>

Rows 1 and 3 are nonzero. Row 1 was looked up twice, so its gradient is the sum of two contributions. Rows 0 and 2 stay zero: unused embeddings get no gradient from this batch. That is why a token absent from the whole epoch does not move.

::code-wrapper{language="python"}
```python
print(E.weight.grad[0], E.weight.grad[2])  # zeros
print(E.weight.grad[1].abs().sum() > E.weight.grad[3].abs().sum())
```
::

The exact values depend on the random init, because the forward is `E[id]` and the loss is the sum of squares. The sparsity pattern does not.

</details>

## Key Takeaways

- An embedding is a table lookup, mathematically a one-hot matmul, implemented as a sparse gather.
- Backward scatter-adds. Repeated ids accumulate. Unused rows get zero gradient.
- Cosine ignores length and still fails on zero norms, anisotropy, and unaligned spaces.
- Rare tokens stay near init. Measure movement and counts before you trust their neighbors.
- Tied embeddings share one matrix for input rows and output class vectors, and cut `V * d` parameters.
- Center and normalize for analysis. Do not silently change the geometry a trained unembedding expects.
