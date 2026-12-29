---
name: LLM Architecture & Engineering
category: AI
icon: "ph:brain"
order: 15
title: "How to Build, Train, Align, and Serve an LLM"
description: "A 36-chapter conceptual guide to building modern language models end to end: numerical foundations, tokenization, attention, modern transformers, pretraining at scale, SFT, RLHF/DPO/GRPO alignment, quantization, high-throughput serving, and production evaluation."
---

# How to Build, Train, Align, and Serve an LLM

What actually happens inside a Large Language Model, and what do you need to master to design, train, align, and serve one like a Staff LLM Architect?

Most resources split into two frustrating extremes: high-level metaphors that hide how the machine actually works, or thousand-line PyTorch scripts where boilerplate obscures the underlying math and systems trade-offs. This 36-chapter track takes a third path: **100% concept-first engineering**. Every mechanism—from BPE subword merges and Rotary Position Embeddings (RoPE) to AdamW memory budgets, Grouped-Query Attention (GQA), DeepSeek-style Multi-Head Latent Attention (MLA), Direct Preference Optimization (DPO), Group Relative Policy Optimization (GRPO), and PagedAttention serving—is unpacked through **plain-English mental models, worked small-number math in prose and tables, side-by-side comparisons of legacy vs. modern techniques, and real production failure modes**.

## What This Track Is & Who You Become

By the end of this curriculum, you will not view an LLM as a mysterious black box or a hosted API endpoint. You will hold the complete blueprint of a modern language model in your head:

- **You can size any architecture on the back of an envelope**: Given a parameter count, hidden dimension, head layout, and context window, you can calculate exact weight memory, training VRAM (weights + gradients + FP32 optimizer states + activations), and per-token KV cache footprint.
- **You know how modern LLM techniques differ from older ones**: You can explain why frontier models moved from Sinusoidal embeddings to RoPE and YaRN, from Post-LayerNorm to Pre-RMSNorm, from ReLU/GELU to SwiGLU, from Multi-Head Attention to GQA and MLA, from Dense blocks to fine-grained Mixture-of-Experts (MoE), and from PPO-based RLHF to DPO and verifiable-reward GRPO.
- **You can diagnose what broke when a run fails**: Whether a pretraining run spikes into NaNs at step 4,000, an MoE router collapses onto two experts, an SFT chat model refuses to stop generating, or a 4-bit quantized model loses reasoning accuracy on outlier channels, you will recognize the exact mechanical cause and know the fix.

## Interactive Architecture Sizing Lab

Start by exploring how a single sequence flows through a causal decoder. The embedding table converts each integer token ID into a dense vector of width *d*. Each transformer block mixes information across earlier positions (attention) and transforms features per token (feed-forward network). Finally, the unembedding projection produces one raw score (logit) for every entry in the vocabulary.

::residual-diagram{title="Pipeline of one causal decoder forward pass" layers="Token IDs|T integers|B × T;Embed|Lookup row E[id]|B × T × d;Block 1…L|Attention + FFN add|shape unchanged;Final RMSNorm|Unit RMS for logits|B × T × d;LM Head|Unembedding dot product|B × T × V;Logits|One score per vocab token|B × T × V"}
::

::model-lab
::

**Try this mental experiment** · Double the hidden width from 128 to 256. Notice that the embedding table doubles in parameter count (vocabulary × width), whereas the transformer block weights **quadruple** because every projection matrix grows along both its input and output dimensions. Next, hold the width steady and quadruple the context length: parameter memory barely flinches, yet attention work and runtime KV cache memory surge. Follow the [attention mechanics](/llm/09-attention-from-first-principles), inspect the [complete decoder blueprint](/llm/16-gpt-from-scratch), and connect those numbers directly to [production serving capacity](/llm/31-serving-slos-and-production-inference).

## The Complete Map of How an LLM Is Built

Building a production-grade LLM is not a single training job—it is a six-stage industrial pipeline where every stage transforms a distinct artifact and hands strict invariants to the next:

::request-flow{steps="Data & Tokenizer/Pretrained Base/Post-Trained Chat/Production Engine" actions="Clean & Pretrain,SFT & Align,Quantize & Serve" notes="Raw web, code, and book corpora are filtered, deduplicated, and compressed into integer subword IDs (32k–256k vocab).|Trillions of tokens train a causal transformer via next-token cross-entropy, producing a base model that predicts document continuations.|Curated instruction dialogues (SFT) and preference or verifiable-reward runs (DPO/GRPO) shape the base model into a reliable assistant.|Weights are compressed (FP8/INT4 AWQ) and deployed behind continuous batching, PagedAttention KV caches, and safety guardrails."}
::

| Pipeline Stage | What Goes In | What Comes Out | Key Modern Techniques | Classic Failure Mode if Misconfigured |
|---|---|---|---|---|
| **1. Data & Tokenization** | Raw web text, code, math, multilingual corpora | Clean packed token streams + frozen subword vocabulary | Byte-level BPE, MinHash/LSH dedup, quality classifiers, document-boundary masking | Train/serve tokenizer skew, leaked evaluation benchmarks, inefficient fertility on code or non-Latin scripts |
| **2. Architecture & Attention** | Untrained tensor blueprint and parameter budget | Initialized causal decoder (Dense or MoE) | Pre-RMSNorm, SwiGLU, RoPE/YaRN, GQA or MLA, FlashAttention, fine-grained MoE | Exploding residual variance at depth, quadratic OOM on long context, MoE router collapse |
| **3. Pretraining at Scale** | Packed token batches + thousands of GPU-hours | **Base Model** (strong world model, zero chat manners) | BF16/FP8 mixed precision, AdamW with warmup + cosine/WSD decay, activation checkpointing, Chinchilla vs. inference-optimal token budgets | FP16 overflow NaNs, loss spikes from high learning rate, undertrained oversized weights |
| **4. Post-Training (SFT & Alignment)** | Base model + instruction traces, preferences, verifiable tasks | **Aligned Assistant / Reasoning Model** | Loss-masked SFT, strict chat templates, LoRA/QLoRA adapters, DPO, RLHF, GRPO with verifiable rewards | Missing prompt loss mask (model imitates user), EOS token amnesia (infinite rambling), reward hacking |
| **5. Quantization & High-Throughput Serving** | Aligned checkpoint + latency/throughput SLOs | Low-latency token stream under strict TTFT & TPOT budgets | FP8, INT4 AWQ/GPTQ, KV cache paging (PagedAttention), continuous batching, prefix caching, speculative decoding | Outlier-channel accuracy collapse in naive INT4, KV cache fragmentation OOM, prefill starving decode |
| **6. Evaluation, Grounding & Safety** | Served model + adversarial & domain test suites | Verified, grounded, production-monitored LLM system | Slice-based evals, decontamination checks, pass@k, RAG grounding, tool-call schemas, layered guardrails | Benchmark memorization masquerading as reasoning, sycophancy, over-refusal, prompt-injected tool calls |

## The Beginner-to-Pro Roadmap

1. **Master the numerical and optimization core first (Chapters 01–04)**: Do not rush past softmax stability, cross-entropy gradients, backprop gains, and AdamW memory math. Every 70B training crash traces back to a violation of these four chapters.
2. **Understand why Transformers won by seeing what broke before them (Chapters 05–13)**: Trace N-grams, embedding geometry, and recurrent bottlenecks so that scaled dot-product attention, causal masks, RoPE, Pre-RMSNorm, and SwiGLU click as inevitable engineering solutions rather than arbitrary formulas.
3. **Treat Tokenization and Data as first-class architecture (Chapters 14–15)**: A model can never see characters—only token IDs. Learn how BPE merges shape arithmetic, multilingual cost, and context length before looking at full GPT assembly.
4. **Connect Pretraining math to Scale (Chapters 16–23)**: Follow how initialization, learning-rate schedules, BF16 mixed precision, scaling laws, Mixture-of-Experts, and long-context extensions turn a toy decoder into a frontier foundation model.
5. **Bridge from Base Model to Product (Chapters 24–36)**: Study how SFT, LoRA, DPO/GRPO, sampling algorithms, KV-cached serving engines, quantization, and rigorous evaluations turn raw next-token probabilities into trustworthy systems.
6. **Test yourself on every prediction block**: Every chapter opens with a thought experiment and closes with a realistic diagnostic quiz. Pause and form your own answer before expanding the solution—active prediction is what builds Staff-level intuition.

## Prerequisites

- **Zero programming or framework setup required**: You do not need Python, PyTorch, CUDA, or a GPU to take this course. Every concept, architecture trade-off, and equation is taught directly in plain language and concrete worked tables.
- **Basic arithmetic**: Comfort with addition, multiplication, exponents, averages, and percentages. All vector, matrix, probability, and logarithm ideas are built gently from scratch in [Chapter 02](/llm/02-math-for-language-models).
- **Curiosity about how things actually work**: A willingness to trace small concrete numbers (like 3 tokens with 4 features) by hand so large numbers (128,000 tokens with 8,192 features) make complete intuitive sense.
- **Companion tracks**: Pair this course with [Prompt Engineering](/prompt-engineering) to master steering aligned models from the outside, and [System Design & Architecture](/architecture) to design surrounding distributed infrastructure.

## Curriculum

### Part I — Foundations & Training Mechanics

| # | Topic | Why It Matters |
|---|---|---|
| 01 | [Introduction and the LLM Stack](/llm/01-introduction-and-the-llm-stack) | What an LLM actually computes, teacher forcing vs. autoregressive generation, the 6-stage build pipeline, and back-of-the-envelope VRAM math. |
| 02 | [Math for Language Models](/llm/02-math-for-language-models) | Tensor axes, matrix multiplication shapes, broadcasting traps, max-shifted softmax, log-sum-exp, and cross-entropy loss with real numbers. |
| 03 | [Neural Networks and Backpropagation](/llm/03-neural-networks-and-backpropagation) | Linear projections, ReLU vs. GELU vs. SwiGLU gates, chain-rule gradient flow, vanishing/exploding Jacobian products, and parameter counting. |
| 04 | [Training Loops, Loss, and Stability](/llm/04-training-loops-loss-and-stability) | Shifted token batches, document-level split hygiene, SGD vs. AdamW moment states, global gradient clipping, accumulation math, and NaN forensics. |

### Part II — Sequence Models & Representation Geometry

| # | Topic | Why It Matters |
|---|---|---|
| 05 | [Language Modeling and N-grams](/llm/05-language-modeling-and-ngrams) | Autoregressive probability chains, perplexity intuition, sparsity explosions, and why pure count tables hit a wall. |
| 06 | [Embeddings and Representation Geometry](/llm/06-embeddings-and-representation-geometry) | How discrete IDs become dense vectors, dot product vs. cosine similarity, anisotropy, and weight-tying trade-offs. |
| 07 | [Recurrent Networks and BPTT](/llm/07-recurrent-networks-and-bptt) | Sequential hidden states, unrolling across time, why repeated matrix multiplication destroys long-range gradients, and GPU serialization limits. |
| 08 | [LSTMs, GRUs, and Seq2Seq](/llm/08-lstms-grus-and-seq2seq) | Additive cell-state highways, gating mechanics, exposure bias, and the fixed-vector bottleneck that directly motivated attention. |

### Part III — Attention & Modern Transformer Architecture

| # | Topic | Why It Matters |
|---|---|---|
| 09 | [Attention from First Principles](/llm/09-attention-from-first-principles) | Queries, keys, values, why variance forces `1/√d_k` scaling, attention weight tables by hand, and softmax saturation. |
| 10 | [The Transformer Architecture](/llm/10-the-transformer-architecture) | The residual stream mental model, encoder vs. causal decoder dataflow, and how attention + FFN sublayers cooperate. |
| 11 | [Multi-Head Attention, Masks, and KV Cache](/llm/11-multi-head-attention-masks-and-kv-cache) | Parallel subspace heads, causal and padding masks, KV cache memory math, and MHA vs. MQA vs. GQA vs. MLA comparisons. |
| 12 | [Positional Encodings](/llm/12-positional-encodings) | Why attention is permutation-equivariant without positions, Sinusoidal vs. ALiBi vs. RoPE rotations, and context extrapolation via YaRN. |
| 13 | [Transformer Blocks: Norms, Residuals, FFNs](/llm/13-transformer-blocks-norms-residuals-ffns) | Post-LN vs. Pre-LN gradient highways, LayerNorm vs. RMSNorm math, SwiGLU dimension sizing (`8d/3`), and modern Llama/DeepSeek block anatomy. |

### Part IV — Tokenization & Pretraining Data

| # | Topic | Why It Matters |
|---|---|---|
| 14 | [Tokenization](/llm/14-tokenization) | Tracing BPE merges step by step, WordPiece vs. Unigram, byte fallbacks, vocabulary size trade-offs, digit splitting, and train/serve skew. |
| 15 | [Pretraining Data Pipelines](/llm/15-pretraining-data-pipelines) | Web filtering, exact and fuzzy MinHash deduplication, sequence packing with document masks, domain mixing, and benchmark decontamination. |

### Part V — Pretraining a Foundation Model

| # | Topic | Why It Matters |
|---|---|---|
| 16 | [GPT End-to-End Architecture Blueprint](/llm/16-gpt-from-scratch) | Tracing a complete causal decoder from token IDs to sampled text, exact parameter/FLOP accounting, and architectural sanity checks. |
| 17 | [Initialization and Residual Scaling](/llm/17-initialization-and-residual-scaling) | Variance preservation across depth, `1/√(2N)` residual branch scaling, embedding scale traps, and surviving step zero at 80+ layers. |
| 18 | [Optimizers, Schedules, and Dynamics](/llm/18-optimizers-schedules-and-dynamics) | Linear warmup mechanics, Cosine vs. Warmup-Stable-Decay (WSD) schedules, critical batch size, weight decay exclusions, and loss-spike recovery. |
| 19 | [Mixed Precision, Accumulation, and Checkpointing](/llm/19-mixed-precision-accumulation-checkpointing) | FP32 vs. FP16 vs. BF16 vs. FP8 bit layouts, master weights, activation memory explosion, recomputation trade-offs, and deterministic resumption. |

### Part VI — Scaling Laws, MoE & Long Context

| # | Topic | Why It Matters |
|---|---|---|
| 20 | [Scaling Laws and Compute Budgets](/llm/20-scaling-laws-and-compute-budgets) | `6ND` FLOP math, Kaplan vs. Chinchilla 20-tokens-per-parameter optimality, and why modern small models deliberately overtrain for inference cost. |
| 21 | [Mixture of Experts (MoE)](/llm/21-mixture-of-experts) | Total vs. active parameters, top-k routing, auxiliary vs. auxiliary-loss-free load balancing, shared/fine-grained experts, and router collapse. |
| 22 | [Long Context and Efficient Attention](/llm/22-long-context-and-efficient-attention) | FlashAttention SRAM tiling IO math, sliding-window attention, ring attention across devices, and progressive RoPE context extension. |
| 23 | [Encoder, Decoder, and Encoder-Decoder Families](/llm/23-encoder-decoder-families) | Bidirectional encoders (BERT), causal decoders (GPT/Llama), span-corruption Seq2Seq (T5), and choosing the right architecture for embeddings vs. generation. |

### Part VII — Post-Training: SFT, PEFT & Alignment

| # | Topic | Why It Matters |
|---|---|---|
| 24 | [Supervised Fine-Tuning and Chat Templates](/llm/24-supervised-fine-tuning-and-chat-templates) | Special control tokens, assistant-only loss masking, multi-turn packing, EOS stopping mastery, and preventing catastrophic forgetting. |
| 25 | [LoRA, QLoRA, and PEFT](/llm/25-lora-qlora-and-peft) | Low-rank `B × A` matrix math, rank and alpha scaling, why targeting all linear layers beats Q/V-only, NF4 base weights, and adapter merging pitfalls. |
| 26 | [Alignment: RLHF, DPO, and GRPO](/llm/26-alignment-rlhf-dpo-grpo) | Bradley-Terry reward models, 4-model PPO memory pressure, DPO closed-form preference shifts, KL divergence leashes, and GRPO verifiable-reward reasoning. |
| 27 | [Distillation and Synthetic Data](/llm/27-distillation-and-synthetic-data) | Logit KD vs. sequence-level reasoning traces, rejection sampling, diversity collapse, and training compact models that punch above their size. |

### Part VIII — Quantization & High-Throughput Inference Systems

| # | Topic | Why It Matters |
|---|---|---|
| 28 | [Decoding and Sampling](/llm/28-decoding-and-sampling) | Greedy vs. beam search failure modes, temperature scaling, top-k, nucleus (top-p), min-p dynamic thresholds, and structured constrained decoding. |
| 29 | [Inference Systems: KV Cache, Batching, Speculation](/llm/29-inference-systems-kv-batching-speculation) | Compute-bound prefill vs. memory-bandwidth-bound decode, continuous batching, PagedAttention virtual memory, radix prefix caching, and speculative decoding math. |
| 30 | [Quantization and Compression](/llm/30-quantization-and-compression) | Weight-only vs. weight-activation quantization, outlier activation channels, AWQ vs. GPTQ vs. FP8, KV cache quantization, and post-quantization evals. |
| 31 | [Serving, SLOs, and Production Inference](/llm/31-serving-slos-and-production-inference) | TTFT vs. TPOT trade-offs, chunked prefill, prefill/decode disaggregation, tensor vs. pipeline parallelism, admission control, and capacity planning. |

### Part IX — Evaluation, Safety, Agents & System Blueprints

| # | Topic | Why It Matters |
|---|---|---|
| 32 | [Evaluation, Benchmarks, and Contamination](/llm/32-evaluation-benchmarks-and-contamination) | Perplexity limits, multiple-choice log-prob traps, pass@k variance, LLM-as-a-judge biases, n-gram/semantic decontamination, and slice-level scorecards. |
| 33 | [Hallucination, Safety, and Robustness](/llm/33-hallucination-safety-and-robustness) | Why next-token models hallucinate under uncertainty, confidence calibration, refusal vs. over-refusal tuning, prompt injection mechanics, and defense-in-depth. |
| 34 | [Retrieval, Tools, and Agents](/llm/34-retrieval-tools-and-agents) | Parametric vs. non-parametric memory, chunking and hybrid reranking failure modes, tool-use state machines, context budget discipline, and error recovery loops. |
| 35 | [Debugging Training and Inference](/llm/35-debugging-training-and-inference) | Master triage playbooks for sudden NaNs, plateaued loss, silent quality regressions, broken chat templates, quantized degradation, and latency spikes. |
| 36 | [Architecture Blueprints and End-to-End Case Studies](/llm/36-exercises-and-capstone-projects) | Complete conceptual design drills, VRAM/FLOP sizing exercises, failure-mode autopsies, and end-to-end LLM build blueprints from raw corpus to production SLOs. |
