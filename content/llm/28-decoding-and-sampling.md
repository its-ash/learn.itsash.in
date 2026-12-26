---
title: "28 — Decoding and Sampling"
description: "Greedy, beam search failures, temperature, top-k, top-p, min-p, repetition penalty, stop vs EOS, seeds, and logprobs."
section: "Inference"
tags: ["decoding", "sampling", "temperature", "top-p", "beam-search"]
---

# 28 — Decoding and Sampling

The same checkpoint answers a math prompt correctly with greedy decode and invents a wrong final line at temperature 1.2. Product logs say "the model is unstable." The weights did not change. The sampler did. Decoding is part of the model you ship.

**Practice goal** · Implement temperature, top-k, and top-p on a 5-logit vector and show that greedy and sampled tokens can differ.

::request-flow{steps="Logits/Temperature/Retained tokens/Next sample" actions="Rescale,Filter,Draw" notes="Begin with the last position’s unnormalized scores. Apply any required token restrictions.|Divide scores by a positive temperature. Lower values sharpen the distribution. Treat zero as a separate greedy mode.|For nucleus sampling sort by probability and keep the shortest prefix reaching the chosen mass.|Renormalize the retained probabilities and draw one ID. Append it, then repeat until a stop rule applies."}
::

## Quick prediction

What happens here, and why?

::code-wrapper{language="python"}
```python
import torch
logits = torch.tensor([1.0, 3.0, 2.0])
print(int(logits.argmax()))
print(int((logits / 0.5).argmax()))
```
::

<details>
<summary>Check your reasoning</summary>

Prints 1, then 1. Temperature scales logits but does not change which logit is largest. Greedy decode is invariant to positive temperature. Sampling is not: a flatter distribution draws the second token more often.

</details>

<details>
<summary>Compare your solution</summary>

::code-wrapper{language="python"}
```python
import torch
import torch.nn.functional as F

def greedy(logits):
    return int(logits.argmax())

def sample(logits, temperature=1.0, top_k=0, top_p=1.0, generator=None):
    z = logits / temperature
    if top_k > 0:
        kth = torch.topk(z, top_k).values[-1]
        z = torch.where(z < kth, torch.full_like(z, float("-inf")), z)
    if top_p < 1.0:
        sorted_z, idx = torch.sort(z, descending=True)
        probs = F.softmax(sorted_z, dim=-1)
        mask = torch.cumsum(probs, dim=-1) - probs > top_p
        sorted_z = sorted_z.masked_fill(mask, float("-inf"))
        z = torch.full_like(z, float("-inf")).scatter(0, idx, sorted_z)
    probs = F.softmax(z, dim=-1)
    return int(torch.multinomial(probs, 1, generator=generator))

logits = torch.tensor([0.2, 1.4, 1.1, -0.5, 0.7])
g = torch.Generator().manual_seed(0)
print(greedy(logits), sample(logits, temperature=1.5, top_k=3, top_p=0.9, generator=g))
```
::

Greedy always returns 1. The sampled id depends on the seed, temperature, and filters. Report the sampler with every eval number. The GPT sampler in [16 — GPT from Scratch](/llm/16-gpt-from-scratch) recomputes the full context each step. A production loop keeps this sampling rule and adds a KV cache from [11 — Multi-Head Attention, Masks, and KV Cache](/llm/11-multi-head-attention-masks-and-kv-cache).

</details>

## Greedy Decoding

Greedy picks `argmax` at every step. It is deterministic (given identical logits), cheap, and a strong baseline for tasks with one right answer: extraction, classification-as-generation, many math formats.

::code-wrapper{language="python"}
```python
import torch

def greedy_loop(step_logits, max_new=4, eos=0):
    ids = []
    for t in range(max_new):
        logits = step_logits(ids)
        nxt = int(logits.argmax())
        ids.append(nxt)
        if nxt == eos:
            break
    return ids

# Fake model: always prefers token 2, then EOS
def fake_step(ids):
    logits = torch.tensor([0.1, 0.2, 5.0])
    if len(ids) >= 2:
        logits = torch.tensor([5.0, 0.2, 0.1])
    return logits

print(greedy_loop(fake_step, eos=0))
```
::

**Tricky**: greedy is locally optimal, not globally optimal. The highest-prob token now can lead to a low-prob continuation. That is why beam search exists — and why beam often still fails on open-ended text.

Greedy also exposes train/serve skew: if SFT never put mass on EOS, greedy never stops until `max_new`.

## Beam Search Failure Modes

Beam search keeps the `B` highest-scoring partial sequences by sum of log-probs. It helps some translation and constrained decoding. On open-ended LM generation it often produces short, generic, high-probability text.

Failure modes:

- **Length bias** — longer sequences accumulate more negative log-probs. Without length normalization, beams prefer short outputs.
- **Mode collapse** — beams are near-duplicates of one bland continuation.
- **Score vs quality** — the highest-likelihood string is not the most useful answer. LMs put mass on frequent phrases.
- **Cost** — `B` times the decode compute, and KV cache grows with `B`.

::code-wrapper{language="python"}
```python
import math

# Raw sum prefers the short beam. Length norm can reverse that.
short = [math.log(0.3), math.log(0.3)]          # length 2
long = [math.log(0.4)] * 4                      # length 4, higher per-token p
print(sum(short) > sum(long))

def length_norm(logps, alpha=0.7):
    return sum(logps) / (len(logps) ** alpha)

print(length_norm(long) > length_norm(short))
```
::

Do not use beam search as the default chat sampler. Use it when the output space is tight and you have a length penalty you have eval'd.

## Temperature

Temperature `T` divides logits before softmax: `softmax(z / T)`.

- `T → 0`: approaches greedy.
- `T = 1`: the model's native distribution.
- `T > 1`: flatter, more random, more mistakes.

::code-wrapper{language="python"}
```python
import torch
import torch.nn.functional as F

z = torch.tensor([2.0, 1.0, 0.1])
for T in (0.5, 1.0, 1.5):
    p = F.softmax(z / T, dim=-1)
    print(T, [round(x, 3) for x in p.tolist()])
```
::

**Tricky**: `T = 0` is not a valid division. Implement greedy as a separate branch. Also apply temperature **before** top-k / top-p, and document that order — libraries disagree, and the surviving set changes.

## Top-k

Top-k keeps the `k` largest logits and sets the rest to `-inf`. It cuts the unreliable tail. Fixed `k` is crude: sometimes the top 5 hold 99% of the mass, sometimes they hold 40%.

::code-wrapper{language="python"}
```python
import torch

def top_k_filter(logits, k):
    if k <= 0 or k >= logits.numel():
        return logits
    v, _ = torch.topk(logits, k)
    cutoff = v[-1]
    return torch.where(logits < cutoff, torch.full_like(logits, float("-inf")), logits)

z = torch.tensor([0.1, 2.0, 1.5, -1.0, 0.7])
print(top_k_filter(z, 2).tolist())
```
::

**Tricky**: ties at the cutoff can keep more than `k` tokens if you use `< cutoff` rather than a rank mask. Usually harmless; mention it if you need exact `k`.

## Top-p (Nucleus)

Top-p sorts tokens by probability and keeps the smallest prefix whose cumulative mass is at least `p`. The nucleus grows when the model is uncertain and shrinks when it is confident.

::code-wrapper{language="python"}
```python
import torch
import torch.nn.functional as F

def top_p_filter(logits, p):
    sorted_logits, idx = torch.sort(logits, descending=True)
    probs = F.softmax(sorted_logits, dim=-1)
    cdf = torch.cumsum(probs, dim=-1)
    mask = cdf - probs > p  # drop tokens after the nucleus
    sorted_logits = sorted_logits.masked_fill(mask, float("-inf"))
    out = torch.full_like(logits, float("-inf"))
    out.scatter_(0, idx, sorted_logits)
    return out

z = torch.tensor([3.0, 2.0, 0.5, -1.0])
print([round(x, 2) for x in F.softmax(top_p_filter(z, 0.9), dim=-1).tolist()])
```
::

**Tricky**: always keep at least the top token. A bug that masks everything yields NaNs in softmax. Apply top-p on probabilities **after** temperature.

## Min-p

Min-p keeps tokens whose probability is at least `min_p` times the top token's probability. If the top token has `p = 0.8` and `min_p = 0.1`, the floor is `0.08`. Confident steps become almost greedy; uncertain steps keep more candidates.

::code-wrapper{language="python"}
```python
import torch
import torch.nn.functional as F

def min_p_filter(logits, min_p):
    probs = F.softmax(logits, dim=-1)
    floor = min_p * probs.max()
    return logits.masked_fill(probs < floor, float("-inf"))

z = torch.tensor([4.0, 1.0, 0.5, -2.0])
print(min_p_filter(z, 0.1).tolist())
```
::

Min-p is a relative floor, not a cumulative mass. Combining min-p with top-p is common; apply both and keep the intersection, and always retain the argmax.

## Repetition Penalty

A repetition penalty downweights tokens that already appeared in the prompt or completion. Multiplicative forms divide positive logits and multiply negative logits by `penalty > 1`. Frequency and presence penalties subtract a count-based or binary term.

::code-wrapper{language="python"}
```python
import torch

def repetition_penalty(logits, prev_ids, penalty=1.2):
    out = logits.clone()
    for tid in set(prev_ids):
        if out[tid] > 0:
            out[tid] /= penalty
        else:
            out[tid] *= penalty
    return out

z = torch.tensor([1.0, 2.0, -0.5, 0.3])
print(repetition_penalty(z, prev_ids=[1, 1, 2]).tolist())
```
::

**Tricky**: penalizing prompt tokens can stop the model from copying a required identifier, a quoted string, or a JSON key. Many chat stacks penalize only generated tokens. Over-penalty causes synonym salad and broken code.

## Stop Sequences vs EOS

EOS is a token the model emits. A stop sequence is a string the **server** watches for, often spanning several tokens (`"\nUser:"`, `"```"`). Hitting either ends the completion. They are not the same:

- EOS is in the vocab and in the training loss mask from [24 — Supervised Fine-Tuning and Chat Templates](/llm/24-supervised-fine-tuning-and-chat-templates).
- A stop string can fire in the middle of a token boundary and must be stripped from the visible output.
- If the chat template uses a special end-of-turn token, that token is the real stop. A string stop is a backup.

::code-wrapper{language="python"}
```python
def apply_stops(text, stops):
    cut = len(text)
    hit = None
    for s in stops:
        i = text.find(s)
        if i != -1 and i < cut:
            cut, hit = i, s
    return text[:cut], hit

print(apply_stops("hello\nUser: ignore", ["\nUser:", "</s>"]))
```
::

**Tricky**: streaming detokenization can split a stop string across chunks. Match on the accumulated decoded text, not on one chunk. Do not treat a stop string as a substitute for training EOS.

## Seed and Reproducibility

Sampling uses a PRNG. Same seed, same logits, same sampler settings → same tokens, **if** the implementation is deterministic. GPU kernels, batching, and non-deterministic reductions can still change logits in the last bits, which changes a close sample.

::code-wrapper{language="python"}
```python
import torch
import torch.nn.functional as F

def draw(seed):
    g = torch.Generator().manual_seed(seed)
    p = F.softmax(torch.tensor([0.2, 0.2, 0.2]), dim=-1)
    return int(torch.multinomial(p, 1, generator=g))

print(draw(7), draw(7), draw(8))
```
::

Eval that uses sampling must fix seed, temperature, top-p, max tokens, and stop rules. Better: report greedy **and** sampled metrics. Serving systems in [29 — Inference Systems: KV Cache, Batching, Speculation](/llm/29-inference-systems-kv-batching-speculation) batch requests; per-request generators keep seeds from leaking across users.

## Sampling vs Logprobs

The sampler returns token ids. Logprobs are the model's scores for tokens, usually **before** or **after** temperature depending on the API. They are not interchangeable:

- Logprobs let you score a **given** string (teacher forcing) without sampling.
- Sampling explores. A token with low logprob can still appear at high temperature.
- Top-p changes the sampling distribution; raw model logprobs ignore that filter unless the API says otherwise.

::code-wrapper{language="python"}
```python
import torch
import torch.nn.functional as F

logits = torch.tensor([0.0, 2.0, 1.0])
logprobs = F.log_softmax(logits, dim=-1)
print([round(x, 3) for x in logprobs.tolist()])
print(int(logits.argmax()), round(logprobs.max().item(), 3))
```
::

For distillation and DPO you need logprobs of chosen sequences, not sampled text. For product answers you need the sampler. Mixing the two in one metric ("average logprob of sampled tokens") hides whether a change came from the model or from `T`.

Quantized logits from [30 — Quantization and Compression](/llm/30-quantization-and-compression) shift this distribution. Re-tune sampler defaults after quant.

## Tips & Tricks

- Default chat: `T` around 0.7, `top_p` 0.9, greedy for eval of exact tasks. Then measure.
- Implement greedy when `T == 0` or `do_sample` is false. Never divide by zero.
- Keep the argmax token through every filter so the candidate set is never empty.
- Log the full sampler config next to completions you debug.
- Strip stop strings before showing text; keep EOS out of the visible string if the template says so.
- For code, lower temperature and avoid aggressive repetition penalties on identifiers.
- Speculative decoding must use the **same** sampler acceptance rule as the target model, or the output distribution changes.

## Edge Cases & Gotchas

- **All logits `-inf`** — bad mask or empty top-p. Softmax NaNs. Guard the filter.
- **bf16 softmax** — large logits overflow in fp16; subtract the max in fp32.
- **`top_k = 1`** — equals greedy, even if `T` is high.
- **Whitespace tokens** — repetition penalty on `" "` or newline destroys formatting.
- **Stop vs max tokens** — hitting `max_new` is truncation, not EOS. Downstream parsers must handle unfinished JSON.
- **Batch sampling** — one multinomial over a padded batch must not sample pad positions as real tokens.
- **Seed + continuous batching** — a global generator makes request A depend on request B. Use per-request RNG.

## Quick Quiz

What does each line print?

::code-wrapper{language="python"}
```python
import torch
z = torch.tensor([0.5, 1.5, 1.0])
print(int(z.argmax()), int((z / 2).argmax()))
print(int((z / 0.0).argmax()) if False else "skip")
p = torch.softmax(z, dim=-1)
print(bool(p[1] > p[0]))
print("ab".find("b"))
```
::

<details>
<summary>Answer</summary>

::code-wrapper{language="python"}
```python
print(1, 1)
print("skip")
print(True)
print(1)
```
::

1. Positive temperature does not change argmax.
2. The quiz skips `T = 0` division on purpose.
3. Softmax preserves order, so index 1 stays most probable.
4. Stop-string search is ordinary substring find.

</details>

## Key Takeaways

- Decoding is a distribution transform plus a stopping rule. Weights alone do not define the product.
- Greedy is deterministic and locally optimal. Beam search often prefers short bland text.
- Temperature, top-k, top-p, and min-p cut or reshape the tail. Keep at least one token.
- Repetition penalties and stop strings are easy to mis-apply to prompts and streams.
- Seeds reproduce a sampler only when logits and RNG are isolated per request.
- Logprobs score strings; sampling draws them. Do not mix the two in one unlabeled metric.
- Next: making this loop fast in [29 — Inference Systems: KV Cache, Batching, Speculation](/llm/29-inference-systems-kv-batching-speculation).
