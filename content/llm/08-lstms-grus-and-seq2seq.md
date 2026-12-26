---
title: "08 — LSTMs, GRUs, and Seq2Seq"
description: "LSTM and GRU gates, seq2seq bottlenecks, attention as a preview, exposure bias, bidirectional versus causal models, and padding in packed batches."
section: "Sequence Models"
tags: ["lstm", "gru", "seq2seq", "teacher-forcing", "exposure-bias"]
---

# 08 — LSTMs, GRUs, and Seq2Seq

You replace the vanilla RNN from [Recurrent Networks and BPTT](/llm/07-recurrent-networks-and-bptt) with an LSTM on the same quote-closing logs. Short lines improve. Lines that open a quote, emit 80 characters, then need a matching close still fail. The cell state can carry a bit farther, but the encoder-decoder setup you added for translation still squeezes the whole source into one vector. Gates help memory. They do not remove the bottleneck.

**Practice goal** · Compute one LSTM step by hand for a 2-d input and show which gate would keep a carried bit alive.

::request-flow{steps="Source words/Encoder state/Gated memory/Target decoder" actions="Read,Retain,Generate" notes="Read a source sentence in order. A translation can have a different length from the input.|The encoder summarizes each step. A simple sequence-to-sequence model passes its final state to the decoder.|An LSTM uses a separate cell with gates for forgetting and writing. A GRU updates a combined hidden state.|Begin with a start token. During training feed the known previous target, then test using generated tokens."}
::

## Quick prediction

What happens here, and why?

::code-wrapper{language="python"}
```python
import numpy as np
f = 1.0 / (1.0 + np.exp(-8.0))   # forget gate near 1
c_prev, c_tilde = 3.0, 0.0
c = f * c_prev + (1.0 - f) * c_tilde
print(round(f, 4), round(c, 4))
```
::

<details>
<summary>Check your reasoning</summary>

`f` is about `0.9997`, and `c` stays about `2.999`. A forget gate near 1 copies the previous cell almost unchanged. That additive carry is the LSTM's answer to vanishing products of `W_hh`. The bit survives this step because the gate, not `tanh`, decided to keep it.

</details>

<details>
<summary>Compare your solution</summary>

::code-wrapper{language="python"}
```python
import numpy as np
f = 1.0 / (1.0 + np.exp(8.0))    # forget gate near 0
c_prev, c_tilde = 3.0, 0.5
c = f * c_prev + (1.0 - f) * c_tilde
print(round(float(f), 4), round(float(c), 4))
```
::

`f` is about `0.0003`, and `c` is about `0.5`. The previous cell is wiped and replaced by the candidate. A stuck-closed forget gate is how an LSTM forgets on purpose. If the gate never opens, long-range credit still dies, only now the failure is a learned gate rather than a raw recurrent multiply.

</details>

## Why Gates Exist

A vanilla RNN writes `h_t = tanh(W x_t + U h_{t-1})`. Every step overwrites the whole state through a saturating nonlinearity. An LSTM keeps a separate cell `c_t` and uses gates in `(0, 1)` to decide what to keep, write, and read.

The forget, input, and output gates are sigmoids of the concatenated `[h_{t-1}, x_t]`. The candidate cell is a `tanh`. The cell update is additive:

`c_t = f_t * c_{t-1} + i_t * c̃_t`

`h_t = o_t * tanh(c_t)`

::code-wrapper{language="python"}
```python
import numpy as np

def sigmoid(z):
    return 1.0 / (1.0 + np.exp(-z))
```
::

Additive `c_t` gives BPTT a path whose local factor is `f_t`, not `diag(tanh') U`. If `f_t` stays near 1, gradients travel farther. If `f_t` stays near 0, the path is cut. Gates move the vanishing problem into learned, input-dependent decisions.

## One LSTM Step

Pack the four affine maps into one matrix for the concatenated input. Many libraries do this so a single GEMM produces all gate pre-activations.

::code-wrapper{language="python"}
```python
import numpy as np

def lstm_step(x, h, c, W, b):
    z = W @ np.concatenate([h, x]) + b
    i, f, o, g = np.split(z, 4)
    i, f, o = 1/(1+np.exp(-i)), 1/(1+np.exp(-f)), 1/(1+np.exp(-o))
    c = f * c + i * np.tanh(g)
    h = o * np.tanh(c)
    return h, c
```
::

**Tricky**: some implementations apply the forget bias of `+1` at init so `f` starts near 1. Without that, a freshly initialized LSTM forgets by default and trains like a short-memory RNN until the bias moves.

::code-wrapper{language="python"}
```python
import numpy as np
print(1.0 / (1.0 + np.exp(-1.0)))  # ~0.731 — mild keep
print(1.0 / (1.0 + np.exp(0.0)))   # 0.5   — half forget at zero bias
```
::

Cell state is not the hidden state. Downstream layers and the output head usually read `h_t`, not `c_t`. A probe that inspects only `h` can miss a bit that lives in `c` while `o` is closed.

## GRU: Two Gates, One State

A GRU drops the separate cell. An update gate `z` interpolates between the previous hidden state and a candidate. A reset gate `r` decides how much of `h_{t-1}` enters the candidate.

`z_t = σ(...)`, `r_t = σ(...)`

`h̃_t = tanh(W x_t + U (r_t * h_{t-1}))`

`h_t = (1 - z_t) * h_{t-1} + z_t * h̃_t`

::code-wrapper{language="python"}
```python
import numpy as np

def gru_mix(h_prev, h_tilde, z):
    return (1.0 - z) * h_prev + z * h_tilde
```
::

When `z` is near 0, `h_t ≈ h_{t-1}`: the GRU copies. When `z` is near 1, the candidate replaces the state. The reset gate can ignore the past while writing a new candidate, which is useful at phrase boundaries.

::code-wrapper{language="python"}
```python
import numpy as np
h_prev, h_tilde = np.array([2.0, -1.0]), np.array([0.0, 0.0])
print(gru_mix(h_prev, h_tilde, z=0.0))  # copy
print(gru_mix(h_prev, h_tilde, z=1.0))  # replace
```
::

GRUs have fewer parameters than LSTMs for the same hidden size: three affine maps versus four. On many sequence tasks the two are close. Choose by validation, not by folklore. Both still run sequentially in time.

## Seq2Seq and the Fixed-Vector Bottleneck

A classic encoder-decoder reads a source sequence with one RNN and writes a target sequence with another. The encoder's last hidden state `h_T` is the only bridge. The decoder starts from that vector and generates until EOS.

::code-wrapper{language="python"}
```python
# encoder: h_t = rnn(x_t, h_{t-1}) for t = 1..T
# bridge:  s_0 = h_T
# decoder: s_k = rnn(y_{k-1}, s_{k-1});  y_k ~ softmax(W s_k)
```
::

`h_T` has fixed width. A 5-token source and a 500-token source share the same bottleneck. Information from early source tokens must survive every encoder step and then every decoder step. Length hurts twice.

::code-wrapper{language="python"}
```python
import numpy as np
h_T = np.zeros(8)          # entire source, regardless of T
print(h_T.shape)           # (8,)
```
::

Reversing the source before encoding was a historical trick: the last encoder state then sits next to the first source tokens, which the decoder needs first. It is a symptom of the bottleneck, not a cure.

## Attention as the Fix, Preview

Attention lets the decoder, at each target step, read a weighted sum of all encoder states instead of only `h_T`. The weights depend on the current decoder state. Early source tokens stay addressable.

::code-wrapper{language="python"}
```python
import numpy as np

def attend(query, keys, values):
    scores = keys @ query
    w = np.exp(scores - scores.max())
    w = w / w.sum()
    return w @ values, w
```
::

This is still a recurrent decoder in classic seq2seq. The encoder states form a memory the decoder queries. [Attention from First Principles](/llm/09-attention-from-first-principles) derives the scaled dot-product form used in transformers. The point to keep now: the fix is random access to past states, not a larger `h_T`.

## Teacher Forcing, Free Running, Exposure Bias

Training a decoder with teacher forcing feeds gold `y_{k-1}`. Generation feeds the model's own previous token. The training input distribution is the corpus. The generation input distribution is the model's mistakes.

::code-wrapper{language="python"}
```python
gold = ["<s>", "the", "cat", "sat"]
# train step 3 input: "cat"
# if generate emitted "dog" at step 2, step 3 input is "dog"
```
::

Exposure bias is that mismatch. A decoder that only ever saw gold prefixes can derail after one bad token because those prefixes never appeared in training. Beam search and scheduled sampling change the symptom. They do not make teacher-forced training identical to free running.

::code-wrapper{language="python"}
```python
import numpy as np
# greedy free run: always take argmax, feed it back
logits = np.array([0.1, 2.0, 0.3])
print(int(logits.argmax()))  # 1 — this id becomes the next input
```
::

Loss on teacher-forced validation can look strong while free-running samples drift. Always decode a few held-out sources without gold targets before you ship a seq2seq checkpoint.

## Bidirectional vs Causal

A bidirectional encoder runs one RNN left-to-right and one right-to-left, then concatenates states. Position `t` can use tokens on both sides. That is valid for encoding a complete source. It is invalid for a causal language model that must predict token `t+1` without seeing the future.

::code-wrapper{language="python"}
```python
# bidirectional encoder state at t:
# h_t = concat(forward_h_t, backward_h_t)
# backward_h_t depends on x_{t+1} ... x_T
```
::

**Tricky**: using a bidirectional encoder as a next-token model leaks the answer. The backward state at position `t` already read `x_{t+1}`. Accuracy looks excellent and the model is cheating.

::code-wrapper{language="python"}
```python
tokens = ["the", "cat", "sat"]
# causal LM at "cat" may use "the" and "cat"
# bidirectional encoder at "cat" also uses "sat"
print(tokens[2])  # future token — illegal for causal prediction
```
::

Decoder RNNs in seq2seq are causal: they may read the full encoded source, and they may read previously generated target tokens, never future target tokens. Transformers enforce the same rule with a causal mask, covered in [Multi-Head Attention, Masks, and KV Cache](/llm/11-multi-head-attention-masks-and-kv-cache).

## Padding and Packed Batches

Sequences in a batch rarely share a length. The usual fix is to pad to `T_max` and carry a length or mask. The RNN must not treat pad tokens as real inputs, and the loss must ignore pad targets.

::code-wrapper{language="python"}
```python
import numpy as np
ids = np.array([[4, 5, 6, 0],
                [7, 8, 0, 0]])  # 0 = pad
mask = ids != 0
print(mask.astype(int))
```
::

If you run the cell on pad steps, `h` keeps evolving on junk. Later real tokens in a packed layout, or a naive "use last hidden", then read a corrupted state. For a padded batch, take the hidden state at index `length-1` per row, not at `T_max-1`.

::code-wrapper{language="python"}
```python
import numpy as np
lengths = np.array([3, 2])
H = np.arange(2 * 4 * 1).reshape(2, 4, 1)  # (B, T, 1)
last = H[np.arange(2), lengths - 1]
print(last.ravel())  # [2 5] — not the pad positions 3 and 7
```
::

Packed sequences concatenate several examples into one row with boundary flags. A recurrent state must reset at each boundary. If you forget the reset, example B starts with example A's memory. Packing raises occupancy and creates a silent cross-example leak when resets are missing.

::code-wrapper{language="python"}
```python
# packed: [ex1 tokens | ex2 tokens]
# at the first token of ex2: h = h0, not h_from_ex1
```
::

`torch.nn.utils.rnn.pack_padded_sequence` stores only real steps so the cuDNN kernel can skip pads. You must sort by descending length unless you pass `enforce_sorted=False`. Unpacking restores the padded layout for the loss.

## LSTM Backward Notes

BPTT through an LSTM splits across `h` and `c`. The cell path `dc_t = dc_{t+1} * f_{t+1} + ...` is the long highway. Gate gradients still pass through sigmoid and `tanh`, which saturate.

::code-wrapper{language="python"}
```python
import numpy as np
f_next = 0.99
dc_next = 1.0
print(f_next * dc_next)  # 0.99 — mild shrink per step
```
::

Clip gradients. LSTM gates can still explode if pre-activations grow. Watch for NaNs in `c` when forget gates stay near 1 for thousands of steps and the candidate keeps adding.

## Tips & Tricks

- Initialize LSTM forget bias positive so training starts in keep-memory mode.
- Log mean forget-gate activations. A mean near 0 means the cell is wiping itself every step.
- For padded batches, gather `h` at `lengths-1`, never at the last padded index.
- Reset recurrent state at packed-sequence boundaries.
- Decode free-running samples; teacher-forced loss hides exposure bias.
- Use a bidirectional encoder only when the full source is allowed to be visible.
- Finite-difference one LSTM gate weight on a 3-step toy before a long run.

## Edge Cases & Gotchas

- `h_t` and `c_t` are different tensors. LSTM decode must restore both. A GRU has only `h`.
- A GRU update gate of 0 copies `h`. A forget gate of 0 in an LSTM wipes `c`. The zeros mean opposite things.
- Last-state seq2seq fails first on long sources. Check length buckets, not only average BLEU-style scores.
- Bidirectional states at position `t` contain future tokens. Never feed them to a causal head.
- Pad id `0` is unsafe if `0` is a real token. Use an explicit mask.
- `pack_padded_sequence` with unsorted lengths raises or silently mis-packs depending on version and flags.
- Teacher forcing with a shifted target off by one trains the model to copy the current token.

## Quick Quiz

A padded batch has lengths `[4, 1]` and `T_max = 4`. You take `H[:, -1]` as the encoder summary. What goes wrong for row 1?

::code-wrapper{language="python"}
```python
import numpy as np
lengths = np.array([4, 1])
print(lengths - 1, np.array([3, 3]))
```
::

<details>
<summary>Answer</summary>

Row 1's last real step is index `0`, not index `3`. `H[:, -1]` reads three pad updates after the only real token. The summary for the short sequence is a pad-evolved state. Gather with `lengths - 1`: indices `[3, 0]`. The printed arrays show the correct last indices versus the mistaken last-column index.

</details>

## Key Takeaways

- LSTM cell state updates additively; forget gates near 1 create a longer gradient path than a vanilla RNN.
- A GRU copies or replaces its single hidden state with an update gate.
- Seq2seq that bridges with one vector bottlenecks long sources; attention keeps encoder states addressable.
- Teacher forcing and free running see different prefixes; that gap is exposure bias.
- Bidirectional encoders read the future and must not drive a causal next-token head.
- Padding and packing need masks, length gathers, and state resets at boundaries.
