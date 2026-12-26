---
title: "10 — The Transformer Architecture"
description: "Encoder versus decoder stacks, residual streams, a full transformer block, parameter counts, decoder-only GPT generation, and a compact implementation sketch."
section: "Transformers"
tags: ["transformer", "encoder", "decoder", "residuals", "gpt"]
---

# 10 — The Transformer Architecture

You have scaled dot-product attention from [Attention from First Principles](/llm/09-attention-from-first-principles). A translation batch still needs a source stack that can read both directions, a target stack that cannot see the future, and a residual path so a deep stack trains. The transformer is that wiring: token embeddings plus positions, a stack of identical blocks, and a head that emits logits. Generation then becomes repeated next-token prediction.

**Practice goal** · Count the parameters of one decoder block with `d_model=8`, `n_heads=2`, and `d_ff=32`, ignoring biases and norms.

::request-flow{steps="Input vectors/Causal attention/Feed-forward/Vocabulary head" actions="Mix,Refine,Project" notes="For a decoder, embed each ID and provide position information. Four tokens at width eight form four rows of eight features.|Mix information across visible positions. Preserve an identity path by adding each attention update to its input.|Transform each row separately with shared weights and another residual connection. Repeat the block for depth.|Project the final normalized row to vocabulary scores. Training can score every row while generation uses the last one."}
::

**Design experiment** · Double the context while keeping width and depth fixed. Watch the cache grow while the weight count stays constant. Reset the context, then double the width and compare the two costs.

::model-lab
::

## Quick prediction

What happens here, and why?

::code-wrapper{language="python"}
```python
import numpy as np
x = np.array([1.0, 2.0])
attn_out = np.array([0.5, -0.5])
print(x + attn_out)
```
::

<details>
<summary>Check your reasoning</summary>

The residual add returns `[1.5, 1.5]`. Attention writes a delta onto the stream. If attention outputs zeros, the block still passes `x` through. Depth stays trainable because identity is the default path, not a reconstructed copy of `x` through a saturating stack.

</details>

<details>
<summary>Compare your solution</summary>

::code-wrapper{language="python"}
```python
import numpy as np
x = np.array([1.0, 2.0])
attn_out = np.array([0.5, -0.5])
print(attn_out)       # no residual: the stream is replaced
print(x + attn_out)   # residual: the stream is updated
```
::

Without the add, the block output is only the attention mix. Token identity and earlier features must be re-encoded by attention itself. With the add, attention can specialize in the delta. Deep transformers rely on that residual stream; [Transformer Blocks: Norms, Residuals, FFNs](/llm/13-transformer-blocks-norms-residuals-ffns) covers pre-norm versus post-norm placement.

</details>

## Encoder, Decoder, and What Each May See

The original transformer has two stacks.

The **encoder** reads the full source. Each block is bidirectional self-attention, then a position-wise feedforward net, with residuals and norms. Padding masks hide pad keys. There is no causal mask: every source position may read every other source position.

The **decoder** writes the target. Each block has three sublayers: causal self-attention on the target prefix, cross-attention that queries the encoder memory, then a feedforward net. Causal masking stops position `t` from reading target tokens `> t`.

::code-wrapper{language="python"}
```python
# encoder block:  x = x + self_attn(norm(x))     # bidirectional
#                 x = x + ffn(norm(x))
# decoder block:  x = x + causal_self_attn(norm(x))
#                 x = x + cross_attn(norm(x), memory)
#                 x = x + ffn(norm(x))
```
::

A decoder-only language model drops the encoder and the cross-attention. The prompt and the continuation live in one causal stream. That is the GPT layout used in [GPT from Scratch](/llm/16-gpt-from-scratch).

::code-wrapper{language="python"}
```python
# decoder-only block:
# x = x + causal_self_attn(norm(x))
# x = x + ffn(norm(x))
```
::

**Tricky**: "decoder" in the original paper means causal target stack with cross-attention. "Decoder-only" means a causal stack with no encoder memory. Mixing those names causes people to add a useless cross-attention to a GPT.

## Embeddings, Positions, and the Residual Stream

Token ids become vectors through an embedding table. Positions enter through an encoding added to those vectors, or later through rotary maps inside attention. [Positional Encodings](/llm/12-positional-encodings) covers the variants. After that add, every block reads and writes a tensor of shape `(batch, time, d_model)`. That tensor is the residual stream.

::code-wrapper{language="python"}
```python
import numpy as np
tok = np.random.randn(5, 8)   # 5 tokens, d_model=8
pos = np.random.randn(5, 8)
x = tok + pos
print(x.shape)                # (5, 8) — residual stream
```
::

The stream width `d_model` stays constant through the stack. Attention and the FFN may expand internally, then project back to `d_model` so the residual add is legal.

::code-wrapper{language="python"}
```python
import numpy as np
x = np.ones((5, 8))
delta = np.zeros((5, 8))
print((x + delta).shape)  # residual requires matching shapes
```
::

If a projection returns `(5, 16)`, the add fails or broadcasts wrongly. Shape asserts at block boundaries catch this faster than a late loss spike.

## Anatomy of One Block

A pre-norm decoder-only block is the common modern default:

1. `h = norm(x)`
2. `x = x + attention(h)` with a causal mask
3. `h = norm(x)`
4. `x = x + ffn(h)`

The FFN is position-wise: the same MLP applies to every time step independently. It usually expands to `d_ff ≈ 4 d_model`, applies a nonlinearity, then projects back.

::code-wrapper{language="python"}
```python
import numpy as np

def ffn(x, W1, W2):
    h = np.maximum(x @ W1, 0.0)  # ReLU; GELU/SwiGLU also common
    return h @ W2
```
::

Attention mixes across time. The FFN mixes across channels at one time. A stack needs both: without attention, tokens never see each other; without the FFN, the block is a linear mix of values plus residual, which is a weak per-position transform.

::code-wrapper{language="python"}
```python
# attention: communication across positions
# ffn:       computation at each position
print("mix then think")
```
::

Post-norm places the norm after the residual add. Pre-norm places it before the sublayer. Pre-norm keeps a cleaner residual path in deep stacks. Either way, do not omit the residual.

## Parameter Counts

Ignore biases and norm scales. For one multi-head self-attention with fused QKV and an output projection:

- `W_qkv`: `d_model × 3 d_model`
- `W_o`: `d_model × d_model`
- attention total: `4 d_model^2`

For a ReLU FFN with `d_ff = 4 d_model`:

- `W1`: `d_model × 4 d_model`
- `W2`: `4 d_model × d_model`
- FFN total: `8 d_model^2`

One block is about `12 d_model^2`. A stack of `L` blocks is about `12 L d_model^2`, plus embeddings `vocab × d_model` and the unembedding, which may be tied to the embedding.

::code-wrapper{language="python"}
```python
d, L, V = 8, 2, 100
attn = 4 * d * d
ffn = 8 * d * d
print(L * (attn + ffn), V * d)  # 1536 block params, 800 embed params
```
::

The practice-goal numbers: `d_model=8`, FFN `d_ff=32`. Attention `4*64=256`. FFN `8*32 + 32*8 = 512`. Block `768` without biases and norms. Heads do not change this count: they split `d_model`, they do not add matrices.

::code-wrapper{language="python"}
```python
d, d_ff = 8, 32
print(4 * d * d + d * d_ff + d_ff * d)  # 768
```
::

SwiGLU FFNs use three matrices and a different `d_ff`, so recount when the activation changes. Tied embeddings save `vocab × d_model` parameters and force the input and output spaces to share a table.

## Why Decoder-Only GPT Dominates Generation

A causal decoder-only model trains on one objective: predict the next token given the prefix. The same weights serve prompt processing and continuation. There is no separate encoder checkpoint, no cross-attention cache, and no source-target alignment module.

::code-wrapper{language="python"}
```python
# train:  logits[:, t] predicts token[:, t+1]
# serve:  feed prompt, sample next, append, repeat
print("one stream, one causal mask")
```
::

Encoder-decoder models still win when the input is a complete document to transform and the output is a separate sequence, as in classic translation. For open-ended generation, a single causal stream is simpler to train, cache, and batch. Inference systems then spend their effort on the KV cache; see [Inference Systems: KV Cache, Batching, Speculation](/llm/29-inference-systems-kv-batching-speculation).

Prefix language models sit in between: a bidirectional prefix, then a causal suffix. They need a custom mask. Decoder-only models use one triangular mask and pack prompts as ordinary prefixes.

## Implementation Sketch

Keep the sketch small enough to audit. Real code adds dropout, better init, and fused kernels.

::code-wrapper{language="python"}
```python
import numpy as np

def causal_mask(T):
    return np.tril(np.ones((T, T), dtype=bool))  # True = allow
```
::

::code-wrapper{language="python"}
```python
def block(x, attn, ffn, norm1, norm2):
    x = x + attn(norm1(x))
    x = x + ffn(norm2(x))
    return x
```
::

::code-wrapper{language="python"}
```python
def gpt_forward(ids, embed, pos, blocks, ln_f, unembed):
    x = embed[ids] + pos[: len(ids)]
    for blk in blocks:
        x = blk(x)
    return unembed(ln_f(x))
```
::

Training shifts targets by one: logits at position `t` score token `t+1`. An off-by-one here trains a copy model. Mask the loss on padding. Apply the causal mask inside attention, not after the logits.

::code-wrapper{language="python"}
```python
import numpy as np
ids = np.array([4, 5, 6, 7])
inputs, targets = ids[:-1], ids[1:]
print(inputs, targets)  # [4 5 6] -> [5 6 7]
```
::

Weight tying: `unembed` can be `embed.T`. If you tie, the embedding scale and the logit scale are coupled. If you do not tie, count both matrices.

## Depth, Width, and What Grows Cost

Attention scores are `(T, T)` per head. Compute and memory grow with `T^2` in the naive algorithm. FFN cost grows with `T * d_model * d_ff`. For short `T`, the FFN often dominates parameters and FLOPs. For long `T`, attention's quadratic term dominates. [Long Context and Efficient Attention](/llm/22-long-context-and-efficient-attention) treats that wall.

::code-wrapper{language="python"}
```python
T, d = 16, 8
print(T * T * d, T * d * 4 * d)  # score-side vs FFN-side scale sketch
```
::

Width `d_model` grows parameter count quadratically per block. Depth `L` grows it linearly. Doubling width is not the same budget as doubling depth. Count before you copy a config.

## Tips & Tricks

- Assert residual adds: both sides `(B, T, d_model)`.
- Shift inputs and targets by one and print a few pairs before the first train step.
- Count parameters with a script that sums `p.numel()`; do not trust a config comment.
- Use one causal mask builder and reuse it. Duplicate mask code drifts.
- Keep encoder, decoder, and decoder-only names distinct in comments and APIs.
- Tie or untie embeddings on purpose, and record which choice the checkpoint used.
- After a block, log residual-stream RMS. Exploding RMS is a depth or init problem.

## Edge Cases & Gotchas

- Cross-attention in a decoder-only GPT is usually a leftover from a copied encoder-decoder template.
- A missing causal mask yields near-perfect teacher-forced accuracy and useless generation.
- Post-norm and pre-norm checkpoints are not interchangeable without moving the norms.
- `d_model` must be divisible by `n_heads` for equal head splits.
- Learned absolute positions of length `n_ctx` fail or need interpolation past `n_ctx`.
- Loss on the last logit with no target is an off-by-one: drop the last input or the first target consistently.
- Padding in the residual stream still flows through the FFN unless you mask those positions in the loss.

## Quick Quiz

A decoder-only block has `d_model=16`, `d_ff=64`, no biases. How many parameters sit in attention plus FFN?

::code-wrapper{language="python"}
```python
d, d_ff = 16, 64
print(4 * d * d, d * d_ff + d_ff * d)
```
::

<details>
<summary>Answer</summary>

Attention is `4 * 256 = 1024`. The FFN is `16*64 + 64*16 = 2048`. The block sublayers hold `3072` parameters, ignoring norms. Heads do not appear in the count. If someone reports `n_heads` as extra matrices of size `d_model`, they double-counted the fused projections.

</details>

## Key Takeaways

- Encoders read bidirectionally; decoders read causally; decoder-only GPTs use one causal stream.
- The residual stream is a `(B, T, d_model)` tensor that every block updates by addition.
- A block mixes tokens with attention and transforms channels with a position-wise FFN.
- Ignoring biases and norms, attention costs `4 d_model^2` and a `4×` ReLU FFN costs `8 d_model^2`.
- Decoder-only models dominate open-ended generation because one causal objective serves train and sample.
- Shift targets by one, mask causally inside attention, and keep shapes matched on every residual add.
