---
title: "05 — Language Modeling, N-grams, and Perplexity"
description: "How next-token probability turns text into a learnable objective: chain-rule likelihood, n-gram tables, Kneser-Ney vs neural generalization, perplexity math, and why fixed Markov windows fail."
section: "Sequence Models"
tags: ["language-modeling", "ngrams", "smoothing", "perplexity", "oov", "mle"]
---

# 05 — Language Modeling, N-grams, and Perplexity

💡 **In plain English**: A language model is just a chain of P(next | prefix) probabilities. Smoothing keeps them positive; perplexity is exp(mean -log P) — interpretable as "a fair N-sided die." Neural networks replaced n-gram tables because counting exact phrases hits a combinatorial wall (10^25 possible 5-grams).

Every autoregressive LLM in production today — whether an 8-billion-parameter dense model or a 600-billion-parameter Mixture-of-Experts — optimizes the exact same mathematical contract invented decades ago for count-based language models: **given every token seen so far, assign a probability distribution over the very next token**.

Before we introduce embeddings in [06 — Embeddings and Representation Geometry](/llm/06-embeddings-and-representation-geometry) or attention in [09 — Attention from First Principles](/llm/09-attention-from-first-principles), you need a crystal-clear picture of what a language model actually computes, how we score it with **perplexity**, why counting exact phrase histories hits an exponential wall, and where count-based n-grams quietly survive inside modern LLM data pipelines (deduplication, quality filtering, and speculative draft engines).

A beginner thinks neural LLMs invented next-token prediction. A Staff LLM Researcher knows that n-gram models and modern Transformers share the exact same objective function, suffer from the same **exposure bias** between teacher-forced training and free-running generation, and obey the exact same rules when comparing perplexity across tokenizers.

::request-flow{steps="Training Corpus/Prefix Histories/Probability Mass/Perplexity Score" actions="Factorize,Smooth,Evaluate" notes="Split raw text into strict train and held-out validation sets before counting a single word or token.|Group every next token by its preceding history. In a bigram model, only the immediate previous token defines the bucket.|Shift tiny probability mass from seen continuations to unseen ones so a novel test phrase never produces a zero probability.|Average the negative log probabilities across every held-out token and exponentiate: lower perplexity means tighter surprise."}
::

::scale-bars{title="Where the probability mass goes. Raw MLE spike vs Add-1 dilution" bars="Raw MLE on 10 counts,60.0,6 of 10,spike on the true token|Add-1 over a 1k vocab,0.69,7 of 1010,99% dumped on unseen words|Uniform guess in a 1k vocab,0.1,1 of 1000,flat floor"}
::

## Quick Thought Experiment

Suppose you build a bigram language model (looking back 1 word) from a customer-support log where the word `"reset"` appears 10 times: 6 times followed by `"password"`, and 4 times followed by `"pin"`.

Now a held-out test ticket arrives containing the 4-token sequence: `[<s>] [reset] [router] [</s>]`.

1. Under raw Maximum Likelihood Estimation (pure ratios of counts), what probability does your model assign to `"router"` after `"reset"`, and what happens to the perplexity of the entire test ticket?
2. If you apply **Add-1 (Laplace) smoothing** across a total vocabulary of 1,000 tokens, what happens to the probability of `"password"` after `"reset"`?

<details>
<summary>Check your reasoning</summary>

1. **Raw MLE crashes on unseen transitions**: `"reset" → "router"` appeared 0 times out of 10. Raw MLE assigns probability `0 / 10 = 0.0`. Because sequence probability multiplies every step together (`P(reset | <s>) × P(router | reset) × P(</s> | router)`), a single zero zeroes out the entire ticket! In log space, `ln(0) = -∞`, so negative log-likelihood and perplexity explode to **infinity**.
2. **Naive Add-1 over a large vocabulary destroys sharp predictions**: With `|V| = 1,000`, Add-1 adds 1 virtual count to every vocabulary item, raising the denominator from `10` to `10 + 1,000 = 1,010`. Now `P(password | reset)` plummets from `6 / 10 = 60.0%` down to `(6 + 1) / 1,010 = 0.69%`! Roughly 99% of your probability mass was dumped onto 998 unrelated words that never followed `"reset"`. That catastrophic dilution is why classical NLP invented Kneser-Ney backoff — and why neural LLMs replaced count tables with shared continuous embeddings.

</details>

---

## 1. The Universal Contract: Chain Rule & Next-Token Likelihood

How do you assign a single probability to an entire paragraph or book? Probability theory gives an exact, assumption-free decomposition called the **chain rule of probability**. The joint probability of a token sequence `t_1, t_2, ..., t_N` is the product of each token's conditional probability given every token before it:

`P(t_1, t_2, ..., t_N) = P(t_1 | <s>) × P(t_2 | <s>, t_1) × P(t_3 | <s>, t_1, t_2) × ... × P(</s> | <s>, t_1, ..., t_N)`

Notice two boundary markers that every real LLM build requires:
- **Beginning-of-Sequence (`<s>` or `<|begin_of_text|>`)**: Gives the very first real token a clean conditioning anchor so the model knows a fresh document or chat turn is starting.
- **End-of-Sequence (`</s>` or `<|eot_id|>`)**: Treats *stopping* as an explicit vocabulary choice. Without predicting an end marker in the product, probabilities over sequences of different lengths would not sum to 1, and an LLM at inference would babble forever until hitting its hard context limit.

### Worked Math: Why We Optimize Average Negative Log-Likelihood (NLL)

Imagine a 4-step sequence (3 words plus `</s>`) where our language model assigns these probabilities to the actual ground-truth token at each step:

| Step `i` | Conditioning Prefix | True Next Token | Model Probability `P` | Natural Log `ln(P)` | Step Loss `-ln(P)` (nats) |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **1** | `[<s>]` | `"Servers"` | `0.05` (1 in 20) | `-2.996` | `2.996` |
| **2** | `[<s>] [Servers]` | `"rebooted"` | `0.20` (1 in 5) | `-1.609` | `1.609` |
| **3** | `[<s>] [Servers] [rebooted]` | `"cleanly"` | `0.50` (1 in 2) | `-0.693` | `0.693` |
| **4** | `[<s>] [Servers] [rebooted] [cleanly]` | `[</s>]` | `0.80` (4 in 5) | `-0.223` | `0.223` |

If we multiplied those raw probabilities across a 4,096-token document (`0.05 × 0.20 × ...`), floating-point precision (even FP32) would underflow to exact `0.0` within a few hundred tokens. Instead, taking the natural logarithm turns products into sums:

- **Total sequence log-probability**: `-2.996 + (-1.609) + (-0.693) + (-0.223) = -5.521`
- **Mean Negative Log-Likelihood (Cross-Entropy Loss)**: `5.521 / 4 = 1.380 nats per token`

This `1.380` number is the exact cross-entropy training loss you watch on your dashboard during LLM pretraining (introduced in [02 — Math for Language Models](/llm/02-math-for-language-models) and [04 — Training Loops, Loss, and Stability](/llm/04-training-loops-loss-and-stability)). Maximizing likelihood on a corpus is mathematically identical to minimizing mean per-token NLL.

---

## 2. N-grams, the Markov Shortcut, and the Combinatorial Wall

The chain rule is exact, but how do you estimate `P(t_500 | t_1 ... t_499)` when that exact 499-token prefix has never existed in human history?

Classical **n-gram models** take a brute-force shortcut called the **Markov assumption of order `n - 1`**: assume the next token depends *only* on the last `n - 1` tokens and forget everything earlier.
- **Unigram (`n = 1`, 0 tokens of memory)**: `P(w) = count(w) / total_tokens`. Ignores word order completely — `"dog bites man"` and `"man bites dog"` receive the exact same probability.
- **Bigram (`n = 2`, 1 token of memory)**: `P(w_t | w_{t-1}) = count(w_{t-1}, w_t) / count(w_{t-1})`.
- **Trigram (`n = 3`, 2 tokens of memory)**: `P(w_t | w_{t-2}, w_{t-1}) = count(w_{t-2}, w_{t-1}, w_t) / count(w_{t-2}, w_{t-1})`.
- **5-gram (`n = 5`, 4 tokens of memory)**: Conditions on the immediate 4-token window.

### Concrete Walkthrough: Counting & Smoothing on a Micro-Corpus

Take a tiny 10-word training corpus (already wrapped with start/end markers across two lines):
- Line 1: `[<s>] [the] [cat] [sat] [</s>]`
- Line 2: `[<s>] [the] [cat] [ate] [</s>]`

Total unique vocabulary `|V| = 6` (`<s>`, `</s>`, `the`, `cat`, `sat`, `ate` — plus if we reserve `<unk>` for unseen words, `|V| = 7`, though `<s>` is never predicted as a next token, leaving 6 valid output targets). Look at the bigram counts following `[cat]`:
- `[cat]` appears `2` times total.
- `[cat] → [sat]` appears `1` time (`MLE = 1/2 = 0.500`).
- `[cat] → [ate]` appears `1` time (`MLE = 1/2 = 0.500`).
- `[cat] → [<unk>]` appears `0` times (`MLE = 0/2 = 0.000`).

With **Add-k (Lidstone) smoothing** using `k = 0.1` over `6` valid output tokens (`the`, `cat`, `sat`, `ate`, `</s>`, `<unk>`), the denominator becomes `2 + (0.1 × 6) = 2.6`:
- `P(sat | cat) = (1 + 0.1) / 2.6 = 1.1 / 2.6 ≈ 0.423`
- `P(ate | cat) = (1 + 0.1) / 2.6 = 1.1 / 2.6 ≈ 0.423`
- `P(<unk> | cat) = (0 + 0.1) / 2.6 = 0.1 / 2.6 ≈ 0.0385`

Notice how choosing `k = 0.1` instead of `k = 1.0` keeps `84.6%` of the mass on the two observed verbs while still keeping novel test words (`"slept"`, mapped to `<unk>`) alive with finite log-loss!

### Why You Cannot Just Increase `n` to 2,048

Why did researchers abandon 10-gram or 100-gram tables instead of scaling them up? Look at the table growth for a standard modern LLM vocabulary of `|V| = 100,000` tokens:

| N-gram Order | Context Window (`n - 1`) | Possible Distinct Table Entries (`|V|^n`) | Sparsity Reality on a 10-Trillion-Token Web Corpus |
| :--- | :--- | :--- | :--- |
| **Unigram (`n=1`)** | 0 tokens | `10^5` (100 thousand) | Dense: every token observed thousands to billions of times. |
| **Bigram (`n=2`)** | 1 token | `10^10` (10 billion) | Mostly empty: >95% of valid grammatical pairs never co-occur. |
| **Trigram (`n=3`)** | 2 tokens | `10^15` (1 quadrillion) | Hyper-sparse: exceeds total tokens (`10^13`) on the entire internet! |
| **5-gram (`n=5`)** | 4 tokens | `10^25` | Virtually every novel 5-token phrase has count `0`. |

Count tables fail on two fronts simultaneously:
1. **Long-Range Syntactic Blindness**: In `"The **keys** to the heavy mahogany **cabinet** sitting in the hallway ___"`, the correct verb is `"are"`, governed by `"keys"` 11 words earlier. A 5-gram only sees `"sitting in the hallway"` and guesses blindly, while `"to the heavy mahogany cabinet"` misleads shorter models toward singular `"is"`.
2. **Zero Semantic Sharing**: If training contains `"the cat chased the mouse"` 500 times, a count table learns **nothing** about `"the kitten pursued the rodent"`. Every word ID is treated as an isolated island with zero similarity to synonyms.

---

## 3. Perplexity: The Golden Yardstick (and How Teams Misread It)

When pretraining an LLM, engineers talk in two interchangeable units: **Cross-Entropy Loss (nats)** and **Perplexity (PPL)**. Perplexity is simply the exponential of the average per-token negative log-likelihood:

`Perplexity = exp( Mean NLL in nats )`

Using our 4-token `"Servers rebooted cleanly </s>"` example above where Mean NLL was `1.380 nats`:
`PPL = exp(1.380) ≈ 3.97`

### The Intuitive Meaning of Perplexity: "Effective Branching Factor"

A perplexity of `4.0` means that, on average at every token step, the model is as uncertain as if it had to roll a fair **4-sided die** among 4 equally plausible next tokens.
- **PPL = 1.0 (`NLL = 0.0`)**: Perfect crystal-ball certainty (`P = 1.0` on every true token). Usually means memorization or data leakage!
- **PPL = `|V|` (e.g., `128,256` for a modern 128k BPE vocab, `NLL = 11.76`)**: Total uniform ignorance — equivalent to random guessing at step 0 of pretraining initialization.
- **PPL = 6 to 15**: Typical range for strong pretrained subword LLMs on general English web text (exact number depends entirely on the tokenizer!).

### Why Comparing Perplexity Across Tokenizers Is a Classic Amateur Trap

Suppose Model A has a `32,000`-token vocabulary and scores **PPL = 8.5** on a test book, while Model B has a `128,000`-token vocabulary and scores **PPL = 11.2** on the exact same book. Which model is better?

**You cannot tell from per-token perplexity!** Model B packs longer words into fewer tokens:
- Model A (`32k` vocab) splits `"unbelievable"` into 3 tokens (`[un] [believ] [able]`), getting two easy internal continuation steps (`[believ]` → `[able]` is nearly 99% predictable, pulling its per-token average loss way down!).
- Model B (`128k` vocab) predicts `"unbelievable"` in 1 single hard jump (`[unbelievable]`), paying the full uncertainty in 1 token instead of averaging across 3.

To compare models with different tokenizers fairly, pros normalize total negative log-likelihood by a **tokenizer-agnostic denominator** — either **Bits-Per-Byte (BPB)** (`Total NLL in bits / Total UTF-8 bytes in raw text`) or **Per-Word / Per-Character NLL**. Always verify identical tokenization before ranking checkpoints by PPL!

---

## 4. How Today's Techniques Differ: Count Smoothing vs Neural LMs vs Hybrid Drafts

Even though Transformers replaced n-grams as primary generators, count-based language models are still deployed across modern LLM infrastructure. Here is how classical and modern probability estimators compare:

| Technique | How It Works | Memory / Compute Tradeoff | When Pros Use It Today | Failure Mode if Misused |
| :--- | :--- | :--- | :--- | :--- |
| **Add-k (Laplace / Lidstone) N-gram** | Adds constant virtual count `k` to every vocabulary candidate in a fixed `n-1` table | Tiny CPU compute; memory explodes sparsely with observed unique n-grams | Toy baselines, quick sanity checks on micro-vocabularies | At `|V| ≥ 50k`, `k=1` dumps >99% of probability mass onto garbage unseen tokens |
| **Modified Kneser-Ney Backoff** | Discounts seen n-grams and backs off to `(n-1)`-grams weighted by *context versatility* (how many distinct words precede `w`) | Zero GPU needed; fast C++ hash lookups (`KenLM` runs millions of tokens/sec on 1 CPU core) | **Pretraining corpus filtering** (scoring CommonCrawl lines against Wikipedia KenLM perplexity to drop gibberish/SEO spam) | Blind to long-range context (>5 tokens); rejects valid code or math if trained only on prose |
| **Autoregressive Transformer LM** | Projects arbitrary prefixes through embeddings + causal self-attention into dense hidden state `h`, then `softmax(h · W_out)` | High GPU FLOPs and KV-cache VRAM; fixed parameter size (`7B`–`600B`) regardless of corpus length | **Core LLM pretraining & generation** across 32k–1M+ token contexts | Hallucinates plausible-sounding low-perplexity continuations when factual recall is weak |
| **Prompt-Lookup / N-gram Speculative Drafter** | Matches the last 3–4 generated tokens against n-grams in the prompt/context to propose 5 draft tokens for the LLM to verify in 1 pass | Zero extra model weights (`0 GB VRAM`), ~0.05 ms CPU lookup | **High-speed serving** for RAG, code editing, and summarization where outputs copy phrases from input | Zero speedup on creative writing where output n-grams rarely repeat prompt n-grams |
| **Infini-gram / Suffix-Array Corpus Index** | Indexes trillions of pretraining tokens on NVMe SSDs via suffix arrays for exact unbounded `n`-gram count queries in milliseconds | Terabytes of disk, minimal RAM/CPU, zero training steps | Auditing pretraining memorization, attribution, and interpolating exact factual retrieval with neural logits | Cannot generalize across paraphrases that break exact token-ID sequences |

### Why Kneser-Ney Beat Add-k (The `"Francisco"` Insight)

Why do LLM data engineers use **Kneser-Ney** (`KenLM`) rather than simple unigram backoff when filtering trillions of web tokens? Consider the word `"Francisco"`. In news text, `"Francisco"` has a high raw unigram count — so simple backoff thinks `"Francisco"` is a great fallback after any novel word like `"ate"`. Kneser-Ney asks a smarter question: *In how many **different** preceding contexts does `"Francisco"` appear?* Almost exclusively one: `"San"`. Because `"Francisco"` lacks context versatility, Kneser-Ney assigns it near-zero backoff weight after `"ate"`, whereas `"pizza"` (which follows hundreds of different verbs) gets high backoff probability.

---

## 5. Out-of-Vocabulary (`<unk>`) vs Subword Open Vocabularies, and Exposure Bias

Two foundational lessons from n-grams directly shaped modern LLM architecture:

### The `<unk>` Metric Illusion (and Why BPE Won)
Word-level models cannot assign probability to words missing from their frozen training dictionary. Classical models replaced rare training words (e.g., frequency `< 3`) and all novel test words with a single `<unk>` bucket.
- **What breaks**: If `<unk>` represents 12% of your test set, the model gets artificially rewarded for predicting the single mega-bucket `<unk>` (`P(<unk>) = 0.12`), giving a deceptively *low* perplexity! Comparing two models with different `<unk>` thresholds is completely invalid because predicting `<unk>` is vastly easier than predicting the exact word `"Zürich"`.
- **The Modern LLM Fix**: Byte-level BPE tokenizers (which we explore deeply in [14 — Tokenization](/llm/14-tokenization)) guarantee **zero `<unk>` tokens** by falling back to subwords and raw UTF-8 bytes (`[Z] [ü] [rich]`), keeping the probability space closed and lossless over arbitrary text and code.

### Concrete Walkthrough: Watching Exposure Bias Derail a Sequence
During training, both n-gram counting and Transformer cross-entropy use **teacher forcing**: at every position `t`, the model predicts `w_t` conditioned on the **ground-truth human prefix** `w_1 ... w_{t-1}`.

At inference time, there is no human teacher! The model runs **free-running (autoregressively)**, feeding its *own* sampled tokens back as history. Compare how the exact same trained model experiences the two regimes on a 5-step generation:

| Step | Regime | Conditioning Prefix Fed Into Model | Top Predicted Next Token | What Happens to Probability Geometry |
| :--- | :--- | :--- | :--- | :--- |
| **Step 1** | Teacher-Forced *or* Free-Running | `[<s>] [Please] [reset]` | `[my]` (`P = 0.52`) or `[the]` (`P = 0.45`) | Both regimes start on high-frequency corpus ground. |
| **Step 2** | **Teacher-Forced (Training)** | `[<s>] [Please] [reset] [the]` *(gold)* | `[router]` (`P = 0.35`) | Stays strictly inside well-trodden human text distribution. |
| **Step 2** | **Free-Running (Sampling `T=1.1`)** | `[<s>] [Please] [reset] [thy]` *(1 unlucky tail sample!)* | `[password]` (`P = 0.08`) or `[thy]` (`P = 0.09`) | Prefix `[reset] [thy]` never occurred in modern tech support! |
| **Step 3** | **Free-Running Compounding** | `[<s>] [Please] [reset] [thy] [thy]` | `[thy]` (`P = 0.41`) | Self-reinforcing repetition trap — perplexity never measured this! |

- **Crucial insight**: Perplexity is strictly a *teacher-forced* metric. A model can achieve stellar validation perplexity (`PPL = 6.8`) on human prefixes and still degenerate into repetition spirals or refusal loops during free-running generation if EOS tokens, sampling truncation (`min-p` / `top-p`), or post-training alignment are misconfigured!

---

## 6. Linear Interpolation vs Backoff: Combining Short and Long Contexts

Before neural attention learned to blend 1-token syntax with 4,000-token topic context dynamically, classical language models solved sparse high-order counts via **Linear Interpolation (Jelinek-Mercer smoothing)**: mixing trigram, bigram, and unigram distributions with learned weights (`λ_3 + λ_2 + λ_1 = 1.0`) tuned on a separate held-out validation split:

`P_interp(w_t | w_{t-2}, w_{t-1}) = λ_3 · P_MLE(w_t | w_{t-2}, w_{t-1}) + λ_2 · P_MLE(w_t | w_{t-1}) + λ_1 · P_MLE(w_t)`

Suppose `λ_3 = 0.70`, `λ_2 = 0.25`, and `λ_1 = 0.05`:
- When the 2-word history `"reset the"` is common and `"router"` appeared 20% of the time after `"reset the"`, `10%` after `"the"`, and `0.1%` overall:
  `P_interp = (0.70 × 0.20) + (0.25 × 0.10) + (0.05 × 0.001) = 0.140 + 0.025 + 0.00005 = 0.16505`.
- When a rare 2-word history `"recalibrate thy"` has zero trigram matches (`P_3 = 0`), the model doesn't crash or go uniform — it smoothly leans on the bigram `0.25 × P(w | thy)` and unigram `0.05 × P(w)` priors!
- **Modern Equivalent**: Today, **RAG / kNN-LM / Infini-gram interpolation** uses this exact convex combination (`λ · P_LLM + (1 - λ) · P_retrieval`) to blend an LLM's general neural reasoning with exact up-to-the-minute domain phrase probabilities without retraining weights!

---

## 💡 Tips & Tricks

- **Initial Loss Sanity Check**: At step 0 of pretraining a randomly initialized LLM with vocabulary `|V|`, cross-entropy loss must equal `ln(|V|)` (e.g., `ln(128,256) ≈ 11.76`, `PPL ≈ 128,256`). If step-0 loss is `4.0` or `28.0`, your logit scaling, causal mask, or target-shift index is broken.
- **Tokenizer-Normalized Evaluation**: Whenever you ablate vocabulary sizes (e.g., `32k` vs `128k` vs `256k`), never compare per-token loss or PPL. Always log **Bits-Per-Byte (BPB)**: `(sum_of_token_NLL_in_nats / ln(2)) / total_utf8_bytes`.
- **Data Filtering with KenLM**: Before burning GPU hours pretraining an LLM on raw web scrapes, train a fast 5-gram Kneser-Ney model on high-quality reference data (Wikipedia + curated books) and filter out web documents with astronomical perplexity (keyboard mash, OCR garbage) *and* suspiciously near-1.0 perplexity (boilerplate cookie banners repeated 10,000 times).
- **Strict Split Hygiene**: Freeze tokenizers, vocabulary tables, and n-gram statistics strictly on the training split before touching validation text. Even letting test-set word frequencies decide subword merges leaks compression efficiency into validation BPB.
- **Zero-VRAM Speculative Speedup**: Before deploying a separate 1B draft neural model for speculative decoding on RAG or code-edit workloads, benchmark simple **prompt n-gram lookup** — matching the last 3 generated tokens against the user's input prompt often yields 1.8×–2.5× faster decoding for zero extra memory.

---

## ⚠️ Edge Cases & Gotchas

- **Missing `</s>` (EOS) in Loss Accounting**: If you exclude the end-of-sequence marker when training or scoring a language model, you aren't modeling sequence lengths — your probabilities across all finite strings sum to infinity instead of 1, and generation will never stop naturally.
- **Sentence-Mean vs Token-Mean Perplexity**: Averaging NLL per document first and then exponentiating overweights 3-word titles relative to 4,000-word essays. Standard LLM perplexity always sums NLL across **all tokens in the evaluation corpus** and divides by total predicted tokens before taking `exp(...)`.
- **The `<unk>` Sinkhole**: In any model that uses `<unk>`, raising the minimum frequency cutoff shrinks `|V|` and spikes `<unk>` frequency, causing perplexity to *drop* artificially while generation quality collapses into `<unk>` spam.
- **Off-by-One Target Shifting**: In next-token prediction, input `[<s>, A, B, C]` must align against targets `[A, B, C, </s>]`. Aligning `[A, B, C]` against `[A, B, C]` lets the model copy the current input token — achieving `NLL ≈ 0.001` (`PPL ≈ 1.001`) during training and outputting pure gibberish (`"The The The..."`) at inference.
- **Unseen Conditioning History (`0 / 0`)**: In unsmoothed or poorly backed-off count models, an unseen test prefix gives `count(history) = 0`, producing `0 / 0 = NaN` rather than `0.0`. Every backoff ladder must terminate at a guaranteed nonzero base distribution (unigram or uniform `1 / |V|`).
- **Sliding-Window Context Stride Cheating**: When evaluating an LLM with a 4,096-token context window on a 50,000-token book, chopping into disjoint 4,096-token chunks gives token #1 of chunk #2 zero prior context (hurting PPL). Use a sliding window (e.g., stride 512), advancing by 512 tokens each pass while **only scoring NLL on the final 512 tokens** that enjoy 3,584+ tokens of left context.

---

## 🧠 Quick Quiz

Your team compares two newly pretrained 7B checkpoints on the exact same 10-million-byte held-out validation set (`10,000,000` UTF-8 bytes):
- **Checkpoint Alpha** uses a `32,000`-token BPE tokenizer, compresses the validation set into `2,500,000` tokens, and achieves a validation cross-entropy loss of **`1.90 nats/token`** (`PPL = 6.69`).
- **Checkpoint Beta** uses a `128,000`-token BPE tokenizer, compresses the exact same validation set into `2,000,000` tokens, and achieves a validation cross-entropy loss of **`2.25 nats/token`** (`PPL = 9.49`).

Your PM wants to kill Checkpoint Beta because its perplexity (`9.49`) looks much worse than Alpha's (`6.69`). Who is actually modeling the underlying text better, and what is each model's **Bits-Per-Byte (BPB)**?

<details>
<summary>Answer</summary>

**Checkpoint Beta is significantly better!** Your PM fell into the cross-tokenizer perplexity trap.

Let's compute the total surprise across the exact same `10,000,000`-byte text:
- **Checkpoint Alpha (`32k` vocab)**:
  - Total NLL = `2,500,000 tokens × 1.90 nats/token = 4,750,000 nats`.
  - Convert nats to bits (`÷ ln(2) ≈ 0.6931`): `4,750,000 / 0.6931 = 6,853,268 bits`.
  - **Bits-Per-Byte (BPB)** = `6,853,268 / 10,000,000 = 0.685 bits/byte`.
- **Checkpoint Beta (`128k` vocab)**:
  - Total NLL = `2,000,000 tokens × 2.25 nats/token = 4,500,000 nats`.
  - Convert nats to bits (`÷ 0.6931`): `4,500,000 / 0.6931 = 6,492,569 bits`.
  - **Bits-Per-Byte (BPB)** = `6,492,569 / 10,000,000 = 0.649 bits/byte`.

Beta assigns **higher probability to the entire validation corpus** (`4.50M` nats of surprise vs `4.75M` nats — a massive 0.036 BPB win at 7B scale!) AND generates the same text in **20% fewer autoregressive decoding steps** (`2.0M` tokens vs `2.5M` tokens). Its per-token PPL looked higher solely because each 128k token carries 25% more characters of content (`5.0 bytes/token` vs `4.0 bytes/token`).

</details>
