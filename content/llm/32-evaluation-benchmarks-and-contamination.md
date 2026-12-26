---
title: "32 — Evaluation, Benchmarks, and Contamination"
description: "Perplexity caveats, held-out splits, n-gram overlap, pass@k, judges, slice evals, and why you never tune on test."
section: "Evaluation"
tags: ["evaluation", "benchmarks", "contamination", "perplexity", "pass-at-k"]
---

# 32 — Evaluation, Benchmarks, and Contamination

A 7B checkpoint scores 78% on a public multiple-choice set. The same weights score 51% on a private rewrite of those items with new names and numbers. Training logs show several benchmark strings inside the pretraining dump. The public score measured recall of leaked items.

**Practice goal** · Flag a test item whose 8-gram already appears in the training corpus.

::request-flow{steps="Held-out tasks/Overlap audit/Fixed runner/Score report" actions="Compare,Freeze,Aggregate" notes="Choose tasks that reflect user decisions and reserve them before training.|Look for exact copies and close rewrites in training data. Report suspect items separately.|Freeze prompts, decoding, scoring rules and model versions so a rerun changes only the factor under study.|Show counts and uncertainty per task. A high average can hide failures in a rare category."}
::

## Quick prediction

What happens here, and why?

::code-wrapper{language="python"}
```python
train = "the exam answer is forty two and the rest is padding"
test = "the exam answer is forty two"
print(test in train)
```
::

<details>
<summary>Check your reasoning</summary>

Prints `True`. Exact substring match is the cheapest contamination check. It misses paraphrases, so it is a lower bound on leakage, not a proof of cleanliness.

</details>

<details>
<summary>Compare your solution</summary>

::code-wrapper{language="python"}
```python
def ngrams(text, n):
    toks = text.split()
    return {tuple(toks[i:i + n]) for i in range(len(toks) - n + 1)}

def contaminated(train, test, n=8):
    return bool(ngrams(train, n) & ngrams(test, n))

corpus = "alpha beta gamma delta epsilon zeta eta theta iota kappa"
item = "xx beta gamma delta epsilon zeta eta theta iota yy"
print(contaminated(corpus, item, n=8))
print(contaminated(corpus, "unrelated tokens only here now", n=3))
```
::

Build n-grams on tokens, not raw characters, unless you document the choice. An 8-gram hit is a reason to drop or rewrite the item before you report a score.

</details>

## What a Number Is Allowed to Mean

A metric is a contract: dataset, split, prompt template, decoding, and scoring code. Change any one and the number is a new experiment. Perplexity, exact match, pass@k, and a judge score answer different questions. None of them is “the quality of the model.”

::code-wrapper{language="python"}
```python
# Same model, two templates, two scores — both can be "correct"
prompt_a = "Q: {q}\nA:"
prompt_b = "Answer with only the letter.\n{q}\n"
print(prompt_a != prompt_b)
```
::

Freeze the contract in the eval harness before you compare checkpoints. See [28 — Decoding and Sampling](/llm/28-decoding-and-sampling) for how temperature and stop rules change scores.

## Perplexity Caveats

Perplexity is `exp(mean token NLL)` on a held-out token stream. Lower is better only when the tokenizer, the token count, and the corpus stay fixed. A model with a larger vocabulary can show a different perplexity on the same text because the token sequence changed.

::code-wrapper{language="python"}
```python
import math
import numpy as np

nll = np.array([1.2, 0.8, 2.5, 0.4])  # nats per token
ppl = math.exp(nll.mean())
print(round(ppl, 3))

# One document of 4 tokens vs packing: same mean, different story if you
# average per-document perplexities instead of per-token NLL
doc_ppl = [math.exp(1.2), math.exp(0.8)]
print(round(float(np.mean(doc_ppl)), 3), round(math.exp(np.mean([1.2, 0.8])), 3))
```
::

Average NLL, then exponentiate. Averaging per-document perplexities overweight short documents.

**Tricky**: perplexity can fall while instruction quality falls. Pretraining NLL rewards fluent continuation. Chat eval rewards following a template and stopping. Track both after SFT. See [24 — Supervised Fine-Tuning and Chat Templates](/llm/24-supervised-fine-tuning-and-chat-templates).

N-gram models also report perplexity. Compare them only on the same tokenization. See [05 — Language Modeling and N-grams](/llm/05-language-modeling-and-ngrams).

## Held-Out Splits

Train, validation, and test must be disjoint at the document level, not the line level. Random line splits leak neighboring sentences from the same page. Time-based splits leak less for news and logs. Deduplicate before you split.

::code-wrapper{language="python"}
```python
docs = ["docA line1", "docA line2", "docB line1"]
# Wrong: split lines — docA appears on both sides
# Right: split documents
train_docs, test_docs = ["docA line1", "docA line2"], ["docB line1"]
print(set(train_docs) & set(test_docs))
```
::

Use validation for early stopping, hyperparameter search, and prompt wording. Touch test once per frozen candidate. If you look at test, change the model, and look again, test has become validation.

## Contamination and N-gram Overlap

Contamination is overlap between training text and eval items. Public benchmarks leak into web crawls, GitHub dumps, and synthetic data generated from those dumps. Symptoms: near-perfect scores on original items, collapse on paraphrases, and high n-gram overlap.

::code-wrapper{language="python"}
```python
def ngrams(text, n):
    toks = text.split()
    return {tuple(toks[i:i + n]) for i in range(len(toks) - n + 1)}

def overlap_rate(train_docs, test_items, n=13):
    train_ng = set()
    for d in train_docs:
        train_ng |= ngrams(d, n)
    hits = 0
    for item in test_items:
        if ngrams(item, n) & train_ng:
            hits += 1
    return hits / max(len(test_items), 1)

print(overlap_rate(["the quick brown fox jumps over the lazy dog again"],
                   ["the quick brown fox jumps over the lazy dog"], n=5))
```
::

Report the overlap rate with the n you used. Also run a canary: a held-out string you inserted only in eval. If the model completes the canary, the eval set entered training.

Decontamination is imperfect. Aggressive n-gram filters drop legitimate shared phrases. Weak filters miss paraphrases. Publish the filter, then still run a paraphrase slice.

## Exact Match and Normalization

Exact match (EM) is 1 if the normalized prediction equals the normalized gold string. Normalization usually lowercases, strips punctuation, and collapses whitespace. Over-normalization can make wrong answers match. Under-normalization fails correct answers with a trailing period.

::code-wrapper{language="python"}
```python
import re

def normalize(s):
    s = s.lower().strip()
    s = re.sub(r"[^\w\s]", "", s)
    return re.sub(r"\s+", " ", s)

def exact_match(pred, gold):
    return int(normalize(pred) == normalize(gold))

print(exact_match("Forty-Two.", "forty two"))  # 1
print(exact_match("42", "forty two"))          # 0 — EM is not semantic
```
::

EM is strict and cheap. It under-credits valid paraphrases. Pair it with a second metric when the task allows many surface forms.

## pass@k

For code and other tasks with a checker, pass@k estimates the chance that at least one of k samples passes. Generate n >= k samples per problem, count c that pass, and use the unbiased estimator. Do not report “best of k” without stating n, temperature, and the checker version.

::code-wrapper{language="python"}
```python
import math

def pass_at_k(n, c, k):
    if n - c < k:
        return 1.0
    return 1.0 - math.prod((n - c - i) / (n - i) for i in range(k))

print(round(pass_at_k(n=10, c=2, k=1), 3))  # 0.2
print(round(pass_at_k(n=10, c=2, k=5), 3))
```
::

**Tricky**: pass@1 with temperature 0.8 is not pass@1 with greedy decode. Raising k raises the score without changing the model. Compare models at the same k and the same sampling config.

A flaky checker (timeouts, unpinned dependencies) moves pass@k more than a small weight change. Pin the environment.

## LLM-as-Judge Bias

A judge model can score free-form answers at scale. It also prefers longer answers, its own style, and the first option in a pair. Position bias, verbosity bias, and self-preference are measurable. Swap A/B order, cap length, and keep a human-labeled slice.

::code-wrapper{language="python"}
```python
# Toy judge: prefers the longer answer regardless of correctness
def biased_judge(a, b):
    return "A" if len(a) >= len(b) else "B"

short_correct = "42"
long_wrong = "The answer is probably 41 because of several reasons."
print(biased_judge(short_correct, long_wrong))  # B — length wins
print(biased_judge(long_wrong, short_correct))  # A — order also flipped the winner
```
::

Never use the same model as both candidate and sole judge without a control. Report judge name, prompt, and agreement with humans on the slice.

## Slice Evals

A single average hides failure on a slice: long inputs, non-English, numeric reasoning, refusal-required prompts, or a product domain. Define slices before you look at scores. After-the-fact slices that you picked because they looked bad are still useful for debugging, and they are not a clean test.

::code-wrapper{language="python"}
```python
rows = [
    {"slice": "short", "ok": 1},
    {"slice": "short", "ok": 1},
    {"slice": "long", "ok": 0},
    {"slice": "long", "ok": 0},
]
from collections import defaultdict
acc = defaultdict(list)
for r in rows:
    acc[r["slice"]].append(r["ok"])
print({k: sum(v) / len(v) for k, v in acc.items()})  # 1.0 vs 0.0
print(sum(r["ok"] for r in rows) / len(rows))         # 0.5 average hides the split
```
::

Ship the slice table with the headline number.

## Never Tune on Test, and Report Variance

If a prompt, temperature, or checkpoint was chosen because test went up, the test score is optimistic. Keep a validation set for that search. For the final test run, fix seeds where you can, run several seeds where you cannot, and report mean and spread.

::code-wrapper{language="python"}
```python
import numpy as np
scores = np.array([0.71, 0.74, 0.69, 0.73, 0.70])
print(round(scores.mean(), 3), round(scores.std(ddof=1), 3))
```
::

A 0.4 point gain with a 1.2 point seed std is noise. Say so.

Bootstrap over items when you have one run: resample items with replacement, recompute the metric, and take percentiles. That interval covers item sampling, not training variance.

## Tips & Tricks

- Freeze tokenizer, template, decoding, and scoring in one eval config file.
- Dedup and split by document, then measure n-gram overlap with train.
- Average token NLL before `exp` when you report perplexity.
- State n, k, temperature, and checker hash for pass@k.
- Swap judge pair order and keep a human slice.
- Publish slice metrics next to the average.
- Report mean and std (or a bootstrap interval), not a single lucky seed.

## Edge Cases & Gotchas

- **Tokenizer change**. Perplexity is not comparable across tokenizers.
- **Whitespace EM**. `"42\n"` vs `"42"` fails unless you normalize, and over-normalization can hide errors.
- **Multiple gold answers**. EM against one gold string under-scores valid aliases. List acceptable golds.
- **Leak through synthetic data**. A teacher that saw the benchmark can write paraphrases into SFT data.
- **Leaderboard prompt**. Copying a public eval prompt into training is contamination even if the answers were stripped.
- **Judge drift**. A new judge version is a new metric. Do not mix scores across judge versions.
- **Test peeking**. Logging test accuracy every epoch and picking the max is tuning on test.

## Quick Quiz

What is wrong with each claim?

::code-wrapper{language="python"}
```python
print("ppl dropped from 12.1 to 11.8 after we changed tokenizer")
print("pass@10 = 0.91 so the model solves 91% of problems on the first try")
print("we picked the checkpoint with the best test score")
```
::

<details>
<summary>Answer</summary>

1. Perplexity after a tokenizer change is a different measurement. Compare only with a fixed tokenizer and corpus.
2. pass@10 is the chance that at least one of 10 samples passes. pass@1 is the first-try number.
3. Selecting on test turns test into validation. Select on validation, then run test once.

</details>

## Key Takeaways

- A score is a contract: data, split, template, decode, and scorer.
- Perplexity needs a fixed tokenizer and token-level averaging.
- Split by document, decontaminate, and still run paraphrase slices.
- EM, pass@k, and judges measure different things. State the protocol.
- Judges have position, length, and self-preference bias.
- Averages hide slice failures. Variance decides whether a gain is real.
- Never tune on test.
- Next: grounded answers, refusals, and safety evals — [33 — Hallucination, Safety, and Robustness](/llm/33-hallucination-safety-and-robustness).
