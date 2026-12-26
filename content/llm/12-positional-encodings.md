---
title: "12 — Positional Encodings"
description: "Sinusoidal and learned absolute positions, RoPE rotation intuition, ALiBi slopes, extrapolation failure, off-by-one position ids, and packing without resetting positions."
section: "Transformers"
tags: ["positional-encoding", "rope", "alibi", "sinusoidal", "extrapolation"]
---

# 12 — Positional Encodings

A causal block from [Multi-Head Attention, Masks, and KV Cache](/llm/11-multi-head-attention-masks-and-kv-cache) can mix tokens, but a bag of identical embeddings has no order. Swap two tokens and, without positions, self-attention sees the same multiset of keys. You add or inject position so "dog bites man" and "man bites dog" are different sequences. The encoding you choose decides whether a model trained at length 2048 still behaves at length 4096.

**Practice goal** · Build sinusoidal encodings for positions `0..3` and `d_model=4`, then show that position `0` is not the zero vector.

::request-flow{steps="Positions/Rotation angles/Rotated Q and K/Relative score" actions="Index,Rotate,Compare" notes="Assign a position to each token. During cached generation continue from the prefix length.|For rotary embeddings, pair features and choose a frequency for each pair. Multiply by the token position.|Rotate corresponding query and key pairs. In standard RoPE the values stay unrotated.|The dot product depends on the relative rotation. Resetting new positions to zero breaks the relationship to cached keys."}
::

## Quick prediction

What happens here, and why?

::code-wrapper{language="python"}
```python
import numpy as np
pe = np.zeros((2, 4))
print(pe[0])
```
::

<details>
<summary>Check your reasoning</summary>

The zero table prints `[0, 0, 0, 0]`. If you "add positions" from an uninitialized or zero buffer, every token gets the same offset and order is still missing. A real position table must vary with index. Position `0` in a sinusoidal table is not all zeros: even channels are `sin(0)=0`, odd channels are `cos(0)=1`.

</details>

<details>
<summary>Compare your solution</summary>

::code-wrapper{language="python"}
```python
import numpy as np
pos, d = 0, 4
i = np.arange(d // 2)
freq = 1.0 / (10000 ** (2 * i / d))
pe0 = np.zeros(d)
pe0[0::2] = np.sin(pos * freq)
pe0[1::2] = np.cos(pos * freq)
print(pe0)  # [0. 1. 0. 1.]
```
::

Position `0` is `[0, 1, 0, 1]` for `d_model=4`. The cosine channels are 1. A unit test that expects `pe[0]` to be zeros will fail on a correct implementation, or worse, pass on a broken all-zero table.

</details>

## Why Attention Needs Position

Self-attention scores depend on content dots `q_i · k_j`. Permute the input rows and, without position, the set of scores only permutes with them. The causal mask injects a weak order signal: position `t` sees `t+1` keys. That is not enough to mark absolute index or relative distance in the residual stream. Early GPTs therefore added a position vector to each token embedding.

::code-wrapper{language="python"}
```python
import numpy as np
tok = np.array([[1.0, 0.0], [1.0, 0.0]])  # two identical tokens
print(tok[0] @ tok[1])  # content cannot tell order
```
::

Position can enter as an additive vector, as a rotation of Q and K, or as a bias on attention scores. Those three families cover sinusoidal, learned absolute, RoPE, and ALiBi.

## Sinusoidal Absolute Encodings

The original transformer used fixed sinusoids. For position `p` and channel pair `i`:

`PE(p, 2i) = sin(p / 10000^{2i/d})`

`PE(p, 2i+1) = cos(p / 10000^{2i/d})`

Low channels oscillate fast. High channels oscillate slowly. The vector is unique for each `p` in a wide range, and `PE(p+k)` is a linear function of `PE(p)` for fixed `k`, which gives the model a path to relative offsets.

::code-wrapper{language="python"}
```python
import numpy as np

def sinusoidal(T, d):
    p = np.arange(T)[:, None]
    i = np.arange(d // 2)[None, :]
    freq = 1.0 / (10000 ** (2 * i / d))
    pe = np.zeros((T, d))
    pe[:, 0::2] = np.sin(p * freq)
    pe[:, 1::2] = np.cos(p * freq)
    return pe
```
::

::code-wrapper{language="python"}
```python
import numpy as np
p, i = 1, np.arange(2)
freq = 1.0 / (10000 ** (2 * i / 4))
print(np.round(np.sin(p * freq), 3), np.round(np.cos(p * freq), 3))
```
::

Add `PE` to token embeddings before the first block. Do not add it again at every layer unless the architecture says so. Sinusoids need no learned parameters and can be evaluated at positions beyond the training length. Extrapolation still fails in practice because the rest of the network never saw those sums.

**Tricky**: `d_model` must be even for this pair layout. An odd width needs a leftover channel defined on purpose.

## Learned Absolute Positions

A learned table `nn.Embedding(n_ctx, d_model)` stores one vector per index `0 .. n_ctx-1`. Training fits those vectors to the corpus. The table is simple and often strong inside the trained window.

::code-wrapper{language="python"}
```python
import numpy as np
n_ctx, d = 8, 4
table = np.random.randn(n_ctx, d)
ids = np.array([0, 1, 2])
print(table[ids].shape)  # (3, 4)
```
::

The hard limit is `n_ctx`. Index `n_ctx` is out of range. Extending the table at serve time with zeros, copies of the last row, or interpolation is a new model, not the trained one. Fine-tuning on longer contexts can grow the table, but the new rows start untrained.

::code-wrapper{language="python"}
```python
import numpy as np
n_ctx = 8
pos = 8
print(pos < n_ctx)  # False — learned table cannot index this
```
::

Learned absolute positions also tie the model to the index origin. If you pack documents and continue ids across a boundary, the second document sees large indices it rarely saw at the start of training examples.

## RoPE: Rotate Queries and Keys

Rotary position embeddings (RoPE) do not add a vector to the residual stream. They rotate pairs of coordinates in Q and K by an angle proportional to position. After rotation, the dot product `q_m · k_n` depends on content and on the relative offset `m - n`.

For a 2-d pair `(x0, x1)` at position `p` with frequency `θ`:

`x0' = x0 cos(pθ) - x1 sin(pθ)`

`x1' = x0 sin(pθ) + x1 cos(pθ)`

::code-wrapper{language="python"}
```python
import numpy as np

def rotate_pair(x0, x1, angle):
    c, s = np.cos(angle), np.sin(angle)
    return x0 * c - x1 * s, x0 * s + x1 * c
```
::

::code-wrapper{language="python"}
```python
import numpy as np
print(rotate_pair(1.0, 0.0, 0.0))          # (1, 0) — position 0 is identity
print(np.round(rotate_pair(1.0, 0.0, np.pi/2), 5))  # (0, 1)
```
::

Apply the same rotation family to every head, with a frequency per pair. Values are usually left unrotated. Because the score depends on relative offset, RoPE supports KV cache decode: rotate the new query and key at the current index, leave cached keys already rotated at their own indices.

::code-wrapper{language="python"}
```python
# cache stores K after RoPE at each key's position
# decode step t: rotate q_t and k_t with angle(t), append k_t
print("rotate at write time, reuse later")
```
::

RoPE still has a trained frequency range. Naive evaluation far past the training length changes the angles into a regime the layers never fit. Interpolation and YaRN-style rescaling exist; they are long-context tools, not free extrapolation. See [Long Context and Efficient Attention](/llm/22-long-context-and-efficient-attention).

## ALiBi: Distance Bias on Scores

ALiBi leaves Q and K unrotated and adds a linear bias to attention scores: `score_ij += -m_h * |i - j|` for causal models, with a slope `m_h` per head. Nearby keys get a smaller penalty than distant keys. There is no position table and no `n_ctx` embedding limit.

::code-wrapper{language="python"}
```python
import numpy as np
T, m = 4, 0.5
i = np.arange(T)[:, None]
j = np.arange(T)[None, :]
bias = -m * np.abs(i - j)
print(bias[3])  # [-1.5 -1.  -0.5  0. ]
```
::

Causal ALiBi uses `i - j` for `j ≤ i` and `-inf` for the future. Heads use different slopes so some heads stay local and some look farther.

::code-wrapper{language="python"}
```python
import numpy as np
slopes = np.array([1.0, 0.5])  # two heads, steeper = more local
print(slopes)
```
::

ALiBi often extrapolates more gracefully than learned absolute tables because the bias rule is defined at any distance. It still changes the score scale as `T` grows: a distance of 8000 times a slope is a large negative number, and softmax can ignore almost all far keys. That may be acceptable for local tasks and harmful when a far prompt token must remain visible.

## Extrapolation Failure

Train at length `L`. Serve at length `2L`. Failure modes differ by encoding:

- Learned absolute: missing rows, or untrained rows.
- Sinusoidal: defined, but the embedding sums at new phases were never trained.
- RoPE: defined, but angles and relative offsets leave the fitted range.
- ALiBi: defined, but long-range keys receive huge penalties.

::code-wrapper{language="python"}
```python
train_len, serve_len = 16, 32
print(serve_len > train_len)  # extrapolation regime
```
::

Measure extrapolation with a task that needs a far token, not only with perplexity on short packed windows. A model can keep local next-token loss stable while losing the ability to copy a name from the start of a long prompt.

::code-wrapper{language="python"}
```python
# probe: token 0 is a key, token T-1 must emit it
# if T exceeds train length, copy accuracy is the real test
print("probe far copy, not only short ppl")
```
::

Do not invent a pass threshold from a blog plot. Run the probe on your checkpoint.

## Off-by-One Position Ids

Position ids must match the convention the weights were trained with. Common bugs:

- Using `1..T` instead of `0..T-1` with a learned table shifts every lookup by one and drops the last id or indexes out of range.
- Forgetting that the BOS token occupies position 0, so the first real token is position 1.
- During KV-cache decode, passing position `0` for every new token instead of `cache_len`.
- Building RoPE angles from `arange(T)` at prefill, then from `0` at every decode step.

::code-wrapper{language="python"}
```python
import numpy as np
T = 4
print(np.arange(T))       # 0 1 2 3  — usual ids
print(np.arange(1, T+1))  # 1 2 3 4  — off-by-one if the table is 0-based
```
::

::code-wrapper{language="python"}
```python
cache_len = 7
pos_new = cache_len       # next token index if cache holds 0..6
print(pos_new)            # 7, not 0
```
::

Print `position_ids` for the first batch of a new trainer and for the first decode step of a new server. The two must agree on the origin.

## Packing Without Resetting Positions

Packing concatenates several documents into one sequence to fill `n_ctx`. If you do not reset position ids at document boundaries, document B continues the index of document A. With learned absolute positions, B's first token may receive a large index. With RoPE, relative distances inside B still work, but a causal model can attend across the boundary unless you also block attention between documents.

::code-wrapper{language="python"}
```python
# packed ids:  [docA tokens | docB tokens]
# no reset:    positions 0..|A|-1 then |A|..|A|+|B|-1
# reset:       positions 0..|A|-1 then 0..|B|-1
print("reset is a data-pipeline choice")
```
::

::code-wrapper{language="python"}
```python
import numpy as np
len_a, len_b = 3, 2
no_reset = np.arange(len_a + len_b)
reset = np.concatenate([np.arange(len_a), np.arange(len_b)])
print(no_reset, reset)
```
::

If the model was trained with resets, serving a packed prefill without resets is a train/serve skew. If the model was trained without resets, adding resets at serve time is also skew. Record the packing rule next to the tokenizer and the position scheme.

Attention masks belong with packing. Resetting positions does not stop document B from reading document A. You need a block-diagonal causal mask, or you accept cross-document attention as extra context. Either choice is valid only if training and serving match.

## Tips & Tricks

- Unit-test `pe[0]` for sinusoids: cosine channels are 1, not 0.
- Keep `position_ids` 0-based unless a checkpoint documents otherwise.
- At decode, set the new position to the current cache length.
- For RoPE, cache keys after rotation so later queries see consistent angles.
- When packing, log whether positions reset and whether cross-document attention is masked.
- Probe extrapolation with a far-copy task at `2×` train length.
- Assert learned-table lookups with `position_ids.max() < n_ctx`.

## Edge Cases & Gotchas

- An all-zero position buffer silently removes order.
- Odd `d_model` breaks pair-wise sinusoids and RoPE unless you define the leftover channel.
- Adding learned positions twice, at embed and again inside a block, doubles a signal the weights did not train with.
- RoPE applied to V as well as Q/K is a different model; most LLM recipes rotate Q and K only.
- ALiBi slopes copied from a paper with a different head count change locality.
- `position_ids` of shape `(T,)` broadcast wrongly against `(B, T)` embeddings if you forget the batch axis.
- Continuing positions across packed documents without a matching train recipe shifts learned absolute lookups.

## Quick Quiz

A learned table has `n_ctx=4`. A packed batch uses positions `np.arange(1, 5)` for a length-4 sequence. What fails?

::code-wrapper{language="python"}
```python
import numpy as np
n_ctx = 4
pos = np.arange(1, 5)
print(pos, pos.max() < n_ctx)
```
::

<details>
<summary>Answer</summary>

`pos` is `[1, 2, 3, 4]`. Index `4` is outside a 0-based table of length 4, so the lookup errors or wraps depending on the implementation. Even if you clipped, every token would see the neighbor's trained vector. Use `np.arange(4)` unless the checkpoint was trained 1-based, which is rare.

</details>

## Key Takeaways

- Attention without position is permutation-equivariant on content; order must be injected.
- Sinusoids are fixed and defined at any index; learned tables stop at `n_ctx`.
- RoPE rotates Q and K so scores depend on relative offset and work with a KV cache.
- ALiBi adds a per-head distance penalty to scores and needs no position table.
- Extrapolation past train length fails in encoding-specific ways; probe far dependencies.
- Off-by-one ids, decode positions stuck at 0, and packing without the trained reset rule are silent quality bugs.
