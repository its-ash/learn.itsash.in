---
title: "09 — Attention from First Principles"
description: "Queries, keys, and values, scaled dot-product attention, softmax saturation, additive versus dot scores, causal masks, and attention as a weighted sum."
section: "Transformers"
tags: ["attention", "qkv", "softmax", "causal-mask", "scaled-dot-product"]
---

# 09 — Attention from First Principles

A seq2seq decoder from [LSTMs, GRUs, and Seq2Seq](/llm/08-lstms-grus-and-seq2seq) needs the source verb while it writes the target object. The encoder's last hidden state no longer holds that verb cleanly. You give the decoder a query, compare it with every encoder key, and read a weighted sum of values. That weighted sum is attention. Nothing in the mechanism retrieves a token by name.

**Practice goal** · Compute scaled dot-product attention for a 2-token memory by hand, including the `1/sqrt(d)` factor and the softmax weights.

::request-flow{steps="Query and keys/Scaled scores/Attention weights/Value mixture" actions="Dot,Softmax,Sum" notes="At the current position build one query. Each visible position supplies a key to compare and a value to read.|Take a dot product per key and divide by the square root of the key width. Mask forbidden positions before softmax.|Normalize each query row separately. Two equal visible scores receive half the weight each.|If the two values are 2 and 8, their equal mixture is 5. Moving weight toward 8 raises the result."}
::

**Try it** · Set the middle score to zero with the mask on. The two visible tokens now share the weight equally. Predict what changes when you remove the mask.

::attention-lab
::

## Quick prediction

What happens here, and why?

::code-wrapper{language="python"}
```python
import numpy as np
scores = np.array([20.0, 0.0, 0.0])
w = np.exp(scores) / np.exp(scores).sum()
print(w)
```
::

<details>
<summary>Check your reasoning</summary>

The weights are essentially `[1, 0, 0]`. Softmax exponentiates, so a gap of 20 already saturates. The first position takes all the mass. Gradients through a saturated softmax are near zero for the losing logits, so those keys stop learning from this query.

</details>

<details>
<summary>Compare your solution</summary>

::code-wrapper{language="python"}
```python
import numpy as np
scores = np.array([20.0, 0.0, 0.0]) / np.sqrt(64)
w = np.exp(scores - scores.max())
w = w / w.sum()
print(np.round(w, 4))
```
::

After dividing by `sqrt(64) = 8`, the scores are `[2.5, 0, 0]`. Softmax is sharp but not one-hot: the first weight is high, the others are small and nonzero. Scaling keeps dots from saturating when head dimension grows. The stable form subtracts `max` before `exp` so `exp(20)` never appears.

</details>

## Queries, Keys, and Values

Attention answers one question: given a query, which memory rows should I read, and in what mixture? Three learned projections of the same or different sequences produce:

- **queries** `Q`: what this position is looking for
- **keys** `K`: what each memory position offers as an address
- **values** `V`: what each memory position offers as content

::code-wrapper{language="python"}
```python
import numpy as np

def project_qkv(X, Wq, Wk, Wv):
    return X @ Wq, X @ Wk, X @ Wv
```
::

Self-attention uses the same `X` for Q, K, and V. Cross-attention uses decoder states as queries and encoder states as keys and values. The algebra is the same. The mask and the source of `X` change.

::code-wrapper{language="python"}
```python
import numpy as np
X = np.random.randn(4, 8)     # (T, d_model)
Wq = np.random.randn(8, 8)
Q = X @ Wq
print(Q.shape)                # (4, 8)
```
::

A query does not "look up" a discrete token. It produces a score against every key. Similar query-key pairs get higher scores. After softmax, those scores become mixture weights.

## Scaled Dot-Product Attention

The standard score is a dot product, scaled by the inverse square root of key dimension `d_k`:

`scores = Q K^T / sqrt(d_k)`

`weights = softmax(scores)` along the key axis

`output = weights V`

::code-wrapper{language="python"}
```python
import numpy as np

def softmax(z, axis=-1):
    z = z - z.max(axis=axis, keepdims=True)
    e = np.exp(z)
    return e / e.sum(axis=axis, keepdims=True)
```
::

::code-wrapper{language="python"}
```python
import numpy as np

def attention(Q, K, V):
    d = Q.shape[-1]
    scores = Q @ K.T / np.sqrt(d)
    w = softmax(scores)
    return w @ V, w
```
::

Shapes for one sequence: `Q` is `(T_q, d_k)`, `K` is `(T_k, d_k)`, `V` is `(T_k, d_v)`. Scores are `(T_q, T_k)`. Output is `(T_q, d_v)`. A batch adds a leading axis and uses batched matmul.

**Tricky**: softmax is over keys, not over queries. Each query row of the weight matrix sums to 1. If you softmax the wrong axis, every key receives a mixture over queries and the causal story collapses.

::code-wrapper{language="python"}
```python
import numpy as np
w = np.array([[0.7, 0.3],
              [0.1, 0.9]])
print(w.sum(axis=1))  # [1. 1.] — each query distributes mass over keys
```
::

## Why Divide by `sqrt(d_k)`

Assume query and key coordinates are independent, mean 0, variance 1. Their dot product is a sum of `d_k` products, so the variance of the dot is `d_k` and the standard deviation is `sqrt(d_k)`. Dividing by `sqrt(d_k)` restores unit-scale scores.

::code-wrapper{language="python"}
```python
import numpy as np
rng = np.random.default_rng(0)
q, k = rng.normal(size=64), rng.normal(size=64)
print(round(float(q @ k), 2))                 # often tens, either sign
print(round(float(q @ k / np.sqrt(64)), 2))   # order-1
```
::

Without scaling, large `d_k` pushes softmax into saturation. Saturated rows are nearly one-hot, and the softmax Jacobian is nearly zero. Training then crawls even though the forward pass looks decisive.

::code-wrapper{language="python"}
```python
import numpy as np
# softmax Jacobian diag(w) - w w^T is near 0 when w is one-hot
w = np.array([1.0, 0.0, 0.0])
J = np.diag(w) - np.outer(w, w)
print(J)
```
::

Scaling is not a magic constant from a paper. It is variance control so the rest of the network sees usable gradients. If you change initialization so Q and K are not unit variance, the right divisor changes too.

## Softmax Saturation and Numerical Stability

`exp` of a large score overflows float32 near 89. Always subtract the row max before `exp`. This does not change softmax, because the same constant factors out of numerator and denominator.

::code-wrapper{language="python"}
```python
import numpy as np
z = np.array([1000.0, 1000.0, 999.0])
# np.exp(z) overflows; stable softmax does not
z = z - z.max()
print(np.exp(z) / np.exp(z).sum())
```
::

fp16 overflows earlier than fp32. Attention kernels often compute scores in fp32 even when Q and K are fp16 or bf16. A silent overflow becomes NaN weights and a NaN loss.

Masking with `-inf` before softmax is the usual way to forbid positions. `-1e9` is a finite stand-in that can still leak a tiny weight if other scores are also large and negative. Prefer a true `-inf` or a dtype-aware minimum, and never mask with `0` on the score matrix: `0` is a valid score, not a ban.

::code-wrapper{language="python"}
```python
import numpy as np
scores = np.array([1.0, 0.0, 2.0])
scores[1] = -np.inf
print(scores)  # position 1 must receive weight 0 after softmax
```
::

## Additive Attention vs Dot-Product Attention

Bahdanau additive attention scores a query-key pair with a small MLP:

`score(q, k) = v^T tanh(W_q q + W_k k)`

Luong and transformer attention use a dot product, sometimes with a learned scale. Additive attention can fit a more flexible compatibility function. Dot products win on hardware: one GEMM produces the full score matrix.

::code-wrapper{language="python"}
```python
import numpy as np

def additive_score(q, k, Wq, Wk, v):
    return float(v @ np.tanh(Wq @ q + Wk @ k))
```
::

::code-wrapper{language="python"}
```python
import numpy as np

def dot_score(q, k):
    return float(q @ k / np.sqrt(q.shape[0]))
```
::

For equal dimensions, a dot product is a bilinear form with the identity. Learned projections `W_q` and `W_k` already make that bilinear form general enough for most language tasks. The transformer bet is that GEMM-friendly dots plus depth beat a per-pair MLP.

## Causal Masks

A causal language model at position `t` may use tokens `≤ t` and must not use tokens `> t`. Build a lower-triangular mask and write `-inf` on forbidden scores before softmax.

::code-wrapper{language="python"}
```python
import numpy as np
T = 4
allow = np.tril(np.ones((T, T), dtype=bool))
print(allow.astype(int))
```
::

::code-wrapper{language="python"}
```python
import numpy as np

def causal_scores(scores):
    T = scores.shape[0]
    ban = np.triu(np.ones((T, T), dtype=bool), k=1)
    scores = scores.copy()
    scores[ban] = -np.inf
    return scores
```
::

Position 0 may attend only to itself. Position `T-1` may attend to the whole prefix. If the diagonal is also banned, a position cannot see itself and softmax over an all-`-inf` row becomes NaN.

::code-wrapper{language="python"}
```python
import numpy as np
row = np.array([-np.inf, -np.inf])
# softmax of an all-masked row is undefined — keep the diagonal open
print(np.isneginf(row).all())
```
::

Padding masks are a separate ban: pad keys must not be read. Combine causal and padding bans with logical OR on the forbidden set. [Multi-Head Attention, Masks, and KV Cache](/llm/11-multi-head-attention-masks-and-kv-cache) covers the dtype bugs that appear when those masks meet real kernels.

## Attention Is a Weighted Sum

The output at a query is `Σ_i w_i v_i` with `w_i ≥ 0` and `Σ_i w_i = 1`. It is a convex combination of value vectors. Attention cannot invent a direction that no value contains. It can only mix the values that the mask allows.

::code-wrapper{language="python"}
```python
import numpy as np
V = np.array([[1.0, 0.0],
              [0.0, 1.0]])
w = np.array([0.25, 0.75])
print(w @ V)  # [0.25 0.75] — mixture, not a retrieved symbol
```
::

If two values are identical, attention cannot tell them apart in the output even when the weights differ. If all allowed values are near zero, the output is near zero. Residual connections later add the original token stream back so a layer can choose to ignore attention; that residual path is part of [The Transformer Architecture](/llm/10-the-transformer-architecture).

Multi-head attention runs several of these mixes in parallel subspaces and concatenates them. One head can track syntax while another tracks a copied name. The per-head math stays this weighted sum.

## Cross-Attention vs Self-Attention

Self-attention: `T_q = T_k`, QKV from one stream. Cross-attention: queries from the decoder, keys and values from the encoder. Decoder self-attention is causal. Encoder self-attention is usually unmasked except for padding. Cross-attention is usually unmasked on the source except for padding.

::code-wrapper{language="python"}
```python
# decoder cross-attend:
# Q from decoder states (T_tgt, d)
# K, V from encoder states (T_src, d)
# weights shape (T_tgt, T_src)
```
::

A causal mask on cross-attention to a full source is a bug: the decoder is allowed to see the whole encoded input. A missing causal mask on decoder self-attention is a leak: position `t` reads future target tokens.

## Tips & Tricks

- Softmax over the key axis. Assert `weights.sum(-1)` is ones.
- Scale by `sqrt(d_k)` of the head, not of `d_model`, after you split heads.
- Subtract the max before `exp`. Do this even in NumPy toys.
- Mask with `-inf` on scores, not with zeros on weights after softmax, unless you renormalize.
- Keep the causal diagonal open so no row is fully banned.
- Print one attention row on a tiny batch when debugging. A uniform row means scores collapsed; a one-hot row means saturation or a hard mask.
- Separate padding bans from causal bans so you can test each alone.

## Edge Cases & Gotchas

- `d_k = 0` or empty key length makes `sqrt` or softmax fail. Reject empty sequences before attention.
- All-`-inf` rows produce NaN. Happens with a broken mask or a fully padded query row that still runs softmax.
- Forgetting `sqrt(d_k)` trains a saturating model that looks confident and learns slowly.
- Softmax in fp16 without fp32 scores overflows. Cast scores up, softmax, cast weights down if needed.
- Additive and dot scores are not interchangeable checkpoints. Different parameterizations.
- Attention weights are not explanations by default. They are mixture coefficients for values.
- Cross-attention with `T_src = 0` is undefined. Handle empty sources in the data pipeline.

## Quick Quiz

`d_k = 4`. Query and one key are both `[2, 0, 0, 0]`. What is the scaled score, and what would the unscaled score have been?

::code-wrapper{language="python"}
```python
import numpy as np
q = k = np.array([2.0, 0.0, 0.0, 0.0])
print(float(q @ k), float(q @ k / np.sqrt(4)))
```
::

<details>
<summary>Answer</summary>

The unscaled dot is `4.0`. The scaled score is `4.0 / 2.0 = 2.0`. Scaling does not change which key wins in a one-key memory; it changes the temperature of softmax when several keys compete. With `d_k = 4`, the divisor is `2`, not `sqrt(d_model)`.

</details>

## Key Takeaways

- Queries, keys, and values are learned projections; attention compares Q with K and mixes V.
- Scaled dot-product scores are `Q K^T / sqrt(d_k)`, then softmax over keys, then a weighted sum of values.
- Division by `sqrt(d_k)` keeps score variance stable as head dimension grows.
- Softmax saturates on large score gaps and needs a max-subtract for numerical safety.
- Additive attention scores with an MLP; dot-product attention scores with a GEMM.
- A causal mask writes `-inf` on future keys; the output remains a convex combination of allowed values.
