---
title: "22 — Long Context and Efficient Attention"
description: "Quadratic attention cost, sliding windows, sparse patterns, RoPE scaling and YaRN, lost-in-the-middle, KV-cache memory, and eval at train length versus claimed length."
section: "Scale"
tags: ["long-context", "attention", "sliding-window", "rope", "yarn", "kv-cache", "lost-in-the-middle"]
---

# 22 — Long Context and Efficient Attention

You extend a GPT from context 1024 to 8192 by changing one integer in the config. The first training step OOMs on the attention scores. You switch to a fused kernel, the step fits, and decode of a 6k prompt crawls because the KV cache filled the GPU. A needle-in-a-haystack test finds a fact at the start and the end of the prompt, and misses the same fact in the middle. The model card still says "8k context." Length is several budgets at once: compute, memory, positional encoding, and whether the model actually uses the tokens you paid to store.

**Practice goal** · Compute attention-score memory for sequence lengths 1024 and 8192, and KV-cache bytes for the same two lengths.

::request-flow{steps="Long sequence/Query tiles/Online softmax/Output rows" actions="Tile,Reduce,Write" notes="Doubling context quadruples possible query-key pairs in dense attention.|Process blocks of queries and keys in fast memory instead of storing the entire score matrix.|Keep a running maximum and normalization sum. Rescale prior partial results when a larger maximum appears.|Write the normalized value mixture. Tiling cuts memory traffic while dense attention still compares quadratically many pairs."}
::

## Quick prediction

What happens here, and why?

::code-wrapper{language="python"}
```python
def score_elems(batch, heads, seq):
    return batch * heads * seq * seq

print(score_elems(1, 12, 1024))
print(score_elems(1, 12, 8192) / score_elems(1, 12, 1024))
```
::

<details>
<summary>Check your reasoning</summary>

Prints `12582912`, then `64.0`. Each head stores a `seq × seq` score matrix. Growing `seq` by 8 multiplies the score tensor by 64, because both axes grow. That is the quadratic wall. KV cache, by contrast, grows linearly with `seq`. The two costs fail at different lengths.

</details>

<details>
<summary>Compare your solution</summary>

::code-wrapper{language="python"}
```python
def score_bytes(batch, heads, seq, dtype_bytes=2):
    return batch * heads * seq * seq * dtype_bytes

def kv_bytes(batch, layers, kv_heads, head_dim, seq, dtype_bytes=2):
    # K and V, hence the leading 2.
    return 2 * batch * layers * kv_heads * head_dim * seq * dtype_bytes

for seq in (1024, 8192):
    print(seq, score_bytes(1, 12, seq), kv_bytes(1, 12, 12, 64, seq))
```
::

At 1024, scores are `12 * 1024 * 1024 * 2` bytes if you materialize them. At 8192 that score tensor is 64× larger. KV cache at 8192 is 8× the 1024 cache. Fused attention can avoid writing the full score matrix to HBM; it does not remove the `seq²` compute, and it does not shrink the KV cache.

</details>

## Why Attention Cost Is Quadratic

Scaled dot-product attention forms `Q K^T`, a matrix with one score per query-key pair. For sequence length `T`, that is `T²` scores per head. Softmax and the multiply by `V` follow. Doubling context roughly quadruples attention compute and, in the naive implementation, quadruples score memory.

The MLP and projections stay linear in `T`. At short context they dominate. At long context the `T²` term takes over. [Chapter 20](/llm/20-scaling-laws-and-compute-budgets) used `C ≈ 6ND` as a dense training rule of thumb and noted that attention adds a length-dependent term.

::code-wrapper{language="python"}
```python
def attention_flops_per_layer(batch, seq, d_model):
    # Rough: QK^T and attn·V each cost about 2 * batch * seq * seq * d_model FLOPs
    # (multiply-adds counted as 2). Projections add linear terms, omitted here.
    return 4 * batch * seq * seq * d_model

def proj_flops_per_layer(batch, seq, d_model):
    # Q, K, V, output: four matmuls, each 2 * batch * seq * d_model * d_model
    return 8 * batch * seq * d_model * d_model

for T in (512, 2048, 8192):
    a = attention_flops_per_layer(1, T, 768)
    p = proj_flops_per_layer(1, T, 768)
    print(T, "attn", a, "proj", p, "attn/proj", round(a / p, 2))
```
::

**Tricky**: Flash-style kernels reduce **memory traffic** and peak memory by tiling. They still perform work that grows with `T²` for full attention. A kernel that fits in memory can still be too slow. Measure both.

Causal masking zeros the upper triangle. The naive kernel still often computes those scores and then masks them. Optimized causal kernels skip some of that work. The asymptotic cost remains quadratic for full causal attention.

## Sliding-Window Attention

Sliding-window attention lets each query attend only to keys inside a window of width `W`. Compute and score memory become linear in `T` for fixed `W`: about `T * W` scores per head instead of `T²`.

::code-wrapper{language="python"}
```python
import torch

def sliding_causal_mask(seq, window):
    # True means "allowed to attend". Query i sees keys j with i-window < j <= i.
    i = torch.arange(seq)[:, None]
    j = torch.arange(seq)[None, :]
    causal = j <= i
    local = j > (i - window)
    return causal & local

m = sliding_causal_mask(seq=8, window=3)
print(m.int())
print(int(m.sum()), "allowed pairs vs", 8 * 9 // 2, "full causal pairs")
```
::

A window of 3 on length 8 already drops pairs. On length 8192 with window 4096, each token still sees a long past, and the far past is invisible **to that layer**. Stacked layers grow the receptive field: after `L` layers a token can be influenced by information up to about `L * W` steps back, through the residual stream. That is indirect. A fact that must be compared in one attention hop still needs to sit inside `W`.

Mistral-style public models popularized sliding windows plus a rolling KV cache: decode stores only the last `W` keys and values per layer. Memory then stops growing after `W` tokens. The model cannot attend to anything older than `W` in that layer.

## Sparse Attention Patterns

Sparse attention keeps a subset of the `T²` pairs. Common patterns:

- **Local window** — nearby tokens, as above.
- **Strided / dilated** — every `s`-th token, to reach farther with few keys.
- **Global tokens** — a few positions (often the first tokens, or special tokens) attend to everyone and are attended by everyone.
- **Block sparse** — dense attention inside blocks, sparse across blocks.

Longformer and BigBird are encoder-era examples of local + global (and, for BigBird, random) patterns. The design goal is the same in a decoder: keep a path from any token to any other token in a small number of hops, without paying full `T²`.

::code-wrapper{language="python"}
```python
import torch

def sparse_causal_mask(seq, window, stride, n_global=1):
    i = torch.arange(seq)[:, None]
    j = torch.arange(seq)[None, :]
    causal = j <= i
    local = (i - j) < window
    strided = ((i - j) % stride) == 0
    glob = (j < n_global) | (i < n_global)
    return causal & (local | strided | glob)

m = sparse_causal_mask(seq=12, window=3, stride=4, n_global=1)
print(m.int())
print("density", float(m.float().mean()))
```
::

**Tricky**: a sparse mask that you implement as "compute full scores, then mask" still pays full compute. The speedup appears only when the kernel skips the missing blocks. A Python mask is a correctness tool. A block-sparse kernel is a performance tool.

Random sparse edges make two runs attend to different pairs. Fix the pattern if you need bitwise-stable eval.

## RoPE Scaling and the YaRN Idea

Rotary position embeddings, covered in [chapter 12](/llm/12-positional-encodings), rotate query and key pairs by an angle that depends on position and frequency. A model trained at length `T_train` has never seen the rotation angles that appear at `T > T_train`. Naive extrapolation often breaks: attention scores drift, and perplexity spikes past the train length.

**Position interpolation** squeezes positions so that index `T_new` maps back into the trained angle range. The model sees familiar angles and loses some resolution between neighboring tokens.

**NTK-aware scaling** changes the RoPE base so high-frequency components move less than low-frequency ones. Nearby tokens keep finer distinctions; long-range angles still compress.

**YaRN** (Yet another RoPE extensioN) combines interpolation-style scaling with a frequency-dependent schedule and a temperature adjustment on attention. The idea: treat different RoPE frequencies differently, because high-frequency channels encode local order and low-frequency channels encode long-range position. YaRN is a published method for extending context with less fine-tuning than naive extrapolation. It is still a change to the positional map. You fine-tune, then you **evaluate at the new length**.

::code-wrapper{language="python"}
```python
import torch

def rope_angles(seq, dim, base=10000.0, scale=1.0):
    # Linear interpolation: divide positions by scale = T_new / T_train.
    half = dim // 2
    freq = 1.0 / (base ** (torch.arange(0, half).float() / half))
    pos = torch.arange(seq).float() / scale
    return pos[:, None] * freq[None, :]

train = rope_angles(seq=8, dim=8, scale=1.0)
interp = rope_angles(seq=16, dim=8, scale=2.0)  # divide positions by 2
print(train[-1, 0].item(), interp[14, 0].item())
print(torch.allclose(train[-1], interp[14], atol=1e-5))
print(interp[-1, 0].item())  # 15/2 = 7.5, past the old last index 7
```
::

Position 14 under `scale=2` matches the old last angle at position 7. A plain divide-by-2 map still sends position 15 to 7.5, slightly past the trained endpoint. Production interpolators usually map the new last index onto the old last index with `(T_train - 1) / (T_new - 1)`. Tokens that used to be one step apart become half a step apart in angle space. That is the resolution trade.

Do not change RoPE scale at serve time without the matching fine-tune. A silent scale mismatch is a positional bug that looks like "the model forgot the prompt."

## Lost in the Middle

Liu et al., "Lost in the Middle: How Language Models Use Long Contexts," showed that several long-context models retrieve a relevant passage more reliably when it sits near the **start** or the **end** of the input, and less reliably when it sits in the **middle**. The curve is U-shaped. Stuffing more documents into the window does not mean the model reads them evenly.

::code-wrapper{language="python"}
```python
# Toy stand-in for a U-shaped retrieval curve. Values are invented for the demo.
def fake_hit_rate(position_frac):
    # 0.0 = start, 1.0 = end. High at both ends, lower in the middle.
    return 0.55 + 0.35 * (2 * position_frac - 1) ** 2

for p in (0.0, 0.25, 0.5, 0.75, 1.0):
    print(p, round(fake_hit_rate(p), 3))
```
::

The numbers above are **invented** to draw the shape. Measure your own hit rate at several depths. A single needle test at the end of the prompt overstates long-context skill.

Mitigations that practitioners actually try: put the most important evidence near the question, rerank retrieved passages, repeat the question after the documents, and evaluate with the needle in several positions. None of those replace a model that was trained and tested on the length you claim.

## KV Cache Memory versus Context

Decode stores keys and values for every past token, every layer. Cache bytes grow **linearly** with batch, layers, KV heads, head dimension, sequence length, and dtype width.

::code-wrapper{language="python"}
```python
def kv_cache_bytes(batch, layers, kv_heads, head_dim, seq, bytes_per_elem=2):
    # bytes ≈ 2 * B * L * H_kv * D_head * T * bytes_per_elem
    return 2 * batch * layers * kv_heads * head_dim * seq * bytes_per_elem

print(kv_cache_bytes(1, 12, 12, 64, 1024))
```
::

Grouped-query attention reduces `H_kv` relative to query heads. It does not change the linear growth in `T`.

::code-wrapper{language="python"}
```python
def kv_gb(batch, layers, kv_heads, head_dim, seq, dtype_bytes=2):
    n = 2 * batch * layers * kv_heads * head_dim * seq * dtype_bytes
    return n / (1024 ** 3)

# Illustrative 32-layer, 32-kv-head, 128-dim cache in bf16.
for seq in (2048, 8192, 32768, 131072):
    print(seq, round(kv_gb(1, 32, 32, 128, seq), 3), "GiB")
```
::

At long claimed context, the cache can exceed the weights. Continuous batching then admits fewer concurrent sequences. Sliding-window caches cap `T` at `W`. Full-context caches do not.

Prefill of a long prompt is compute-heavy and quadratic in the prompt length for full attention. Decode of each new token is linear in the current cache length. A product that "supports 128k" can still have a prefill latency that users reject. Quote both.

## Eval at Train Length versus Claimed Length

A model **claims** length `T_claim` if the config, the tokenizer max length, or the marketing page accepts that many tokens. A model **supports** length `T` if, at that length:

1. Positions are defined (RoPE scale, ALiBi slope, or learned table).
2. Attention runs without OOM at the target batch.
3. Quality holds on tasks that **need** tokens beyond `T_train`.
4. The eval includes mid-context retrieval.

Training at 4k and setting `max_position_embeddings` to 128k is a config change. Perplexity on 4k documents says nothing about 128k. Perplexity on 128k packed text can look fine while needle-in-the-middle fails, because local next-token prediction barely needs the far past.

::code-wrapper{language="python"}
```python
def context_report(train_len, claim_len, eval_lens, needle_depths):
    return {
        "trained": train_len,
        "claimed": claim_len,
        "eval_lengths": eval_lens,
        "needle_depths": needle_depths,
        "claim_without_eval": claim_len > max(eval_lens),
    }

print(context_report(4096, 131072, eval_lens=[4096], needle_depths=[1.0]))
print(context_report(4096, 32768, eval_lens=[4096, 8192, 32768],
                     needle_depths=[0.0, 0.5, 1.0]))
```
::

The first report claims 32× the eval length and only tests the needle at the end. The second report still needs real scores. The structure is the point: write train length, claim length, eval lengths, and needle depths in the same table. [Chapter 32](/llm/32-evaluation-benchmarks-and-contamination) applies the same discipline to benchmarks.

Fine-tuning on long packed chats after a short-context pretrain is a real method. It is also a new train length. Re-run the length eval after [SFT](/llm/24-supervised-fine-tuning-and-chat-templates). Chat templates add tokens; a 4k window fills sooner than the raw document length suggests.

## Tips & Tricks

- Separate three numbers in every log: train length, kernel max length, and eval length.
- Use fused attention to fit memory. Still profile `T²` time as context grows.
- Sliding windows cap KV memory at `W`. Document the window. Users will paste prompts longer than `W`.
- Implement sparse masks for correctness first. Speed requires a kernel that skips work.
- After any RoPE scale or YaRN change, re-eval at the new length and at the old length. Extension can hurt short-context quality.
- Place needle tests at start, middle, and end. Report all three.
- Estimate KV GiB before you promise concurrency at the claimed length.
- Count chat-template tokens against the window. See [chapter 24](/llm/24-supervised-fine-tuning-and-chat-templates).

## Edge Cases & Gotchas

- **`seq * seq` overflow in int32** — a score-size calculation in 32-bit ints wraps at large `T`. Use Python ints or int64.
- **Causal mask off-by-one** — `j < i` blocks the current token from seeing itself. Most GPT stacks allow `j <= i`.
- **Window without causal** — a bidirectional window in a decoder leaks future tokens. See [chapter 23](/llm/23-encoder-decoder-families).
- **Learned position tables** — there is no row for index `T_train`. The forward raises, or you wrap indices and silently alias positions.
- **ALiBi at longer length** — slopes still produce values, and the model may still fail. Defined is weaker than trained.
- **Batch size 1 OOM at long `T`** — activation checkpointing from [chapter 19](/llm/19-mixed-precision-accumulation-checkpointing) saves block activations. It does not shrink a materialized `T × T` score tensor.
- **Tokenizer fertility** — a tokenizer that emits more tokens per page fills the window sooner. "128k tokens" is a smaller document in a hungrier tokenizer.
- **Eval with truncated prompts** — a harness that silently cuts to 2048 will report short-context scores under a long-context name.

## Quick Quiz

::code-wrapper{language="python"}
```python
# Q1: Full attention, seq goes from 2048 to 4096. Score-tensor size multiplies by?
# Q2: KV cache, same change, multiplies by?
# Q3: Sliding window W=4096, seq=32000. Does KV memory keep growing after 4096 tokens?
# Q4: Needle found at depth 1.0 and missed at depth 0.5. What did you measure?
```
::

<details>
<summary>Answer</summary>

1. **4×**. Both axes of the `T × T` score matrix double, so the element count quadruples.
2. **2×**. The cache stores one key and one value per token, so it grows linearly with `T`.
3. **No**, if the implementation uses a rolling window cache of length `W`. Tokens older than `W` leave the cache. Quality on those tokens is a separate question.
4. A **lost-in-the-middle** style failure: the model used the end of the context and missed the same evidence in the middle. End-only needle tests hide this.

</details>

## Key Takeaways

- Full attention scores and compute grow with `T²`. KV cache grows with `T`. Fit and speed fail at different lengths.
- Sliding windows and sparse patterns cut pairs. Receptive field across layers is indirect. Masks without sparse kernels do not save time.
- RoPE trained at one length does not automatically extrapolate. Interpolation, NTK-aware scaling, and YaRN change the angle map and still need length eval.
- Lost-in-the-middle means start and end of context are easier than the middle. Test several depths.
- Claimed context, train context, and evaluated context are three different numbers. Publish all three.
- Chat templates and tokenizer fertility consume the window before the user's document does.
- Next: [chapter 23](/llm/23-encoder-decoder-families) compares encoder, decoder, and encoder-decoder objectives, including mask leaks.
