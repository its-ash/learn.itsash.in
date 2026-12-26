---
title: "11 — Multi-Head Attention, Masks, and KV Cache"
description: "Head split and merge shapes, causal and padding masks, mask dtype bugs, KV cache shapes, prefill versus decode, and MQA/GQA as a cache preview."
section: "Transformers"
tags: ["multi-head-attention", "masks", "kv-cache", "prefill", "gqa"]
---

# 11 — Multi-Head Attention, Masks, and KV Cache

A decoder-only block from [The Transformer Architecture](/llm/10-the-transformer-architecture) now runs on a batch of two prompts with different lengths. One sequence is padded. Generation then asks for the next token 200 times. If heads are split with the wrong reshape, pad keys leak, or the cache stores the wrong axis, the model still emits tokens. The tokens are just wrong. This chapter is the shape and mask discipline that keeps attention honest at train and serve time.

**Practice goal** · Split a `(1, 2, 4)` activation into 2 heads of width 2, merge it back, and write the causal mask for `T=4`.

::request-flow{steps="Token projections/Head split/Masked attention/KV cache" actions="Reshape,Attend,Retain" notes="Build queries, keys and values from the hidden rows. In standard multi-head attention each projection keeps the model width.|A width of 64 split into four heads gives 16 features each. Preserve the token axis when reshaping.|Block future keys. Concatenate the four head outputs and mix them through an output projection.|Save past keys and values per layer. Append only new entries during decoding and isolate caches by sequence."}
::

**Try it** · Set the middle score to zero with the mask on. The two visible tokens now share the weight equally. Predict what changes when you remove the mask.

::attention-lab
::

## Quick prediction

What happens here, and why?

::code-wrapper{language="python"}
```python
import numpy as np
x = np.arange(8).reshape(1, 2, 4)          # (B, T, d)
h = x.reshape(1, 2, 2, 2).transpose(0, 2, 1, 3)
print(h.shape, h[0, 0])
```
::

<details>
<summary>Check your reasoning</summary>

Shape becomes `(1, 2, 2, 2)`: batch, heads, time, head dim. Head 0 holds `[[0, 1], [4, 5]]`. The reshape groups adjacent channels into a head, then the transpose puts heads before time so each head can run attention as a batched matmul. Skip the transpose and time mixes into the head axis.

</details>

<details>
<summary>Compare your solution</summary>

::code-wrapper{language="python"}
```python
import numpy as np
x = np.arange(8).reshape(1, 2, 4)
bad = x.reshape(1, 2, 2, 2)   # forgot transpose
print(bad[0, 0])              # [[0, 1], [2, 3]] — time and channels tangled
```
::

Without `transpose(0, 2, 1, 3)`, index 0 of axis 1 is still time, not head. Attention then treats channel groups as sequence positions. Merge is the inverse: transpose heads back, then reshape to `(B, T, d)`. Round-trip a known tensor before you trust a new attention module.

</details>

## Why Multiple Heads

One attention head produces one weight row per query and one mixture of values. Several heads run in parallel on slices of the channel dimension, then concatenate. Each head can specialize: one tracks the previous token, another copies a name, another marks a bracket. The model is not required to use heads that way; the split only gives it separate score matrices.

::code-wrapper{language="python"}
```python
d_model, n_heads = 8, 2
d_head = d_model // n_heads
print(d_head)  # 4
```
::

`d_model` must be divisible by `n_heads` for equal splits. Head dimension `d_head` is the `d_k` in `1/sqrt(d_k)`, not `d_model`. Scaling with `sqrt(d_model)` under-scales each head.

::code-wrapper{language="python"}
```python
import numpy as np
d_head = 4
print(np.sqrt(d_head), np.sqrt(8))  # use 2.0, not ~2.83
```
::

Projections stay `d_model → d_model`. Heads are a view, not extra parameters. After each head attends, concatenate on the channel axis and apply `W_o`.

## Split and Merge Shapes

Canonical layout for fused QKV output is `(B, T, 3, n_heads, d_head)` or three tensors `(B, T, d_model)`. Split:

1. reshape `(B, T, d_model) → (B, T, n_heads, d_head)`
2. transpose to `(B, n_heads, T, d_head)`

::code-wrapper{language="python"}
```python
import numpy as np

def split_heads(x, n_heads):
    B, T, D = x.shape
    x = x.reshape(B, T, n_heads, D // n_heads)
    return x.transpose(0, 2, 1, 3)
```
::

::code-wrapper{language="python"}
```python
import numpy as np

def merge_heads(x):
    B, H, T, Dh = x.shape
    return x.transpose(0, 2, 1, 3).reshape(B, T, H * Dh)
```
::

Scores per head are `(B, n_heads, T_q, T_k)`. Softmax runs on the last axis. Output per head is `(B, n_heads, T_q, d_head)`.

::code-wrapper{language="python"}
```python
import numpy as np
Q = np.zeros((2, 4, 16, 8))  # B, heads, T, d_head
print((Q @ Q.transpose(0, 1, 3, 2)).shape)  # (2, 4, 16, 16)
```
::

**Tricky**: `reshape(B, n_heads, T, d_head)` without the transpose is a different memory layout. It appears to work if you also write attention against that wrong layout, then fails when you load a checkpoint trained with the standard split.

## Causal Masks

Causal attention forbids keys with index `> query index`. Build a boolean allow matrix with `tril`, or a ban matrix with `triu(..., k=1)`. Apply it to scores before softmax.

::code-wrapper{language="python"}
```python
import numpy as np
T = 4
causal_ban = np.triu(np.ones((T, T), dtype=bool), k=1)
print(causal_ban.astype(int))
```
::

Broadcast the mask to `(1, 1, T, T)` so it covers batch and heads. Adding `0` on allowed positions and `-inf` on banned positions is the usual pattern.

::code-wrapper{language="python"}
```python
import numpy as np
scores = np.zeros((1, 2, 4, 4))
ban = np.triu(np.ones((4, 4), dtype=bool), k=1)
scores = np.where(ban, -np.inf, scores)
print(np.isneginf(scores[0, 0, 0]).astype(int))  # [0 1 1 1]
```
::

During decode with a KV cache, the query length is 1 and the key length is `T_past + 1`. The new query may attend to all cached keys plus itself. A square `T×T` training mask does not apply unchanged; the decode mask is a single row of zeros, or a padding mask over the cache.

## Padding Masks

Pad keys must receive weight 0. A padding mask is usually `(B, T)` with `True` on real tokens. Convert it to a ban on the key axis and broadcast to `(B, 1, 1, T)` so every query and head sees the same pad keys.

::code-wrapper{language="python"}
```python
import numpy as np
# True = real token
pad_keep = np.array([[True, True, False],
                     [True, False, False]])
key_ban = ~pad_keep[:, None, None, :]
print(key_ban.shape)  # (2, 1, 1, 3)
```
::

Combine with causal: a key is banned if it is future **or** pad. Use logical OR on bans, not a product of float masks that can turn `-inf` into NaN.

::code-wrapper{language="python"}
```python
import numpy as np
future = np.array([False, True])
pad = np.array([True, False])
print(future | pad)  # ban if either reason applies
```
::

Query-side padding is a separate issue. A fully padded query row still runs softmax. Either skip those rows in the loss or keep at least the diagonal unmasked so the row is defined. NaN attention on pad queries can poison the residual stream if you do not zero those positions later.

## Mask Dtype Bugs

Masks fail more often by dtype than by logic.

- A boolean mask used as an additive mask adds `1.0` instead of `-inf`.
- A float mask of `0/1` multiplied onto scores zeros allowed positions if you inverted the convention.
- `float16` `-inf` is fine; `float16` `-1e9` may overflow to `-inf` or flush depending on the op.
- `masked_fill` needs the mask boolean polarity the API documents. PyTorch `masked_fill(mask, value)` fills where `mask` is `True`.

::code-wrapper{language="python"}
```python
import numpy as np
scores = np.array([1.0, 2.0])
wrong = np.array([True, False])
print(scores + wrong)  # [2. 2.] — boolean add is not a ban
```
::

::code-wrapper{language="python"}
```python
import torch
scores = torch.tensor([1.0, 2.0])
ban = torch.tensor([False, True])
print(scores.masked_fill(ban, float("-inf")))
```
::

Another trap: multiplying probabilities by a `0/1` keep mask after softmax without renormalizing. Mass that belonged to pad keys disappears, and the row no longer sums to 1. Mask scores, then softmax.

::code-wrapper{language="python"}
```python
import numpy as np
w = np.array([0.2, 0.3, 0.5])
keep = np.array([1.0, 1.0, 0.0])
print((w * keep).sum())  # 0.5 — not a distribution
```
::

## KV Cache Shapes

At generation step `t`, queries come from the new token only. Keys and values for the prefix do not change. Cache them.

Typical cache layout per layer: `K, V` with shape `(B, n_heads, T_cache, d_head)` or `(B, T_cache, n_heads, d_head)`. Pick one layout and assert it. Concatenate the new key and value on the time axis.

::code-wrapper{language="python"}
```python
import numpy as np
K_cache = np.zeros((1, 2, 5, 4))   # B, heads, T, d_head
K_new = np.ones((1, 2, 1, 4))
K_cache = np.concatenate([K_cache, K_new], axis=2)
print(K_cache.shape)  # (1, 2, 6, 4)
```
::

The query at decode is `(B, n_heads, 1, d_head)`. Scores are `(B, n_heads, 1, T_cache)`. You never rebuild prefix queries. That is why decode is cheaper per step than a full prefill, and why cache memory grows with `B * L * T * n_heads * d_head * 2`.

::code-wrapper{language="python"}
```python
B, L, T, H, Dh = 1, 4, 128, 2, 4
print(B * L * T * H * Dh * 2)  # K and V elements, all layers
```
::

Position encodings that depend on absolute index must use the cache length, not `0`, when you append. Off-by-one cache positions are a common serve bug; [Positional Encodings](/llm/12-positional-encodings) lists the variants.

## Prefill vs Decode

**Prefill** runs the prompt as a full causal forward pass, writes the KV cache for every prompt position, and produces the first next-token logits. Compute looks like training: queries, keys, and values all have length `T_prompt`.

**Decode** appends one token at a time. Each step reads the cache, writes one new K/V slot, and emits one token.

::code-wrapper{language="python"}
```python
# prefill: Q,K,V length T_prompt; fill cache[:, :, :T_prompt]
# decode:  Q length 1; K,V length T_cache; append one slot
print("prefill once, decode many")
```
::

Mixing the two paths without resetting the cache reuses stale keys from a previous request. Batching requests with different cache lengths needs padding or a ragged kernel. Continuous batching and prefix reuse are serving topics in [Inference Systems: KV Cache, Batching, Speculation](/llm/29-inference-systems-kv-batching-speculation).

::code-wrapper{language="python"}
```python
import numpy as np
prompt_len, new_tokens = 10, 3
print(prompt_len + new_tokens)  # final cache length after 3 decode steps
```
::

Teacher-forced training is closer to prefill: the whole sequence is present, and the causal mask replaces the cache. A train/serve mismatch appears when training uses bidirectional attention and serving uses a causal cache.

## MQA and GQA Preview

Multi-query attention (MQA) keeps many query heads and a single shared key/value head. Grouped-query attention (GQA) shares K/V within groups of query heads. Both shrink the KV cache, which is often the memory limit at long `T`.

::code-wrapper{language="python"}
```python
n_q, n_kv, d_head, T = 8, 2, 4, 1024
print(2 * n_q * T * d_head)   # MHA cache elements per layer per batch row
print(2 * n_kv * T * d_head)  # GQA cache elements
```
::

Quality and speed trade off with the number of KV heads. The attention math per query head stays a weighted sum. The implementation must repeat or gather the shared K/V to match query heads, or use a kernel that broadcasts them. A silent bug is caching `n_q` copies of K/V after a repeat, which throws away the memory win.

## Tips & Tricks

- Round-trip `merge_heads(split_heads(x))` and assert equality.
- Scale by `sqrt(d_head)`, not `sqrt(d_model)`.
- Broadcast causal masks as `(1, 1, T, T)` and padding masks as `(B, 1, 1, T)`.
- Fill banned scores with `-inf` before softmax; do not zero weights after softmax.
- Assert cache time grows by 1 each decode step.
- Store the cache layout in one comment and one assert, then never reshape ad hoc.
- Test a padded batch of lengths `[T, 1]` and confirm the short row ignores pads.

## Edge Cases & Gotchas

- Boolean masks added to float scores do not ban anything useful.
- `masked_fill` polarity inverted attends only to the future.
- Decode with a square training mask of size `T_cache` can ban the newest key if the mask is built wrong.
- Cache axis mixups (`T` vs `heads`) produce plausible shapes and garbage logits.
- fp16 softmax without upcast overflows on long contexts with sharp scores.
- MQA repeat-then-cache stores redundant K/V and OOMs as if it were MHA.
- Empty prompt prefill leaves a zero-length cache; the first decode step must still write a key.

## Quick Quiz

Cache `K` has shape `(2, 4, 7, 8)`. You append one new key of shape `(2, 4, 1, 8)`. What is the new shape, and what score shape does a decode query `(2, 4, 1, 8)` produce?

::code-wrapper{language="python"}
```python
print((2, 4, 7, 8), (2, 4, 1, 8))
```
::

<details>
<summary>Answer</summary>

Concatenating on the time axis gives `K` shape `(2, 4, 8, 8)`. Scores `Q K^T` are `(2, 4, 1, 8)`: batch 2, 4 heads, one query, eight keys. If you concatenated on the last axis, the head dimension would become 16 and the matmul would fail or, worse, broadcast incorrectly after a bad reshape.

</details>

## Key Takeaways

- Multi-head attention splits channels, attends per head, then merges; parameters stay `O(d_model^2)`.
- Split with reshape plus transpose; merge with the inverse. Round-trip a test tensor.
- Causal masks ban future keys; padding masks ban pad keys; combine bans with OR.
- Mask dtype and polarity bugs are more common than wrong triangle logic.
- Prefill fills the KV cache for the prompt; decode appends one K/V slot per new token.
- MQA and GQA shrink the cache by sharing key/value heads across query heads.
