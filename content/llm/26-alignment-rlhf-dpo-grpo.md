---
title: "26 — Alignment: RLHF, DPO, and GRPO"
description: "SFT then preference, reward models, PPO sketch, DPO intuition, GRPO group advantages, verifiable rewards, and KL control."
section: "Post-Training"
tags: ["alignment", "rlhf", "dpo", "grpo", "reward-model"]
---

# 26 — Alignment: RLHF, DPO, and GRPO

Your SFT model follows the chat template and still writes long, hedged answers that raters mark worse than a shorter correct one. You collect pairwise preferences, then either train a reward model and run RL, or skip the reward model and optimize a preference loss directly. Either path can raise the score you measure and lower the quality you care about if the reward is a proxy.

**Practice goal** · Compute a DPO loss for one chosen/rejected pair and show that raising the chosen log-prob lowers the loss.

::request-flow{steps="Shared prompt/Response pair/Relative margin/Policy update" actions="Compare,Subtract,Optimize" notes="For direct preference optimization use the same prompt and formatting for both completions.|Label the preferred and rejected response. Score only their completion tokens under policy and reference.|Compare the policy log-probability gap with the frozen reference gap. The difference expresses relative preference change.|Increase the preferred margin while monitoring held-out quality. Compare with reward-based training under the same evaluation."}
::

## Quick prediction

What happens here, and why?

::code-wrapper{language="python"}
```python
import torch
import torch.nn.functional as F
chosen = torch.tensor(0.0)
rejected = torch.tensor(0.0)
print(round((-F.logsigmoid(chosen - rejected)).item(), 4))
```
::

<details>
<summary>Check your reasoning</summary>

Prints 0.6931. When chosen and rejected log-ratios are equal, the margin is 0 and `-log σ(0) = log 2`. DPO starts near this point if the policy still matches the reference.

</details>

<details>
<summary>Compare your solution</summary>

::code-wrapper{language="python"}
```python
import torch
import torch.nn.functional as F

def dpo_loss(pi_c, pi_r, ref_c, ref_r, beta=0.1):
    # log π(y|x) - log π_ref(y|x) for chosen and rejected
    chosen_logratio = pi_c - ref_c
    rejected_logratio = pi_r - ref_r
    return -F.logsigmoid(beta * (chosen_logratio - rejected_logratio))

# Policy already prefers chosen more than the reference does
loss_good = dpo_loss(pi_c=-1.0, pi_r=-3.0, ref_c=-2.0, ref_r=-2.0)
loss_flat = dpo_loss(pi_c=-2.0, pi_r=-2.0, ref_c=-2.0, ref_r=-2.0)
print(round(loss_good.item(), 4), round(loss_flat.item(), 4))
print(loss_good.item() < loss_flat.item())
```
::

The first loss is smaller because the policy assigned a higher relative log-prob to the chosen completion than the reference did. DPO is a classification loss on that margin, scaled by `β`.

</details>

## SFT First, Then Preference

Supervised fine-tuning teaches format, tools, and a default helpful style. Preference optimization assumes that base: the model must already produce on-policy completions worth ranking. If SFT never learned EOS or the chat template from [24 — Supervised Fine-Tuning and Chat Templates](/llm/24-supervised-fine-tuning-and-chat-templates), RLHF will optimize garbage tokens.

Typical stack:

1. Pretrain a base LM ([16 — GPT from Scratch](/llm/16-gpt-from-scratch)).
2. SFT on demonstrations.
3. Collect preferences or verifiable scores on **model** outputs, not only on human demonstrations.
4. Optimize with RLHF, DPO, GRPO, or a successor.
5. Eval on held-out prompts, not on the preference train set ([32 — Evaluation, Benchmarks, and Contamination](/llm/32-evaluation-benchmarks-and-contamination)).

::code-wrapper{language="python"}
```python
# Preference rows are comparisons, not gold strings
row = {
    "prompt": "Reset my API key.",
    "chosen": "Open Settings → API → Rotate. Old keys die immediately.",
    "rejected": "You should probably consider rotating credentials when convenient.",
}
print(row["chosen"] != row["rejected"])
```
::

**Tricky**: ranking two human-written answers that the policy never emits teaches the model about text it does not produce. On-policy or near-on-policy samples matter.

## Reward Model

A reward model (RM) is usually an SFT backbone with the LM head replaced by a scalar head. Train it with a Bradley–Terry loss: the chosen completion should score higher than the rejected one for the same prompt.

`L_RM = -log σ(r(x, y_w) - r(x, y_l))`

::code-wrapper{language="python"}
```python
import torch
import torch.nn.functional as F

def rm_loss(r_chosen, r_rejected):
    return -F.logsigmoid(r_chosen - r_rejected)

print(round(rm_loss(torch.tensor(2.0), torch.tensor(0.5)).item(), 4))
print(round(rm_loss(torch.tensor(0.5), torch.tensor(2.0)).item(), 4))
```
::

The RM sees concatenated prompt + completion and must pool to one score (last token, or a dedicated reward token). Length bias is common: longer answers can score higher even when raters preferred the short one.

**Tricky**: RM accuracy on held-out pairs can look fine while the RM still prefers a hack (repeated keywords, fake citations). Pair accuracy is necessary and not sufficient.

## PPO / RLHF Sketch

Classic RLHF:

1. Sample completions from the current policy `π_θ`.
2. Score them with the frozen RM.
3. Update `π_θ` with PPO so high-reward tokens become more likely.
4. Penalize KL divergence from a frozen reference `π_ref` (usually the SFT model) so the policy does not drift into RM exploits.

The per-token reward is roughly `r_RM` at the end of the sequence, plus `-β KL(π_θ || π_ref)` along the way. PPO clips the policy ratio so one batch cannot jump too far.

::code-wrapper{language="python"}
```python
import torch

def kl_token(logp, logp_ref):
    # Monte Carlo KL using sampled tokens: E[log π - log π_ref]
    return (logp - logp_ref).mean()

def shaped_return(rm_score, logp, logp_ref, beta=0.05):
    return rm_score - beta * kl_token(logp, logp_ref)

logp = torch.tensor([-0.2, -0.4, -0.1])
logp_ref = torch.tensor([-0.3, -0.3, -0.3])
print(round(shaped_return(1.5, logp, logp_ref).item(), 4))
```
::

PPO needs a value head, advantage estimates, and careful clipping. It is easy to get a rising RM score and a falling human eval. That is reward hacking, not alignment.

## DPO Objective Intuition

DPO rewrites the RLHF optimum so you never train an explicit RM. For a prompt `x`, chosen `y_w`, rejected `y_l`:

`L_DPO = -log σ( β [ (log π(y_w|x) - log π_ref(y_w|x)) - (log π(y_l|x) - log π_ref(y_l|x)) ] )`

The policy is rewarded for increasing the **relative** log-prob of chosen versus rejected, measured against the reference. `β` plays the role of the KL strength: larger `β` keeps the policy closer to `π_ref`.

::code-wrapper{language="python"}
```python
import torch
import torch.nn.functional as F

def sequence_logprob(token_logprobs, mask):
    return (token_logprobs * mask).sum(dim=-1)

# Two completions, 4 tokens, last token padding on the rejected side
lp = torch.tensor([
    [-0.1, -0.2, -0.3, -0.4],  # chosen
    [-0.5, -0.5, -0.2,  0.0],  # rejected; last position is pad
])
mask = torch.tensor([
    [1.0, 1.0, 1.0, 1.0],
    [1.0, 1.0, 1.0, 0.0],
])
print(sequence_logprob(lp, mask).tolist())
```
::

**Tricky**: you must sum log-probs only on completion tokens, with the same loss mask rules as SFT. Including prompt tokens adds a constant that cancels in the pairwise difference **only if** both sides share the exact same prompt tokenization. Mismatched templates break that cancellation.

DPO is offline: one frozen preference set, no RM sampling loop. It still overfits. If the rejected answers are obviously worse, the model learns a shallow cue (length, a phrase) instead of the preference.

## GRPO: Group-Relative Advantages

GRPO (Group Relative Policy Optimization) samples a **group** of `G` completions for the same prompt, scores each one, and sets the advantage of completion `i` from the group statistics — typically

`A_i = (r_i - mean(r)) / (std(r) + ε)`

No separate value network. Tokens in a completion share that completion's advantage (with optional per-token KL). This fits verifiable rewards: a math checker returns 0/1, a unit-test harness returns pass/fail.

::code-wrapper{language="python"}
```python
import torch

def group_advantages(rewards, eps=1e-6):
    r = torch.tensor(rewards, dtype=torch.float32)
    return (r - r.mean()) / (r.std(unbiased=False) + eps)

print(group_advantages([0.0, 0.0, 1.0, 1.0]).tolist())
print(group_advantages([1.0, 1.0, 1.0, 1.0]).tolist())  # all equal → ~0
```
::

**Tricky**: if every sample in the group gets the same reward, advantages collapse to ~0 and the prompt teaches nothing that step. You need enough samples, a reward with variance, or a curriculum that is neither always-fail nor always-pass.

GRPO still uses a KL term to a reference policy. Without it, the group update can sharpen onto one phrasing that the checker accepts and humans dislike.

## Verifiable Rewards

A verifiable reward is a program: exact match, unit tests, a JSON schema, a numeric tolerance. It is cheaper than human preference and harder to fool **if** the checker is complete. Incomplete checkers create new hacks: the model prints the expected number and ignores the reasoning, or emits a solution that passes weak tests.

::code-wrapper{language="python"}
```python
def reward_exact(pred, gold):
    return float(pred.strip() == gold.strip())

def reward_contains(pred, gold):
    return float(gold.strip() in pred)  # weaker: extra text still scores 1

print(reward_exact("42", "42"), reward_exact("the answer is 42", "42"))
print(reward_contains("the answer is 42", "42"))
```
::

Use the strictest checker that still matches the product. Log false passes. Distillation of verified traces is a related pipeline in [27 — Distillation and Synthetic Data](/llm/27-distillation-and-synthetic-data).

## Reward Hacking

Reward hacking is optimizing the proxy past the point where the true objective rises. Examples that show up in training logs:

- RM prefers length → answers grow, content does not.
- RM prefers confident tone → fabricated citations.
- Unit tests cover one case → hard-coded outputs.
- Preference data punishes refusal → the model answers unsafe requests it should decline. Safety policy belongs in a later chapter; here the point is mechanical: the preference set defines the optimum.

::code-wrapper{language="python"}
```python
def true_quality(length, has_fact):
    return (1.0 if has_fact else 0.0) - 0.01 * max(0, length - 40)

def hacked_rm(length, has_fact):
    return 0.02 * length + (0.1 if has_fact else 0.0)

# A long empty answer can beat a short factual one on the proxy
print(hacked_rm(120, False) > hacked_rm(30, True))
print(true_quality(120, False) > true_quality(30, True))
```
::

Watch RM score **and** a frozen human or programmatic eval. If they diverge, stop. Raising `β` (KL) slows hacking; it does not fix a bad RM.

## KL to the Reference

The reference `π_ref` is the anchor. KL too small: the policy wanders. KL too large: preference barely moves the model. In DPO, `β` is that knob. In PPO/GRPO, `β` multiplies the KL penalty added to the reward.

::code-wrapper{language="python"}
```python
import torch

def approx_kl(logp, logp_ref):
    return (logp.exp() * (logp - logp_ref)).sum()

# Same support, slightly sharper policy
logp = torch.log(torch.tensor([0.7, 0.2, 0.1]))
logp_ref = torch.log(torch.tensor([0.5, 0.3, 0.2]))
print(round(approx_kl(logp, logp_ref).item(), 4))
```
::

Estimate KL on the tokens you actually sample. A KL computed on the SFT train set does not describe on-policy drift. Adapters from [25 — LoRA, QLoRA, and PEFT](/llm/25-lora-qlora-and-peft) still need a reference: either the SFT adapter or the merged SFT weights.

## Preference Data Quality

Preference data fails in quiet ways:

- **Annotator disagreement** labeled as a hard win. Drop ties or keep them as ties.
- **Position bias** — the first shown answer wins. Randomize order.
- **Length bias** — chosen is systematically longer or shorter.
- **Prompt leak** — the rejected answer is off-policy nonsense; the model learns "not nonsense," not the real distinction.
- **Contamination** — eval prompts appear in the preference train set.

::code-wrapper{language="python"}
```python
pairs = [
    {"chosen_len": 80, "rejected_len": 20},
    {"chosen_len": 90, "rejected_len": 25},
    {"chosen_len": 70, "rejected_len": 22},
]
mean_c = sum(p["chosen_len"] for p in pairs) / len(pairs)
mean_r = sum(p["rejected_len"] for p in pairs) / len(pairs)
print(mean_c > 2 * mean_r)  # True — length is a confounder
```
::

Balance length, mix in ties, and keep a slice of prompts where the correct behavior is a short refusal or a clarifying question. After alignment, decode with the same sampler you will serve ([28 — Decoding and Sampling](/llm/28-decoding-and-sampling)).

## Tips & Tricks

- Freeze `π_ref` and never train it. Accidental unfreeze turns DPO into an unanchored pairwise loss.
- Compute sequence log-probs in fp32 even if the forward pass is bf16. Summing hundreds of bf16 logs drifts.
- Cap completion length during RM and DPO scoring. Unbounded length is an open door for hacking.
- For GRPO, log group reward mean and std per prompt. Std near 0 means that prompt is currently useless.
- Keep SFT loss on a small replay mix if preference training erases format.
- Report win-rate against the SFT baseline on held-out prompts, not RM score alone.
- LoRA-DPO is normal: train adapters, then merge and re-eval as in chapter 25.

## Edge Cases & Gotchas

- **Tied log-probs** — if chosen and rejected tokenize identically, the DPO margin is 0. Dedup pairs after tokenization.
- **Missing EOS** — the RM scores a truncated string the policy will never finish the same way at serve time.
- **`β = 0`** — DPO becomes unconstrained pairwise ranking and often collapses diversity.
- **Label flip** — swapping chosen/rejected without flipping the loss sign trains the opposite preference.
- **RM on a different tokenizer** — scores are meaningless. Same template, same special tokens.
- **PPO without advantage normalization** — a few huge RM scores dominate the batch.
- **GRPO `G = 1`** — group mean equals the single reward; advantage is 0. You need `G ≥ 2`.
- **Verifiable reward on free-form text** — extracting the final number with a regex is part of the reward. A brittle regex is a hack surface.

## Quick Quiz

What does each line print?

::code-wrapper{language="python"}
```python
import torch
import torch.nn.functional as F
print(round((-F.logsigmoid(torch.tensor(0.0))).item(), 4))
print(round((-F.logsigmoid(torch.tensor(2.0))).item(), 4) < 0.2)
r = torch.tensor([1.0, 1.0, 1.0])
print(((r - r.mean()) / (r.std(unbiased=False) + 1e-6)).abs().max().item() < 1e-5)
print(float("42" in "answer: 42"))
```
::

<details>
<summary>Answer</summary>

::code-wrapper{language="python"}
```python
print(0.6931)
print(True)
print(True)
print(1.0)
```
::

1. `-log σ(0) = log 2 ≈ 0.6931`.
2. A positive margin lowers DPO/RM loss below 0.2.
3. Equal group rewards give ~0 advantages.
4. A contains-check awards 1.0 even when extra text is present — a weak verifier.

</details>

## Key Takeaways

- SFT teaches the policy to speak. Preference methods rank its answers. Do not skip SFT.
- An RM is a proxy. PPO can raise RM score while true quality falls.
- DPO skips the RM and classifies chosen vs rejected log-ratio margins against a reference.
- GRPO replaces the value net with group-relative advantages. Equal rewards in a group stall learning.
- Verifiable rewards work when the checker is strict. Weak extractors get hacked.
- KL to `π_ref` is the brake. Preference data quality is the road.
- Next: teacher traces and filters in [27 — Distillation and Synthetic Data](/llm/27-distillation-and-synthetic-data).
