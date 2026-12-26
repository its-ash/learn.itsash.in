---
title: "15 — Pretraining Data Pipelines"
description: "Crawl cleaning, exact and near dedup, quality filters, packing, document separators, EOS loss, eval contamination, and mixture weights."
section: "Data"
tags: ["pretraining", "data", "dedup", "packing", "contamination", "mixture"]
---

# 15 — Pretraining Data Pipelines

You download a Common Crawl snapshot, tokenize it, and start a GPT run. Training loss falls. Eval loss on a held-out news set also falls, then a benchmark score looks unusually high. Later you find the same benchmark questions copied onto dozens of scraped pages, and the same blog footer repeated thousands of times. The optimizer did its job. The pipeline fed it duplicated and leaked text. Pretraining quality is decided before the first forward pass.

**Practice goal** · Pack two tokenized documents into a fixed window with EOS separators, and mark which positions receive next-token loss.

::request-flow{steps="Documents/Filtered set/Split manifest/Packed batches" actions="Clean,Assign,Pack" notes="Record source, permitted use and document identity so a bad source can later be removed.|Remove malformed text and group near-duplicates. Track which languages disappear under the filters.|Keep related versions on one side of the train and evaluation boundary. Save document assignments for reproducibility.|Tokenize, mark document ends and pack windows. Define whether attention may cross document boundaries."}
::

## Quick prediction

Documents `A = [10, 11]` and `B = [20]` are packed with EOS id `0` into a window of length 6, padding with `-1` if needed. The model predicts the next token. Which target positions should contribute to the loss if pad is ignored and EOS **is** a real target?

::code-wrapper{language="python"}
```python
# packed input ids, length 6
ids = [10, 11, 0, 20, 0, -1]
```
::

<details>
<summary>Check your reasoning</summary>

Next-token targets are the sequence shifted by one: `[11, 0, 20, 0, -1, ?]`. Positions whose target is `-1` are pad and must be masked. Targets `11`, `0`, `20`, and `0` are real. The model should learn to emit EOS after each document, so those `0` targets stay in the loss.

</details>

<details>
<summary>Compare your solution</summary>

::code-wrapper{language="python"}
```python
ids = [10, 11, 0, 20, 0, -1]
targets = ids[1:] + [-1]
loss_mask = [t != -1 for t in targets]
print(targets)     # [11, 0, 20, 0, -1, -1]
print(loss_mask)   # [True, True, True, True, False, False]
```
::

If you also masked EOS targets, the model would never be trained to stop a document. If you left pad in the loss, the model would be trained to predict `-1` or whatever pad ID you used.

</details>

## Crawl Cleaning

A web crawl is HTML, boilerplate, language mix, malware pages, and machine-generated spam. Cleaning turns documents into plain text with a source ID and a language tag.

Typical stages:

1. Extract main text from HTML. Drop nav, cookie banners, and script.
2. Detect language. Route or drop documents outside the mixture plan.
3. Normalize Unicode with the **same** policy as the tokenizer in [14 — Tokenization](/llm/14-tokenization).
4. Remove documents that are too short, too long, or mostly punctuation.
5. Strip or hash personal data if your policy requires it. Do not pretend a regex catches every secret.

::code-wrapper{language="python"}
```python
import re
import unicodedata

def clean_text(html_text):
    text = unicodedata.normalize("NFC", html_text)
    text = text.replace("\u00a0", " ")          # nbsp -> space
    text = re.sub(r"[ \t]+", " ", text)
    text = re.sub(r"\n{3,}", "\n\n", text)
    return text.strip()

print(clean_text("Hello\u00a0\u00a0world\n\n\n"))
```
::

Over-cleaning is also a failure. If you collapse all whitespace, code and tables become unreadable. If you drop every page with a high symbol ratio, you may drop useful math and source code. Keep a raw sample and a cleaned sample for the same URL and read them.

Store provenance: URL, crawl date, cleaner version. When a later eval looks wrong, you need to find the document, not only the token IDs.

## Exact and Near Dedup

**Exact dedup** hashes normalized text and keeps one copy. It removes identical mirrors and repeated license blocks if you hash the full document.

::code-wrapper{language="python"}
```python
import hashlib

def exact_key(text):
    norm = " ".join(text.split()).lower()
    return hashlib.sha256(norm.encode("utf-8")).hexdigest()

docs = ["Hello world", "hello   world", "Different"]
seen, kept = set(), []
for d in docs:
    k = exact_key(d)
    if k not in seen:
        seen.add(k)
        kept.append(d)
print(kept)   # first two collapse if you lowercased and squeezed space
```
::

Normalization before hashing is a policy choice. Lowercasing merges documents that differ only by case. That may be right for dedup and wrong for the training text you keep.

**Near dedup** catches documents that are almost the same: syndicated articles, template pages, and quote-heavy copies. Exact hashes miss them because one word changed.

A practical sketch:

- shingle the document into overlapping n-grams
- MinHash or SimHash the shingle set
- cluster documents whose signatures are close
- keep one representative per cluster

::code-wrapper{language="python"}
```python
def shingles(text, n=5):
    toks = text.split()
    return {" ".join(toks[i:i + n]) for i in range(max(len(toks) - n + 1, 0))}

a = shingles("the quick brown fox jumps over the lazy dog")
b = shingles("the quick brown fox jumps over a lazy dog")
jaccard = len(a & b) / len(a | b)
print(round(jaccard, 3))   # high overlap, not exact match
```
::

Near-dedup thresholds are domain-specific. Aggressive clustering can delete legitimate revisions of a page. Weak clustering leaves near-copies that the model memorizes. After clustering, sample pairs from the same cluster and read them.

Dedup **across** train and eval is a separate pass. Train-set internal dedup does not remove benchmark leakage.

## Quality Filters

Quality filters drop documents that are unlikely to teach useful next-token prediction. They are heuristics, not a proof of quality.

Useful signals:

- language ID confidence
- length in tokens after tokenization
- fraction of alphabetic characters vs symbols
- repetition: unique n-grams / total n-grams
- stopword or function-word rate for the claimed language
- perplexity under a small reference LM (high perplexity can mean junk **or** a rare domain)

::code-wrapper{language="python"}
```python
def repetition_ratio(text, n=3):
    toks = text.split()
    if len(toks) < n:
        return 1.0
    grams = [tuple(toks[i:i + n]) for i in range(len(toks) - n + 1)]
    return 1.0 - (len(set(grams)) / len(grams))

spam = "buy now " * 40
prose = "The committee published the minutes after the vote."
print(round(repetition_ratio(spam), 3))
print(round(repetition_ratio(prose), 3))
```
::

A high repetition ratio flags generated spam and also flags some tables and lyrics. Read false positives before you raise the threshold.

Filters interact with mixture weights. If you drop most of a code crawl as "too many symbols", your code mixture weight is fiction. Measure token counts **after** filtering.

Keep a reject log with the filter name. When the model cannot write a for-loop, check whether the code filter removed the training data.

## Packing and Document Separators

Training windows have fixed length `T`. Documents do not. **Packing** concatenates tokenized documents into a stream and cuts windows of length `T`.

::code-wrapper{language="python"}
```python
def pack(docs, eos_id, seq_len):
    stream = []
    for doc in docs:
        stream.extend(doc)
        stream.append(eos_id)
    windows = []
    for i in range(0, len(stream) - seq_len + 1, seq_len):
        windows.append(stream[i:i + seq_len])
    return windows

docs = [[10, 11, 12], [20, 21], [30]]
print(pack(docs, eos_id=0, seq_len=4))
```
::

A window can contain the end of one document and the start of the next. The EOS token is the separator. Without it, the model treats unrelated documents as one sequence and learns false transitions.

Some trainers also reset attention at document boundaries so tokens cannot attend across EOS. That is a modeling choice. If you pack without a block-diagonal mask, the model **can** attend across documents. EOS still marks the boundary in the token stream. Be consistent between train and the story you tell yourself about context.

Padding is the alternative for short batches: one document per row, pad to `T`. Padding wastes compute on empty positions. Packing fills the window. Packing needs correct loss masks at EOS and at any leftover tail.

::code-wrapper{language="python"}
```python
# leftover tail shorter than seq_len: drop it, or pad and mask
stream = [10, 11, 0, 20, 21, 0, 30]
seq_len = 4
full = len(stream) // seq_len
print(stream[: full * seq_len])   # drop the tail [30] or carry to next shard
```
::

Carry leftover tokens across shard boundaries if you want every token trained. Dropping every tail silently downweights the ends of files.

## Loss on EOS

The training target at position `t` is the token at `t+1`. If EOS is in the stream, some targets **are** EOS. Those positions teach the model that a document ended.

::code-wrapper{language="python"}
```python
import torch
import torch.nn.functional as F

# logits: (B, T, V), targets: (B, T), ignore_index for pad
def lm_loss(logits, targets, pad_id=-100):
    B, T, V = logits.shape
    return F.cross_entropy(
        logits.reshape(B * T, V),
        targets.reshape(B * T),
        ignore_index=pad_id,
    )
```
::

Use `ignore_index` for pad, not for EOS. If EOS and pad share an ID, you cannot ignore pad without also ignoring EOS. Give them distinct IDs.

::code-wrapper{language="python"}
```python
# input:  [tok, tok, EOS, tok]
# target: [tok, EOS, tok, ...]
# loss on the EOS target: keep it
# loss on pad targets: ignore
```
::

If you mask EOS because "it is not content", generation never learns a stop token from pretraining. Later SFT may add stop behavior, but the base model will ramble. Chapter [24 — Supervised Fine-Tuning and Chat Templates](/llm/24-supervised-fine-tuning-and-chat-templates) adds chat stops; it does not repair a tokenizer that never emitted EOS during pretraining.

Also mask the last position of a window if you did not include its next-token target. Off-by-one target shifts are a common packing bug: training to predict the current token instead of the next.

## Contamination vs Eval Sets

**Contamination** means eval items, or close paraphrases, appear in pretraining data. Scores then mix generalization with memorization. Chapter [32 — Evaluation, Benchmarks, and Contamination](/llm/32-evaluation-benchmarks-and-contamination) covers measurement. The pipeline's job is to reduce leakage before training.

Checks:

- exact match of eval questions or answers against the train corpus
- n-gram overlap (for example 13-gram) between eval and train
- URL or dataset-name search in crawl metadata
- near-dup of eval items against train documents

::code-wrapper{language="python"}
```python
def ngrams(text, n=13):
    toks = text.split()
    return {" ".join(toks[i:i + n]) for i in range(max(len(toks) - n + 1, 0))}

def overlap_frac(eval_text, train_ngrams, n=13):
    g = ngrams(eval_text, n)
    if not g:
        return 0.0
    return len(g & train_ngrams) / len(g)

# Build train_ngrams from the packed corpus, not from a 1% sample only.
```
::

A 1% sample can miss a leaked benchmark that lives in a small high-quality subset. Scan the data you actually train on.

Decontamination is imperfect. Paraphrases and translated items survive n-gram filters. Report the method and the remaining overlap. Do not claim a clean eval because you dropped exact string matches only.

Hold out a validation slice from the **same** pipeline as training, with the same tokenizer and packing. A validation set cleaned differently from train measures the cleaner, not the model.

## Data Mixture Weights

Pretraining corpora are mixtures: web, books, code, papers, encyclopedias. **Mixture weights** set how often each source is sampled. Weights can be defined over documents or over tokens. Token weights are what the optimizer sees.

::code-wrapper{language="python"}
```python
import random

# token counts after filtering — illustrative, not a published mix
sources = {
    "web": 800_000,
    "code": 150_000,
    "books": 50_000,
}
# upsample code relative to its natural token share
weights = {"web": 0.70, "code": 0.25, "books": 0.05}

def sample_source(weights, rng):
    names = list(weights)
    probs = [weights[n] for n in names]
    return rng.choices(names, weights=probs, k=1)[0]

rng = random.Random(0)
print([sample_source(weights, rng) for _ in range(8)])
```
::

If you sample documents uniformly, long documents contribute more tokens. If you sample sources by document count, a source of short pages is under-weighted in tokens. Log **tokens consumed per source** during training, not only the configured weights.

::code-wrapper{language="python"}
```python
from collections import Counter

consumed = Counter()
# after each packed window:
# consumed[source_of_window] += seq_len
# print({k: v / sum(consumed.values()) for k, v in consumed.items()})
```
::

Upsampling a small source repeats its documents. Combine upsampling with dedup, or the model memorizes the small set. Downsampling web reduces junk and also reduces coverage.

Change one mixture weight at a time when you debug a skill. If code quality drops, check code token share after filters, then the tokenizer fertility of code, then the mixture.

## Tips & Tricks

- Freeze cleaner, dedup, tokenizer, and packer versions in the run config. A silent cleaner change is a new dataset.
- Keep a few hundred raw documents and follow them through every stage. Read them.
- Hash eval sets before the crawl is packed. Scan train shards for those hashes and for n-gram overlap.
- Log tokens per source, EOS rate, pad rate, and mean document length every shard.
- Use distinct pad and EOS IDs. Mask pad. Train on EOS.
- After near-dedup, measure remaining duplicate rate on a sample. Do not trust the job success flag alone.

## Edge Cases & Gotchas

- **HTML extraction drift** — a library upgrade changes boilerplate removal and therefore the corpus. Pin versions.
- **Exact hash without normalize** — `"Hello"` and `"Hello "` survive as two documents.
- **Near-dedup across languages** — shingles on whitespace fail for scripts that do not use spaces. Use character shingles or a language-aware splitter.
- **Packing without EOS** — windows stitch unrelated pages. The model predicts the first token of page B from the last tokens of page A as if they were one article.
- **Cross-document attention** — packing plus full causal attention lets tokens see the previous document. Know whether you intended that.
- **EOS masked as pad** — shared ID or a broad ignore list removes stop training.
- **Validation leakage** — shuffling documents after packing can put adjacent windows from the same document into train and val.
- **Mixture by documents** — configured 10% code by document count can be 2% or 30% by tokens.
- **Filter then tokenize** — length filters in characters disagree with length in tokens when fertility differs by language.

## Quick Quiz

You pack documents with EOS, set `pad_id = eos_id = 0`, and pass `ignore_index=0` to cross-entropy. You also skip decontamination because train-set exact dedup already ran. Validation is a random 0.1% of packed windows. What is wrong?

<details>
<summary>Answer</summary>

Three pipeline bugs:

1. Pad and EOS share ID `0`, and `ignore_index=0` removes every EOS target from the loss. The model is not trained to end documents. Use distinct IDs and ignore only pad.
2. Train-set exact dedup does not remove eval items that appear once in the crawl. Contamination needs a train-vs-eval scan, including near matches.
3. Random windows from the packed stream can place neighboring windows of the same document in train and validation. Split by document or by shard before packing, then pack each split separately.

Loss can still fall while all three problems remain.

</details>

## Key Takeaways

- Cleaning, language ID, and Unicode policy decide what text exists before tokenization.
- Exact dedup removes copies. Near dedup removes templates and syndicated pages. Neither replaces eval decontamination.
- Quality filters need reject logs and false-positive review. Measure mixture tokens after filters.
- Pack documents with EOS separators. Mask pad. Keep EOS in the loss.
- Contamination is train/eval overlap. Scan the data you train on, and split validation by document.
- Mixture weights must be tracked in tokens consumed. Next, those windows train the decoder in [16 — GPT from Scratch](/llm/16-gpt-from-scratch).
