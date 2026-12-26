---
title: "07 — Recurrent Networks and BPTT"
description: "RNN cells, hidden state, unrolling, BPTT, vanishing and exploding gradients, truncated BPTT, teacher forcing, and sequential compute."
section: "Sequence Models"
tags: ["rnn", "bptt", "hidden-state", "gradients", "sequence-models"]
---

# 07 — Recurrent Networks and BPTT

You train a character model on log lines. The loss on short prefixes looks fine. On a 200-token line the model forgets whether a quote opened at the start. The hidden state at step `t` is a function of every earlier step, and the gradient of a late error must travel back through every one of those steps. That path is backpropagation through time.

**Practice goal** · Unroll a 3-step RNN by hand and write the gradient of the last loss with respect to the first hidden state.

::request-flow{steps="First token/Hidden state/Next state/Backward pass" actions="Encode,Carry,Unroll" notes="Initialize a hidden vector for a new sequence. Reset it between unrelated documents.|Combine the first embedding and previous state using shared recurrent weights.|Reuse those same weights with the second embedding. Earlier information must survive in a fixed-width state.|Unroll the updates and sum gradients into shared weights. Truncation limits how far the loss teaches earlier steps."}
::

## Quick prediction

What happens here, and why?

::code-wrapper{language="python"}
```python
import numpy as np
h = np.array([1.0]); W = np.array([[0.5]])
for _ in range(40):
    h = np.tanh(W @ h)
print(h, np.linalg.norm(h))
```
::

<details>
<summary>Check your reasoning</summary>

`h` shrinks toward 0. Each step multiplies by `W` then squashes with `tanh`. With `|W| < 1` and a saturating nonlinearity, the recurrent map is a contraction. After 40 steps the state is near the origin, so early tokens leave almost no trace.

</details>

<details>
<summary>Compare your solution</summary>

::code-wrapper{language="python"}
```python
import numpy as np
h = np.array([1.0]); W = np.array([[1.5]])
for t in range(8):
    h = np.tanh(W @ h)
    print(t, float(h[0]))
```
::

The printed values climb toward `tanh`'s saturation near `±1` and then stick. A recurrent weight larger than 1 can explode the pre-activation, but `tanh` caps the hidden state. The gradient still suffers: once `tanh` saturates, its local derivative is near 0, so later losses barely update earlier steps.

</details>

## The RNN Cell

A vanilla Elman RNN maps an input vector `x_t` and a previous hidden state `h_{t-1}` to a new hidden state `h_t`:

`h_t = tanh(W_xh x_t + W_hh h_{t-1} + b_h)`

`W_xh` reads the current token embedding. `W_hh` mixes the previous summary. The same weights are reused at every time step. That weight sharing is what makes the model a recurrent network rather than a stack of independent layers.

::code-wrapper{language="python"}
```python
import numpy as np

def rnn_cell(x, h, Wxh, Whh, bh):
    return np.tanh(Wxh @ x + Whh @ h + bh)
```
::

A language-model head then maps `h_t` to logits over the vocabulary: `logits_t = W_hy h_t + b_y`. Softmax and cross-entropy against the next token give the step loss. Total loss is the sum or mean of step losses.

::code-wrapper{language="python"}
```python
import numpy as np

def logits(h, Why, by):
    return Why @ h + by
```
::

Hidden size is a design choice, not a property of the vocabulary. A 256-d hidden state can summarize a 50k-token vocabulary only after the embedding from [Embeddings and Representation Geometry](/llm/06-embeddings-and-representation-geometry) has already mapped ids to vectors.

## Hidden State as a Running Summary

`h_t` is the model's only memory of `x_1 ... x_t`. There is no separate tape of past tokens inside the cell. If a fact is not encoded in `h_t`, later steps cannot recover it except by chance.

::code-wrapper{language="python"}
```python
import numpy as np

def run_rnn(xs, h0, Wxh, Whh, bh):
    h, hs = h0, []
    for x in xs:
        h = np.tanh(Wxh @ x + Whh @ h + bh)
        hs.append(h)
    return hs
```
::

**Tricky**: two different prefixes can collide in hidden space. If `h_t(prefix_a) ≈ h_t(prefix_b)`, the model will emit similar next-token distributions even when the prefixes demanded different continuations. Capacity of `h` and the conditioning of `W_hh` decide how often that happens.

Initialize `h_0` to zeros unless you have a learned start vector. A random `h_0` injects a fake prefix the model never saw in the data.

::code-wrapper{language="python"}
```python
import numpy as np
h0 = np.zeros(4)
print(h0.shape)  # (hidden,)
```
::

## Unrolling Through Time

Unrolling copies the cell once per time step and draws the recurrent edge from `h_{t-1}` to `h_t`. The unrolled graph is a deep feedforward net with tied weights. Depth equals sequence length.

::code-wrapper{language="python"}
```python
# length-3 unroll, same weights at every step
# h1 = cell(x1, h0)
# h2 = cell(x2, h1)
# h3 = cell(x3, h2)
# L  = L1(h1) + L2(h2) + L3(h3)
```
::

Because weights are tied, the gradient of `W_hh` is the sum of the per-step contributions. Forgetting to add those contributions is a common from-scratch bug: you update `W_hh` as if it were three independent matrices.

::code-wrapper{language="python"}
```python
import numpy as np
dW = np.zeros((2, 2))
for dW_t in [np.ones((2, 2)), np.ones((2, 2)) * 2]:
    dW += dW_t
print(dW[0, 0])  # 3.0 — tied weights accumulate
```
::

Sequence length is data, not architecture. A model trained with unroll length 32 still accepts length 33 at inference; it just runs one more cell application. Training cost and gradient path length both grow with the unroll you actually backpropagate.

## Backpropagation Through Time

BPTT is reverse-mode autodiff on the unrolled graph. Start at the last loss and walk backward. At step `t` you receive `dh_t` from the local loss head and from the future through `W_hh`.

Local pieces for `h_t = tanh(a_t)` with `a_t = W_xh x_t + W_hh h_{t-1} + b_h`:

- `da_t = dh_t * (1 - h_t ** 2)` because `tanh'(a) = 1 - tanh(a)^2`
- `dW_xh += da_t x_t^T`, `dW_hh += da_t h_{t-1}^T`, `db_h += da_t`
- `dh_{t-1} += W_hh^T da_t`

::code-wrapper{language="python"}
```python
import numpy as np

def bptt_step(dh, h, x, h_prev, Whh):
    da = dh * (1.0 - h ** 2)
    dWxh = np.outer(da, x)
    dWhh = np.outer(da, h_prev)
    dh_prev = Whh.T @ da
    return dWxh, dWhh, da, dh_prev
```
::

The term that matters for long memory is the product of Jacobians along the recurrent path. With `h_i = tanh(W_hh h_{i-1} + ...)`, the forward Jacobian is `diag(1 - h_i^2) W_hh`. Reverse mode applies the transpose of that factor at every step from `k` back to `t`.

::code-wrapper{language="python"}
```python
import numpy as np

def recurrent_jacobian(h, Whh):
    dtanh = 1.0 - h ** 2
    return (dtanh[:, None] * Whh)  # rows scaled by tanh'
```
::

If you implement BPTT yourself, store every `h_t` from the forward pass. Recomputing `tanh` from stored pre-activations is also fine. Dropping `h_t` and trying to invert the cell is not.

## Vanishing and Exploding Gradients

The product of many recurrent Jacobians is the whole story. If the typical singular value of `diag(tanh') W_hh` is below 1, the product shrinks exponentially with distance. Early tokens receive a near-zero gradient from a late loss. If the typical singular value is above 1, the product grows exponentially and the update overflows or oscillates.

::code-wrapper{language="python"}
```python
import numpy as np
J = np.array([[0.5]])
print(np.linalg.matrix_power(J, 20))  # [[9.53674316e-07]]
J = np.array([[1.5]])
print(np.linalg.matrix_power(J, 20))  # [[3325.25673008]]
```
::

`tanh` makes vanishing more likely than exploding in the hidden state, because `|tanh'| ≤ 1` and saturation pushes `tanh'` toward 0. Exploding still happens when `W_hh` has large singular values and the pre-activations stay in the linear region of `tanh`. Gradient clipping caps the update; it does not restore a vanished signal.

::code-wrapper{language="python"}
```python
import numpy as np

def clip_by_norm(g, max_norm=1.0):
    n = np.linalg.norm(g)
    return g * (max_norm / n) if n > max_norm else g
```
::

**Tricky**: a loss that depends only on the last token of a length-100 sequence sends gradient through 99 recurrent multiplies. A loss at every step still has long paths, but short paths also exist, so training can look healthy while long-range credit assignment remains weak.

## Truncated BPTT

Full BPTT on a 10k-token document stores 10k hidden states and walks 10k steps backward. Truncated BPTT cuts the backward window. You still run the forward recurrence across the long stream, but you only backpropagate `k` steps, then detach `h` and continue.

::code-wrapper{language="python"}
```python
# conceptual truncated loop
# h = h0
# for chunk in chunks_of_length_k:
#     hs, loss = forward(chunk, h)
#     loss.backward()          # gradient stops at the chunk start
#     h = hs[-1].detach()      # carry state, drop graph
```
::

Truncation biases the gradient: dependencies longer than `k` never receive a direct learning signal. Carry-over of the numeric hidden state still lets the forward model use older context. The mismatch is easy to miss in logs: training loss can fall because local prediction improved, while a probe that needs 200-step memory stays flat.

::code-wrapper{language="python"}
```python
import torch
h = torch.zeros(1, 8, requires_grad=True)
h_carry = h.detach()          # next chunk cannot send grad into this h
print(h_carry.requires_grad)  # False
```
::

Choose `k` from the dependency length you care about, not from GPU memory alone. If quotes close after 80 tokens, `k=16` trains a local character model.

## Teacher Forcing vs Free Running

Teacher forcing feeds the gold previous token as the next input. Free running feeds the model's own previous prediction. Training almost always uses teacher forcing: the loss at step `t` is well-defined, and the input distribution matches the corpus.

::code-wrapper{language="python"}
```python
# teacher forcing: x_t is the gold token at t
# free running:    x_t is argmax or sample from logits_{t-1}
```
::

At generation time the model is free running. One wrong token changes every later input. Errors compound. That train/serve gap is exposure bias; [LSTMs, GRUs, and Seq2Seq](/llm/08-lstms-grus-and-seq2seq) treats it in the encoder-decoder setting.

::code-wrapper{language="python"}
```python
import numpy as np
gold = [1, 4, 4, 2]
pred = [1, 4, 7, 2]  # one mistake at step 2
print(gold[2] == pred[2])  # False — later free-running inputs diverge
```
::

Scheduled sampling mixes gold and predicted inputs during training. It is a partial fix and a common source of silent bugs: if you sample from a stale snapshot of the model, or if you forget to stop gradients through the sampled ids, the objective is no longer the one you think you are optimizing.

## Why Sequential Compute Hurts

Step `t` needs `h_{t-1}`. You cannot compute all time steps in parallel inside one sequence. Batching across sequences helps occupancy. Length still serializes the critical path.

::code-wrapper{language="python"}
```python
# parallel over batch, serial over time
# for t in range(T):
#     H[:, t] = cell(X[:, t], H[:, t-1])
```
::

A transformer later replaces this chain with attention, which mixes all positions in a small number of matrix multiplies. The RNN tax remains: latency grows with `T`, and BPTT depth grows with `T`. Those two facts, plus vanishing gradients, are why recurrent language models lost the long-context race even when gated cells improved memory. The next architecture that keeps a residual path across depth is in [The Transformer Architecture](/llm/10-the-transformer-architecture).

Training throughput also suffers. Kernel launch and memory traffic repeat `T` times. A length-2048 RNN step is 2048 dependent matvecs per layer. Hardware that wants large GEMMs sees skinny work.

## A Minimal NumPy Training Step

Keep shapes explicit: `X` is `(T, input)`, `H` is `(T, hidden)`.

::code-wrapper{language="python"}
```python
import numpy as np

def forward_loss(xs, targets, params, h0):
    Wxh, Whh, bh, Why, by = params
    h, loss, cache = h0, 0.0, []
    for x, y in zip(xs, targets):
        h = np.tanh(Wxh @ x + Whh @ h + bh)
        logit = Why @ h + by
        p = np.exp(logit - logit.max()); p /= p.sum()
        loss += -np.log(p[y] + 1e-12)
        cache.append((x, h, p, y))
    return loss, cache
```
::

Check one gradient with finite differences on a 3-step toy before you trust a long unroll. BPTT bugs usually show up as a missing `+=` on `dW_hh` or a forgotten `dh` from the future.

::code-wrapper{language="python"}
```python
import numpy as np
eps = 1e-5
# (loss(w+eps) - loss(w-eps)) / (2*eps)  vs analytic dW
print(eps)
```
::

## Tips & Tricks

- Store every hidden state from the forward pass; BPTT needs `h_t` and `h_{t-1}` at each step.
- Accumulate `dW_hh` across time. Tied weights mean one matrix, many contributions.
- Clip the global gradient norm before the optimizer step when recurrent weights are large.
- Detach carried state at truncated-BPTT boundaries so the graph does not silently grow.
- Probe long-range memory with a synthetic copy or quote-closing task, not only with average next-token loss.
- Finite-difference one weight on a length-3 sequence before scaling to real data.
- Keep `h_0` zeros or a learned vector, and log its norm if you learn it.

## Edge Cases & Gotchas

- `tanh` saturation zeros the local derivative. A hidden state stuck at `±1` blocks BPTT even if the forward pass looks stable.
- Truncated BPTT with carry still trains; it does not train dependencies longer than the window.
- Teacher forcing hides exposure bias. Always sample a free-running continuation before you trust a checkpoint.
- Resetting `h` at every batch row is required. Leaking `h` across unrelated sequences teaches false context.
- Variable-length batches need a mask on the loss. Padding tokens must not contribute to cross-entropy.
- A loss only on the last step makes vanishing worse: every gradient travels the full length.
- In-place writes to `h` during the forward pass destroy values BPTT still needs.

## Quick Quiz

What does this print, and what does it imply for a length-30 RNN with the same `W`?

::code-wrapper{language="python"}
```python
import numpy as np
J = np.diag([0.9, 0.9])
print(np.linalg.norm(np.linalg.matrix_power(J, 30), ord=2))
```
::

<details>
<summary>Answer</summary>

The 2-norm of `J^30` is `0.9 ** 30`, about `0.042`. After 30 recurrent steps a gradient is scaled by roughly that factor if every Jacobian equals `J`. Early tokens receive a few percent of the late-step signal. Real RNNs also multiply by `tanh'` and by `W_hh`, so the shrink is often stronger. This is vanishing gradients in one number.

</details>

## Key Takeaways

- An RNN cell reuses the same weights at every step and stores history only in `h_t`.
- Unrolling turns a length-`T` sequence into a depth-`T` net with tied parameters.
- BPTT multiplies recurrent Jacobians; those products vanish or explode with distance.
- Truncated BPTT saves memory and cuts long-range credit assignment.
- Teacher forcing trains on gold prefixes; generation is free running and compounds errors.
- Time is serial: step `t` waits for `h_{t-1}`, so latency and BPTT depth both grow with `T`.
