---
title: "28 — Decoding and Sampling"
description: "How raw transformer logits turn into coherent language: greedy vs beam search failures, temperature math, top-k, top-p (nucleus), min-p, repetition penalties, stop strings vs EOS, structured grammar masks, and reproducibility."
section: "Inference"
tags: ["decoding", "sampling", "temperature", "top-p", "min-p", "beam-search"]
---

# 28 — Decoding and Sampling

💡 **In plain English**: A trained model gives you 128,256 raw scores, not an answer. Decoding is the decision engine that turns scores into tokens. Five knobs matter: temperature (flatten/sharpen), top-p or min-p (cut the weird tail), repetition penalties (stop loops), grammar masks (guarantee valid JSON), and stop strings vs EOS (terminate cleanly). The difference between greedy (pick argmax every step) and sampled (draw from the distribution) is usually whether you want exploration or determinism.

Where does decoding sit in the journey of building an LLM? Once pretraining ([16 — GPT from Scratch](/llm/16-gpt-from-scratch)), supervised fine-tuning ([24 — Supervised Fine-Tuning and Chat Templates](/llm/24-supervised-fine-tuning-and-chat-templates)), and alignment ([26 — Alignment: RLHF, DPO, and GRPO](/llm/26-alignment-rlhf-dpo-grpo)) are complete, your model weights are frozen. Yet when a user sends a prompt, the Transformer **never outputs words**. At the very end of the final layer, it outputs a single flat row of raw floating-point scores called **logits**—one score for every single entry in its 128,256-token vocabulary—representing what might come *one token* next.

**Decoding and sampling** is the decision engine that turns that 128,256-number vector into a chosen token ID, appends it to the sequence, and repeats the loop hundreds of times until a stopping rule fires.

Beginners treat decoding parameters (`temperature`, `top_p`, `min_p`, `repetition_penalty`) like magic "creativity sliders." A Staff LLM Engineer knows that **the sampler is half of the deployed product**:
- Set the wrong combination on a coding model, and a checkpoint that knows the exact right syntax will randomly pick a low-probability hallucinated variable name on token 140, derailing the remaining 500 tokens.
- Use naive greedy or beam search on an open-ended writing prompt, and an expressive 70B model can trap itself in dull, repetitive loops.
- Misconfigure stop strings versus special end-of-turn (`EOS`) tokens, and your assistant starts role-playing both sides of the conversation!

::request-flow{steps="Raw Vocab Logits/Penalties & Temperature/Tail Truncation (Top-k, Top-p, Min-p)/Renormalize & Draw ID" actions="Rescale,Prune,Sample" notes="Take the final position's 128k unnormalized scores and apply any grammar masks or repetition penalties first.|Divide logits by Temperature T > 0 to sharpen or flatten the curve, or branch directly to argmax when T = 0.|Zero out the unreliable long tail of 128,000+ near-zero tokens that together add up to non-trivial hallucination risk.|Re-sum surviving probabilities to 100%, draw one token ID with a per-request RNG, and check EOS or stop strings."}
::

## Quick Thought Experiment

Suppose at token step 12, your vocabulary contains `100,004` tokens. Four sensible continuations have noticeable probabilities (`60%`, `20%`, `8%`, and `2%`, summing to `90%`). The remaining **`100,000` nonsensical tokens** (like `" banana"`, `" 0x7F"`, `" platypus"`) each receive a minuscule **`0.0001%`** (`10^-6`) probability from softmax—because `e^z` is strictly positive for any finite logit `z`, softmax *never* assigns an exact mathematical zero!

If you sample directly from the model's raw `T = 1.0` distribution without any tail filter (`top_p`, `top_k`, or `min_p`) over a **300-token response**, what is the approximate chance that **at least one bizarre tail hallucination token** gets picked along the way?

<details>
<summary>Check your reasoning</summary>

Even though *each individual* garbage token only has a `0.0001%` (`1 in 1,000,000`) chance, there are **`100,000` of them**, so their combined tail mass on that single step is:
`100,000 × 0.0001% = 10%` (`0.10`)!

If every step carries even a `2%` to `10%` combined tail risk across a 300-token answer:
- At `10%` tail mass per step: `1 - (0.90)^300 ≈ 99.999999999998%` certainty of hitting garbage!
- Even if the combined garbage tail is just **`0.5%`** per step: `1 - (0.995)^300 = 77.8%` probability of drawing at least one completely off-the-rails token in a single response!

And because autoregressive generation feeds every sampled token back into the model's own context window on the next step, *one* wild tail draw forces the Transformer to invent a strange continuation to justify why `" platypus"` suddenly appeared inside a Rust compiler explanation. **Tail truncation exists to protect long multi-hundred-token rollouts from the cumulative sum of 128,000 tiny non-zero softmax tails.**

</details>

---

## 1. Deterministic Search: Greedy Decoding and Why Beam Search Fails Chat

When there is one clear right answer—extracting an invoice total, emitting a classification tag, or benchmarking deterministic accuracy—why roll dice at all?

### Greedy Decoding (`argmax`)

**Greedy decoding** picks the single token with the highest logit at every step (`argmax`). It requires zero random number generation, runs with zero extra memory overhead, and is **completely invariant to positive temperature scaling**: dividing `[4.0, 2.0, 1.0]` by `0.2` or `5.0` changes the gaps, not which number is largest. (In code, setting `temperature = 0` is simply a conventional flag telling the server to skip division-by-zero and take `argmax` directly.)

Why isn't greedy decoding always optimal? Because **picking the locally highest-probability first word does not guarantee the highest-probability full sentence**:
- Suppose after *"The best answer is"*, the immediate single token `" yes"` has probability **`45%`**.
- Meanwhile, `" definitely"` (`30%`) followed by `" not"` (`95%`) and `" no"` (`25%`) actually assign **`53.5%`** combined probability mass to a **negative** meaning (`30% × 95% + 25%`)!
- Greedy blindly commits to `" yes"` (`45%`) because its competing alternative split its probability across two different surface phrasings (`" definitely not"` vs `" no"`).

### Why Classic Beam Search Often Makes Open-Ended LLMs Worse

In older machine translation systems ([08 — LSTMs, GRUs, and Seq2Seq](/llm/08-lstms-grus-and-seq2seq)), engineers tried to fix greedy myopia with **Beam Search**: keeping `B` parallel partial hypotheses (`B = 4` or `8`) at every step, ranked by the sum of their token log-probabilities.

Let's compare a crisp 3-token answer against a better 6-token answer using exact raw log-probabilities:

| Candidate Hypothesis | Token Probabilities | Per-Token Log-Probs (`ln p`) | Raw Sum of Log-Probs | Length-Normalized Score (`Sum / L^0.7`) |
|---|---|---|---|---|
| **Short & Bland (3 tokens)** | `0.40, 0.40, 0.50` (EOS) | `-0.916, -0.916, -0.693` | **`-2.525` (Wins raw beam!)** | `-1.170` |
| **Detailed & Crisp (6 tokens)** | `0.60, 0.60, 0.60, 0.60, 0.60, 0.70` | `5 × (-0.511) + (-0.357)` | **`-2.912` (Loses raw beam!)** | **`-0.830` (Wins normalized!)** |

Look closely at that table: even though **every single token** in the 6-token answer was *more confident* (`0.60–0.70`) than the 3-token answer (`0.40–0.50`), every log-probability is negative (`ln p < 0`), so adding more tokens strictly lowers the raw sum! On open-ended chat generation, Beam Search suffers from four fatal flaws:
1. **Severe Length Bias**: Without hand-tuned length penalties (`L^alpha`), beams rush toward premature `EOS` tokens.
2. **Repetition & Blandness Degeneration**: Human writing naturally mixes predictable grammar tokens with occasional surprising content words (`p = 0.08`). Maximizing global sequence likelihood suppresses informative surprises in favor of safe, repetitive boilerplate loops.
3. **Beam Sibling Collapse**: All `4` beams typically converge on tiny punctuation variants of the exact same sentence (`"...in 2024."`, `"...in 2024!"`, `"...in the year 2024."`).
4. **`B×` KV Cache & Bandwidth Cost**: Maintaining `4` divergent beams quadruples active decode memory traffic. Modern LLM serving stacks almost universally replace beam search with calibrated stochastic sampling (or parallel `pass@k` / Best-of-`N` sampling when exploring reasoning paths).

---

## 2. Reshaping and Pruning the Distribution: Temperature, Top-k, Top-p, and Min-p

To trace exactly how modern samplers work—and why **Min-p** solved a decade-old headache with **Top-p**—let's run one concrete 5-token vocabulary slice through every step by hand!

Suppose at the current step our Transformer outputs raw logits **`[4.0, 3.0, 1.0, 0.0, -2.0]`** for tokens **`A, B, C, D, E`**:

### Step 1: Temperature Scaling (`z / T`)
Dividing logits by Temperature `T` before softmax reshapes relative entropy:

| Token | Raw Logit (`z`) | Prob at `T = 0.5` (Sharpened) | Prob at `T = 1.0` (Native) | Prob at `T = 1.5` (Flattened) |
|---|---|---|---|---|
| **Token A** | `+4.0` | **`86.7%`** (`z/T = +8.0`) | **`67.4%`** | **`52.2%`** (`z/T = +2.67`) |
| **Token B** | `+3.0` | **`11.7%`** (`z/T = +6.0`) | **`24.8%`** | **`26.8%`** (`z/T = +2.00`) |
| **Token C** | `+1.0` | `0.2%` (`z/T = +2.0`) | `3.4%` | `7.1%` (`z/T = +0.67`) |
| **Token D** | `0.0` | `0.03%` (`z/T = 0.0`) | `1.2%` | `3.6%` (`z/T = 0.00`) |
| **Token E** | `-2.0` | `~0.0005%` (`z/T = -4.0`) | `0.17%` *(+3% rest)* | `0.95%` *(+9.3% rest)* |

Notice what happened at `T = 1.5`: Token E and the rest of the noisy tail ballooned from `<0.2%` to over **10% combined risk**! That brings us to our three tail filters (always applied **after** Temperature scaling):

### Step 2: Comparing Top-k vs Top-p (Nucleus) vs Min-p

Let's compare how **Top-k (`k = 3`)**, **Top-p (`p = 0.90`)**, and **Min-p (`min_p = 0.10`)** behave across two radically different moments in the same response:
- **Moment 1 (Confident Syntax Step)**: After `import numpy as`, the model assigns **`94%`** to `" np"`, `2%` to `" numpy"`, and spreads `4%` across thousands of weird tokens.
- **Moment 2 (Creative Brainstorming Step)**: After `Name a European city:`, the model assigns `18%` to `" Paris"`, `16%` to `" Rome"`, `14%` to `" Berlin"`, `12%` to `" Madrid"`, `10%` to `" Vienna"`, and `8%` each to `" Prague"`, `" Lisbon"`, `" Dublin"`.

| Filter Rule | How Cutoff Is Computed | Behavior on Moment 1 (`" np" = 94%`) | Behavior on Moment 2 (Top city `= 18%`) | Key Architectural Strength & Weakness |
|---|---|---|---|---|
| **Top-k (`k = 5`)** | Hard-keep exactly `5` largest logits regardless of confidence. | Keeps `" np"` **plus 4 garbage tokens** when only 1 token made sense! | Cuts off `" Prague"`, `" Lisbon"`, `" Dublin"` even though `8%` is completely valid! | Fast GPU top-k op, **blind to distribution shape** (too wide when confident, too narrow when uncertain). |
| **Top-p (`p = 0.90`)** | Sort descending; keep smallest prefix whose cumulative sum `>= 0.90`. | Cumulative sum hits `94%` on token 1 -> **keeps ONLY `" np"` (`1` token)**! | Accumulates `18+16+14+12+10+8+8+8 = 94%` -> **keeps all `8` valid cities**! | Adapts dynamically to entropy! **Flaw**: At high `T = 1.3`, if top token drops from `94%` to `75%`, Top-p drags dozens of tiny `0.3%` tail tokens in just to reach the `90%` sum! |
| **Min-p (`min_p = 0.10`)** | Keep any token with `prob >= 0.10 × max_prob` (relative to #1 token). | Floor = `0.10 × 94% = 9.4%` -> **keeps ONLY `" np"`** (even `" numpy"` at `2%` is pruned). | Floor = `0.10 × 18% = 1.8%` -> **keeps all `8` cities** (`8% >= 1.8%`), cuts `<1.8%` noise! | Scales cutoff proportionally to the king token! Stays coherent even at high `T = 1.2–1.5` where Top-p lets tail garbage leak in. |

Once excluded tokens have their logits masked to `-infinity`, the surviving tokens are **renormalized** so their probabilities sum cleanly to `100%` (for instance, if only Token A at `67.4%` and Token B at `24.8%` survive `top_p = 0.90`, their renormalized draw odds become `67.4 / 92.2 = 73.1%` and `24.8 / 92.2 = 26.9%`).

### Why Sampler Order Changes the Output (A Worked Trap)

Libraries disagree silently on whether **Top-k / Top-p** runs *before* or *after* **Temperature**, and getting it backwards surprises engineers debugging cross-framework discrepancy! Look at three logits `[3.0, 2.0, 0.0]` under `top_p = 0.80` and `T = 2.0`:
- **Standard Order (`Temperature FIRST -> Top-p SECOND`)**: Dividing by `T = 2.0` gives `[1.5, 1.0, 0.0]`, whose softmax probabilities are **`[54.6%, 33.1%, 12.2%]`**. To reach cumulative mass `>= 0.80`, `54.6%` alone is not enough, so Top-p keeps **2 tokens** (`54.6% + 33.1% = 87.7%`).
- **Inverted Order (`Top-p FIRST -> Temperature SECOND`)**: At `T = 1.0`, `[3.0, 2.0, 0.0]` has probabilities **`[70.5%, 25.9%, 3.5%]`**. Still keeps 2 tokens here—yet if logit 1 were `4.0` (`[4.0, 2.0, 0.0]`), `T = 1.0` softmax gives **`86.7%`** on Token 1 alone! Running Top-p (`0.80`) *before* `T = 2.0` locks the candidate set down to **just 1 token**, turning `T = 2.0` into **100% deterministic greedy decoding** even though the user asked for high-temperature variety! Always rescale by Temperature *before* computing probability cutoffs.

---

## 3. Repetition Penalties, Stop Sequences vs EOS, and Constrained Grammars

Even with crisp tail filtering, production inference pipelines rely on three deterministic guardrails around the sampler:

### 1. Repetition vs Frequency vs Presence Penalties
Why do poorly tuned models occasionally fall into `"I agree. I agree. I agree."` loops? Because of **self-reinforcement in attention**: once a phrase appears twice in recent context, induction heads in attention ([09 — Attention from First Principles](/llm/09-attention-from-first-principles)) copy the repeating pattern with *even higher* logit confidence on repetition #3!

APIs expose three distinct penalty math rules—and mixing them up breaks code and JSON generation:
- **Multiplicative Repetition Penalty (`theta > 1.0`, e.g., `1.10`)**: Divides positive logits by `1.10` and *multiplies* negative logits by `1.10` (Careful: dividing `-3.0` by `1.10` would yield `-2.72`, accidentally *raising* a negative logit!).
- **Additive Presence Penalty (`alpha_pres`)**: Subtracts a flat constant (`z - alpha_pres`) once if a token has appeared *at least once* so far—nudging the model toward fresh topics without escalating.
- **Additive Frequency Penalty (`alpha_freq × count`)**: Subtracts a penalty *proportional to how many times* the token has appeared—harmless on the 2nd use of a word, crushing by the 15th use.

**Critical rule for coding & RAG**: Never apply heavy repetition or frequency penalties across **prompt tokens** or syntax punctuation (`{`, `"id"`, `self`, newline `\n`)! If a user uploads a 2,000-line Python file where `customer_account_id` appears 40 times, a frequency penalty computed over prompt + output forbids the model from typing `customer_account_id` in its fix, forcing it to invent broken synonyms like `client_acct_key`!

### 2. Special EOS Tokens vs String Stop Sequences
Newcomers routinely confuse **`EOS` / `EOT` tokens** with **Stop Strings**:
- **Special `EOS` / `EOT` Token (e.g., `<|eot_id|>` = ID `128009`)**: A single atomic vocabulary ID that the model was explicitly trained to predict at the end of every assistant turn during SFT. When sampled, generation terminates immediately and cleanly.
- **String Stop Sequence (e.g., `"\nUser:"` or `"</tool_call>"`)**: A substring watched by the **inference server** across the detokenized output stream. Because BPE tokenization might emit `"\nUser"` in token 41 and `":"` in token 42 (or `": Hello"` as one merged token!), the server must buffer partial matches during streaming so `"\nUser:"` never flashes briefly on the client screen before being stripped.
- **Truncation (`finish_reason = "length"`)**: Hitting `max_tokens` is *neither* EOS nor a stop string—the sentence was chopped mid-thought. Downstream JSON parsers must always check `finish_reason` before parsing!

### 3. Structured Outputs (FSM / Grammar-Guided Decoding)
What if your downstream microservice requires **100% guaranteed valid JSON matching a strict schema**, even from an 8B model at `T = 0.7`? Prompting *"Please output valid JSON only"* fails 1%–5% of the time when a markdown fence or trailing comma slips through.

Modern inference engines (like SGLang and vLLM using `xgrammar` or compressed Finite-State Machines) compile your JSON Schema or Context-Free Grammar into a fast **token-level validity bitmask**:
- At every decode step, before softmax runs, any token in the 128k vocabulary that would violate valid JSON syntax at the current parser state (such as emitting `"Sure!"` before `{`, or emitting an unknown key name) has its logit set straight to **`-infinity`**!
- Even better, when the grammar allows only deterministic boilerplate characters next (like `": "` or `"user_id":`), **jump-forward decoding** appends those forced tokens immediately without wasting extra sampling decisions.

---

## 4. Logprobs vs Sampled Tokens: Scoring Without Rolling Dice

Every production LLM API distinguishes between **sampling a completion** and **returning token logprobs** (`log_softmax(z)`). Understanding how they diverge saves hours of evaluation confusion:

1. **Evaluating Choices Without Generating**: Suppose a multiple-choice benchmark asks whether option `A`, `B`, `C`, or `D` is right. Instead of sampling 200 words and writing a brittle regex to guess which letter the model picked, evaluation harnesses run **one single prefill forward pass** and compare the model's exact log-probabilities on the single tokens `" A"`, `" B"`, `" C"`, and `" D"` (e.g., `-0.22`, `-1.90`, `-3.40`, `-4.10` -> `e^-0.22 = 80.3%` confidence on `A`).
2. **Perplexity & Calibration**: Sequence perplexity (`exp(-mean(logprobs))`, covered in [05 — Language Modeling and N-grams](/llm/05-language-modeling-and-ngrams)) measures how surprised the *raw unwarped model* (`T = 1.0`, no `top_p` truncation) is by held-out ground-truth text. If your serving layer returns logprobs *after* `T = 0.2` sharpening and `top_p = 0.5` masking, rejected tokens appear as `-infinity` and surviving tokens look artificially `99.9%` confident—destroying downstream confidence calibration!
3. **Pass@1 vs Pass@k Scaling**: When evaluating coding or math models in [32 — Evaluation, Benchmarks, and Contamination](/llm/32-evaluation-benchmarks-and-contamination), greedy decoding (`T = 0`) measures **`pass@1` peak mode accuracy**, whereas sampling `k = 16` rollouts at `T = 0.7` measures **`pass@16` latent capability** (whether a valid solution exists anywhere inside the model's high-probability basin—the exact upper bound that GRPO in Chapter 26 works to convert into `pass@1`!).

### Quick Reference: Choosing Production Sampler Profiles by Workload

Instead of guessing parameters per endpoint, production LLM teams standardize four battle-tested decoding profiles:

| Product Workload | Temperature (`T`) | Tail Filter (`Top-p` / `Min-p`) | Penalties & Constraints | Why This Profile Wins |
|---|---|---|---|---|
| **Deterministic Classification / Extraction / SQL** | `0.0` (Greedy) | None needed (`argmax`) | Optional JSON/FSM grammar schema; `rep_penalty = 1.0` | Maximum single-shot precision and reproducible regression debugging. |
| **Interactive Reasoning & Coding (`<think>` / Agents)** | `0.6` | `top_p = 0.95` or `min_p = 0.05` | `rep_penalty = 1.0` (never warp code identifiers!) | Prevents greedy `<think>` self-verification loops while pruning noisy syntax slips. |
| **General Helpful Chat & Summarization** | `0.7` | `min_p = 0.05` + `top_p = 0.95` | `presence_penalty = 0.0–0.2` (output tokens only) | Natural conversational variety without low-probability factual drift. |
| **Creative Brainstorming & Fiction Drafting** | `1.0 – 1.2` | **`min_p = 0.08–0.12`** (avoid wide `top_p` alone!) | Mild `frequency_penalty = 0.2–0.4` on output prose | Unlocks rich lexical surprise at `T > 1` while `min_p` blocks incoherent tail tokens. |

---

## 5. How Today's Decoding Strategies Compare

| Strategy | Parameter Settings | Determinism & Speed | When Pros Use It Today | Failure Mode if Misused |
|---|---|---|---|---|
| **Greedy (`argmax`)** | `temperature = 0` (`do_sample = False`) | **Deterministic** (modulo GPU batch math); fastest single-path baseline. | Exact classification, deterministic eval benchmarks, short extraction, SQL/JSON with zero ambiguity. | Loops on long open-ended prose; commits to locally likely dead-end phrasing on hard math/code. |
| **Calibrated Nucleus / Min-p** | `T = 0.6–0.8`, `top_p = 0.95` or `min_p = 0.05–0.10` | **Stochastic**; negligible compute cost over greedy. | Default interactive chat, customer assistants, coding agents, and multi-sample `pass@k` reasoning rollouts. | `T > 1.2` without `min_p` leaks tail hallucinations; `T` too low collapses multi-sample diversity in GRPO/Best-of-N. |
| **Beam Search** | `num_beams = 4–8`, `length_penalty = 0.6–1.0` | Deterministic search; **`B×` memory & bandwidth** cost. | Short constrained seq2seq translation, ASR transcription, or fixed-length title generation. | Bland, generic chat text, severe length bias, and wasted KV cache memory in high-concurrency serving. |
| **Grammar / FSM Constrained** | Schema mask (`-inf` on invalid tokens) + standard `T` | Near-zero overhead with compiled `xgrammar` bitmasks. | Tool calling, API payloads, structured data extraction, and strict enum classification. | Forcing a rigid schema *without* a `"reasoning"` field first forces the model to commit to an answer at token 1 before thinking! |
| **Best-of-N / Self-Consistency** | Sample `N` parallel rollouts (`T = 0.7`) + majority vote or verifier | **`N×` decode tokens** (shares prompt KV prefix!). | High-stakes math, code repair, and complex decision pipelines where accuracy outweighs token cost. | Zero gain if `T = 0` (generates `N` identical copies!) or if all `N` rollouts share a systematic model misconception. |

---

## 💡 Tips & Tricks

- **Schema Design for Constrained Decoding**: When using grammar-constrained JSON outputs on reasoning tasks, always place a `"step_by_step_reasoning": "..."` string key **first** in your JSON schema and `"final_decision": "..."` **last**. Autoregressive transformers think strictly left-to-right; if `"final_decision"` is the very first JSON key, constrained decoding forces the model to guess the answer on token 4 and spend the remaining 200 tokens rationalizing its lucky or unlucky guess!
- **Document Filter Execution Order**: Ordering matters! Applying `Temperature -> Top-k -> Top-p -> Min-p -> Renormalize` produces a *different* surviving token set than applying `Top-p` *before* `Temperature` (because `T > 1` flattens probabilities, shrinking how many top tokens reach cumulative mass `0.90` when `T < 1` and expanding it when `T > 1`). Keep one canonical order across eval and production.
- **Always Guard the King Token**: Write your `top_p` and `min_p` masks so the **#1 highest-logit token (`argmax`) is unconditionally kept**, even if a user passes `top_p = 0.0001` or `min_p = 1.0`. Masking all 128,256 tokens to `-infinity` turns `0 / 0` inside softmax into a vector of `NaN`s and crashes the serving worker.
- **Re-Calibrate After Quantization**: Compressing weights from BF16 to INT4 ([30 — Quantization and Compression](/llm/30-quantization-and-compression)) adds slight quantization noise to logits, flattening sharp peaks slightly. A `T = 0.8` setting that felt crisp in BF16 often benefits from dropping to `T = 0.6–0.7` or enabling `min_p = 0.05` on 4-bit weights.
- **Separate Logprobs from Sampled Draws**: When building confidence routers or hallucination detectors ([33 — Hallucination, Safety, and Robustness](/llm/33-hallucination-safety-and-robustness)), always verify whether your serving API returns **raw pre-temperature logprobs** (`log_softmax(z)`) or **post-filter warped logprobs**. Only raw pre-temperature logprobs reflect the model's true calibrated probability estimate.
- **Reasoning Model Temperature Rule**: Frontier chain-of-thought models trained with GRPO often degrade sharply at `T = 0` (greedy decoding causes repetitive `"Wait, let me check..."` loops inside `<think>` blocks!). They typically perform best around **`T = 0.6`, `top_p = 0.95`** where slight stochasticity breaks verification loops cleanly.
- **Log Full Sampler Provenance on Every Production Trace**: Whenever a user flags a bad answer in production, knowing the prompt and checkpoint ID is not enough. Log `temperature`, `top_p`, `min_p`, `repetition_penalty`, `finish_reason`, and `grammar_schema_hash` on every trace so you can tell a weight regression apart from a misconfigured API call immediately.

---

## ⚠️ Edge Cases & Gotchas

- **Why `seed = 42` Still Produces Different Text in Production**: Engineers constantly file bug reports asking why fixing `seed = 42` and `temperature = 0` still occasionally changes a response on a busy GPU cluster! Here is the mechanical cause: floating-point addition is **non-associative** (`(a + b) + c != a + (b + c)` in BF16/FP16). Under continuous batching ([29 — Inference Systems: KV Cache, Batching, Speculation](/llm/29-inference-systems-kv-batching-speculation)), your request runs in a batch of `3` tokens on step 10 and a batch of `19` tokens on step 11, causing GPU Tensor Core matrix kernels to choose different tile reduction orders. A `0.0002` BF16 rounding nudge flips two tied tokens (`logit 4.1016` vs `4.1014`), and once one token diverges at step 11, the entire remainder of the paragraph diverges! Also ensure RNG generators are **isolated per request**, never shared globally across a batch.
- **FP16 Logit Overflow (`NaN` Softmax)**: Computing `e^z` directly in FP16 overflows to `+infinity` whenever a logit exceeds **`11.09`** (`e^11.1 > 65,504`, the max finite FP16 number), turning `inf / inf` into `NaN`! Production samplers always upcast logits to **FP32** and subtract `max(z)` (`z - max(z) <= 0`) before exponentiating.
- **Repetition Penalty Destroying Indentation & Numbers**: Applying a `1.2` repetition penalty globally across all vocabulary IDs penalizes space indentation tokens (`"    "`), digits (`"0"`–`"9"`), and JSON braces (`"}"`). By line 40 of a Python script or financial table, the model stops indenting loops properly and avoids repeating zeros in `$10,000.00`! Exclude whitespace, structural punctuation, and digits—or skip repetition penalty entirely (`1.0`) on modern well-aligned models.
- **Streaming Stop-String Boundary Leaks**: Suppose your stop string is `"</answer>"`, which tokenizes into `["</", "ans", "wer", ">"]`. If your streaming API forwards every token to the frontend UI the instant it is sampled, the user visibly watches `"</ans"` print on screen before `"wer>"` triggers the stop! Always hold back any trailing suffix that matches a partial prefix of a configured stop string until either the full stop matches (drop suffix and close stream) or mismatches (flush buffer to client).
- **Prompt Echoing & Token Healing Traps**: If an application pre-fills a partial assistant prefix ending mid-word or with a trailing space (`"Assistant: http://"`), BPE normally merges `"://"` differently when attached to `"www"` (`"://www"` as one token!). Forcing a split boundary shifts the model onto an unnatural token ID sequence it rarely saw in training, spiking token-1 perplexity unless token-boundary healing re-merges the final prompt characters.
- **Unoptimized Regex Grammars Stalling the CPU**: While compiled FSM libraries (`xgrammar`, `llguidance`) compute token bitmasks in microseconds, naive Python-loop logit processors that evaluate complex backtracking regexes across `128,256` vocabulary strings on the CPU every decode step can add **`40–150 ms` of pure CPU stall per token**—starving an H100 GPU that only needed `5 ms` for the entire neural forward pass! Always use pre-compiled token-trie FSM engines and verify CPU mask time stays `<0.2 ms`.
- **Silent Truncation Breaking Tool Calls**: When an agent hits `max_tokens = 1024` inside a large JSON tool argument (`finish_reason = "length"`), naive orchestrators pass the half-written JSON string straight to `json.loads()`, crashing the agent loop or retrying the exact same deterministic `T = 0` call forever! Always inspect `finish_reason` before parsing and surface explicit budget-exceeded feedback or raise `max_tokens`.

---

## 🧠 Quick Quiz

Your team deploys an **8B Code-Repair Agent** into an IDE plugin. On offline unit-test benchmarks (decoded greedily at `T = 0`, `repetition_penalty = 1.0`), the checkpoint passes **`78%`** of Python bug-fix tasks.

For the live IDE launch, a product engineer configures the serving payload as:
- `temperature = 1.1` (to give users "varied fix suggestions")
- `top_p = 0.98` (no `min_p`, no `top_k`)
- `repetition_penalty = 1.25` (applied across full prompt + completion)
- `max_tokens = 512`, `stop = ["<code>", "def "]` (trying to extract raw function bodies without pre-filling a header)

Within an hour of launch, live patch success crashes from `78%` to **`19%`**:
1. Half the returned responses are **0 to 5 characters long** (empty strings or just `"Sure:\n"` before cutting off!).
2. The longer patches rename existing user variables like `user_session_token` into bizarre invented names like `usr_sess_tkn_val` and randomly inject syntax errors around line 30.

**Trace every single failure back to the exact decoding settings that caused it, and prescribe the production fix.**

<details>
<summary>Answer</summary>

Three separate decoding bugs combined to destroy a working 78% checkpoint:
1. **Why Half the Responses Cut Off Immediately (`stop = ["<code>", "def "]`)**: When asked to fix a Python function, chat-tuned models naturally open their patch with either the requested `<code>` tag or `def function_name(...)` right on line 1 or 2! Because `stop` sequences halt generation on the **very first match** and strip the stop string from the output, putting an *opening* delimiter like `"def "` or `"<code>"` (instead of a *closing* delimiter like `"</code>"`) inside `stop` caused the server to kill generation the instant the function definition started!
   - **Fix**: Remove `"def "` and opening tags from `stop`! Rely on the model's trained `<|eot_id|>` / `EOS` token (or a distinct *closing* tag `"</code>"` paired with pre-filling `"<code>\n"` in the assistant turn).
2. **Why Variable Names Mutated into Broken Synonyms (`repetition_penalty = 1.25` on Prompt + Completion)**: Applying a `1.25` multiplicative penalty across the user's input prompt heavily penalized every identifier, import, and indentation token that already appeared in the user's broken file (`user_session_token`, `self`, `return`). Forced away from reusing exact variable names, the model invented broken synonyms (`usr_sess_tkn_val`) that threw `NameError`!
   - **Fix**: Set `repetition_penalty = 1.0` (disabled) for code generation.
3. **Why Random Syntax Errors Appeared Around Line 30 (`T = 1.1` + `top_p = 0.98` without `min_p`)**: Flattening logits with `T = 1.1` while keeping `98%` cumulative mass allowed thousands of low-probability tail tokens into the draw pool on every step; over hundreds of code tokens, cumulative tail odds guaranteed occasional syntax slips.
   - **Fix**: For single-shot IDE patches, use `T = 0.0–0.2`; when generating multiple diverse candidate patches (`Best-of-N`), use **`T = 0.6`, `min_p = 0.08` (or `top_p = 0.90`)**, keeping exact identifier fidelity while exploring clean algorithmic alternatives.

</details>
