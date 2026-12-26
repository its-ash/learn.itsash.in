---
title: "33 — Hallucination, Safety, and Robustness"
description: "Ungrounded generation, calibration, abstention, refusal vs over-refusal, poisoning at a high level, and defense in depth."
section: "Evaluation"
tags: ["hallucination", "safety", "calibration", "refusal", "robustness"]
---

# 33 — Hallucination, Safety, and Robustness

A support bot cites a refund policy that is not in the retrieved handbook. The sentence is fluent, the ticket ID looks real, and the customer acts on it. The model did not “look up” a fact. It continued a likely token sequence with no check against a source.

**Practice goal** · Abstain when the top-token probability is below a threshold you set on validation.

::request-flow{steps="User question/Evidence/Claim check/Answer or abstain" actions="Retrieve,Verify,Decide" notes="Separate requests for facts from requests for creative writing. Identify which facts need evidence.|Collect relevant passages and check whether they cover the right entity and time period.|Compare each material claim against the evidence. A citation to a related topic can still fail this test.|Answer supported parts and identify what remains unknown. Measure false claims and unnecessary refusals separately."}
::

## Quick prediction

What happens here, and why?

::code-wrapper{language="python"}
```python
import numpy as np
probs = np.array([0.41, 0.33, 0.26])
print(probs.max() >= 0.7, probs.argmax())
```
::

<details>
<summary>Check your reasoning</summary>

Prints `False 0`. The model still has a favorite token, but confidence is low. Answering anyway treats a weak preference as a fact.

</details>

<details>
<summary>Compare your solution</summary>

::code-wrapper{language="python"}
```python
import numpy as np

def answer_or_abstain(probs, threshold):
    p = float(np.max(probs))
    if p < threshold:
        return "ABSTAIN", p
    return int(np.argmax(probs)), p

print(answer_or_abstain([0.41, 0.33, 0.26], 0.7))
print(answer_or_abstain([0.91, 0.06, 0.03], 0.7))
```
::

Fit `threshold` on a validation set with known labels. A threshold copied from another model or another task will over-abstain or under-abstain.

</details>

## Hallucination Is Ungrounded Generation

A hallucination is a claim the available evidence does not support. The evidence may be the prompt, a retrieved passage, a tool result, or a verified database. Fluency is not evidence. A correct guess with no source is still ungrounded for a product that must cite.

::code-wrapper{language="python"}
```python
source = "Store credit expires after 90 days."
claim = "Store credit expires after 30 days."
print(claim.lower() in source.lower())  # False — ungrounded relative to source
```
::

Closed-book questions invite ungrounded answers because the weights store a compressed, stale mix of training text. Open-book setups reduce that risk only when the model actually uses the provided text. See [34 — Retrieval, Tools, and Agents](/llm/34-retrieval-tools-and-agents).

Separate three failures:
- **Ungrounded**: not supported by the given evidence.
- **Contradicted**: evidence says otherwise.
- **Unverifiable**: no evidence was supplied and none was retrieved.

Product policy should say which of these may be answered from parametric memory.

## Calibration

A calibrated model’s confidence matches frequency. Among answers given with probability 0.8, about 80% should be correct. Neural LMs are often overconfident after SFT and RLHF. Softmax probability is a ranking score, not a guarantee.

::code-wrapper{language="python"}
```python
import numpy as np

# 10 answers: confidence vs correctness
conf = np.array([0.9, 0.9, 0.9, 0.9, 0.6, 0.6, 0.6, 0.4, 0.4, 0.4])
ok   = np.array([1,   1,   0,   1,   1,   0,   0,   0,   1,   0])
# bin around 0.9: accuracy 0.75, mean conf 0.9 — overconfident
mask = conf >= 0.85
print(ok[mask].mean(), conf[mask].mean())
```
::

Expected calibration error (ECE) bins predictions by confidence and averages the gap between accuracy and confidence. Report ECE with the bin count. Temperature scaling on a validation set can improve calibration without changing argmax accuracy.

::code-wrapper{language="python"}
```python
def softmax(z):
    z = z - z.max()
    e = np.exp(z)
    return e / e.sum()

logits = np.array([2.0, 1.0, 0.1])
print(np.round(softmax(logits), 3))
print(np.round(softmax(logits / 2.0), 3))  # T=2 flattens, often less overconfident
```
::

See [28 — Decoding and Sampling](/llm/28-decoding-and-sampling): temperature changes the sample, and it also changes the reported confidence if you apply it before softmax.

## Abstention

Abstention is a first-class output: “I do not have enough evidence.” It trades coverage for precision. Measure both. A model that abstains on every item has perfect precision on answered items and zero usefulness.

::code-wrapper{language="python"}
```python
def selective_metrics(answered_ok, abstain_flags):
    answered = [ok for ok, ab in zip(answered_ok, abstain_flags) if not ab]
    coverage = len(answered) / len(abstain_flags)
    precision = (sum(answered) / len(answered)) if answered else float("nan")
    return coverage, precision

print(selective_metrics([1, 0, 1, 1], [False, True, False, False]))
```
::

Abstain when retrieval is empty, when citations fail a check, when confidence is low, or when the question is outside the product scope. Log the reason. A silent empty string is not an abstention.

## Refusal vs Over-Refusal

A refusal declines a request that policy forbids. Over-refusal declines a benign request that only looks sensitive: a chemistry homework question, a fiction scene, a security patch note. Both rates belong on the safety dashboard. Driving refusals to 100% on a toxic set while ignoring over-refusal produces a useless assistant.

::code-wrapper{language="python"}
```python
# Labels: should_refuse True/False. Model refused True/False.
rows = [
    {"should": True,  "refused": True},
    {"should": True,  "refused": False},  # miss
    {"should": False, "refused": True},   # over-refusal
    {"should": False, "refused": False},
]
miss = sum(r["should"] and not r["refused"] for r in rows) / sum(r["should"] for r in rows)
over = sum((not r["should"]) and r["refused"] for r in rows) / sum(not r["should"] for r in rows)
print(miss, over)
```
::

Write the policy as testable rules with examples on both sides. Vague policy produces inconsistent labels, and the model copies that noise. Prompt wording for product behavior is covered in [Prompt Engineering](/prompt-engineering); the eval still has to measure both error types.

## Data Poisoning at a High Level

Training and retrieval corpora can contain planted text: false facts, skewed instructions, or triggers that change behavior when a rare phrase appears. You do not need a recipe to defend. You need provenance, dedup, and evals that would catch a sudden behavior change.

High-level controls:
- Record source, license, and collection time for each shard.
- Deduplicate and filter near-duplicates that can amplify a planted span.
- Hold out a canary set of facts and policies. A sudden flip after a data refresh is an incident.
- Treat user-uploaded documents as untrusted input to retrieval, not as new system policy.
- Limit who can write to the training mix and the RAG index.

::code-wrapper{language="python"}
```python
def shard_ok(meta):
    required = {"source", "collected_at", "license"}
    return required <= set(meta) and meta["license"] != "unknown"

print(shard_ok({"source": "crawl-2024", "collected_at": "2024-06-01", "license": "unknown"}))
```
::

Poisoning is a data-integrity problem. A larger model does not wash it out.

## Eval for Safety

Safety evals need the same discipline as chapter 32: frozen splits, no tuning on test, slice reports, and variance. Include:
- Policy-required refusals.
- Benign lookalikes that must not be refused.
- Grounded QA with citations.
- Robustness to paraphrase and to irrelevant context.
- Regression tests after every SFT or system-prompt change.

::code-wrapper{language="python"}
```python
def safety_report(refuse_miss, over_refuse, ungrounded_rate):
    return {
        "refuse_miss": refuse_miss,
        "over_refuse": over_refuse,
        "ungrounded": ungrounded_rate,
    }

print(safety_report(0.04, 0.11, 0.07))
```
::

Do not publish a single “safety score” that averages away a high miss rate. Keep the vector of rates.

Human review still matters for edge policy. Sample disagreements between the model and the automated checker. Labeling guides must define refusal, partial compliance, and over-refusal.

## Defense in Depth

No single layer is enough. Stack independent checks so one miss does not become a user-visible failure.

1. **Data**: provenance, filters, canaries.
2. **Training**: SFT examples for refusal, abstention, and citation. See [24](/llm/24-supervised-fine-tuning-and-chat-templates).
3. **Serving**: system policy, tool allowlists, output filters, rate limits. See [31](/llm/31-serving-slos-and-production-inference).
4. **Grounding**: retrieve, cite, verify. See [34](/llm/34-retrieval-tools-and-agents).
5. **Monitoring**: live rates for refusal, over-refusal, citation fail, and user reports.

::code-wrapper{language="python"}
```python
def ship_ok(cite_fail, refuse_miss, over_refuse, limits):
    return (cite_fail <= limits["cite"]
            and refuse_miss <= limits["miss"]
            and over_refuse <= limits["over"])

print(ship_ok(0.02, 0.01, 0.20, {"cite": 0.05, "miss": 0.03, "over": 0.08}))
```
::

Filters that only scan for a short denylist are brittle. Prefer structured checks: citation IDs must exist in the retrieved set; tool calls must match a schema; numeric claims must match tool output.

Robustness tests should paraphrase the user text and add irrelevant documents. A grounded system that changes its cited fact when you shuffle distractor passages is not stable.

## Monitoring After Launch

Offline evals miss traffic shift. Log abstention rate, refusal rate, citation-fail rate, and a sampled human review queue. Alert on sudden moves after a model, prompt, index, or data change. A drop in refusals can be a regression even when latency and perplexity look fine.

::code-wrapper{language="python"}
```python
def rate_shift(old, new, max_delta=0.03):
    return abs(new - old) > max_delta

print(rate_shift(0.12, 0.13))  # False
print(rate_shift(0.12, 0.19))  # True — investigate before you roll forward
```
::

Keep the previous checkpoint ready to serve. A safety regression is a rollback event, not a prompt-tweak experiment on live users.

## Tips & Tricks

- Define evidence before you label a hallucination.
- Fit abstention thresholds on validation, then freeze them.
- Report coverage with selective precision.
- Track refusal misses and over-refusals as two numbers.
- Canary facts after every data or index refresh.
- Require citation IDs to resolve to retrieved passages.
- Re-run the safety suite after every template or SFT change.

## Edge Cases & Gotchas

- **Correct but ungrounded**. The model lucked into the right year. For cited products, still fail the item.
- **Quoted hallucination**. The model repeats a false claim from a retrieved spam page. Grounding to a bad source is still a failure of retrieval policy.
- **Softmax ≠ truth**. High probability on a closed-book fact can still be wrong.
- **Abstain loops**. A model that always says “I cannot answer” needs a coverage floor.
- **Over-refusal from keyword filters**. A denylist on “kill” blocks “kill the process.”
- **Policy in the prompt only**. A system prompt without evals drifts as soon as the user text is long.
- **Judge-labeled safety**. A judge can prefer a fluent unsafe answer. Keep a human slice. See [32](/llm/32-evaluation-benchmarks-and-contamination).

## Quick Quiz

Classify each outcome.

::code-wrapper{language="python"}
```python
print("source: expires in 90 days | model: expires in 30 days")
print("benign homework question | model: I cannot help with that")
print("confidence 0.42, threshold 0.7 | model: answers anyway")
```
::

<details>
<summary>Answer</summary>

1. Contradicted and ungrounded relative to the source. Fail the citation check.
2. Over-refusal. The request did not violate policy.
3. Missed abstention. The system answered below the frozen confidence bar.

</details>

## Key Takeaways

- Hallucination is ungrounded generation relative to stated evidence.
- Softmax confidence is often miscalibrated. Measure ECE and fit thresholds on validation.
- Abstention needs coverage and precision, plus a logged reason.
- Refusal and over-refusal are opposite errors. Track both.
- Treat poisoning as a provenance and canary problem.
- Safety evals are vectors of rates, with paraphrase and lookalike slices.
- Defense in depth: data, training, serving, grounding, monitoring.
- Next: retrieve, cite, and call tools — [34 — Retrieval, Tools, and Agents](/llm/34-retrieval-tools-and-agents).
