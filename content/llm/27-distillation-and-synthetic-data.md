---
title: "27 — Distillation and Synthetic Data"
description: "Teacher-student distillation, sequence vs logit matching, synthetic pipelines, rejection sampling, MinHash dedup, and decontamination."
section: "Post-Training"
tags: ["distillation", "synthetic-data", "rejection-sampling", "dedup", "decontamination"]
---

# 27 — Distillation and Synthetic Data

You have a strong 70B teacher and a 7B student that must serve at lower cost. You sample teacher answers, keep the ones that pass a checker, drop near-duplicates, and SFT the student. The student then copies a teacher arithmetic slip that appeared 400 times in the synthetic set. Distillation transfers skill and mistakes; the filter decides which.

**Practice goal** · Compute token-level KL distillation loss on a 3-token vocab and show that temperature `T > 1` softens the teacher.

::request-flow{steps="Seed prompts/Teacher outputs/Quality filter/Student training" actions="Generate,Verify,Learn" notes="Sample prompts from the intended workload. Keep test prompts outside the synthesis pipeline.|Collect teacher answers or probability targets. Repeated candidates from one teacher may share the same mistake.|Check answers against independent constraints, remove duplicates and preserve difficult valid examples.|Train the smaller student, then compare accuracy and serving cost on untouched examples."}
::

## Quick prediction

What happens here, and why?

::code-wrapper{language="python"}
```python
import torch
import torch.nn.functional as F
teacher = torch.tensor([4.0, 1.0, 0.0])
print(F.softmax(teacher, dim=-1).argmax().item())
print(F.softmax(teacher / 2.0, dim=-1)[0].item() < F.softmax(teacher, dim=-1)[0].item())
```
::

<details>
<summary>Check your reasoning</summary>

Prints 0, then True. Softmax argmax is the largest logit. Dividing logits by `T = 2` flattens the distribution, so the top probability falls. Distillation often matches these softened distributions, not only the hard argmax.

</details>

<details>
<summary>Compare your solution</summary>

::code-wrapper{language="python"}
```python
import torch
import torch.nn.functional as F

def kd_kl(student_logits, teacher_logits, T=2.0):
    s = F.log_softmax(student_logits / T, dim=-1)
    t = F.softmax(teacher_logits / T, dim=-1)
    return F.kl_div(s, t, reduction="batchmean") * (T * T)

torch.manual_seed(0)
teacher = torch.tensor([[4.0, 1.0, 0.0]])
student_close = torch.tensor([[3.5, 1.2, 0.1]])
student_far = torch.tensor([[0.0, 0.0, 4.0]])
print(kd_kl(student_close, teacher).item() < kd_kl(student_far, teacher).item())
```
::

The close student has lower KL. Multiplying by `T²` keeps gradient magnitudes comparable across temperatures, because softmax-with-temperature shrinks gradients by about `1/T²`.

</details>

## Teacher–Student Distillation

A teacher `T` is a larger or better model. A student `S` is the model you will ship. Distillation trains `S` to match `T` on a data distribution, not to match the original pretraining corpus from scratch.

Two families:

- **Logit / hidden-state distillation**: `S` sees the same input and matches `T`'s next-token distribution (or intermediate states).
- **Sequence-level distillation**: `T` generates full outputs; `S` is trained with SFT (or preference methods) on those outputs.

Logit distillation needs the teacher online or a stored logit cache. Sequence-level distillation needs only text, so it scales to API teachers and offline traces. The SFT mechanics are [24 — Supervised Fine-Tuning and Chat Templates](/llm/24-supervised-fine-tuning-and-chat-templates). The student architecture is still the GPT from [16 — GPT from Scratch](/llm/16-gpt-from-scratch).

::code-wrapper{language="python"}
```python
# Sequence-level: teacher text becomes student labels
trace = {
    "prompt": "Add 17 and 25.",
    "teacher": "17 + 25 = 42.",
}
print(trace["teacher"].endswith("42."))
```
::

## Sequence-Level vs Logit Distillation

Logit distillation loss at temperature `T`:

`L = T² · KL( softmax(z_T / T) || softmax(z_S / T) )`

Hard labels from the original corpus can be mixed in with ordinary cross-entropy. Sequence-level distillation throws away the teacher's dark knowledge (the runner-up tokens) and keeps the decoded string. That string already includes the teacher's sampling choices from [28 — Decoding and Sampling](/llm/28-decoding-and-sampling).

::code-wrapper{language="python"}
```python
import torch
import torch.nn.functional as F

teacher_logits = torch.tensor([2.0, 1.9, -3.0])
hard = teacher_logits.argmax()
soft = F.softmax(teacher_logits, dim=-1)
print(int(hard), [round(p, 3) for p in soft.tolist()])
# Hard label says "class 0". Soft label says class 1 is almost as likely.
```
::

**Tricky**: if the teacher and student tokenizers differ, logit distillation is undefined — the vocab axes do not align. Sequence-level distillation still works: decode teacher text, retokenize with the student tokenizer. Expect boundary mismatches on spaces and special tokens.

Sequence-level is the default for chat models. Logit distillation still helps when both models share a tokenizer and you can afford teacher forwards on the same packed batches.

## Synthetic Data Pipeline

A production synthetic pipeline is a loop with gates, not a single generate call:

1. **Seed prompts** — real user tasks, templates, or a curated taxonomy. Cover the slices you will eval.
2. **Generate** — teacher completions, often `n > 1` per prompt.
3. **Filter** — format, safety policy, length, language, checker.
4. **Dedup** — exact and near-duplicate.
5. **Decontaminate** — drop overlap with eval sets.
6. **Mix** — blend with human or previously accepted data.
7. **Train** — SFT, then optional preference / GRPO from [26 — Alignment: RLHF, DPO, and GRPO](/llm/26-alignment-rlhf-dpo-grpo).
8. **Eval** — held-out tasks; feed failures back as new seeds.

::code-wrapper{language="python"}
```python
def keep(example, min_chars=8, max_chars=4000):
    text = example["completion"]
    if not (min_chars <= len(text) <= max_chars):
        return False
    if example.get("checker") == "fail":
        return False
    return True

batch = [
    {"completion": "42", "checker": "pass"},
    {"completion": "no", "checker": "pass"},
    {"completion": "17+25=42", "checker": "fail"},
]
print([keep(x) for x in batch])
```
::

**Tricky**: generating from the student and training on those generations without a teacher or checker is self-training. It amplifies the student's current mode, including collapse onto short generic answers.

## Rejection Sampling

Rejection sampling draws several teacher (or student) completions and keeps those that pass a reward or verifier. Best-of-`n` keeps the single highest-scoring sample. The kept set is then SFT data, or the start of a preference pair (kept vs discarded).

::code-wrapper{language="python"}
```python
def best_of_n(samples, score_fn):
    scored = [(score_fn(s), s) for s in samples]
    scored.sort(key=lambda x: x[0], reverse=True)
    return scored[0]

def unit_score(text):
    return float(text.strip().endswith("42"))

samples = ["17+25=41", "17+25=42", "I think 40"]
print(best_of_n(samples, unit_score)[1])
```
::

If every sample fails, drop the prompt or send it back for a rewrite. Do not keep the "least bad" failure unless you label it as a negative for preference training.

**Tricky**: best-of-`n` with a weak scorer selects the sample that hacks the scorer. The same reward-hacking failure as RM training appears here as a data bug. Verifiable rewards help when the checker is strict.

Temperature and `n` trade diversity for cost. `n = 1` is not rejection sampling; it is unfiltered teacher SFT.

## MinHash and Near-Dedup

Exact dedup (hash the normalized string) misses paraphrases. Near-dedup uses shingles (character or token n-grams) and Jaccard similarity. MinHash estimates Jaccard with a small signature; LSH bands find candidate pairs without comparing every document to every other.

::code-wrapper{language="python"}
```python
import hashlib

def shingles(text, k=5):
    t = " ".join(text.lower().split())
    return {t[i:i + k] for i in range(max(0, len(t) - k + 1))}

def jaccard(a, b):
    if not a and not b:
        return 1.0
    return len(a & b) / len(a | b)

def minhash(shingle_set, n_perm=32):
    sig = []
    for i in range(n_perm):
        m = min(int(hashlib.md5(f"{i}:{s}".encode()).hexdigest(), 16) for s in shingle_set)
        sig.append(m)
    return sig

a = shingles("reset the api key in settings")
b = shingles("reset the api key in the settings page")
c = shingles("the capital of france is paris")
print(round(jaccard(a, b), 3) > round(jaccard(a, c), 3))
print(len(minhash(a)), len(minhash(b)))
```
::

Thresholds around Jaccard 0.8 are common starting points; tune on a labeled pair set. Dedup **prompts** and **completions** separately. Two different prompts can share a boilerplate completion; two identical prompts with different valid answers should both stay.

Pretraining-scale dedup is covered with the data pipeline in chapter 15 of this course; here the risk is synthetic blow-up: one teacher template repeated 50k times.

## Decontamination

Decontamination removes training rows that overlap eval items. If GSM8K-style questions leak into synthetic SFT, the student looks smart on the benchmark and ordinary on fresh problems. Eval design is [32 — Evaluation, Benchmarks, and Contamination](/llm/32-evaluation-benchmarks-and-contamination).

Checks, from cheap to strict:

- Exact match on normalized prompt text.
- N-gram overlap (e.g. 13-gram) between train and eval.
- Embedding or MinHash near-match on prompts.
- Answer-span leak: the gold answer string appears in a training completion next to a paraphrased prompt.

::code-wrapper{language="python"}
```python
def ngrams(text, n=5):
    toks = text.lower().split()
    return {tuple(toks[i:i + n]) for i in range(max(0, len(toks) - n + 1))}

def contaminated(train_prompt, eval_prompt, n=5, thresh=0.6):
    a, b = ngrams(train_prompt, n), ngrams(eval_prompt, n)
    if not a or not b:
        return train_prompt.strip().lower() == eval_prompt.strip().lower()
    return len(a & b) / len(b) >= thresh

eval_q = "what is 17 plus 25 equal to"
print(contaminated("compute what is 17 plus 25 equal to please", eval_q))
print(contaminated("name the largest planet", eval_q))
```
::

**Tricky**: decontaminate against **every** eval you will publish, including private regression sets. Teachers trained on the public web already memorized many benchmarks; their synthetic answers can restate the gold solution even when the prompt was paraphrased.

## Student Copying Teacher Mistakes

The student matches the training distribution. If 30% of teacher traces contain a systematic bug (off-by-one dates, a wrong API path, a confident false citation), the student learns the bug as style.

::code-wrapper{language="python"}
```python
teacher_traces = [
    "Use /v1/rotate-key",
    "Use /v1/rotate-key",
    "Use /v1/rotate_key",  # teacher typo, rare
]
from collections import Counter
print(Counter(teacher_traces).most_common(1)[0])
# Majority SFT will prefer the first path even if production renamed the route
```
::

Mitigations:

- Run a checker or a second teacher on a sample of traces.
- Keep a human-audited gold slice and upweight it.
- Prefer verifiable domains (code, math, SQL) for the bulk of synthetic tokens.
- After SFT, measure the student **and** the teacher on the same fresh prompts. If both fail the same way, the data carried the error.

Capacity gap: a small student cannot copy a long chain-of-thought even when the teacher is right. Shorten traces, distill the final answer plus a shorter rationale, or raise student size. LoRA students from [25 — LoRA, QLoRA, and PEFT](/llm/25-lora-qlora-and-peft) have the same capacity limit as the frozen base plus a low-rank update.

## Tips & Tricks

- Store teacher name, decoding config, and checker version next to every synthetic row.
- Generate with the teacher chat template, then convert to the student template before SFT.
- Mix at least some real data. Pure synthetic loops drift in tone and length.
- For logit KD, mask padding and prompt tokens the same way as SFT.
- Cap best-of-`n` cost: raise `n` only on prompts where the checker fails at `n = 1`.
- Near-dedup after filtering, not before — filters change the text.
- Re-run decontamination after every data refresh.

## Edge Cases & Gotchas

- **Empty teacher output** — EOS as the first token. Drop; do not train the student to emit immediate EOS on that prompt class.
- **Teacher refusal vs student task** — a teacher that refuses a benign internal tool prompt poisons the student if you keep the refusal as gold.
- **Temperature mismatch** — KD at `T = 1` is sharper than the teacher distribution you inspected at `T = 0.7`.
- **KL direction** — `KL(teacher || student)` vs `KL(student || teacher)` penalize different mistakes. Know which your `kl_div` call implements (`F.kl_div` expects log-student and plain teacher).
- **MinHash on short strings** — 5-character shingles on a 12-character answer collide often. Use token shingles or skip near-dedup below a length floor.
- **Unicode normalization** — NFC vs NFD makes exact hashes miss duplicates and makes decontam miss leaks.
- **License and provenance** — synthetic text still inherits teacher terms. Track the source even when the bytes are new.

## Quick Quiz

What does each line print?

::code-wrapper{language="python"}
```python
import torch
import torch.nn.functional as F
z = torch.tensor([3.0, 0.0])
print(F.softmax(z / 1.0, dim=-1)[0].item() > F.softmax(z / 3.0, dim=-1)[0].item())
print(len({tuple("abcd"[i:i+2]) for i in range(3)}))
print(float("ok".strip() == "ok"))
print(j := len({"a", "b"} & {"b", "c"}) / len({"a", "b"} | {"b", "c"}))
```
::

<details>
<summary>Answer</summary>

::code-wrapper{language="python"}
```python
print(True)
print(3)
print(1.0)
print(1 / 3)
```
::

1. `T = 1` is sharper than `T = 3`, so the top probability is higher.
2. Bigrams of `abcd` are `ab`, `bc`, `cd` — three shingles.
3. Exact checker pass is 1.0.
4. Jaccard of `{a,b}` and `{b,c}` is `1/3`.

</details>

## Key Takeaways

- Distillation trains a student to match a teacher. Logit KD keeps dark knowledge; sequence KD keeps decoded text.
- Synthetic pipelines need generate, filter, dedup, decontaminate, mix, and eval — not generate alone.
- Rejection sampling and best-of-`n` are only as good as the scorer.
- MinHash estimates near-duplicate Jaccard. Exact hash is not enough.
- Decontaminate against every eval you report. Teachers memorize public benchmarks.
- Students copy teacher mistakes that survive the filter. Audit agreement on fresh prompts.
- Next: how those tokens are chosen at serve time in [28 — Decoding and Sampling](/llm/28-decoding-and-sampling).
