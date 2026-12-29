---
title: "01 — Introduction and the LLM Stack"
description: "What a Large Language Model actually computes, how pretraining, SFT, alignment, and serving fit together, and the concrete memory and compute budgets that govern every LLM build."
section: "Foundations"
tags: ["introduction", "llm-stack", "next-token", "pretraining", "alignment", "inference", "vram-math"]
---

# 01 — Introduction and the LLM Stack

Imagine your team deploys a polished customer-support assistant. A user asks about returning an opened laptop after forty-five days. In crisp, empathetic prose, the model invents a "60-Day Hassle-Free Electronics Guarantee" that has never existed at your company.

A beginner blames the prompt or assumes a corrupt row exists inside the model's "knowledge database." A Staff LLM Engineer knows something much simpler and much deeper: **there is no database inside an LLM**. At its core, a language model is a mathematical function that takes a sequence of integer token IDs and outputs one raw score for every possible *next* token in a fixed vocabulary. Everything we call intelligence, reasoning, coding, hallucination, or chat behavior emerges from repeating that single next-token scoring step—shaped across distinct stages of data curation, pretraining, supervised fine-tuning, preference alignment, and decoding.

If you want to build your own LLM—or debug, fine-tune, quantize, and serve an existing one without guessing—you must first hold the entire stack in your head and know exactly what each stage computes, what artifact it produces, and what breaks when you skip or misconfigure a stage.

::request-flow{steps="Raw Text/Token IDs/Logit Scores/Sampled Token" actions="Tokenize,Forward Pass,Decode & Append" notes="Input text 'The refund policy' enters the serving boundary. The neural network itself never sees letters or words.|A deterministic tokenizer splits text into subword pieces and maps them to integer IDs such as [464, 15220, 4088].|Embeddings, causal attention layers, and feed-forward networks produce one score (logit) for every token in a 128,000-entry vocabulary.|A sampler converts logits to probabilities, picks one winning ID (say 318 for ' is'), appends it to the sequence, and repeats."}
::

::scale-bars{title="Softmax sampling distribution for the toy 4-token vocab" bars="the 8.9,~9 of 100 runs pick ID 0|cat 2.7,~3 of 100 runs|sat 80.4,greedy pick - top score|[.] 8.1,~8 of 100 runs yield 'the cat.'"}
::

## Quick Thought Experiment

Suppose an LLM has a tiny 4-token vocabulary: ID 0 is `"the"`, ID 1 is `"cat"`, ID 2 is `"sat"`, and ID 3 is `"."`. You feed the context `"the cat"` (IDs `[0, 1]`) into the model, and at the final position it outputs four raw logit scores: `[0.2, -1.0, 2.4, 0.1]`.

If you run this same model ten times with standard temperature sampling (`temperature = 1.0`), will it always emit `"sat"`? And does the model ever generate a whole sentence in a single forward pass?

<details>
<summary>Check your reasoning</summary>

**No to both.**

First, an autoregressive LLM **never outputs a full sentence in one pass**. One forward pass produces scores for **one single next token**. Generating a 50-token paragraph requires running the generation step 50 sequential times, feeding each newly chosen token back into the input sequence.

Second, raw logits `[0.2, -1.0, 2.4, 0.1]` convert via softmax into probabilities of roughly **8.9%** (`"the"`), **2.7%** (`"cat"`), **80.4%** (`"sat"`), and **8.1%** (`"."`). Only **greedy decoding** (always picking the highest score) guarantees `"sat"` 100% of the time. Under temperature sampling, about 8 times out of 100 the model will legitimately pick `"."`, producing `"the cat."`, and nearly 9 times out of 100 it will pick `"the"`, producing `"the cat the"`. Fluency is a probability distribution over next tokens, not certainty.

</details>

## 1. What an LLM Actually Computes

Strip away chat interfaces, system prompts, and agent frameworks, and a causal (decoder-only) language model reduces to one clean input-output contract:

- **Input**: A sequence of *T* integer token IDs, where each ID sits between `0` and `V - 1` (*V* is the vocabulary size, typically 32,000 to 256,000 in modern models).
- **Parameters**: A fixed set of learned floating-point numbers (weights), often 1 billion to 400+ billion of them, arranged into embedding tables, attention projections, normalization scales, and feed-forward matrices.
- **Output**: A 2D table of raw unnormalized scores called **logits** with dimensions **T rows by V columns**.

Why does the model output *T* rows of scores instead of just one row for the end of the prompt? Because every prefix inside your sequence is simultaneously predicting its own next token under a **causal rule** (position *t* is only allowed to look at tokens `0` through `t`, never future tokens).

Let us trace a concrete 4-token sequence `"Refund policy is strict"` mapped to IDs `[10, 25, 8, 92]` with a vocabulary size *V* = 50,000:

| Position *t* | Input Token Seen at *t* | Context Visible to Position *t* | What Row *t* of the Output Logits (50,000 scores) Predicts | Used During Pretraining? | Used During Live Generation? |
|---|---|---|---|---|---|
| **0** | `10` (`"Refund"`) | `[10]` | Score for every vocab token following `"Refund"` (target: `25`) | **Yes** — compared against gold ID `25` | **No** (computed during prefill to populate KV cache, logit discarded) |
| **1** | `25` (`" policy"`) | `[10, 25]` | Score for every vocab token following `"Refund policy"` (target: `8`) | **Yes** — compared against gold ID `8` | **No** (logit discarded) |
| **2** | `8` (`" is"`) | `[10, 25, 8]` | Score for every vocab token following `"Refund policy is"` (target: `92`) | **Yes** — compared against gold ID `92` | **No** (logit discarded) |
| **3** | `92` (`" strict"`) | `[10, 25, 8, 92]` | Score for every vocab token following `"Refund policy is strict"` | **Yes** (if a 5th token exists in training block) | **Yes — this final row picks the brand-new token!** |

Notice the profound efficiency trick hiding in that table. During **training**, feeding a single chunk of 4,096 tokens does not give the optimizer 1 training example—it gives **4,095 simultaneous next-token supervision signals** in one parallel matrix pass! During **inference**, however, only the final row (`t = T - 1`) predicts the unknown future token you actually care about appending next.

## 2. Why Next-Token Prediction Builds a World Model

Beginners often dismiss next-token prediction as "glorified autocomplete." How could guessing the next word teach a network grammar, Python syntax, medical reasoning, or chess?

Consider what it actually takes to minimize prediction error (cross-entropy loss) across trillions of diverse human documents:

1. **Syntax & Local Structure**: To assign high probability to `"are"` instead of `"is"` in *"The keys to the old wooden cabinet on the top floor ___"*, the network must track plural subject-verb agreement across ten intervening words.
2. **Code & Formal State Tracking**: To predict the exact variable name after `return` at the bottom of a 60-line function, the network's internal representations must track variable types, control-flow branches, and loop invariants.
3. **Facts, Reasoning & Latent Intent**: If a mystery paragraph describes three suspects and ends with *"Therefore, the culprit could only have been ___"*, whichever set of internal weights successfully deduces the culprit achieves lower prediction loss than a network that only memorizes surface word pairs.

During training, whenever the model assigns only `0.01` probability to the true next token observed in the text, cross-entropy penalizes it heavily (`-ln(0.01) = 4.605` nats of loss). Gradient descent nudges billions of weights slightly so that, next time a similar context appears, the observed continuation receives higher probability. There is no separate "grammar module" or "fact table"—**compressing human text well enough to predict the next token forces general-purpose representations to form inside the weights**.

## 3. Training vs. Inference: Two Completely Different Regimes

Although training and inference execute the exact same forward math through the transformer layers, everything around that forward pass changes dramatically. Confusing the two is the #1 source of bugs and miscalculations in early LLM work.

| Dimension | Training Regime | Inference (Serving) Regime |
|---|---|---|
| **Weight State** | Mutable — updated every optimizer step | Frozen — strictly read-only |
| **Input Prefix Source** | **Teacher Forcing**: model always sees the ground-truth human tokens, even if its previous prediction was wrong | **Autoregressive Self-Conditioning**: model must condition on its *own* previously sampled tokens |
| **Parallelism Across Time** | All *T* tokens in a training sequence are processed **simultaneously in parallel** | Prompt prefill is parallel, but output generation is **strictly sequential** (1 token at a time) |
| **Dominant Hardware Bottleneck** | **Compute-bound** (Matrix-Multiply FLOPs on Tensor Cores) + activation VRAM | Prefill is compute-bound; Decode is **Memory-Bandwidth-bound** (hauling gigabytes of weights from HBM to SRAM just to emit 1 token) |
| **Intermediate State Saved** | Every layer's intermediate **activations** must be retained (or recomputed) for the backward pass | Activations are discarded immediately, except past **Keys and Values (KV Cache)** kept to avoid re-reading the prompt |
| **Primary Failure Modes** | Loss spikes, FP16/BF16 NaNs, data leakage, overfitting, MoE router collapse | Hallucination, exposure bias snowballs, KV cache OOM, chat template mismatch, high Time-Per-Output-Token (TPOT) |

Look closely at the **Teacher Forcing vs. Self-Conditioning** row. During training, if a document reads *"Paris is the capital of France"*, and at *"capital of"* the untrained model thinks `"Spain"` is most likely, training records the loss against `"France"`—and at the very next token position still feeds the true word `"France"`! At inference time, no teacher rescues the model. Once the sampler accidentally emits an unusual or false token, that token becomes permanent context for every subsequent step, causing errors to snowball. (We examine this *exposure bias* deeply in [Chapter 08](/llm/08-lstms-grus-and-seq2seq) and [Chapter 28](/llm/28-decoding-and-sampling).)

💡 **In plain English**: Training is a classroom with answer keys. Inference is a pop quiz with no answer key—one wrong guess becomes the context you must live with.

### Worked Step-by-Step Trace: Teacher Forcing vs. Autoregressive Decode

To feel this gap mechanically, watch how the exact same 4-token sentence `"The refund window closed"` (IDs `[10, 42, 88, 95]`, followed by `<eos>` ID `2`) flows through the exact same frozen weights during a training check versus live generation:

| Clock Step | Mode | Token IDs Fed Into Model | Model's Top-2 Predictions at Final Slot | What Happens Next | GPU Utilization Profile |
|---|---|---|---|---|---|
| **Single Pass** | **Training** | `[10, 42, 88, 95]` (all 4 fed **at once**) | Slot 0→`42` (ok), Slot 1→`19` (`"policy"`, wrong!), Slot 2→`95` (ok), Slot 3→`2` (ok) | Cross-entropy penalizes Slot 1 (`-ln p[88]`), yet Slot 2 **still received true token `88`** (`"window"`), not `"policy"`! | **High (~60% MFU)**: big dense matrix-matrix multiplies across all `B × T` tokens |
| **Decode Step 1** | **Inference** | `[10, 42]` (`"The refund"`) | `19` (`"policy"`, 55%), `88` (`"window"`, 30%) | Sampler picks `19` (`"policy"`). There is no ground truth to override it! | **Prefill = Compute-bound** |
| **Decode Step 2** | **Inference** | `[10, 42, 19]` (`"The refund policy"` — `10, 42` read from KV cache) | `31` (`"allows"`, 62%), `95` (`"closed"`, 4%) | Conditioned on `"policy"`, the distribution shifts completely! Sampler picks `"allows"`. | **Decode = Bandwidth-bound** (reads all 14 GB weights just for 1 token!) |
| **Decode Step 3** | **Inference** | `[10, 42, 19, 31]` (`"The refund policy allows"`) | `704` (`"60-day"`, 48%), `512` (`"returns"`, 39%) | A single 55%-vs-30% coin flip at Step 1 steered the trajectory into an invented 60-day guarantee! | **Decode = Bandwidth-bound** |

This trace exposes why "training loss went down" never guarantees safe product behavior on its own: small uncertainties at pivotal branching tokens steer the entire downstream continuation into new regions of probability space.

## 4. The Six-Stage Industrial LLM Pipeline (And How Today's Techniques Differ)

If someone asks, *"How do I build an LLM today?"*, the honest answer is that nobody trains one monolithic objective and ships it. A modern LLM passes through distinct stages, and how frontier teams execute each stage has evolved sharply over the past few years:

| Build Stage | Legacy Approach (2018–2022) | Modern Frontier Approach (Today) | What You Get & What Breaks If You Skip This Stage |
|---|---|---|---|
| **1. Tokenizer & Data** ([Ch 14](/llm/14-tokenization)–[15](/llm/15-pretraining-data-pipelines)) | Small 32k–50k BPE vocab (GPT-2/Llama 1); basic URL/heuristic text scraping | **100k–256k byte-level BPE** with digit splitting; model-based quality filtering, fuzzy MinHash dedup, synthetic math/code injection | **Artifact**: Clean token stream. **If broken**: Non-English text and code bloat by 3× in token length; leaked test sets fake high benchmark scores. |
| **2. Model Architecture** ([Ch 09](/llm/09-attention-from-first-principles)–[13](/llm/13-transformer-blocks-norms-residuals-ffns), [21](/llm/21-mixture-of-experts)) | Dense decoder with Learned/Sinusoidal positions, Post-LayerNorm, GELU, and full Multi-Head Attention (MHA) | **Pre-RMSNorm + SwiGLU + RoPE/YaRN** + **Grouped-Query Attention (GQA)** or **MLA**, often sparse **fine-grained Mixture-of-Experts (MoE)** | **Artifact**: Untrained network blueprint. **If legacy**: MHA explodes KV cache RAM at 128k context; learned positions hard-crash past training length. |
| **3. Pretraining** ([Ch 16](/llm/16-gpt-from-scratch)–[20](/llm/20-scaling-laws-and-compute-budgets)) | Kaplan scaling (giant parameter count trained on 300B tokens in FP16 with loss scalers) | **Inference-optimal overtraining** (e.g., 7B–8B model trained on 10T–15T tokens) in **BF16 or FP8** with Warmup-Stable-Decay (WSD) schedules | **Artifact**: **Base Model**. **If shipped raw**: Ask *"How do I bake bread?"* and it may reply *"2. How do I boil pasta? 3. How do I..."* like a web quiz! |
| **4. Supervised Fine-Tuning (SFT)** ([Ch 24](/llm/24-supervised-fine-tuning-and-chat-templates)–[25](/llm/25-lora-qlora-and-peft)) | Short crowd-written single-turn QA pairs without strict role delimiters | **Multi-turn chat templates** with special tokens, **assistant-only loss masking**, tool-call traces, and LoRA/QLoRA for domain adaptation | **Artifact**: **Instruct/Chat Model**. **If prompt loss isn't masked**: Model learns to imitate human typos and hallucinate user turns. |
| **5. Alignment & Reasoning RL** ([Ch 26](/llm/26-alignment-rlhf-dpo-grpo)–[27](/llm/27-distillation-and-synthetic-data)) | Complex 4-model PPO RLHF on human helpfulness rankings only | **DPO** for lightweight offline preference tuning + **GRPO with verifiable rewards** (unit tests, math checkers) for multi-step reasoning | **Artifact**: **Aligned / Reasoning Model**. **If skipped**: Model follows formatting instructions yet remains sycophantic, unsafe, or brittle on multi-step logic. |
| **6. Compression & Serving** ([Ch 28](/llm/28-decoding-and-sampling)–[31](/llm/31-serving-slos-and-production-inference)) | Naive static FP16 batching; waiting for longest request in batch to finish | **FP8 / INT4 (AWQ)** quantization + **Continuous Batching + PagedAttention + Prefix Caching + Speculative Decoding** | **Artifact**: **Production API**. **If naive**: GPU compute utilization sits below 15% while VRAM crashes from fragmented KV caches. |

Notice how cleanly this table diagnoses our opening story about the invented 60-day laptop refund policy! Nothing in **Pretraining**, **SFT**, or **Alignment** gave the model live access to your company's current policy document—and alignment without **Retrieval Grounding ([Chapter 34](/llm/34-retrieval-tools-and-agents))** and **Abstention Calibration ([Chapter 33](/llm/33-hallucination-safety-and-robustness))** rewards fluent, helpful-sounding answers even when parametric memory lacks the fact.

### What Does Building an LLM "From First Principles" Really Mean?

When newcomers ask *"How do I build my own LLM?"*, they often confuse three completely different engineering goals. Knowing which tier you are executing prevents burning six months on the wrong problem:

| Engineering Goal | What You Build From Scratch | What You Reuse | Compute & Data Scale | Why Engineers Do This |
|---|---|---|---|---|
| **1. Architectural Mastery Build** | Tokenizer, causal attention, RoPE, SwiGLU, loss-masked trainer, KV-cached sampler, mini DPO loop | Clean public text/code slice (1B–10B tokens) | 1–8 GPUs for hours/days (`10M–300M` params) | **Understand every gear mechanically** so no bug at 70B scale is ever a black box |
| **2. Specialized Domain Foundation / Continued Pretraining** | Domain data pipeline, decontamination suite, custom tokenizer extension or continued pretraining + SFT/GRPO recipe | Proven architecture blueprint (Llama/Qwen/DeepSeek style) or open base weights | 32–512 GPUs (`1B–14B` params, `100B–2T` domain tokens) | Beat generalist frontier models on proprietary codebases, legal/medical corpora, or low-latency on-device budgets |
| **3. Product Post-Training & Serving System** | Domain SFT datasets, verifiable RL rewards, LoRA/QLoRA adapters, RAG grounding, INT4/FP8 serving SLOs, slice evals | Strong open-weight base or instruct checkpoint | 1–16 GPUs | Ship reliable, low-latency, domain-accurate production systems in weeks rather than months |

Every single concept in this 36-chapter curriculum serves **all three tiers simultaneously**: the exact same EOS mask bug, RoPE frequency limit, BF16 master-weight precision rule, and KV cache bandwidth bottleneck governs a 25M mastery model and a 400B production cluster.

## 5. Concrete Back-of-the-Envelope Numbers: Why Training Takes 6× More VRAM Than Serving

A newcomer often asks: *"A 7-billion-parameter model quantized to 4-bit runs smoothly on my 8 GB laptop. Why do I need a cluster of 80 GB GPUs just to pretrain or full-fine-tune that exact same 7B model?"*

Pros answer this in thirty seconds with exact byte arithmetic. Memorize this mental ledger—you will use it in every architecture meeting:

Let us take a **7 Billion (`7 × 10^9`) parameter dense model** using the modern mixed-precision standard (**BF16** forward/backward at **2 bytes per number**, paired with **FP32** master weights and AdamW optimizer states at **4 bytes per number**):

| Memory Consumer | Precision & Bytes per Param | Exact Math for a 7B Model | Total VRAM Required | Needed During Full Training? | Needed During BF16 Inference? |
|---|---|---|---|---|---|
| **1. Model Weights** | BF16 (2 bytes) | `7B × 2 bytes` | **14 GB** | Yes | **Yes (14 GB)** |
| **2. Gradients** | BF16 (2 bytes) | `7B × 2 bytes` | **14 GB** | Yes (1 grad per weight) | No (`0 GB`) |
| **3. FP32 Master Weights** | FP32 (4 bytes) | `7B × 4 bytes` | **28 GB** | Yes (prevents tiny updates rounding to zero) | No (`0 GB`) |
| **4. AdamW First Moment (*m*)** | FP32 (4 bytes) | `7B × 4 bytes` | **28 GB** | Yes (running average of gradients) | No (`0 GB`) |
| **5. AdamW Second Moment (*v*)** | FP32 (4 bytes) | `7B × 4 bytes` | **28 GB** | Yes (running average of squared gradients) | No (`0 GB`) |
| **Static Subtotal (Before Any Data!)** | **16 bytes/param (train) vs 2 bytes (infer)** | `7B × 16` vs `7B × 2` | **112 GB (Train)** vs **14 GB (Infer)** | **112 GB** *(84 GB if master weights fuse into states)* | **14 GB** *(~3.5–4 GB in INT4!)* |

Pause on that result: **before you feed a single token of training data**, just holding a 7B model's weights, gradients, and AdamW optimizer states consumes **84 GB to 112 GB of VRAM**—already overflowing a single 80 GB H100 GPU!

And once you feed a batch of long sequences (say batch size 4 at 8,192 tokens), two very different dynamic memory costs kick in:
- **In Training**: Every intermediate activation tensor across all 32 layers must stay alive until the backward pass finishes, easily adding another **30 GB to 100+ GB** unless you turn on **Activation Checkpointing** ([Chapter 19](/llm/19-mixed-precision-accumulation-checkpointing)).
- **In Serving**: You need zero gradients and zero optimizer states, so weights take just **14 GB** in BF16 (or **~4 GB** in 4-bit AWQ). Instead, your dynamic budget goes to the **KV Cache** ([Chapter 11](/llm/11-multi-head-attention-masks-and-kv-cache)), which grows linearly with sequence length and concurrent active users.

This single arithmetic table explains why **ZeRO/FSDP sharding**, **BF16 mixed precision**, **LoRA/QLoRA** (which freezes the base weights so you only pay the 16-byte AdamW tax on 1% adapter weights!), and **4-bit serving quantization** exist. None of them are academic gimmicks; all of them are direct responses to the 16-bytes-per-parameter wall.

## 6. Tokens, Context Windows, and the Illusion of Memory

One final foundational truth separates pros from beginners: **an LLM is completely stateless between forward passes**.

When you have a 20-turn conversation with a chatbot, the neural network did not "remember" turn 1 inside its weights. Instead, the application server kept a transcript array in ordinary RAM and re-sent turns 1 through 19 prepended to turn 20 on the next request (reusing cached KV tensors on the GPU when prefix caching is active).

Suppose your model has an 8,192-token context limit, and a conversation reaches 9,000 tokens:
- If the serving layer naively **left-truncates** (drops the oldest 808 tokens), your **system prompt and safety instructions at token 0 vanish silently**. On turn 21, the assistant suddenly forgets its persona and formatting rules—not because "alignment wore off," but because those tokens were literally sliced off the front of the input array.
- Even inside the window, special role delimiters matter mathematically. To a fine-tuned model, `<|im_start|>user\nRefund?<|im_end|>\n<|im_start|>assistant\n` and `User: Refund?\nAssistant:` map to completely different integer ID sequences. Serve an aligned model with the wrong chat template, and you push it out of its fine-tuned distribution, making a frontier checkpoint behave like an erratic base model.

## 7. The Three Real Bottlenecks of Building an LLM: Compute, Data, and Honest Evals

Newcomers obsess over minor layer tweaks—wondering whether changing hidden width from `4,096` to `4,224` will unlock reasoning. Veteran LLM leads know that once you adopt a clean modern baseline (Pre-RMSNorm, SwiGLU, RoPE, GQA), **95% of your project's success or failure is decided by three non-architectural bottlenecks**:

### Bottleneck 1: Compute FLOPs (`C ≈ 6 × N × D`)

Pretraining a dense transformer of **N** parameters on **D** tokens requires roughly **`6 × N × D` floating-point operations** (`2ND` for the forward pass + `4ND` for the backward pass computing both activation and weight gradients).

Let us plug real numbers into `6ND` so you can immediately price any LLM build:

| Model Scale | Parameter Count (*N*) | Training Token Budget (*D*) | Total Compute (`6 × N × D` FLOPs) | Approximate H100 GPU-Hours (at ~400 TFLOPS sustained BF16) | Who Builds at This Tier |
|---|---|---|---|---|---|
| **Tiny Educational GPT** | `25 Million` | `1 Billion` tokens | `1.5 × 10^17` FLOPs | **~0.1 H100-hours** (~6 minutes on 1 H100, or a few hours on laptop GPU) | Solo learner verifying end-to-end stack |
| **Compact Domain Small LM** | `1.5 Billion` | `300 Billion` tokens | `2.7 × 10^21` FLOPs | **~1,875 H100-hours** (~3 days on a single 32-GPU node) | Startups & research labs building specialized vertical models |
| **Overtrained 8B Open-Weights** | `8 Billion` | `15 Trillion` tokens | `7.2 × 10^23` FLOPs | **~500,000 H100-hours** (~24 days on 1,024 H100 GPUs) | Frontier open-weight teams optimizing cheap serving |
| **Frontier Flagship Dense/MoE** | `70B–400B` active/total | `15–30+ Trillion` tokens | `6 × 10^24` to `3 × 10^25` FLOPs | **4M to 20M+ H100-hours** (multi-thousand-GPU clusters for months) | Major foundation model labs |

Because `6ND` grows relentlessly, you never debug your data pipeline, tokenizer, or loss masking at 8B scale—you prove every single invariant on a **25M–125M proxy model** first ([Chapter 20](/llm/20-scaling-laws-and-compute-budgets)), where mistakes cost two dollars instead of two million!

### Bottleneck 2: Data Quality & Domain Mix

A next-token predictor can only compress structure that actually exists in its training distribution:
- Feed 5 trillion tokens of noisy, duplicated SEO spam and broken HTML, and a 70B model will underperform a 3B model trained on deduplicated textbooks, verified code repositories, and synthetic step-by-step math explanations.
- Worse, **duplicate clusters distort capacity**: if an identical MIT license header or cookie banner appears 40 million times in your crawl, the optimizer spends disproportionate weight capacity driving loss to `0.0001` on that boilerplate at the expense of rare reasoning patterns.
- **Domain mix dictates emergent strengths**: boosting code and mathematical proofs from 5% to 30% of pretraining tokens noticeably sharpens multi-step logical tracking even on non-code prose tasks.

### Bottleneck 3: Honest, Uncontaminated Evaluation

The easiest person to fool in LLM development is yourself:
- If an open benchmark like GSM8K or MMLU was discussed on thousands of GitHub pages and Reddit threads scraped into your pretraining crawl, your model can score **82%** by memorized completion—and then score **31%** when you rewrite the exact same grade-school math problems with fresh names and numbers!
- Furthermore, a single aggregate loss number hides **slice failures**: overall validation perplexity might improve by `0.04` while JSON tool-call reliability completely broke or long-context recall past token `16,000` dropped to zero ([Chapter 32](/llm/32-evaluation-benchmarks-and-contamination)).

### Where You Go From Here

You now hold the master map of the LLM stack. Before moving into Chapter 02, keep these five core mental invariants locked in:

1. **IDs In, Logits Out**: No matter how sophisticated an agent or reasoning system appears on the surface, the neural core always maps a sequence of *T* integer token IDs to a `T × V` table of next-token scores.
2. **Parallel Supervision vs. Sequential Generation**: Training evaluates all *T* prefix positions simultaneously under teacher forcing (compute-bound), whereas decoding samples one new token at a time conditioned on its own prior choices (memory-bandwidth-bound).
3. **Six Distinct Stages, Six Distinct Failure Modes**: Data/Tokenization, Architecture, Pretraining, SFT, Alignment/RL, and Serving each modify a different object. Prompting cannot fix a broken chat template, and SFT cannot replace live retrieval for rapidly changing facts.
4. **The 16-Byte vs. 2-Byte Memory Cliff**: Full mixed-precision AdamW training requires roughly **16 bytes per parameter** (`112 GB` static for a 7B model before activations), whereas BF16 serving requires **2 bytes per parameter** (`14 GB`) and INT4 serving requires **~0.6 bytes** (`~4.2 GB`) plus KV cache.
5. **Stateless Execution**: Everything the model "remembers" in a conversation lives inside the current token window (and its precomputed KV cache), making context budgeting and truncation rules first-class product architecture decisions.

In the next three chapters of **Part I**, we open the engine hood:
- **[Chapter 02 — Math for Language Models](/llm/02-math-for-language-models)** turns tensors, broadcasting, max-shifted softmax, log-sum-exp, and cross-entropy gradients into rock-solid numerical intuition.
- **[Chapter 03 — Neural Networks and Backpropagation](/llm/03-neural-networks-and-backpropagation)** traces how linear projections, SwiGLU gates, and residual highways carry gradients across 80+ layers without vanishing.
- **[Chapter 04 — Training Loops, Loss, and Stability](/llm/04-training-loops-loss-and-stability)** assembles shifted batches, AdamW moments, gradient accumulation, clipping, and NaN forensics into a bulletproof training loop.

## 💡 Tips & Tricks

- **VRAM Math Shortcut**: For standard mixed-precision pretraining with AdamW, multiply parameter count by **16 bytes** (`12 bytes` for optimizer + master weights, `2` for BF16 weights, `2` for BF16 gradients) to get static memory before activations. For BF16 inference, multiply by **2 bytes** plus KV cache; for INT4 inference, multiply by **~0.6 bytes** (0.5 bytes + scale overhead) plus KV cache.
- **Separate the Four Levers**: When model output looks wrong, immediately isolate which lever owns the failure: **Weights** (base vs. SFT vs. aligned capability), **Tokenizer/Template** (wrong special tokens or truncation), **Context Grounding** (missing retrieved facts), or **Sampler** (temperature too high or broken stop token). Never retune weights to fix a template bug.
- **Inspect Token IDs, Not Strings**: Whenever a chat or fine-tuning pipeline misbehaves, log the exact integer token ID list of one example alongside its decoded pieces. Invisible whitespace merges, duplicate `<bos>` tokens, and missing `<eos>` IDs jump right off the screen in integer form.
- **Always Know Your Stage**: Label every experiment artifact explicitly as `base`, `sft`, `dpo/grpo`, or `quantized-serve`. Evaluating a raw `base` checkpoint on a chat benchmark—or running few-shot continuation prompts wrapped inside a chat template—produces meaningless numbers.
- **Compute vs. Bandwidth Awareness**: Remember that **prefill** (reading a 4,000-token prompt) is parallel and **compute-bound**, whereas **decode** (emitting 200 answer tokens one by one) is sequential and **memory-bandwidth-bound**. Optimizations that speed up prefill often do nothing for decode token-per-second speed, and vice versa.
- **Freeze Honest Evals Before Day One**: Hash and quarantine your validation and test documents before fitting your tokenizer or running your first baseline. Data contamination is the easiest way to fool yourself into thinking a small model reasoned when it merely recited.

## ⚠️ Edge Cases & Gotchas

- **Base Model Continuation Trap**: Prompting a raw pretrained base model with *"Explain quantum computing to a ten-year-old."* often yields *"Explain relativity to a high-schooler. Explain calculus to a college freshman."* Mechanically, the base model saw a sentence that looked like line 1 of a homework worksheet on the internet and predicted lines 2 and 3. It needs SFT (or few-shot completion structure) to know an answer is expected.
- **SFT Prompt-Loss Leakage**: During supervised fine-tuning on `[User Prompt] + [Assistant Answer]`, if you compute cross-entropy loss across *all* positions instead of masking out the User Prompt tokens, gradient descent trains the model to predict noisy user questions and typos. On short answers paired with huge prompts, 90% of gradient signal gets wasted imitating the user.
- **EOS Amnesia (Infinite Generation)**: An LLM only stops generating early when it assigns high probability to a designated End-of-Sequence (`<eos>` or `<|im_end|>`) token ID and the serving engine halts upon seeing that ID. If your SFT dataset strips `<eos>` off training targets—or your serving config watches for token `2` when chat tuning used token `128009`—the model rambles past the answer and starts hallucinating fake `"User:"` turns until hitting the hard `max_tokens` ceiling.
- **Silent Left-Truncation Amnesia**: Naive chat wrappers slice `tokens[-max_context:]` when conversations grow long. The very first thing chopped off is index `0..300`—your system prompt, tool definitions, and guardrails. Always pin system instructions or reject/summarize overflow explicitly.
- **Train-Loss vs. Free-Running Generation Skew**: Watching validation perplexity drop smoothly guarantees better single-step teacher-forced predictions, *not* coherent 500-token generations. Minor probability mass assigned to repetitive loops or formatting glitches only reveals itself when you run multi-step autoregressive sampling during evaluation checkpoints.
- **Tokenizer Fertility Shock Across Languages**: A prompt of 100 words in English might take 130 tokens, whereas the exact same meaning in an underrepresented script—or dense JSON/hex strings—can shatter into 600 byte-level tokens. That silently cuts effective context window by 4.5× and multiplies latency and cost by 4.5×.

## 🧠 Quick Quiz

You fine-tune an 8-billion-parameter base model on 50,000 high-quality customer-support dialogues. Training loss drops smoothly, and held-out validation perplexity improves every epoch. Yet when you test the model live in your chat UI, two bizarre behaviors occur on almost every query:
1. After giving a helpful three-sentence answer, the model immediately writes `"Customer: Thanks, what about shipping?"` and proceeds to answer its own imaginary customer until hitting the 1,024-token limit.
2. Occasionally on the very first turn, it responds in a raw web-article tone instead of your assistant persona.

Based on the LLM stack, which two specific boundary bugs explain both symptoms?

<details>
<summary>Answer</summary>

1. **Broken EOS / Turn-End Stop Token Contract**: The model continuing past its answer to roleplay `"Customer:"` is classic **EOS mismatch or omission**. Either the end-of-turn special token (such as `<|im_end|>`) was stripped or masked out of the loss during SFT—so the model never learned to emit a stop signal after completing an assistant turn—or the serving engine was not configured to register that specific turn-end token ID as a generation stop sequence, forcing the sampler to keep predicting what naturally follows an assistant turn in a multi-turn transcript (another user turn!).
2. **Train/Serve Chat Template Mismatch**: Slipping back into raw base-model web-article continuations indicates the live chat UI is formatting prompts differently from SFT training (for example, sending plain `"User: ...\nAssistant:"` strings or omitting a required leading `<|bos|>` / system block that was always present in SFT). Because the token ID sequence no longer matches the SFT trigger distribution, the weights fall back to their pretrained document-continuation prior.

</details>
