---
title: "14 — Tokenization"
description: "Character, word, and subword vocabularies, BPE merges, byte-level BPE, special tokens, Unicode, train/serve mismatch, and fertility."
section: "Data"
tags: ["tokenization", "bpe", "unicode", "fertility", "special-tokens"]
---

# 14 — Tokenization

You train a character-level GPT on English Wikipedia and the loss looks healthy. Then you switch the same architecture to a 50k BPE vocabulary without changing context length. Sequence length in tokens drops, rare words stop becoming long character chains, and the model finally sees whole morphemes. If you later serve that model with a second tokenizer that splits `"don't"` differently, the IDs no longer match training. The transformer never sees strings. It sees integer IDs. Tokenization is the contract that assigns those IDs.

**Practice goal** · Run BPE merges on a tiny corpus by hand, encode a held-out word, and count tokens per word (fertility).

::request-flow{steps="Raw text/Byte pieces/Merge rules/Token IDs" actions="Encode,Merge,Index" notes="Choose a normalization policy. A space or accented character can change the resulting sequence.|In byte-level BPE, begin with byte symbols so unfamiliar text can still be represented.|Apply learned merges in priority order. Freeze these rules before preparing model inputs.|Look up IDs and check decoding. Reordering the vocabulary invalidates the learned embedding addresses."}
::

## Quick prediction

A BPE tokenizer has merges `l o -> lo` and `lo w -> low`. How does it encode `lowest` if `e`, `s`, and `t` never merged?

::code-wrapper{language="python"}
```python
merges = [("l", "o"), ("lo", "w")]
word = "lowest"
# start as characters: l o w e s t
```
::

<details>
<summary>Check your reasoning</summary>

Apply merges in order. `l o w e s t` becomes `lo w e s t`, then `low e s t`. No further merge applies. The tokens are `low`, `e`, `s`, `t`. The prefix `low` is one ID; the suffix stays characters.

</details>

<details>
<summary>Compare your solution</summary>

::code-wrapper{language="python"}
```python
def apply_merges(symbols, merges):
    symbols = list(symbols)
    for a, b in merges:
        i = 0
        out = []
        while i < len(symbols):
            if i + 1 < len(symbols) and symbols[i] == a and symbols[i + 1] == b:
                out.append(a + b)
                i += 2
            else:
                out.append(symbols[i])
                i += 1
        symbols = out
    return symbols

print(apply_merges("lowest", [("l", "o"), ("lo", "w")]))
# ['low', 'e', 's', 't']
```
::

Merge order is part of the tokenizer. A different order can produce different pieces even with the same pair set.

</details>

## Why Not Characters or Words

A **character** vocabulary is tiny and never has unknown symbols for that alphabet. Sequences become long. A 2,048-token context holds far fewer words. Attention cost grows with sequence length, so character models spend compute on spelling.

::code-wrapper{language="python"}
```python
text = "tokenization"
print(list(text))          # 12 character tokens
print(len(text.split()))   # 1 word token — but "tokenization" may be rare
```
::

A **word** vocabulary is short in sequence length and huge in table size. Every new name, URL, or typo is unknown unless you add a fallback. Morphology is invisible: `run`, `runs`, and `running` are three unrelated IDs.

**Subword** tokenization sits between them. Frequent strings become single tokens. Rare strings split into reusable pieces. BPE, WordPiece, and Unigram are three ways to choose those pieces. GPT-style models usually use BPE or byte-level BPE.

::code-wrapper{language="python"}
```python
# Same sentence, three granularities (illustrative pieces, not a real vocab)
s = "unhappiness"
print(list(s))                       # chars: long
print(["unhappiness"])               # word: 1 token if in vocab, else UNK
print(["un", "happiness"])           # subword: reusable pieces
```
::

Vocabulary size is a tradeoff. Larger vocabularies shorten sequences and enlarge the embedding table and LM head. Chapter [16 — GPT from Scratch](/llm/16-gpt-from-scratch) ties those two matrices, so every extra token ID costs one shared row of `n_embd`. Untied models pay two rows.

## BPE Merge Algorithm with a Tiny Corpus

Byte-pair encoding starts from a base alphabet and repeatedly merges the most frequent adjacent pair.

Tiny corpus, with end-of-word markers so `low` and `lower` stay distinct:

::code-wrapper{language="python"}
```python
from collections import Counter

# word -> count. </w> marks the end of a word.
corpus = {
    "l o w </w>": 5,
    "l o w e r </w>": 2,
    "n e w e s t </w>": 6,
    "w i d e s t </w>": 3,
}

def pair_counts(corpus):
    counts = Counter()
    for word, freq in corpus.items():
        symbols = word.split()
        for a, b in zip(symbols, symbols[1:]):
            counts[(a, b)] += freq
    return counts

print(pair_counts(corpus).most_common(5))
# ('e', 's') appears in newest (6) and widest (3) -> 9
```
::

Merge the winner, then recount:

::code-wrapper{language="python"}
```python
def merge_pair(corpus, pair):
    a, b = pair
    merged = a + b
    out = {}
    for word, freq in corpus.items():
        symbols = word.split()
        i, new = 0, []
        while i < len(symbols):
            if i + 1 < len(symbols) and symbols[i] == a and symbols[i + 1] == b:
                new.append(merged)
                i += 2
            else:
                new.append(symbols[i])
                i += 1
        out[" ".join(new)] = freq
    return out

corpus = merge_pair(corpus, ("e", "s"))
print(corpus)
# newest and widest now contain "es"
```
::

Repeat until you reach the target number of merges. The vocabulary is the base symbols plus every merged string. Training records the **ordered merge list**. Encoding a new word starts from base symbols and applies merges in that same order.

::code-wrapper{language="python"}
```python
def train_bpe(corpus, n_merges):
    merges = []
    corpus = dict(corpus)
    for _ in range(n_merges):
        counts = pair_counts(corpus)
        if not counts:
            break
        pair, _ = counts.most_common(1)[0]
        merges.append(pair)
        corpus = merge_pair(corpus, pair)
    return merges, corpus

start = {
    "l o w </w>": 5,
    "l o w e r </w>": 2,
    "n e w e s t </w>": 6,
    "w i d e s t </w>": 3,
}
merges, final = train_bpe(start, n_merges=10)
print(merges[:5])
print(final)
```
::

Tie-breaking matters. If two pairs have the same count, the implementation must pick one deterministically (for example, lexicographic order). Two trainers that break ties differently emit different merge lists and different IDs.

BPE is greedy frequency, not linguistics. `newest` may become `newest</w>` or `new` + `est</w>` depending on counts. Do not expect pieces to equal morphemes.

## Byte-Level BPE

Character BPE still fails on unseen Unicode unless every character is in the base alphabet. **Byte-level BPE** starts from the 256 byte values. Any UTF-8 string is a sequence of bytes, so there is no unknown token.

::code-wrapper{language="python"}
```python
text = "café"
raw = text.encode("utf-8")
print(list(raw))          # [99, 97, 102, 195, 169]
print(len(raw))           # 5 bytes, not 4 characters
```
::

GPT-2 maps each byte to a printable Unicode character so merges can be stored as strings. You do not need that mapping to understand the algorithm: treat bytes as the base vocabulary, then merge frequent adjacent byte-pieces.

::code-wrapper{language="python"}
```python
def bytes_to_symbols(s):
    return [f"<{b}>" for b in s.encode("utf-8")]

print(bytes_to_symbols("hi"))     # ['<104>', '<105>']
print(bytes_to_symbols("🙂")[:2]) # emoji is multiple UTF-8 bytes
```
::

Byte-level models can emit invalid UTF-8 if sampling produces a partial multi-byte sequence. Decoders usually replace errors or wait for a complete character. When you compute string metrics, decode with a defined error policy and log replacements.

Whitespace is part of the byte stream. A leading space is a different token sequence from the same word without a space. GPT-2 often represents a space as a prefix on the following piece. Stripping prompts "for cleanliness" changes IDs.

## Special Tokens

Special tokens are IDs with reserved meaning. They are not learned as ordinary BPE merges.

Common roles:

- `BOS` / `EOS` — document or sequence start and end
- `PAD` — fill a batch to a common length; usually excluded from loss
- `UNK` — only if the tokenizer can fail; byte-level BPE should not need it
- chat or tool markers — see [24 — Supervised Fine-Tuning and Chat Templates](/llm/24-supervised-fine-tuning-and-chat-templates)

::code-wrapper{language="python"}
```python
# Reserve IDs after the BPE vocab, or insert them first and shift.
# Either scheme works if train and serve agree.

vocab_size_bpe = 50000
special = {"<|endoftext|>": 50000, "<|pad|>": 50001}
print(special["<|endoftext|>"])
```
::

Add special tokens as atomic units. If `<|endoftext|>` is tokenized as characters, the model never sees a single EOS ID. During pretraining, documents are often joined with EOS. Loss on that position teaches the model that a document ended. Chapter [15 — Pretraining Data Pipelines](/llm/15-pretraining-data-pipelines) covers packing; the tokenizer must emit the same EOS ID the trainer expects.

Never reuse a special ID for ordinary text. If user input can contain the literal string of a chat marker, decide whether to split it, escape it, or treat it as content. An unescaped marker can truncate a prompt or fake a role boundary.

## Whitespace and Unicode

Tokenizers are string algorithms. Normalization changes strings before merges run.

::code-wrapper{language="python"}
```python
import unicodedata

a = "café"                         # e + combining acute, or precomposed
b = unicodedata.normalize("NFC", a)
c = unicodedata.normalize("NFKC", "①")
print(a == b)                      # may be False before normalize
print(c)                           # '1' under NFKC
print("don't", "don’t")            # ASCII apostrophe vs U+2019
```
::

If training NFC-normalizes and serving does not, `café` can become two different ID sequences. NFKC folds compatibility characters (`①` → `1`) and can change meaning. Pick one policy and freeze it in the tokenizer config.

Whitespace rules that bite:

- collapsing runs of spaces
- stripping trailing newlines
- converting tabs to spaces
- treating `\r\n` as one break or two characters

::code-wrapper{language="python"}
```python
s = "hello  world\n"
print(s.split())            # ['hello', 'world'] — whitespace lost
print(list(s))              # spaces and newline still present
```
::

A tokenizer that splits on whitespace cannot reconstruct the original string. GPT-style BPE is usually reversible (detokenize recovers the bytes) aside from special-token handling. If you need exact reconstruction for code or logs, test `decode(encode(s)) == s` on a Unicode suite, not only on ASCII sentences.

## Train/Serve Tokenizer Mismatch

The model binds each ID to a row of the embedding table. If serving uses a different merge list, the same string becomes different rows. The network still runs. The outputs are nonsense relative to training.

Mismatch sources:

- different `tokenizer.json` or merge file
- different added-token list or ID order
- different normalization or pre-tokenization regex
- adding BOS at train time and omitting it at serve time
- padding side (left vs right) when the model was trained with a specific pad mask

::code-wrapper{language="python"}
```python
def fingerprint(ids):
    return tuple(ids)

train_ids = [101, 2045, 2003, 102]    # illustrative IDs
serve_ids = [101, 2045, 2003]         # missing EOS / SEP
print(fingerprint(train_ids) == fingerprint(serve_ids))  # False
```
::

A practical check: take 20 training strings, encode them with the training tokenizer and the serving tokenizer, and assert equality of ID lists. Include a curly apostrophe, a non-breaking space, an emoji, and a string that contains the EOS marker as text.

::code-wrapper{language="python"}
```python
samples = [
    "Hello, world!",
    "don't vs don’t",
    "café",
    "line1\nline2",
    "🙂",
]
# for s in samples:
#     assert train_tok.encode(s) == serve_tok.encode(s)
```
::

Fine-tuning a checkpoint with a new tokenizer is a new model unless you resize and retrain embeddings. Copying weights into a mismatched vocab is not a shortcut.

## Fertility

**Fertility** is the average number of tokens per word (or per character, if you define it that way). High fertility means longer sequences for the same text, higher attention cost, and a context window that holds less content.

::code-wrapper{language="python"}
```python
def fertility(token_lists, words):
    n_tok = sum(len(t) for t in token_lists)
    n_word = sum(len(w) for w in words)
    return n_tok / n_word

# toy encodings of two sentences
toks = [["the", "cat"], ["un", "happiness"]]
words = [["the", "cat"], ["unhappiness"]]
print(fertility(toks, words))   # 4 tokens / 3 words
```
::

Measure fertility on the languages and domains you will train and serve. A tokenizer trained on English news can split code, Hindi, or chemical names into many pieces. Those domains then consume context faster and may train more slowly per document.

::code-wrapper{language="python"}
```python
def tokens_per_char(encode, text):
    return len(encode(text)) / max(len(text), 1)

# encode = your tokenizer
# print(tokens_per_char(encode, "def add(a, b): return a + b"))
# print(tokens_per_char(encode, "The committee met on Tuesday."))
```
::

Do not compare fertility across tokenizers without fixing the word splitter. Whitespace splitting and Unicode word boundaries disagree. Report the splitter with the number. This course does not quote published fertility tables; measure on your corpus.

Fertility also interacts with packing. A 2048-token window holds fewer documents if fertility is high. Mixture weights in chapter 15 are defined in tokens or in documents; know which one you used.

## Tips & Tricks

- Store the merge list, vocab, normalizer, pre-tokenizer, and special-token map as one artifact. Version them with the checkpoint.
- Test round-trip decode on code, URLs, and mixed scripts before training.
- Keep BOS/EOS insertion in one function used by both the trainer and the server.
- When debugging generation, print IDs and pieces, not only the decoded string. A wrong ID can still decode to a plausible word if you inspect text alone.
- Break BPE ties deterministically and record the rule.
- For byte-level models, log UTF-8 replacement counts during eval. A spike means the sampler is emitting broken bytes.

## Edge Cases & Gotchas

- **Merge order** — encoding must apply merges in training order. Sorting merges by length is not equivalent.
- **`</w>` vs spaces** — word-boundary markers and leading-space prefixes are different conventions. Mixing them splits `the` and ` the` incorrectly.
- **UNK with byte-level BPE** — if you still see UNK, the serving stack is not using the byte fallback you think it is.
- **Special token as text** — user content that contains `<|endoftext|>` can become a real EOS ID if the tokenizer always extracts special strings.
- **Pad ID equals EOS ID** — some stacks reuse one ID. Loss masks must still ignore pad positions.
- **Lowercasing** — a lowercasing normalizer destroys case. Do not enable it for a cased model.
- **Integer overflow of IDs** — embedding lookups require `0 <= id < vocab_size`. A stale tokenizer with extra tokens indexes out of range or wraps.
- **Streaming encode** — tokenizing a growing string from scratch can change earlier pieces if the pre-tokenizer is not prefix-stable. Cache IDs carefully in servers.

## Quick Quiz

Training used NFC, byte-level BPE, and inserted EOS after every document. Serving skips NFC, uses the same merge file, and never adds EOS. A user prompt contains `don’t` with U+2019. What can go wrong even though the merge file matches?

<details>
<summary>Answer</summary>

Three issues remain.

1. Skipping NFC can change the byte sequence of strings that were normalized in training. The merge file is the same, but the input bytes are not, so IDs differ.
2. `don’t` with U+2019 is a different string from `don't` with ASCII `'`. If the training corpus mostly used one form, the other form has different fertility and different IDs. That is expected, not a tokenizer crash.
3. Omitting EOS does not change prompt IDs if training prompts also omitted EOS at the start. It does change document packing and any template that expected EOS as a boundary. If the trainer always prefixed BOS or suffixed EOS, serving must match that pattern.

Print training IDs and serving IDs for the exact prompt bytes after the same normalizer.

</details>

## Key Takeaways

- Models consume IDs. The tokenizer is a frozen map from strings to those IDs.
- Character vocabularies make long sequences. Word vocabularies make huge tables and UNKs. Subwords trade between the two.
- BPE repeatedly merges the most frequent pair and must replay merges in order at encode time.
- Byte-level BPE starts from 256 bytes, so every UTF-8 string is representable.
- Special tokens are atomic reserved IDs. Normalization, whitespace, and Unicode form are part of the tokenizer.
- Train and serve must share the same artifact and the same BOS/EOS policy.
- Measure fertility on your domains. Next, those IDs are packed into training windows in [15 — Pretraining Data Pipelines](/llm/15-pretraining-data-pipelines).
