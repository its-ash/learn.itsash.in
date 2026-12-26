---
title: "35 — Debugging Training and Inference"
description: "Reproduce, isolate data/tokenizer/model/optim/serve, hunt NaNs, and catch train/serve skew, mask bugs, and checkpoint key mismatches."
section: "Evaluation"
tags: ["debugging", "nans", "training", "inference", "skew"]
---

# 35 — Debugging Training and Inference

A fine-tune “trains” for 2k steps. Loss stays at 11.2, samples are random tokens, and the serving replica returns a different string than the training notebook on the same prompt. Three bugs are possible: a frozen embedding, a mask that zeros the loss, and a chat template that exists only in the server. Guessing wastes the afternoon.

**Practice goal** · Reproduce one failing prompt in a 20-line script before you change hyperparameters.

::request-flow{steps="Failing example/Reference run/First divergence/Regression check" actions="Reduce,Compare,Retest" notes="Save the exact prompt, IDs, configuration and model revision for one reproducible failure.|Disable sampling and compare a small full-precision run with the optimized path.|Compare token IDs first, then masks, activations and logits. Stop at the first difference large enough to change behavior.|Fix one cause and rerun both the original case and nearby boundaries such as an empty prefix or a full context."}
::

## Quick prediction

What happens here, and why?

::code-wrapper{language="python"}
```python
import torch
logits = torch.tensor([1.0, float("nan"), 0.5])
loss = torch.nn.functional.cross_entropy(logits.unsqueeze(0), torch.tensor([0]))
print(torch.isnan(loss))
```
::

<details>
<summary>Check your reasoning</summary>

Prints `True`. One NaN logit poisons softmax and the loss. Find the first step and the first tensor that went non-finite. Do not keep training.

</details>

<details>
<summary>Compare your solution</summary>

::code-wrapper{language="python"}
```python
import torch

def reproduce(prompt_ids, model, seed=0):
    torch.manual_seed(seed)
    model.eval()
    with torch.no_grad():
        logits = model(prompt_ids)
    return {
        "shape": tuple(logits.shape),
        "finite": bool(torch.isfinite(logits).all()),
        "argmax": int(logits[0, -1].argmax()) if torch.isfinite(logits).all() else None,
    }

print("freeze seed, eval mode, one prompt, print finite + argmax")
```
::

Write the failing prompt, tokenizer name, checkpoint path, and seed into the script. If you cannot reproduce, you cannot know that a later “fix” worked.

</details>

## The Debug Order

Work from the outside in. Change one layer at a time.

1. **Reproduce** the bad output or the bad loss curve on a fixed seed.
2. **Data**: empty files, shuffled labels, wrong split, leaked eval, bad packing.
3. **Tokenizer / template**: vocab size, special tokens, chat format, BOS/EOS.
4. **Model**: shapes, masks, tied weights, `train()` vs `eval()`, dropout.
5. **Optim**: learning rate, frozen params, loss scale, gradient clip, schedule.
6. **Serve**: different weights, different tokenizer, different decode, KV bugs.

::code-wrapper{language="python"}
```python
layers = ["repro", "data", "tokenizer", "model", "optim", "serve"]
print(" -> ".join(layers))
```
::

If train loss looks healthy and serve output is wrong, start at tokenizer and template, not at the learning rate.

## Isolate Data First

Print one decoded batch. If the text is garbage, the model is innocent.

::code-wrapper{language="python"}
```python
def inspect_batch(input_ids, labels, tokenizer, n=1):
    ids = input_ids[0, :40].tolist()
    lab = labels[0, :40].tolist()
    print(tokenizer.decode(ids))
    print(list(zip(ids, lab)))

print("decode before you plot loss")
```
::

Check:
- `labels` equal `input_ids` shifted by one for causal LM, or a documented alternative.
- Pad positions use the ignore index (`-100` in many PyTorch losses), not pad token IDs that the loss will train on.
- Document packing inserts EOS between documents if that is your contract.
- The validation set is not a copy of train.

A constant loss near `log(vocab_size)` means the model is near uniform. That is the expected start. A constant loss that never leaves that value means no learning signal.

## Tokenizer Mismatch

Train with tokenizer A and serve with tokenizer B, and every ID is a different word. Vocab size may still match, so the model runs. Quality collapses.

::code-wrapper{language="python"}
```python
def same_ids(text, tok_a, tok_b):
    return tok_a.encode(text) == tok_b.encode(text)

print("compare encode() on a fixed string, including special tokens")
```
::

Also check:
- `add_bos` / `add_eos` flags differ between train and serve.
- Chat templates insert different role tokens. See [24](/llm/24-supervised-fine-tuning-and-chat-templates).
- The embedding matrix rows do not equal `len(tokenizer)` after you added tokens.

::code-wrapper{language="python"}
```python
def embed_matches_vocab(num_embeddings, tokenizer_len):
    return num_embeddings == tokenizer_len

print(embed_matches_vocab(32000, 32001))  # False — last token is untrained or OOB
```
::

See [14 — Tokenization](/llm/14-tokenization).

## Mask Bugs

Causal masks, padding masks, and loss masks fail quietly. The run completes. The model learns the wrong conditional.

::code-wrapper{language="python"}
```python
import torch

T = 4
causal = torch.tril(torch.ones(T, T))
print(causal)
# If this is all ones, every position sees the future. Train loss looks great.
# Serve, which is causal, then fails.
```
::

Loss-mask bug: SFT should ignore prompt tokens and train on assistant tokens. If the mask is inverted, the model trains to copy the user and ignores the reply.

::code-wrapper{language="python"}
```python
# 1 = train, 0 = ignore
prompt_len, total = 3, 6
good = [0, 0, 0, 1, 1, 1]
bad = [1, 1, 1, 0, 0, 0]
print(sum(good), sum(bad))
```
::

Padding on the left vs right changes position IDs and cache alignment at serve time. Pick one convention and use it in train and serve.

## NaN Hunt

NaNs come from overflow, `log(0)`, empty reductions, mixed-precision overflow, or a bad resume. Find the first non-finite tensor.

::code-wrapper{language="python"}
```python
import torch

def first_bad(named_tensors):
    for name, t in named_tensors:
        if t is None:
            continue
        if not torch.isfinite(t).all():
            return name, float(t.float().abs().max()) if t.numel() else None
    return None

print(first_bad([("logits", torch.tensor([1.0, float("inf")]))]))
```
::

Checklist:
- Learning rate too high after a schedule bug.
- `GradScaler` overflow in fp16; try bf16 or a lower LR. 
- Division by sequence length zero on an empty batch.
- `log` of a probability that underflowed to 0; use `log_softmax`.
- Restored optimizer state from a different param group order.

::code-wrapper{language="python"}
```python
import torch
p = torch.tensor([0.0, 1.0])
# print(torch.log(p))  # -inf on the first entry
print(torch.log(p.clamp_min(1e-12)))
```
::

Stop at the first NaN. Later steps only spread it.

## Loss Not Decreasing

If loss is flat, walk this list before you add layers.

| Check | Healthy sign |
|---|---|
| Decode a batch | Real text, expected labels |
| Overfit 1 batch | Loss falls toward 0 |
| `requires_grad` | Trainable params have grads |
| Grad norm | Non-zero, not exploding |
| LR | Not 0, not 1e-12 by mistake |
| Frozen embed / LoRA | Intended modules actually train |
| Loss mask | At least one unmasked token per row |
| Mode | `model.train()` during train |

::code-wrapper{language="python"}
```python
def overfit_one_batch_ok(loss_start, loss_end, ratio=0.5):
    return loss_end < loss_start * ratio

print(overfit_one_batch_ok(11.2, 11.1))  # False — model or data path is broken
print(overfit_one_batch_ok(11.2, 2.0))   # True  — capacity exists; look at data scale
```
::

If one batch overfits and the full set does not, look at LR, data noise, or a too-small model. If one batch does not overfit, look at masks, frozen weights, or a detached loss.

See [16 — GPT from Scratch](/llm/16-gpt-from-scratch) for the training loop this checklist assumes.

## Checkpoint Load Key Mismatch

`strict=False` hides missing keys. The run starts. Randomly initialized layers stay random.

::code-wrapper{language="python"}
```python
def load_report(model_keys, ckpt_keys):
    model_keys, ckpt_keys = set(model_keys), set(ckpt_keys)
    return {
        "missing": sorted(model_keys - ckpt_keys),
        "unexpected": sorted(ckpt_keys - model_keys),
    }

print(load_report(["emb.weight", "lm_head.weight"], ["emb.weight", "head.weight"]))
```
::

Common causes: renamed modules after a refactor, LoRA wrappers that prefix keys, tied `lm_head` saved once, and loading a sharded checkpoint as a single file. Print missing and unexpected keys on every load. Treat a non-empty missing list as a failed load unless you documented the exception.

Also check dtype and device. A silent `float32` vs `bfloat16` mix can run and still change logits.

## Train / Serve Skew

Train/serve skew is any difference between the training forward pass and the production forward pass.

::code-wrapper{language="python"}
```python
def skew_report(train_ids, serve_ids, train_logits, serve_logits, atol=1e-4):
    return {
        "ids_equal": train_ids == serve_ids,
        "logits_close": bool((train_logits - serve_logits).abs().max() <= atol),
    }

print("same ids + close logits on a fixed prompt is the serve contract")
```
::

Typical skews:
- Dropout still on because `model.eval()` was never called.
- Different chat template or BOS.
- KV cache off-by-one: first decode step repeats or skips a position. See [29](/llm/29-inference-systems-kv-batching-speculation).
- Quantized serve vs fp16 train without an eval. See [30](/llm/30-quantization-and-compression).
- Sampling defaults differ: train eval used greedy, server uses temperature 0.8.
- Engine `max_model_len` truncates a prompt the notebook kept. See [31](/llm/31-serving-slos-and-production-inference).

Compare token IDs first, then logits, then decoded text. Text-only diffs hide ID mismatches that happen to decode similarly.

## Tips & Tricks

- Reproduce with a seed, a checkpoint path, and one prompt before you edit code.
- Decode a batch every time loss looks “fine” but samples look wrong.
- Overfit one batch as a unit test for the training path.
- Print missing checkpoint keys. Do not default to `strict=False`.
- Compare train vs serve token IDs on the same string.
- Hunt the first NaN, not the hundredth.
- Keep a tiny fixture corpus that trains in minutes.

## Edge Cases & Gotchas

- **Ignore index**. Training on pad IDs pulls the model toward pad and inflates loss noise.
- **Tied weights**. Saving `lm_head` and `embed` as two copies, then loading one, desynchronizes them if they were meant to stay tied.
- **`zero_grad` skipped**. Grads accumulate; the effective step grows until you NaN.
- **Scheduler step vs optimizer step**. Stepping the schedule per microbatch during accumulation shrinks LR too fast.
- **Left pad + position IDs**. Positions that ignore pad length shift RoPE or learned positions.
- **EOS missing**. Generation never stops; you blame the server timeout.
- **Eval contamination**. Loss falls because the val set leaked into train. See [32](/llm/32-evaluation-benchmarks-and-contamination).
- **RNN hidden state**. If you debug a recurrent baseline, reset hidden state between unrelated sequences. See [07](/llm/07-recurrent-networks-and-bptt).

## Quick Quiz

Where do you look first?

::code-wrapper{language="python"}
```python
print("loss stuck at log(vocab); decoded batch is readable")
print("train samples look fine; server tokens differ on the same string")
print("load_state_dict missing ['blocks.0.attn.qkv.weight']")
```
::

<details>
<summary>Answer</summary>

1. Run the one-batch overfit test, then check masks, `requires_grad`, and LR. Data decode already passed.
2. Train/serve skew. Compare tokenizer, template, BOS/EOS, and `eval()` mode.
3. Failed checkpoint load. Do not train until keys match or the exception is documented.

</details>

## Key Takeaways

- Reproduce first. Then isolate data, tokenizer, model, optim, and serve.
- Decode batches. Flat loss near `log(vocab)` with garbage text is a data bug.
- Tokenizer and template mismatches run without crashing and destroy quality.
- Mask bugs leak the future or train the wrong span.
- Stop on the first NaN. Overfit one batch when loss will not move.
- Checkpoint key mismatches must fail the load.
- Train/serve skew is an ID and logit comparison, not a vibe check.
- Practice the full path in [36 — Exercises and Capstone Projects](/llm/36-exercises-and-capstone-projects).
