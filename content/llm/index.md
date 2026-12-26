---
name: LLM from Scratch
category: AI
icon: "ph:brain"
order: 15
title: "LLM from Scratch — Build, Train, Align, and Serve"
description: "A 36-chapter curriculum for building language models from first principles: math, RNNs, attention, transformers, tokenization, pretraining, scaling, fine-tuning, alignment, quantization, inference systems, evaluation, and capstone projects."
---

# LLM from Scratch — Build, Train, Align, and Serve

A code-first curriculum for engineers who want to understand language models well enough to implement one. Each chapter uses small, tricky examples, explained failures, and the exact mechanics behind RNNs, attention, transformers, training, alignment, and serving.

## Design your first model

Start with a single sequence. The embedding turns each token ID into a row of features. Each causal block mixes that row with earlier context. The final row supplies one score per candidate token.

::model-lab
::

**Try it** · Double the width from 128 to 256. The embedding table doubles, while the block weights quadruple because each projection grows in two dimensions. Increase context instead and check which memory cost changes.

Follow the [attention calculation](/llm/09-attention-from-first-principles), [build the decoder](/llm/16-gpt-from-scratch), then [plan serving capacity](/llm/31-serving-slos-and-production-inference).

## How to Use This Course

1. **Read sequentially** (01 → 36) if your goal is to build a model yourself.
2. **Run every example** in Python. Most snippets need only the standard library, NumPy, or PyTorch.
3. **Predict first**, then open the answer. The prediction blocks are the core of the course.
4. **Build the GPT in chapter 16** after you finish transformers, then return to scaling, alignment, and serving.
5. **Do the capstone in chapter 36** only after you can train, sample, and evaluate a tiny model end to end.

## Prerequisites

- Comfortable Python: functions, classes, lists, and reading stack traces.
- High-school algebra plus a willingness to relearn vectors, matrices, and probability in chapter 02.
- A machine that can run PyTorch on CPU. A GPU helps from chapter 16 onward, but the first half of the course does not require one.
- Optional: the [Python](/python) course if you need a language refresher, and [Prompt Engineering](/prompt-engineering) after you can serve a model.

## Curriculum

### Part I — Foundations

| # | Topic | Why It Matters |
|---|---|---|
| 01 | [Introduction and the LLM Stack](/llm/01-introduction-and-the-llm-stack) | What an LLM actually computes, the training-to-serving pipeline, and the mistakes that waste the first month. |
| 02 | [Math for Language Models](/llm/02-math-for-language-models) | Vectors, matmul, softmax, cross-entropy, and the numerical traps that silently break training. |
| 03 | [Neural Networks and Backpropagation](/llm/03-neural-networks-and-backpropagation) | Layers, activations, computational graphs, and gradients you can check by hand. |
| 04 | [Training Loops, Loss, and Stability](/llm/04-training-loops-loss-and-stability) | Batches, AdamW, clipping, NaNs, and the loop every later chapter reuses. |

### Part II — Sequence Models

| # | Topic | Why It Matters |
|---|---|---|
| 05 | [Language Modeling and N-grams](/llm/05-language-modeling-and-ngrams) | Next-token prediction, perplexity, smoothing, and why count models fail. |
| 06 | [Embeddings and Representation Geometry](/llm/06-embeddings-and-representation-geometry) | Token vectors, cosine similarity, anisotropy, and embedding bugs. |
| 07 | [Recurrent Networks and BPTT](/llm/07-recurrent-networks-and-bptt) | Hidden state, unrolling, vanishing gradients, and truncated backprop. |
| 08 | [LSTMs, GRUs, and Seq2Seq](/llm/08-lstms-grus-and-seq2seq) | Gates, teacher forcing, exposure bias, and the encoder-decoder bottleneck. |

### Part III — Attention and Transformers

| # | Topic | Why It Matters |
|---|---|---|
| 09 | [Attention from First Principles](/llm/09-attention-from-first-principles) | Queries, keys, values, scaled dots, and the softmax Jacobian. |
| 10 | [The Transformer Architecture](/llm/10-the-transformer-architecture) | Encoder, decoder, residual streams, and a full block you can implement. |
| 11 | [Multi-Head Attention, Masks, and KV Cache](/llm/11-multi-head-attention-masks-and-kv-cache) | Head splits, causal masks, padding masks, and cached keys and values. |
| 12 | [Positional Encodings](/llm/12-positional-encodings) | Sinusoidal, learned, RoPE, ALiBi, and length extrapolation failures. |
| 13 | [Transformer Blocks: Norms, Residuals, FFNs](/llm/13-transformer-blocks-norms-residuals-ffns) | Pre-LN vs Post-LN, RMSNorm, SwiGLU, and residual scaling. |

### Part IV — Data and Tokenization

| # | Topic | Why It Matters |
|---|---|---|
| 14 | [Tokenization](/llm/14-tokenization) | BPE, WordPiece, Unigram, byte-level fallbacks, and train/serve mismatch. |
| 15 | [Pretraining Data Pipelines](/llm/15-pretraining-data-pipelines) | Cleaning, dedup, packing, document boundaries, and eval contamination. |

### Part V — Building and Training a GPT

| # | Topic | Why It Matters |
|---|---|---|
| 16 | [GPT from Scratch](/llm/16-gpt-from-scratch) | A complete decoder-only model, training loop, and sampler in PyTorch. |
| 17 | [Initialization and Residual Scaling](/llm/17-initialization-and-residual-scaling) | Why default init explodes deep residual nets, and how to fix it. |
| 18 | [Optimizers, Schedules, and Dynamics](/llm/18-optimizers-schedules-and-dynamics) | Warmup, cosine decay, weight decay, batch size, and loss spikes. |
| 19 | [Mixed Precision, Accumulation, and Checkpointing](/llm/19-mixed-precision-accumulation-checkpointing) | bf16, fp16, GradScaler, activation checkpointing, and resume bugs. |

### Part VI — Scale and Architecture Variants

| # | Topic | Why It Matters |
|---|---|---|
| 20 | [Scaling Laws and Compute Budgets](/llm/20-scaling-laws-and-compute-budgets) | Kaplan vs Chinchilla, tokens-per-parameter, and undertrained models. |
| 21 | [Mixture of Experts](/llm/21-mixture-of-experts) | Routers, load balancing, expert collapse, and sparse compute. |
| 22 | [Long Context and Efficient Attention](/llm/22-long-context-and-efficient-attention) | Sliding windows, sparse patterns, YaRN, and the quadratic wall. |
| 23 | [Encoder, Decoder, and Encoder-Decoder Families](/llm/23-encoder-decoder-families) | BERT, GPT, T5, prefix LMs, and when each objective is the right tool. |

### Part VII — Post-Training

| # | Topic | Why It Matters |
|---|---|---|
| 24 | [Supervised Fine-Tuning and Chat Templates](/llm/24-supervised-fine-tuning-and-chat-templates) | Instruction data, loss masks, EOS bugs, and catastrophic forgetting. |
| 25 | [LoRA, QLoRA, and PEFT](/llm/25-lora-qlora-and-peft) | Low-rank adapters, merge vs serve, rank choice, and target modules. |
| 26 | [Alignment: RLHF, DPO, and GRPO](/llm/26-alignment-rlhf-dpo-grpo) | Preference data, reward hacking, KL control, and verifiable rewards. |
| 27 | [Distillation and Synthetic Data](/llm/27-distillation-and-synthetic-data) | Teacher traces, rejection sampling, dedup, and student collapse. |

### Part VIII — Inference and Systems

| # | Topic | Why It Matters |
|---|---|---|
| 28 | [Decoding and Sampling](/llm/28-decoding-and-sampling) | Greedy, beam, temperature, top-k, top-p, min-p, and repetition traps. |
| 29 | [Inference Systems: KV Cache, Batching, Speculation](/llm/29-inference-systems-kv-batching-speculation) | Prefill vs decode, continuous batching, prefix cache, speculative decode. |
| 30 | [Quantization and Compression](/llm/30-quantization-and-compression) | INT8, INT4, AWQ, GPTQ, FP8, GGUF, and eval-after-quant. |
| 31 | [Serving, SLOs, and Production Inference](/llm/31-serving-slos-and-production-inference) | TTFT, TPOT, vLLM/SGLang, admission control, and prefix routing. |

### Part IX — Evaluation, Safety, and Practice

| # | Topic | Why It Matters |
|---|---|---|
| 32 | [Evaluation, Benchmarks, and Contamination](/llm/32-evaluation-benchmarks-and-contamination) | Perplexity, pass@k, judges, leakage, and slice-level failure. |
| 33 | [Hallucination, Safety, and Robustness](/llm/33-hallucination-safety-and-robustness) | Calibration, refusals, over-refusals, and training-time vs serving-time defenses. |
| 34 | [Retrieval, Tools, and Agents](/llm/34-retrieval-tools-and-agents) | RAG grounding, tool schemas, and why a base model is not an agent. |
| 35 | [Debugging Training and Inference](/llm/35-debugging-training-and-inference) | A systematic checklist for NaNs, silent quality loss, and serve/train skew. |
| 36 | [Exercises and Capstone Projects](/llm/36-exercises-and-capstone-projects) | Drills and end-to-end builds that prove you can ship a tiny LLM. |

## Learning Path Suggestions

### If you want to implement a model yourself

Read 01–16 in order. Do not skip RNNs (07–08): they explain why attention won. Implement the GPT in 16 on a tiny corpus, then read 17–19 before you scale anything. Finish with 28 and 36.

### If you already train models and want systems depth

Skim 01–10. Read 11, 14, 19, 22, and 28–31 carefully. Those chapters cover the bugs that show up as latency, OOM, and quality regressions in production.

### If your focus is post-training and product quality

Read 14, 16, 24–27, 32, and 33. Alignment cannot repair a broken tokenizer, a leaked eval set, or a chat template mismatch.

## Companion Resources

- [Attention Is All You Need](https://arxiv.org/abs/1706.03762) — the original transformer paper.
- [The Illustrated Transformer](https://jalammar.github.io/illustrated-transformer/) — visual walkthrough of the same architecture.
- [nanoGPT](https://github.com/karpathy/nanoGPT) — a compact GPT training reference.
- [Neural Networks: Zero to Hero](https://karpathy.ai/zero-to-hero.html) — backpropagation and GPT lectures.
- [Hugging Face Transformers docs](https://huggingface.co/docs/transformers) — production model APIs after you understand the internals.
- [vLLM documentation](https://docs.vllm.ai/) — serving after chapter 31.

## Tooling to Install

::code-wrapper{language="bash"}
```bash
python3 -m pip install torch numpy
```
::

CPU is enough for chapters 01–15 and for a tiny GPT. Use a GPU when you train longer contexts or larger batches.

## License

These notes are yours to use, share, and modify.
