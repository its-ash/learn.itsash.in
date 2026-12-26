---
title: "16 — GPT from Scratch"
description: "A compact decoder-only GPT in PyTorch: token and position embeddings, causal self-attention, Pre-LN blocks, weight-tied LM head, training step, and generation."
section: "Building a GPT"
tags: ["gpt", "pytorch", "causal-attention", "language-model", "generation"]
---

# 16 — GPT from Scratch

You have attention, positions, norms, and a tokenizer. The remaining job is to assemble them into one module that maps token IDs to next-token logits, trains with cross-entropy, and samples text. This chapter builds a tiny GPT you can run on CPU. The shapes stay the same when you later widen the model. If a tensor rank is wrong here, it will still be wrong at scale.

**Practice goal** · Assemble the modules below, run one training step on a toy batch, and generate 20 tokens from a start ID.

::request-flow{steps="ID batch/Token vectors/GPT blocks/Next-ID loss" actions="Embed,Decode,Shift" notes="For two sequences of four tokens the input shape is 2 × 4. Verify all IDs fit the vocabulary.|At width eight the lookup returns 2 × 4 × 8. Inject positions consistently in training and generation.|Use a causal mask and residual blocks that preserve the shape. Change the last token to verify earlier outputs stay fixed.|Project to 2 × 4 × V scores. Compare each row against the next token and deliberately overfit one tiny batch first."}
::

**Design experiment** · Double the context while keeping width and depth fixed. Watch the cache grow while the weight count stays constant. Reset the context, then double the width and compare the two costs.

::model-lab
::

## Quick prediction

`idx` has shape `(B, T) = (2, 8)`. The model uses `n_embd = 32`, `n_head = 4`, `vocab_size = 100`. What are the shapes of token embeddings, attention scores per head, and LM logits?

::code-wrapper{language="python"}
```python
B, T, C, nh, V = 2, 8, 32, 4, 100
# tok_emb(idx) -> ?
# att scores   -> ?
# logits       -> ?
```
::

<details>
<summary>Check your reasoning</summary>

Token embeddings are `(2, 8, 32)`. Each head has width `C / nh = 8`. Causal attention scores are `(2, 4, 8, 8)` — batch, heads, query time, key time. LM logits are `(2, 8, 100)`: a vocabulary distribution at every position.

</details>

<details>
<summary>Compare your solution</summary>

::code-wrapper{language="python"}
```python
import torch
import torch.nn as nn

B, T, C, nh, V = 2, 8, 32, 4, 100
idx = torch.randint(0, V, (B, T))          # (B, T)
tok = nn.Embedding(V, C)
x = tok(idx)                               # (B, T, C)
print(tuple(x.shape))                      # (2, 8, 32)

hs = C // nh
q = torch.randn(B, nh, T, hs)              # (B, nh, T, hs)
k = torch.randn(B, nh, T, hs)
att = q @ k.transpose(-2, -1)              # (B, nh, T, T)
print(tuple(att.shape))                    # (2, 4, 8, 8)

head = nn.Linear(C, V, bias=False)
logits = head(x)                           # (B, T, V)
print(tuple(logits.shape))                 # (2, 8, 100)
```
::

If logits come out `(B, V)`, you pooled time away. Language modeling needs a distribution at every position.

</details>

## Configuration and Embeddings

A GPT maps IDs to vectors, adds position information, runs a stack of decoder blocks, then projects to vocabulary logits. Start with a config object so every module shares the same widths.

::code-wrapper{language="python"}
```python
from dataclasses import dataclass

@dataclass
class GPTConfig:
    vocab_size: int = 256
    block_size: int = 64      # max context T
    n_layer: int = 4
    n_head: int = 4
    n_embd: int = 128
    dropout: float = 0.0
    bias: bool = False
```
::

Token embeddings are a lookup table. Position embeddings are a second table indexed by `0 .. T-1`. Learned absolute positions are enough for this build. RoPE and other schemes are in [12 — Positional Encodings](/llm/12-positional-encodings).

::code-wrapper{language="python"}
```python
import torch
import torch.nn as nn

class Embeddings(nn.Module):
    def __init__(self, cfg: GPTConfig):
        super().__init__()
        self.tok = nn.Embedding(cfg.vocab_size, cfg.n_embd)   # (V, C)
        self.pos = nn.Embedding(cfg.block_size, cfg.n_embd)   # (Tmax, C)
        self.drop = nn.Dropout(cfg.dropout)

    def forward(self, idx):
        # idx: (B, T) int64
        B, T = idx.shape
        if T > self.pos.num_embeddings:
            raise ValueError(f"sequence length {T} > block_size")
        pos = torch.arange(T, device=idx.device)              # (T,)
        x = self.tok(idx) + self.pos(pos)                     # (B, T, C)
        return self.drop(x)
```
::

`self.pos(pos)` broadcasts over batch. Adding token and position vectors requires the same `n_embd`. If `T` exceeds `block_size`, the position table has no row. Crop the context; do not index past the table.

## Causal Self-Attention

Each head reads the residual stream, produces queries, keys, and values, and mixes values with causal weights. Position `t` may attend to `0 .. t` only. Masks and KV cache are covered in [11 — Multi-Head Attention, Masks, and KV Cache](/llm/11-multi-head-attention-masks-and-kv-cache). Here the training forward pass uses a full causal mask and no cache.

::code-wrapper{language="python"}
```python
import math
import torch
import torch.nn as nn
import torch.nn.functional as F

class CausalSelfAttention(nn.Module):
    def __init__(self, cfg: GPTConfig):
        super().__init__()
        if cfg.n_embd % cfg.n_head != 0:
            raise ValueError("n_embd must be divisible by n_head")
        self.n_head = cfg.n_head
        self.n_embd = cfg.n_embd
        self.c_attn = nn.Linear(cfg.n_embd, 3 * cfg.n_embd, bias=cfg.bias)
        self.c_proj = nn.Linear(cfg.n_embd, cfg.n_embd, bias=cfg.bias)
        self.attn_drop = nn.Dropout(cfg.dropout)
        self.resid_drop = nn.Dropout(cfg.dropout)
        mask = torch.tril(torch.ones(cfg.block_size, cfg.block_size))
        self.register_buffer("mask", mask.view(1, 1, cfg.block_size, cfg.block_size))

    def forward(self, x):
        B, T, C = x.shape                                 # (B, T, C)
        qkv = self.c_attn(x)                              # (B, T, 3C)
        q, k, v = qkv.split(C, dim=2)                     # each (B, T, C)
        hs = C // self.n_head
        q = q.view(B, T, self.n_head, hs).transpose(1, 2)  # (B, nh, T, hs)
        k = k.view(B, T, self.n_head, hs).transpose(1, 2)
        v = v.view(B, T, self.n_head, hs).transpose(1, 2)
        att = (q @ k.transpose(-2, -1)) / math.sqrt(hs)   # (B, nh, T, T)
        att = att.masked_fill(self.mask[:, :, :T, :T] == 0, float("-inf"))
        att = F.softmax(att, dim=-1)
        att = self.attn_drop(att)
        y = att @ v                                       # (B, nh, T, hs)
        y = y.transpose(1, 2).contiguous().view(B, T, C)   # (B, T, C)
        return self.resid_drop(self.c_proj(y))
```
::

The scale `1/sqrt(head_size)` keeps dot products from growing with width. The causal mask fills future keys with `-inf` before softmax. Slice the mask to `T` so a short sequence still works. `contiguous()` after transpose makes the following `view` legal.

Probe the mask once:

::code-wrapper{language="python"}
```python
# After constructing attn and a random x of length T:
# y1 = attn(x)
# x2 = x.clone(); x2[:, -1] += 1.0     # change only the last token
# y2 = attn(x2)
# earlier positions must match: y1[:, :-1] ≈ y2[:, :-1]
```
::

If early positions change, the mask is wrong or missing.

## Feed-Forward and the Block

The FFN is position-wise. This build uses GELU with 4× expansion. SwiGLU is a drop-in replacement if you change hidden width as in [13 — Transformer Blocks: Norms, Residuals, FFNs](/llm/13-transformer-blocks-norms-residuals-ffns). The block is Pre-LN: norm, sublayer, residual add.

::code-wrapper{language="python"}
```python
import torch.nn as nn

class MLP(nn.Module):
    def __init__(self, cfg: GPTConfig):
        super().__init__()
        self.fc = nn.Linear(cfg.n_embd, 4 * cfg.n_embd, bias=cfg.bias)
        self.proj = nn.Linear(4 * cfg.n_embd, cfg.n_embd, bias=cfg.bias)
        self.drop = nn.Dropout(cfg.dropout)

    def forward(self, x):
        # x: (B, T, C) -> (B, T, 4C) -> (B, T, C)
        return self.drop(self.proj(nn.functional.gelu(self.fc(x))))

class Block(nn.Module):
    def __init__(self, cfg: GPTConfig):
        super().__init__()
        self.ln1 = nn.LayerNorm(cfg.n_embd, bias=cfg.bias)
        self.attn = CausalSelfAttention(cfg)
        self.ln2 = nn.LayerNorm(cfg.n_embd, bias=cfg.bias)
        self.mlp = MLP(cfg)

    def forward(self, x):
        # x: (B, T, C)
        x = x + self.attn(self.ln1(x))
        x = x + self.mlp(self.ln2(x))
        return x
```
::

Dropout inside attention and MLP is on the branch. The residual add sees a clean skip. `nn.LayerNorm` defaults to a bias; `bias=False` matches many GPT implementations more closely. Pick one and stay consistent with init in [17 — Initialization and Residual Scaling](/llm/17-initialization-and-residual-scaling).

## The Full Model, LM Head, and Weight Tying

Stack embeddings, `n_layer` blocks, a final norm, and a linear LM head. **Weight tying** shares the token embedding matrix with the LM head: the head weight is `(V, C)` and equals `tok.weight`. That saves parameters and couples input and output token geometry.

::code-wrapper{language="python"}
```python
import torch
import torch.nn as nn
import torch.nn.functional as F

class GPT(nn.Module):
    def __init__(self, cfg: GPTConfig):
        super().__init__()
        self.cfg = cfg
        self.emb = Embeddings(cfg)
        self.blocks = nn.ModuleList([Block(cfg) for _ in range(cfg.n_layer)])
        self.ln_f = nn.LayerNorm(cfg.n_embd, bias=cfg.bias)
        self.lm_head = nn.Linear(cfg.n_embd, cfg.vocab_size, bias=False)
        self.lm_head.weight = self.emb.tok.weight          # weight tying
        self.apply(self._init_weights)

    def _init_weights(self, module):
        if isinstance(module, nn.Linear):
            nn.init.normal_(module.weight, mean=0.0, std=0.02)
            if module.bias is not None:
                nn.init.zeros_(module.bias)
        elif isinstance(module, nn.Embedding):
            nn.init.normal_(module.weight, mean=0.0, std=0.02)

    def forward(self, idx, targets=None):
        # idx: (B, T)
        x = self.emb(idx)                                 # (B, T, C)
        for block in self.blocks:
            x = block(x)                                  # (B, T, C)
        x = self.ln_f(x)                                  # (B, T, C)
        logits = self.lm_head(x)                          # (B, T, V)
        loss = None
        if targets is not None:
            # targets: (B, T) next-token IDs, already aligned
            B, T, V = logits.shape
            loss = F.cross_entropy(
                logits.reshape(B * T, V),
                targets.reshape(B * T),
            )
        return logits, loss
```
::

Tying must happen **after** both modules exist and **before** or with care around init. If you call `self.apply(init)` after tying, both names still refer to one parameter. If you later assign `lm_head.weight` to a new tensor, tying breaks.

The final LayerNorm is required for Pre-LN. Without it, logit scale follows residual-stream growth.

Parameter count check:

::code-wrapper{language="python"}
```python
def n_params(model):
    seen = set()
    n = 0
    for p in model.parameters():
        if id(p) not in seen:
            seen.add(id(p))
            n += p.numel()
    return n

cfg = GPTConfig()
model = GPT(cfg)
print(n_params(model))
print(model.lm_head.weight.data_ptr() == model.emb.tok.weight.data_ptr())
```
::

Count unique tensors. A naive `sum(p.numel() for p in model.parameters())` double-counts tied weights because both modules list the same parameter.

## Data, One Training Step, and a Tiny Loop

For a smoke test, use a repeating byte corpus. Real pretraining uses packed windows from [15 — Pretraining Data Pipelines](/llm/15-pretraining-data-pipelines). The loss interface is the same: inputs `x[:, :-1]` or a window, targets the next IDs.

::code-wrapper{language="python"}
```python
import torch

def make_corpus():
    text = "abcdefghijklmnopqrstuvwxyz " * 200
    data = torch.tensor([ord(c) for c in text], dtype=torch.long)
    return data

def get_batch(data, block_size, batch_size, device):
    ix = torch.randint(0, len(data) - block_size - 1, (batch_size,))
    x = torch.stack([data[i:i + block_size] for i in ix])
    y = torch.stack([data[i + 1:i + 1 + block_size] for i in ix])
    return x.to(device), y.to(device)                     # both (B, T)
```
::

Targets are the input shifted by one. If `x` and `y` are identical, you trained an autoencoder, not a language model.

::code-wrapper{language="python"}
```python
import torch

def train_step(model, opt, x, y):
    model.train()
    logits, loss = model(x, y)            # logits (B, T, V)
    opt.zero_grad(set_to_none=True)
    loss.backward()
    opt.step()
    return loss.item()

device = "cpu"
cfg = GPTConfig(vocab_size=256, block_size=32, n_layer=2, n_head=4, n_embd=64)
model = GPT(cfg).to(device)
opt = torch.optim.AdamW(model.parameters(), lr=3e-4)
data = make_corpus()

x, y = get_batch(data, cfg.block_size, batch_size=8, device=device)
print("step0", train_step(model, opt, x, y))
```
::

A few hundred steps on this toy corpus should drive loss down because the sequence is periodic. That proves the graph trains. It does not prove the model generalizes. Optimizer details are in [18 — Optimizers, Schedules, and Dynamics](/llm/18-optimizers-schedules-and-dynamics).

::code-wrapper{language="python"}
```python
for step in range(200):
    x, y = get_batch(data, cfg.block_size, 8, device)
    loss = train_step(model, opt, x, y)
    if step % 50 == 0:
        print(step, round(loss, 4))
```
::

Watch for NaNs. If loss is NaN at step 0, check targets outside `[0, vocab_size)` and a learning rate that is far too high. If loss stays near `log(vocab_size)`, the model is still near uniform: `log(256) ≈ 5.55` for bytes.

## Generation Loop

Generation is a loop: run the model on the current context, take logits at the last position, sample an ID, append, repeat. Crop context to `block_size`. Use `eval()` so dropout is off.

::code-wrapper{language="python"}
```python
import torch
import torch.nn.functional as F

@torch.no_grad()
def generate(model, idx, max_new_tokens, temperature=1.0):
    # idx: (B, T) start tokens
    model.eval()
    for _ in range(max_new_tokens):
        idx_cond = idx[:, -model.cfg.block_size:]          # (B, T_crop)
        logits, _ = model(idx_cond)                        # (B, T_crop, V)
        logits = logits[:, -1, :] / max(temperature, 1e-8) # (B, V)
        probs = F.softmax(logits, dim=-1)
        next_id = torch.multinomial(probs, num_samples=1)  # (B, 1)
        idx = torch.cat([idx, next_id], dim=1)             # (B, T+1)
    return idx
```
::

::code-wrapper{language="python"}
```python
start = torch.zeros((1, 1), dtype=torch.long)   # byte 0, or any start ID
out = generate(model, start, max_new_tokens=40, temperature=0.8)
print(bytes(out[0].tolist()).decode("latin1"))
```
::

Temperature divides logits before softmax. Values below 1 sharpen the distribution. Greedy decode is `argmax` instead of `multinomial`. Sampling algorithms beyond this loop are in the decoding chapter later in the course; the tensor contract stays `(B, T) -> last-step logits`.

This loop recomputes the full context every step. It is correct and slow. A KV cache stores past keys and values so each new token costs one position of attention. Add the cache only after the uncached loop matches a reference greedy decode.

## Assemble and Sanity-Check

Put the pieces in one file in this order: `GPTConfig`, `Embeddings`, `CausalSelfAttention`, `MLP`, `Block`, `GPT`, `get_batch`, `train_step`, `generate`. Then run four checks before any long job.

::code-wrapper{language="python"}
```python
cfg = GPTConfig(vocab_size=256, block_size=16, n_layer=2, n_head=4, n_embd=32)
model = GPT(cfg)
idx = torch.randint(0, 256, (2, 16))
targets = torch.randint(0, 256, (2, 16))
logits, loss = model(idx, targets)
assert logits.shape == (2, 16, 256)
assert loss.ndim == 0
loss.backward()
# causal probe on the first block
x = model.emb(idx)
y1 = model.blocks[0](x)
x2 = x.clone(); x2[:, -1] += 0.5
y2 = model.blocks[0](x2)
assert torch.allclose(y1[:, :-1], y2[:, :-1], atol=1e-5)
print("ok", float(loss))
```
::

If the causal assert fails, stop. Training a non-causal decoder leaks the answer token into the input position that should predict it. Loss looks excellent and generation fails.

Overfit one batch as a second check: repeat `train_step` on the same `(x, y)` until loss is near zero. If a tiny model cannot memorize one batch, the bug is in the graph, the shift, or the optimizer, not in the dataset size.

## Tips & Tricks

- Print shapes at embedding, attention scores, block output, and logits on the first forward. Most GPT bugs are rank errors.
- Keep `x` and `y` shifted by one. Write an assert: `torch.equal(x[:, 1:], y[:, :-1])` when both come from one window.
- Tie weights explicitly and verify `data_ptr` equality after init.
- Call `model.eval()` and `torch.no_grad()` in `generate`. Restore `train()` if you resume training.
- Crop context on the left: `idx[:, -block_size:]`. Dropping the right side throws away the newest tokens.
- Overfit one batch before you collect more data. A model that cannot fit 8 sequences will not fit a crawl.

## Edge Cases & Gotchas

- **`n_embd % n_head != 0`** — head reshape fails or silently mis-groups channels if you force a view.
- **Mask not sliced to `T`** — a buffer of size `block_size` used at full size with a shorter sequence broadcasts incorrectly or errors.
- **Softmax over the wrong dim** — attention must normalize over keys (`dim=-1` on `(B, nh, T, T)`). Softmax over queries mixes the wrong axis.
- **Missing `contiguous`** — `view` after `transpose` can throw. `reshape` hides the bug until a later kernel.
- **Weight tying after optimizer construction** — the optimizer may still hold the old untied head parameter. Tie first, then build AdamW.
- **Targets on device mismatch** — `idx` on GPU and `targets` on CPU fails in `cross_entropy`.
- **`vocab_size` smaller than max ID** — embedding lookup asserts or wraps. Byte models need `vocab_size >= 256` plus specials.
- **Generation without crop** — after `block_size` steps, position embeddings index out of range.
- **Train-mode generate** — dropout changes samples. Temperature is not the cause.

## Quick Quiz

A student reports near-zero training loss on next-token prediction. Generation from a prompt repeats the prompt and then copies future training tokens. The causal mask buffer exists. `x` and `y` were built as the same slice `data[i:i+T]`. What happened?

::code-wrapper{language="python"}
```python
x = data[i:i + T]
y = data[i:i + T]     # same as x
logits, loss = model(x, y)
```
::

<details>
<summary>Answer</summary>

The targets equal the inputs. The model is trained to emit the current token, which it already sees, so loss collapses. That is not next-token prediction. Build `y = data[i+1:i+1+T]`.

The causal mask can still be correct. Leakage here is in the labels, not in attention. After the fix, loss should start near `log(vocab_size)` and generation should continue past the prompt instead of copying an aligned echo.

Also confirm `generate` uses the last-position logits. If it sampled `logits[:, 0, :]`, the prompt would not condition the next token correctly.

</details>

## Key Takeaways

- A GPT is embeddings, a stack of Pre-LN causal blocks, a final norm, and an LM head.
- Keep shapes explicit: IDs `(B, T)`, stream `(B, T, C)`, scores `(B, nh, T, T)`, logits `(B, T, V)`.
- Causal masking must hide future tokens. Probe it by perturbing the last position.
- Weight tying shares the token embedding with the LM head. Count unique parameters.
- Targets are inputs shifted by one. Same-slice labels fake a perfect loss.
- Generation crops context, reads last-step logits, and runs in eval mode.
- Init and residual scale are next in [17 — Initialization and Residual Scaling](/llm/17-initialization-and-residual-scaling). The training dynamics are in [18 — Optimizers, Schedules, and Dynamics](/llm/18-optimizers-schedules-and-dynamics).
