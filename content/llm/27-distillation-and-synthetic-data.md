---
title: "27 — Distillation and Synthetic Data"
description: "How frontier skills transfer to fast smaller models: logit vs sequence-level distillation, temperature dark knowledge, verifiable synthetic pipelines, rejection sampling, MinHash near-dedup, and benchmark decontamination."
section: "Post-Training"
tags: ["distillation", "synthetic-data", "rejection-sampling", "dedup", "decontamination"]
---

# 27 — Distillation and Synthetic Data

💡 **In plain English**: You have a 70B teacher and want a 7B student. Two paths: (1) white-box logit KD (shared tokenizer) — the student mimics the full teacher probability distribution every token; (2) black-box sequence distillation — you prompt the teacher, verify its answers, and SFT the student on passing traces (plus GRPO for on-policy refinement). The trap: unverified synthetic data amplifies hallucinations, so every pipeline needs a verifier + MinHash near-dedup + benchmark decontamination.

Where does distillation sit in the journey of building an LLM? Suppose your team just trained or licensed a massive 70B—or 600B Mixture-of-Experts—reasoning model that nails complex SQL generation, multi-step math, and tool orchestration. There is just one problem: serving that giant model to 50,000 concurrent users blows past your latency budget (`>80 ms` per token) and costs 12x more per million tokens than your product unit economics allow. What you actually want in production is a nimble **7B or 8B student model** that fits on a single GPU in FP8, replies in sub-200ms, and retains 92%+ of the 70B model's accuracy on your target tasks.

Training a 7B model from scratch on raw noisy web scrapes will never close that gap. Instead, modern post-training and mid-training pipelines rely on **Knowledge Distillation and Verified Synthetic Data**: using a strong **Teacher** model (plus deterministic verifiers) to teach a compact **Student** model how to reason, format, and solve problems far above what its parameter count would ordinarily discover on its own.

A Staff Post-Training Lead knows the razor's edge of synthetic data: **distillation transfers both genius and systematic blind spots**. Without strict verification gates, near-deduplication, and benchmark decontamination, synthetic pipelines rapidly create "benchmark-mirage" models that score 90% on leaked test sets, repeat the teacher's favorite three transitional phrases in every paragraph, and collapse into brittle errors in production.

::request-flow{steps="Diverse Seed Prompts/Teacher Rollouts or Logits/Verifier & Dedup Gate/Student SFT or KD" actions="Synthesize,Filter,Distill" notes="Curate real-world edge cases and stratified task taxonomies while strictly locking all evaluation sets away.|Sample multiple candidate reasoning traces or soft token probability distributions from the frontier teacher.|Keep only completions that pass deterministic checkers, strip MinHash near-duplicates, and scrub benchmark n-gram leaks.|Train the compact student via soft-logit KL matching or verified sequence SFT, optionally followed by GRPO."}
::

## Quick Thought Experiment

Suppose a 70B Teacher and an 8B Student share the exact same vocabulary. Looking at the context *"The capital of France is"*, the Teacher outputs raw logits across three candidate tokens:
- `" Paris"` = `+6.0`
- `" Lyon"` = `+3.0`
- `" banana"` = `-3.0`

At standard temperature `T = 1.0`, `" Paris"` captures **`95.2%`** of the probability, `" Lyon"` gets **`4.7%`**, and `" banana"` gets **`0.01%`**. If we train the Student with standard cross-entropy on the hard one-hot label `[1, 0, 0]`, `" Lyon"` and `" banana"` are both treated identically as `0`.

What happens to those three probabilities if we soften both the Teacher and Student logits by dividing by **Temperature `T = 3.0`** before computing KL divergence—and why does the distillation formula multiply the resulting KL loss by **`T²` (`9.0`)**?

<details>
<summary>Check your reasoning</summary>

Dividing the logits `[+6.0, +3.0, -3.0]` by `T = 3.0` yields `[+2.0, +1.0, -1.0]`. Passing those through softmax produces:
- `" Paris"`: **`66.5%`** (`e^2.0 / 11.11`)
- `" Lyon"`: **`24.5%`** (`e^1.0 / 11.11`)
- `" banana"`: **`3.3%`** (`e^-1.0 / 11.11`, assuming a tiny 3-token slice; in a 128k vocabulary `" banana"` remains orders of magnitude below `" Lyon"`!)

Now the Student sees **dark knowledge**: the rich structural geometry encoded in the Teacher's runner-up probabilities (`" Lyon"` is a French city and 7.4x more plausible than `" banana"`, even though `" Paris"` is the right answer).

Why multiply the KL loss by **`T²` (`9.0`)**? Because dividing logits by `T` inside softmax scales the backpropagated gradients with respect to the student's logits by approximately `1 / T²`. If you forget the `T²` multiplier when combining soft distillation loss with standard `T = 1` hard-label cross-entropy loss, increasing `T` to `3.0` shrinks the teacher gradients by **9x**, silently turning off distillation!

</details>

---

## 1. White-Box Logit Distillation vs Black-Box Sequence Distillation

Distillation comes in two distinct architectural families depending on whether you have direct internal tensor access—and matching tokenizers—for the Teacher model.

### White-Box (Logit & Hidden-State) Distillation

When you own the weights of both a 70B Teacher and an 8B Student **from the same model family** (meaning they share the exact same 128,256-token BPE tokenizer from [14 — Tokenization](/llm/14-tokenization)), you can feed the same token sequence through both models and train the Student's output probability distribution `P_S` to match the Teacher's full distribution `P_T` at every single token position.

Why is matching distributions per token so much richer than training on one sampled word?
- In standard SFT ([24 — Supervised Fine-Tuning and Chat Templates](/llm/24-supervised-fine-tuning-and-chat-templates)), each token position gives the Student **1 integer ID** (`~17 bits` of information out of a 128k vocabulary).
- In logit distillation, each token position gives the Student a calibrated ranking over **thousands of plausible synonyms, formatting tokens, and continuations**—acting as a dense regularizer that prevents small 1B–8B students from becoming overconfident on rare phrasings.

However, white-box logit distillation has two steep engineering costs:
1. **Live Teacher Compute or Massive Disk Cache**: Either the 70B Teacher sits in GPU memory running forward passes alongside the 8B Student, or you pre-save top-`k` (`k = 64` or `128`) teacher logits per token to disk (storing all 128,256 BF16 logits for 10 billion tokens would require **2.56 Petabytes** of storage, whereas storing top-64 quantized log-probs takes ~1.3 TB!).
2. **Forward vs Reverse KL Direction**: Classic **Forward KL** (`KL(Teacher || Student)`) is *mode-covering*: wherever the Teacher assigns non-zero probability, the Student is heavily penalized if it assigns zero. If a small 3B Student lacks the capacity to cover all modes of a 70B Teacher, Forward KL can smear the Student's mass between modes into bland average text. Modern on-policy logit distillation (such as MiniLLM / GKD) often uses **Reverse KL** (`KL(Student || Teacher)`) or mixed JSD on *Student-generated rollouts* so the Student locks cleanly onto high-quality modes the Teacher endorses without hallucinating in the gaps.

### Black-Box (Sequence-Level) Distillation

What if your Teacher is a 671B MoE with a completely different tokenizer, or an external frontier model accessible only via text completions? Logit matching is mathematically impossible when Teacher token ID `4091` is `" def"` and Student token ID `4091` is `"ation"`.

Instead, we use **Sequence-Level Distillation**: prompt the Teacher to generate complete text trajectories (including explicit `<think>...</think>` reasoning traces if building a reasoning student), filter them ruthlessly, retokenize the clean text with the Student's tokenizer, and train the Student via SFT—often followed by GRPO from [26 — Alignment: RLHF, DPO, and GRPO](/llm/26-alignment-rlhf-dpo-grpo). Astonishingly, distilling 100,000 to 800,000 verified long chain-of-thought traces from a frontier reasoning teacher can lift an 8B student's math and coding accuracy by **25 to 40 percentage points**, far outperforming running direct RL from scratch on the tiny 8B base model alone!

---

## 2. Rejection Sampling & The Verified Synthetic Data Pipeline

Naive synthetic data—asking a teacher *"Generate 100,000 customer support Q&A pairs"* in a loop and dumping every output straight into SFT—is one of the fastest ways to ruin a language model. Left unconstrained, an LLM generating synthetic prompts produces repetitive clichés (*"Write a Python function to check a palindrome"* 4,000 times) and confidently embeds subtle bugs into 15%–30% of complex answers.

A production synthetic data pipeline operates like a refinery with five mandatory stages:

### Stage 1: Real-World Seed Grounding & Persona/Complexity Stratification
Never ask a teacher to invent prompts out of thin air (`"Give me a coding problem"`). Ground every synthetic prompt in a **distinct real-world seed**: an anonymized production user query structure, a specific documentation snippet, an AST pattern from real open-source code, or a fine-grained taxonomy tuple (`Domain: PostgreSQL Window Functions` × `Difficulty: Edge-case NULL handling` × `User Style: Terse debugging paste`).

### Stage 2: Multi-Sample Generation & Rejection Sampling (`Best-of-N`)
For hard reasoning, coding, or math prompts, even a 70B Teacher might only have a `35%` single-shot (`pass@1`) success rate. If you take `N = 1` sample per prompt, **65% of your hard training data is wrong!**

Instead, use **Rejection Sampling**: draw `N = 8` or `N = 16` diverse completions at moderate temperature (`T = 0.7–0.8`, covered in [28 — Decoding and Sampling](/llm/28-decoding-and-sampling)) and pass every candidate through a **deterministic verifier** (unit tests, SQL execution on toy schemas, compiler checks, exact symbolic answers). Let's trace the economics of adaptive rejection sampling across 10,000 hard coding seeds:

| Sampling Tier | Prompts Entering Tier | Teacher Rollouts (`N`) | Total Rollouts Generated | Prompts Passing Unit Tests | Why Adaptive Budgeting Wins |
|---|---|---|---|---|---|
| **Tier 1 (Fast Check)** | `10,000` | `N = 2` | `20,000` | `5,200` (`52%` solved cheaply) | Easy/medium prompts finish immediately without wasting `N = 16`. |
| **Tier 2 (Retry Hard)** | `4,800` remaining | `N = 14` extra | `67,200` | `2,900` (`29%` newly solved!) | Concentrates compute strictly on hard frontier problems. |
| **Discarded (Unsolved)** | `1,900` remaining | `0` | `0` | **`0` (Dropped completely)** | Never pollute Student SFT with "least-bad" failing code! |
| **Pipeline Total** | `10,000` seeds | Avg `8.7` / seed | **`87,200` rollouts** | **`8,100` verified gold traces** | `100%` of kept training traces pass executable tests at half the cost of flat `N = 16`. |

Bonus: on prompts where `3` rollouts passed and `5` failed, you automatically get **on-distribution chosen/rejected pairs** for DPO (pairing a passing trace against a near-miss failing trace) at zero extra generation cost!

### Stage 3: Rubrics & Execution-Free Filtering for Non-Verifiable Domains
What if your target task is *not* math or SQL, such as clinical summarization, legal contract drafting, or creative dialogue where no deterministic unit-test compiler exists?

Naive teams ask a single LLM Judge: *"Rate this answer from 1 to 10, and keep 9s and 10s."* That fails rapidly because LLM judges exhibit **score compression** (giving `8` or `9` to 85% of fluent-sounding answers even when a critical constraint was dropped) and **verbosity bias**. Instead, pros decompose subjective evaluation into **atomic binary checklist verifiers**:
1. Extract explicit prompt constraints during seed creation (e.g., *"Must cite section numbers"*, *"Must stay under 150 words"*, *"Must not invent dates absent from the source snippet"*).
2. Run deterministic rule checks first (word count, required headers, forbidden AI-cliché phrases, citation substring presence in the source document).
3. Ask an independent judge model (ideally from a *different* model family than the Teacher) a series of narrow **Yes/No factual entailment questions** per claim rather than one vague holistic score, keeping only candidates that score `100%` across every binary gate.

---

## 3. Near-Deduplication (MinHash) & Benchmark Decontamination

Even verified teacher traces carry two silent poisons: **template amplification** and **benchmark contamination**.

### Why Exact Hashing Fails (and How MinHash Works)

Suppose your synthetic pipeline generates two explanations:
- **Trace A**: `"To rotate your API key safely, open Settings -> Developer Tokens and click Regenerate."`
- **Trace B**: `"To rotate your API key safely, open Settings -> Developer Tokens, then click Regenerate!"`

Their SHA-256 hashes are completely different, yet they are **93% identical text**. If 20,000 near-duplicate paraphrases enter SFT, your student memorizes rigid phrasings and loses generalization.

Comparing all pairs across `1,000,000` synthetic rows directly would require `500 billion` string comparisons (`N × (N - 1) / 2`). **MinHash with Locality-Sensitive Hashing (LSH)** reduces that quadratic wall to near-linear time. Let's trace character/word **shingles** and **Jaccard similarity** on two short normalized strings using word 2-grams (bigrams):
- **Prompt 1**: `"sort list in place"` -> Bigram set `A` = `{("sort","list"), ("list","in"), ("in","place")}` (`3` shingles)
- **Prompt 2**: `"sort list in reverse"` -> Bigram set `B` = `{("sort","list"), ("list","in"), ("in","reverse")}` (`3` shingles)
- **Intersection (`A ∩ B`)**: `2` shared shingles (`("sort","list")`, `("list","in")`)
- **Union (`A ∪ B`)**: `4` total unique shingles
- **Jaccard Similarity**: `2 / 4 = 0.50`

In production, we extract 5-word or 13-character shingles, apply `128` independent hash permutations, and record the minimum hash integer for each permutation (a tiny `128-integer` **MinHash signature** per document). Because the probability that two documents share the exact same minimum hash equals their true Jaccard similarity, grouping those `128` hashes into `16` LSH bands of `8` hashes lets us bucket near-duplicates (`Jaccard >= 0.80`) instantly, often paired with dense embedding cosine similarity (`>= 0.92`) to catch semantic clones that share zero exact words.

### Strict Decontamination Against Evaluations

Frontier teachers were pretrained on virtually the entire public internet—which unfortunately includes GSM8K, HumanEval, MMLU, and popular LeetCode problems. When you ask a teacher to synthesize "challenging math word problems" or expand seed topics, it regularly **regurgitates memorized benchmark items** from its weights, sometimes with character names changed (*"Janet's ducks lay 16 eggs per day..."* becomes *"Sarah's hens lay 16 eggs per day..."*).

Before training any student checkpoint, run **multi-layer decontamination** against *every* public benchmark and private regression suite you report (detailed in [32 — Evaluation, Benchmarks, and Contamination](/llm/32-evaluation-benchmarks-and-contamination)):
1. **Normalized 13-gram & 8-gram overlap** on both prompts *and* synthetic completions (catching regurgitated gold solutions!).
2. **Embedding semantic similarity search** (`cosine > 0.85`) between every eval question and every synthetic training prompt to catch paraphrased benchmark leaks.

Let's walk through a concrete three-case decontamination check against a held-out benchmark question (*"A store discounts a $120 jacket by 25%, then adds 8% sales tax. What is the final price?"*, gold answer `$97.20`):

| Candidate Synthetic Row | Exact String / Hash Match | 13-gram Substring Overlap | Dense Embedding Cosine + Gold Answer Check | Decontamination Gate Verdict |
|---|---|---|---|---|
| **Row 1**: Exact copy scraped by teacher | Caught (`100%`) | Caught (`100%`) | Caught (`1.00`) | **DROP** (Direct benchmark memorization). |
| **Row 2**: *"Suppose a boutique marks down a $120 coat by 25% before charging 8% sales tax. Compute the total."* | **Misses!** (`0%`) | **Misses!** (`longest run = 4 words`) | **Caught!** (`cosine = 0.94` + identical numbers `120, 25%, 8%, 97.20`) | **DROP** (Paraphrased benchmark leak that inflates evals!). |
| **Row 3**: *"A SaaS invoice for $400 applies a 15% annual discount and 5% VAT. Find the net bill."* | Clear (`0%`) | Clear (`0%`) | Clear (`cosine = 0.71`, distinct numbers & domain) | **KEEP** (Legitimate general skill transfer). |

Without the third column (semantic similarity + numerical/answer-span matching), Row 2 slips straight into SFT and turns your benchmark report into fiction!

---

## 4. How Distillation & Synthetic Methods Compare Today

| Method | What Transfers to Student | Teacher Access Needed | Compute & Storage Cost | Best Use Case Today | Primary Failure Mode |
|---|---|---|---|---|---|
| **Offline Sequence SFT** | Hard token IDs of teacher text / `<think>` traces. | Black-box text API or open weights (any tokenizer). | **Low**: Generate once, standard packed SFT loop. | Transferring reasoning traces, domain skills, or JSON tool use across model families. | Student copies teacher hallucinations or collapses on overly long traces beyond its capacity. |
| **Rejection-Sampled SFT (RFT)** | Only verified passing teacher (or self) traces (`Best-of-N`). | Any teacher + deterministic verifier / judge. | **Medium**: `4x–16x` inference rollouts during synthesis. | Code, math, SQL, schema extraction, and multi-step agent trajectories. | Weak verifier gets hacked; discarding all hard prompts skews distribution toward easy tasks. |
| **White-Box Forward Logit KD** | Full soft probability distribution `softmax(z_T / T)` per token. | Same tokenizer + white-box teacher logits. | **High**: Live 70B forward pass or TB-scale top-`k` logit cache. | Shrinking a 70B base/instruct model into a 1B–8B sibling model of the exact same family. | Mode-averaging blur when capacity gap is huge (`70B -> 0.5B`). |
| **On-Policy Reverse KD (GKD)** | Teacher scores *Student's own sampled rollouts* per token. | Same tokenizer + online live teacher scoring. | **Highest**: Online student generation + teacher forward passes. | Fixing train/serve exposure bias in ultra-compact deployed chat students (`1B–4B`). | Slow training throughput if student rollout batching is not pipelined. |
| **Unverified Self-Training** | Model trains directly on its own raw unverified outputs. | None (self-loop). | Low per round. | **Avoid in production** without an external ground-truth verifier! | **Model Collapse**: tail diversity vanishes, errors compound exponentially each generation. |

---

## 5. The Capacity Gap & Preventing Model Collapse

Two subtle traps routinely surprise teams scaling synthetic data from 10,000 rows to 5,000,000 rows:

### 1. The Reasoning Capacity Gap
Suppose a 671B Teacher solves a subtle dynamic programming problem using an meandering 9,000-token exploratory chain-of-thought that tries three dead-end approaches before pivoting cleanly at token 7,400. When you force a **1.5B or 3B Student** to imitate raw 9,000-token exploratory traces via SFT, the small student often suffers **attention dilution**: its smaller KV representation capacity cannot track subtle invariants across 7,000 tokens of dead ends, causing it to learn *aimless wandering loops* instead of crisp solutions!

**How pros handle the capacity gap**:
- For tiny students (`1B–4B`), filter or rewrite verified teacher traces toward **concise, clean reasoning paths** (`500–2,500 tokens`), or use an intermediate **14B/32B Teaching Assistant** model between a 600B frontier model and a 1.5B edge model.
- Pair SFT distillation (cold-start format & reasoning style) with a short **on-policy GRPO phase** so the student adapts its chain-of-thought length to *its own* representational strengths.

### 2. Model Collapse & Stilted "AI-ese" Drift
Pure synthetic outputs have lower lexical entropy than real human writing. If 100% of your SFT corpus comes from one teacher at `T = 0.6`, every completion starts converging on identical discourse markers (*"Let's dive in"*, *"Crucially"*, *"Here's a breakdown"*), uniform bullet counts, and narrow syntactic structures. Worse, feeding Generation 1's unverified synthetic outputs as training data for Generation 2 recursively shears off the tails of the probability distribution—a phenomenon called **Model Collapse**.

Always anchor synthetic mixes with **15%–30% high-quality human-authored or organic pretraining/instruction replay data**, vary teacher temperatures and persona constraints during synthesis, and audit student vs. teacher error correlation on fresh real-world user logs.

---

## 6. Sizing a Real Distillation Run: Cost vs Serving Payback

Why do engineering teams happily spend `$5,000` to `$25,000` synthesizing teacher tokens before training a small model? Let's run the exact production breakeven math comparing **serving a 70B Teacher directly** versus **distilling into an 8B Student**:

| Metric | Direct 70B Teacher Serving | Distilled 8B Student Pipeline | Operational Difference |
|---|---|---|---|
| **One-Time Synthesis Cost** | `$0` | `200k` seeds × `5` rollouts × `1,000` tok = **`1.0B` teacher tokens** (`~$600–$1,500` on self-hosted/batch GPUs) | Paid once upfront. |
| **One-Time Student SFT + GRPO** | `$0` | ~`160` H100 GPU-hours (`~$400`) on `150k` verified traces | Paid once upfront (`~$1,500` total build). |
| **Weights + FP8 KV Footprint** | `~70 GB` in FP8 (Requires `TP = 2` or tight single 80GB GPU with tiny KV batch) | **`~8.5 GB` in FP8** (`>65 GB` free HBM for huge concurrent KV batches on 1 GPU!) | **8x smaller weight footprint**. |
| **Sustained Throughput / H100** | `~450` output tok/s | **`~3,800` output tok/s** (`8.4x` more tokens/sec per GPU!) | **88% drop in ongoing GPU fleet cost!** |
| **Traffic Breakeven Point** | Cheaper below `~400M` total served tokens | **Pays back entire build cost in `<3 days`** at `200M` tokens/day (`~2,300 tok/s` fleet traffic)! | Permanent latency (`2.5x` faster ITL) + cost win. |

That table explains modern industry architecture in one glance: frontier `70B–670B` models act primarily as **reasoning routers, low-volume complex solvers, and offline synthetic data factories**, while distilled `3B–14B` specialist students serve 90%+ of high-volume production traffic!

---

## 💡 Tips & Tricks

- **Provenance Metadata on Every Row**: Never store raw `{prompt, completion}` JSONL rows without lineage. Record `teacher_model_id`, `sampler_temperature`, `seed_source`, `verifier_version`, and `pass_score` on every record so when you discover a flawed verifier regex two weeks later, you can surgically drop affected slices in seconds instead of regenerating millions of tokens.
- **Template Retargeting Hygiene**: Never leave the Teacher's special chat markers (e.g., `<|im_start|>`) or system date headers embedded inside text destined for a Student trained with a different template (`<|start_header_id|>`). Parse clean structured `{role, content, reasoning}` fields first, then render fresh tokens through the Student's exact chat template.
- **Top-K Logit Caching for White-Box KD**: When running offline logit distillation across shared tokenizers, you do not need all `128,256` logits per token. Caching the **top 64 to 128 token IDs and quantized FP16 log-probs** captures `>99.9%` of probability mass even at `T = 2.0`, cutting disk bandwidth by **1,000x**.
- **Separate Prompt Dedup from Completion Dedup**: Run near-deduplication on **prompts** first (`Jaccard < 0.80`) to prevent 500 rewordings of the same question. Do *not* blindly drop rows just because two distinct classification prompts happened to share the valid short completion `"True"` or `"SELECT COUNT(*) FROM users;"`.
- **Two-Stage Reasoning Distillation (SFT Cold-Start -> GRPO)**: The modern gold standard for compact reasoning models (`4B–14B`) is **not** SFT alone: distill `50k–300k` verified teacher reasoning traces via SFT first so the student masters reasoning structure, then run GRPO with verifiable rewards so the student learns to self-correct *its own* on-policy errors.
- **Audit Shared Blind Spots**: Evaluate both Teacher and Student on a fresh human-curated failure set. Where the Teacher scores `0%`, pure distillation caps the Student near `0%` too—those exact slices tell you where you must invest in human annotations or tool-grounded verification!
- **Dynamic Prompt Evolutionary Scaling (Evol-Instruct Style)**: When real-world seed prompts are too simple, run controlled difficulty mutations—adding one explicit edge-case constraint, switching input formats, or requiring multi-hop joins—and keep **only** mutated prompts that pass a solvability sanity check so impossible contradictory prompts never enter generation.

---

## ⚠️ Edge Cases & Gotchas

- **Teacher Safety Over-Refusal Poisoning**: Suppose your internal enterprise Student needs to classify cybersecurity log payloads or medical triage notes, and your cautious API Teacher refuses `12%` of those prompts (*"I cannot assist with analyzing exploit payloads..."*). If you forget to filter out Teacher refusal patterns before SFT, you literally train your specialized enterprise Student to refuse its core job! Filter refusal phrases explicitly on benign task slices.
- **Tokenizer Whitespace & Boundary Skew**: When distilling sequence text from Teacher A into Student B with a different BPE vocabulary, subtle artifacts like trailing spaces before code blocks or Unicode normalization (`NFC` vs `NFD`) can tokenize into unnatural fragmented token IDs in the Student. Always normalize Unicode consistently and inspect round-trip detokenized samples in the Student's vocabulary.
- **KL Argument Order Bug**: KL divergence is asymmetric (`KL(P || Q) != KL(Q || P)`). In virtually every deep learning framework, the built-in KL function expects student **log-probabilities** first and teacher **probabilities** second to compute `KL(Teacher || Student)`. Swapping them or passing raw logits instead of log-probabilities produces silent garbage gradients or negative numbers without throwing a runtime shape error!
- **MinHash Shingle Failure on Short Strings**: Computing 5-word shingles on a 3-word prompt (`"Fix SQL query"`) yields an **empty shingle set**, causing naive Jaccard scripts to either divide by zero or treat every 3-word prompt on earth as `100%` identical! Fall back to character 3-grams or exact normalized match below a minimum token length threshold (`<10 words`).
- **LLM-as-a-Judge Self-Preference Bias**: If you lack a deterministic code/math verifier and use the *same* Teacher model family as an LLM Judge (`score 1–5`) for rejection sampling, teachers systematically award higher scores to their own verbose style and miss their own factual blind spots. Cross-check with a different model family or rubric-specific atomic factual checks.
- **License & Terms-of-Service Contamination**: Technical quality is not legal clearance. Many proprietary frontier APIs prohibit using their outputs to train competing foundation models, while certain open-weight teachers carry non-commercial or viral naming clauses (e.g., Llama, Qwen, DeepSeek, or Gemma license terms). Track synthetic provenance strictly by license bucket before mixing corpora.
- **Reward-Hacked Best-of-N Scorers**: When rejection sampling relies on a learned neural Reward Model instead of an exact compiler or symbolic verifier, raising `N` from `4` to `64` often **lowers** true dataset quality! At `N = 64`, you start picking rare extreme tail rollouts that discovered an adversarial blind spot in the Reward Model (such as confident fake citations or excessive bullet lists). Cap neural-RM Best-of-`N` around `N = 4–8`, reserving high `N = 16–64` strictly for deterministic code/math verifiers.

---

## 🧠 Quick Quiz

Your team builds an **8B SQL Assistant** by taking 5,000 real customer schema questions, asking a 70B Teacher to generate `200,000` synthetic variations and SQL queries (`40` expansions per seed without execution checks or near-dedup), and running 3 epochs of full SFT.

Before launch, the benchmark dashboard looks phenomenal:
- Public **Spider / BIRD SQL benchmark**: jumped from `61%` to **`86%`**!
- Validation SFT loss: dropped smoothly to **`0.18`**.

Yet in a 200-query shadow test on live production databases, your new 8B model scores **`49%`**—*worse* than the 61% starting checkpoint—and fails 30% of queries by calling a non-existent `DATE_TRUNC_ISO()` function with rock-solid confidence (`99.8%` token probability). **Explain all three symptoms: why did validation loss hit `0.18`, why did public benchmarks jump to `86%`, and why did `DATE_TRUNC_ISO()` take over live traffic?**

<details>
<summary>Answer</summary>

1. **Why Validation Loss Hit `0.18` (Template Amplification & Train/Val Leakage)**: Generating `40` un-deduplicated synthetic variations from only `5,000` seeds created massive near-duplicate clusters. Splitting `200,000` rows randomly into train/val placed near-identical paraphrases of the same 5,000 seeds into both splits, and running 3 full SFT epochs over narrow synthetic diversity memorized the teacher's exact phrasing (`loss 0.18` = severe overfitting).
2. **Why Public Spider / BIRD Jumped to `86%` (Teacher Benchmark Contamination)**: The 70B Teacher had memorized public SQL benchmarks during its own web pretraining. Asking it to freely synthesize "realistic SQL schema problems" caused it to regurgitate Spider/BIRD schemas and query patterns into the 200k synthetic training set without a 13-gram + embedding decontamination gate!
3. **Why `DATE_TRUNC_ISO()` Broke Live Production (Unverified Hallucination Amplification)**: Because there was **no SQL execution verifier** (rejection sampling against an actual database engine), a systematic teacher hallucination (`DATE_TRUNC_ISO()`) survived across thousands of expanded date-filtering rows. Three epochs of full SFT burned that hallucinated function into the 8B student with `99.8%` token confidence while overwriting general SQL knowledge (catastrophic forgetting).
   - **Fix**: Split validation *by seed/database schema* before expansion, execute every candidate SQL query against an isolated database sandbox (keeping only valid executable queries), apply MinHash + embedding deduplication, scrub public benchmark overlaps, and blend 15% general replay data.

</details>
