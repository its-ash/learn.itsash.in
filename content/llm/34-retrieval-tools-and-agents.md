---
title: "34 — Retrieval, Tools, and Agents"
description: "Retrieve-then-read, chunking pitfalls, citation checks, tool schemas, constrained decoding, and grounded evals."
section: "Evaluation"
tags: ["rag", "retrieval", "tools", "agents", "citations"]
---

# 34 — Retrieval, Tools, and Agents

A policy bot is asked whether a 45-day-old order can be refunded. The handbook says 30 days. The model never sees that sentence because the chunker split the table from its header, and the retriever returned a marketing page about “easy refunds.” The answer is fluent and wrong.

**Practice goal** · Reject an answer whose citation ID is not in the retrieved set.

::request-flow{steps="Task/Retrieval/Tool decision/Grounded reply" actions="Search,Plan,Check" notes="Identify what the user needs and which actions are permitted. Start with the least powerful operation that suffices.|Retrieve authorized documents and keep source identifiers attached. Treat passages as evidence.|Validate structured arguments and permissions outside the model. Avoid repeating a side effect when its outcome is unclear.|Use observed results in the reply, cite the supporting passage and stop when the task or action budget is complete."}
::

## Quick prediction

What happens here, and why?

::code-wrapper{language="python"}
```python
retrieved = {"doc-12", "doc-19"}
cited = "doc-07"
print(cited in retrieved)
```
::

<details>
<summary>Check your reasoning</summary>

Prints `False`. The model named a document the retriever did not return. Treat that as a failed grounded answer, even if the prose sounds specific.

</details>

<details>
<summary>Compare your solution</summary>

::code-wrapper{language="python"}
```python
def citation_ok(answer_cites, retrieved_ids):
    if not answer_cites:
        return False, "missing citation"
    extra = set(answer_cites) - set(retrieved_ids)
    if extra:
        return False, f"unknown ids {sorted(extra)}"
    return True, "ok"

print(citation_ok(["doc-12"], {"doc-12", "doc-19"}))
print(citation_ok(["doc-07"], {"doc-12", "doc-19"}))
print(citation_ok([], {"doc-12"}))
```
::

Require at least one citation, and require every cited ID to resolve. Then check that the cited span actually supports the claim. ID checks are necessary and not sufficient.

</details>

## Retrieve-Then-Read

RAG (retrieval-augmented generation) splits the job. A retriever selects passages from an index. A reader model answers from those passages plus the question. The reader should not be asked to recall the handbook from weights when the handbook is on disk.

::code-wrapper{language="python"}
```python
def retrieve_then_read(query, index, reader, k=3):
    hits = index.search(query, k=k)          # list of {id, text, score}
    context = "\n\n".join(f"[{h['id']}] {h['text']}" for h in hits)
    return reader(question=query, context=context), hits

print("reader sees only retrieved ids, not the full corpus")
```
::

If retrieval returns nothing useful, abstain. Filling the gap from parametric memory recreates the closed-book hallucination path from [33](/llm/33-hallucination-safety-and-robustness).

Sparse retrievers (BM25) match terms. Dense retrievers match embeddings. Hybrid retrieval often beats either alone on mixed keyword and paraphrase queries. Measure recall@k on a labeled query set before you blame the reader.

## Chunking Pitfalls

Indexes store chunks, not whole books. Chunk size, overlap, and split boundaries decide what the reader can see.

::code-wrapper{language="python"}
```python
text = "Refunds: unused items within 30 days. Sale items: store credit only."
# Naive fixed windows can split the rule from its exception
chunks = [text[i:i + 40] for i in range(0, len(text), 40)]
print(chunks)
```
::

Common failures:
- A table row separated from its header.
- A pronoun in chunk n whose noun lived in chunk n-1.
- Overlap so large that the index fills with near-duplicates.
- Chunks that ignore document structure (headings, list items, code fences).

::code-wrapper{language="python"}
```python
def chunk_by_paragraph(doc, max_chars=400, overlap=40):
    paras, buf = [], ""
    for p in doc.split("\n\n"):
        if len(buf) + len(p) + 2 <= max_chars:
            buf = f"{buf}\n\n{p}".strip()
        else:
            if buf:
                paras.append(buf)
                tail = buf[-overlap:] if overlap else ""
                buf = f"{tail}\n\n{p}".strip() if tail else p
            else:
                buf = p
    if buf:
        paras.append(buf)
    return paras

print(chunk_by_paragraph("A rule.\n\nAn exception that must stay nearby."))
```
::

Store the source ID, heading path, and character offsets with every chunk. Citations need those fields.

Token counts matter more than characters. A 400-character chunk can be 80 tokens or 200 tokens depending on the tokenizer. See [14 — Tokenization](/llm/14-tokenization).

## Citation Checks

A citation is a pointer plus a claim. Check both.

::code-wrapper{language="python"}
```python
def span_supports(claim_keywords, passage):
    p = passage.lower()
    return all(k.lower() in p for k in claim_keywords)

passage = "Unused items may be refunded within 30 days of delivery."
print(span_supports(["30", "days"], passage))
print(span_supports(["45", "days"], passage))
```
::

Keyword checks are a cheap first gate. They fail on paraphrase (“one month”). A second gate can be an NLI model or a human slice. Do not skip the ID check because you plan to add NLI later.

Show the user the passage, not only the ID. A citation the user cannot open is decoration.

## Tool Schemas

A tool is a function with a name, a JSON schema for arguments, and a typed result. The model proposes a call. Your runtime validates the call, executes it, and returns the result as data. The model does not get a shell.

::code-wrapper{language="python"}
```python
SCHEMA = {
    "name": "get_order",
    "parameters": {
        "type": "object",
        "properties": {"order_id": {"type": "string", "pattern": "^[A-Z0-9]{8}$"}},
        "required": ["order_id"],
        "additionalProperties": False,
    },
}

def validate(args):
    oid = args.get("order_id")
    if not isinstance(oid, str) or len(oid) != 8 or not oid.isalnum() or oid != oid.upper():
        return False
    if set(args) - {"order_id"}:
        return False
    return True

print(validate({"order_id": "AB12CD34"}))
print(validate({"order_id": "AB12CD34", "dump": True}))
```
::

Reject unknown fields. Reject type errors before execution. Return tool errors as structured data so the model can retry with a corrected call, within a retry cap.

Allowlist tools per product route. A refund bot does not need a general HTTP fetch tool.

## Constrained Decoding

Free-form text is a poor carrier for a tool call. Constrained decoding masks logits so only tokens that keep the output inside a grammar or JSON schema can be sampled. The idea: at each step, set illegal next-token logits to `-inf`, then sample as usual.

::code-wrapper{language="python"}
```python
import numpy as np

def mask_illegal(logits, legal_ids):
    masked = np.full_like(logits, -np.inf, dtype=float)
    masked[list(legal_ids)] = logits[list(legal_ids)]
    return masked

logits = np.array([1.2, 3.4, 0.1, 2.2])  # ids 0..3
print(mask_illegal(logits, legal_ids={0, 2}))
```
::

Constraints raise parse success. They do not make the chosen arguments correct. Still validate against the schema and the business rules. Sampling details live in [28 — Decoding and Sampling](/llm/28-decoding-and-sampling).

## Agent Loops

An agent loop is: observe, propose an action, execute, append the result, repeat until a stop condition. Stop conditions include a final answer, a max step count, a timeout, and a repeated identical tool call.

::code-wrapper{language="python"}
```python
def run_agent(question, propose, execute, max_steps=4):
    trace = []
    state = {"question": question, "obs": None}
    for step in range(max_steps):
        action = propose(state)
        if action["type"] == "final":
            return action["text"], trace
        result = execute(action)
        trace.append((action, result))
        state = {"question": question, "obs": result}
    return "ABSTAIN: step limit", trace

print("always cap steps; never loop until the model feels done")
```
::

A base LM is not an agent. Without a schema, a validator, a step cap, and an eval, you have a text generator in a `while True` loop.

Log the full trace: actions, arguments, results, and the final cites. Debug from the trace, not from the last sentence.

## Why Tools Beat Stuffing Context

Stuffing every handbook, table, and log into the prompt fails for three reasons. Context length is finite (`max_model_len` in [31](/llm/31-serving-slos-and-production-inference)). Attention cost grows with length. Irrelevant tokens distract the reader.

A tool returns the one order row you asked for. A retriever returns k passages. Both beat pasting the warehouse.

::code-wrapper{language="python"}
```python
prompt_budget = 4096
handbook_tokens = 180_000
print(handbook_tokens > prompt_budget)  # True — stuffing cannot work
print(3 * 350 + 80)                     # retrieved context + question fits
```
::

Use retrieval for unstructured text. Use tools for exact lookups, calculations, and writes. Use the model for language: parse the question, choose the tool, and write the answer from the evidence.

## Eval of Grounded Answers

Score grounded systems on more than fluency.

| Check | Pass condition |
|---|---|
| Retrieval recall@k | Gold passage ID is in the top k |
| Citation ID | Every cite resolves to a retrieved chunk |
| Support | Cited text supports the claim |
| Answer EM / F1 | Normalized answer matches gold, when gold exists |
| Abstention | Empty or irrelevant retrieval yields abstain |
| Tool validity | Calls match schema; results match the answer |

::code-wrapper{language="python"}
```python
def grounded_pass(recall_hit, cites_ok, supported, abstained, retrieval_empty):
    if retrieval_empty:
        return abstained
    return recall_hit and cites_ok and supported and not abstained

print(grounded_pass(True, True, True, False, False))
print(grounded_pass(False, False, False, True, True))
```
::

Build the eval set with questions whose gold evidence you can point to. Include distractor documents. Include questions with no answer in the corpus. See [32 — Evaluation, Benchmarks, and Contamination](/llm/32-evaluation-benchmarks-and-contamination) for split and contamination rules. Do not put the eval questions into the RAG index.

## Tips & Tricks

- Measure recall@k before you tune the reader prompt.
- Chunk on structure, store offsets, and keep a modest overlap.
- Fail answers with missing or unknown citation IDs.
- Validate tool arguments; set `additionalProperties` to false.
- Constrain decode for JSON calls, then still run schema checks.
- Cap agent steps, retries, and wall time.
- Prefer a tool lookup over pasting a large corpus into the prompt.

## Edge Cases & Gotchas

- **Retriever leak**. Eval questions stored in the index make recall look perfect.
- **Score without support**. High retriever score on a marketing page is not evidence.
- **Chunk-boundary answers**. The gold sentence exists in the corpus and in no single chunk.
- **Stale index**. The handbook changed; the index did not. Version the index.
- **Tool result ignored**. The model calls `get_order`, then answers from memory anyway. Check that the answer matches the tool payload.
- **Unbounded agent**. No step cap means a stuck retry loop and a blown SLO.
- **Tokenizer drift**. Chunk token counts computed with a different tokenizer than the server will overflow context. See [35](/llm/35-debugging-training-and-inference).

## Quick Quiz

What should the system do?

::code-wrapper{language="python"}
```python
print("retrieved: doc-12 | cited: doc-12 | passage supports claim")
print("retrieved: doc-12 | cited: doc-07")
print("retrieved: [] | model: answers from memory")
```
::

<details>
<summary>Answer</summary>

1. Accept only if the answer also matches the product metric (EM, numeric check, or human slice).
2. Reject. The citation is not in the retrieved set.
3. Abstain. Empty retrieval is not a license to guess.

</details>

## Key Takeaways

- Retrieve first, then read. Do not ask weights to replace an index.
- Chunking errors hide gold evidence even when recall looks fine at the document level.
- Citations must resolve and must support the claim.
- Tools need schemas, allowlists, and validators.
- Constrained decoding helps syntax. It does not prove correctness.
- Agent loops need caps, traces, and stop conditions.
- Tools and retrieval beat stuffing context.
- Eval grounded answers with recall, cites, support, and abstention.
- Next: a systematic debug path — [35 — Debugging Training and Inference](/llm/35-debugging-training-and-inference).
