---
title: "15 — Pretraining Data Pipelines"
description: "How trillions of raw web tokens become clean LLM training windows: HTML extraction, MinHash near-dedup, classifier filtering, document packing, EOS loss, decontamination, and mixture annealing."
section: "Data"
tags: ["pretraining", "data", "dedup", "packing", "contamination", "mixture"]
---

# 15 — Pretraining Data Pipelines

💡 **In plain English**: Raw web crawls are 97% junk. The 8-stage funnel strips HTML, dedupes (exact + fuzzy MinHash), filters with classifier models, decontaminates against benchmark items, resets EOS boundaries, packs documents end-to-end with block-diagonal masks, then resamples the mixture by *token count* rather than document count (so a 12,000-token book can't dominate 5,000 tiny recipes).

Ask any novice how to build a frontier LLM and they will talk for an hour about attention heads and activation functions. Ask a Staff Pretraining Lead what actually separated Llama-3, DeepSeek-V3, or Qwen-2.5 from mediocre models of the exact same parameter count, and they will give you a one-word answer: **data**.

Two identical 8-billion-parameter transformers trained with the exact same optimizer and GPU budget will diverge by **20 to 30 percentage points** on coding, math, and reasoning benchmarks depending purely on what happened inside the pretraining data pipeline *before* step 0. Raw internet crawls like Common Crawl are 85–90% garbage: navigation menus, cookie banners, SEO keyword farms, duplicated syndicate news, boilerplate footers repeated 50,000 times, and leaked benchmark test answers. Feed raw crawl bytes into a transformer and your expensive H100 cluster will dutifully memorize cookie consent popups while faking artificially high benchmark scores on leaked test questions.

In the "Build an LLM" pipeline, Chapter 15 bridges raw internet text and the integer batches consumed by our model in [16 — GPT from Scratch](/llm/16-gpt-from-scratch). Here you will learn how pros turn 100+ terabytes of noisy HTML into a deduplicated, quality-graded, decontaminated, and tightly packed multi-trillion-token training stream.

::request-flow{steps="Raw Crawl Archive/Extracted & Deduped Text/Quality-Graded Domains/Packed Token Windows" actions="Extract & Dedup,Filter & Decontaminate,Mix & Pack" notes="Strip HTML chrome, fix encodings, identify language, and collapse exact plus MinHash near-duplicate clusters across billions of pages.|Score documents with fast classifiers, purge leaked evaluation benchmarks via n-gram scans, and split train vs validation by document.|Upsample high-value domains (code, math, books) by token share rather than document count, and schedule late-stage high-quality annealing.|Tokenize, append explicit EOS boundary tokens, pack into fixed context windows, and enforce intra-document causal masking."}
::

::scale-bars{title="Raw 100 TB crawl surviving each filter stage" bars="Raw WARC crawl,100,25B pages (~40T raw tokens equivalent)|After text extraction and LangID,35,12.5B docs (~14T tokens)|After URL and exact dedup,21,7.5B docs (~8.4T tokens)|After fuzzy MinHash dedup,9,3.2B docs (~3.8T tokens)|After classifier filtering,3,1.0B docs (~1.2T tokens)|After decontamination and PII scrub,2.95,~0.98B docs (~1.18T clean tokens)"}
::

## Quick Thought Experiment

You are packing short tokenized documents into fixed training windows of length `T = 8` tokens. Your tokenizer uses ID `99` for `<|endoftext|>` (EOS) and ID `0` for `<|pad|>`. You have two tiny documents:
- Document A: `[12, 45, 78]` (a 3-token weather report)
- Document B: `[33, 61]` (a 2-token recipe title)

You pack them into a single row of length 8: `[12, 45, 78, 99, 33, 61, 99, 0]`.
1. Since an LLM predicts the *next* token at every slot, what are the 7 target labels inside this window?
2. Which slots **must** contribute to the cross-entropy loss, which slots **must** be masked out (ignored), and what happens at inference time if you accidentally mask out ID `99` along with ID `0`?

<details>
<summary>Check your reasoning</summary>

1. **Next-token targets**: Shift the sequence left by one position:
   - Input slot 0 (`12`) predicts target **`45`**
   - Input slot 1 (`45`) predicts target **`78`**
   - Input slot 2 (`78`) predicts target **`99` (EOS — Document A ended!)**
   - Input slot 3 (`99`) predicts target **`33` (Start of Document B)** *(Note: with intra-document masking, Document B won't attend back to A; without it, slot 3 predicts a fresh document start after EOS)*
   - Input slot 4 (`33`) predicts target **`61`**
   - Input slot 5 (`61`) predicts target **`99` (EOS — Document B ended!)**
   - Input slot 6 (`99`) predicts target **`0` (PAD — empty filler!)**

2. **Loss masking rules**:
   - Targets `45, 78, 99, 33, 61, 99` (the first 6 predictions, **including both `99` EOS targets**) **must stay active in the loss**!
   - Target `0` (slot 6 predicting `<|pad|>`, plus slot 7 which has no next token in this window) **must be masked out (`ignore_index`)**.
   - **What breaks if you mask `99` (EOS)?** If `<|endoftext|>` is excluded from the loss (a classic bug when engineers lazily set `pad_id = eos_id`), the model **never receives a single gradient telling it to predict EOS**! At inference time, your LLM will answer a question and then hallucinate endless unrelated articles forever until hitting `max_tokens`.

</details>

---

## 1. The Funnel: How 100 TB of Crawl Becomes 1 Trillion Clean Tokens

Beginners drastically underestimate the attrition ratio of web data. Let us trace realistic storage and token math through a production pretraining funnel starting from **100 TB of raw compressed WARC web archives** (~25 billion web pages):

| Pipeline Stage | Surviving Data Volume | Drop Rate at Stage | What Gets Removed & Why |
| :--- | :--- | :--- | :--- |
| **0. Raw WARC Crawl** | ~25.0B pages (~40T raw tokens equiv.) | — | Raw HTTP responses, HTML tags, inline CSS/JS, broken encodings, spam traps. |
| **1. Text Extraction & LangID** | ~12.5B docs (~14T tokens) | ~50% of pages (~65% of bytes!) | HTML boilerplate (`<nav>`, footers, ads), pages with no main body text, corrupted Mojibake, unscheduled languages. |
| **2. URL & Exact Deduplication** | ~7.5B docs (~8.4T tokens) | ~40% of remaining docs | Mirror domains, HTTP/HTTPS clones, pagination duplicates, verbatim scraped copies. |
| **3. Fuzzy Near-Deduplication** | ~3.2B docs (~3.8T tokens) | ~55% of remaining docs | Syndicated wire news, e-commerce product templates ("Buy Blue Shoes in {City}"), scraped boilerplate wrappers. |
| **4. Heuristic & Classifier Filtering** | ~1.0B docs (~1.2T tokens) | ~68% of remaining docs | SEO word-salad, adult/malware domains, repetitive machine spam, broken OCR tables, low-educational-value fluff. |
| **5. Decontamination & PII Scrub** | **~0.98B docs (~1.18T clean tokens)** | ~1–2% targeted surgical cuts | Benchmark overlap (MMLU, GSM8K, HumanEval), exposed API keys, SSNs, email/phone dumps. |

Notice the sobering math: **nearly 97% of raw web bytes vanish before training begins!** To assemble a modern **15-trillion-token** pretraining corpus (like Llama-3 or Qwen-2.5), frontier labs must ingest and filter over **80 to 100+ snapshots of Common Crawl** supplemented by curated code repositories, scientific papers, books, and synthetic textbooks.

### Extraction Trap: Not All Parsers Respect Math and Code
How you strip HTML determines whether your model can ever learn calculus or Python. Generic readability extractors tuned for news blogs routinely strip `<pre>` code blocks, collapse significant whitespace indentation, and delete LaTeX `<script type="math/tex">` formulas (`\int_0^\infty e^{-x^2} dx` vanishes into blank space!). Modern pipelines run specialized math-and-code-preserving HTML parsers (such as Resiliparse or custom DOM extractors tailored to StackOverflow, arXiv HTML, and documentation sites) so formulas and indentation survive intact.

---

## 2. Exact vs Fuzzy Near-Deduplication (MinHash LSH Math)

Why is duplicated text toxic to an LLM?
1. **Wasted FLOPs**: Training 500 times on the same WordPress footer burns millions of GPU dollars learning zero new world knowledge.
2. **Verbatim Memorization & Regurgitation**: Empirical scaling studies show that a sequence repeated 100× in pretraining is orders of magnitude more likely to be regurgitated verbatim at inference time — causing severe copyright leaks and repetitive generation loops.
3. **Double-Dipping Validation Loss**: If near-duplicates span your train and validation shards, validation loss plummets artificially while real generalization stagnates.

### Why Exact Hashing Isn't Enough — And How MinHash Works
Hashing entire documents with SHA-256 only catches 100% byte-identical twins. Change a single timestamp (`"Updated Tuesday 10:01 AM"` → `"Updated Tuesday 10:02 AM"`) and SHA-256 produces a completely unrelated hash! Yet comparing all $7.5 \text{ billion}$ documents pairwise ($O(N^2)$) would require $\sim 2.8 \times 10^{19}$ comparisons — impossible on any supercomputer.

Pros solve this in $O(N)$ linear time using **MinHash + Locality-Sensitive Hashing (LSH)**:
1. **Shingling**: Slice each document into overlapping 5-word (or 13-character for CJK) shingles. Consider two short snippets:
   - Doc 1 shingles (5 total): `{"rate limit exceeded try", "limit exceeded try again", "exceeded try again in", "try again in 5", "again in 5 seconds"}`
   - Doc 2 shingles (5 total): `{"rate limit exceeded try", "limit exceeded try again", "exceeded try again in", "try again in 10", "again in 10 seconds"}`
   - Their **Jaccard Similarity** is $\frac{|\text{Intersection}|}{|\text{Union}|} = \frac{3}{7} \approx 0.43$. On real 500-word syndicated news stories where only 1 sentence changed, Jaccard overlap exceeds **$0.85+$**!
2. **MinHash Signature**: Apply $K = 128$ independent hash functions to every shingle in a document and keep only the **minimum hash value** for each function. A massive 10,000-word article shrinks to a fixed **128-integer fingerprint** (512 bytes), and mathematically, the probability that two documents share the exact same minimum hash equals their Jaccard similarity!
3. **LSH Banding**: Chop the 128 hashes into $b = 16$ bands of $r = 8$ rows each. Two documents become candidate duplicates if *any single band* of 8 integers matches identically (probability of collision at Jaccard $s$ is $1 - (1 - s^8)^{16}$: near **0.1%** for unrelated docs at $s=0.3$, jumping sharply to **99.8%** for near-copies at $s=0.85$!). Connected clusters collapse down to a single clean copy.
4. **Substring Dedup (Suffix Arrays)**: Even MinHash misses a 3-sentence boilerplate legal disclaimer pasted inside otherwise different 2,000-word articles. Frontier pipelines additionally run **exact substring deduplication** to excise repeated 50-token spans directly out of documents without throwing away the unique surrounding prose.

---

## 3. Quality Filtering: How Today's Pipelines Differ from Legacy Rules

Early pipelines relied purely on brittle hand-written heuristics. Today, data filtering itself uses small fast classifiers and synthetic rewriting. Compare the evolution:

| Technique | How It Works | Compute Cost | When Pros Use It Today | Failure Mode if Misused |
| :--- | :--- | :--- | :--- | :--- |
| **Rule-Based Heuristics** *(C4 / Gopher rules)* | Drops docs failing stopword counts, punctuation ratios, line lengths, or n-gram repetition (>20% duplicate 3-grams). | Ultra-cheap CPU pass (~minutes per TB). | **Stage-1 coarse sieve** on raw crawls before running heavier filters. | Ruthlessly deletes valid Python/C++ source code ("too many `{};` symbols!"), CSV tables, poetry, and non-English text! |
| **KenLM Reference Perplexity** *(CCNet / LLaMA-1)* | Trains a fast 5-gram statistical language model on Wikipedia; drops web pages with abnormally high perplexity. | Fast CPU pass. | Filtering gibberish OCR scans and broken encodings per language. | **Kills domain diversity!** Tough quantum physics papers and specialized Rust code have high Wikipedia perplexity; flat poetry spam has low perplexity. |
| **Model-Based Quality Classifiers** *(FineWeb-Edu / Llama-3 / DeepSeek)* | Prompts an LLM to grade 500k docs (`0–5` educational/reasoning quality), then distills a tiny fast classifier (fastText / BGE-small) to score billions of docs. | Moderate GPU/CPU pass (~1% of pretraining FLOPs). | **Gold-standard Stage-2 filter today**; unlocks massive MMLU & STEM jumps at 10× fewer tokens. | Over-filtering exclusively for "textbook tone" starves the model of casual dialogue, humor, fiction, and messy real-world log troubleshooting. |
| **Synthetic Rephrasing & Augmentation** *(Phi / Cosmopedia / Nemotron)* | Uses a strong LLM to rewrite high-fact but ugly web pages into clear step-by-step explanations, Q&A, and code tutorials. | High inference FLOPs, amortized across future model generations. | Boosting reasoning density and rescuing token-starved niche STEM/coding domains. | Model collapse / style homogenization if synthetic data lacks diverse seed documents from real human web sources. |

---

## 4. Document Packing, Attention Masking & Loss Accounting

Once documents pass filtering and tokenization, documents vary wildly in length — from a 40-token StackOverflow comment to a 90,000-token book chapter. GPU matrix multiplications demand dense rectangular batches of shape `(Batch_Size, Context_Length)`, such as `(B, 8192)`.

### Why Naive Padding Wastes Half Your Supercomputer
Suppose your average web page is 900 tokens long, and you place one document per 8,192-token row, filling the remaining 7,292 slots with `<|pad|>`. **Nearly 89% of your GPU matrix-multiply FLOPs are wasted computing zeros on empty padding!**

### Stream Packing vs Intra-Document Masking
Instead, pros **pack** documents end-to-end into a continuous token stream separated by `<|endoftext|>` (`EOS`) and slice solid 8,192-token bricks with **~0% wasted slots**:
`[Doc_1 tokens ...] [EOS] [Doc_2 tokens ...] [EOS] [Doc_3 start ...]`

### Concrete Packed-Window Walkthrough: Standard vs Intra-Document Masking

To visualize why modern pretraining pipelines reset both **attention masks** and **RoPE position indices** at document boundaries, compare how an 8-token packed window containing two short documents (`Doc A`: 3 tokens + `EOS`, `Doc B`: 3 tokens + `EOS`) looks to the transformer:

| Window Slot | Token Content | Legacy Stream Packing (`pos_id` & Sees What?) | Modern Intra-Doc Packing (`pos_id` & Sees What?) | Next-Token Target (`Y`) | Active in Loss? |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **Slot 0** | `DocA_0` (`" Rust"`) | `pos=0` · Sees `[0]` | `pos=0` · Sees `[0]` | `DocA_1` (`" owns"`) | **Yes** |
| **Slot 1** | `DocA_1` (`" owns"`) | `pos=1` · Sees `[0..1]` | `pos=1` · Sees `[0..1]` | `DocA_2` (`" memory"`) | **Yes** |
| **Slot 2** | `DocA_2` (`" memory"`) | `pos=2` · Sees `[0..2]` | `pos=2` · Sees `[0..2]` | `<EOS>` (`ID 99`) | **Yes (Teaches Stop!)** |
| **Slot 3** | `<EOS>` (`ID 99`) | `pos=3` · Sees `[0..3]` | `pos=3` · Sees `[0..3]` | `DocB_0` (`" Bake"`) | **Masked / Ignored!** *(Unrelated doc start!)* |
| **Slot 4** | `DocB_0` (`" Bake"`) | `pos=4` · Sees `[0..4]` *(Leaks Rust into Baking!)* | **`pos=0` · Sees `[4]` ONLY!** | `DocB_1` (`" at"`) | **Yes** |
| **Slot 5** | `DocB_1` (`" at"`) | `pos=5` · Sees `[0..5]` *(Leaks Rust!)* | **`pos=1` · Sees `[4..5]` ONLY!** | `DocB_2` (`" 350F"`) | **Yes** |
| **Slot 6** | `DocB_2` (`" 350F"`) | `pos=6` · Sees `[0..6]` *(Leaks Rust!)* | **`pos=2` · Sees `[4..6]` ONLY!** | `<EOS>` (`ID 99`) | **Yes (Teaches Stop!)** |
| **Slot 7** | `<EOS>` (`ID 99`) | `pos=7` · Sees `[0..7]` | `pos=3` · Sees `[4..7]` | *(Next window / Pad)* | **Masked / Ignored** |

Look at **Slot 3 → Slot 4** in the modern column:
1. Why mask the loss when `<EOS>` predicts `DocB_0` (`" Bake"`)? Because in a randomly shuffled web corpus, predicting that a Rust programming tutorial is immediately followed by the word `" Bake"` is **pure incompressible uniform entropy**! Keeping that cross-document transition in the loss injects noisy random gradients into `<EOS>` representations; masking out the `EOS → NextDoc_0` transition while **keeping `DocLast → EOS` active** teaches clean document termination without noisy cross-topic guesses.
2. Notice how resetting `pos=0` at Slot 4 guarantees `Doc B` experiences the exact same RoPE positional angles (`0, 1, 2`) during packed pretraining as it will when a user prompts the model starting at `pos=0` in production!

| Packing Strategy | How Attention Behaves | Throughput / Utilization | Quality & Long-Context Impact |
| :--- | :--- | :--- | :--- |
| **Naive Padding** | 1 doc per row, padded to `T=8192`. | Terrible (~15–40% real tokens); massive wasted compute. | Clean boundaries, but prohibitively expensive at scale. |
| **Concatenated Stream Packing (Standard Causal Mask)** | Full lower-triangular causal mask across the whole `8192` window; `Doc_2` *can* see `Doc_1` tokens before `[EOS]`. | **100% token density**; standard dense FlashAttention kernel. | Classic GPT-2/3 default. Works well at 2k–4k context, but teaches mild cross-document attention noise and pollutes RoPE relative distances when extending to 128k context! |
| **Packed + Intra-Document Block-Diagonal Masking** *(Modern Default)* | Tokens packed to 100% density, **plus** variable-length FlashAttention (`cu_seqlens`) resets both attention and RoPE position IDs (`0, 1, 2...`) at every `[EOS]`! | **~99–100% token density** *and* faster attention (smaller sub-triangles!). | **Modern frontier standard (Llama-3, Qwen, DeepSeek).** Zero cross-document contamination; clean RoPE position starts (`pos=0`) on every document! |

---

## 5. Mixture Weights, Upsampling Limits & Late-Stage Annealing

A natural internet crawl is roughly ~80% general web prose, <3% clean source code, and <1% rigorous math. If you train on those natural proportions, your LLM will chat fluently and fail miserably at coding and logic. Modern pretraining deliberately **re-weights the domain mixture** — and crucially, **mixture weights are defined in tokens, never document counts**! (Because 1 book document = 120,000 tokens while 1 web Q&A = 350 tokens, a "5% books by document count" config secretly hijacks 65% of your training tokens!)

Consider a balanced modern **10-trillion-token** pretraining mixture:

| Domain Source | Clean Available Pool | Target Mixture Share | Tokens Consumed | Effective Epochs Seen | Why This Weight Is Chosen |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **Filtered General Web** | 9.0T tokens | **50%** | 5.0T tokens | ~0.56 epochs | Broad world knowledge, entities, idioms, multilingual breadth. |
| **Source Code & PRs** | 1.1T tokens | **22%** | 2.2T tokens | **2.0 epochs** | Massive transfer boost to formal logic, structured output, and agentic tool use — even on non-coding prompts! |
| **STEM, Math & arXiv** | 0.45T tokens | **13%** | 1.3T tokens | **~2.9 epochs** | Multi-step symbolic reasoning, equations, scientific precision. |
| **Books & Long-Form** | 0.5T tokens | **8%** | 0.8T tokens | ~1.6 epochs | Narrative coherence and long-range 32k–128k dependency tracking. |
| **Encyclopedic & Synthetic** | 0.25T tokens | **7%** | 0.7T tokens | **2.8 epochs** | High-fact density and clean pedagogical explanations. |

**The 4-Epoch Repetition Cliff**: Notice we upsampled Math ~2.9× (2.9 epochs). Can we just repeat a tiny 10B-token golden math dataset 100 times (100 epochs)? **No!** Scaling-law experiments demonstrate that repeating the exact same tokens beyond **~4 epochs** yields rapidly diminishing returns and soon degrades validation loss through overfitting and memorization.

**Two-Stage Curriculum & Data Annealing**: Instead of repeating golden data 20 times from step 0, modern runs use **curriculum annealing** during the final 5–10% of pretraining (while learning rate decays toward zero, as detailed in [18 — Optimizers, Schedules, and Dynamics](/llm/18-optimizers-schedules-and-dynamics)). During the last ~500B tokens, the pipeline dials noisy web down to ~15% and shifts 85% of tokens into unseen high-grade encyclopedias, textbook math, audited code, and long-context 64k–128k documents. This sharpens factual accuracy and reasoning right as weights settle into their final basin.

---

## 6. Evaluation Contamination: Why High Scores Can Be Fake

Suppose you release a 7B model claiming 82% on GSM8K math — beating a 70B rival! Two days later, external auditors prove your model fails completely when the numbers in GSM8K word problems are changed from `"12 apples"` to `"17 apples"`. What happened? GitHub repositories, Medium blogs, and HuggingFace dataset viewers in your web crawl contained verbatim copies of the GSM8K test set!

As explored further in [32 — Evaluation, Benchmarks, and Contamination](/llm/32-evaluation-benchmarks-and-contamination), pretraining pipelines must enforce strict **pre-training decontamination**:
- Build an index of **all target benchmark test sets** *before* packing training shards.
- Strip any training span sharing a **13-gram word overlap** (or 50-character overlap for code/CJK) with any benchmark question or reference answer (ignoring ultra-common phrases that appear >100 times across general web).
- **Split your internal validation set at the URL / domain / repository cluster level *before* MinHash and *before* packing** — never by randomly sampling 0.1% of already-packed token windows!

### Worked 13-Gram Decontamination Walkthrough

How does n-gram decontamination catch leaked benchmarks without deleting ordinary English phrases? Trace three candidate web spans against a GSM8K test item (`"Natalia sold clips to 48 of her friends in April, and then she sold half as many clips in May."` — 20 words, yielding eight overlapping 13-word windows):

| Web Crawl Document Span | Longest Match Against Benchmark Index | Corpus Frequency of Matched 13-Gram | Pipeline Action & Consequence |
| :--- | :--- | :--- | :--- |
| **Blog post**: *"Question 1: Natalia sold clips to 48 of her friends in April, and then she..."* | **Full 13-gram match** (`8/8` windows hit) | Rare (`< 10` web hits) | **Excise span (±200 tokens) or drop page** — direct test-set leak neutralized! |
| **Math forum**: *"...in April, and then she sold half as many clips in May. How many..."* | **13-gram match** (`3/8` windows hit) | Rare (`< 10` web hits) | **Excise span** — catches partial quote & answer key discussion! |
| **News article**: *"...according to the committee report published on Tuesday morning in New York City..."* | Matches boilerplate prompt wrapper 13-gram | Ultra-common (`> 5,000` web hits) | **Exempted via high-frequency allowlist** — preserves general English fluency without deleting valid news! |

Note what 13-gram overlap **cannot** catch: if a user translates GSM8K into Spanish or asks an LLM to paraphrase `"Natalia sold clips to 48 friends"` into `"Marcus gave stickers to 48 classmates"`, zero 13-grams match! Frontier teams add **dense embedding similarity scans** (e.g., cosine similarity `> 0.88` against benchmark items) as a second decontamination shield.

---

## 💡 Tips & Tricks

- **Audit Reject Logs by Hand**: Every time you add a filter, inspect **100 randomly accepted** and **100 randomly rejected** documents across English, code, math, and non-Latin languages. Overzealous symbol filters have silently deleted 80% of C++ and LaTeX corpora in real corporate runs!
- **Global Shuffling Across Shards**: Web crawls store pages grouped by domain or crawl timestamp. If you pack and stream shards without a **global document shuffle**, your optimizer spends Tuesday training exclusively on legal PDFs and Wednesday exclusively on Reddit comments — causing violent loss spikes and catastrophic forgetting!
- **Deterministic Resumable Data Loaders**: On a 60-day pretraining run, hardware crashes are guaranteed. Your data pipeline must map every `(global_step, microbatch_rank)` deterministically to exact token offsets so resuming from checkpoint `step=142,000` never double-trains on steps `0..142,000` or skips unvisited shards.
- **Carry Remainder Tails Across Shards**: When slicing a packed stream into `8192`-token windows, carry leftover document tails smoothly into the next window rather than truncating the end of every document — otherwise your LLM disproportionately misses conclusions, closing braces `}`, and bibliographies!
- **Track Token Consumption Telemetry Live**: Log actual **tokens consumed per domain**, **EOS frequency per window**, and **bits-per-byte validation loss per domain** (Web-Val, Code-Val, Math-Val) separately every 500 steps so a subtle regression in math doesn't hide inside flat aggregate web loss.

---

## ⚠️ Edge Cases & Gotchas

- **Window-Level Train/Val Split Leakage**: If you concatenate a 40,000-token book into five 8,192-token windows `[W1, W2, W3, W4, W5]` and *then* randomly assign 1% of windows to validation, `W1, W2, W4, W5` land in train while `W3` lands in validation! Your model memorizes the author's exact character names and prose style from surrounding chapters, faking low validation perplexity. **Always split before packing.**
- **Off-By-One Target Alignment Bug**: If your dataloader accidentally feeds `inputs = window[0:8192]` and `targets = window[0:8192]` (forgetting the `+1` shift so slot $t$ predicts slot $t$ instead of $t+1$), cross-entropy loss plummets to `0.0001` in 50 steps! Beginners celebrate a miracle; pros immediately recognize label identity leakage.
- **Shared `PAD == EOS` Token Amnesia**: Setting `pad_token_id = eos_token_id` and passing `ignore_index = pad_token_id` to cross-entropy silently zeros out gradients on every single real `<|endoftext|>` boundary in the dataset. The resulting base model becomes physically incapable of stopping generation.
- **Whitespace Shingling Failure on CJK Languages**: Running 5-word whitespace shingling on Chinese, Japanese, or Thai text (which do not separate words with spaces!) treats an entire 300-character sentence as a single "word", causing MinHash near-dedup to miss 95% of duplicated CJK pages. Use character-level or tokenizer-subword shingles for space-free scripts.
- **HTML Parser Version Drift Mid-Project**: Upgrading an HTML extraction library between Dataset v1 and Dataset v2 subtly changes newline spacing around headings and lists. If you evaluate Dataset v2 checkpoints on a Dataset v1 validation shard, validation loss jumps upward even on a *better* model because you are measuring whitespace formatting drift! Pin and version-lock your cleaner alongside your tokenizer.
- **RoPE Position Pollution in Unreset Packed Streams**: If you pack 20 short 400-token documents into an 8,192-token window *without* resetting RoPE position indices (`0..399`, then `0..410`...) and *without* intra-document masking, 95% of document beginnings are trained starting at random high RoPE indices like `pos=6412`, while at inference time every user prompt starts at `pos=0`! Resetting position IDs per packed document eliminates this train/serve mismatch.

---

## 🧠 Quick Quiz

Your team finishes pretraining a 7B model on 2 trillion tokens. Looking at the metrics, three puzzling anomalies appear:
1. Aggregate validation perplexity looks phenomenal, yet on real coding tests the model writes Python functions that abruptly cut off right before the `return` statement, and in chat tests it never emits `<|endoftext|>`.
2. Although your config file explicitly specified `mixture = {"web": 0.70, "code": 0.25, "books": 0.05}`, your model knows obscure 19th-century novels by heart while failing basic JavaScript syntax.
3. Checking your telemetry logs reveals:
   - Your mixture sampler picked **documents** with probabilities `0.70 / 0.25 / 0.05`.
   - Your filter pipeline dropped any page where `non_alphabetic_char_ratio > 0.22`.
   - Your document packer truncated any document longer than `4,096` tokens *Wait — actually*, for short docs it padded windows with `ID 2` (`<|endoftext|>`) and set `loss_ignore_index = 2`, while for code files over 80 lines it dropped the leftover tail shard chunks!

Break down the exact pipeline failures behind all of these symptoms!

<details>
<summary>Answer</summary>

Four classic data-pipeline bugs compounded here:

1. **Code Wiped Out by Alphabetic Heuristic Filter**: Source code — especially JavaScript/C++/JSON full of `{}();=>[]` — easily exceeds a 22% non-alphabetic character ratio! Your coarse prose heuristic silently purged most real code files *before* mixture sampling even ran, leaving mostly plain-text READMEs in the `"code"` bucket.
2. **Sampling Mixture by Document Count Instead of Token Count**: A single book document averages ~80,000–120,000 tokens, whereas a surviving web page or short code snippet averages ~500–800 tokens (a **150× length gap**!). Sampling 5% books *by document count* meant books actually hijacked **over 85% of all training tokens**, repeating the small book pool for dozens of epochs (hence verbatim 19th-century novel memorization!) while starving code and web.
3. **Shared `PAD == EOS` (`ID 2`) Masked Out Stop Training**: Using `<|endoftext|>` (`ID 2`) as your padding filler and setting `loss_ignore_index = 2` masked out every genuine end-of-document target across all 2 trillion tokens. The model never learned when to emit EOS.
4. **Dropping Remainder Tails Biasing Against Endings**: Consistently discarding leftover tail chunks at window/shard boundaries starved the model of file endings (`return` statements, closing blocks) relative to file headers and imports.

**Pro Fix**: Exempt code shards from prose punctuation filters (use syntax/AST or code-trained classifiers instead), sample mixtures strictly by **post-filter token counts**, separate `pad_id` from `eos_id` so EOS stays in the loss, and carry remainder tokens across packed windows with intra-document causal masking.

</details>

---

Now that we have clean, tokenized, tightly packed `(Batch, Sequence_Length)` integer windows ready to stream onto GPUs, it is time to trace every tensor shape, matrix dimension, residual stream, and parameter count of the transformer itself in [16 — GPT from Scratch](/llm/16-gpt-from-scratch).
