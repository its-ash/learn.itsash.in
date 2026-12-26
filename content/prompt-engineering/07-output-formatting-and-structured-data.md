---
title: "07 — Output Formatting & Structured Data"
description: "Designing leak-proof output templates, choosing the right structured text representation, suppressing chatty preambles, preserving fragile values, and contrasting prompted formats with schema-enforced generation."
section: "Intermediate"
tags: ["output", "formatting", "structured", "data"]
---

# 07 — Output Formatting & Structured Data

When a human reads a model's summary and sees *"Sure thing! Here are the three invoice details you asked for—hope this helps!"*, their eyes effortlessly skip the pleasantries and read the numbers. When an automated spreadsheet importer, workflow router, or database pipeline reads that exact same reply, **the entire workflow crashes**. Once model output feeds into downstream automation, dashboards, or strict operational trackers, formatting stops being cosmetic polish and becomes a **hard correctness contract**.

Yet beginners constantly fight language models over formatting. They write *"Give me a clean table"* and get chatty introductions, inconsistent column names, mangled dates (`March 5th` on row one, `03/05/26` on row two), dropped leading zeros (`0042` turned into `42`), and cut-off endings. Why? Because conversational models were post-trained for thousands of hours to act like polite, helpful chat partners—so every bare structured response feels "unnaturally abrupt" to their default probability distribution unless you reshape that distribution deliberately. In this chapter, you will master how to choose the right output representation for the job, write airtight structural templates, suppress unwanted preambles and postambles, and understand the vital boundary between **prompted formatting** and **platform-enforced schemas**.

::request-flow{steps="Raw Unstructured Text/Field Contract & Types/Preamble Suppression/Validated Record" actions="Specify,Constrain,Verify" notes="Start with messy human input such as emails, transcripts, medical notes, or vendor invoices.|Define exact field names, allowed values, null fallbacks, and string preservation rules.|Eliminate conversational greetings, markdown wrappers, and trailing commentary.|Verify structural completeness AND semantic truth before passing data downstream."}
::

## Quick Prediction

An operations analyst builds a prompt to extract employee badge IDs and access levels from onboarding emails into `FIELD: VALUE` records. Look at the prompt and email below. What subtle data corruption will happen on **at least two fields**, even if the model obeys the layout?

> Extract `BADGE_ID`, `START_DATE`, and `CLEARANCE` from the email below. Output only those three lines, nothing else.
>
> Onboarding Email: "Please provision temporary contractor badge 008412 for Mei Lin starting next Tuesday (4/7). She doesn't have a clearance tier assigned yet—leave it blank until security signs off."

<details>
<summary>Check your reasoning</summary>

Even when the model outputs three neat lines, **all three fields are under-specified traps**:

1. **Leading-Zero Corruption (`008412` → `8412`)**: Without specifying that `BADGE_ID` is an exact verbatim identifier string (preserving leading zeros), models frequently normalize numeric-looking IDs, postal codes (`02138`), or account numbers into bare integers.
2. **Relative & Ambiguous Date Formats (`4/7`)**: Does `4/7` mean **April 7** (US `MM/DD`) or **7 April** (international `DD/MM`), and which year? Without anchoring a reference date and demanding `YYYY-MM-DD`, every extraction run formats dates differently (`April 7`, `04/07`, `2026-04-07`).
3. **Ambiguous Missing-Value Sentinel ("leave it blank")**: Does "blank" mean `CLEARANCE: `, `CLEARANCE: None`, `CLEARANCE: N/A`, `CLEARANCE: null`, or omitting the line altogether? Downstream rules checking for `UNASSIGNED` break silently when five runs invent five different ways to say "empty."

Structural reliability requires specifying **field names + value representations + exact missing-value tokens**.

</details>

---

## 1. Choosing the Right Output Representation for the Job

Amateur prompt writers force every structured task into one hammer—either loose bullet lists for everything, or deeply nested key-value syntax for long multi-paragraph essays where quotation marks and line breaks turn escaping into a nightmare.

Staff Prompt Engineers match the output representation to **who (or what) consumes it** and **how much free-form prose lives inside the fields**:

| Representation | Best Use Case | Hidden Weakness to Watch |
|---|---|---|
| **Single Label / Enum Token** (`BILLING_DISPUTE`) | Routing, triage, sentiment, binary gates | Chatty models want to add punctuation (`BILLING_DISPUTE.`) or explanations |
| **Tagged Blocks** (`[SUMMARY] ... [/SUMMARY]`) | Mixing rich multi-paragraph prose, quotes, and distinct sections | Requires unambiguous closing tags that never appear naturally inside the source text |
| **Strict Key-Value / Schema Objects** | Fixed-field extraction (`title`, `amount`, `currency`, `is_urgent`) | Deeply nested prose with internal quotes or newlines breaks fragile syntax if unescaped |
| **Markdown Tables** (`\| Risk \| Severity \| Owner \|`) | Human-facing executive comparisons, audit matrices, side-by-side diffs | Terrible for cells exceeding ~25 words or cells containing line breaks / pipe characters (`\|`) |
| **Consistent Heading Cards** | Multi-item human reports (e.g., 5 candidate scorecards in exact repeatable order) | Drift across long lists unless every sub-label is pinned verbatim |

Let us look at a classic mismatch—trying to cram rich, quote-heavy customer feedback analysis into fragile inline punctuation—and see how clean **Tagged Block Architecture** eliminates parser failures.

**❌ Weak Prompt**

> Analyze this customer review and return `sentiment, top_themes, exact_quotes, action_needed` separated by commas on one line.
>
> Review: "Love the new offline sync, seriously fast! Two headaches though: CSV exports drop commas inside quoted addresses, and billing charged us $49, twice, on May 1."

**🔎 What the Model Sees & Predicts**

Look at the review text: it contains literal commas (`"$49, twice, on May 1"`) and even talks about commas! Asking for a single comma-separated line forces a collision between **field delimiters** and **content characters**. Every standard splitter sees 7+ columns instead of 4, corrupting the row immediately.

**✅ Pro Prompt**

> Analyze the customer review below and respond using these exact four tagged blocks in this order. Output nothing before `[SENTIMENT]` and nothing after `[/RECOMMENDED_ACTION]`.
>
> [SENTIMENT]
> Exactly one word: `POSITIVE`, `NEGATIVE`, or `MIXED`
> [/SENTIMENT]
>
> [THEMES]
> One short phrase (max 6 words) per line, prefixed with `- `, maximum 3 lines
> [/THEMES]
>
> [VERBATIM_QUOTES]
> Exact substrings copied from the review, one per line, enclosed in double quotes
> [/VERBATIM_QUOTES]
>
> [RECOMMENDED_ACTION]
> One imperative sentence (max 25 words) naming the engineering or billing fix required
> [/RECOMMENDED_ACTION]
>
> ---
> Review: "Love the new offline sync, seriously fast! Two headaches though: CSV exports drop commas inside quoted addresses, and billing charged us $49, twice, on May 1."

**💡 Why This Works**

Commas, quotation marks, dollar signs, and multi-line lists inside `[VERBATIM_QUOTES]` or `[THEMES]` can never collide with `[SENTIMENT]` or `[/RECOMMENDED_ACTION]`. Even if an output truncates halfway through the fourth block, blocks 1–3 remain 100% recoverable.

---

## 2. Defining Bulletproof Field Contracts (Types, Enums & Nulls)

Naming the fields you want (`Extract urgency, amount, and Renewal Date`) is only half a contract. Whenever two humans could format a valid answer differently, a language model will drift across every variation in production.

Every field in a professional extraction prompt specifies **four properties**:
1. **Exact Field Identifier** (spelling and casing: `renewal_date`, never "Renewal Date" on one run and `renewalDate` on the next).
2. **Value Type & Canonical Format** (`YYYY-MM-DD` ISO date; integer cents or decimal without currency symbols; verbatim string preserving leading zeros).
3. **Closed Enum Vocabulary** (for categories: `LOW | MEDIUM | HIGH | CRITICAL`—never open-ended adjectives, otherwise you get `Urgent`, `High-Priority`, `P1`, and `Severe`).
4. **Explicit Missing / Uncertain Sentinel** (`UNKNOWN` or `NOT_STATED`—forbidding guessed defaults).

Compare these two vendor-invoice extraction prompts:

**❌ Weak Prompt**

> Pull the vendor name, invoice number, total amount, currency, due date, and payment status from this email into a structured record.
>
> Email: "Hi AP team — attaching Inv #0094-B from Nordik Cloud GmbH for €12.450,00. Net-30 from invoice date Oct 4, 2026. Let us know once scheduled!"

**🔎 What the Model Sees & Predicts**

Look at the traps waiting inside that three-line email:
- `€12.450,00` uses European continental formatting (`.` as thousands separator, `,` as decimal separator)—twelve thousand four hundred fifty euros, **not** twelve euros and forty-five cents! Without canonical number rules, some runs emit `€12.450,00`, others `12.45`, others `12,450.00`.
- `Due date` is not written explicitly; it says `Net-30 from invoice date Oct 4, 2026` (October has 31 days, so +30 days is **November 3**, not November 4!).
- `Payment status` is unstated (`"Let us know once scheduled"` implies unpaid/unscheduled, which models arbitrarily label `Pending`, `Unpaid`, `Awaiting Schedule`, or `Open`).

**✅ Pro Prompt**

> Extract the invoice metadata from the email below using this exact six-line field contract. Output only the six lines—no greeting, no commentary, no blank lines.
>
> Field Contract:
> - `VENDOR_NAME`: Exact legal entity name as written, or `NOT_STATED`.
> - `INVOICE_ID`: Verbatim identifier string preserving all leading zeros, hyphens, and letters, or `NOT_STATED`.
> - `AMOUNT_NUMERIC`: Plain decimal number using `.` for decimals and NO thousands separators or currency symbols (convert European `12.450,00` notation to `12450.00`), or `NOT_STATED`.
> - `CURRENCY_ISO`: 3-letter ISO 4217 code (`EUR`, `USD`, `GBP`, `INR`, etc.), or `NOT_STATED`.
> - `DUE_DATE_ISO`: `YYYY-MM-DD` only if an explicit calendar due date is written in the text; if only relative payment terms like `Net-30` appear without an explicit due date, output `COMPUTE_FROM_TERMS (<exact term & base date>)`.
> - `PAYMENT_STATUS`: Must be one of `PAID`, `SCHEDULED`, `UNSCHEDULED`, or `DISPUTED`.
>
> ---
> Email: "Hi AP team — attaching Inv #0094-B from Nordik Cloud GmbH for €12.450,00. Net-30 from invoice date Oct 4, 2026. Let us know once scheduled!"

**💡 Why This Works**

Every ambiguity has an explicit deterministic landing spot: `0094-B` keeps its leading zeros, `12450.00` avoids European decimal inversion, `EUR` replaces `€`, `PAYMENT_STATUS` lands cleanly on `UNSCHEDULED`, and notice the pro move on `DUE_DATE_ISO`: instead of trusting token prediction to remember whether October has 30 or 31 days while doing calendar arithmetic silently, it captures `COMPUTE_FROM_TERMS (Net-30 from 2026-10-04)` so deterministic date logic never slips by a day!

---

## 3. Suppressing Chatty Preambles, Postambles & Wrapper Drift

Why does a model write *"Sure! Here is the extracted record you requested:"* even after you asked for structured data?

In instruction-tuning datasets, roughly 90% of assistant turns open with a polite acknowledgement (*"Certainly! Here's..."*) and end with a helpful offer (*"Let me know if you'd like me to adjust anything!"*). When generation begins at token position 0 of the assistant reply, `[Sure]` and `[Here]` have massive prior probability.

Weak negative scolding (*"Don't chat with me!"*) often fails. Pros combine **three positive structural anchors** to drop preamble errors near zero:

1. **First-Token & Last-Token Pinning**: Name the exact literal characters that must open and close the response (*"Begin your response immediately with `[RECORD]` as the very first characters and end with `[/RECORD]` as the very last characters"*).
2. **One Clean Demonstration Beat**: Including even a tiny 3-line sample output (from [03 — Zero-Shot & Few-Shot Prompting](/prompt-engineering/03-zero-shot-and-few-shot-prompting)) that starts immediately with the data shape teaches silence far better than three sentences complaining about preambles.
3. **Output Prefilling (Where Supported)**: Many chat interfaces and model workflows allow pre-populating the start of the assistant turn with the opening delimiter (e.g., starting the assistant message at `[RECORD]`). Once token 1 is already `[RECORD]`, the conversational preamble window is physically closed!

---

## 4. Prompted Formats vs. Platform-Enforced Structured Outputs

Here is a critical distinction that separates hobbyists from production engineers: **Prompted formatting and platform-enforced structured outputs operate at completely different layers.**

- **Prompted Formatting** works by *persuasion* inside the prompt text. You describe your fields clearly, pin the start/end tokens, and get ~97%–99.5% format compliance. On 100 calls, that feels rock-solid. On 100,000 automated nightly document extractions, a 1% slip still means **1,000 broken records** every single night.
- **Platform-Enforced Structured Output (Constrained Decoding)** works at the *token-sampling layer* outside the prompt. During generation, the serving engine masks out every vocabulary token that would violate the target grammar or schema—making a missing required key, an invalid enum label, or a chatty preamble mathematically impossible (0% syntax failure). And **Tool / Function Calling** (which we cover in [13 — Tool Use & Function Calling](/prompt-engineering/13-tool-use-and-function-calling)) uses the exact same structured-schema machinery when the model needs to invoke an external action rather than just format an answer.

Does platform schema enforcement mean your prompt instructions no longer matter? **Not at all!** That misconception causes catastrophic production bugs.

| Failure Type | Prevented by Platform Schema Enforcement? | Prevented by Pro Prompt Engineering? |
|---|---|---|
| Extra conversational preamble / trailing prose | **Yes (100% blocked)** | Mostly (~98%–99.5%) |
| Missing required field or invalid enum spelling | **Yes (100% blocked)** | Mostly (~98%–99.5%) |
| **Semantic Hallucination** (inventing a salary when unstated because field wasn't nullable) | **NO — schema forces *some* number!** | **Yes — nullable design + `NOT_STATED` grounding rules** |
| **Wrong Value Interpretation** (`€12.450,00` parsed as `12.45` instead of `12450.00`) | **NO — `12.45` is a 100% valid number!** | **Yes — explicit domain normalization rules in prompt** |
| **Reasoning Collapse** (emitting a locked verdict field before thinking through edge cases) | **NO — makes accuracy *worse* if verdict field is first!** | **Yes — ordering a `reasoning_summary` field *before* `final_verdict`** |

Look closely at that last row—it connects [05 — Chain-of-Thought Prompting](/prompt-engineering/05-chain-of-thought-prompting) directly to structured data! Because tokens inside any structured record are still generated **top-to-bottom**, placing `final_decision` as Field 1 and `reasoning` as Field 2 forces the model to guess the decision before reasoning. Always design your field order so **`evidence_quotes` → `step_by_step_check` → `final_decision`** flow in causal order!

---

## 5. Human-Facing Structured Formats: Scannable Executive Templates

Not every structured prompt feeds a machine. Half of prompt engineering involves producing consistent, high-signal reports for busy humans—incident postmortems, candidate debriefs, sales call summaries, or clinical handoffs—where walls of meandering paragraphs waste everyone's time.

**❌ Weak Prompt**

> Summarize these three database options (PostgreSQL, DuckDB, Redis) nicely with pros, cons, and recommendations in Markdown so our team can pick one for our analytics dashboard.

**🔎 What the Model Sees & Predicts**

"Nicely with pros, cons, and recommendations" produces wildly uneven sections: 6 bullets for PostgreSQL, 3 bullets for DuckDB, generic filler like *"Pros: Fast and popular; Cons: Has a learning curve,"* and a wishy-washy conclusion saying *"Ultimately, the best choice depends on your specific needs!"*

**✅ Pro Prompt**

> Compare PostgreSQL, DuckDB, and Redis for a single-node internal analytics dashboard querying 40 million historical order rows updated nightly in batch.
>
> For each database, follow this exact repeatable card template with no introductory or concluding filler paragraphs:
>
> ### [Database Name] — Verdict: `RECOMMENDED` | `VIABLE_WITH_CAVEATS` | `WRONG_FIT`
> - **Workload Fit (1 sentence)**: How its storage engine handles 40M-row analytical aggregations (`GROUP BY` / window scans).
> - **Operational Footprint (1 sentence)**: Memory/disk requirements on a single 16 GB RAM server.
> - **Dealbreaker Trap (1 sentence)**: The exact failure mode our team will hit first if misused here.

**💡 Why This Works**

Pinning the **workload numbers** (`40 million rows`, `nightly batch`, `16 GB RAM single node`), enforcing a **3-enum verdict right in the heading**, and bounding each sub-bullet to **one sharp sentence** forces crisp architectural judgment (`Redis — Verdict: WRONG_FIT` due to RAM cost on 40M rows; `DuckDB — Verdict: RECOMMENDED` for columnar single-node batch scans) in 180 words of pure signal.

---

## 💡 Tips & Tricks

- **Causal Field Ordering**: Inside any structured output or schema, place `extracted_evidence` and `reasoning_check` fields **above** `classification_label` or `approved_boolean`. Autoregressive generation processes fields top-to-bottom—putting the label last gives you free Chain-of-Thought accuracy inside structured outputs!
- **String-First Identifiers**: Treat every ZIP/postal code (`02138`), phone number (`+1-555-0199`), account ID (`0042`), SKU, and version number (`3.10`, which numeric fields collapse into `3.1`!) as **verbatim text strings**, never numeric types.
- **Escape-Valve Enum Values**: Never give a classifier only positive domain buckets (`BILLING`, `TECHNICAL`, `SALES`). Always add `OTHER` and `INSUFFICIENT_CONTEXT` so off-topic spam or blank messages are not forcefully shoehorned into `SALES`.
- **Budget-Proportional Templates**: Match template complexity to output length limits. Demanding 14 mandatory sections with minimum word counts inside a tight token cap guarantees truncated, unparseable output on long inputs.
- **Verbatim Quote Anchoring**: Add a `source_quote` field next to every extracted attribute (`renewal_date` + `renewal_date_quote`). Forcing the model to copy the exact 5–12 word span first cuts hallucinated field values dramatically.
- **Raw Failure Logging**: Whenever downstream parsing rejects a model output, log the **complete raw model text** alongside the input. Seeing whether failures come from markdown wrappers, trailing commentary, or token cutoff tells you the exact 1-line fix immediately.

---

## ⚠️ Edge Cases & Gotchas

- **Mandatory Non-Nullable Hallucination Pressure**: If your template or schema demands a numeric value for `BUDGET_USD` and gives no `NOT_STATED` / nullable option, the model *must* invent a number (`0` or a "typical" figure like `10000`) when the customer email never mentioned budget! *Fix*: Every optional real-world fact must explicitly allow `NOT_STATED` (or null), paired with *"Never use `0` to represent an unknown amount."*
- **Version & Decimal Truncation (`3.10` → `3.1`)**: Asking for software versions, section numbers (`Clause 4.20`), or monetary strings as unquoted numbers causes `"3.10"` (version three-dot-ten) to collapse into `3.1` (three-dot-one). *Fix*: Specify *"Format versions and clause numbers as exact text strings preserving trailing zeros."*
- **Delimiter Collision Inside Untrusted Input**: If your output uses `</SUMMARY>` to mark the end of a field, and a user submits text containing literal `</SUMMARY>`, naive splitters cut early—or worse, allow output-spoofing injection (see [18 — Prompt Injection & Security](/prompt-engineering/18-prompt-injection-and-security)). *Fix*: Use distinctive multi-word uppercase section markers or platform-enforced schemas for untrusted user inputs, and validate field counts strictly.
- **Mid-Record Token Limit Cutoff**: Even platform-enforced schema decoding fails if generation hits the maximum output token ceiling halfway through item 28 of a 35-item list—producing a chopped, incomplete structure. *Fix*: Cap maximum list sizes per prompt (*"Extract at most the top 10 highest-dollar line items; set `HAS_MORE_ITEMS: TRUE` if more exist"*) or chunk large documents ([10 — Decomposition & Task Breakdown](/prompt-engineering/10-decomposition-and-task-breakdown)).
- **Locale & Currency Ambiguity (`$`, `1.200`, `05/06/2026`)**: Bare `$` could be `USD`, `CAD`, `AUD`, or `SGD`; `05/06/2026` flips May 6 vs. June 5 across locales. *Fix*: Pass the document's origin locale explicitly in context and instruct: *"If month/day order is ambiguous (`<= 12` for both) and no locale is stated, output `AMBIGUOUS_DATE (05/06/2026)` rather than guessing."*
- **Persona-Format Tug-of-War**: Pairing *"Be a warm, conversational helpful assistant"* in the system prompt with *"Output strictly 4 tagged fields and zero prose"* in the user turn creates a 2%–5% preamble leak rate under emotional user messages. *Fix*: Keep backend data-extraction system prompts completely neutral and task-focused.

---

## 🧠 Spot the Prompt Flaw

An HR automation team uses the prompt below to extract candidate screening records from recruiter call notes. In testing on 200 notes, 6% crash the parser with extra chatter, leading zeros vanish from requisition IDs (`0079` becomes `79`), candidates who didn't mention salary get recorded with `$0` expected pay, and borderline candidates frequently receive misclassified `RECOMMEND_INTERVIEW` verdicts! Identify **four flaws** in this prompt and write the corrected version.

> You are a super friendly, enthusiastic recruiting coordinator! Read the recruiter call note below and extract a clean structured summary with these fields in this exact order:
> 1. `RECOMMEND_INTERVIEW` (`YES` or `NO` — candidate must have 4+ years of warehouse logistics experience AND willingness to work night shifts)
> 2. `REQ_ID` (number)
> 3. `EXPECTED_HOURLY_RATE` (number in dollars)
> 4. `SHIFT_NOTES` (brief summary)
>
> Call Note: "Spoke with Devon Brooks for Req 0079. Strong 6 years running regional cold-storage warehouse floors! Didn't bring up hourly pay expectations yet. Said nights are tough right now because of childcare—only available 6am to 4pm shifts."

<details>
<summary>Answer</summary>

**The Four Production Flaws:**

1. **Verdict Placed First (`RECOMMEND_INTERVIEW` on Line 1)**: Putting the binary `YES/NO` decision at the very top—*before* extracting `SHIFT_NOTES`—forces the model to commit to a verdict before writing down `"only available 6am to 4pm shifts"`. Impressed by `"Strong 6 years..."`, it predicts `YES` too early!
2. **Numeric Type on Identifier (`REQ_ID (number)`)**: Labeling `REQ_ID` a number strips leading zeros (`0079` → `79`), breaking requisition lookups in the ATS database.
3. **No Sentinel for Unstated Salary (`EXPECTED_HOURLY_RATE (number)`)**: Because Devon `"Didn't bring up hourly pay expectations yet"`, demanding a number with no `NOT_STATED` fallback pressures the model into writing `0` (corrupting compensation analytics) or guessing a market rate like `25`.
4. **Chatty Persona + Zero Preamble Pinning**: `"You are a super friendly, enthusiastic recruiting coordinator!"` invites conversational wrappers (*"Happy to help! Here are Devon's details:"*) that break the 4-line parser.

**Corrected Pro Prompt:**

> Extract a structured screening record from the recruiter call note below. Output ONLY the five lines defined in the contract—begin immediately with `REQ_ID:` and include zero greeting, explanation, or trailing text.
>
> Field Contract (in exact causal order):
> - `REQ_ID`: Verbatim requisition identifier string preserving all leading zeros, or `NOT_STATED`.
> - `YEARS_LOGISTICS_EXP`: Extracted years of warehouse logistics experience as a number, or `NOT_STATED`.
> - `NIGHT_SHIFT_AVAILABLE`: Exactly one of `YES`, `NO`, or `NOT_STATED` (followed in parentheses by the exact supporting quote from the note).
> - `EXPECTED_HOURLY_RATE_USD`: Plain number without `$` (e.g., `28.50`) ONLY if explicitly stated; otherwise `NOT_STATED` (never output `0` for missing data).
> - `RECOMMEND_INTERVIEW`: Output `YES` strictly if `YEARS_LOGISTICS_EXP >= 4` AND `NIGHT_SHIFT_AVAILABLE` is `YES`; output `NEEDS_FOLLOWUP` if either field is `NOT_STATED`; otherwise output `NO`.
>
> ---
> Call Note: "Spoke with Devon Brooks for Req 0079. Strong 6 years running regional cold-storage warehouse floors! Didn't bring up hourly pay expectations yet. Said nights are tough right now because of childcare—only available 6am to 4pm shifts."

Now the output begins cleanly at character 0, preserves `0079`, records `EXPECTED_HOURLY_RATE_USD: NOT_STATED`, extracts `NIGHT_SHIFT_AVAILABLE: NO ("only available 6am to 4pm shifts")` *before* evaluating the decision, and lands deterministically on `RECOMMEND_INTERVIEW: NO`.

</details>
