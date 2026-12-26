---
title: "05 — Language Modeling and N-grams"
description: "Maximum-likelihood next-token models, n-gram counts, add-k smoothing, OOV, perplexity, and why the Markov assumption fails."
section: "Sequence Models"
tags: ["language-modeling", "ngrams", "smoothing", "perplexity", "oov", "mle"]
---

# 05 — Language Modeling and N-grams

You fit a trigram model on a support-chat log. On the training file it assigns high probability to `"please reset the" → "password"`. On a new ticket the user writes `"please reset the"` and the next word is `"router"`. The trigram never saw that continuation, so the maximum-likelihood probability is zero, the log probability is `-inf`, and perplexity explodes. Count models make the language-modeling objective visible. They also fail in ways neural models hide behind a softmax that never quite reaches zero.

**Practice goal** · Build a bigram model with add-k smoothing, map unseen words to `<unk>`, and compute perplexity on a held-out sentence that contains one OOV token.

::request-flow{steps="Corpus/Context counts/Smoothed scores/Prediction" actions="Count,Smooth,Choose" notes="Split off evaluation text before counting. Imagine the word red occurs before bus twice and car once.|A bigram model groups continuations by the last token. A longer context needs more distinct counters.|Add one count per candidate in a toy vocabulary of three. Counts 2, 1, 0 become 3, 2, 1.|Divide by six. The unseen candidate now has probability one sixth, so its test loss stays finite."}
::

## Quick prediction

A bigram MLE saw `"the cat"` twice and `"the dog"` twice. What is `P(cat | the)`? What is `P(bird | the)` if `"the bird"` never occurred?

::code-wrapper{language="python"}
```python
from collections import Counter
c = Counter({("the", "cat"): 2, ("the", "dog"): 2})
hist = sum(v for (a, b), v in c.items() if a == "the")
print(c[("the", "cat")] / hist)
print(c[("the", "bird")] / hist)
```
::

<details>
<summary>Check your reasoning</summary>

`P(cat | the) = 0.5`. `P(bird | the) = 0.0` because the count is missing and MLE does not invent mass. A single unseen bigram makes the probability of a whole test sentence zero. Smoothing exists to stop that.

</details>

<details>
<summary>Compare your solution</summary>

::code-wrapper{language="python"}
```python
# add-1, vocabulary of 3 next-words: cat, dog, bird
V = 3
print((2 + 1) / (4 + V))   # cat: 3/7
print((0 + 1) / (4 + V))   # bird: 1/7
```
::

Add-1 moves mass from seen events to unseen ones. `P(cat | the)` drops from `0.5` to `3/7`. The model is less sharp on training counts and defined on `"bird"`.

</details>

## Maximum Likelihood Next-Token Models

A language model assigns a probability to a sequence by the chain rule:

`P(w_1, ..., w_n) = Π_t P(w_t | w_1, ..., w_{t-1})`

Maximum likelihood chooses parameters that maximize the product of those next-token probabilities on the training corpus, equivalently minimize average negative log likelihood. Neural LMs and n-gram LMs share this objective. They differ in how they estimate the conditional.

::code-wrapper{language="python"}
```python
import math

# Chain rule on a tiny sentence with made-up conditionals.
ps = [0.2, 0.5, 0.25]          # P(w1), P(w2|w1), P(w3|w1,w2)
print(math.prod(ps))
print(-sum(math.log(p) for p in ps) / len(ps))  # mean NLL
```
::

The product underflows for long sentences. Work in log space. Mean NLL is the training loss from [02](/llm/02-math-for-language-models) and [04](/llm/04-training-loops-loss-and-stability).

Unigram MLE is `P(w) = count(w) / N`. It ignores order. `"dog bites man"` and `"man bites dog"` get the same probability. Order is the whole point of language modeling.

## N-gram Counts and the Markov Assumption

An n-gram model assumes the next token depends only on the previous `n-1` tokens:

`P(w_t | w_1, ..., w_{t-1}) ≈ P(w_t | w_{t-n+1}, ..., w_{t-1})`

That is the Markov assumption of order `n-1`. A bigram uses one token of history. A trigram uses two.

::code-wrapper{language="python"}
```python
from collections import Counter

def ngrams(tokens, n):
    tokens = ["<s>"] * (n - 1) + tokens + ["</s>"]
    return [tuple(tokens[i : i + n]) for i in range(len(tokens) - n + 1)]

corpus = "the cat sat on the mat the cat ate".split()
print(ngrams(corpus, 2)[:5])
print(ngrams(corpus, 3)[:4])
```
::

Start tokens matter. Without `<s>`, the first word has no history. Without `</s>`, the model never learns to stop. Neural models use BOS/EOS for the same reason. See [01](/llm/01-introduction-and-the-llm-stack).

MLE for a bigram:

`P(w | h) = count(h, w) / count(h)`

::code-wrapper{language="python"}
```python
def bigram_counts(tokens):
    grams = ngrams(tokens, 2)
    uni = Counter(g[0] for g in grams)
    bi = Counter(grams)
    return uni, bi

def mle_bigram(uni, bi, h, w):
    if uni[h] == 0:
        return 0.0
    return bi[(h, w)] / uni[h]

uni, bi = bigram_counts(corpus)
print(mle_bigram(uni, bi, "the", "cat"))
print(mle_bigram(uni, bi, "the", "mat"))
print(mle_bigram(uni, bi, "sat", "on"))
```
::

**Tricky**: `count(h) = 0`. A history that never appeared has no MLE distribution. You must back off, interpolate, or smooth. Returning a uniform over `V` is a form of backoff. Returning 0 is a crash waiting for `log`.

Storage grows with `V^n`. A trigram over a 50k vocabulary has a table you will not materialize densely. Sparse counts are mandatory. Neural models replace the table with a function of embeddings; they do not repeal the sparsity of long contexts. Chapter [06](/llm/06-embeddings-and-representation-geometry) is that replacement's first piece.

## Add-k Smoothing

Add-k (Lidstone) smoothing:

`P(w | h) = (count(h, w) + k) / (count(h) + k |V|)`

`k = 1` is add-one (Laplace). `k < 1` steals less mass from seen events. `|V|` must include every type the formula can emit, including `<unk>` and `</s>` if they are in the vocabulary.

::code-wrapper{language="python"}
```python
def addk_bigram(uni, bi, h, w, V, k=1.0):
    return (bi[(h, w)] + k) / (uni[h] + k * V)

V = 8
print(addk_bigram(uni, bi, "the", "cat", V, k=1.0))
print(addk_bigram(uni, bi, "the", "bird", V, k=1.0))
print(addk_bigram(uni, bi, "the", "cat", V, k=0.1))
```
::

**Tricky**: forgetting to use the same `V` at train and test. If test-time `V` grows because you added words without `<unk>`, every probability changes. Freeze the vocabulary on the training split.

Add-k over a large `V` dumps most of the mass onto unseen events when `count(h)` is small. A history seen once with `V = 50000` and `k = 1` becomes almost uniform. That is why serious n-gram systems used Kneser-Ney and backoff, not raw Laplace. For this course, add-k is the mechanism you must be able to implement and criticize.

::code-wrapper{language="python"}
```python
# Mass on unseen next-words after a history seen once, |V|=1000, k=1
# seen next-word count = 1, so P(seen) = 2 / (1 + 1000) ≈ 0.002
print(2 / (1 + 1000))
print(1 / (1 + 1000))   # each unseen type
```
::

## Out-of-Vocabulary Tokens

A closed vocabulary cannot emit a word it does not know. The usual patch: replace rare training types with `<unk>`, and map any unseen test type to `<unk>` as well.

::code-wrapper{language="python"}
```python
from collections import Counter

def build_vocab(tokens, min_count=2):
    freq = Counter(tokens)
    vocab = {w for w, c in freq.items() if c >= min_count}
    vocab.update({"<unk>", "<s>", "</s>"})
    return vocab

def unkify(tokens, vocab):
    return [w if w in vocab else "<unk>" for w in tokens]

train = "the cat sat the cat ate the dog sat".split()
vocab = build_vocab(train, min_count=2)
print(sorted(vocab))
print(unkify("the fox sat".split(), vocab))
```
::

**Tricky**: `<unk>` becomes a frequent token if `min_count` is high. The model then looks good at predicting `<unk>` and bad at the actual rare words you hid. Report the OOV rate on the test set. If 15% of test tokens are `<unk>`, perplexity is not comparable to a model with a different unk policy.

Character or byte models avoid word OOV by using a small alphabet. Subword tokenizers sit in between. This chapter stays at words so the counts stay readable. Tokenization is a later chapter; the OOV problem is the reason it exists.

Never build the vocab on train+test. That is leakage, chapter [04](/llm/04-training-loops-loss-and-stability).

## Perplexity

Perplexity is the exponential of the average negative log likelihood, usually in nats or bits. With natural log:

`PPL = exp( (1/N) Σ_t -log P(w_t | history_t) )`

::code-wrapper{language="python"}
```python
import math

def perplexity(log_probs):
    # log_probs: list of natural-log probabilities, one per predicted token
    nll = -sum(log_probs) / len(log_probs)
    return math.exp(nll)

print(perplexity([math.log(0.5)] * 4))   # 2.0 — always 50/50
print(perplexity([math.log(0.1)] * 4))   # 10.0
```
::

A uniform model over `V` types has perplexity `V`. A model that always assigns probability 1 to the true next token has perplexity 1. Lower is better, on the **same** tokenization, split, and unk policy.

::code-wrapper{language="python"}
```python
def sentence_logprobs_bigram(tokens, uni, bi, vocab, V, k=1.0):
    seq = ["<s>"] + unkify(tokens, vocab) + ["</s>"]
    lps = []
    for h, w in zip(seq, seq[1:]):
        p = addk_bigram(uni, bi, h, w, V, k)
        lps.append(math.log(p))
    return lps
```
::

**Tricky**: including or excluding `</s>` changes `N`. Averaging per sentence rather than per token changes the weight of short lines. Comparing a word-level PPL to a subword PPL is meaningless. Write the recipe next to the number.

Do not invent a "good" perplexity threshold. A value is only interpretable against a baseline on the same data: unigram vs bigram vs your neural LM.

## Why the Markov Assumption Fails

`"The keys to the cabinet ___"` wants `"are"`, not `"is"`. The previous word is `"cabinet"`, which often takes `"is"`. The subject is `"keys"`, four tokens back. A trigram cannot see it. English agreement, coreference, and bracket matching need longer memory than a fixed n-gram window.

::code-wrapper{language="python"}
```python
# Same trigram history, two different correct futures, depending on earlier words.
s1 = "the keys to the cabinet are missing".split()
s2 = "the key to the cabinet is missing".split()
print(s1[-4:-1], s1[-1])
print(s2[-4:-1], s2[-1])
# history "to the cabinet" does not determine "are" vs "is"
```
::

Increasing `n` helps until counts vanish. Most 5-grams in a small corpus occur once or never. The model becomes a lookup of training snippets. Neural sequence models — RNNs in [07](/llm/07-recurrent-networks-and-bptt), attention in [09](/llm/09-attention-from-first-principles) — keep a state or a full prefix instead of a hard window. They still optimize the same next-token likelihood.

N-grams also fail on productivity. `"the cat sat on the ___"` can take thousands of nouns. Counts for each continuation are sparse. Smoothing spreads mass; it does not share strength across similar words. Embeddings do that sharing. That is chapter [06](/llm/06-embeddings-and-representation-geometry).

## Teacher Forcing Preview

Training a neural LM feeds the gold prefix at every step: predict `w_t` from gold `w_1..w_{t-1}`. That is teacher forcing. An n-gram trainer does the same thing: it counts gold histories, never histories the model itself would have generated.

::code-wrapper{language="python"}
```python
# Teacher-forced next-token pairs from one sentence.
toks = ["<s>", "the", "cat", "sat", "</s>"]
for t in range(1, len(toks)):
    print(toks[:t], "→", toks[t])
```
::

At generation time the model conditions on its own previous samples. If it emits a rare wrong token, the next history may never have appeared in training. N-grams hit a zero-count history. Neural models hit a prefix they were never teacher-forced on. The gap has a name, exposure bias, and it shows up again in [08](/llm/08-lstms-grus-and-seq2seq). Perplexity does not measure it, because perplexity is teacher-forced.

::code-wrapper{language="python"}
```python
# Free-running vs teacher-forced: same model, different histories.
# gold:    the cat sat
# sampled: the dog ???
# The second step of sampling conditions on "dog", not "cat".
```
::

Evaluate both. A low perplexity with broken samples means the distribution is sharp on gold prefixes and brittle off them.

## A Small End-to-End Bigram

::code-wrapper{language="python"}
```python
import math
from collections import Counter

train_docs = ["the cat sat on the mat", "the cat ate the fish"]
test = "the cat sat on the rug".split()

train_toks = []
for d in train_docs:
    train_toks.extend(d.split())
vocab = build_vocab(train_toks, min_count=1)
V = len(vocab)

uni, bi = Counter(), Counter()
for d in train_docs:
    seq = ["<s>"] + unkify(d.split(), vocab) + ["</s>"]
    uni.update(seq[:-1])
    bi.update(zip(seq, seq[1:]))

seq = ["<s>"] + unkify(test, vocab) + ["</s>"]
lps = [math.log(addk_bigram(uni, bi, h, w, V, k=0.5)) for h, w in zip(seq, seq[1:])]
print(seq)
print(perplexity(lps))
```
::

`"rug"` becomes `<unk>` if it was absent from train. The perplexity includes that mapping. Change `min_count` and the number moves. Report the policy.

Interpolation is the next classical step: mix unigram, bigram, and trigram probabilities so a missing trigram backs off instead of relying only on add-k. You can implement a linear interpolation with weights that sum to 1. The neural analogue is a model that can use both short and long context without a hard cutoff.

## Tips & Tricks

- Always add `<s>` and `</s>`. A model that cannot stop is not a language model.
- Keep counts sparse. Nested `Counter` keyed by history works for course-scale `n`.
- Freeze `V` on the training split, including `<unk>`.
- Compute PPL in log space. One zero probability makes the product zero and the log `-inf`.
- Compare models only with the same tokenizer, unk rule, and token count definition.
- Use a unigram baseline. If your trigram does not beat it on held-out PPL, the counts or the split are wrong.
- Print the top continuations for one history. Counts you cannot inspect will hide an off-by-one in `ngrams()`.

## Edge Cases & Gotchas

- **Zero MLE.** One unseen n-gram zeros the sentence probability. Smooth or back off.
- **Unseen history.** `count(h) = 0` makes MLE undefined. Handle it explicitly.
- **`V` mismatch.** Add-k with a different vocabulary at test time changes every probability.
- **`<unk>` sink.** High `min_count` makes `<unk>` easy to predict and hides rare-word failure.
- **PPL across tokenizations.** Word PPL vs BPE PPL is not a ranking.
- **Sentence-mean vs token-mean.** Short lines dominate a sentence average.
- **No `</s>`.** Generation never learns a stop event.
- **Markov window.** Agreement and coreference sit outside `n-1` tokens.
- **Teacher-forced PPL.** Does not score free-running samples.
- **Train/test vocab leak.** Building types on the test file is contamination.

## Quick Quiz

MLE bigram, no smoothing. Training: `"a b a b"`. What is the probability of test sentence `"a b"` after adding `<s>` and `</s>`? What happens to perplexity?

::code-wrapper{language="python"}
```python
train = "a b a b".split()
# bigrams with markers: (<s>, a), (a, b), (b, a), (a, b), (b, </s>)
test = ["<s>", "a", "b", "</s>"]
```
::

<details>
<summary>Answer</summary>

Training bigrams include `(<s>, a)`, `(a, b)`, `(b, </s>)`. Each of those test transitions has positive MLE probability. The sentence probability is not zero. If the test were `"a a"`, then `(a, a)` has count 0, MLE probability 0, and perplexity is infinite.

::code-wrapper{language="python"}
```python
print("a b → finite PPL under MLE")
print("a a → P=0, PPL=inf without smoothing")
```
::

</details>

## Key Takeaways

- Language modeling is next-token likelihood. N-grams and neural LMs share that objective.
- An n-gram Markov assumption keeps `n-1` tokens of history. Counts estimate the conditional.
- MLE assigns zero to unseen events. Add-k moves mass so logs stay finite.
- `<unk>` closes the vocabulary and can dominate the metric if overused.
- Perplexity is `exp(mean NLL)` and is comparable only under a frozen recipe.
- Fixed windows miss long dependencies. Teacher-forced scores miss free-running failure.
