---
title: "32 — Evaluation, Benchmarks, and Contamination"
description: "How LLM teams measure genuine capability without fooling themselves: perplexity math, benchmark contamination audits, pass@k statistics, LLM-as-judge biases, slice evals, and confidence intervals."
section: "Evaluation"
tags: ["evaluation", "benchmarks", "contamination", "perplexity", "pass-at-k"]
---

# 32 — Evaluation, Benchmarks, and Contamination

💡 **In plain English**: A leaderboard number is meaningless until you freeze five things together: dataset, prompt template, decoding params, extraction regex, and scorer version. Change any single one of them and scores swing 3–12% with zero weight change. And beware of contamination — a leaked GSM8K in your pretraining crawl will make your model look brilliant while failing when you rename the apples to pears.

Every decision in building an LLM—choosing a tokenizer ([14 — Tokenization](/llm/14-tokenization)), mixing pretraining domains ([15 — Pretraining Data Pipelines](/llm/15-pretraining-data-pipelines)), tuning learning-rate schedules ([18 — Optimizers, Schedules, and Dynamics](/llm/18-optimizers-schedules-and-dynamics)), aligning preferences ([26 — Alignment: RLHF, DPO, and GRPO](/llm/26-alignment-rlhf-dpo-grpo)), or compressing weights to 4 bits ([30 — Quantization and Compression](/llm/30-quantization-and-compression))—is only as smart as the ruler you use to judge whether Checkpoint B actually beat Checkpoint A.

And in LLM engineering, **it is frighteningly easy to build a lying ruler**. Every month, teams celebrate a fine-tuned 8B model scoring 82% on a famous public reasoning benchmark, launch it to real users, and watch it fail basic arithmetic whenever a customer's invoice uses unfamiliar company names and fresh numbers. What went wrong? Sometimes the benchmark leaked into pretraining web scrapes or synthetic teacher traces; sometimes an automated LLM judge rewarded verbose, confident fluff over terse accuracy; sometimes a 0.8-point leaderboard bump was pure random-seed noise inside a ±3.5-point confidence interval. Mastering evaluation rigor is what keeps an LLM team from burning months of GPU compute chasing illusions.

::request-flow{steps="Frozen Contract/Overlap Audit/Locked Harness/Slice Report" actions="Audit,Execute,Disaggregate" notes="Freeze dataset version and prompt template alongside decoding parameters and scoring rules before testing any checkpoint.|Scan training and synthetic corpora for n-gram collisions and canary leakage while building perturbed counterfactual splits.|Run deterministic or multi-seed evaluations with position-swapped judges so measurement noise cannot masquerade as model progress.|Report confidence intervals and disaggregated domain slices rather than hiding regressions behind a single headline average."}
::

## Quick Thought Experiment

You are comparing two pretrained language models on the **exact same held-out 500-character English paragraph** (`500 UTF-8 bytes`):

- **Model A** uses an older **32,000-token vocabulary** that splits the paragraph into **100 tokens**. Its average negative log-likelihood (cross-entropy loss) across those 100 tokens is **`2.00 nats per token`**, giving a Perplexity of `exp(2.00) = 7.39`.
- **Model B** uses a modern **128,000-token vocabulary** that packs larger subwords, splitting the *exact same paragraph* into **75 tokens**. Its average negative log-likelihood across those 75 tokens is **`2.40 nats per token`**, giving a Perplexity of `exp(2.40) = 11.02`.

An intern declares: *"Model A's perplexity is 7.39 versus 11.02—Model A is clearly a much stronger language model!"* Before opening the solution, calculate the **total log-likelihood of the entire paragraph** under both models and decide who actually won.

<details>
<summary>Check your reasoning</summary>

**Model B actually won by a wide margin!** Here is the exact probability math:

By the chain rule of probability ([05 — Language Modeling and N-grams](/llm/05-language-modeling-and-ngrams)), the total negative log-likelihood (surprise) of generating the entire 500-byte paragraph is the **sum** of negative log-likelihoods across all its tokens:
- **Model A Total Paragraph NLL**: `100 tokens × 2.00 nats/token = 200.0 nats` (assigning probability `e^-200` to the exact paragraph).
- **Model B Total Paragraph NLL**: `75 tokens × 2.40 nats/token = 180.0 nats` (assigning probability `e^-180`—which is **`e^20 ≈ 485 million times higher probability`** to the exact same text!).

Why did Model B have a higher *per-token* perplexity (`11.02` vs `7.39`)? Because predicting one giant whole-word token from 128,000 choices in a single step is naturally harder per step than predicting three easy subword fragments (`"un"`, `"believ"`, `"able"`) where `"believ"` → `"able"` is nearly deterministic!

To compare models across different tokenizers fairly, Staff Researchers divide total nats by a **tokenizer-invariant denominator** (UTF-8 bytes) and convert nats to base-2 bits (`÷ ln(2) ≈ ÷ 0.6931`):
- **Model A Bits-Per-Byte (BPB)**: `200.0 / (500 × 0.6931) = 0.577 bits/byte`.
- **Model B Bits-Per-Byte (BPB)**: `180.0 / (500 × 0.6931) = 0.519 bits/byte` (lower is strictly better!).

**Golden Rule**: Token-level Perplexity is **strictly meaningless** across different tokenizers!

</details>

---

## 1. Perplexity, Bits-Per-Byte, and the Evaluation Contract

A benchmark score is never an intrinsic property of a weight file—it is the output of a **five-part evaluation contract**:
1. **Dataset & Exact Split** (including deduplication and document boundaries).
2. **Prompt & Chat Template** (zero-shot vs 5-shot, system framing, special role tokens from [24 — Supervised Fine-Tuning and Chat Templates](/llm/24-supervised-fine-tuning-and-chat-templates)).
3. **Decoding Protocol** (log-likelihood ranking vs greedy generation vs `temperature = 0.7`, stop strings, `max_tokens` from [28 — Decoding and Sampling](/llm/28-decoding-and-sampling)).
4. **Answer Extraction & Normalization** (regex extraction, case/punctuation stripping, LaTeX math equivalence).
5. **Scorer / Judge Version** (pinned unit-test container or pinned judge model checkpoint).

Change *any single item*—even adding a trailing space after `"Answer:"` in a few-shot prompt—and scores on standard benchmarks routinely swing by **3 to 12 percentage points** without changing a single model weight!

### Two Classic Perplexity Calculation Bugs

Even when comparing checkpoints that share the exact same tokenizer, two subtle averaging bugs frequently corrupt pretraining evaluations:
1. **Averaging Document Perplexities Instead of Token NLLs**: Suppose Document 1 (1,000 tokens) has mean NLL `1.50` (`ppl = 4.48`) and Document 2 (a tiny 10-token title) has mean NLL `4.00` (`ppl = 54.60`). If you average the two document perplexities (`(4.48 + 54.60) / 2 = 29.54`), a 10-token snippet dominates a 1,000-token article, and Jensen's inequality (`mean(exp(x)) > exp(mean(x))`) inflates the score! Always **sum token NLLs across the entire evaluation corpus, divide by total evaluated tokens, and exponentiate once at the very end**: `exp((1500 + 40) / 1010) = exp(1.525) = 4.60`.
2. **Confusing Low Perplexity with High Task Accuracy**: Pretraining NLL rewards assigning smooth probability mass to all plausible web continuations. After SFT and RLHF/DPO alignment, base-corpus perplexity almost always *rises slightly* (the "alignment tax" because probability distribution sharpens onto clean assistant style instead of noisy Reddit prose), while downstream instruction following and reasoning soar.

---

## 2. Data Contamination, N-Gram Audits, and Canary Strings

**Data contamination** occurs whenever evaluation items—or close paraphrases and solutions of them—appear anywhere inside pretraining crawls, mid-training domain mixes, or post-training SFT/preference datasets. Because modern pretraining corpora span 10–15 trillion tokens scraped from the public web, **every popular benchmark published more than six months ago has been copied into thousands of GitHub repos, blog tutorials, Hugging Face datasets, and forum discussions**.

Even worse is **second-order synthetic contamination**: suppose you dutifully filter GSM8K test questions out of your pretraining web crawl, and then during post-training ([27 — Distillation and Synthetic Data](/llm/27-distillation-and-synthetic-data)) you ask a giant frontier teacher model to *"generate 500,000 diverse grade-school math problems with step-by-step solutions."* Because the frontier teacher memorized public benchmarks years ago, it inadvertently regurgitates slightly reworded copies of test items directly into your student's SFT set!

### How Pros Detect and Prevent Contamination

| Audit / Defense Layer | How It Works | What Leakage It Catches | Blind Spot to Watch For |
|---|---|---|---|
| **Document-Level Dedup Before Splitting** | Clusters near-duplicate documents (MinHash LSH) *before* creating train/val/test splits | Same web page, thread, or repository appearing on both sides of a random split | Line-level or chunk-level splitting still leaks paragraph 2 of an article into test when paragraph 1 is in train |
| **Token N-Gram Overlap (`8-gram` / `13-gram`)** | Flags and removes any test item sharing an exact 8-to-13 token span (after punctuation/case normalization) with training data | Verbatim copies, quoted homework problems, and copy-pasted code docstrings | Misses translated items, variable-renamed code, and teacher-paraphrased synthetic math problems |
| **Embedding / Semantic Decontamination** | Retrieves nearest-neighbor training passages in dense embedding space for every test item and filters high-similarity hits | Paraphrased rewrites and synthetic teacher leakage that break exact 13-gram spans | Over-aggressive thresholds strip legitimate common domain concepts (e.g., standard sorting algorithms or physics formulas) |
| **Planted Canary Strings** | Embeds unique high-entropy UUID markers (e.g., `BENCHMARK-CANARY-9F3A-77C1`) inside private/public eval files and tests whether the model assigns anomalously low NLL to completing the canary | Proves definitively whether an archived eval file entered a training pipeline | Only detects raw file ingestion if scrapers failed to strip HTML comments or metadata headers |
| **Counterfactual / Dynamic Perturbation** | Re-evaluates checkpoints on fresh post-cutoff problems (LiveCodeBench) or perturbs numbers, variable names, and multiple-choice option order (`GSM-Symbolic`) | Separates genuine algorithmic reasoning from memorized pattern matching! | Requires careful automated verifiers so perturbed numbers remain mathematically well-posed |

Always check the **generalization gap**: if your checkpoint scores `84%` on original benchmark items and plunges to `56%` when Anna's 12 apples become David's 17 pears, your model memorized the benchmark rather than learning arithmetic.

---

## 3. How Today's Evaluation Methods Differ

Different stages of building an LLM require fundamentally different rulers. A multiple-choice log-probability check that works on a raw 100B-token base checkpoint will actively mislead you on a chain-of-thought reasoning model, and vice versa:

| Evaluation Method | How It Works | Compute / Cost Tradeoff | When Pros Use It Today | Failure Mode if Misused |
|---|---|---|---|---|
| **Bits-Per-Byte (BPB) / Held-Out NLL** | Sums negative log-likelihood over locked post-cutoff validation shards (`code`, `math`, `multilingual`, `prose`), normalized per UTF-8 byte | Very cheap, deterministic, smooth continuous signal even on tiny checkpoints | Pretraining architecture ablations, scaling-law fits ([20](/llm/20-scaling-laws-and-compute-budgets)), data-mix experiments | Blind to EOS bugs, chat template formatting, multi-step chain-of-thought, and safety refusals |
| **Log-Likelihood Multiple-Choice (Cloze)** | Appends each candidate (`" A"`, `" B"`, `" C"`, `" D"`) to the prompt and picks the option with highest log-probability (often length-normalized) | Fast (1 forward pass per choice, no multi-token decoding) | Checking early base pretrained models before they know how to format chat answers | **Train/serve mismatch**: chat users never score raw option logprobs—they generate free-form text! Sensitive to leading-space tokenization (`"A"` vs `" A"`) |
| **Generative Exact Match / Symbolic Equivalence** | Decodes a full reasoning trace until stop token, extracts the final boxed/tagged answer, and checks symbolic equality (`1/2 == 0.5`) | Moderate (requires full autoregressive decode) | Math (`GSM8K`, `MATH`), factual QA, structured extraction on SFT/RL models | Naive string Exact Match marks `"0.50"`, `"1/2"`, and `"50%"` wrong against gold `"0.5"`—always use domain-aware symbolic parsers |
| **Execution Verifiers & Unbiased `pass@k`** | Generates `n` candidate programs/proofs, executes them in a sandboxed test harness against hidden unit tests, and computes unbiased `pass@k` | Higher compute (`n` full rollouts + sandboxed CPU execution) | Coding, SQL, JSON schema adherence, formal tool calls, and RLVR ([26](/llm/26-alignment-rlhf-dpo-grpo)) | Weak unit tests pass buggy hardcoded solutions; comparing `pass@1` across different sampling temperatures skews scores |
| **Pairwise / Rubric LLM-as-Judge** | Prompts a strong frontier judge model with a strict rubric (and reference answer) to score open-ended completions or A/B pairs | Fast and scalable compared to human raters, but adds API/GPU judge cost | Open-ended instruction tone, summarization, creative writing, helpfulness iteration | Severe **verbosity, position, and self-preference biases**; weak judges fail to spot subtle math mistakes in fluent prose! |
| **Blind Human Arena & Domain Expert Audit** | Real users or paid specialists grade anonymized A/B side-by-side completions (fitted via Bradley-Terry Elo ratings) | Expensive and slow (days, not minutes) | Final launch gates, frontier blind leaderboards, and calibrating automated judges | Crowd raters reward confident formatting/markdown lists even when subtle domain facts (legal/medical) are dead wrong |

### Worked Math: Why Unbiased `pass@k` Uses Combinatorics

Suppose you evaluate a coding model on a tough programming problem at `temperature = 0.8`. If you simply generate `k = 5` samples once and check whether at least one passed (`1` or `0`), that binary flip has enormous random variance! Instead, standard harnesses generate `n` total samples per problem (say **`n = 10`**), count how many passed unit tests (say **`c = 2`**), and compute the exact probability that a random subset of `k` samples drawn without replacement contains *at least one* passing solution (`1 - P(all k fail)`):

- **For `pass@1`** (`n = 10, c = 2`): `1 - (8 / 10) = 0.200` (**20.0%** chance of solving on the first try).
- **For `pass@5`** (`n = 10, c = 2`): How many ways can 5 draws *all* land inside the `8` failing samples?
  - Draw 1 fails: `8 / 10`
  - Draw 2 fails: `7 / 9`
  - Draw 3 fails: `6 / 8`
  - Draw 4 fails: `5 / 7`
  - Draw 5 fails: `4 / 6`
  - Multiply them: `(8 × 7 × 6 × 5 × 4) / (10 × 9 × 8 × 7 × 6) = (5 × 4) / (10 × 9) = 20 / 90 = 0.222` (22.2% chance all 5 fail).
  - Therefore, **`pass@5 = 1 - 0.222 = 0.778` (77.8%)**!

Look at how jumping from `pass@1` to `pass@5` moved the score from **20.0% to 77.8%** on the *exact same model weights*! Never compare one paper's `pass@5` (or best-of-8) against another model's `pass@1`, and always record `n`, `k`, `temperature`, and `top_p`.

---

## 4. Taming LLM-as-Judge Biases

Using a frontier LLM to judge open-ended responses unlocks rapid daily iteration, yet raw uncalibrated LLM judges fail predictably in three measurable ways:

1. **Position Bias**: When presented with `"Response A"` followed by `"Response B"`, many judge models pick Slot A **58% to 65% of the time** even when you pass two *identical* answers or swap the models!
   - **Pro Fix**: Run **every single pair twice**—once as `(Candidate, Baseline)` and once swapped as `(Baseline, Candidate)`. Award a win *only* if the judge chooses the same model in both positions; if the judge picks Slot A both times, record an explicit **Tie** (and track your judge's position-flip rate as a health metric!).
2. **Verbosity & Formatting Bias**: Without explicit controls, LLM judges consistently prefer a 450-word bulleted response with bold headers and polite filler—even when paragraph 3 contains a factual error—over a crisp, 100% accurate 60-word answer. Teams accidentally "reward-hack" their own evals by fine-tuning models to ramble in Markdown lists!
   - **Pro Fix**: Supply a **verified reference answer + explicit factual checklist rubric** inside the judge prompt, instruct the judge to penalize unnecessary padding, and report **length-controlled win rates** (fitting a generalized linear model that controls for character/token length delta, just as modern Arena leaderboards do).
3. **Self-Preference & Criteria Drift**: Models disproportionately favor text matching their own stylistic distribution (or outputs distilled from themselves), and upgrading your judge API from `Judge-v1` to `Judge-v2` silently shifts baseline win rates by 5–10 points.
   - **Pro Fix**: Pin exact judge checkpoint weights/versions, use an ensemble or out-of-family judge, and continuously validate judge agreement (Cohen's kappa) against a locked **200–500 item human-expert calibration set**.

### Worked Walkthrough: How Position Swapping Exposes a Fake Judge Win

Watch how a candidate model (`Model X`, verbose 380-word answers) appears to crush a baseline (`Model Y`, concise 110-word answers) under a naive single-order LLM judge across four evaluation prompts—and what happens the instant you run **both A/B orders**:

| Prompt ID | Ground-Truth Human Audit | Pass 1: `(Slot A = X, Slot B = Y)` | Pass 2: `(Slot A = Y, Slot B = X)` | Consistent Position-Swapped Verdict |
|---|---|---|---|---|
| **Prompt 1** | `X` solved math; `Y` missed sign | Judge picks Slot A (**`X`**) | Judge picks Slot B (**`X`**) | **`X` Wins** (Genuine improvement) |
| **Prompt 2** | Both equally accurate | Judge picks Slot A (**`X`**) | Judge picks Slot A (**`Y`**) | **Tie** (Judge just favored Slot A!) |
| **Prompt 3** | Both equally accurate | Judge picks Slot A (**`X`**) | Judge picks Slot A (**`Y`**) | **Tie** (Judge just favored Slot A!) |
| **Prompt 4** | `Y` exact; `X` padded wrong step | Judge picks Slot B (**`Y`**) | Judge picks Slot A (**`Y`**) | **`Y` Wins** (Baseline actually better) |
| **Summary** | **True Score: `1 Win, 1 Loss, 2 Ties` (`50%`)** | **Naive Pass 1: `X` wins `3 / 4` (`75%`!)** | **Pass 2 alone: `X` wins `1 / 4` (`25%`)** | **Debiased Score: `50.0%` (No gain!)** |

In Pass 1 alone, `Model X` posted a celebration-worthy **`75%` win rate** purely because Slot-A position bias handed it every ambiguous tie! Swapping A/B immediately unmasked the `50%` tie—before wasting a production rollout on a model that costs 3.4x more tokens to run.

---

## 5. Slice Evals, Statistical Variance, and Never Tuning on Test

Suppose your overall product benchmark across 1,000 prompts rises from **75.0% to 77.2%** (`+2.2 points`) on a new checkpoint. Do you ship it? Not until you check **two essential tables**: disaggregated slices and statistical uncertainty!

### 1. Why Headline Averages Hide Catastrophic Slice Regressions

Look at what happened underneath that `+2.2` headline gain when broken out by pre-defined product slices:

| Pre-Defined Evaluation Slice | Item Count | Baseline Accuracy | Candidate Accuracy | Delta |
|---|---|---|---|---|
| **Short English General QA** | 750 (75%) | 78.0% (`585/750`) | 84.0% (`630/750`) | `+6.0%` |
| **Multilingual Customer Support** | 150 (15%) | 72.0% (`108/150`) | 70.0% (`105/150`) | `-2.0%` |
| **Long-Context Multi-Step JSON Tool Calls** | 100 (10%) | 57.0% (`57/100`) | **37.0% (`37/100`)** | **`-20.0%` (Blocker!)** |
| **Weighted Headline Average** | **1,000** | **75.0% (`750/1000`)** | **77.2% (`772/1000`)** | **`+2.2%` (Illusion!)** |

Because short English trivia made up 75% of the dataset, a +6% gain there completely camouflaged a **-20% production-breaking collapse** on long-context JSON tool calls! Always define unweighted slice gates (language, context length buckets `0–4k / 4k–16k / 16k–64k`, structured output, adversarial edge cases) *before* looking at model outputs.

### 2. Standard Error Math: Is Your +1.0% Gain Real or Coin-Flip Noise?

For a benchmark of `N` binary pass/fail questions with accuracy `p`, the standard error due to finite test-set size alone is `SE = sqrt(p × (1 - p) / N)`, and a 95% confidence interval spans roughly **`± 1.96 × SE`**:

- On a **164-question** coding benchmark (like classic HumanEval) at `p = 0.75`: `SE = sqrt(0.1875 / 164) = 3.38%` → **95% CI is `± 6.6 percentage points`**! A 2% bump is just 3 questions flipping!
- On a **500-question** math subset at `p = 0.75`: `SE = sqrt(0.1875 / 500) = 1.94%` → **95% CI is `± 3.8 percentage points`**.
- On a **5,000-question** suite at `p = 0.75`: `SE = sqrt(0.1875 / 5000) = 0.61%` → **95% CI is `± 1.2 percentage points`**.

When comparing two models evaluated on the *exact same* `N` items, use **paired bootstrap resampling** (or McNemar's test on discordant items—questions where Model A and Model B disagreed), which cancels shared item-difficulty variance and cuts noise substantially.

### Worked Intuition: Why Paired Item Comparison Matters So Much

Suppose **Baseline A** scores **`75.0%` (`300 / 400`)** and **Candidate B** scores **`77.5%` (`310 / 400`)** on the exact same 400-question suite—a `+2.5%` (`+10` question) improvement. If you treated the two scores as independent polls of different questions, overlapping `± 4.2%` error bars would look completely inconclusive! Instead, look at the **2×2 paired contingency table** of individual items under two very different scenarios:

| Paired Item Breakdown (`400` Questions) | Scenario 1: Surgical Capability Upgrade | Scenario 2: Noisy High-Churn Reshuffle |
|---|---|---|
| **Both A and B Passed** (Easy shared items) | `298` | `235` |
| **Both A and B Failed** (Hard shared items) | `90` | `85` |
| **B Passed, A Failed** (`Candidate Wins`) | **`12`** | **`75`** |
| **A Passed, B Failed** (`Candidate Regressions`) | **`2`** | **`65`** |
| **Net Score Delta (`Wins - Regressions`)** | `+10` (`77.5%` vs `75.0%`) | `+10` (`77.5%` vs `75.0%`) |
| **Statistical & Engineering Verdict** | **Statistically Significant (`p ≈ 0.013`)!** `12` wins vs only `2` regressions—clean forward progress | **Statistically Noise (`p ≈ 0.45`)!** `140` items churned (`75` vs `65` coin flip) plus heavy regression risk |

Both scenarios produced the exact same `75.0% → 77.5%` headline numbers, yet inspecting paired wins versus regressions tells a Staff Researcher immediately whether an ablation cleanly unlocked new capability or merely shuffled random answers! And above all: **never select hyperparameters, prompt wordings, or training epoch checkpoints using the test set**. The moment you run 15 checkpoints against `test` and cherry-pick the maximum (`best-of-15` selection bias), `test` has become an overfit validation set!

---

## 6. The Four-Tier Production Evaluation Pyramid

World-class pretraining and post-training labs do not run every evaluation on every commit—they structure evaluation as a four-tier funnel matching signal smoothness against compute cost:

| Tier | When It Runs | Core Metrics & Harnesses | Purpose & Gate Rule |
|---|---|---|---|
| **Tier 1: Continuous Loss & Signal** | Every 500–2,000 pretraining steps | Held-out post-cutoff **Bits-Per-Byte (BPB)** across 8 domain shards (`code`, `math`, `web`, `multilingual`) + high-signal cloze calibration | Smooth scaling-law tracking ([20](/llm/20-scaling-laws-and-compute-budgets)); catches divergence or bad data mixes early |
| **Tier 2: Automated Verifiers & Rubrics** | Daily SFT, LoRA, DPO/GRPO, and Quantization sweeps (Validation Split) | Sandboxed unit-test `pass@1` (`avg@16`), symbolic math verifiers, strict JSON/tool-schema checkers, position-swapped & length-controlled LLM judges | Fast post-training iteration; rejects any candidate that regresses critical format/slice floors |
| **Tier 3: Locked Test & Counterfactual Audit** | Once per frozen release candidate | **Locked private test set**, perturbed `Symbolic` generalization sets, n-gram + embedding decontamination report, and safety/hallucination vector ([33](/llm/33-hallucination-safety-and-robustness)) | Confirms gains generalize beyond memorized templates with paired 95% confidence intervals |
| **Tier 4: Blind Human Review & Shadow Canary** | Pre-launch sign-off & 1%→10%→100% production rollout | Domain-specialist blind side-by-side audit (`200–500` items) + live user thumbs-up/retry/abort/SLO goodput telemetry ([31](/llm/31-serving-slos-and-production-inference)) | Final ground-truth check on real user traffic distribution before full cutover |

---

## 💡 Tips & Tricks

- **Tokenizer Comparisons**: Whenever ablating vocabulary size (`32k` vs `128k` vs `256k`) or BPE regex splitting rules ([14 — Tokenization](/llm/14-tokenization)), evaluate **Bits-Per-Byte (BPB)** on raw UTF-8 text shards—never raw per-token perplexity.
- **Harness Reproducibility**: Commit a single version-controlled **Evaluation Manifest** recording dataset SHA256 hashes, chat template string, sampling config (`temperature`, `top_p`, `max_tokens`, stop tokens), extraction regexes, and dockerized checker versions so any historical checkpoint can be reproduced six months later within `0.1%`.
- **Base vs Instruct Scoring**: Evaluate base pretrained models with **few-shot prompts** (or cloze logprobs where appropriate), and evaluate SFT/aligned models with **their exact native chat template in generative mode**. Running a base prompt without chat headers on an instruct model—or running chat headers on a base model—easily drops scores by 20–40 points!
- **Variance Reduction**: For benchmarks with small `N` (`< 500` items) or stochastic chain-of-thought reasoning (`temperature > 0`), average across **`n = 8` to `32` rollouts per item** (`avg@16` alongside `pass@k`) to shrink sampling variance by `sqrt(n)` before making architecture calls.
- **Judge Calibration**: Before trusting any automated LLM-as-Judge rubric on a new domain, grade 200 stratified examples with two independent human domain specialists; if human-vs-judge agreement lags substantially behind human-vs-human agreement, rewrite the rubric with concrete anchor examples before running automated sweeps.
- **Canary Hygiene**: Inject unique canary UUID strings into all internal company benchmarks and verify zero hits across pretraining/SFT pipelines before every major training run.

---

## ⚠️ Edge Cases & Gotchas

- **Silent Reasoning Truncation (`max_tokens` Clipping)**: When comparing a concise SFT model against a long chain-of-thought RL model ([26 — Alignment: RLHF, DPO, and GRPO](/llm/26-alignment-rlhf-dpo-grpo)) using a legacy harness capped at `max_tokens = 512`, the reasoning model gets cut off mid-derivation before printing `\boxed{answer}` and scores `0%` on problems it actually knew how to solve! Always check the `finish_reason == length` truncation rate in your eval logs before interpreting accuracy.
- **Leading-Space Cloze Tokenization Trap**: In log-likelihood multiple-choice harnesses, evaluating `prompt + "A:"` + `" B"` versus `prompt + "A: "` + `"B"` tokenizes into completely different token IDs (`" B"` vs `"B"`), swinging MMLU-style accuracies by 5–15 points across BPE tokenizers. Inspect decoded token IDs at the prompt-continuation boundary!
- **Over-Aggressive String Normalization**: Stripping all non-alphanumeric punctuation during Exact Match normalization turns `"-42"` into `"42"`, `"3.5"` into `"35"`, and `"C++"` into `"c"`, awarding full credit to wrong signs and mangled decimals! Use typed parsers for math, numbers, JSON, and code rather than blind regex punctuation stripping.
- **Synthetic Teacher Leakage**: Filtering exact n-grams against public benchmarks will *not* catch synthetic SFT traces generated by a frontier model that already trained on those benchmarks. Always maintain at least one **truly private or post-cutoff dynamic test suite** that no external teacher model has ever seen.
- **Flaky Code Execution Sandboxes**: On `pass@k` coding benchmarks, CPU throttling under high parallel worker counts causes deterministic O(N log N) solutions to hit a 3-second timeout and fail randomly, creating phantom regressions across runs. Pin container CPU quotas and re-verify timed-out samples.
- **Epoch Peeking ("Validation Masquerading as Test")**: Evaluating a "held-out test set" every 500 training steps on WandB and publishing the step where test accuracy peaked biases small-benchmark scores upward by 1–3 percentage points purely from random walk maxima. Tune and pick checkpoints strictly on validation; touch locked test once per release candidate.

---

## 🧠 Quick Quiz

A post-training engineer presents results claiming their new 8B SFT model is ready to replace production:
- *"GSM8K math jumped **+8.5 points** (`79.5%` → `88.0%`)!"*
- *"On our 300-prompt internal assistant benchmark, GPT-Judge gave our new model a **69% pairwise win rate** over the current production model!"*

Before approving deployment, you inspect the commit diff and logs and uncover three facts:
1. The new SFT mix added 250,000 math traces generated by prompting an external frontier LLM with *"Write realistic grade-school word problems and solutions."* When tested on 400 brand-new perturbed word problems (`GSM-Symbolic` style with fresh names and numbers), the new model moves only **`+0.4 points`** (`76.1%` → `76.5%`).
2. In the pairwise judge script, the new candidate was always placed in **`Response A`** and the baseline in **`Response B`**, and the candidate's average answer length grew from **145 tokens to 410 tokens** with heavy Markdown bulleting.
3. Even on the 400 fresh math problems, the engineer claims `+0.4 points` proves *"at least a modest deterministic improvement."*

Break down the exact statistical and methodological flaw in all three claims, and state the rigorous evaluation protocol required before shipping.

<details>
<summary>Answer</summary>

1. **Second-Order Synthetic Contamination (`+8.5` on GSM8K vs `+0.4` on Perturbed Items)**:
   - Prompting an external frontier model (which had GSM8K in its own training history) caused it to regurgitate memorized and lightly paraphrased GSM8K test problems into the 250k synthetic SFT mix. Exact n-gram filters missed the paraphrases, so the `+8.5` jump measured **memorized template recall**, as proven by the collapse back to `+0.4` when names and numbers were perturbed!
2. **Compounded Position Bias + Verbosity Bias in the `69%` Judge Win Rate**:
   - Hardcoding the candidate into Slot A hands it an automatic ~8–15 point **position bias** advantage, and nearly tripling output length (`145 → 410 tokens` with Markdown lists) triggers strong **verbosity/style bias** in uncalibrated LLM judges—while simultaneously tripling production decode cost and latency!
3. **Statistical Insignificance of `+0.4 Points` on `N = 400` Items**:
   - At `p ≈ 0.76` across `N = 400` items, standard error is `sqrt(0.76 × 0.24 / 400) = 2.13%` (an unpaired 95% CI of `± 4.2 points`; even paired bootstrap easily spans `± 1.5–2.5 points`). A `+0.4` delta (`1.6` questions out of 400!) is indistinguishable from zero statistical noise.
4. **Required Protocol Before Shipping**:
   - Re-run the pairwise judge with **mandatory A/B position swapping** (requiring consistent wins across both orders), **reference-backed factual rubrics**, **length-controlled win rate regression**, and audit a **100-item blind human slice** + latency/token-cost impact (`410 vs 145 tokens`). Run semantic decontamination against public math sets and verify non-regression across all disaggregated product slices (JSON tool calls, refusals, long context).

</details>

---

## Where This Fits Next

### Key Takeaways to Carry Forward

- **Freeze the five-part evaluation contract**: dataset split, template, decoding protocol, extraction normalization, and verifier/judge version must remain locked across comparisons.
- **Compare across tokenizers with Bits-Per-Byte (BPB)**, never raw per-token perplexity, and always sum token NLLs before exponentiating rather than averaging per-document perplexities.
- **Assume public benchmarks are contaminated until proven otherwise**: pair n-gram and semantic decontamination with **counterfactual/perturbed generalization sets** to catch second-order synthetic teacher leakage.
- **Debias automated judges**: run mandatory A/B position swapping, supply reference answers + factual rubrics, control for output token length bloat, and anchor against a human-graded slice.
- **Disaggregate slices and check paired variance**: report domain/length/format slice tables alongside paired bootstrap confidence intervals, and never pick checkpoints on the locked test set.

Clean benchmarks prove what your model *can* solve on average—yet in high-stakes production, one fabricated citation, one over-refused developer workflow, or one indirect prompt injection can undo a 90% benchmark score. Continue to [33 — Hallucination, Safety, and Robustness](/llm/33-hallucination-safety-and-robustness) to engineer trustworthy runtime behavior.
