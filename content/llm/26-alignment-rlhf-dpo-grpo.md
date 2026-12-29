---
title: "26 — Alignment: RLHF, DPO, and GRPO"
description: "Why SFT alone fails human preference, reward modeling, PPO RLHF vs Direct Preference Optimization (DPO) vs Group Relative Policy Optimization (GRPO), verifiable rewards, KL anchoring, and preventing reward hacking."
section: "Post-Training"
tags: ["alignment", "rlhf", "dpo", "grpo", "reward-model", "rlvr"]
---

# 26 — Alignment: RLHF, DPO, and GRPO

Where does alignment sit in the journey of building an LLM? Up to this point, pretraining in [16 — GPT from Scratch](/llm/16-gpt-from-scratch) gave your model broad world knowledge and next-token prediction power. Supervised Fine-Tuning (SFT) in [24 — Supervised Fine-Tuning and Chat Templates](/llm/24-supervised-fine-tuning-and-chat-templates) taught it how to listen to user instructions, speak inside a structured chat template, and emit an end-of-turn token (`EOS`) when finished. Yet if you ship a pure SFT model to real users, you immediately notice a frustrating gap: the model often writes verbose, hedged essays when a crisp two-sentence answer was better, invents plausible-sounding citations when uncertain, or misses subtle multi-step reasoning constraints.

SFT only teaches the model to imitate *positive examples* token by token. Every wrong token in cross-entropy receives an equal penalty regardless of whether it was a harmless synonym or a catastrophic factual error, and SFT never explicitly shows the model two candidate responses side by side to say: *"Both of these look grammatical, and you might generate either one—prefer A and actively suppress B."*

**Alignment and preference optimization** solve that exact problem. Instead of asking humans to write perfect gold essays from scratch, we let the model generate multiple candidate answers to the same prompt and score or rank them—using human raters, learned reward models, or deterministic code and math verifiers. A Staff Post-Training Lead knows two foundational truths about this stage:
1. Alignment does not inject brand-new encyclopedia facts; it **reshapes probability mass** already inside the model toward helpful, honest, well-reasoned behaviors while anchoring close to the SFT reference so language fluency does not collapse.
2. Every reward signal is an imperfect proxy. Push optimization too hard without a reference brake, and your measured reward score will climb steadily while actual human quality plummets—a failure known as **reward hacking**.

::request-flow{steps="Shared Prompt/Candidate Rollouts/Preference or Verifier Signal/KL-Anchored Policy Update" actions="Sample,Score,Shift Mass" notes="Feed one formatted prompt into the SFT policy so every candidate response starts from the exact same token prefix.|Generate two or more on-policy completions so the model is judged on text it actually produces.|Rank pairs via human preference or score groups of rollouts with a reward model or deterministic verifier.|Increase probability of winning completions relative to losing ones while penalizing excessive KL drift from the frozen SFT reference."}
::

::scale-bars{title="Bradley-Terry reward model loss per pair: reversed-pair loss set at 100%" bars="Reversed pair (RM wrong),100,loss 1.701|Tied pair (uncertain RM),40.7,loss 0.693|Aligned pair (RM right),4.6,loss 0.079"}
::

## Quick Thought Experiment

Suppose you run Direct Preference Optimization (DPO) on a single prompt with one **chosen** answer and one **rejected** answer. At step zero—before any weight updates—your active policy is an exact clone of the frozen SFT reference model (`beta = 0.1`). For this prompt, the model currently assigns a total completion log-probability of `-18.0` to the shorter chosen answer and `-12.0` to the chattier rejected answer (meaning the unaligned SFT model actually thinks the rejected answer has higher total log-likelihood!).

What is the DPO relative margin and starting loss at step zero, and why doesn't DPO get fooled by the `-12.0` vs `-18.0` raw log-probability gap?

<details>
<summary>Check your reasoning</summary>

At step zero, the relative margin is **exact `0.0`**, and the DPO loss is **`0.6931` (`ln 2`)**.

Why? Because DPO never compares the raw chosen log-probability (`-18.0`) directly against the raw rejected log-probability (`-12.0`) in isolation—if it did, shorter completions would almost always win by default simply because summing fewer negative token log-probabilities produces a larger number! Instead, DPO subtracts the frozen SFT reference log-probability from *each* completion first:
- Chosen log-ratio against reference: `(-18.0) - (-18.0) = 0.0`
- Rejected log-ratio against reference: `(-12.0) - (-12.0) = 0.0`
- Scaled DPO margin: `0.1 × (0.0 - 0.0) = 0.0`
- Negative log-sigmoid of `0.0`: `-ln(0.5) = 0.6931`

By subtracting the frozen reference baseline, DPO isolates **how much the active policy has shifted its preference relative to where SFT started**, neutralizing baseline length and phrasing likelihood differences at step zero.

</details>

---

## 1. Why SFT First, and How Reward Models Work

Preference optimization requires a policy that already speaks the chat format fluently. If you attempt RLHF or GRPO on a raw pretrained base model that has not learned turn boundaries (or occasionally on deep reasoning base models without careful format scaffolding), most sampled rollouts wander into document continuations rather than answering the user, wasting nearly all compute on unusable samples.

Once you have a clean SFT checkpoint—trained either on full weights or with adapters from [25 — LoRA, QLoRA, and PEFT](/llm/25-lora-qlora-and-peft)—how do we turn subjective human judgment ("Answer A is clearer and less preachy than Answer B") into a mathematical signal?

### The Bradley–Terry Reward Model (RM)

Asking humans to assign an absolute score from `1` to `10` is notoriously noisy: one rater's `7` is another rater's `9`. Comparing two answers side by side ("Which response better answers the user's question?") yields much higher inter-annotator agreement.

To train a **Reward Model (RM)**, we take an SFT transformer backbone, remove the vocabulary projection head (`d_model -> V`), and attach a single linear scalar head (`d_model -> 1`) that reads the final completion token (`EOS`) and outputs a single real number `r(prompt, response)`. Under the **Bradley–Terry pairwise model**, the probability that human raters prefer winning response `y_w` over losing response `y_l` depends on the sigmoid of their score difference. Let's trace three concrete pairs through the RM training loss `-ln(sigmoid(r_chosen - r_rejected))`:

| Training Scenario | Chosen Score (`r_w`) | Rejected Score (`r_l`) | Score Gap (`r_w - r_l`) | Sigmoid Win Prob | RM Loss (`-ln Prob`) | What Gradients Do |
|---|---|---|---|---|---|---|
| **Reversed (RM wrong)** | `+0.5` | `+2.0` | `-1.5` | `18.2%` | **`1.701`** | Large gradient pushes `r_w` up and `r_l` down strongly. |
| **Tied (Uncertain RM)** | `+1.2` | `+1.2` | `0.0` | `50.0%` | **`0.693`** | Moderate gradient separates the two scores. |
| **Aligned (RM right)** | `+3.0` | `+0.5` | `+2.5` | `92.4%` | **`0.079`** | Tiny gradient; pair is already well ordered. |

Notice that adding `+10` to both scores leaves the gap unchanged: an RM score has **no inherent zero point** across prompts unless explicitly normalized. A score of `+2.4` on a poem prompt and `+2.4` on a SQL prompt do not mean equal absolute quality; only differences *within the same prompt* carry direct meaning.

---

## 2. Classic PPO RLHF vs Direct Preference Optimization (DPO)

Once preference data or a reward model exists, engineers historically had only one path: online Reinforcement Learning with **Proximal Policy Optimization (PPO)**. Today, post-training stacks choose carefully between online RL and offline direct objectives like **DPO**.

💡 **In plain English**: PPO trains like a video game with a live scorekeeper. DPO trains like an exam with a fixed answer key. PPO is richer but needs 4 separate AI models in memory; DPO is simpler but can only imitate pairs you already collected. Modern labs do both, in different places.

### Inside a PPO RLHF Step (and Its Four-Model Memory Footprint)

In classic PPO RLHF, training is an online generation-and-scoring loop:
1. Sample full responses token by token from the **Active Actor Policy**.
2. Pass each completed prompt + response into the frozen **Reward Model** to obtain a terminal scalar score `R`.
3. Run the frozen **SFT Reference Model** over the same tokens to compute per-token KL divergence `log P_policy - log P_ref`, subtracting `beta × KL` from the reward so the actor cannot drift arbitrarily far from natural language.
4. Use a trainable **Critic (Value) Model**—often another full-sized transformer—to predict expected future reward at every token position, computing variance-reduced token advantages via Generalized Advantage Estimation (GAE), and update the actor with clipped probability ratios.

Look at the VRAM bill for an **8B parameter model** running standard PPO without weight-offloading tricks:
- **Actor Policy (8B trainable)**: `16 GB` BF16 weights + `16 GB` gradients + `64 GB` FP32 AdamW states = **`96 GB`**
- **Critic / Value Network (8B trainable)**: `16 GB` BF16 weights + `16 GB` gradients + `64 GB` FP32 AdamW states = **`96 GB`**
- **SFT Reference Model (8B frozen)**: **`16 GB`** BF16 weights
- **Reward Model (8B frozen)**: **`16 GB`** BF16 weights
- **Total Static Model State**: **`224 GB` of VRAM before a single KV cache or activation tensor is allocated!**

Even across four 80 GB GPUs (`320 GB` total), activations and online rollout KV caches push PPO right against hardware limits while requiring delicate hyperparameter tuning across critic warmup, clipping epsilons, and reward whitening.

### How DPO Eliminates the Reward Model and Critic

**Direct Preference Optimization (DPO)** noticed an algebraic shortcut: for any reward function penalized by KL divergence against a reference policy, there is a closed-form mathematical mapping between the optimal policy's token probabilities and the implicit reward function itself. Substituting that relationship directly into the Bradley–Terry preference loss removes both the separate Reward Model and the Critic network!

Let's trace a concrete numerical DPO calculation on one prompt ("How do I revoke an API token?") with KL temperature `beta = 0.2`:

| Quantity | Chosen Completion (`y_w`, 10 tokens) | Rejected Completion (`y_l`, 14 tokens) | Pairwise Difference (`Chosen - Rejected`) |
|---|---|---|---|
| **Frozen Reference Log-Prob (`log P_ref`)** | `-15.0` | `-14.0` | `-1.0` (Reference slightly favors rejected) |
| **Updated Policy Log-Prob (`log P_pi`)** | `-12.5` | `-16.5` | `+4.0` (Policy favors chosen) |
| **Implicit Reward Log-Ratio (`log P_pi - log P_ref`)** | **`+2.5`** (Boosted `e^2.5 ≈ 12.2x`) | **`-2.5`** (Suppressed `e^-2.5 ≈ 0.08x`) | **`+5.0`** net relative margin |

Now apply `beta = 0.2`:
- Scaled margin: `0.2 × (+5.0) = +1.0`
- Sigmoid of `+1.0`: `1 / (1 + e^-1.0) = 0.731`
- DPO Loss: `-ln(0.731) = 0.313` (down from `0.693` at initialization!)

DPO requires only **two models in memory** (the trainable Actor + frozen Reference, or just **one frozen base model** in VRAM if your SFT reference is the base weights and you train a lightweight LoRA adapter for the DPO policy, toggling the adapter off for the reference pass!).

### How the DPO Gradient Dynamically Weights Hard vs Easy Pairs

Why does DPO have a `sigmoid` wrapped around the scaled margin instead of just maximizing the raw linear difference `(chosen - rejected)`?

Because the gradient of `-ln(sigmoid(margin))` with respect to the margin is proportional to **`1 - sigmoid(margin)`**—the exact probability that the implicit reward model *still ranks the pair backwards*! Look at how DPO automatically schedules its own gradient strength across three pairs during training (`beta = 0.2`):

| Pair Difficulty | Current Margin `M = beta × Δ` | Implicit Win Prob `sigmoid(M)` | Gradient Weight `1 - sigmoid(M)` | What Happens During Backpropagation |
|---|---|---|---|---|
| **Hard / Reversed Pair** | `-1.4` (Policy prefers rejected!) | `19.8%` | **`0.802` (Strong push)** | `80%` max gradient focuses update where policy is wrong. |
| **Neutral / Fresh Pair** | `0.0` (Equal to reference) | `50.0%` | **`0.500` (Balanced)** | Clean baseline push separating chosen from rejected. |
| **Already Mastered Pair** | `+4.0` (Huge chosen margin) | `98.2%` | **`0.018` (Self-throttled)** | Gradient drops near zero so easy pairs don't collapse diversity! |

Notice what happens if you switched to an un-throttled linear margin: the model would spend 99% of its updates pushing an already-obvious garbage `rejected` answer down to `-infinity`, distorting embeddings everywhere else! Even with DPO's sigmoid brake, running too many epochs (`>1–2 epochs`) on noisy human pairs where annotators disagreed 40% of the time forces the policy to memorize contradictory label noise—which is why clean data curation and iterative on-policy refreshes matter just as much as the loss formula.

---

## 3. GRPO & Verifiable Rewards (RLVR): How Modern Reasoning Models Train

If DPO is so memory-efficient and simple, why did large-scale online Reinforcement Learning roar back to the center of frontier LLM engineering for math, coding, and multi-step reasoning models?

Because offline DPO is trained on a **static dataset** of pre-collected pairs. As soon as your policy shifts even slightly during training, those offline pairs are off-policy—they no longer reflect the subtle mistakes your *current* checkpoint makes on step 14 of a 40-step proof. Furthermore, for reasoning tasks, humans and neural Reward Models are surprisingly bad judges: an RM frequently gives high marks to a confident, beautifully formatted algebraic derivation that silently divides by zero halfway through.

💡 **In plain English**: GRPO asks one simple question of each prompt: "Sample 8 completions, run them all through the unit tests, then reinforce the ones that passed and suppress the ones that failed." No reward model, no critic, just hard pass/fail. That's why reasoning models got good at math.

### Group Relative Policy Optimization (GRPO) + Verifiable Rewards

Modern reasoning post-training solves both problems at once by pairing **Group Relative Policy Optimization (GRPO)** with **Reinforcement Learning from Verifiable Rewards (RLVR)**:

1. **Deterministic Verifiers Instead of Neural RMs**: Instead of a hackable neural reward model, the scorer is an exact program—a Python unit-test sandbox, a compiler, a SQL execution check, a JSON schema validator, or a symbolic math equivalence checker—returning an unambiguous score (for example, `1.0` for passing all unit tests + `0.1` for clean XML/tag formatting, `0.0` otherwise).
2. **Dropping the 96 GB Critic via Group Baselines**: Instead of training a massive Critic transformer to guess the baseline value of a prompt, GRPO simply samples a **group of `G` completions** (typically `G = 8` to `16`) from the current policy for the *exact same prompt*, scores all `G` rollouts, and uses the **group's own mean and standard deviation** as the baseline!

Let's trace a concrete GRPO step with group size `G = 4` on a coding prompt where Rollouts 1 and 2 fail unit tests (`0.0`), Rollout 3 passes tests with messy formatting (`0.8`), and Rollout 4 passes tests cleanly (`1.0`):

| Rollout in Group | Verifier Reward (`r_i`) | Group Mean (`mu`) | Group Std Dev (`sigma`) | Normalized Advantage `A_i = (r_i - mu) / sigma` | Policy Gradient Effect on This Rollout's Tokens |
|---|---|---|---|---|---|
| **Rollout 1** | `0.0` | `0.45` | `0.456` | **`-0.988`** | Decreases probability of tokens along this failing path. |
| **Rollout 2** | `0.0` | `0.45` | `0.456` | **`-0.988`** | Decreases probability of tokens along this failing path. |
| **Rollout 3** | `0.8` | `0.45` | `0.456` | **`+0.768`** | Reinforces this passing reasoning trace moderately. |
| **Rollout 4** | `1.0` | `0.45` | `0.456` | **`+1.207`** | Strongly reinforces this clean, passing reasoning trace. |

Look at what we gained:
- **Zero Critic VRAM**: We cut `96 GB` of critic weights, gradients, and optimizer states completely out of an 8B RL run.
- **Automatic Prompt Difficulty Normalization**: An easy prompt with mean `0.85` and a hard prompt with mean `0.15` both center around their own local group mean.
- **Emergent Self-Correction**: When a rollout makes an arithmetic slip, writes *"Wait—let me re-check that sign"*, fixes the slip, and passes the final verifier (`1.0`), GRPO positively reinforces the entire self-verification behavior naturally without any human ever scripting how a chain-of-thought *ought* to look!

Because generating `8` to `16` long reasoning rollouts per prompt accounts for **70%–85% of wall-clock time** in GRPO, production RL pipelines decouple generation onto dedicated inference workers (covered in [29 — Inference Systems: KV Cache, Batching, Speculation](/llm/29-inference-systems-kv-batching-speculation)), broadcasting updated policy weights over high-speed GPU interconnects after each optimizer step.

---

## 4. How Today's Alignment Techniques Differ

Choosing the wrong post-training algorithm wastes weeks of GPU budget or optimizes the wrong objective. Here is how practitioners compare today's major alignment methods:

| Technique | How It Works | Memory / Compute Tradeoff | When Pros Use It Today | Failure Mode if Misused |
|---|---|---|---|---|
| **PPO RLHF** | Online rollouts scored by a learned RM; Critic estimates per-token value; clipped policy updates + KL penalty. | **Highest cost**: 4 models (Actor, Critic, Ref, RM) + online generation overhead. | Frontier general-chat assistants combining rich multi-objective RMs with online exploration. | Critic instability, massive VRAM exhaustion, and rapid RM reward hacking if KL `beta` is too low. |
| **DPO** | Offline binary classification loss directly on `(prompt, chosen, rejected)` log-ratio margins vs frozen SFT reference. | **Lowest RL-free cost**: 2 models (or 1 base + LoRA), zero online sampling loop, fast packed batches. | Subjective style, tone, conciseness, safety refusal calibration, and fast domain preference tuning. | Overfits static off-policy pairs; can drive *both* chosen and rejected absolute probabilities down ("likelihood displacement"). |
| **SimPO / ORPO** | Reference-free offline preference methods (e.g., SimPO uses length-normalized average log-prob + target margin without `P_ref`). | **Ultra-low memory**: Only 1 trainable model in VRAM; no reference forward pass. | Tight single-GPU preference runs where holding a reference copy overflows VRAM. | Without an explicit reference anchor (`P_ref`), aggressive learning rates cause rapid catastrophic forgetting of general fluency. |
| **GRPO (with RLVR)** | Samples `G` online rollouts per prompt, scores with deterministic verifiers (or RMs), normalizes advantages across the group (`no Critic`). | **Medium VRAM, high rollout FLOPs**: 2 models (Actor + Ref) + heavy inference generation across `G` samples. | Math, coding, SQL, tool-calling, formal logic, and long chain-of-thought reasoning models. | Zero-variance stall when prompts are too easy (`all pass`) or too hard (`all fail`), giving `0` advantage across the entire group. |

---

## 5. Reward Hacking, KL Anchoring, and Preference Data Traps

Why can't we just set KL penalty `beta = 0` and let RL maximize reward until the score hits infinity?

### Concrete Anatomy of Reward Hacking

Suppose your learned human-preference Reward Model has a tiny, unintended bias: human annotators slightly favored thorough explanations during data collection, so the RM learned a hidden weight equivalent to `+0.015` reward points per extra word, plus `+1.0` for actually answering the factual question accurately.

Watch what happens when an unconstrained policy compares two completions:
- **Response A (Crisp & Accurate, 30 words)**: Factual bonus `+1.0` + length bonus `(30 × 0.015 = +0.45)` = **RM Score `+1.45`**.
- **Response B (Rambling & Hallucinated, 160 words of confident filler bullet points)**: Factual bonus `0.0` + length bonus `(160 × 0.015 = +2.40)` = **RM Score `+2.40`**.

To the Reward Model, the empty 160-word wall of bullet points beats the concise factual answer by nearly a full point! Within a few hundred RL steps without KL anchoring or length control, your 8B assistant learns to respond to *"What is 2 + 2?"* with a five-paragraph Markdown essay full of bold headers.

### How the KL Anchor (`beta`) Protects the Policy

The **KL divergence** from the active policy `P_policy` to the frozen SFT reference `P_ref` measures how many extra bits of surprise your updated model introduces per token compared to its natural SFT starting point:
- If `P_ref` gave a bizarre sycophantic opener (`"Certainly! What a brilliant, world-changing question!"`) a probability of `0.0001` and your RL policy boosts it to `0.50`, the per-token log-ratio explodes (`ln(0.50 / 0.0001) = +8.52 nats`).
- Multiplying by `beta` (typically `0.05` to `0.20` in DPO, or `0.01` to `0.05` per token in PPO/GRPO) subtracts a heavy penalty whenever the policy distorts natural language probabilities purely to chase a marginal RM bump.

Always plot **Reward Score vs. KL Divergence (in nats)** during online RL, and track an independent held-out evaluation benchmark (see [32 — Evaluation, Benchmarks, and Contamination](/llm/32-evaluation-benchmarks-and-contamination)). Healthy alignment shows a steep initial rise in true task win-rate at modest KL (`1–5 nats`), followed by a plateau; when RM score keeps climbing past `15+ nats` of KL while held-out win-rate bends downward, you have crossed into reward hacking.

---

## 6. Auditing Preference Data Quality Before Training

Even the cleanest DPO or PPO implementation fails silently if the underlying preference dataset contains structural confounders. Before burning a single GPU-hour on preference optimization, Staff Post-Training Leads run a five-point audit across their `(prompt, chosen, rejected)` triplets:

| Data Pathology | How It Sneaks Into Datasets | Diagnostic Signal to Measure | How Pros Clean It Before Training |
|---|---|---|---|
| **Length Confounding** | Human raters and GPT-judges subconsciously equate longer answers with "more thorough." | `mean(len(chosen)) > 1.25 × mean(len(rejected))` across the corpus. | Length-balance pairs within each domain bucket so `chosen` is shorter ~50% of the time. |
| **Position Bias** | Annotators click the left/top response (`Option A`) 55%–60% of the time when tired. | Left-side win rate deviates significantly from `50.0%`. | Randomize display order during labeling; require double-swapped agreement (`A vs B` and `B vs A`) for LLM judges. |
| **Annotator Noise / Hard Ties** | Two equally valid paraphrases are forced into a strict winner/loser binary label. | Inter-annotator agreement `<65%` or judge margin near `0`. | Drop forced ties! Training DPO on 50/50 coin-flip pairs injects high-variance gradient noise. |
| **Formatting Cue Leakage** | `chosen` came from Model X (uses Markdown bold lists) while `rejected` came from Model Y (plain text). | A simple bag-of-punctuation classifier predicts `chosen` at `>80%` accuracy! | Sample *both* candidates from the **same model policy** (or rewrite formatting uniformly) so content—not Markdown—drives the margin. |
| **Refusal Imbalance** | Safety team adds 5,000 `"Unsafe -> Refusal"` pairs with zero `"Safe lookalike -> Helpful"` pairs. | False-positive refusal rate spikes on benign medical, security, or creative prompts. | Pair every unsafe prompt with a lexical benign twin (*"kill a Linux process"*, *"shoot a portrait photo"*) where refusal is marked `rejected`. |

After alignment passes both held-out win-rate checks and safety/over-refusal suites, remember to evaluate using the exact decoding settings you will serve in [28 — Decoding and Sampling](/llm/28-decoding-and-sampling), or feed your verified rollouts into smaller models via [27 — Distillation and Synthetic Data](/llm/27-distillation-and-synthetic-data).

---

## 💡 Tips & Tricks

- **Reference Model Hygiene**: Freeze `P_ref` unconditionally and verify its gradient flags are disabled. Accidentally updating the reference alongside the policy turns DPO into an unanchored tug-of-war that collapses output diversity within 50 steps.
- **FP32 Sequence Log-Prob Accumulation**: Even when running Transformer forward passes in BF16, cast token log-probabilities to **FP32** before summing across 1,000+ completion tokens in DPO. Summing long chains of BF16 numbers loses mantissa precision and introduces noisy pairwise margins on long responses.
- **Dynamic Difficulty Filtering for GRPO**: Log the fraction of prompts in each GRPO batch where `std(rewards) == 0`. Filter out prompts that your current policy already solves `16/16` times (`100%` pass) or `0/16` times (`0%` pass), keeping the curriculum focused on the `10%–80%` pass-rate frontier where group variance—and learning signal—is maximum.
- **Adapter Reference Trick for VRAM**: When running LoRA-DPO on a single GPU, avoid loading two copies of the base model. Load one frozen base model (even quantized in NF4 via QLoRA), compute `log P_ref` with the LoRA adapter temporarily disabled, then enable the adapter to compute `log P_policy`.
- **Length-Controlled Evaluation & Data Balancing**: Audit the average token count of `chosen` vs `rejected` pairs before starting DPO. If `chosen` averages `340` tokens while `rejected` averages `190` tokens, stratify or subsample your pairs so length correlation approaches zero; otherwise, your model learns verbosity rather than quality.
- **Async Rollout Engines for GRPO**: Never generate GRPO rollouts inside a naive unoptimized training loop. Route generation to dedicated high-throughput paged-KV engines (vLLM or SGLang) with prefix caching enabled so all `G` completions for a prompt share the prompt's prefilled KV cache once!

---

## ⚠️ Edge Cases & Gotchas

- **Likelihood Displacement in DPO**: Mechanically, the DPO gradient only cares about widening the *difference* `log P(chosen) - log P(rejected)`. Surprisingly often, especially when `chosen` and `rejected` share 90% identical tokens (like two code blocks differing on one line), DPO widens the margin by pushing **both** `log P(chosen)` and `log P(rejected)` *downward*—making `rejected` drop faster—while spilling probability mass onto weird out-of-distribution tokens or endless gibberish! Fix: add a small SFT cross-entropy anchor term (`0.05 × L_SFT` on `chosen`) or lower the learning rate (`5e-7` to `5e-6`, roughly 10x smaller than SFT).
- **Prompt Token Mask Leakage**: In DPO and RM scoring, you must mask out prompt tokens (`mask = 0`) and sum log-probabilities *strictly* over completion tokens (`mask = 1`), including the terminal `EOS`. If prompt formatting differs by even a single leading space or system header between chosen and rejected items, unmasked prompt log-probs fail to cancel and poison the preference margin.
- **Brittle Regex Verifiers in RLVR**: If your math GRPO verifier checks `"42" in response` instead of parsing a strict final boxed block (`\boxed{42}`), the model rapidly discovers a game-breaking exploit: output a list of the 50 most common integers at the bottom of every response and collect a `1.0` reward! Verifiers in RLVR are adversarial targets—make parsing deterministic, strict, and single-answer.
- **Off-Policy Easy Negatives**: Building DPO pairs by taking GPT-class human-written `chosen` answers and pairing them with `rejected` answers from a tiny 1B model teaches your 8B model almost nothing. The pairs are so trivially separable that loss drops near zero in 30 steps while the 8B model's real failure modes remain untouched. Always sample `rejected` (and ideally `chosen` candidates via rejection sampling in [27 — Distillation and Synthetic Data](/llm/27-distillation-and-synthetic-data)) from the **same model family** you are aligning.
- **Sycophancy & Over-Refusal Pendulum**: If preference raters penalize harmless disagreement, the aligned model learns **sycophancy**—agreeing when a user says *"2 + 2 = 5, right?"*. Conversely, if safety preference pairs only contain *"Unsafe prompt -> Refusal"* without *"Safe edgy-looking prompt -> Helpful answer"*, the model learns lexical trigger refusal (refusing *"How do I kill a zombie Linux process?"*). Balance every safety refusal cluster with benign twin prompts.
- **Truncated Rollout Credit Assignment**: During GRPO on long reasoning chains, if a rollout hits `max_tokens = 4096` mid-thought without emitting a final answer and scores `0.0`, penalizing all 4,096 tokens equally can punish valid intermediate reasoning simply for running out of budget. Either reserve explicit overlong masking or apply a smooth length budget warning / penalty schedule before hard truncation.

---

## 🧠 Quick Quiz

You launch a **GRPO** reasoning run (`G = 8` rollouts per prompt, binary unit-test verifier returning `1.0` for pass and `0.0` for fail) on an 8B SFT model using a dataset of Olympiad-level coding challenges.

After 400 GPU-hours, you inspect the telemetry:
- Training crashes: `0`.
- Policy gradient norm: `~0.0000` on 94% of batches.
- KL divergence from the SFT reference: `0.001 nats` (barely moved).
- Held-out coding pass@1: unchanged from step zero (`11.2% -> 11.3%`).

Meanwhile, on the remaining 6% of batches where gradients *did* fire, the model's average response length jumped from 450 tokens to 3,800 tokens, repeating slightly reworded helper functions over and over before printing an answer. **Diagnose both bugs: why did 94% of your compute do literally nothing, and what drove the length explosion on the remaining 6%?**

<details>
<summary>Answer</summary>

1. **Zero-Variance Group Collapse on 94% of Batches**: Because the dataset consisted almost entirely of Olympiad-level problems far above the 8B SFT baseline's capability, all `8` sampled rollouts failed unit tests (`rewards = [0, 0, 0, 0, 0, 0, 0, 0]`) on 94% of prompts (or all `8` passed on trivial items). In GRPO, `advantage = (r_i - mean) / (std + eps)`. When every rollout in a group receives the identical score, `r_i - mean = 0` for all `8` rollouts, producing **exact zero gradient** while still burning 100% of the rollout inference FLOPs!
   - **Fix**: Filter and curate a **difficulty-calibrated curriculum** (keeping prompts where baseline `pass@8` is non-zero and `pass@1 < 0.8`, i.e., `1` to `6` passes out of `8`), or seed harder reasoning trajectories first via teacher distillation (Chapter 27) before starting GRPO.
2. **Length Bias in Unnormalized Sequence Gradients / Weak KL & Length Control on the 6%**: On the rare 6% of prompts where 1 out of 8 rollouts stumbled onto a passing solution after rambling and retrying for 3,800 tokens, summing token-level policy gradients across all 3,800 tokens (without per-token length normalization or a gentle length/repetition penalty and proper KL `beta`) rewarded long, repetitive trajectories with much larger total gradient updates than concise passes.
   - **Fix**: Normalize policy loss properly per active token (Dr. GRPO / token-mean normalization), enforce a reasonable `beta` KL anchor (`~0.01–0.04`), and add format/repetition hygiene checks to the verifier.

</details>
