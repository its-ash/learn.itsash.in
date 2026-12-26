---
title: "10 — Decomposition & Task Breakdown"
description: "Break overloaded mega-prompts into focused multi-stage workflows with clean text handoffs, parallel execution, conditional routing, and stage-gate validation."
section: "Intermediate"
tags: ["decomposition", "task", "breakdown"]
---

# 10 — Decomposition & Task Breakdown

When a prompt starts failing on a complex real-world job, a beginner's instinct is to keep bolting more rules onto the same mega-prompt: *"Read this 12-page vendor contract, summarize the commercial terms, flag non-standard liability clauses, verify arithmetic on the fee schedule, draft a negotiation email to opposing counsel, and translate that email into German—making sure you don't miss anything!"*

Individually, a capable language model handles every single one of those tasks cleanly. Jammed into one generation, quality quietly degrades across all five. Why? Because every sub-task competes for the same finite self-attention budget and output token ceiling ([Chapter 01](/prompt-engineering/01-introduction-and-how-llms-work)), and later sub-tasks condition on unverified, sprawling prose generated milliseconds earlier.

In this chapter, you will think like a systems architect of language: decomposing messy compound objectives into focused, single-responsibility prompt stages, distinguishing genuine sequential dependencies from parallelizable views, designing structured text handoffs that prevent context bloat, and containing multiplicative error compounding across multi-step pipelines.

::request-flow{steps="Raw Source Input/Stage 1 Extraction/Stage Gate Check/Stage 2 Synthesis" actions="Extract,Validate,Draft" notes="Feed the raw document into a narrow, single-responsibility prompt whose only job is pulling exact facts and flagging missing values.|Inspect the structured text artifact for completeness, missing fields, or invalid labels before allowing downstream calls to run.|Route clean, compact extracted records—not rambling prose—into the specialized reasoning or drafting prompt that needs them.|Generate the final user-facing deliverable from verified intermediate facts, keeping every stage independently testable."}
::

## Quick Prediction

An operations team wants an assistant to process messy vendor invoices pasted as plain text. Compare two approaches when an invoice lists four line items, **one of which has `"Price: TBD"` instead of a dollar figure**:

> **Approach A (Single Prompt):** *"Extract every line item from this invoice and state the final grand total owed."*
>
> **Approach B (Two-Stage Prompt Breakdown):**
> - *Stage 1 Prompt:* *"List every line item with its verbatim quantity and unit price. Explicitly mark any missing or non-numeric price as `MISSING_VALUE`."*
> - *Stage 2 Rule:* Only run the total-calculation prompt if Stage 1 reports zero `MISSING_VALUE` rows; otherwise ask the user for the missing price.

What happens under Approach A on the `"Price: TBD"` invoice, and why does Approach B prevent a dangerous silent failure?

<details>
<summary>Check your reasoning</summary>

Under **Approach A**, the prompt demands *"state the final grand total owed"* in the same breath as extraction. Once the model commits to fulfilling the grand-total instruction at the end of its generation, autoregressive momentum pushes it to either silently treat `"TBD"` as `$0.00` (understating the bill while sounding authoritative) or guess a plausible number from nearby rows.

Under **Approach B**, Stage 1's sole success criterion is faithful inventory—including explicit `MISSING_VALUE` tagging—with zero pressure to produce a sum. The stage gate between Stage 1 and Stage 2 catches the incomplete row deterministically and halts aggregation before bad math can ever be generated.

</details>

---

## Why Mega-Prompts Degrade Under Cognitive Load

To understand why bundling five jobs into one prompt hurts reliability, trace what happens inside the transformer's context window during generation:

1. **Attention Dilution:** When your system prompt contains 35 rules spanning extraction, legal risk scoring, email etiquette, and German translation idioms, every generated token must attend across competing instruction clusters. Edge-case constraints buried in the middle of the mega-prompt suffer from **middle-context amnesia** ([Chapter 08](/prompt-engineering/08-context-and-memory-management)).
2. **Autoregressive Drift & Shortcut Taking:** Models have soft length priors learned during post-training—they rarely emit 4,000 exhaustive words when asked five questions in one turn. Instead, the model compresses each section to fit a "normal-sized" response: your 14 risky clauses quietly shrink to the top 3 most obvious ones so it still has room to write the email and translation.
3. **Opaque Debugging:** When the final German email misstates a termination penalty, where did the failure happen? Did it misread the contract, misjudge the legal risk, soften the claim while drafting English prose, or mistranslate a legal term into German? In a monolithic prompt, intermediate states are invisible—and fixing the German phrasing often destabilizes the risk extraction!

Let us compare a monolithic contract-review prompt against a clean 3-stage decomposed workflow.

**❌ Weak Prompt (Monolithic Five-in-One):**

> Read the SaaS Master Services Agreement in `<contract>`. Summarize the agreement, identify all high-risk clauses for us as the buyer, calculate our maximum first-year financial exposure, and write a polite pushback email to the vendor's legal team asking to revise the unacceptable terms.
>
> <contract>
> {contract_text}
> </contract>

**🔎 What the Model Sees & Predicts:**
The prompt asks for four different cognitive modes simultaneously: compression (summary), adversarial auditing (risk spotting), arithmetic synthesis (financial exposure), and diplomatic persuasion (vendor email). As the model begins generating the polite summary, those cooperative, neutral summary tokens enter the active context window—priming a conciliatory tone that makes the subsequent risk analysis overlook subtle traps like uncapped indemnification or automatic 15% renewal hikes. Worse, if the model miscalculates financial exposure, it immediately bakes that wrong dollar figure straight into the outgoing vendor email with no human or structural checkpoint in between.

**✅ Pro Decomposed Workflow (Three Single-Responsibility Prompts):**

> **Stage 1 Prompt — Clause & Number Extraction (Zero Opinion, Verbatim Facts Only):**
> Extract commercial and liability terms from `<contract>` using the exact labeled fields below. Quote contract text verbatim inside quotation marks for each clause, and copy exact numbers. If a term is not stated in `<contract>`, write `NOT_STATED`. Do not evaluate risk or draft recommendations.
>
> Annual Base Fee:
> Auto-Renewal Notice Window & Price Cap:
> Limitation of Liability Cap:
> Indemnification Carve-Outs (Uncapped):
> Termination for Convenience Rights:
>
> <contract>
> {contract_text}
> </contract>

*(Stage Gate: Verify all five fields are populated and verbatim quotes appear in `<contract>`.)*

> **Stage 2 Prompt — Buyer Risk Scoring (Focused Evaluation on Extracted Facts):**
> Evaluate the extracted contract terms inside `<extracted_terms>` against `<buyer_policy>`. For each term that violates `<buyer_policy>`, output one structured block with `Clause`, `Policy Violation`, `Severity` (`BLOCKER` or `NEGOTIABLE`), and `Required Redline`. Output `NO_VIOLATIONS` if all terms comply.
>
> <buyer_policy>
> 1. Liability cap must be at least 2x Annual Base Fee.
> 2. Auto-renewal price increases must be capped at 5% or less.
> 3. Buyer must never accept uncapped indemnification for third-party IP claims.
> </buyer_policy>
>
> <extracted_terms>
> {stage_1_output}
> </extracted_terms>

*(Stage Gate: Filter strictly to `Severity: BLOCKER` items; pause for human review if desired before drafting external communication.)*

> **Stage 3 Prompt — Outbound Counsel Email (Pure Communication Craft):**
> Draft a concise, collaborative email to the vendor's counsel requesting revisions strictly for the `BLOCKER` items listed in `<approved_blockers>`. Reference the exact quoted contract language for each item and state our proposed revision clearly. Keep the email under 180 words and omit any clauses not listed in `<approved_blockers>`.
>
> <approved_blockers>
> {filtered_stage_2_blockers}
> </approved_blockers>

**💡 Why This Works:**
Each stage runs in a clean, unpolluted context window with **one cognitive job** and **one verifiable output contract**:
- Stage 1 cannot gloss over missing caps because every field demands a verbatim quote or `NOT_STATED`.
- Stage 2 compares five compact lines against three explicit buyer rules—zero distraction from 12 pages of boilerplate definitions.
- Stage 3 sees *only* verified `BLOCKER` items, making it structurally impossible for the email to ramble about minor clauses or hallucinate contract sections.
- Best of all, you can build separate 15-case evaluation tables ([Chapter 09](/prompt-engineering/09-iterative-refinement-and-prompt-testing)) for Stage 1, Stage 2, and Stage 3, upgrading the email tone without ever risking a regression in clause extraction!

---

## Sequential Chains vs. Parallel Fan-Out

Once beginners discover decomposition, they fall into the opposite trap: turning *everything* into a slow, four-step sequential chain even when step two does not need step one's output.

Before writing multi-step prompts, map the **true data dependencies** across sub-tasks:

| Topology Pattern | Dependency Shape | Concrete Example | Latency Profile | Key Design Rule |
|---|---|---|---|---|
| **Sequential Chain** (`A → B → C`) | Stage B literally cannot start without Stage A's output | Extract clinical timeline (`A`) → Check guideline adherence against timeline (`B`) → Draft physician alert (`C`) | Sum of all stages (`T_A + T_B + T_C`) | Pass compact structured artifacts forward; validate between every link |
| **Parallel Fan-Out & Merge** (`[A, B, C] → D`) | Multiple independent lenses analyze the same source simultaneously, then one synthesizer merges them | Analyze earnings call transcript simultaneously for: Financial Metrics (`A`), Competitor Mentions (`B`), and Guidance Risk Tone (`C`) → Merge into 1-page Exec Brief (`D`) | Slowest parallel branch + Merge (`max(T_A, T_B, T_C) + T_D`) | Keep parallel prompts blind to each other so one branch's framing bias cannot contaminate another |
| **Conditional Router** (`Router → Branch X or Y`) | Lightweight classifier inspects input first and dispatches to a specialized downstream prompt | Triage incoming message (`Router`) → Route billing dispute to Refund Audit Prompt (`X`), or stack trace to Bug Repro Prompt (`Y`) | Router + 1 chosen branch (`T_R + T_Branch`) | Keep the router prompt ultra-narrow; test rare branches deliberately so they don't rot |

Notice an underappreciated accuracy advantage of **Parallel Fan-Out**: beyond cutting wall-clock wait time by 60%, running three specialist prompts in parallel prevents **anchoring bias**. If one sequential prompt extracts negative executive sentiment first, that gloomy summary sits in context and biases metric interpretation. In parallel fan-out, the Financial Metrics prompt reads the raw transcript cold without seeing the Sentiment prompt's opinion.

---

## Designing Clean Text Handoffs Between Stages

A multi-stage workflow is only as strong as the **handoff artifact** passed from Stage N to Stage N+1. Two opposite handoff mistakes wreck decomposed systems:

1. **The Conversational Prose Handoff (Too Loose):** Stage 1 outputs three paragraphs of chatty commentary (*"Sure! Looking over the customer's chat transcript, it seems they tried restarting their router twice on Tuesday, though maybe also Wednesday..."*). Stage 2 must now waste attention re-parsing ambiguous prose—and softly hedged guesses from Stage 1 harden into stated facts in Stage 2!
2. **The Lossy Over-Compression Handoff (Context Starvation):** Stage 1 extracts three terse fields (`Product: Pro Plan`, `Issue: Cancel`, `Date: June 3`), discarding the customer's mention that their workspace stores HIPAA-regulated patient archives. Stage 2 drafts an immediate account-deletion confirmation—causing catastrophic advice because Stage 1 threw away a critical constraint and Stage 2 never saw the original message.

### The Gold-Standard Handoff Contract

Design every inter-prompt handoff as a **labeled, deterministic record** containing an explicit **Uncertainties / Constraints** escape hatch:

> **Stage 1 Output Contract (Passed to Stage 2):**
> Customer Tier: Enterprise Annual
> Requested Action: Immediate workspace deletion
> Stated Effective Date: End of current billing cycle (July 31)
> Verbatim Supporting Quote: "Please wipe our workspace at the end of July once our audit wraps up."
> Special Constraints / Flags: Customer mentioned ongoing compliance audit wrapping up before deletion; verify data-retention hold requirements before scheduling wipe.
> Missing Required Info: Workspace ID not provided in message.

Look at how clean Stage 2's job becomes when receiving those six labeled lines:
- `Missing Required Info: Workspace ID not provided` tells a deterministic check—or Stage 2—to ask for the Workspace ID rather than guessing.
- `Verbatim Supporting Quote` gives Stage 2 proof of what the user actually said without pasting 4,000 words of raw chat history.
- `Special Constraints / Flags` preserves unexpected edge-case context (the compliance audit) that rigid 3-field extraction would have dropped on the floor.

---

## The Mathematics of Error Compounding

Here is the cold arithmetic every prompt architect must keep on a sticky note: **errors across sequential stages multiply rather than average.**

Suppose you decompose a task into a 5-stage sequential chain, and you test each prompt individually until every single stage achieves **92% reliability**. Beginners feel great about 92%. Look at what happens end-to-end across independent failures:

| Number of Chained Stages (Each 92% Reliable) | Calculation | End-to-End Pipeline Reliability | Failure Rate Seen by Users |
|---|---|---|---|
| **1 Stage** | `0.92` | **92.0%** | ~1 in 12 requests fails |
| **2 Stages** | `0.92 × 0.92` | **84.6%** | ~1 in 6.5 requests fails |
| **3 Stages** | `0.92 × 0.92 × 0.92` | **77.9%** | ~1 in 4.5 requests fails |
| **5 Stages** | `0.92⁵` | **65.9%** | **More than 1 in 3 requests fails!** |

"Each prompt mostly works" easily adds up to "the product fails a third of the time."

How do professionals beat multiplicative decay without retreating back to brittle mega-prompts?
1. **Minimize Sequential Depth:** Never split a 2-stage task into 6 micro-stages out of theoretical purity. Only split when a single prompt measurably drops quality on your evaluation set ([Chapter 09](/prompt-engineering/09-iterative-refinement-and-prompt-testing)) or when an intermediate security/validation gate is required.
2. **Stage-Gate Validation & Targeted Retry:** Place fast structural checks *between* stages (Are all required labels present? Does the verbatim quote exist in the source text? Is `Severity` one of the allowed labels?). Catching and retrying a 5% formatting glitch at Stage 1 before Stage 2 ever runs raises effective stage reliability from 92% toward 99%.
3. **Explicit `INSUFFICIENT_DATA` Halting:** Teach every stage a clean halt token instead of forcing downstream stages to improvise over broken upstream outputs.

---

## Chain-of-Thought vs. Multi-Prompt Decomposition

Newcomers frequently ask: *"Wait—in [Chapter 05](/prompt-engineering/05-chain-of-thought-prompting) we told the model to think step-by-step inside one prompt. When should I use internal Chain-of-Thought (CoT) versus splitting into separate prompts?"*

They solve different bottlenecks—and pros routinely combine both:

| Decision Factor | Single-Prompt Chain-of-Thought (CoT) | Multi-Prompt Decomposition |
|---|---|---|
| **Context Window Visibility** | Every step sees the full original source text and prior reasoning tokens simultaneously | Downstream stages see *only* the curated handoff artifact you choose to pass forward |
| **Intermediate Verification** | None during generation—if Step 1 makes a bad assumption, Steps 2–4 build fluently on top of it | Full inspection, filtering, branch routing, or human approval between stages |
| **Security & Untrusted Input** | Untrusted user text stays live in the same context while final instructions execute | Stage 1 can extract sanitized labels from untrusted text so Stage 2 never touches raw adversarial prose ([Chapter 18](/prompt-engineering/18-prompt-injection-and-security)) |
| **Token Cost & Latency** | Lowest (single prompt prefill, single output stream) | Higher (multiple request round-trips, repeated system instructions) |
| **Ideal Use Case** | Multi-hop math, logic puzzles, nuanced single-rubric judgment where steps fit comfortably in one focus | Multi-deliverable workflows, conditional routing, noisy long documents, or high-stakes verified pipelines |

**The Pro Hybrid Pattern:** Decompose along **deliverable and verification boundaries** (Stage 1: Extract facts → Stage 2: Audit policy violations → Stage 3: Draft client memo), and use **Chain-of-Thought inside Stage 2**, where deep multi-clause reasoning actually happens! Stage 1 (pure extraction) and Stage 3 (formatting verified bullets into a short email) stay fast and direct without unnecessary reasoning bloat.

---

## 💡 Tips & Tricks

- **Single-Clause Naming**: Name every prompt stage with one verb and one object (*"Extract Line Items"*, *"Score Clause Risk"*, *"Draft Pushback Email"*). If you need the word *"and"* to describe a prompt's job (*"Extract Risks and Draft Email"*), test splitting it at the *"and."*
- **Traceability**: Save every intermediate stage's output alongside the final answer during testing. When an end-to-end test case fails, inspecting intermediate handoffs tells you in ten seconds whether Stage 1 missed a fact or Stage 3 ignored it.
- **Model Right-Sizing**: Match model capability to each stage's difficulty. A lightweight, ultra-fast model often hits 99% accuracy on Stage 1 routing or verbatim field extraction, saving your slowest frontier reasoning model strictly for Stage 2 risk synthesis.
- **Source Forwarding**: Whenever Stage 2 or Stage 3 must write nuanced prose or verify subtle qualifiers, pass **both** Stage 1's structured checklist *and* the short relevant excerpt from the original text so downstream prompts aren't flying blind on edge details.
- **Parallel Independence**: Before chaining Step A into Step B, ask: *"Does Prompt B actually read any field produced by Prompt A?"* If both prompts only read the original user document, run them in parallel to cut latency in half and eliminate cross-task anchoring.
- **Branch Coverage**: In conditional routing workflows, maintain at least 3 dedicated evaluation cases for **every** downstream branch—especially rare branches like `REGULATORY_ESCALATION` that might otherwise go untested for months until an emergency hits.

---

## ⚠️ Edge Cases & Gotchas

- **Single-Point-of-Failure Router Gates**:
  - *The Trap:* Stage 1 classifies user posts as `SAFE` or `REVIEW_NEEDED`, and Stage 2 (deep policy check) **only runs** when Stage 1 outputs `REVIEW_NEEDED`. If veiled hate speech or sarcastic self-harm slips past Stage 1 as `SAFE`, Stage 2 never executes—turning Stage 1's false negatives into unrecoverable blind spots.
  - *The Fix:* Bias early safety/screening routers toward **high recall** (route ambiguous or sarcastic cases to `REVIEW_NEEDED` rather than `SAFE`), or run an independent secondary signal on high-risk traffic.

- **Telephone-Game Hallucination Hardening**:
  - *The Trap:* Stage 1 writes a tentative inference (*"Customer appears to be using the legacy macOS app, though OS isn't explicitly stated"*). Stage 2 summarizes Stage 1 into *"OS: macOS Legacy."* Stage 3 instructs the customer to run macOS Terminal commands—on their Windows PC!
  - *The Fix:* Require Stage 1 to tag every field strictly as `STATED` vs `INFERRED` (or forbid inference entirely via `NOT_STATED`), so downstream stages never mistake upstream guesswork for ground truth.

- **Context Re-Bloat ("Forward Everything Just in Case")**:
  - *The Trap:* After splitting a mega-prompt into 4 stages, an anxious team pastes the entire original document plus Stage 1's full output plus Stage 2's full output into Stage 4—creating a *bigger, noisier* context window than the monolithic prompt they started with!
  - *The Fix:* Treat each stage boundary as a strict information firewall. Pass forward only the validated structured fields and specific quoted spans that the next stage is authorized to use.

- **Over-Decomposition Micro-Steps**:
  - *The Trap:* Splitting a simple 200-word customer email reply into 7 sequential calls (Detect Language → Extract Name → Classify Tone → Pick Greeting → Draft Body → Check Politeness → Add Sign-off). Latency balloons to 14 seconds, token costs jump 6x, and tone feels stitched together by committee.
  - *The Fix:* Start with the simplest single prompt, measure against your evaluation suite ([Chapter 09](/prompt-engineering/09-iterative-refinement-and-prompt-testing)), and decompose **only** where multi-task interference or verification gates demonstrably improve scores.

- **Schema Drift Across Prompt Edits**:
  - *The Trap:* Someone renames a field in Stage 1's prompt from `Severity: HIGH` to `Priority: P1`, runs Stage 1's isolated evals (which pass!), and forgets that Stage 2's prompt explicitly looks for `Severity: HIGH`—causing Stage 2 to silently report zero urgent issues in production.
  - *The Fix:* Maintain an end-to-end integration test set (5–10 full pipeline runs) alongside per-stage unit evals whenever any handoff label changes.

---

## 🧠 Spot the Prompt Flaw

An e-commerce company builds a two-stage refund-automation workflow:

> **Stage 1 Prompt (Fact Extractor):**
> Read the customer's email in `<email>` and extract the following three fields so our refund decision agent can process the claim:
> Order Number:
> Item Name:
> Days Since Delivery:
>
> *(Note: If Days Since Delivery is not explicitly written as a number, estimate it as best you can from context clues so the field is never blank.)*
>
> <email>
> {customer_email}
> </email>
>
> ---
>
> **Stage 2 Prompt (Refund Decision Maker — receives ONLY Stage 1's three lines):**
> Our return policy grants automatic refunds for any item within 30 days of delivery, except personalized/engraved items and final-sale clearance items, which are non-refundable unless damaged on arrival.
>
> Based on `<extracted_claim>`, output `APPROVE_REFUND` or `DENY_REFUND` and write a 2-sentence confirmation to the customer.
>
> <extracted_claim>
> {stage_1_output}
> </extracted_claim>

A customer sends this email: *"Hi, I ordered the custom-engraved silver locket (#ORD-9042) a few weeks back for my mom's birthday and she decided she prefers gold instead. Can I return it for a full refund?"*

Trace step by step what Stage 1 outputs, what Stage 2 decides, and identify **two critical decomposition flaws** that caused the wrong financial outcome. Then write the corrected Stage 1 and handoff design.

<details>
<summary>Answer</summary>

### 1. Why the Pipeline Approves a Non-Refundable Order
1. **Flaw #1 — Forced Upstream Guessing (Telephone-Game Hardening):** Stage 1 explicitly forbids blank values (*"estimate it as best you can from context clues so the field is never blank"*). Seeing *"a few weeks back,"* Stage 1 outputs `Days Since Delivery: 21` (a pure guess presented as an exact integer with zero uncertainty marker). Stage 2 sees `21`, which is `<= 30`, and treats the 30-day window as verified fact—even if the package actually arrived 38 days ago!
2. **Flaw #2 — Lossy Handoff Starving Downstream Policy Rules:** Stage 2's decision rule depends critically on **Item Category / Customization** (*personalized/engraved* vs *final-sale clearance*) and **Return Reason** (*damaged on arrival* vs *changed preference*). Yet Stage 1's 3-field contract only extracts `Order Number`, `Item Name` (which Stage 1 may normalize to `"Silver Locket"`), and `Days Since Delivery`, completely discarding the facts that it was **custom-engraved** and returned solely for **color preference ("prefers gold")**, not arrival damage! Blinded by context starvation, Stage 2 outputs `APPROVE_REFUND` on a non-refundable custom item.

### 2. Upgraded Handoff Contract & Prompts

Align Stage 1's extraction fields directly with every variable Stage 2's policy requires, and replace forced guessing with explicit `UNKNOWN` markers:

> **Corrected Stage 1 Prompt (Policy-Aligned Fact Extractor):**
> Extract claim details from `<email>` using the exact six fields below. Use only facts explicitly stated in `<email>`. Never estimate or guess numbers—if a detail is vague (such as "a few weeks ago") or omitted, write `UNKNOWN` followed by the verbatim phrase in parentheses.
>
> Order Number:
> Verbatim Item Description:
> Customization or Clearance Mentioned (`YES - <detail>`, `NO`, or `UNKNOWN`):
> Exact Days Since Delivery (exact integer or `UNKNOWN (<verbatim phrase>)`):
> Return Reason (`DAMAGED_ON_ARRIVAL`, `PREFERENCE_CHANGE`, `OTHER - <detail>`, or `UNKNOWN`):
>
> <email>
> {customer_email}
> </email>

And update **Stage 2** with an explicit missing-data outcome (`REQUEST_ORDER_LOOKUP_OR_INFO`) alongside `APPROVE_REFUND` and `DENY_REFUND`:
- On the locket email, Stage 1 cleanly passes `Customization or Clearance Mentioned: YES - custom-engraved silver locket` and `Return Reason: PREFERENCE_CHANGE (prefers gold instead)`, allowing Stage 2 to immediately and accurately output `DENY_REFUND` under the personalized-item rule without guessing delivery dates.
- On a standard item where `Exact Days Since Delivery` is `UNKNOWN ("a few weeks back")`, Stage 2 halts automatic payout and routes to order-date lookup rather than approving refunds on fabricated timestamps.

</details>
