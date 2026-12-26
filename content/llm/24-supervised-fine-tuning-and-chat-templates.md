---
title: "24 — Supervised Fine-Tuning and Chat Templates"
description: "Instruction data format, chat templates, completion-only loss masks, EOS and EOT mismatch, pad versus eos, replay mixes, and SFT overfitting to phrasing."
section: "Post-Training"
tags: ["sft", "chat-template", "loss-mask", "eos", "instruction-tuning", "forgetting"]
---

# 24 — Supervised Fine-Tuning and Chat Templates

You take a causal GPT from [chapter 16](/llm/16-gpt-from-scratch) and fine-tune it on instruction pairs. Training loss falls. At serve time the model repeats the user turn, never emits a stop token, and runs until `max_tokens`. The trainer used one chat template. The sampler used another. The loss was computed on prompt tokens, so the model learned to imitate the user. Supervised fine-tuning (SFT) is next-token training on a formatted conversation. The format, the loss mask, and the stop token are the model.

**Practice goal** · Format one user/assistant turn with a chat template, build a completion-only loss mask, and mark the assistant EOS position as a trained target.

::request-flow{steps="Chat turns/Template/Label mask/Training loss" actions="Format,Mark,Score" notes="Separate system, user and assistant turns. Preserve the same role boundaries at serving time.|Apply the model’s chat template once and check special tokens by inspecting a decoded sample.|For assistant-only supervision ignore prompt targets while keeping the prompt visible to attention.|Average over retained target tokens. Skip examples with no assistant targets after truncation."}
::

## Quick prediction

What happens here, and why?

::code-wrapper{language="python"}
```python
# ids for:  [user tokens] [assistant tokens] [eos]
ids    = [10, 11, 12, 20, 21, 2]
labels = [10, 11, 12, 20, 21, 2]
ignore = -100
print(labels)
print(sum(t != ignore for t in labels))
```
::

<details>
<summary>Check your reasoning</summary>

Prints the same six ids, then `6`. Every position is a training target, including the user tokens `10, 11, 12`. The model is rewarded for predicting the prompt. Completion-only SFT sets those prompt labels to `-100` so cross-entropy ignores them. The assistant tokens and EOS stay as real labels.

</details>

<details>
<summary>Compare your solution</summary>

::code-wrapper{language="python"}
```python
# Template pieces, already tokenized for the demo.
# <user> ... </user> <asst> ... </asst> <eos>
user = [10, 11, 12]
asst = [20, 21]
eos = 2
prompt = [1] + user + [3]          # role markers 1 and 3
completion = asst + [eos]
ids = prompt + completion

labels = [-100] * len(prompt) + completion
print(ids)
print(labels)
print(labels[-1] == eos)
print(all(t == -100 for t in labels[:len(prompt)]))
```
::

`ids` is the full sequence the model reads. `labels` ignores the prompt and trains on assistant tokens plus EOS. The last label is the stop token. If EOS is missing from `labels`, the model is never asked to stop.

</details>

## Instruction Data Format

An SFT example is a supervised pair: an input the model should condition on, and an output it should produce. Three common layouts:

**Instruction / input / output** (Alpaca-style):

::code-wrapper{language="python"}
```python
print("""### Instruction:
Translate to French.
### Input:
Good morning.
### Output:
Bonjour.""")
```
::

**Single-turn chat**:

::code-wrapper{language="python"}
```python
print("""user: Translate "Good morning" to French.
assistant: Bonjour.""")
```
::

**Multi-turn chat**: alternating user and assistant messages, sometimes with a system message that sets policy.

The pretrained GPT only knows token sequences. The layout becomes tokens through a **template**: fixed strings and special tokens wrapped around each field. Train and serve must use the **same** template. A model fine-tuned on `### Instruction:` will not automatically treat `<|user|>` as the same boundary.

::code-wrapper{language="python"}
```python
def alpaca_format(instruction, inp, output):
    prompt = (
        "### Instruction:\n" + instruction.strip() + "\n\n"
        + (("### Input:\n" + inp.strip() + "\n\n") if inp else "")
        + "### Output:\n"
    )
    return prompt, output.strip()

prompt, completion = alpaca_format(
    "Translate to French.", "Good morning.", "Bonjour."
)
print(prompt)
print(completion)
```
::

Keep a held-out slice of instructions that use **different wording** from the train templates. SFT that only sees one phrasing learns the phrasing. More on that below.

Data quality beats volume for SFT. Duplicate near-identical pairs, empty outputs, and answers that ignore the instruction all become targets. The loss will fit them.

## Chat Templates

A chat template maps a list of messages to one string (then to token ids). Each message has a `role` and `content`. Roles are usually `system`, `user`, and `assistant`. The template inserts role markers and end-of-turn markers.

::code-wrapper{language="python"}
```python
def render_chat(messages, add_generation_prompt=False):
    parts = []
    for m in messages:
        role, content = m["role"], m["content"]
        if role not in ("system", "user", "assistant"):
            raise ValueError(f"unknown role {role}")
        parts.append(f"<|{role}|>\n{content}\n<|end|>\n")
    if add_generation_prompt:
        parts.append("<|assistant|>\n")
    return "".join(parts)

messages = [
    {"role": "system", "content": "Answer in one sentence."},
    {"role": "user", "content": "What is 2+2?"},
    {"role": "assistant", "content": "4."},
]
print(render_chat(messages, add_generation_prompt=False))
print("--- serve ---")
print(render_chat(messages[:2], add_generation_prompt=True))
```
::

Training uses the full render, including the assistant content. Serving uses `add_generation_prompt=True` and **stops before** assistant content, leaving the assistant header as the last tokens. The model then continues.

**Tricky**: some tokenizers ship a `chat_template` string in the tokenizer config. Hugging Face `apply_chat_template` uses that string. If you train with a hand-rolled template and serve with `apply_chat_template`, the special tokens differ. Print both renders for the same messages before the first SFT step.

Multi-turn training must decide whether earlier assistant turns are context only or also loss targets. Training on every assistant turn teaches the model to speak in each assistant slot. Masking earlier assistant turns and training only on the last turn matches "continue this conversation" serving. Pick one and keep it.

## Completion-Only Loss Masks

Causal LM loss can be computed on every token. For SFT, the usual choice is **completion-only**: ignore prompt tokens, train on the assistant completion.

PyTorch `cross_entropy` ignores positions whose label is `-100` by default (`ignore_index=-100`).

::code-wrapper{language="python"}
```python
import torch
import torch.nn.functional as F

def completion_labels(input_ids, prompt_len, ignore_index=-100):
    labels = input_ids.clone()
    labels[:prompt_len] = ignore_index
    return labels

# Shift for next-token prediction: logits at t predict labels[t+1].
input_ids = torch.tensor([1, 10, 11, 3, 20, 21, 2])
prompt_len = 4
labels = completion_labels(input_ids, prompt_len)
print(labels.tolist())

logits = torch.randn(6, 32)          # predict positions 1..6 from 0..5
loss = F.cross_entropy(logits, labels[1:])
print(float(loss))
print((labels[1:] != -100).tolist())
```
::

The shift still applies. After the shift, the first trained target is the first assistant token, predicted from the last prompt token. That is the serve-time situation: the model sees the prompt and must emit the first completion token.

**Tricky**: if you mask the **inputs** instead of the labels, you change what the model sees. Prompt tokens must stay in `input_ids`. Only `labels` get `-100`.

A second trap: masking with the tokenizer's pad id instead of `-100`. If pad id is `0`, and `0` is also a real token, you ignore real zeros. Use `-100` for ignore, and a separate pad id for batching.

::code-wrapper{language="python"}
```python
import torch

def mask_prompt_and_pad(input_ids, prompt_lens, pad_id, ignore_index=-100):
    labels = input_ids.clone()
    for b, plen in enumerate(prompt_lens):
        labels[b, :plen] = ignore_index
        labels[b, input_ids[b] == pad_id] = ignore_index
    return labels

ids = torch.tensor([[1, 10, 3, 20, 2, 0],
                    [1, 11, 12, 3, 21, 2]])
print(mask_prompt_and_pad(ids, prompt_lens=[3, 4], pad_id=0))
```
::

Row 0 has a trailing pad. That pad must not be a target. Row 1 has no pad. Prompt lengths differ, so the mask is per row.

## EOS, EOT, and Infinite Generation

Training must include a **stop token** at the end of the assistant turn. Serving must treat that same id as a stop condition in [decoding](/llm/28-decoding-and-sampling). Two failure modes produce infinite generation up to `max_tokens`:

1. Training never asked the model to emit stop, because EOS was stripped or masked.
2. Training used token `EOT_A`, and serving stops only on `EOS_B`. The model emits `EOT_A`, the sampler ignores it, and generation continues.

::code-wrapper{language="python"}
```python
def stops(token_id, stop_ids):
    return token_id in stop_ids

# Train ended assistant turns with id 2. Serve only stops on id 99.
train_stop = 2
serve_stops = {99}
print(stops(train_stop, serve_stops))  # False — sampler will not halt
```
::

Chat models often distinguish:

- **EOS** — end of sequence, inherited from pretraining.
- **EOT / end-of-turn** — end of this assistant message, so a later user turn can follow.
- **EOS of the tokenizer** versus **generation_config.eos_token_id**, which may be a list.

Print `tokenizer.eos_token_id`, the template's end marker id, and the sampler stop list. They must agree on the id that ends an assistant turn.

::code-wrapper{language="python"}
```python
def append_stop(completion_ids, stop_id):
    if not completion_ids or completion_ids[-1] != stop_id:
        return completion_ids + [stop_id]
    return completion_ids

print(append_stop([20, 21], 2))
print(append_stop([20, 21, 2], 2))  # do not double the stop token
```
::

Double EOS is a milder bug: the model learns to emit two stops. Missing EOS is the hang.

If the template already inserts `<|end|>` as text, tokenize the **rendered string**, then check that the stop id appears. Building ids by concatenating pieces can drop the stop if one piece forgot it.

## Pad versus EOS

Batches pad shorter sequences to a common length. Padding needs a pad id and an attention mask. EOS means "the sequence ended." Those are different jobs.

| Id | Role | Attention | Loss label |
|---|---|---|---|
| pad | filler for batching | pad keys ignored | `-100` |
| eos | real stop token | visible | trained, at least once per turn |

Some tokenizers set `pad_token = eos_token` because the original vocab had no pad. That alias is workable **only** with an attention mask that marks pads, and with labels that set pad positions to `-100`. If you leave pad labels equal to eos, the model is trained to emit EOS on every pad slot, and also sees EOS as a key in positions that should be empty.

::code-wrapper{language="python"}
```python
import torch

def pack_row(ids, max_len, pad_id, eos_id):
    ids = list(ids)
    if len(ids) > max_len:
        ids = ids[:max_len]
    attn = [1] * len(ids) + [0] * (max_len - len(ids))
    ids = ids + [pad_id] * (max_len - len(ids))
    labels = [t if a == 1 else -100 for t, a in zip(ids, attn)]
    return ids, attn, labels

# pad_id equals eos_id, as in some GPT-2 style tokenizers.
print(pack_row([5, 6, 2], max_len=6, pad_id=2, eos_id=2))
```
::

The packed ids end with `2, 2, 2`. Attention is `1, 1, 1, 0, 0, 0`. Labels are `5, 6, 2, -100, -100, -100`. The real EOS is trained. The pad copies of id `2` are ignored. If attention were all ones, the model would treat pads as real EOS tokens.

Left padding versus right padding also matters at serve time. Batched generate often left-pads so the last real token aligns. Training usually right-pads. Mixing them without an attention mask shifts positions. [Chapter 12](/llm/12-positional-encodings) is the reason positions must match the real tokens.

## Replay Mix to Reduce Forgetting

SFT on a narrow instruction set can **forget** pretraining skills: the loss on raw text rises, code quality drops, or the model refuses to continue a document. A **replay mix** (also called rehearsal) adds a fraction of pretraining-style tokens, or of earlier SFT data, into each batch.

::code-wrapper{language="python"}
```python
def mix_counts(n_sft, replay_frac):
    # replay_frac is the share of examples drawn from the replay pool.
    n_replay = int(round(n_sft * replay_frac / (1.0 - replay_frac)))
    return n_sft, n_replay

print(mix_counts(1000, 0.1))  # 1000 SFT + 111 replay ≈ 10% replay
```
::

Replay examples usually use **full-token loss**, because they are plain language-model text. Instruction examples use completion-only loss. Tag each example with its loss mode. A single mask rule for both will either train on instruction prompts or ignore replay tokens.

Keep a small pretraining-style validation set during SFT. If that loss climbs while instruction loss falls, increase replay, lower the learning rate, or shorten the run. [Chapter 18](/llm/18-optimizers-schedules-and-dynamics) still applies: SFT often uses a smaller peak LR than pretraining, with warmup.

Catastrophic forgetting is a spectrum. One epoch on a clean mix may be enough. Ten epochs on 5k paraphrases of the same 200 prompts will memorize.

## Overfitting to Phrasing

SFT models copy surface form. If every training answer starts with "Sure, here is", the model starts every answer with "Sure, here is", including when the user asked for a bare number. If every refusal uses one sentence, a paraphrase of a harmful request may slip through, and a harmless request that happens to share words may be refused.

::code-wrapper{language="python"}
```python
train_prompts = [
    "Summarize the text.",
    "Summarize the text.",
    "Give a summary of the text.",
]
eval_prompts = [
    "TL;DR?",
    "What is the main point?",
]
print("train unique", len(set(train_prompts)))
print("eval overlap", set(eval_prompts) & set(train_prompts))
```
::

Hold out **paraphrases**. If train loss is low and paraphrase eval is weak, the model fit the template. Fixes: diversify instructions, include terse and verbose answers, and evaluate with prompts written by someone who did not write the training set.

Overfitting also shows up as **length bias**: if training answers are always three paragraphs, the model pads. Match answer length to the task. Stop tokens help only if the target actually ended.

Do not use the SFT eval set as a source of synthetic paraphrases that leak back into training. [Chapter 32](/llm/32-evaluation-benchmarks-and-contamination) is the same rule at benchmark scale.

After SFT, many stacks add preference optimization or [LoRA](/llm/25-lora-qlora-and-peft) adapters. Those later stages inherit the chat template. A DPO run with a different template than SFT is a new format shift.

## A Minimal SFT Collate

::code-wrapper{language="python"}
```python
import torch

def collate_sft(examples, pad_id, max_len):
    # each example: {"input_ids": list[int], "prompt_len": int}
    batch_ids, batch_labels, batch_attn = [], [], []
    for ex in examples:
        ids = ex["input_ids"][:max_len]
        plen = min(ex["prompt_len"], len(ids))
        labels = [-100] * plen + ids[plen:]
        attn = [1] * len(ids)
        pad_n = max_len - len(ids)
        batch_ids.append(ids + [pad_id] * pad_n)
        batch_labels.append(labels + [-100] * pad_n)
        batch_attn.append(attn + [0] * pad_n)
    return {
        "input_ids": torch.tensor(batch_ids),
        "labels": torch.tensor(batch_labels),
        "attention_mask": torch.tensor(batch_attn),
    }

batch = collate_sft(
    [{"input_ids": [1, 10, 3, 20, 2], "prompt_len": 3},
     {"input_ids": [1, 11, 12, 3, 21, 22, 2], "prompt_len": 4}],
    pad_id=0, max_len=8,
)
print(batch["labels"])
```
::

Check one row by hand: prompt labels `-100`, completion labels equal to the completion ids, pads `-100`, attention `0` on pads. That five-minute check catches most SFT format bugs.

## Tips & Tricks

- Render one train example and one serve prompt with the **same** template code path. Diff the strings.
- Train completion-only: prompt labels `-100`, assistant tokens and stop id kept.
- Put the stop token in the labels. Put the same id in the sampler stop list.
- If `pad_token_id == eos_token_id`, rely on `attention_mask` and `-100` labels. Never train on pad positions.
- Tokenize the rendered chat. Do not assume a role string is one token.
- Mix a replay fraction of plain LM text and watch a pretraining-style val loss.
- Hold out paraphrased instructions. Low train loss on one phrasing is weak evidence.
- After SFT, generate with the serve template and a stop-token check before you start preference tuning.

## Edge Cases & Gotchas

- **System prompt only at serve** — training omitted `system`, serving inserts it. The model sees a prefix it never trained on.
- **BOS added twice** — tokenizer `add_special_tokens=True` plus a template that already includes BOS. Positions shift.
- **Truncation that cuts EOS** — `max_len` chops the stop token. The example trains the model to continue. Truncate the prompt, or drop the example.
- **Empty assistant content** — the only trained target is EOS. A batch of empties teaches the model to stop immediately.
- **Loss on user turns in multi-turn** — the model learns to generate user messages. Mask every non-assistant span unless you intend that.
- **Whitespace after the assistant header** — train render has a newline, serve render does not. The first generated token distribution shifts.
- **`ignore_index` mismatch** — labels use `-1`, loss uses default `-100`. Those `-1` labels become class `-1` and the loss raises, or worse, wraps.
- **Chat template from a different model family** — special tokens missing from the vocab become unknown tokens or split into bytes. Check ids, not just the pretty string.

## Quick Quiz

::code-wrapper{language="python"}
```python
ids = [1, 10, 3, 20, 2]
prompt_len = 3
labels = [-100] * prompt_len + ids[prompt_len:]
print(labels)

# Q2: Serve template ends the assistant turn with id 7. Sampler stops on id 2. What do you observe?
# Q3: pad_id == eos_id == 2, pad labels left as 2. What does the model learn?
# Q4: Train prompts all start with "Please". Eval uses "Could you". What risk?
```
::

<details>
<summary>Answer</summary>

1. `[-100, -100, -100, 20, 2]` — prompt ignored, assistant token `20` and EOS `2` trained.
2. Generation continues after the model emits `7`, until `max_tokens` or until it happens to emit `2`. EOS/EOT mismatch.
3. Pad positions become EOS targets. The model is rewarded for emitting stop in filler slots, and attention may treat pads as real tokens if the attention mask is missing.
4. Phrasing overfit. The model may depend on "Please" as a cue. Paraphrase eval is the check.

</details>

## Key Takeaways

- SFT is causal next-token training on formatted instruction or chat examples. The template is part of the model.
- Train and serve must share role markers, generation prompt, and stop ids.
- Completion-only masks set prompt labels to `-100` and leave prompt tokens in the input.
- Missing EOS, or a train/serve stop-id mismatch, produces generation that runs to `max_tokens`.
- Pad and EOS are different roles. If they share an id, attention masks and `-100` labels must still hide pads.
- A replay mix of plain LM text reduces forgetting of pretraining behavior. Watch a non-instruction val loss.
- SFT overfits phrasing. Hold out paraphrases and vary answer style.
- Next: [chapter 25](/llm/25-lora-qlora-and-peft) fine-tunes the same chat format with adapters instead of full weights.
