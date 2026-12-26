---
title: "36 — Exercises and Capstone Projects"
description: "Predict-the-output drills, part-by-part exercises, and five capstones from n-grams to quantized serving."
section: "Practice"
tags: ["exercises", "projects", "capstone", "practice"]
---

# 36 — Exercises and Capstone Projects

You can read a loss curve and still ship a serve path that tokenizes differently from training. This chapter forces you to build: first small drills, then five systems that only pass if the pieces agree.

**Practice goal** · Overfit one training batch and show that loss falls by half.

::request-flow{steps="Product goal/Tiny baseline/Controlled change/Release gate" actions="Define,Measure,Decide" notes="Choose a concrete output, such as completing a short support reply, and specify an error you cannot accept.|Build the smallest runnable tokenizer, decoder and training loop. Verify a single batch can be learned.|Change one factor such as width or data quality while holding the evaluation split and budget fixed.|Ship only after comparing quality, peak memory and latency. Keep the baseline and a recorded rollback procedure."}
::

## Quick prediction

What happens here, and why?

::code-wrapper{language="python"}
```python
import math
vocab = 50
print(round(math.log(vocab), 3))
```
::

<details>
<summary>Check your reasoning</summary>

Prints `3.912`. A randomly initialized LM starts near `log(vocab_size)` nats. If your first logged loss is 11 on a 50-token vocab, you are not looking at mean NLL, or the vocab is not 50.

</details>

<details>
<summary>Compare your solution</summary>

::code-wrapper{language="python"}
```python
def overfit_ok(loss_start, loss_end):
    return loss_end < 0.5 * loss_start

print(overfit_ok(3.91, 1.80))
print(overfit_ok(3.91, 3.70))
```
::

Train on one repeated batch with dropout off. If loss does not fall, stop and use the checklist in [35 — Debugging Training and Inference](/llm/35-debugging-training-and-inference). Do not scale the run.

</details>

Reading the earlier chapters is not enough. Build the artifacts below. Keep solutions closed until you have tried for at least 30 minutes.

## How to Use This Chapter

- **Warm-up**: predict output before you run. Each item is a gotcha from the course.
- **Exercises**: one skill, small code, a check you can run.
- **Capstones**: end-to-end builds with requirements, stretch goals, and acceptance checks.
- **Order**: n-gram → char RNN → GPT → tokenizer+SFT → quantized serve + eval. Later projects reuse earlier harnesses.
- **Hardware**: CPU is enough for the n-gram, the char RNN, and a tiny GPT on a small corpus. A GPU helps the last two projects.

Course map: [LLM from Scratch](/llm). Sampling rules: [28](/llm/28-decoding-and-sampling). Serve rules: [31](/llm/31-serving-slos-and-production-inference). Eval rules: [32](/llm/32-evaluation-benchmarks-and-contamination).

## Warm-Up: Predict the Output

Answer before you run. Items cover n-grams, BPTT, tokenization, GPT shapes, SFT masks, sampling, KV, quant, serving, eval, grounding, and debug.

::code-wrapper{language="python"}
```python
import math
import numpy as np
import torch

print(round(math.exp(1.2), 3))                          # 1  ppl from mean NLL 1.2
print((4000 + 200) <= 4096)                             # 2  admission
print(torch.tril(torch.ones(3, 3)).tolist())            # 3  causal mask
print(int(np.argmax(np.array([0.1, 2.0, 0.3]))))        # 4  greedy id
print([0, 0, 1, 1] == [1, 1, 0, 0])                     # 5  inverted SFT mask?
ids_a, ids_b = [1, 7, 9], [1, 7, 8]
print(ids_a == ids_b)                                   # 6  train/serve ids
print(bool({("a", "b")} & {("a", "c")}))                # 7  2-gram overlap
print("doc-7" in {"doc-1", "doc-2"})                    # 8  citation id
print(torch.isnan(torch.tensor(float("nan"))))          # 9  NaN check
print(round(1.0 - (8 / 10) * (7 / 9), 3))               # 10 pass@2 sketch, n=10,c=2
```
::

<details>
<summary>Answers</summary>

::code-wrapper{language="bash"}
```bash
3.32
False
[[1.0, 0.0, 0.0], [1.0, 1.0, 0.0], [1.0, 1.0, 1.0]]
1
False
False
False
False
True
0.378
```
::

1. Perplexity is `exp(mean NLL)`, not the NLL itself.
2. Prompt plus `max_new_tokens` exceeds `max_model_len`. Reject.
3. Lower-triangular ones: position t may see `0..t`.
4. Greedy decode picks the max logit, here index 1.
5. The masks differ. An inverted SFT mask trains the prompt and ignores the reply.
6. Different IDs on the “same” string is train/serve skew.
7. No shared 2-gram. Overlap checks need the same n and tokenizer.
8. Citation `doc-7` was not retrieved. Fail the grounded answer.
9. `isnan` is the right check. `nan == nan` is false.
10. This product is a rough sketch, not the full unbiased pass@k formula. Use the estimator in chapter 32.

</details>

## Exercises: Foundations and Sequence Models

### 1. Bigram counts and add-k

Build a bigram LM on a tiny corpus. Implement add-k smoothing. Report perplexity on a held-out sentence. See [05 — Language Modeling and N-grams](/llm/05-language-modeling-and-ngrams).

### 2. Unseen n-gram

Feed a held-out sentence that contains a bigram never seen in train. Show that unsmoothed perplexity is infinite, then show the add-k value.

### 3. Split by document

Write a splitter that assigns whole documents to train or val. Assert that no document ID appears on both sides.

### 4. Vanilla RNN step

Implement one RNN step `h = tanh(x @ Wx + h @ Wh + b)` in NumPy. Run 5 steps and print `h` norms. See [07 — Recurrent Networks and BPTT](/llm/07-recurrent-networks-and-bptt).

### 5. Truncated BPTT window

Unroll 20 steps, backprop through the last 5 only. Compare gradient norms on `Wh` with full unroll. Write two sentences on the bias this truncation introduces.

### 6. Hidden-state reset

Show that carrying hidden state from document A into document B changes the first-token NLL of B. Reset between documents and show the NLL change.

## Exercises: Tokenization, GPT, and SFT

### 7. Encode/decode round trip

Pick a tokenizer you trained or a public one. Assert `decode(encode(s))` recovers `s` for ASCII, a newline, and a non-ASCII character. See [14 — Tokenization](/llm/14-tokenization).

### 8. Vocab vs embedding rows

After adding a special token, assert `model.embed.num_embeddings == len(tokenizer)`. Fail the script if they differ.

### 9. Causal mask unit test

For a 4-token sequence, assert that logits at position t do not change when you alter token t+1. See [16 — GPT from Scratch](/llm/16-gpt-from-scratch).

### 10. Shifted labels

Build `labels` from `input_ids` by shifting left and setting the last position to `-100`. Compute cross-entropy and confirm pad/`-100` positions do not contribute.

### 11. One-batch overfit

Train your tiny GPT on one batch for 200 steps. Acceptance: loss < 50% of step-0 loss.

### 12. Chat template IDs

Apply the same chat template in the SFT collator and in a serve stub. Assert the token ID lists match for one user turn. See [24 — Supervised Fine-Tuning and Chat Templates](/llm/24-supervised-fine-tuning-and-chat-templates).

### 13. SFT loss mask

Mask prompt tokens with `-100`. Train 50 steps. Decode a prompt and show the model continues as assistant, not as a copy of the user text.

## Exercises: Decode, Serve, Eval, Grounding

### 14. Temperature and greedy

Sample 20 draws at T=1.0 and 20 at T=0.2 from a fixed logit vector. Show that T=0.2 concentrates on the argmax. See [28](/llm/28-decoding-and-sampling).

### 15. Top-p nucleus size

Implement top-p on a probability vector. Print the nucleus size for p=0.9 and p=0.5.

### 16. TTFT vs TPOT

From a list of token timestamps, compute TTFT and mean ITL. Do not count prompt tokens in decode tokens/s. See [31](/llm/31-serving-slos-and-production-inference).

### 17. Admission function

Implement `admit(prompt_len, max_new, max_model_len, free_blocks, block_size)`. Cover length overflow and KV overflow as separate errors.

### 18. Goodput

Given per-request TTFT and TPOT, compute throughput and goodput under a stated SLO.

### 19. N-gram contamination

Flag test items that share an 8-gram with train. Report the hit rate. See [32](/llm/32-evaluation-benchmarks-and-contamination).

### 20. pass@k

Implement the unbiased pass@k estimator. Check `pass_at_k(10, 2, 1) == 0.2`.

### 21. Slice table

Given per-item correctness and a slice label, print accuracy per slice and the overall average.

### 22. Abstention threshold

On a toy confidence/correctness table, pick a threshold on a validation half and report coverage and precision on the other half. See [33](/llm/33-hallucination-safety-and-robustness).

### 23. Citation gate

Reject answers with empty cites or cites outside the retrieved ID set. See [34](/llm/34-retrieval-tools-and-agents).

### 24. Tool schema reject

Validate a tool call against required fields, types, and no extra keys. Reject before “execution.”

### 25. Checkpoint key diff

Write `load_report(model, ckpt)` that prints missing and unexpected keys. Fail if missing is non-empty.

### 26. First NaN

Insert a NaN into one parameter grad and write a scanner that names the first non-finite tensor.

## Capstone 1 — Tiny N-gram Language Model

Build a count-based LM you can explain line by line. This is the baseline every later model must beat on the same split.

**Requirements**
- Corpus: a plain-text file you provide (public domain or your own). At least 20k tokens after your tokenizer (whitespace is allowed).
- Document-level train/val split. No line-level leakage.
- Unigram, bigram, and trigram models with add-k smoothing.
- Perplexity on val for each order, same tokenization.
- A sampler that draws tokens from the conditional distribution.
- A README with corpus source, split rule, k, and val perplexities.

**Stretch goals**
- Interpolate orders with weights fit on val.
- Compare whitespace tokens vs a character tokenizer.
- Measure 8-gram overlap between train and val (should be low if the split is clean).

**Acceptance checks**
- Unsmoothed held-out unseen n-gram yields infinite perplexity; smoothed does not.
- Trigram val perplexity is finite and reported with k.
- Sampler output is tokens from the train vocab only.
- Re-running with the same seed reproduces the same sample.

<details>
<summary>Hint, not a full solution</summary>

Count `tuple(tokens[i:i+n])` keys. For add-k, probability is `(count + k) / (context_count + k * vocab_size)`. Perplexity is `exp(mean NLL)` over val tokens. Do not average per-sentence perplexities.

</details>

## Capstone 2 — Character RNN

Train a character-level RNN (or GRU) that overfits a small corpus and samples text.

**Requirements**
- PyTorch `nn.RNN` or `nn.GRU`, embedding, and a linear head over characters.
- BPTT over windows of length 32–128. Reset hidden state between unrelated windows if you shuffle documents.
- Train/val split. Log train and val NLL.
- Gradient clipping. A fixed seed.
- Sampler with temperature. Save a checkpoint and reload it to the same val NLL within 1e-4 in eval mode.

**Stretch goals**
- Compare RNN vs GRU on the same corpus and step budget.
- Plot gradient norm vs time lag to show decay.
- Truncated vs full BPTT on a short sequence: compare `Wh` grads.

**Acceptance checks**
- One-batch overfit: loss falls by half.
- Val NLL beats the character bigram baseline from Capstone 1 on the same split.
- Reload matches saved val NLL.
- Hidden-state reset test from Exercise 6 passes.

<details>
<summary>Hint, not a full solution</summary>

Input at step t predicts character t+1. Carry `h` inside a window; detach or reset across windows if you do not intend cross-window BPTT. Clip `nn.utils.clip_grad_norm_`. Eval with `model.eval()` and `torch.no_grad()`.

</details>

## Capstone 3 — GPT from Scratch

Implement a decoder-only transformer and train it on a tiny corpus until samples are locally coherent.

**Requirements**
- Token and position embeddings, N blocks of causal self-attention + MLP, final LM head.
- Causal mask unit test from Exercise 9.
- AdamW, warmup optional, gradient clipping, checkpoint save/load.
- Train and val loss. Greedy and temperature sampling.
- Parameter count printed from unique tensors, so tied embeddings are not double-counted.
- Config file: `n_layer`, `n_head`, `d_model`, `block_size`, `vocab_size`.

**Stretch goals**
- Weight tying between token embedding and LM head.
- KV cache decode that matches no-cache logits within 1e-4 on a fixed prompt. See [29](/llm/29-inference-systems-kv-batching-speculation).
- Overfit a 1k-token subset to near-zero train loss.

**Acceptance checks**
- Causal test passes.
- One-batch overfit passes.
- Val loss beats the n-gram baseline on the same tokenized split, or you write why the GPT is undertrained.
- Checkpoint reload reproduces greedy sample on a fixed prompt.
- No future-token leak: changing token t+1 does not change logits at t.

<details>
<summary>Hint, not a full solution</summary>

Start from the architecture in [16 — GPT from Scratch](/llm/16-gpt-from-scratch). Use `F.cross_entropy` on flattened logits and shifted labels. Keep `block_size` small (64–256) so CPU training finishes. If loss stays at `log(vocab)`, decode a batch and run the debug checklist.

</details>

## Capstone 4 — Tokenizer and SFT

Train or fit a tokenizer, then supervised-fine-tune a small causal LM on instruction pairs with a chat template and a correct loss mask.

**Requirements**
- Tokenizer: train a BPE (or byte-level BPE) on your corpus, or document a public tokenizer and freeze it. Round-trip tests from Exercise 7.
- Instruction data: at least 200 prompt/response pairs you wrote or a clearly licensed set. Document the source.
- Chat template applied identically in train and in the inference stub.
- Loss mask: prompt tokens `-100`, assistant tokens trained, including EOS.
- Before/after: val NLL on assistant tokens, plus 20 held-out prompts with greedy decode.
- No eval prompts in the SFT train file. Measure 8-gram overlap.

**Stretch goals**
- LoRA instead of full fine-tune. Report trainable parameter count.
- Pack two short chats into one sequence with correct masks and EOS boundaries.
- Compare a wrong template (no special tokens) vs the correct template on the same prompts.

**Acceptance checks**
- Train and serve token IDs match on three canned chats.
- Inverted-mask experiment (train on prompt, ignore reply) produces worse assistant NLL. Keep that as a regression test.
- Held-out prompts were not in train (overlap report attached).
- Checkpoint load prints empty missing-key list.

<details>
<summary>Hint, not a full solution</summary>

Build labels as a copy of input IDs, then set prompt positions to `-100`. Include the assistant EOS in the trained span so generation can stop. See [24](/llm/24-supervised-fine-tuning-and-chat-templates). If serve output ignores the template, you have skew, not a “bad model.”

</details>

## Capstone 5 — Quantized Local Serve and Eval Harness

Serve a small model locally with quantization, and score it with a harness that reports quality and latency SLOs.

**Requirements**
- A local engine or a documented quantized runtime (for example llama.cpp/GGUF, or bitsandbytes/AWQ/GPTQ if you have a GPU). Record the exact quant method. See [30 — Quantization and Compression](/llm/30-quantization-and-compression).
- Do not use raw `generate()` as the concurrent serve path. A single-request eval loop may call the engine API. See [31](/llm/31-serving-slos-and-production-inference).
- Admission: reject prompts that exceed `max_model_len`.
- Warmup request before you record latency.
- Harness inputs: a frozen JSONL eval set with slices. Metrics: exact match or task checker, plus TTFT and TPOT p50/p99.
- Compare fp16 (or fp32) vs quantized on the same prompts: quality delta and latency delta.
- Report mean and spread over at least 3 timing runs. Never tune prompts on the test JSONL.

**Stretch goals**
- Prefix-aware cache: two requests with the same system prompt; show TTFT drop on the second.
- Goodput under a stated SLO (for example TTFT ≤ 500 ms, TPOT ≤ 40 ms) — adjust numbers to your hardware and write them down.
- Citation gate if you add a tiny RAG index over a handbook you wrote.
- Abstain when retrieval returns nothing.

**Acceptance checks**
- Warmup is excluded from the latency table.
- Quantized and unquantized evals use the same template, decode, and scorer.
- Slice table is present, not only the average.
- A prompt that exceeds `max_model_len` is rejected with an error, not truncated in silence.
- Contamination check: eval strings are not copied into any fine-tune file you used.
- README lists hardware, quant method, `max_model_len`, SLO, and metric definitions.

<details>
<summary>Hint, not a full solution</summary>

Write the harness first against a stub that returns canned strings and fake timestamps. Then point it at the engine. Compute TTFT from arrival to first token, TPOT from later inter-token gaps. Quality drop after quant is a result to report, not a reason to change the test set. Debug ID mismatches with [35](/llm/35-debugging-training-and-inference).

</details>

## Suggested Build Order

1. Exercises 1–3 and Capstone 1. You now have a perplexity baseline.
2. Exercises 4–6 and Capstone 2. You now have a trained sequence model.
3. Exercises 7–11 and Capstone 3. You now have a GPT.
4. Exercises 12–13 and Capstone 4. You now have a chat path.
5. Exercises 14–26 and Capstone 5. You now have serve + eval.

If a later capstone fails, do not jump to a larger model. Reproduce, then isolate.

## Mastery Self-Check

Can you, without looking it up:
- Explain why unsmoothed perplexity explodes on an unseen n-gram?
- Reset RNN hidden state between documents and say why?
- Write a causal mask test that fails if the future leaks?
- Show that train and serve chat templates produce the same IDs?
- Separate TTFT from TPOT and throughput from goodput?
- Refuse to tune on the test split?
- Fail an answer whose citation was not retrieved?
- Name the first place you look when loss sits at `log(vocab)`?

If yes, you can build, measure, and serve a tiny LLM without fooling yourself.

## Tips & Tricks

- Keep a `fixtures/` folder with one tiny corpus, one prompt, and one checkpoint.
- Automate acceptance checks as scripts that exit non-zero.
- Log tokenizer name, template version, and git commit next to every metric.
- Prefer a smaller model that passes checks over a larger model you cannot eval.

## Edge Cases & Gotchas

- **Whitespace tokenizer vs BPE**. Capstone 1 and Capstone 3 perplexities are comparable only on the same tokens.
- **CPU timing**. Report hardware. A laptop TPOT is not a datacenter SLO.
- **Silent truncation**. Capstone 5 fails if the server shortens prompts without an error.
- **Copied eval**. Pasting harness items into SFT data contaminates Capstone 4 and 5.

## Key Takeaways

- Predict first, then build.
- Each capstone has a baseline, a split, and acceptance checks.
- Tokenizer, template, mask, and checkpoint keys are part of the model.
- Serve and eval are part of training, not a later demo.
- Return to [LLM from Scratch](/llm) and re-read any chapter whose exercise you could not finish.
