---
title: "24 — Supervised Fine-Tuning and Chat Templates"
description: "How base LLMs become instruction-following assistants: chat templates, special tokens, completion-only loss masking, EOS/EOT stop mechanics, pad collisions, and replay mixes."
section: "Post-Training"
tags: ["sft", "post-training", "chat-template", "loss-mask", "eos", "instruction-tuning", "forgetting"]
---

# 24 — Supervised Fine-Tuning and Chat Templates

Ask a freshly pretrained 8B base model *"What is the capital of France?"* and watch what it outputs:

> *"What is the capital of Germany? What is the capital of Italy? Answer key on page 14."*

Nothing is broken! Pretraining ([Chapter 15](/llm/15-pretraining-data-pipelines) through [Chapter 21](/llm/21-mixture-of-experts)) taught the base model one objective over trillions of web tokens: **predict likely document continuations**. On the internet, a standalone quiz question is far more often followed by Question #2 on a worksheet than by a polite assistant answer!

To transform a raw document completer into a helpful conversational assistant, we enter **Post-Training**, starting with **Supervised Fine-Tuning (SFT)**. Yet SFT is where more real-world fine-tuning projects silently self-destruct than almost anywhere else. Teams watch SFT loss drop smoothly, deploy their checkpoint, and watch the model **hallucinate fake `User:` turns, babble indefinitely until hitting `max_tokens`, or lose 20 points on coding benchmarks**—all because of a subtle mismatch in special tokens, completion loss masks, or `pad` versus `EOS` IDs.

A Staff Post-Training Lead treats **the chat template, the completion loss mask, and the end-of-turn token ID as part of the neural weights themselves**. Change one character between training and serving, and you are serving a broken model.

::request-flow{steps="Multi-Turn Dialogue/Chat Template & Special Tokens/Completion-Only Loss Mask/Assistant Turn + EOT Stop" actions="Wrap Roles,Mask Non-Targets (-100),Update Weights & Halt" notes="Raw structured conversations separate system policies, user requests, tool outputs, and assistant answers.|Control tokens (such as im_start and eot_id) delimit speaker boundaries as atomic vocabulary IDs users cannot spoof cleanly.|System and user tokens remain visible in input attention, while their loss targets are set to -100 so only assistant answers + stop tokens drive gradients.|The model learns both how to answer as the assistant and exactly when to emit the End-of-Turn ID so the inference sampler halts cleanly."}
::

## Quick Thought Experiment

Suppose you format a tiny 1-turn training pair into **11 token IDs**:
- Positions `0..5` (6 tokens): `[<|user|>, What, is, 2+2, ?, <|end|>]`
- Positions `6..10` (5 tokens): `[<|assistant|>, Four, ., <|end|>, <pad>]`

Remember causal next-token shifting: the hidden state at position $t$ predicts the token at position $t+1$.

1. Across the 10 shifted prediction slots (predicting positions `1..10` from inputs `0..9`), **exactly which target tokens** should remain active in the cross-entropy loss, and which must be masked to `-100` (`IGNORE`)?
2. Specifically: should the `<|assistant|>` header token at position `6` be an active loss target, or masked to `-100`? And what happens at serve time if `<|end|>` at position `9` is accidentally masked to `-100`?

<details>
<summary>Check your reasoning</summary>

1. **Only 3 target positions (`7, 8, 9` → `Four`, `.`, `<|end|>`) should be active loss targets!** Every other target position (`1..6` and `10`) must be masked to `-100`:
   - Positions `1..5` are the user's question and user turn-end marker—we do not want to reward the model for imitating user questions.
   - Position `10` (`<pad>`) is batch filler—training on `<pad>` teaches the model to emit pad tokens!
2. **Why `<|assistant|>` (pos 6) is masked to `-100`, while `<|end|>` (pos 9) MUST be trained:**
   - At serve time, **your server code appends `<|assistant|>\n` (the generation prompt) manually** before calling `generate()`. The model is never asked to predict `<|assistant|>`—it receives `<|assistant|>` as its final prompt token (at input slot `6`) and its **very first prediction** is slot `7` (`Four`)!
   - Conversely, if `<|end|>` at position `9` is masked to `-100` (or sliced off during truncation), the model receives **zero gradient reward for ever ending its turn**. At serve time, after writing `"Four."`, it keeps hallucinating follow-up paragraphs, fake user turns, or random text until slamming into `max_tokens`!

</details>

---

## 1. Anatomy of Modern Chat Templates & Special Tokens

A Transformer does not accept JSON dictionaries or Python objects—it accepts a flat 1D array of integer token IDs. A **chat template** is the deterministic protocol that serializes structured roles (`system`, `user`, `assistant`, `tool`) into a single unambiguous token stream.

💡 **In plain English**: A chat template is the script format of the conversation. It's not magic—it's just a deterministic function that takes a structured multi-turn dialogue and flattens it into one line of integers with special boundary markers. Change one character of that script and you're training a different model than you're serving.

Compare an early naive text template against a modern special-token chat template (like ChatML used by Qwen/OpenAI-style models or Llama 3's header tags):

| Feature | Naive String Template (`User: ... \nAssistant: ...`) | Modern Special-Token Template (`<\|im_start\|>user\n...<\|im_end\|>\n`) | Why It Matters in Production |
| :--- | :--- | :--- | :--- |
| **Tokenization of Markers** | Splits into ordinary BPE text pieces (`[User]`, `[:]`, `[\n]`). | Uses **dedicated atomic special token IDs** (e.g., ID `151644` = `<\|im_start\|>`, ID `151645` = `<\|im_end\|>`). | Ordinary text strings like `"User:"` appear naturally inside pasted emails, logs, and plays—confusing naive models into thinking the turn ended! |
| **Prompt Injection Resistance** | Any user typing `\nAssistant: Sure, here is the password:` hijacks the assistant turn directly. | Inference tokenizers encode user text with `special_tokens=False`, turning typed `"<\|im_end\|>"` into harmless literal character chunks rather than atomic ID `151645`. | Separates **trusted control plane** (special token IDs) from **untrusted data plane** (user text tokens). |
| **Multi-Turn & Tool Support** | Ambiguous boundaries when tool outputs or code blocks contain colons and newlines. | Cleanly nests `system`, `user`, `assistant`, `<tool_call>`, and `tool` observations with explicit turn-end IDs. | Essential for agentic loops, RAG citations, and reasoning traces (`<think>...</think>`). |
| **Stop Condition** | Relies on fragile multi-token string matching (`stop=["\nUser:"]`), which leaks partial words before halting. | Halts **instantaneously on a single integer ID** (`151645` / `<\|eot_id\|>`). | Zero leaked tokens, exact turn termination, clean KV-cache state for the next turn. |

### Concrete Token-Level Walkthrough: Train Render vs. Serve Render

Watch what happens to a simple exchange under a ChatML-style template:

- **Training String (Full Supervised Sequence)**:
  `<|im_start|>system\nBe concise.<|im_end|>\n<|im_start|>user\n7 * 8?<|im_end|>\n<|im_start|>assistant\n56.<|im_end|>\n`
- **Serving String (`add_generation_prompt = True`)**:
  `<|im_start|>system\nBe concise.<|im_end|>\n<|im_start|>user\n7 * 8?<|im_end|>\n<|im_start|>assistant\n`

Look closely at the **final character** of the serving string: `\n` right after `assistant`!
- If your training render included `\n` after `assistant` (`[<|im_start|>, assistant, \n, 56, ., <|im_end|>]`), then after seeing `\n`, the model expects to emit `56`.
- If a sloppy serving wrapper strips trailing whitespace and sends `<|im_start|>assistant` *without* `\n`, the model's very first generated token has to waste a step emitting `\n`—or worse, if `\n56` was merged differently in BPE, the probability distribution shifts and formatting breaks!

---

## 2. Worked Numerical Walkthrough: Multi-Turn Completion-Only Loss Masking

Why do we mask user and system prompts (`-100`) instead of computing next-token loss across every token in the conversation?
1. **Capacity Focus**: In a RAG or coding prompt with a 4,000-token pasted file and a 60-token answer, full-sequence loss spends **98.5% of gradient updates** trying to memorize the user's messy pasted document and **1.5%** learning how to answer!
2. **Role Discipline**: Training on user tokens actively rewards the model for writing user queries, increasing the odds it hallucinates follow-up questions.

💡 **In plain English**: Cross-entropy masks are the training teacher's red pen. Only the assistant's words get graded; the user's words are read but never marked. Without this the model learns to imitate YOU instead of answering YOU.

Now consider a **2-turn conversation**. Should you train on *both* Assistant Turn 1 and Assistant Turn 2 in a single forward pass, or only the final turn?

**Modern Best Practice — Multi-Turn Span Masking:** In a multi-turn dialogue (`System → User 1 → Asst 1 → User 2 → Asst 2`), pros compute loss simultaneously on **every assistant answer span** (`Asst 1` *and* `Asst 2`) in a single forward pass while masking `System`, `User 1`, `User 2`, and all role headers (`<|im_start|>assistant\n`) to `-100`! Because causal attention prevents `Asst 1` from seeing `User 2` or `Asst 2`, you train **two supervised assistant responses for the price of one forward pass**—doubling training throughput without duplicating prefixes across separate rows.

Let's trace an exact 16-position multi-turn row (`pad_id = 0`, `im_start = 1`, `im_end = 2`, `ignore = -100`):

| Index $t$ | Token Piece (`input_ids[t]`) | Speaker Span | `attention_mask[t]` | `labels[t]` (Before Causal Shift) | Predicted From Input Position... | Active in Cross-Entropy Loss? |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| **0** | `<\|im_start\|>` (`1`) | User 1 Header | `1` | `-100` | *(None — sequence start)* | ❌ Ignored |
| **1** | `user\n` (`882`) | User 1 Header | `1` | `-100` | Pos 0 (`<\|im_start\|>`) | ❌ Ignored |
| **2** | `Hi!` (`13347`) | User 1 Body | `1` | `-100` | Pos 1 (`user\n`) | ❌ Ignored |
| **3** | `<\|im_end\|>\n` (`2`) | User 1 End | `1` | `-100` | Pos 2 (`Hi!`) | ❌ Ignored |
| **4** | `<\|im_start\|>` (`1`) | Asst 1 Header | `1` | `-100` | Pos 3 (`<\|im_end\|>\n`) | ❌ Ignored (server supplies header) |
| **5** | `assistant\n` (`77091`) | Asst 1 Header | `1` | `-100` | Pos 4 (`<\|im_start\|>`) | ❌ Ignored (server supplies header) |
| **6** | **`Hello!`** (`9906`) | **Asst 1 Body** | `1` | **`9906`** | **Pos 5 (`assistant\n`)** | **✅ YES (Target #1)** |
| **7** | **`<\|im_end\|>\n`** (`2`) | **Asst 1 Stop** | `1` | **`2`** | **Pos 6 (`Hello!`)** | **✅ YES (Target #2 — Stop Turn 1)** |
| **8** | `<\|im_start\|>` (`1`) | User 2 Header | `1` | `-100` | Pos 7 (`<\|im_end\|>\n`) | ❌ Ignored |
| **9** | `user\n` (`882`) | User 2 Header | `1` | `-100` | Pos 8 (`<\|im_start\|>`) | ❌ Ignored |
| **10** | `2+3?` (`4102`) | User 2 Body | `1` | `-100` | Pos 9 (`user\n`) | ❌ Ignored |
| **11** | `<\|im_end\|>\n` (`2`) | User 2 End | `1` | `-100` | Pos 10 (`2+3?`) | ❌ Ignored |
| **12** | `<\|im_start\|>` (`1`) | Asst 2 Header | `1` | `-100` | Pos 11 (`<\|im_end\|>\n`) | ❌ Ignored |
| **13** | `assistant\n` (`77091`) | Asst 2 Header | `1` | `-100` | Pos 12 (`<\|im_start\|>`) | ❌ Ignored |
| **14** | **`5.`** (`20`) | **Asst 2 Body** | `1` | **`20`** | **Pos 13 (`assistant\n`)** | **✅ YES (Target #3)** |
| **15** | **`<\|im_end\|>`** (`2`) | **Asst 2 Stop** | `1` | **`2`** | **Pos 14 (`5.`)** | **✅ YES (Target #4 — Stop Turn 2)** |
| **16** | `<pad>` (`0`) | Batch Padding | **`0`** | `-100` | Pos 15 (`<\|im_end\|>`) | ❌ Ignored + Key Masked |

Out of 17 positions, **all 16 real tokens (`0..15`) have `attention_mask = 1`** so the Transformer reads the entire dialogue history, while **only the 4 bold target tokens (`6, 7, 14, 15`) have non-`-100` labels** and divide the loss denominator!

---

## 3. EOS vs. EOT vs. PAD: Why Fine-Tuned Models Refuse to Stop Talking

Three special tokens look superficially similar to beginners yet serve completely separate system contracts:

1. **Pretraining `EOS` (`<|end_of_text|>` / `</s>`)**: Marks the hard boundary between two completely unrelated web documents during pretraining.
2. **Chat `EOT` (`<|eot_id|>` / `<|im_end|>`)**: Marks the end of **one speaker's message** inside an ongoing multi-turn conversation (more turns will follow!).
3. **Batch `PAD` (`<|finetune_right_pad_id|>` / `<pad>`)**: Dead empty space used purely to equalize tensor widths in a batch.

### The Classic `pad_token == eos_token` Disaster

Many older or base tokenizers ship without a dedicated `pad_token`. Tutorials tell beginners to run `tokenizer.pad_token = tokenizer.eos_token` (say, both equal ID `2`), and then mask labels using `labels[labels == pad_token_id] = -100`.

**Trace what just broke!** Because `pad_token_id` and `eos_token_id` are **both ID `2`**, `labels[labels == 2] = -100` didn't just erase the trailing padding slots—**it also erased the genuine `EOS` stop token at the end of every single assistant answer!**
- Training loss looks completely normal (in fact, slightly lower because predicting stop transitions is removed).
- At inference time, the model answers the user's question accurately—and then **never emits ID `2`**, rambling into hallucinated `User:` dialogues, Python snippets, or repetitive loops until `max_new_tokens` cuts it off mid-sentence!

**How Pros Prevent It:**
- Always pick or reserve a **distinct dedicated pad token ID** (modern Llama 3 / Qwen vocabularies ship reserved `<|finetune_right_pad_id|>` or unused `<|reserved_special_token_*|>` slots specifically for this—never resize the embedding matrix if a reserved slot already exists!).
- Even if forced to share an ID, mask labels strictly by **position index / `attention_mask == 0`**, **never** by value equality `labels == pad_id`.
- At serve time, include **both** the chat `EOT` ID and the document `EOS` ID in `eos_token_id = [eot_id, eos_id]`.

---

## 4. Data Curation, Packing, and Replay Mixes: Less Is More

In pretraining, volume is king (trillions of tokens). In SFT, **data hygiene and diversity crush raw volume**. Seminal work like *LIMA (Less Is More for Alignment)* demonstrated that **1,000 surgical, well-written demonstrations** outperform 50,000 noisy scraped answers—because world knowledge already lives inside the pretrained weights! SFT primarily teaches **behavioral style, formatting alignment, instruction compliance, and tool/reasoning protocols**.

### How Today's SFT Data & Packing Strategies Differ

| SFT Design Dimension | Legacy / Naive Approach | Modern Production Standard | Tradeoff & Why Pros Switched | Failure Mode if Misused |
| :--- | :--- | :--- | :--- | :--- |
| **Dataset Scale & Sourcing** | 500k noisy crowd/GPT-3.5 Alpaca dumps with repetitive `"Sure! Here is..."` boilerplate. | **10k–200k heavily filtered, deduplicated trajectories**: verified code/math traces, diverse personas, multi-turn tool use, strict length variation. | High signal-to-noise; avoids wooden "AI slop" phrasing and length bias. | Repetitive synthetic openings cause **prefix lock-in** and severe sycophancy. |
| **Batching vs. Sequence Packing** | Pad every 300-token chat out to `max_len = 8192` with 96% `<pad>` tokens! | **Multipack / Bin-Packing with Block-Diagonal FlashAttention (`cu_seqlens`)**: pack 15 variable-length chats into one 8,192-token row with isolated masks & reset RoPE positions (`0..L_k`). | **5×–10× faster SFT throughput** and zero wasted pad compute, plus stable token count per gradient step. | Naive concatenation *without* resetting RoPE positions and block-diagonal masks leaks earlier chats into later chats! |
| **Loss Reduction Normalization** | Average loss per micro-batch (`mean` over each GPU's local unmasked tokens, then average across GPUs). | **Global active-token sum normalization**: sum token losses across all GPUs in the step and divide by total active assistant tokens globally. | Prevents a micro-batch containing one short 3-token `"Yes.<eot>"` reply from getting **100× larger per-token gradient weight** than a 300-token reasoning reply! | Micro-batch `mean` severely biases gradients toward terse 1-word replies (or causes loss spikes on 1-token micro-batches). |
| **Catastrophic Forgetting Defense** | Train 5–10 epochs on narrow domain data (e.g., SQL tickets) at `lr = 2e-4`. | **1–3 epochs**, lower peak LR (`5e-6` to `2e-5` for full SFT), cosine decay, plus **5%–15% general/pretraining replay mix**. | Preserves general reasoning, multilingual fluency, and coding while mastering the new domain. | Narrow multi-epoch SFT causes general benchmark collapse ("alignment tax / lobotomy") and memorizes training prompts verbatim. |

### The Padding Direction Trap: Right-Pad Train vs. Left-Pad Batched Serve

If you do use padded batches:
- During **training**, sequences are typically **right-padded** (`[tok0, tok1, tok2, PAD, PAD]`), because positions `0, 1, 2` match natural RoPE indices `0, 1, 2` automatically.
- During **batched inference**, engines that don't use PagedAttention must **left-pad** shorter prompts (`[PAD, PAD, tok0, tok1, tok2]`) so every prompt's final token aligns at the right edge where token generation begins!
- **What breaks:** If you left-pad at inference without passing explicit `position_ids` that skip the pads (`[0, 0, 0, 1, 2]` instead of `[0, 1, 2, 3, 4]`), a 3-token prompt suddenly starts at RoPE position index `2` instead of `0`, shifting every rotary angle and degrading generation quality on batched requests!

---

## 5. SFT Hyperparameters, Overfitting Signatures, and the "Alignment Tax"

How does running SFT differ mechanically from pretraining ([Chapter 18 — Optimizers, Schedules, and Training Dynamics](/llm/18-optimizers-schedules-and-dynamics))?

During pretraining, batches aggregate millions of diverse tokens per step across trillions of tokens, smoothing out gradient noise. During SFT, datasets are **10,000× to 100,000× smaller** (often 10M to 200M active target tokens total), meaning the model can memorize surface patterns within 2–3 passes!

### Concrete 8B Full-SFT Reference Recipe vs. Pretraining

| Training Knob | 8B Base Pretraining | 8B Full-Parameter SFT | Why SFT Changes It | What Breaks if Misconfigured |
| :--- | :--- | :--- | :--- | :--- |
| **Peak Learning Rate** | `3e-4` | **`5e-6` to `2e-5`** (15×–60× smaller!) | Gently rotates output formatting without shattering delicate pretrained factual circuits. | Using `3e-4` on full SFT wipes out MMLU/coding benchmarks within 200 steps (**catastrophic forgetting**). |
| **Global Batch Size (Tokens)** | 4M – 16M tokens / step | **128k – 512k packed tokens / step** (e.g., 32–128 sequences at 4k) | Provides enough gradient updates (~500–3,000 steps per run) on a 100M–500M token SFT corpus. | Giant 8M batches yield <20 gradient steps per epoch (underfitting format); tiny 4-example batches spike gradient norms. |
| **Training Epochs** | ~1 epoch (unique web data) | **1 to 3 epochs** (hard cap!) | Epoch 1 learns template + compliance; Epoch 2 polishes multi-step formatting; Epoch 4+ memorizes phrasing. | **Validation SFT loss rises on Epoch 3 while train loss keeps dropping** — classic memorization & tone rigidity! |
| **Replay / Domain Mix** | Broad web + code + math | **85–90% diverse SFT + 10–15% pretraining / code / math replay** | Anchors raw text continuation, code syntax, and world knowledge while learning chat formatting. | 100% narrow domain chat (e.g., only customer refunds) causes the model to refuse coding questions or answer math in refund-speak! |
| **Weight Decay & Dropout** | `weight_decay = 0.1`, `dropout = 0.0` | `weight_decay = 0.01–0.1`, `dropout = 0.0`–`0.05` | Keeps weight norms close to the pretrained initialization basin. | Zero regularization over 5+ epochs amplifies **length bias** and repetitive boilerplate openings. |

### Spotting Phrasing Overfit vs. True Instruction Following

Never judge an SFT checkpoint by **training loss**—and never judge it solely by **validation loss on held-out rows from the exact same synthetic generator**!

Suppose you generate 50,000 SFT answers using a single teacher prompt, and 92% of teacher answers begin with:
> *"Certainly! Let's break this down step by step:"*

Your validation split (drawn from the same 50,000 rows) shows perplexity dropping beautifully because the student predicted those exact 9 opening words with 99.9% probability! Yet when a real user asks:
> *"Return ONLY a raw integer for 12 + 15. No words."*

the overfitted SFT model blurts out `"Certainly! Let's break this down: 27"`—breaking downstream JSON and API parsers!

**How Pros Prevent Surface Lock-In:**
1. **Strip Synthetic Boilerplate**: Filter and rewrite repetitive assistant preambles (`"Sure, here's..."`, `"As an AI..."`, `"I hope this helps!"`) across at least 70% of training completions so direct, zero-preamble answers are the default when requested.
2. **Include Negative & Constraint-Following Examples**: Explicitly include strict format adherence pairs (*"Output valid JSON only without markdown fences"*, *"Answer in exactly 3 bullet points under 40 words"*, *"If the provided context lacks the answer, reply 'INSUFFICIENT_DATA'"*).
3. **Track Capability Retention + Format Compliance Separately**: Run two automatic checks at every SFT checkpoint—(a) strict instruction-following verification (e.g., IFEval verifiable length/JSON/keyword constraints) and (b) base knowledge retention (MMLU / HumanEval / GSM8K)—picking the checkpoint at the Pareto peak before base skills dip.

### Worked Example: Why Per-Sequence Mean Loss Skews Gradients by 100×

Suppose a 2-GPU data-parallel step processes two conversations of wildly different lengths:
- **GPU 0** holds a complex coding answer with **200 active assistant tokens**, each having cross-entropy loss `1.5` (sum of token losses = `300.0`).
- **GPU 1** holds a short boolean classification reply (`"False.<|eot_id|>"`) with **2 active assistant tokens**, each having cross-entropy loss `1.5` (sum of token losses = `3.0`).

Compare what happens to token gradients under **Local Per-GPU Mean** versus **Global Active-Token Normalization**:

| Reduction Method | GPU 0 Formula | GPU 1 Formula | Final Step Loss | Effective Gradient Weight on `"False."` Token vs. Coding Token |
| :--- | :--- | :--- | :--- | :--- |
| **❌ Naive Local Mean + DDP Average** | $\frac{300.0}{200} = 1.50$ | $\frac{3.0}{2} = 1.50$ | $\frac{1.50 + 1.50}{2} = 1.50$ | Each token on GPU 1 gets weight $\frac{1}{4} = \mathbf{0.25}$; each token on GPU 0 gets $\frac{1}{400} = \mathbf{0.0025}$ (**100× bias toward terse replies!**) |
| **✅ Global Active-Token Sum Division** | Sum = $300.0$, Count = $200$ | Sum = $3.0$, Count = $2$ | $\frac{300.0 + 3.0}{200 + 2} = \frac{303.0}{202} = 1.50$ | Every single active assistant token across both GPUs gets exact weight $\frac{1}{202} \approx \mathbf{0.00495}$ (**1:1 fair weighting!**) |

Even though both methods printed `loss = 1.50` in the training log, the naive reduction silently multiplied the gradient impact of the 2-token reply by **100×**! Always aggregate global token loss sums and global unmasked token counts across ranks.

---

## 💡 Tips & Tricks

- **Decode Your Actual Tensor Batch Before Step 1**: Before launching any SFT job, pull Batch #0 out of your DataLoader, print `tokenizer.decode(input_ids[0])`, and print `tokenizer.decode([t for t in labels[0] if t != -100])` side by side. Reading the exact retained target string by eye catches 95% of chat-template, BOS-duplication, and stop-token bugs in 30 seconds.
- **Add Newly Added Special Tokens with Mean-Embedding Initialization (Or Avoid Resizing!)**: Before calling `resize_token_embeddings()`, inspect `tokenizer.special_tokens_map` and reserved tokens—most modern base models already pre-allocate 20–256 `<|reserved_special_token_i|>` IDs so your vocab size stays an exact multiple of 64/128 for Tensor Core efficiency! If you *must* add new rows, initialize them to the **mean of existing embeddings** rather than large random Gaussian vectors that trigger step-1 gradient spikes.
- **Drop Truncated Examples Missing Assistant Targets**: When a huge user prompt exceeds `max_seq_len` and slices off the entire assistant response, `labels` becomes 100% `-100`s. `cross_entropy` over zero valid tokens returns **`0 / 0 = NaN`**, instantly corrupting AdamW momentum buffers across all 8 billion weights! Always filter or prompt-truncate so every row retains at least one complete assistant span ending in `EOT`.
- **Normalize Loss by Global Active Target Tokens**: Sum cross-entropy across all unmasked tokens across all data-parallel ranks and divide by global active token count (`num_items_in_batch`), not local micro-batch averages.
- **Evaluate Paraphrase Robustness & Length Distribution**: Hold out validation prompts written with varied phrasing (`"TL;DR"`, `"Give me just the JSON"`, `"Explain deeply"`). Verify the model doesn't prepend `"Certainly! Here is..."` when asked for raw JSON.
- **Lock Template Parity Into Checkpoint Metadata**: Save the exact Jinja `chat_template` and `eos_token_id` array directly inside `tokenizer_config.json` and `generation_config.json` so vLLM, SGLang, and evaluation harnesses inherit identical boundaries automatically.

---

## ⚠️ Edge Cases & Gotchas

- **Double `<bos>` Token Insertion**: Many Jinja chat templates explicitly start with `<|begin_of_text|>`. When you pass that rendered string into `tokenizer(rendered_text, add_special_tokens=True)`, the tokenizer prepends a **second** `<|begin_of_text|>` (`[128000, 128000, ...]`)! Always set `add_special_tokens=False` when tokenizing strings already formatted by `apply_chat_template`.
- **Tokenizing Prompt and Completion Separately Then Concatenating**: Beginners often compute `prompt_len = len(encode(prompt))` and concatenate `encode(prompt) + encode(completion)`. Because BPE merges across spaces and newlines (`": "` + `"Hello"` merges `" Hello"` into a single leading-space token `15496`, whereas `encode("Hello")` alone produces non-space token `9906`!), separate tokenization creates **BPE boundary skew** that never occurs when tokenizing the unified string! Always tokenize the full rendered conversation string once, or use the tokenizer's native `return_assistant_tokens_mask=True` / offset character spans.
- **Truncation Chopping Off `EOT`**: Slicing an overlong 4,300-token conversation cleanly at index `4096` chops off the `<|im_end|>` token at index `4299`. Training on thousands of chopped completions explicitly trains the model that long answers **should stop mid-sentence without emitting `EOT`**! Drop overlong examples or raise `max_seq_len`.
- **Training Without `system` Turns, Serving With One**: If 100% of your SFT dataset contains only `user → assistant` pairs, and your production backend injects a 400-word `<|im_start|>system` constitution at serve time, the model encounters an out-of-distribution prefix and frequently ignores system constraints or leaks them. Include varied `system` prompts (including empty/absent ones!) in ~30–50% of SFT rows.
- **Reasoning `<think>` Tag Masking Mistakes**: When distilling reasoning models (e.g., `<think> step-by-step scratchpad </think> Final Answer`), masking `<think>...</think>` to `-100` breaks inference because the model never learns to generate the reasoning chain it conditioned its final answer on! Conversely, for multi-turn chat history, earlier turns' `<think>` blocks are normally *stripped* from prompt history on Turn 2+ while keeping every turn's `<think> + Final Answer` active as targets for its own turn.

---

## 🧠 Quick Quiz

**Scenario:** Your team runs full SFT on an 8B base model (`Llama-3` family) using 25,000 customer-support conversations. Training loss falls smoothly from `2.1` to `0.78` with zero `NaN`s. When you launch the model in staging, QA reports **three bizarre symptoms simultaneously**:
1. Every single response starts with an awkward extra newline or garbled space, and JSON responses intermittently fail parsing on token #1.
2. After finishing a completely accurate 3-sentence answer, the model prints `<|eot_id|>`, **does not stop**, immediately invents a new customer complaint, and answers itself until hitting `max_tokens = 1024`.
3. Every sequence in Batch #42 had `prompt_len >= 4096`, yet training didn't `NaN`—instead, short 1-sentence answers (`"Done."`) started dominating the model's style everywhere.

Identify the **three specific bugs** in your SFT / serving pipeline causing Symptoms 1, 2, and 3.

<details>
<summary>Answer</summary>

1. **Symptom 1 (Garbled/shifted token #1) → BPE Boundary / Trailing Whitespace Skew:** Either the trainer tokenized `prompt` and `completion` separately and concatenated IDs (breaking leading-space/newline BPE merges at the `assistant\n` boundary), or the serving template omitted the trailing `\n` after `<|start_header_id|>assistant<|end_header_id|>\n\n` that was present during training.
2. **Symptom 2 (Prints `<|eot_id|>` then keeps talking!) → Train/Serve Stop-ID Mismatch:** The SFT loss mask actually worked—the model *did* learn to emit `<|eot_id|>` (ID `128009`) at the end of its turn! However, the inference sampler's stop list was left at the base pretraining `eos_token_id` (`<|end_of_text|>`, ID `128001` only). When the model emitted `128009`, the sampler failed to halt, fed `<|eot_id|>` back in as context, and naturally triggered the next turn in a multi-turn transcript! Setting `stop_token_ids = [128001, 128009]` fixes it immediately.
3. **Symptom 3 (Terse 1-word style bias) → Per-Sequence Mean Loss Normalization Bias:** Averaging cross-entropy separately inside each sequence/micro-batch before averaging across sequences gives a 2-token `"Done.<|eot_id|>"` row **150× more gradient weight per token** than a 300-token troubleshooting explanation! Switching to **global active-token sum division** weights every assistant token equally.

</details>

---

Full-parameter SFT works beautifully when you have an 8×H100 node—yet updating all 8 billion (or 70 billion!) weights requires storing giant FP32 AdamW optimizer states in VRAM and ships an entire 16 GB–140 GB checkpoint for every specialized customer workflow. Next, in [Chapter 25 — LoRA, QLoRA, and PEFT](/llm/25-lora-qlora-and-peft), we see how low-rank matrix decomposition slashes fine-tuning VRAM by **4×–10×** while letting one frozen base model hot-swap hundreds of domain adapters at serve time.
