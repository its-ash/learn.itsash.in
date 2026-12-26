---
title: "01 — Introduction and the LLM Stack"
description: "Next-token prediction, train vs infer, the pretrain-to-serve pipeline, and the bottlenecks that actually decide whether a model works."
section: "Foundations"
tags: ["introduction", "llm-stack", "next-token", "pretraining", "inference"]
---

# 01 — Introduction and the LLM Stack

A teammate ships a chat demo. The model answers a support ticket in fluent English, then invents a refund policy that does not exist. The prompt is not the bug. The model never stored a policy table. It scored every token in a vocabulary, sampled one id, and repeated. If you cannot point to that loop, you cannot debug the demo, train a replacement, or serve it without lying to yourself about what the system computes.

**Practice goal** · Trace one prompt through tokenize → forward → sample, and name which stage of the stack would have to change to stop the invented policy.

::request-flow{steps="Text/Token IDs/Decoder/Next token" actions="Encode,Embed,Sample" notes="Start with the words rain is. Decide where the prompt ends before predicting more text.|A tokenizer maps pieces to integers. A larger ID does not mean a more important word.|Each position reads its allowed context. The final position produces one score for each vocabulary entry.|Choose one ID from those scores, append it to the prompt and repeat until a stopping condition fires."}
::

## Quick prediction

What does this loop print, and what does the model actually return?

::code-wrapper{language="python"}
```python
vocab = ["the", "cat", "sat", "."]
logits = [0.2, -1.0, 2.4, 0.1]  # scores after "the cat"
nxt = max(range(4), key=lambda i: logits[i])
print(vocab[nxt], nxt)
```
::

<details>
<summary>Check your reasoning</summary>

Prints `sat 2`. The model does not return a sentence. It returns a distribution over ids. Greedy decoding picks the argmax. "The cat sat" is a sequence of those picks, not a stored string.

</details>

<details>
<summary>Compare your solution</summary>

::code-wrapper{language="python"}
```python
import math
logits = [0.2, -1.0, 2.4, 0.1]
m = max(logits)
exps = [math.exp(x - m) for x in logits]
z = sum(exps)
probs = [e / z for e in exps]
print([round(p, 3) for p in probs])
print(sum(probs))
```
::

Output is about `[0.089, 0.027, 0.804, 0.081]` and `1.0`. Softmax turns scores into a distribution. Sampling can still emit `.` even though greedy picks `sat`. Fluency is not certainty.

</details>

## What an LLM Computes

A decoder-only language model is a function

::code-wrapper{language="text"}
```text
f_θ(token_ids) → logits ∈ R^{T × V}
```
::

`T` is the context length. `V` is the vocabulary size. `θ` is every learned weight. Position `t` of the logits is a score vector over the next token given tokens `0..t` (causal). Nothing in that signature mentions chat, tools, or knowledge bases.

::code-wrapper{language="python"}
```python
import numpy as np

# Fake "model": a table from last token id → next-token logits. V=4, T=3.
table = np.array([
    [0.0, 2.0, 0.1, -1.0],  # after id 0
    [1.5, 0.0, 0.2,  0.3],  # after id 1
    [0.1, 0.1, 0.1,  2.5],  # after id 2
    [2.0, 0.0, 0.0,  0.0],  # after id 3
], dtype=np.float32)

ids = np.array([0, 1, 2])          # a 3-token context
logits = table[ids]                # shape (3, 4) — one row per position
print(logits.shape)
print(logits[-1].argmax())         # next id after the last token
```
::

A real transformer replaces `table[ids]` with embeddings, attention, and MLPs. The contract stays the same: ids in, logits out. Later chapters build that function. See [Math for Language Models](/llm/02-math-for-language-models) for the tensor shapes and [GPT from Scratch](/llm/16-gpt-from-scratch) for a full implementation.

**Tricky**: the last row is the only row used at generation time. Training uses every row, because every prefix is a next-token example.

::code-wrapper{language="python"}
```python
# Training targets for ids = [0, 1, 2, 3]
# input:  0 1 2
# target: 1 2 3
# Three supervised next-token problems live inside one sequence.
```
::

## Next-Token Prediction Is the Objective

Pretraining maximizes the likelihood of the next token under the training corpus. Equivalently, it minimizes cross-entropy between the model's distribution and the observed next id. Chapter [05](/llm/05-language-modeling-and-ngrams) writes that loss from counts. Here the point is operational: every later skill — code, refusal, translation — is this objective plus data and decoding.

::code-wrapper{language="python"}
```python
import numpy as np

def softmax(x):
    x = x - x.max()
    e = np.exp(x)
    return e / e.sum()

def nll(logits, target_id):
    p = softmax(logits)
    return float(-np.log(p[target_id] + 1e-12))

print(nll(np.array([0.2, -1.0, 2.4, 0.1]), 2))  # low: gold id is already likely
print(nll(np.array([0.2, -1.0, 2.4, 0.1]), 1))  # high: gold id is unlikely
```
::

If the gold token is rare under the model, loss is large. Gradient descent then moves `θ` so that gold becomes more likely on that context. There is no separate "learn facts" module.

## Train vs Infer

Training and inference share the forward pass. They do not share the rest of the loop.

| | Train | Infer |
|---|---|---|
| Weights | Updated | Frozen |
| Dropout / batch-norm | Train mode | Eval mode |
| Targets | Known next ids | Unknown; you sample |
| Batching | Many sequences, teacher-forced | Often one growing sequence |
| Memory | Activations stored for backward | KV cache reused across steps |
| Failure | Loss NaN, leak, overfit | Hallucination, latency, template mismatch |

::code-wrapper{language="python"}
```python
import torch
import torch.nn as nn

layer = nn.Dropout(p=0.5)
x = torch.ones(4)

layer.train()
print(layer(x))          # some entries zeroed and scaled — not deterministic

layer.eval()
print(layer(x))          # tensor([1., 1., 1., 1.]) — dropout is identity
```
::

**Tricky**: calling `model.eval()` does not freeze weights. It only switches modules that behave differently at train and test time. You still need `torch.no_grad()` (or `inference_mode`) if you do not want a graph.

::code-wrapper{language="python"}
```python
w = torch.nn.Parameter(torch.tensor([1.0]))
y = (w * 3).sum()
print(w.requires_grad, y.grad_fn is not None)  # True True

with torch.no_grad():
    y2 = (w * 3).sum()
print(y2.grad_fn is None)                      # True — no graph, weights still trainable later
```
::

Teacher forcing is the training trick: the model always sees gold prefixes, never its own samples. At inference it must condition on its own previous tokens. That train/serve gap is why a model with low training loss can still ramble. Chapter [08](/llm/08-lstms-grus-and-seq2seq) names this exposure bias; it does not disappear with transformers.

## The Pipeline: Pretrain, SFT, Align, Serve

A production LLM is not one training run. It is a stack. Each stage changes a different object.

1. **Data and tokenizer.** Raw text becomes integer ids. A bad tokenizer silently changes every later metric. This course treats tokenization as its own later chapter; do not skip it when you train.
2. **Pretrain.** Next-token loss on a large corpus. Output: a base model that continues text.
3. **Supervised fine-tuning (SFT).** Next-token loss on instruction/response pairs, usually with the prompt tokens masked out of the loss. Output: a model that follows a chat template.
4. **Alignment.** Preference or reward optimization (RLHF, DPO, and relatives). Output: a model whose samples match a preference distribution, not just a demonstration set.
5. **Serve.** Quantize or keep full precision, cache keys and values, batch requests, apply stop tokens and templates. Output: tokens on a wire under a latency budget.

::code-wrapper{language="python"}
```python
# SFT loss mask: train only on the assistant span.
# ids:    [BOS, user..., EOS, assistant..., EOS]
# labels: [-100, -100..., -100, assistant..., EOS]
# Cross-entropy ignores -100. If you forget the mask, the model is trained to imitate the user.
prompt = [1, 10, 11, 2]
answer = [20, 21, 2]
ids = prompt + answer
labels = [-100] * len(prompt) + answer
print(list(zip(ids, labels)))
```
::

Skipping stages has a predictable failure mode. A base model asked to "answer as a helpful assistant" often continues the prompt as a web document. An SFT model without alignment can follow instructions and still be confidently wrong. A well-aligned model served with the wrong chat template looks unaligned. [Prompt Engineering](/prompt-engineering) is useful after the template and the serving path are correct. It cannot repair a base model that was never fine-tuned.

## What "From Scratch" Means

"From scratch" in this course means you implement the pieces that define the computation, not that you reproduce a frontier lab.

You should be able to:

- Turn text into ids and back, and explain every special token.
- Write a causal next-token model whose logits you can inspect.
- Write a training loop: batch, forward, loss, backward, clip, step, eval.
- Sample, compute perplexity, and show a failure that perplexity misses.
- Explain which stage of the stack you are in.

You are not required to collect a trillion tokens or rent a cluster. You are required to know which of those industrial steps you skipped, and what that skip costs.

::code-wrapper{language="python"}
```python
# A from-scratch next-token step, stripped to the contract.
# Replace `model` with the GPT in chapter 16 when you get there.
def train_step(model, opt, x, y):
    model.train()
    logits = model(x)                  # (B, T, V)
    B, T, V = logits.shape
    loss = torch.nn.functional.cross_entropy(
        logits.reshape(B * T, V), y.reshape(B * T)
    )
    opt.zero_grad(set_to_none=True)
    loss.backward()
    opt.step()
    return float(loss)
```
::

Calling a hosted API, wrapping it in LangChain, or fine-tuning with a one-line trainer is useful engineering. It is not from-scratch understanding. When the loss is NaN, the wrapper will not tell you whether the bug is the mask, the dtype, or the learning rate. Chapter [04](/llm/04-training-loops-loss-and-stability) is the loop you will reuse until the end of the course.

## Compute, Data, and Eval Are the Real Bottlenecks

Architecture diagrams are cheap. The three constraints that decide whether a run succeeds are:

**Compute.** Forward + backward cost grows with parameters, tokens, and sequence length. Attention is quadratic in `T` unless you change the algorithm. A model that fits in RAM for a forward pass may not fit once activations and optimizer state are stored. AdamW keeps extra moment tensors; that is often 2× the parameter memory on top of gradients.

**Data.** Next-token models imitate their corpus. Duplicates inflate apparent skill. Eval contamination — test items that leaked into train — produces scores that do not survive a fresh set. Domain mix matters more than a clever prompt on a base model.

**Eval.** Training loss going down is necessary and insufficient. You need a held-out split, a generation check, and slice metrics (code vs prose, short vs long, rare entities). A single average can hide a broken tokenizer or a template bug.

::code-wrapper{language="python"}
```python
# Parameter memory, order of magnitude, fp32.
# params + grads + AdamW m + AdamW v ≈ 4 × params × 4 bytes
def adamw_bytes(n_params):
    return n_params * 4 * 4

print(adamw_bytes(1_000_000) / 1e6, "MB")     # ~16 MB — toy, CPU-ok
print(adamw_bytes(1_000_000_000) / 1e9, "GB") # ~16 GB — before activations
```
::

Do not treat published leaderboard numbers as a target for your first run. If you cite a paper, name it and keep the claim inside what the paper measured. Kaplan et al., *Scaling Laws for Neural Language Models*, and Hoffmann et al., *Training Compute-Optimal Large Language Models*, study how loss moves with compute, data, and parameters. They do not tell you that your 2-layer CPU model should match a hosted API.

## Tokens, Context, and the Illusion of Memory

The model has no session store unless the serving stack concatenates history into the context. If the window is full, old tokens drop. If you omit the system prompt on turn 7, the model does not "remember" the policy from turn 1.

::code-wrapper{language="python"}
```python
def pack(history, new_user, max_tokens):
    ids = history + new_user
    if len(ids) > max_tokens:
        ids = ids[-max_tokens:]   # left-truncate: silent amnesia
    return ids

history = list(range(10))
print(pack(history, [99], max_tokens=6))  # [5, 6, 7, 8, 9, 99]
```
::

Left truncation is a product decision disguised as a tokenizer detail. Log the packed length. If answers degrade after long chats, inspect the window before you blame alignment.

## Common Beginner Traps

**Trap: "the model knows X."** The model assigns probability to continuations. A high-probability falsehood is still a falsehood. Grounding, retrieval, and tools are extra systems. See the later retrieval chapter in this course; the stack in this chapter does not include a database.

**Trap: training on the eval set.** If you tune hyperparameters on the same items you report, the number is not a generalization estimate. Split first. Hash documents so near-duplicates cannot sit on both sides.

**Trap: comparing train loss to a demo.** Train loss is teacher-forced. A demo is free-running. They answer different questions.

**Trap: changing five things at once.** New tokenizer, new learning rate, new data mix, new template. When quality moves, you cannot attribute it. Change one factor. Keep a frozen eval script.

**Trap: ignoring the chat template.** Special tokens and role markers are part of the input distribution. A missing BOS or a swapped role token is a different model input, not a cosmetic string.

::code-wrapper{language="python"}
```python
# Two "same" prompts, different ids if the template differs.
a = "<|user|>Refund?<|assistant|>"
b = "User: Refund?\nAssistant:"
print(a == b)  # False — a fine-tuned chat model may treat these as unrelated
```
::

**Trap: assuming GPU is the first step.** Chapters 01–15 run on CPU. A GPU does not fix a leaked split or a loss that is computed on the wrong axis.

## A Minimal Mental Model You Can Run

Put the pieces in one script. This is not a transformer. It is the contract every later model must satisfy: score, sample, append, stop.

::code-wrapper{language="python"}
```python
import numpy as np

vocab = ["<bos>", "refund", "policy", "is", "unknown", ".", "<eos>"]
# Hand-built bigram logits: row = current id, col = next id.
V = len(vocab)
rng = np.random.default_rng(0)
logits_table = rng.normal(size=(V, V))
logits_table[1, 2] = 4.0   # refund → policy
logits_table[2, 3] = 4.0   # policy → is
logits_table[3, 4] = 4.0   # is → unknown
logits_table[4, 5] = 4.0   # unknown → .
logits_table[5, 6] = 4.0   # . → <eos>

def step(cur, temperature=1.0):
    z = logits_table[cur] / temperature
    z = z - z.max()
    p = np.exp(z); p /= p.sum()
    return int(rng.choice(V, p=p))

ids = [0, 1]  # <bos> refund
for _ in range(8):
    nxt = step(ids[-1])
    ids.append(nxt)
    if nxt == 6:
        break
print(" ".join(vocab[i] for i in ids))
```
::

Replace `logits_table` with a neural net and you have a language model. Replace the corpus and you change what "likely" means. Replace the sampler and you change the demo without changing `θ`. Keep those three levers separate when you debug.

## Where This Course Goes Next

[Math for Language Models](/llm/02-math-for-language-models) makes softmax, shapes, and cross-entropy precise enough to implement without silent overflow. [Neural Networks and Backpropagation](/llm/03-neural-networks-and-backpropagation) shows how `θ` moves. [Training Loops, Loss, and Stability](/llm/04-training-loops-loss-and-stability) is the loop. [Language Modeling and N-grams](/llm/05-language-modeling-and-ngrams) is the same objective with counts. [Embeddings and Representation Geometry](/llm/06-embeddings-and-representation-geometry) is how ids become vectors. Sequence models start at [Recurrent Networks and BPTT](/llm/07-recurrent-networks-and-bptt). Attention starts at [Attention from First Principles](/llm/09-attention-from-first-principles). The full decoder is [GPT from Scratch](/llm/16-gpt-from-scratch). If Python itself is rusty, use the [Python](/python) course first.

## Tips & Tricks

- Print `logits.shape` and `ids.shape` on every new model. Most "the model is dumb" bugs are a transposed batch or a missing vocabulary axis.
- Keep a 20-line greedy sampler next to the trainer. If train loss falls and samples stay garbage, you are looking at a decode or template bug, not a need for more epochs.
- Log the exact token ids of one eval prompt, not only the detokenized string. Template bugs hide in ids.
- Freeze a tiny held-out file before you touch hyperparameters. Hash it. If the hash changes, the comparison is void.
- When a hosted model and your model disagree, compare objectives first: base continuation vs chat SFT vs aligned chat. They are different products.
- Write the stage name in the experiment log: `pretrain`, `sft`, `align`, or `serve`. Mixed logs produce mixed conclusions.

## Edge Cases & Gotchas

- **Last-token logits.** Generation uses `logits[:, -1, :]`. Training loss uses all positions. Using only the last position at train time throws away most of the signal.
- **`eval()` vs `no_grad()`.** One changes module behavior. The other stops graph building. Inference needs both, for different reasons.
- **EOS.** If you never train EOS, the sampler has no learned stop. If you strip EOS at decode and also use a max-length stop, you can hide the bug until a long prompt.
- **Padding.** Pad ids must be excluded from the loss. A pad token that is also a real vocabulary item will be learned as content.
- **Left truncation.** Dropping the system prompt is not a model failure. It is a packing failure.
- **Base vs chat.** A base model completing `"Q: ... A:"` is doing pretraining, not following your product spec.
- **Determinism.** Greedy decode is deterministic for a frozen model in eval mode. Sampling is not. Do not file a "flaky model" bug on temperature > 0.

## Quick Quiz

What is wrong with this inference snippet?

::code-wrapper{language="python"}
```python
model.train()
logits = model(ids)            # ids: (T,)
nxt = logits.argmax()
print(nxt)
```
::

<details>
<summary>Answer</summary>

Three bugs. `train()` leaves dropout active, so logits are noisy. `ids` has no batch axis, so a typical model expects `(1, T)` and may misread shapes. `logits.argmax()` over a `(1, T, V)` or `(T, V)` tensor does not select the next token from the last position. The intended path is eval mode, a batch axis, last-position logits, then argmax over `V`.

::code-wrapper{language="python"}
```python
model.eval()
with torch.no_grad():
    logits = model(ids.unsqueeze(0))   # (1, T, V)
    nxt = int(logits[0, -1].argmax())
```
::

</details>

## Key Takeaways

- An LLM maps token ids to next-token logits. Chat behavior is that map plus data, templates, and decoding.
- Training updates weights under teacher forcing. Inference freezes weights and conditions on the model's own samples.
- Pretrain, SFT, alignment, and serving change different objects. Skipping a stage produces a predictable failure, not a mysterious one.
- "From scratch" means you can implement the contract and the loop, and name the industrial steps you did not run.
- Compute, data quality, and honest eval decide success more often than a new layer diagram.
- Debug ids, shapes, masks, and stage labels before you change the prompt.
