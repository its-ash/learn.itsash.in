---
title: "17 — Handling Hallucination & Uncertainty"
description: "Why confident fabrication happens in next-token prediction, and how pros engineer abstention slots, citation grounding, and calibrated uncertainty."
section: "Advanced"
tags: ["hallucination", "uncertainty", "grounding", "calibration"]
---

# 17 — Handling Hallucination & Uncertainty

Ask a language model for the exact statute number governing commercial lease deposits in Ohio, and it might hand you a crisp, authoritative paragraph citing a section that does not exist. To a newcomer, this looks like a bizarre lie. To a Staff Prompt Engineer, it looks like the exact behavior the engine was trained to optimize: producing the highest-probability continuation of an authoritative legal explanation, one token at a time, whether or not the exact statute digits were reliably memorized in its weights.

In this chapter, you will master how to separate fluent continuation from verified truth. You will learn why telling a model "do not hallucinate" fails mechanistically, how to reshape your output format so uncertainty has a clean, low-friction exit ramp, how to anchor factual claims to provided text with quote-level citations, and where prompt wording reaches its hard limits.

::request-flow{steps="Unverified Question/Source Check/Confidence Slot/Grounded Output" actions="Anchor,Classify,Emit" notes="Receive a question that asks for specific facts, dates, numbers, or citations where parametric memory is unreliable.|Check the provided reference passages first. Separate claims that appear verbatim in the text from gaps.|Assign every required fact to an explicit status slot: Verified with quote, Inferred with caveat, or Not in provided text.|Emit only supported facts and clean abstentions so the model never enters a forced-guess continuation."}
::

## Quick Prediction

Look at these two medical record extraction prompts running on the exact same clinical note. The note states: *"Patient prescribed Lisinopril daily for hypertension. Follow-up in 4 weeks."* Notice that no dosage in milligrams is written anywhere in the note.

> **Prompt A**
> Extract the prescribed medication, exact dosage in mg, and frequency from the clinical note below. Do not hallucinate or make up any medical facts.
>
> Clinical note: Patient prescribed Lisinopril daily for hypertension. Follow-up in 4 weeks.

> **Prompt B**
> Extract the medication details from the clinical note below using these three fields:
> - Medication: (name, or NOT_STATED)
> - Dosage: (exact unit from text, or NOT_STATED if absent)
> - Frequency: (schedule from text, or NOT_STATED if absent)
>
> Clinical note: Patient prescribed Lisinopril daily for hypertension. Follow-up in 4 weeks.

Which prompt is dramatically more likely to invent `"10 mg"`, and why?

<details>
<summary>Check your reasoning</summary>

**Prompt A** frequently fabricates `"10 mg"` (or `"20 mg"`), despite the stern warning *"Do not hallucinate."*

Here is why: Prompt A demands an *"exact dosage in mg"* while giving the model zero valid output shape for a missing value. Once the model writes `Medication: Lisinopril, Dosage: `, the next-token probability distribution over standard medical text overwhelmingly favors `[10] [ mg]` — the most common starting dose co-occurring with `[Lisinopril]` and `[hypertension]` in training corpora. Meanwhile, the negative command *"Do not hallucinate"* provides no alternative token sequence to emit at that cursor position.

**Prompt B** prevents the fabrication by pre-building an explicit, high-probability escape token (`NOT_STATED`) right inside the field contract. When attention checks the note for `[mg]` and finds nothing, `[NOT] [_STATED]` wins the next-token competition cleanly.

</details>

## Why "Don't Hallucinate" Fails Mechanistically

A language model does not have a built-in truth sensor that lights up green when recalling a memorized fact and red when inventing a plausible detail. Both accurate recall and confident fabrication happen through the exact same mechanism: multiplying hidden-state vectors to score which subword token best continues the current sequence.

When pretraining data contains millions of repetitions of a fact — such as `"The capital of France is"` — the probability mass concentrates almost 100% on `[ Paris]`. We call that reliable parametric recall. When pretraining data mentions an obscure 1998 municipal ordinance only twice, the probability mass spreads across dozens of plausible-looking subword digits like `[14] [-] [203]` or `[12] [-] [108]`. Yet the surrounding prose tokens (`"Under Municipal Code Section..."`) still carry high-confidence authoritative syntax because legal documents in training data are always written authoritatively.

Compare how an amateur tries to stop fabrication versus how a specialist restructures the probability landscape:

> **❌ Weak Prompt**
> Summarize the severance rules for California employees under the 2026 Fair Severance Act. Be 100% factual. Never hallucinate, never guess, and only tell me things you know for sure are true.

**🔎 What the Model Sees & Predicts**: First, suppose there is no "2026 Fair Severance Act" (a false premise in the user's prompt). Because internet Q&A and legal explainers almost always accept the user's named topic and immediately explain it, tokens starting with `"Under California's 2026 Fair Severance Act, employers are required to..."` carry massive continuation momentum. Second, *"only tell me things you know for sure"* asks the model to introspect on weight certainty — an internal flag it cannot read directly as text. Worse, the negative words `[hallucinate]` and `[guess]` sit in context without supplying any concrete template for *how* to refuse or verify.

> **✅ Pro Prompt**
> Answer the user's question about California severance rules.
>
> Before explaining any statute or named act:
> 1. Verify whether you recognize the exact named act as an enacted law prior to your knowledge cutoff.
> 2. If the named act is unfamiliar, ambiguous, enacted after your knowledge cutoff, or potentially misnamed, stop and state: "I cannot verify the existence or exact text of [Act Name] from memory. Please paste the statute text you want analyzed."
> 3. Only state general, well-established baseline rules (such as California at-will employment defaults) if you explicitly label them as general background rather than provisions of the named act.
>
> User question: Summarize the severance rules for California employees under the 2026 Fair Severance Act.

**💡 Why This Works**: You replaced a vague moral command (*"be 100% factual"*) with an explicit **pre-condition check** and a **verbatim abstention script**. Giving the exact words `"I cannot verify the existence or exact text of..."` elevates that refusal sequence into an easy, high-probability path whenever internal attention fails to match `"2026 Fair Severance Act"` strongly against known legal entities.

### Where Parametric Memory Breaks First

Not all ungrounded questions carry equal risk. Professionals categorize tasks by **training redundancy** and **token precision**:

| Risk Zone | Why Next-Token Prediction Fails Here | Concrete Token-Level Trap | Required Mitigation |
|---|---|---|---|
| **Exact Citations & URLs** | Titles, author initials, years, and URL slugs combine low-redundancy tokens in strict permutations. | Real author `[Smith]` + plausible title words + dead URL slug `[/2023/report-final]`. | Never generate ungrounded citations; require retrieved source IDs. |
| **Precise Numbers & Counts** | Digits tokenize into arbitrary chunks like `[48] [,] [219]`; adjacent numbers share nearly identical context vectors. | Blending Q2 revenue from one press release with Q3 headcount from another. | Extract verbatim from provided tables or delegate arithmetic. |
| **Post-Cutoff & Niche Events** | Zero weight updates exist past training cutoff; sparse local events lack repetition. | Model extrapolates scheduled future events ("won the bid") from older "announced bid" articles. | Explicit cutoff rule + live search or user-supplied text. |
| **False-Premise Questions** | User prompt injects nonexistent entities (`"Why did Acme acquire BetaCorp?"`), priming compliance. | Sycophantic agreement accepts the premise and invents acquisition motives. | Premise-verification step before answering *"why"* or *"how"*. |
| **Blended Versions & Policies** | Multiple editions of rules or product tiers coexist in training corpora without strict boundaries. | Merging 2021 refund windows with 2024 enterprise SLA terms into a hybrid policy. | Ground exclusively in the single active policy document in context. |

## Engineering Abstention Slots ("Permission to Not Know")

Why do models guess even when nobody forces them to? Look at their training diet. Reference books, Wikipedia articles, help-center guides, and forum top answers overwhelmingly demonstrate **complete answers**. Very few training documents consist of a writer stopping mid-paragraph to say, *"Actually, I am not sure what the filing fee is."* Furthermore, early human preference raters frequently penalized unhelpful refusals, nudging instruction-tuned models toward eager completion.

Unless your prompt explicitly rewires the reward expectation inside the context window, **completing the pattern fluently is the model's default prior**.

> **❌ Weak Prompt**
> Answer customer questions about our Meridian Pro espresso machine. Be helpful and thorough. If you aren't sure, try your best to give a useful answer.
>
> Customer: Does the Meridian Pro boiler use 316L surgical stainless steel or brass, and what is the exact thread pitch on the portafilter lug?

**🔎 What the Model Sees & Predicts**: The phrase *"be helpful and thorough"* plus *"try your best"* actively penalizes abstention. Because espresso enthusiast forums routinely discuss `[316L stainless steel]` and `[58mm]` portafilters, those domain-adjacent tokens surge to the top of the logit table, producing a dangerously convincing fabrication about hardware materials.

> **✅ Pro Prompt**
> Answer customer questions about our Meridian Pro espresso machine using ONLY the Approved Spec Sheet below.
>
> Output contract:
> - **Confirmed from Spec Sheet**: State facts explicitly listed in the spec sheet.
> - **Unverified / Missing Specs**: List any part of the customer's question not answered in the spec sheet, and reply: "Our spec sheet does not list [detail]; I have flagged this for a hardware specialist."
>
> Rule: Leaving a detail in **Unverified / Missing Specs** is a 100% successful, helpful response. Guessing hardware materials or dimensions from general espresso knowledge is a critical failure.
>
> Approved Spec Sheet:
> - Dual boiler system, 15-bar rotary pump, 58mm commercial grouphead, PID temperature control (88°C–96°C), 2.5L water reservoir.
>
> Customer: Does the Meridian Pro boiler use 316L surgical stainless steel or brass, and what is the exact thread pitch on the portafilter lug?

**💡 Why This Works**: Two structural levers work together. First, you inverted the social framing: saying *"Leaving a detail in Unverified / Missing Specs is a 100% successful, helpful response"* overrides the RLHF prior that equates refusal with failure. Second, you split the output structure into two physical buckets (**Confirmed** vs. **Unverified**), giving the model a dedicated slot to place the missing boiler metal and thread pitch instead of forcing everything into one continuous customer paragraph.

## Quote-First Grounding: Proving Before Claiming

Even when you provide source documents (as in RAG workflows from [Chapter 12](/prompt-engineering/12-retrieval-augmented-generation-rag)), simply asking the model to *"cite `[Source N]` at the end of each sentence"* leaves a subtle backdoor open. Because generation moves strictly left-to-right, a model that writes its claim *first* and appends `[Source 2]` *afterward* can drift into an over-generalized statement and then slap the nearest topical source tag onto the end to satisfy your formatting rule.

Specialists reverse the token order: **extract the verbatim evidence quote first, then write the claim derived from those exact tokens**.

> **❌ Weak Prompt**
> Read the vendor security report below and answer whether Vendor X encrypts customer backups at rest with customer-managed keys. Add `[Report]` after your answer.
>
> Report excerpt: "Vendor X encrypts all production database volumes at rest using AES-256 via platform-managed KMS keys. Enterprise customers may enable customer-managed keys (CMK) on primary transactional databases starting Q4. Cold archival backups utilize standard platform-managed keys."

**🔎 What the Model Sees & Predicts**: When asked a yes/no question and told to append `[Report]` at the end, a hasty generation often latches onto the high-salience overlap between `[encrypts... at rest]` and `[customer-managed keys (CMK)]` in the middle of the paragraph, producing: *"Yes, Enterprise customers can encrypt data at rest using customer-managed keys [Report]."* Notice the fatal hallucination by conflation: the report allowed CMK on *primary transactional databases*, while explicitly restricting *cold archival backups* to platform-managed keys!

> **✅ Pro Prompt**
> Determine whether Vendor X encrypts customer backups at rest using customer-managed keys, based strictly on the Report Excerpt below.
>
> Respond in this exact sequence:
> 1. **Verbatim Quotes**: Copy word-for-word every sentence from the excerpt that mentions backups or customer-managed keys. If none exist, write "NONE".
> 2. **Scope Check**: Compare the exact nouns in your quotes against the question ("customer backups" + "at rest" + "customer-managed keys"). Note any mismatch between primary databases and backups.
> 3. **Final Answer**: State YES, NO, or NOT SPECIFIED, followed by a one-sentence explanation tied strictly to Step 1.
>
> Report excerpt: "Vendor X encrypts all production database volumes at rest using AES-256 via platform-managed KMS keys. Enterprise customers may enable customer-managed keys (CMK) on primary transactional databases starting Q4. Cold archival backups utilize standard platform-managed keys."

**💡 Why This Works**: Remember left-to-right causal attention: tokens generated in Step 1 become high-weight local context at the very end of the window for Step 2 and Step 3. Once Step 1 physically copies `"Cold archival backups utilize standard platform-managed keys"` right next to `"customer-managed keys (CMK) on primary transactional databases"`, Step 2's scope comparison cannot miss the noun mismatch (`[backups]` vs. `[primary transactional databases]`), guaranteeing an accurate **NO**.

## Prompting for Calibrated Uncertainty

Sometimes you *cannot* ground a prompt in retrieved documents — for example, during early exploratory brainstorming, historical triage, or broad triage where the user wants the model's parametric knowledge *with honest confidence boundaries*.

Asking a model for a raw numeric percentage (*"Give your confidence from 0% to 100%"*) almost always fails. Models were not trained on calibrated actuarial probability tables; they treat numbers like `"85%"` or `"90%"` as stylistic tropes of "pretty sure" prose, clustering nearly every guess between 80% and 95%. Instead, define **behavioral confidence tiers** tied to **why** a claim might be shaky:

| Tier Tag | Criteria You Define in the Prompt | Required Action by the Model |
|---|---|---|
| **[VERIFIED-IN-TEXT]** | Stated explicitly in the user's pasted input or retrieved document. | State plainly and include brief verbatim anchor phrase. |
| **[HIGH-CONSENSUS]** | Foundational, stable, widely documented domain fact (unchanged for years). | State plainly without cluttering prose with hedges. |
| **[RECALL-RISK]** | Depends on exact dates, numeric thresholds, version numbers, or niche statutes from memory. | State as provisional lead AND name what specific detail requires external verification. |
| **[ABSTAIN]** | Post-cutoff event, private internal record, or unfamiliar entity. | Decline to guess; state exactly what document or lookup is needed. |

See how clean this looks inside a real analyst prompt:

> **✅ Pro Prompt (Calibrated Due-Diligence Brief)**
> Draft a brief background summary on the regulatory framework for digital health apps in Germany (DiGA).
>
> Tag every factual claim at the end of its sentence using one of four markers:
> - **[HIGH-CONSENSUS]** for broad, foundational mechanisms of the German DiGA Fast-Track process.
> - **[RECALL-RISK: verify X]** for any exact fee amount, review deadline in days, statute paragraph number, or post-2024 procedural amendment recalled from memory — specifying X as the exact item a compliance lawyer must verify.
> - **[ABSTAIN: missing X]** whenever an answer requires current 2026 reimbursement price caps or unpublished BfArM internal statistics. Do not estimate numbers inside an ABSTAIN item.
>
> Keep each tag tied to a specific reason rather than hedging every sentence uniformly.

Notice the final instruction: *"Keep each tag tied to a specific reason rather than hedging every sentence uniformly."* Without criteria separating foundational concepts from brittle digit recall, models fall into lazy uniform tagging — slapping `[MEDIUM]` onto every single sentence in the document, rendering the tags useless.

## Separation of Creative Prose and Hard Facts

A classic production hallucination vector occurs when one prompt mixes **persuasive or creative writing** with **strict factual constraints** — such as generating real-estate listings from property sheets, patient discharge letters from chart notes, or marketing emails from product specs.

Creative instructions (*"make it vivid, compelling, and appealing to families"*) shift attention toward high-temperature descriptive collocations (`"sun-drenched hardwood floors"`, `"steps from top-rated schools"`), causing the model to invent amenities absent from the raw bullet list.

> **❌ Weak Prompt**
> Write an exciting, vivid 120-word apartment listing based on these notes: 2 bed, 1 bath, 780 sq ft, 3rd floor walk-up, coin laundry in basement, $2,150/mo, cats allowed.

**🔎 What the Model Sees & Predicts**: Words like `[exciting]` and `[vivid]` activate real-estate copywriting templates in weight space where `"spacious chef's kitchen"`, `"quiet tree-lined street"`, and `"abundant natural light"` appear constantly. Within three sentences, the model has added hardwood floors and nearby cafés that do not exist.

> **✅ Pro Prompt**
> Write a clear, appealing 100-to-120-word apartment listing using ONLY the Property Facts below.
>
> Strict Fact Boundary:
> - You may polish sentence flow and highlight genuine benefits of the listed facts (e.g., welcoming cat owners or noting on-site basement laundry).
> - Do NOT add any physical feature, finish, neighborhood detail, lighting claim, appliance, or utility inclusion that does not appear in Property Facts.
> - After the listing paragraph, output a **Fact Audit** line listing every concrete noun attribute in your paragraph paired with its source item in Property Facts.
>
> Property Facts: 2 bed, 1 bath, 780 sq ft, 3rd floor walk-up, coin laundry in basement, $2,150/mo, cats allowed.

**💡 Why This Works**: You explicitly partitioned **where style is permitted** (sentence flow and framing listed benefits) from **where invention is forbidden** (finishes, lighting, neighborhood, appliances), and appended a self-auditing **Fact Audit** mapping every noun attribute back to the input list.

## 💡 Tips & Tricks

- **Attention Placement**: Put your grounding constraint and abstention template **after** long pasted source documents (right above the final question), not just at the top of a 10,000-token system prompt where recency bias weakens its grip.
- **Premise Verification**: For open-ended user queries asking *"Why does X happen?"* or *"How did Company Y solve Z?"*, add a first step: *"Check whether the premise in the user's question is factually supported; if the premise contains an error, correct it gently before answering."*
- **Quote-Before-Claim Ordering**: Always require verbatim supporting quotes *before* synthesized answers. Left-to-right decoding means a claim generated before its citation forces the model to rationalize; a quote generated before the claim constrains the claim.
- **Concrete Escape Values**: In structured extraction tables or forms, define a distinct sentinel token such as `NOT_IN_SOURCE` rather than `N/A` or blank spaces. `N/A` blends ambiguously between *"not applicable"* and *"forgot to fill"*, whereas `NOT_IN_SOURCE` explicitly encodes evidence absence.
- **Justification Over Numbers**: Replace numeric confidence percentages (`"Confidence: 87%"`) with categorical tags paired with a mandatory 5-word vulnerability note (`"[RECALL-RISK: exact statutory filing fee]"`). Explaining *why* a detail is fragile sharpens both model calibration and human review speed.
- **Grounding Beats Wording**: Whenever exact accuracy matters in production, retrieving the authoritative paragraph into context (RAG) reduces hallucination ten times more reliably than endlessly polishing anti-hallucination adjectives on an ungrounded prompt.

## ⚠️ Edge Cases & Gotchas

- **Sycophantic Reversal ("Are You Sure?" Caving)**: If a user or automated second-pass prompt asks *"Are you sure? Double-check that answer,"* instruction-tuned models interpret `"Are you sure?"` as a strong social cue that their first answer was wrong — frequently flipping a 100% **correct** answer into a hallucinated apology!
  - *Trap*: Running a second turn saying `"Are you sure all facts above are right? Fix any errors."`
  - *Fix*: Frame verification neutrally: `"Compare each claim in Draft A against the Source Text. Mark each claim SUPPORTED (with exact quote) or UNSUPPORTED. Keep every SUPPORTED claim unchanged."`
- **Citation Hallucination & Misattribution**: Requiring `[Source N]` tags stops uncited rambling, but models still commit **citation stretching** — citing a real source paragraph that mentions the same *topic* while asserting a stronger conclusion than the source actually states.
  - *Trap*: Assuming the presence of `[Source 3]` proves faithfulness.
  - *Fix*: Require a verbatim substring quote alongside `[Source 3]` so reviewers (or exact-text checks in [Chapter 19](/prompt-engineering/19-evaluating-and-testing-prompts-at-scale)) can verify the quote actually exists and entails the claim.
- **Over-Refusal Paralysis**: Cranking anti-hallucination warnings too high (*"If there is even a 1% chance any detail could be wrong, refuse to answer entirely"*) causes models to stonewall completely valid, answerable questions out of excessive caution.
  - *Trap*: All-or-nothing refusal mandates that destroy product usefulness.
  - *Fix*: Allow **partial answers with clean boundaries**: *"Answer the portions supported by the text, and explicitly list which remaining sub-questions are not covered."*
- **Poisoned Source Faithfulness**: Grounding guarantees faithfulness to *context*, not faithfulness to *objective reality*. If retrieved Document 1 is an outdated 2021 pricing PDF and Document 2 is the 2026 pricing sheet, a grounded model may faithfully cite the wrong year's price.
  - *Trap*: Treating all `<sources>` chunks as timeless truth.
  - *Fix*: Include document dates/metadata inside each source header (`[Source 1 — dated 2021-03-10]`) and instruct: *"When sources conflict, prefer the most recently dated official document and note the superseded figure."*
- **Rote Confidence-Tag Fatigue**: On long bulleted lists (15+ items), models often slide into mechanical pattern repetition — tagging every single bullet `[HIGH]` or `[MEDIUM]` purely because the previous five bullets ended with that token!
  - *Trap*: Letting identical tag tokens form a rhythmic visual column at the end of 20 consecutive lines.
  - *Fix*: Require the reason inside the tag (`[RECALL-RISK: exact year]`) or group output into three separate sections (**Verified Facts**, **Provisional Recalls**, **Unknowns**) to break repetitive line-ending templates.
- **Negative Instruction Rebound on Hallucinated Examples**: Showing a few-shot example of a fabricated fact (*"Bad output: Saying the warranty is 5 years"*) injects `[5 years]` directly into the active attention window, increasing the odds that `"5 years"` leaks into edge-case completions.
  - *Trap*: Stuffing negative hallucination examples full of plausible wrong numbers.
  - *Fix*: Demonstrate positive abstention examples showing how a missing warranty duration becomes `"Warranty duration: NOT_IN_SOURCE"`.

## 🧠 Spot the Prompt Flaw

A legal-tech startup deploys this system prompt to summarize uploaded commercial lease agreements for small business tenants:

> **Defective Production Prompt**
> You are an expert commercial real-estate lease analyst. Summarize the tenant's obligations from the uploaded lease excerpt below into these five mandatory fields:
> 1. Monthly Base Rent (exact dollar amount)
> 2. Late Payment Penalty (% fee and grace period in days)
> 3. CAM / Operating Expense Cap (% annual cap)
> 4. Renewal Notice Deadline (days prior to expiration)
> 5. Personal Guarantee Scope
>
> CRITICAL: Never hallucinate or invent legal terms. Always complete all five fields with clear, actionable numbers so the tenant gets a complete summary without frustrating blanks.

Diagnose why this prompt produces dangerous legal fabrications whenever a landlord's lease omits a CAM cap or grace period, and write the corrected prompt.

<details>
<summary>Answer</summary>

### Why It Fails in Production
The prompt contains a **direct structural contradiction** that forces fabrication:
1. Many real commercial leases **do not grant** a CAM / Operating Expense Cap or a Late Payment Grace Period — silence in the lease means the tenant has *zero* cap and *zero* grace period!
2. However, the final instruction commands: *"Always complete all five fields with clear, actionable numbers so the tenant gets a complete summary without frustrating blanks."*
3. Faced with *"Never hallucinate"* (vague negative rule) versus *"Always complete all five fields with clear, actionable numbers"* (concrete formatting mandate), next-token prediction satisfies the required number slot by pulling industry-typical figures from pretraining data (such as `"5% annual cap"` or `"5-day grace period"`), exposing the tenant to severe financial liability.

### Corrected Pro Prompt

> You are a commercial lease extraction analyst. Summarize the tenant's obligations using ONLY the explicit text in the Lease Excerpt below.
>
> Complete all five fields below. For every field:
> - If explicitly stated in the excerpt, quote the exact figure/clause and cite the section number.
> - If NOT mentioned in the excerpt, write **NOT STATED IN EXCERPT** (note: in commercial leases, an omitted cap or grace period often means none is granted — never insert industry-standard numbers).
>
> Fields:
> 1. **Monthly Base Rent**: (exact dollar amount + section, or NOT STATED IN EXCERPT)
> 2. **Late Payment Penalty & Grace Period**: (exact fee and grace days + section; report fee and grace period separately if one is NOT STATED IN EXCERPT)
> 3. **CAM / Operating Expense Cap**: (exact cap % + section, or NOT STATED IN EXCERPT)
> 4. **Renewal Notice Deadline**: (exact days/date + section, or NOT STATED IN EXCERPT)
> 5. **Personal Guarantee Scope**: (explicit scope + section, or NOT STATED IN EXCERPT)

By turning `NOT STATED IN EXCERPT` into an actionable, legally informative value — and splitting compound fields like Penalty vs. Grace Period so one present number does not drag along an invented partner — you eliminate forced numeric guessing completely.

</details>
