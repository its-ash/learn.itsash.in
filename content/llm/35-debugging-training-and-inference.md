---
title: "35 — Debugging Training and Inference"
description: "A Staff-level diagnostic protocol for silent LLM bugs: the 6-layer isolation order, flat-loss triage, NaN forensics, mask inversions, checkpoint mismatches, and train/serve skew."
section: "Evaluation"
tags: ["debugging", "nans", "training", "inference", "skew"]
---

# 35 — Debugging Training and Inference

💡 **In plain English**: LLM bugs are silent. The tensor shapes match, loss slopes down, GPU utilisation is 98%, and yet the model emits word salad. Debug outside-in through six layers: deterministic repro → raw token IDs → tokenizer/template → mask & geometry → optimizer/checkpoint → serving parity. Never start at hyperparameters; start at data.

Traditional software usually fails loudly: an out-of-bounds pointer segfaults, a missing column throws a database exception, and a broken syntax tree refuses to compile. **Large language models fail silently.**

You can invert an SFT loss mask, mismatch a BPE vocabulary merge table, leave dropout active during production serving, drop a query-projection LoRA adapter during checkpoint loading, or shift RoPE position IDs by two padding tokens—and every single tensor shape will still match. Every matrix multiply will execute at 98% GPU utilization, your loss curve might even slope gently downward, and yet your 8-billion-parameter model will emit incoherent loops or lose 25 points on reasoning benchmarks.

Guessing hyperparameters—*"maybe we should lower the learning rate from 3e-4 to 1e-4 or train for two more epochs"*—when you actually have a data, mask, or tokenizer bug is how teams burn tens of thousands of GPU hours for zero gain. This chapter gives you the **Staff LLM Architect's forensic playbook**: how to isolate any failure across the stack systematically, read the mathematical signatures of broken runs, and verify bitwise parity between training and production serving.

::request-flow{steps="Minimal Repro/Boundary Isolation/Logit & Grad Audit/Regression Lock" actions="Freeze,Bisect,Verify" notes="Lock one failing input string, exact seed, greedy decoding, and exact model revision before changing any knob.|Walk outside-in: Data -> Tokenizer & Template -> Masks & Shapes -> Optimizer & Precision -> Checkpoint -> Serving Engine.|Compare token IDs first, then per-position masks, activation norms, gradient norms, and step-0 raw logits.|Change exactly one root cause, verify the single-batch overfit or train/serve logit parity check, and add a permanent gate."}
::

## Quick Thought Experiment

You initialize a brand-new 1-billion-parameter GPT model with a vocabulary size of **128,256 tokens** (similar to modern Llama-class tokenizers) and start pretraining. Look at three possible **Step-0 training losses** (measured in natural-log cross-entropy, nats) before any optimizer update occurs:

- **Run A**: Step-0 loss is **`11.76`**, and after 1,000 steps on a single repeated batch of 8 sequences, loss is still **`11.75`**.
- **Run B**: Step-0 loss is **`28.40`** on the very first forward pass.
- **Run C**: Step-0 loss is **`11.76`**, drops to **`0.0001`** within 15 steps on the full 100-billion-token streaming dataset, and validation loss on the same pipeline is **`0.0002`**—yet live generation produces total gibberish (`"the the the..."`).

Without seeing a single line of code, what do those exact numbers tell you broke in Runs A, B, and C?

<details>
<summary>Check your reasoning</summary>

Start with the fundamental baseline every LLM builder memorizes: a randomly initialized model assigns roughly uniform probability `1 / V` to every token, so initial cross-entropy loss MUST sit near **`ln(V)`**. For `V = 128,256`, `ln(128,256) ≈ 11.762 nats` (perplexity `e^11.762 ≈ 128,256`).

- **Run A (`11.76` → `11.75` on 1 batch)**: Step-0 initialization is healthy (`ln(V)`), **but zero learning signal is reaching the weights**. Classic culprits: learning rate is accidentally `0` (e.g., warmup bug), weights are frozen/detached from the computation graph, or input tokens and shifted target labels are misaligned/shuffled across rows.
- **Run B (`28.40` at Step 0)**: Way above `ln(V)`! Your output logits have far too large a variance at initialization—either output projection weights (`lm_head`) were initialized with standard deviation `1.0` instead of scaled `1 / sqrt(d_model)`, or embedding/residual scaling is missing ([17 — Initialization and Residual Scaling](/llm/17-initialization-and-residual-scaling)), assigning near-zero (`10^-13`) probability to true tokens right out of the gate.
- **Run C (`11.76` → `0.0001` in 15 steps on streaming data, gibberish at inference)**: No language model learns all of human language to 0.0001 nats in 15 steps! **Your causal attention mask is missing or transposed** (or `labels` were not shifted left by 1 position, so token *t* predicts token *t* instead of *t + 1*). During teacher-forced training/validation, position *t* peeks directly at the answer, achieving 99.99% accuracy; at autoregressive inference, future tokens do not exist, so generation collapses immediately.

</details>

---

## 1. The Six-Layer Isolation Protocol

Whenever a run misbehaves, novices start at Layer 5 (tweaking learning rates, weight decay, or beta2). Veterans always debug **outside-in**, verifying each boundary before moving deeper:

1. **Layer 1 — Deterministic Repro**: Freeze random seeds, switch off sampling (`temperature = 0`, greedy argmax), switch off dropout/stochastic layers, and capture **one** exact failing input sequence or **one** fixed microbatch. If you cannot reproduce the failure deterministically, you cannot prove any edit fixed it.
2. **Layer 2 — Raw Data & Label Shift**: Decode the exact integer arrays entering the loss function back into human-readable strings—side by side, position by position: `(position t, input_id[t], decoded_input[t], label_id[t], decoded_label[t])`. Verify that `label_id[t]` is `input_id[t + 1]` and that padding positions carry the loss-ignore sentinel (never a real pad token ID!).
3. **Layer 3 — Tokenizer, Special Tokens & Chat Templates**: Verify exact integer token IDs, vocabulary size vs embedding table rows (`V_tokenizer == V_embedding_matrix`), BOS/EOS placement, and role-delimiter tokens ([14 — Tokenization](/llm/14-tokenization), [24 — SFT and Chat Templates](/llm/24-supervised-fine-tuning-and-chat-templates)).
4. **Layer 4 — Model Geometry, Attention Masks & Precision**: Test causal invariance (mutating token *t + 1* must alter logits at *t* by **0.000000**), check RoPE position IDs under left vs right padding, and check activation magnitudes layer by layer.
5. **Layer 5 — Optimizer, Gradients & Checkpoint Keys**: Run the **One-Batch Overfit Gate** (train on 1 fixed microbatch for 100 steps with dropout off—loss *must* plunge toward zero). Audit per-layer gradient norms, LR schedule steps per optimizer update (not per microbatch!), and strict checkpoint key matching.
6. **Layer 6 — Production Serving Parity**: Compare raw token IDs and pre-sampling step-0 logits between your training evaluation harness and your quantized/paged serving engine ([29](/llm/29-inference-systems-kv-batching-speculation), [30](/llm/30-quantization-and-compression), [31](/llm/31-serving-slos-and-production-inference)) on the identical string.

### Worked Math: Reading Healthy vs Broken Loss Milestones

Before touching a debugger, compare your logged cross-entropy against exact information-theoretic landmarks (`NLL` in nats, `PPL = e^NLL`, and **Bits-Per-Byte** `BPB = NLL / (ln(2) × chars_per_token)`):

| Training Milestone (`V = 128,256`, ~4.0 UTF-8 bytes/token) | Logged Loss (nats) | Perplexity (`e^NLL`) | Bits-Per-Byte (`BPB`) | What a Staff Engineer Concludes Immediately |
|---|---|---|---|---|
| **Step 0 (Healthy scaled init)** | **`11.76`** | `128,027` | `4.24` | Exact uniform distribution `ln(128,256)`—weights & output head scaled cleanly |
| **Step 0 (Unscaled output head)** | **`26.50`** | `3.2 × 10^11` | `9.56` | Logit variance way too wide at init; initial softmax saturates and wastes 1,000 warmup steps |
| **Step 500 on 1 fixed batch (Overfit gate)** | **`0.04`** | `1.04` | `0.014` | **Pass**: backward graph, attention masks, optimizer states, and label shift work end-to-end |
| **Step 500 on 1 fixed batch (Broken run)** | **`6.21` (flat)** | `498` | `2.24` | Model learned unigram token frequencies (`"the"`, `","`, `"\n"`) only—attention/sequence path is broken or position IDs are scrambled! |
| **Step 20 on full web stream (Leak!)** | **`0.002`** | `1.002` | `0.0007` | **Causal mask missing** or `labels` unshifted (`input[t] == label[t]`)—model sees the answer token |
| **Converged 8B Pretrain (Clean English/Code)** | **`1.85 – 2.15`** | `6.36 – 8.58` | `0.67 – 0.78` | Healthy pretrained foundation range on deduplicated web + code validation split |

Notice Row 4 (`11.76 → 6.21` and then stalling flat forever): beginners celebrate because loss dropped by nearly half! Pros recognize **`~6.0–6.5 nats`** immediately as the **unigram entropy of English tokens**: the final linear bias / LM head learned which tokens are common overall, while zero contextual information flowed through self-attention!

### Comparing Amateur vs Staff Debugging Workflows

| Situation | Amateur / Trial-and-Error Reflex | Staff LLM Architect Protocol | GPU Hours Saved |
|---|---|---|---|
| **Pretrain loss stalls at `6.2` nats** | Halve learning rate, double batch size, train 20k more steps | Run 1-batch overfit check (30 sec) → inspect attention mask & RoPE position IDs | Hundreds to thousands |
| **Sudden `NaN` at step 42k** | Lower peak LR by 3x and restart from step 0 | Reload step 42,500 checkpoint, log max attention logit + per-rank `valid_tokens`, enable QK-Norm / `isfinite` step skip | Weeks of cluster time |
| **Post-SFT chat rambles past answer** | Add *"Be concise and stop talking"* to system prompt | Audit SFT loss mask on turn-end `<|eot_id|>` token and server `stop_token_ids` list | Fixes 100% deterministically |
| **Prod benchmark drops 25 pts vs eval** | Assume quantization ruined the model; re-serve in BF16 | Run 3-stage parity audit (Token IDs → Step-0 Logits → Cached Greedy Decode) on 1 prompt | Pinpoints exact template/BOS/RoPE bug in 5 minutes |

---

## 2. Silent Mask & Padding Bugs: Worked Forensics

Mask bugs are the most treacherous bugs in LLM engineering because **they produce zero shape errors and zero runtime crashes**. Four distinct masks coexist in modern training and serving:
- **Causal Mask**: Prevents token *t* from attending to future tokens *> t*.
- **Document / Packing Mask**: In packed 8,192-token pretraining/SFT sequences containing 6 concatenated documents, prevents Document 2 from attending to Document 1's tokens across `<EOS>` boundaries.
- **Padding Attention Mask**: Prevents real tokens from attending to dummy `<PAD>` slots in ragged batches.
- **Loss Mask**: Zeroes out cross-entropy gradients on padding tokens and (during SFT) on system/user prompt tokens so the model learns *how to answer*, not *how to impersonate the user*.

### Worked Trace: What Inverted or Misaligned SFT Masks Actually Train

Suppose we fine-tune on a 7-token conversation:
`[<BOS>, <USER>, "Hi", <ASST>, "Hello", "!", <EOS>]`

In autoregressive next-token prediction, slot *t*'s output logits predict slot *t + 1*:

| Slot *t* | Input Token at *t* | Shifted Target (*t + 1*) | **Healthy SFT Loss Mask** | **Bug 1: Inverted Mask** | **Bug 2: Masked `<EOS>`** | **Bug 3: Unmasked `<PAD>`** |
|---|---|---|---|---|---|---|
| 0 | `<BOS>` | `<USER>` | `IGNORE` | **TRAIN** | `IGNORE` | `IGNORE` |
| 1 | `<USER>` | `"Hi"` | `IGNORE` | **TRAIN** | `IGNORE` | `IGNORE` |
| 2 | `"Hi"` | `<ASST>` | `IGNORE` | **TRAIN** | `IGNORE` | `IGNORE` |
| 3 | `<ASST>` | `"Hello"` | **TRAIN** | `IGNORE` | **TRAIN** | **TRAIN** |
| 4 | `"Hello"` | `"!"` | **TRAIN** | `IGNORE` | **TRAIN** | **TRAIN** |
| 5 | `"!"` | `<EOS>` | **TRAIN** | `IGNORE` | **`IGNORE` (Trap!)** | **TRAIN** |
| 6 | `<EOS>` | `<PAD>` | `IGNORE` | `IGNORE` | `IGNORE` | **`TRAIN` (Trap!)** |

Look closely at the exact behavioral symptom each 1-token mistake creates in production:
- **Bug 1 (Inverted Mask)**: Training loss drops smoothly because user prompts have predictable boilerplate! At chat time, when fed `[<BOS>, <USER>, "Hi", <ASST>]`, the assistant received zero gradient updates after `<ASST>`, so it babbles raw base-model web continuations or echoes another `<USER>` question.
- **Bug 2 (Masked `<EOS>` at Slot 5)**: A classic off-by-one boundary error! The model learns `"Hello"` and `"!"` beautifully, validation perplexity looks stellar, **and in live chat the model never stops talking**—rambling until it hits `max_new_tokens = 4096` because `<EOS>` never received positive log-probability reinforcement at the end of assistant turns.
- **Bug 3 (Unmasked `<PAD>`)**: If short sequences are padded to 4,096 tokens with `pad_id = 0` instead of `ignore_index`, 90% of every gradient step trains the model to predict `<PAD>` everywhere. Loss plunges artificially toward `0.1` while actual text quality collapses.

---

## 3. NaN & Loss-Spike Forensics

Nothing strikes fear into a pretraining lead at 3:00 AM quite like step `42,810` logging `loss: NaN` on a 512-GPU cluster. Once a `NaN` enters AdamW's momentum (`m`) and variance (`v`) buffers, **the checkpoint is permanently poisoned**—every subsequent step multiplies weights by `NaN`. Never try to "train through" a NaN; roll back to the last clean checkpoint before the instability began and diagnose the physical overflow.

### Why Floating-Point Formats Overflow Differently

Recall from [19 — Mixed Precision, Accumulation, and Checkpointing](/llm/19-mixed-precision-accumulation-checkpointing):
- **FP16** (1 sign, **5 exponent**, 10 mantissa bits) maxes out at **`65,504`**. If an attention dot product `Q · K^T`, a SwiGLU intermediate product (`gate * up`), or an unscaled gradient norm hits `65,505`, FP16 turns into `Inf`, and `Inf - Inf` or `0 * Inf` immediately becomes `NaN`.
- **BF16** (1 sign, **8 exponent**, 7 mantissa bits) shares FP32's massive dynamic range up to **`3.39 × 10^38`**, making raw overflow rare—*yet BF16 still NaNs* when mathematical singularities occur (`0 / 0`, `ln(0)`, `sqrt(-1e-7)`) or when lower mantissa precision causes pre-softmax logits to diverge during deep-layer residual growth.

### Symptom-to-Root-Cause Diagnostic Matrix

| Observed Failure Signature | Primary Mechanical Cause | First Diagnostic Check | Modern Architectural Fix |
|---|---|---|---|
| **Sudden NaN at step 1–50 of FP16 run** | Dynamic loss scaler initialized too high (e.g., `2^16`), overflowing FP16 gradients before backoff | Inspect grad-scaler overflow count & switch 1 test step to BF16/FP32 | Train in **BF16** with **FP32 master weights, FP32 optimizer states, and FP32 reductions/RMSNorm** |
| **Gradual activation norm climb, then sharp loss spike at step 30k+** | Attention logit growth: `Q` and `K` weight norms drift upward until pre-softmax scores exceed `80–100`, saturating softmax to one-hot spikes with huge Jacobians | Plot max pre-softmax attention logit and per-layer gradient L2 norm over steps | Apply **QK-Norm** (RMSNorm on Q and K before RoPE/dot-product) + z-loss regularization on final output logits |
| **Instant NaN on random occasional microbatches** | **All-masked row (`0 / 0`)**: every token in a packed/truncated row had `label = IGNORE`, so mean cross-entropy divides `0.0` sum by `0` valid tokens | Count unmasked target tokens (`valid_tokens > 0`) per batch/microbatch | Filter zero-target sequences in data pipeline; guard loss denominator with `max(valid_tokens, 1)` and global token-count normalization across DP ranks |
| **Loss spikes 5 steps after resuming from checkpoint** | Optimizer state mismatch or LR scheduler reset to peak LR without warmup on already-large weights, or corrupted data-loader shard cursor replaying noisy HTML/base64 dump | Log exact resumed LR, AdamW `step` counter, and inspect decoded text of the exact spiking microbatches | Save & restore RNG, data-loader cursor, and AdamW states atomically; skip/quarantine extreme high-grad-norm outlier batches |
| **MoE loss diverges while expert 0 takes 94% of tokens** | Router logits explode into feedback collapse ([21 — Mixture of Experts](/llm/21-mixture-of-experts)), starving 63 experts and overflowing expert 0's capacity buffer | Log per-expert token routing histogram and router logit max/entropy | Compute router gate softmax in **FP32**, apply router z-loss or auxiliary-loss-free bias balancing |

### Worked Trace: How an Unclipped Attention Logit Turns Into a Poisoned Checkpoint in 3 Steps

Why does a single outlier batch without **QK-Norm** or **FP32 softmax** wreck a multi-week training run? Follow the numbers across three steps in Layer 28:
1. **Step 42,808 (Pre-Spike Drift)**: Over 42,000 steps without QK-Norm, the spectral norm of `W_Q` and `W_K` drifts upward so `||q|| ≈ 18` and `||k|| ≈ 18`. On a rare repetitive code/HTML table sequence, `q · k / sqrt(128)` hits **`+92.0`** in BF16. Since `e^92 ≈ 9.0 × 10^39` exceeds even **FP32/BF16 max (`3.4 × 10^38`)** if unshifted—or collapses softmax attention weight to exact `1.0000` vs `0.0000` even with max-subtraction—attention entropy drops to **`0.0`**, creating a sharp gradient cliff.
2. **Step 42,809 (Gradient Explosion)**: Backpropagation through the saturated downstream SwiGLU gate (`x · sigmoid(x)` where `gate ≈ 260` and `up ≈ 260`, product `67,600`) produces a local layer gradient norm of **`4,800`** (normal is `0.4`). If gradient clipping is disabled—or if an unguarded FP16 buffer overflows **`65,504` → `Inf`** before clipping runs—the gradient tensor contains `Inf`.
3. **Step 42,810 (Permanent State Poisoning)**: AdamW computes `m_t = 0.9 m_{t-1} + 0.1 (Inf) = Inf` and `v_t = 0.95 v_{t-1} + 0.05 (Inf)^2 = Inf`, and then updates weights via `w_t = w_{t-1} - lr × (Inf / sqrt(Inf))` = **`NaN`**. From step 42,810 onward, every forward pass outputs `NaN`. Checking `isfinite(grad_norm)` *before* `optimizer.step()` and skipping corrupted steps saves the run!

---

## 4. Checkpoint Surgery & Silent Weight-Loading Traps

Modern LLM workflows constantly move tensors across formats: base pretraining (FSDP/Megatron sharded checkpoints) → SFT → LoRA adapter merge ([25 — LoRA, QLoRA, and PEFT](/llm/25-lora-qlora-and-peft)) → AWQ/FP8 quantization ([30](/llm/30-quantization-and-compression)) → vLLM/SGLang serving.

Three checkpoint bugs cause massive silent quality drops without raising an exception if strict key validation is bypassed:

1. **Permissive Key Loading (`strict = False` syndrome)**: Suppose a refactor renames `layers.N.mlp.down_proj.weight` to `layers.N.ffn.w2.weight`. If a loader ignores missing/unexpected keys, all 32 FFN down-projections remain **freshly randomly initialized** while attention layers load pretrained weights! The model runs and even outputs English words briefly before collapsing. **Rule**: Log the exact set difference (`missing_keys` and `unexpected_keys`) on every load; fail hard unless missing keys are explicitly expected (such as loading only base weights before attaching fresh LoRA matrices).
2. **Broken Tied Embeddings (`embed_tokens` vs `lm_head`)**: Smaller models (1B–3B) often tie input token embeddings and the output vocabulary projection matrix to save `V × d_model` parameters (e.g., `128,256 × 2,048 × 2 bytes ≈ 525 MB` in BF16). If SFT updates `embed_tokens` after adding two special chat tokens (`<|im_start|>`, `<|im_end|>`) without resizing and syncing `lm_head`—or saves an untied stale copy—the model can *read* `<|im_end|>` in prompts but can never *emit* it!
3. **QKV Interleaving Permutation Across Frameworks**: Hugging Face Llama checkpoints store query/key head projections with rotary pairs split across halves `[x_0, x_1, ..., x_{d/2}, ...]`, whereas original Meta/Megatron checkpoints interleave adjacent pairs `[x_0, x_{d/2}, x_1, x_{d/2+1}, ...]`. Loading one layout into an engine expecting the other keeps exact matrix dimensions `(4096, 4096)` and Frobenius norms identical—yet scrambles RoPE rotation angles completely, turning coherent sentences into word salad after 10 tokens.

### Worked Math: Catching a Silent LoRA Merge or Scaling Bug

Suppose you fine-tune an 8B model with LoRA ([25 — LoRA, QLoRA, and PEFT](/llm/25-lora-qlora-and-peft)) using rank `r = 32` and scaling hyperparameter `alpha = 64`. During training, the effective linear layer computes:

`y = W_base · x + (alpha / r) · (B · A · x)`

Since `alpha / r = 64 / 32 = 2.0`, every adapter update contributes at **2.0x** weight. Now trace three common deployment merge mistakes on a single neuron where `W_base · x = +1.40` and `B · A · x = -0.60` (so the true trained pre-activation is `1.40 + 2.0 × (-0.60) = +0.20`):

| Deployment Path | Effective Formula Computed | Resulting Value (Expected `+0.20`) | Production Symptom |
|---|---|---|---|
| **Correct Merge** | `(W_base + 2.0 · B · A) · x` | **`+0.20`** | Exact parity with training validation eval |
| **Forgot `alpha / r` Factor** | `(W_base + 1.0 · B · A) · x` | `+0.80` (error `0.60`) | Model partially reverts toward base model; follows chat format inconsistently |
| **Applied `alpha` Without `/ r`** | `(W_base + 64.0 · B · A) · x` | `-37.00` (exploded!) | Output logits saturate instantly; gibberish tokens or repetition loops on token 1 |
| **Merged into INT4 Quantized Base Without Dequant-Requant** | Integer rounding clips `2.0 · B · A` deltas smaller than INT4 step size `Δ ≈ 0.03` | `+1.38` (adapter erased!) | Fine-tune vanishes almost completely! Always merge `W_base (BF16/FP32) + (alpha/r) B·A` in high precision *first*, then quantize the merged tensor |

---

## 5. Eliminating Train / Serve Skew

You finish post-training an 8B model. In your offline validation script, GSM8K math accuracy is **81.4%**. You deploy the checkpoint to your production inference engine, run the exact same 1,319 GSM8K questions against the HTTP endpoint, and accuracy plummets to **54.2%**.

Welcome to **Train / Serve Skew**—any divergence between the forward pass your model experienced during training and the forward pass executed in production. Because sampling randomness hides subtle drift, never debug train/serve skew by eyeballing generated paragraphs. Debug it with **the Three-Stage Parity Audit** on one fixed prompt:

| Audit Stage | Exact Parity Check | Expected Tolerance | If It Diverges, Where the Bug Lives |
|---|---|---|---|
| **Stage 1: Integer Token IDs** | Compare `ids_train` vs `ids_serve` array element-by-element on a multi-turn chat string with newlines & Unicode | **Exact bitwise equality** (`0` token differences, identical sequence length) | Double `<BOS>` injection (`<BOS><BOS>`), trailing whitespace after `<ASST>` header (`"<|assistant|>\n"` vs `"<|assistant|>\n "`), NFKC Unicode normalization mismatch, or wrong `tokenizer.json` revision |
| **Stage 2: Prefill Step-0 Logits** | Feed the identical integer array into both training model (`eval` mode, BF16) and serving engine; compare top-10 raw pre-sampling logits at the final prompt token | Max absolute diff **`≤ 0.02–0.05`** (BF16 kernel order) or **`≤ 0.15–0.30`** (well-calibrated FP8/INT4); identical top-1 argmax on 98%+ prompts | Left-padding position ID offset in RoPE, wrong `rope_theta` (`10,000` vs `500,000`), unmerged LoRA scaling factor (`alpha / r`), QKV RoPE permutation, or dropout accidentally left active |
| **Stage 3: Multi-Step Cached Decode** | Generate 32 greedy tokens (`T = 0`) with KV cache ON vs full recompute (KV cache OFF) | Identical greedy token trajectory (or `≤ 1` tie-break flip over 32 tokens) | KV-cache slot off-by-one bug, sliding-window / paged block boundary corruption, or missing chat stop token (`stop_token_ids`) |

### Worked Example: How a Single Trailing Space Destroys Chat Quality

Why does `"<|assistant|>\n "` (with one trailing space) vs `"<|assistant|>\n"` ruin benchmark accuracy?
In BPE tokenizers ([14 — Tokenization](/llm/14-tokenization)), leading spaces are fused *onto the start of words*—for example, `" The"` is a single token (`ID 791`), whereas `" "` alone is `ID 220` and `"The"` without a space is `ID 549`.
During SFT, the model saw `[..., <|assistant|>, \n, " The"]` (`[..., 128006, 198, 791]`). If your server template appends a trailing space to the prompt, the server feeds `[..., 128006, 198, 220]`—a token transition (`198 → 220`) that had **zero occurrences** at assistant turn starts during SFT! Out-of-distribution on token #1, the model stumbles into base-model completion mode.

---

## 6. Distributed Multi-GPU Debugging: Silent Desyncs, Hangs & Gradient Skew

When you scale from 1 GPU to 64 or 512 GPUs ([19 — Mixed Precision, Accumulation, and Checkpointing](/llm/19-mixed-precision-accumulation-checkpointing)), a new family of failures appears where **single-GPU unit tests pass 100%**, yet multi-node runs stall, diverge, or underperform:

| Multi-GPU Failure Mode | What Happens Under the Hood | Symptom in Logs | How Pros Prevent & Fix It |
|---|---|---|---|
| **Asymmetric Control Flow (NCCL Collective Hang)** | Rank 3 hits an empty/skipped batch or early conditional branch and skips an all-reduce while Ranks 0–2 wait inside `all_reduce` | GPUs sit at **100% power / spin-wait** with **0 tokens/s** until the 10–30 min NCCL watchdog timeout fires | Never branch around forward/backward collectives on rank-local data conditions; replace skipped rows with masked dummy tokens so all ranks execute identical collective sequences |
| **Identical Per-Rank Data Seeds** | Every Data-Parallel rank initializes its data-loader shuffle RNG with `seed = 42` instead of `seed = 42 + dp_rank` | Loss looks smooth, MFU looks 52%, yet an 8-node (64-GPU) run learns **8x slower** per token budget—identical to a 1-GPU batch repeated 64 times! | Log a hash of batch-0 `input_ids` across all DP ranks at startup and assert **all DP ranks hold distinct batches** (while all TP ranks inside one TP group hold **identical** batches!) |
| **Uneven Gradient Accumulation Scaling** | Microbatch losses are divided by `grad_accum_steps` locally, and then the final microbatch on an epoch boundary has fewer steps or variable valid token counts | Periodic gradient norm spikes at shard boundaries; systematic bias toward short sequences | Sum unnormalized token cross-entropy across all microbatches and all DP ranks (`all_reduce(SUM)`), then divide once by `global_valid_tokens` right before `clip_grad_norm` |
| **Tensor-Parallel RNG Desync on Dropout** | Two GPUs in the same `TP = 2` group apply different random dropout masks to replicated LayerNorm/residual activations before column/row-parallel splits | Silent representation corruption across TP ranks; validation loss plateaus 0.3 nats worse than `TP = 1` | Synchronize activation RNG seeds within TP groups (distinct across DP groups) — or disable dropout entirely, as modern single-epoch trillions-token pretraining uses `dropout = 0.0` |
| **Silent Straggler / Thermal Throttling** | One degraded GPU or optical transceiver retries PCIe/InfiniBand packets or throttles clock by 35% | Every synchronous `all_reduce` barrier waits for the slowest rank, dropping whole-cluster MFU from 50% to 28% with zero errors | Track per-rank step compute time *before* collective barriers; quarantine nodes where `max_rank_time / median_rank_time > 1.15` |

---

## 💡 Tips & Tricks

- **Always Run the 1-Batch Overfit Unit Test**: Before launching any multi-node pretraining or SFT job, train on 1 fixed batch of 4 sequences for 100 steps with dropout = `0`. If loss does not plunge below `0.2`, your pipeline has a fatal wiring, mask, or optimizer bug—fix it on 1 GPU in 30 seconds, not 256 GPUs over 12 hours.
- **Step the LR Scheduler per Optimizer Update, Not per Microbatch**: With gradient accumulation = `16`, stepping a cosine scheduler on every microbatch shrinks your learning rate **16x faster** than intended, freezing learning at 6% of the run ([18 — Optimizers, Schedules, and Dynamics](/llm/18-optimizers-schedules-and-dynamics)).
- **Normalize Loss by Global Valid Tokens Across Data-Parallel Ranks**: If Rank 0's microbatch has 3,800 unmasked assistant tokens and Rank 1's microbatch has 400 unmasked assistant tokens, averaging per-rank mean losses weights Rank 1's tokens **9.5x too heavily** and introduces gradient variance spikes. Sum token losses globally and divide by global valid tokens.
- **Pin `rope_theta` and Context Scaling Explicitly**: Many Llama-family architectures share identical layer shapes while changing `rope_theta` from `10,000` to `500,000` or `1,000,000` ([12 — Positional Encodings](/llm/12-positional-encodings)). Defaulting to `10,000` in your serving config looks completely fine on 50-token prompts and collapses into gibberish past 2,000 tokens.
- **Log Parameter & Gradient Norms Alongside Loss**: Loss alone is a lagging indicator. Logging `grad_norm`, `max_attention_logit`, and `valid_token_fraction` every step gives you 500 steps of early warning before a precision overflow turns into a `NaN`.
- **Test Left-Padding Position IDs Explicitly**: Batched generation pads shorter prompts on the *left* so final prompt tokens align on the right. If a 5-token prompt is left-padded with 3 `<PAD>` tokens (`[PAD, PAD, PAD, t0, t1, t2, t3, t4]`), its RoPE position IDs MUST be `[0, 0, 0, 0, 1, 2, 3, 4]`—not `[0, 1, 2, 3, 4, 5, 6, 7]`, which shifts every real token's position by +3!

---

## ⚠️ Edge Cases & Gotchas

- **Double `<BOS>` Injection**: Many chat template formatters explicitly write `<|begin_of_text|>` into the rendered string, and then the serving engine's `encode(..., add_special_tokens=True)` prepends a *second* `<|begin_of_text|>` (`[128000, 128000, ...]`). This invisible 1-token duplicate routinely costs 5–15% on math and coding evals.
- **LoRA Adapter Attached to `eval()` Without `alpha / r` Scaling or Untrained New Tokens**: If you add new special chat tokens during LoRA SFT ([25](/llm/25-lora-qlora-and-peft)) but only train low-rank adapters on `q_proj`/`v_proj` while keeping `embed_tokens` and `lm_head` frozen, the new special tokens remain pure random noise forever!
- **Document Packing Without Intra-Sequence Block-Diagonal Attention**: Concatenating 10 short chats separated by `<EOS>` into one 4,096-token row boosts GPU throughput by 4x—but if you use a standard lower-triangular causal mask instead of resetting attention per sub-document (supported natively in FlashAttention variable-length kernels), Chat #7 attends to Chat #1's system prompt, teaching cross-conversation hallucination.
- **Silent Prompt Truncation from the Left vs Right**: When a 9,000-token request hits an 8,192-token `max_model_len`, silent left-truncation slices off the system prompt and tool schemas, while right-truncation slices off the user's actual question and closing `<|assistant|>` tag. Reject over-length requests cleanly at admission ([31](/llm/31-serving-slos-and-production-inference)).
- **Quantization Calibration Domain Mismatch**: Calibrating AWQ or GPTQ activation scales ([30](/llm/30-quantization-and-compression)) purely on English Wikipedia text when your model serves Python code and JSON tool calls clips activation outliers on code tokens, degrading coding pass@1 by 10+ points while English perplexity looks unchanged.
- **Validation Leakage Disguised as Fast Convergence**: If validation perplexity beats comparable literature baselines by 30% on epoch 1, assume near-duplicate document leakage between train and validation splits ([32](/llm/32-evaluation-benchmarks-and-contamination)) until proven otherwise.

---

## 🧠 Quick Quiz

Diagnose these three real-world incident reports—state the **exact mechanical root cause** and the **single fastest verification check** for each:

1. **Incident 1**: Your 8B SFT run shows healthy falling training loss (`2.1 → 0.85`). In single-prompt greedy chat tests (`batch_size = 1`), answers are crisp and accurate. Under production batched load (`batch_size = 32` with ragged prompt lengths from 20 to 1,500 tokens), short prompts produce garbled grammar while the longest prompt in every batch still answers perfectly!
2. **Incident 2**: Your post-trained chat model answers questions accurately, follows tone instructions, and formats Markdown tables cleanly—yet at the end of its answer it never stops: it prints `"User: Thank you! What about..."` and continues simulating both sides of a multi-turn conversation until hitting the 2,048-token limit.
3. **Incident 3**: You quantize a 70B model to INT4 and deploy it. On 300-token prompts, train/serve greedy outputs match 99% of the time. On 12,000-token document summarization prompts, the server degenerates into repetitive character loops around token 4,200, even though `max_model_len` is set to `32,768`.

<details>
<summary>Answer</summary>

1. **Incident 1 — Left-Padding Position ID / Padding Attention Mask Bug**: Because the *longest* prompt in every ragged batch has zero `<PAD>` tokens and works perfectly while shorter padded prompts break, padding handling is corrupting shorter rows. Either `<PAD>` tokens are not masked out of attention keys, or RoPE `position_ids` are assigned simply as `0..seq_len-1` instead of subtracting each row's left-pad count. **Fastest check**: Run one 20-token prompt at `batch_size = 1` vs paired with a 500-token dummy prompt at `batch_size = 2` and compare prefill step-0 logits on the 20-token row.
2. **Incident 2 — EOS Token Masked Out in SFT Loss (or Wrong Stop Token ID in Server)**: Either the SFT collator masked the assistant turn-end token (`<|eot_id|>` / `<|im_end|>`) with `IGNORE` so the model never learned to emit turn termination—reverting to base-model dialogue continuation—or the serving engine is stopping on base `<|end_of_text|>` (`128001`) instead of chat turn-end `<|eot_id|>` (`128009`). **Fastest check**: Inspect top-5 step logits right after the final punctuation of the assistant's answer; if `<|eot_id|>` has probability `0.94`, the server's `stop_token_ids` list is missing `128009`; if `<|eot_id|>` has probability `0.0001`, SFT loss masking dropped it.
3. **Incident 3 — RoPE Base Frequency (`rope_theta`) or Context-Scaling Mismatch**: Working cleanly up to ~4,096 tokens and collapsing immediately beyond 4k is the textbook signature of serving a long-context model (trained with `rope_theta = 500,000` or YaRN scaling) using legacy `rope_theta = 10,000` defaults, where rotary wavelengths wrap into unseen phase angles past 4,096 positions. **Fastest check**: Diff `rope_theta` and `rope_scaling` fields between the training checkpoint config and the serving runtime engine config.

</details>

You now hold every conceptual piece of the modern LLM stack—from tokenization and transformer geometry to scaling laws, alignment, quantized inference, grounded agents, and forensic debugging. Let's put it all together in architectural drills and end-to-end system blueprints: [36 — Exercises and Capstone Projects](/llm/36-exercises-and-capstone-projects).
