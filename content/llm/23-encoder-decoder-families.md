---
title: "23 — Encoder, Decoder, and Encoder-Decoder Families"
description: "BERT masked language modeling, GPT causal LM, T5 span corruption, prefix LM, encoder-decoder versus decoder-only, and bidirectional leakage from a wrong causal mask."
section: "Scale"
tags: ["bert", "gpt", "t5", "encoder", "decoder", "prefix-lm", "mlm", "span-corruption"]
---

# 23 — Encoder, Decoder, and Encoder-Decoder Families

You reuse a GPT block from [chapter 16](/llm/16-gpt-from-scratch) for a classification head. Training accuracy hits 99% in a few hundred steps. The causal mask was left off, so every token saw the label token you appended "for convenience." A second experiment trains a BERT-style encoder with a causal mask "to be safe," and masked-language-model loss stays high because the encoder can no longer see the right-hand context the objective assumes. Architecture family is the mask plus the pretraining objective. Swap one without the other and the loss you log is a different task.

**Practice goal** · Build a causal mask and a bidirectional mask for length 6, then show that a leaked future token changes the decoder's prediction.

::request-flow{steps="Source tokens/Encoder states/Cross-attention/Target words" actions="Encode,Read,Decode" notes="For translation the full source is available before generating the first target word.|Bidirectional encoder attention lets each source word use context on both sides.|Target queries read source keys and values. Causal self-attention separately limits access to previous target words.|Generate one word piece at a time. For classification an encoder alone may suffice, while continuation can use a decoder alone."}
::

## Quick prediction

What happens here, and why?

::code-wrapper{language="python"}
```python
import torch

seq = 4
causal = torch.tril(torch.ones(seq, seq, dtype=torch.bool))
bidir = torch.ones(seq, seq, dtype=torch.bool)
print(causal.int())
print(int(bidir.sum()), int(causal.sum()))
print(bool(causal[0, 3]))
```
::

<details>
<summary>Check your reasoning</summary>

Prints the lower-triangular 4×4 mask, then `16 10`, then `False`. Bidirectional attention allows all 16 pairs. Causal attention allows 10 pairs: token `i` sees `0..i`. Position 0 attending to position 3 is forbidden. If that entry is `True` in a decoder, the model can read the future, including the next-token label.

</details>

<details>
<summary>Compare your solution</summary>

::code-wrapper{language="python"}
```python
import torch
import torch.nn.functional as F

torch.manual_seed(0)
seq, d = 6, 8
x = torch.randn(1, seq, d)
# Fake "label" sitting in the last position's values.
x[0, -1] = 3.0

def attend(x, mask):
    scores = x @ x.transpose(-1, -2) / (d ** 0.5)
    scores = scores.masked_fill(~mask, float("-inf"))
    w = F.softmax(scores, dim=-1)
    return w @ x

causal = torch.tril(torch.ones(seq, seq, dtype=torch.bool))
leaked = torch.ones(seq, seq, dtype=torch.bool)
y_c = attend(x, causal)
y_l = attend(x, leaked)
print(torch.allclose(y_c[0, 0], y_l[0, 0]))
print(float((y_c[0, 0] - y_l[0, 0]).abs().max()))
```
::

The first print is `False`. Token 0 under a causal mask sees only itself. Token 0 under a full mask sees the planted last position. The max-abs difference is positive. That is bidirectional leakage: the decoder's first-token state now depends on a future token.

</details>

## Three Families, Three Information Patterns

A transformer block is a stack of attention plus MLP. The **family** is defined by which positions attention may read, and by the pretraining loss.

| Family | Attention | Typical pretraining | Reads future tokens? |
|---|---|---|---|
| Encoder (BERT) | Bidirectional | Masked language modeling | Yes, by design |
| Decoder (GPT) | Causal | Next-token prediction | No |
| Encoder-decoder (T5) | Encoder bidirectional; decoder causal; cross-attention to encoder | Span corruption | Decoder reads the source, not the future target |

The original Transformer (Vaswani et al., "Attention Is All You Need") is encoder-decoder, built for sequence transduction. BERT (Devlin et al.) kept the encoder. GPT (Radford et al.) kept the decoder. T5 (Raffel et al., "Exploring the Limits of Transfer Learning with a Unified Text-to-Text Transformer") returned to encoder-decoder and cast every task as text-to-text.

::code-wrapper{language="python"}
```python
import torch

def masks(seq):
    causal = torch.tril(torch.ones(seq, seq, dtype=torch.bool))
    bidir = torch.ones(seq, seq, dtype=torch.bool)
    return causal, bidir

c, b = masks(5)
print("decoder row 2", c[2].int().tolist())
print("encoder row 2", b[2].int().tolist())
```
::

Row 2 of the decoder mask is `[1, 1, 1, 0, 0]`. Row 2 of the encoder mask is all ones. Same hidden size, same heads, different legal information.

## BERT and Masked Language Modeling

BERT pretrains an encoder with **masked language modeling (MLM)**. Some input tokens are replaced with `[MASK]` (or another corruption). The model predicts the original token at those positions. Because attention is bidirectional, the prediction at a masked position may use left and right context.

The BERT paper's recipe masks a subset of tokens; the widely cited figure is **15%** of tokens, with a further split among `[MASK]`, random token, and unchanged. Treat 15% as the BERT paper's published choice.

::code-wrapper{language="python"}
```python
import torch

def make_mlm_batch(ids, mask_id, mask_frac=0.15, generator=None):
    # ids: [T] token ids. Returns corrupted inputs and labels.
    # labels = -100 means "ignore this position in cross-entropy".
    labels = torch.full_like(ids, -100)
    inputs = ids.clone()
    T = ids.numel()
    n_mask = max(1, int(round(mask_frac * T)))
    pick = torch.randperm(T, generator=generator)[:n_mask]
    for i in pick.tolist():
        labels[i] = ids[i]
        inputs[i] = mask_id
    return inputs, labels

ids = torch.tensor([10, 11, 12, 13, 14, 15, 16, 17])
g = torch.Generator().manual_seed(0)
inp, lab = make_mlm_batch(ids, mask_id=99, generator=g)
print(inp.tolist())
print(lab.tolist())
```
::

Loss is computed **only** at masked positions (`labels != -100`). Unmasked positions are context.

**Tricky**: MLM with a causal mask is a different, harder task. The right-hand context is gone, and `[MASK]` tokens on the right cannot help. If you fine-tune BERT for classification, you usually keep bidirectional attention and pool `[CLS]` or the mean of token states. Putting a causal mask on that encoder throws away the representation BERT was trained to build.

BERT is a strong **encoder**: retrieval embeddings, token classification, extractive QA. It is a weak **generator**. Autoregressive decoding wants a causal next-token distribution. You can sample from MLM by iterative unmasking; that is a different algorithm from GPT decode in [chapter 28](/llm/28-decoding-and-sampling).

## GPT and Causal Language Modeling

GPT pretrains a decoder with **causal language modeling**: predict token `t+1` from tokens `0..t`. The causal mask enforces that the logits at position `t` depend only on the prefix. Training uses teacher forcing: the true prefix is fed in, and every position contributes a next-token loss.

::code-wrapper{language="python"}
```python
import torch
import torch.nn.functional as F

# Toy logits: [T, vocab]. Targets are the next ids, so we shift.
vocab = 5
ids = torch.tensor([1, 2, 3, 4])
logits = torch.randn(4, vocab)
# Position t predicts ids[t+1]. Last position has no target inside this window.
loss = F.cross_entropy(logits[:-1], ids[1:])
print(float(loss), "targets", ids[1:].tolist())
```
::

The shift is the whole objective. If you forget to shift, the model is trained to copy the current token. If the causal mask is missing, position `t` can read `ids[t+1]` from the input embeddings and the copy becomes trivial. Training loss collapses. Generation fails, because at serve time the future token is absent.

Decoder-only models unify many tasks as continuation: classification as "label words after the prompt," translation as "target after the source," chat as "assistant turn after the user turn." [Chapter 24](/llm/24-supervised-fine-tuning-and-chat-templates) is that continuation format. The cost is that the source is read left to right under a causal mask unless you use a prefix LM variant.

## T5 and Span Corruption

T5 is encoder-decoder. The encoder reads a corrupted source bidirectionally. The decoder generates the missing text, causally, with cross-attention into encoder states.

**Span corruption**: drop contiguous spans from the source, replace each span with a single sentinel token, and train the decoder to emit the dropped spans, each introduced by its sentinel.

::code-wrapper{language="python"}
```python
# Source tokens:  a b c d e f g
# Drop span c d and span f.
# Encoder input:  a b <X> e <Y> g
# Decoder target: <X> c d <Y> f </s>

encoder_in = ["a", "b", "<X>", "e", "<Y>", "g"]
decoder_tgt = ["<X>", "c", "d", "<Y>", "f", "</s>"]
print("encoder sees", encoder_in)
print("decoder must write", decoder_tgt)
```
::

The encoder never sees `c`, `d`, or `f`. The decoder sees previous target tokens and the full encoder memory. Cross-attention is **not** causal over the source: every decoder position may read every encoder position. Self-attention in the decoder stays causal.

::code-wrapper{language="python"}
```python
import torch

def t5_masks(src_len, tgt_len):
    enc_self = torch.ones(src_len, src_len, dtype=torch.bool)
    dec_self = torch.tril(torch.ones(tgt_len, tgt_len, dtype=torch.bool))
    # Cross-attention: each of tgt_len queries may see all src_len keys.
    cross = torch.ones(tgt_len, src_len, dtype=torch.bool)
    return enc_self, dec_self, cross

e, d, c = t5_masks(6, 4)
print(e.shape, d.shape, c.shape)
print(d.int())
```
::

**Tricky**: if decoder self-attention is bidirectional, the decoder reads future target tokens and the span-corruption loss collapses the same way a leaked GPT does. Encoder bidirectionality is required. Decoder bidirectionality is a bug.

T5's text-to-text format made translation, summarization, and classification look like the same training loop. Decoder-only LLMs later absorbed many of those tasks without a separate encoder. Encoder-decoder remains natural when the input is a long document to read in full and the output is a shorter rewrite: the encoder's bidirectional pass is a good reader, and the decoder only spends causal steps on the output length.

## Prefix LM

A **prefix LM** sits between BERT and GPT. A prefix of the sequence (the prompt, or the source) uses **bidirectional** attention. The remaining suffix uses **causal** attention and is trained with next-token loss. UniLM and some later models used this pattern. It is also how some "encoder-decoder in one stack" designs behave.

::code-wrapper{language="python"}
```python
import torch

def prefix_lm_mask(seq, prefix_len):
    # Positions [0, prefix_len) attend to the whole prefix, not to the suffix.
    # Positions [prefix_len, seq) attend to the prefix and to earlier suffix tokens.
    m = torch.zeros(seq, seq, dtype=torch.bool)
    m[:prefix_len, :prefix_len] = True
    for i in range(prefix_len, seq):
        m[i, :prefix_len] = True
        m[i, prefix_len:i + 1] = True
    return m

print(prefix_lm_mask(6, prefix_len=3).int())
```
::

Read the matrix. Rows 0–2 see columns 0–2 only: the prefix is bidirectional among itself and blind to the suffix. Rows 3–5 see the whole prefix plus the causal suffix. If a prefix row can see a suffix column, the prefix representations leak the answer you wanted the suffix to generate.

Prefix LM helps when the prompt should be read in full before generation, without a second stack. Implementation cost is a custom mask. A stock GPT causal mask is the wrong mask for a prefix LM checkpoint, and the reverse is also true.

## Encoder-Decoder versus Decoder-Only

**Decoder-only** wins on engineering simplicity for open-ended generation: one stack, one causal mask, one KV cache, one next-token loss. Scaling work in [chapter 20](/llm/20-scaling-laws-and-compute-budgets) and most public chat models sit here. In-context learning is continuation.

**Encoder-decoder** wins when you want a bidirectional read of a fixed input and a separate write of the output. Cross-attention KV cache stores encoder states once. Decoder self-attention cache grows with the output. For a 2k-token document and a 100-token summary, the decoder runs 100 causal steps, and the encoder paid one bidirectional pass.

**Encoder-only** wins when you do not need to generate: embeddings, rerankers, token labels. Serving is a single forward pass. There is no decode loop.

::code-wrapper{language="python"}
```python
def choose_family(need_generate, need_bidirectional_read, output_much_shorter):
    if not need_generate:
        return "encoder-only"
    if need_bidirectional_read and output_much_shorter:
        return "encoder-decoder or prefix LM"
    return "decoder-only"

print(choose_family(False, True, False))
print(choose_family(True, True, True))
print(choose_family(True, False, False))
```
::

These are defaults. A decoder-only model can summarize. An encoder-decoder model can chat. The default tells you which mask and which loss match the job with the least fighting.

## When the Causal Mask Is Wrong

Bidirectional leakage in a decoder has a signature:

1. Training loss falls much faster than a correct causal run.
2. Teacher-forced accuracy is high.
3. Free generation is poor, repetitive, or unrelated.
4. Ablating the mask at eval changes logits on early positions.

::code-wrapper{language="python"}
```python
import torch

def mask_allows_future(mask):
    # mask[i, j] True means query i may read key j.
    seq = mask.size(0)
    future = torch.triu(torch.ones(seq, seq, dtype=torch.bool), diagonal=1)
    return bool((mask & future).any())

good = torch.tril(torch.ones(5, 5, dtype=torch.bool))
bad = good.clone()
bad[1, 4] = True
print(mask_allows_future(good), mask_allows_future(bad))
```
::

Check this on the **actual** mask tensor your attention module receives, after broadcast. A mask stored as `0 / -inf` additive bias is easy to invert by accident: adding `0` on the future is a leak; adding `-inf` on the past is a different bug that blinds the model.

Padding masks are a second axis. Pads must be invisible as **keys**. If pad keys stay visible, real tokens attend to pad content. If pad queries still produce loss, the model trains on pad targets. Use `ignore_index` on pad labels and a key padding mask together.

Cross-attention leakage is rarer and still real: if the encoder input accidentally contains the target string (a data-pipeline bug), bidirectional encoder attention reads the answer and the decoder copies it. That is contamination of the source, covered as an eval issue in [chapter 32](/llm/32-evaluation-benchmarks-and-contamination) and as a training bug here.

## Using Each Family After Pretraining

Fine-tuning does not change the family. A causal GPT stays causal during [SFT](/llm/24-supervised-fine-tuning-and-chat-templates). A BERT classifier stays bidirectional. Mixing checkpoints is a frequent failure: loading BERT weights into a GPT class with a causal mask, or loading GPT weights into an encoder with a bidirectional mask, produces a model that runs and represents the wrong function.

::code-wrapper{language="python"}
```python
def expected_mask(family):
    return {
        "bert": "bidirectional + pad mask",
        "gpt": "causal + pad mask",
        "t5-encoder": "bidirectional + pad mask",
        "t5-decoder-self": "causal + pad mask",
        "t5-cross": "all source positions visible, pads masked",
        "prefix-lm": "bidirectional prefix, causal suffix",
    }[family]

for name in ("bert", "gpt", "t5-decoder-self", "prefix-lm"):
    print(name, "->", expected_mask(name))
```
::

When you add [LoRA](/llm/25-lora-qlora-and-peft), adapters inherit the host mask. LoRA on a leaked decoder still leaks.

## Tips & Tricks

- Print the attention mask for a short sequence before a long run. Read one middle row by eye.
- For GPT, assert `mask_allows_future(mask) is False` in a unit test.
- Shift GPT labels by one. Loss on unshifted ids is a copy task.
- Compute MLM loss only at corrupted positions. BERT's 15% figure is the paper's recipe.
- In T5, keep encoder self-attention bidirectional, decoder self-attention causal, and cross-attention open over the source.
- In a prefix LM, assert that prefix queries cannot see suffix keys.
- Match the serve-time mask to the train-time mask. A checkpoint is half of the model; the mask is the other half.
- For embeddings and rerankers, start with an encoder. For open-ended generation, start with a decoder. For read-full-input, write-short-output, consider encoder-decoder.

## Edge Cases & Gotchas

- **Additive mask sign** — `masked_fill(~keep, -inf)` and `scores + mask` disagree if `mask` uses `1` for "block." Pick one convention and test it.
- **`bool` mask inverted** — PyTorch `MultiheadAttention` treats `True` as "ignore" in some APIs and as "keep" in others. Read the docstring for the function you call.
- **Packed sequences** — two documents in one row need a block-diagonal causal mask. A plain tril lets document B read document A.
- **Label in the prompt** — appending the class name as a token and forgetting to mask it is leakage even with a correct causal mask, if the loss is computed on earlier positions that can see it. Put the label after the prediction position.
- **MLM `[MASK]` at serve time** — BERT classifiers at inference usually see unmasked text. Leaving `[MASK]` tokens in a classification input is a train/serve skew.
- **Decoder start token** — T5 and many seq2seq decoders need a start token. GPT uses the last prompt token as the first prediction context. Mixing those conventions shifts every target.
- **Bidirectional KV cache** — encoder attention has no causal cache in the GPT sense. Caching "encoder KV" means storing the full source states for cross-attention.
- **Long bidirectional encoder** — encoder self-attention is still quadratic in source length. [Chapter 22](/llm/22-long-context-and-efficient-attention) applies to BERT-style stacks too.

## Quick Quiz

::code-wrapper{language="python"}
```python
import torch
m = torch.tril(torch.ones(3, 3, dtype=torch.bool))
print(m[0].tolist())

# Q2: BERT MLM, causal mask left on. What context is missing?
# Q3: GPT training loss near zero, generation fails. Name one mask bug.
# Q4: T5 decoder self-attention set to bidirectional. What happens to span-corruption loss?
```
::

<details>
<summary>Answer</summary>

1. `[True, False, False]` — position 0 sees only itself under a causal mask.
2. Right-hand context. MLM expects bidirectional attention so a masked token can use tokens on both sides.
3. The causal mask allowed future keys, so position `t` read token `t+1` during training. Teacher forcing looked perfect. Generation has no future tokens to read.
4. The decoder can read future target tokens. Loss collapses for the same reason as a leaked GPT. T5 decoder self-attention must stay causal.

</details>

## Key Takeaways

- Encoder, decoder, and encoder-decoder families differ by attention mask and pretraining objective.
- BERT uses bidirectional attention and masked language modeling. The BERT paper's published mask rate is 15%.
- GPT uses causal attention and next-token prediction. A missing causal mask leaks future labels.
- T5 uses a bidirectional encoder, a causal decoder, cross-attention, and span corruption with sentinel tokens.
- A prefix LM reads the prefix bidirectionally and generates the suffix causally. Prefix rows must not see suffix keys.
- Decoder-only models simplify generation. Encoder-decoder models separate a full read from a shorter write. Encoder-only models skip generation.
- Print the mask, test for future leaks, and keep train and serve masks identical.
- Next: [chapter 24](/llm/24-supervised-fine-tuning-and-chat-templates) turns a causal decoder into a chat model without breaking EOS or the loss mask.
