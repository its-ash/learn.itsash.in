---
title: "06 — String Internals: UTF-16 Encoding, Surrogate Pairs & Tagged Templates"
description: "UTF-16, surrogate pairs, tagged templates, normalization — handle text correctly across all Unicode"
section: "Intermediate"
tags: ["strings", "template", "literals"]
---

# 06 — String Internals: UTF-16 Encoding, Surrogate Pairs & Tagged Templates

When you inspect a string in JavaScript, you are not looking at visible characters — you are indexing an immutable array of 16-bit UTF-16 code units. A single emoji, accented letter, or flag can span two to eight of those units, which is why naive `.length` checks, `.slice()` truncation, and `.split("")` silently corrupt user names and international text in production. A pro pictures three distinct layers: **16-bit code units** (what V8 stores and `.length` counts), **Unicode code points** (what `for...of` yields), and **grapheme clusters** (the visible characters humans see on screen).

**Practice goal** · Count the graphemes in a flag and a decomposed accent.

## Quick prediction

What happens here, and why?

::code-wrapper{language="javascript"}
```javascript
console.log([...'👩‍💻'].length)
```
::

<details>
<summary>Check your reasoning</summary>

Prints `3`. The spread operator uses the string iterator, which splits by Unicode **code points**: `👩` (U+1F469), Zero-Width Joiner `\u200D`, and `💻` (U+1F4BB). Even though it renders as one visible character, three code points compose it. Use `Intl.Segmenter` with `{ granularity: 'grapheme' }` to count visible characters.

</details>

<details>
<summary>Compare your solution</summary>

::code-wrapper{language="javascript"}
```javascript
const seg = new Intl.Segmenter('en', { granularity: 'grapheme' });
const count = (text) => [...seg.segment(text)].length;
console.log(count('🇺🇸'), count('e\u0301')); // 1 1
```
::

Both the US flag (two regional indicator code points) and `e` followed by a combining acute accent count as one grapheme cluster.

</details>

## UTF-16 Encoding: Code Units vs Code Points vs Graphemes

V8 represents strings internally as either Latin-1 (1 byte per unit when all characters fit `<= 0xFF`) or UTF-16 (16-bit code units). Any character outside the Basic Multilingual Plane (`U+0000`–`U+FFFF`) requires a **surrogate pair**: a high surrogate (`0xD800`–`0xDBFF`) followed by a low surrogate (`0xDC00`–`0xDFFF`).

| Layer | What It Represents | APIs That Use It | `"😀"` | `"👩‍💻"` |
| :--- | :--- | :--- | :--- | :--- |
| **Code Unit** | One 16-bit UTF-16 slot | `.length`, `str[i]`, `.charAt()`, `.charCodeAt()`, `.slice()` | `2` | `5` |
| **Code Point** | One Unicode scalar (`U+0000`–`U+10FFFF`) | `for...of`, `[...str]`, `Array.from()`, `.codePointAt()` | `1` | `3` |
| **Grapheme** | One user-perceived visual character | `Intl.Segmenter(..., { granularity: 'grapheme' })` | `1` | `1` |

Index access and `.charCodeAt()` read raw 16-bit slots, slicing surrogate pairs in half:

::code-wrapper{language="javascript"}
```javascript
const emoji = "😀"; // U+1F600
console.log(emoji.length);        // 2 (two 16-bit code units)
console.log(emoji[0]);            // "\uD83D" (lone high surrogate — invalid text!)
console.log(emoji.charCodeAt(0)); // 55357 (0xD83D)
console.log(emoji.codePointAt(0));// 128512 (0x1F600 — full scalar value)
```
::

By contrast, `String.prototype[Symbol.iterator]` steps cleanly across surrogate pairs by full code points:

::code-wrapper{language="javascript"}
```javascript
for (const ch of "😀ab") {
  console.log(ch); // "😀", then "a", then "b" (3 iterations, even though .length is 4)
}
console.log(String.fromCodePoint(0x1F600)); // "😀"
```
::

## Breaking & Fixing String Reversal and Truncation

**❌ Naive Beginner One-Liner**: Splitting on `""` breaks every surrogate pair and combining mark.

::code-wrapper{language="javascript"}
```javascript
console.log("Hello 🌍".split("").reverse().join("")); // " olleH" (corrupted surrogates!)
```
::

**Why**: `.split("")` slices at every 16-bit boundary, swapping the high and low surrogates (`Low + High`), which produces two invalid unpaired surrogates (`\uDF0D\uD83C`).

**✅ Pro Fix**: Segment into grapheme clusters with `Intl.Segmenter` so multi-code-point emoji, flags, and accents stay intact.

::code-wrapper{language="javascript"}
```javascript
const seg = new Intl.Segmenter("en", { granularity: "grapheme" });
const reverseText = (s) => [...seg.segment(s)].map(x => x.segment).reverse().join("");
console.log(reverseText("café\u0301 🌍🇫🇷")); // "🇫🇷🌍 é́fac" -> preserves every cluster
```
::

**Why**: `[...str]` fixes single surrogate pairs like `🌍`, but still detaches combining accents (`e` + `\u0301`) and reverses regional flag pairs (`🇫` + `🇷` becomes `🇷🇫`). `Intl.Segmenter` implements Unicode UAX #29 grapheme boundaries natively in C++.

## Template Literals and Tagged Templates

Standard template literals evaluate `${...}` expressions and concatenate strings. **Tagged templates** pass control to a function *before* concatenation, handing you an immutable array of static literal chunks (`strings`) plus each evaluated interpolation (`...values`).

::code-wrapper{language="javascript"}
```javascript
function highlight(strings, ...values) {
  return strings.reduce((out, str, i) =>
    out + str + (i < values.length ? `[${values[i]}]` : ""), "");
}
const user = "Ada", role = "staff";
console.log(highlight`User ${user} has role ${role}.`); // "User [Ada] has role [staff]."
```
::

### Production Pattern: Context-Aware XSS Escaping

**❌ Naive Interpolation**: Injecting untrusted data straight into HTML strings invites Cross-Site Scripting (XSS).

::code-wrapper{language="javascript"}
```javascript
const bio = '<img src=x onerror=alert(1)>';
const unsafe = `<div>${bio}</div>`; // Executes arbitrary JS in the browser!
```
::

**✅ Pro Tagged HTML Sanitizer**: Escape only the dynamic `${...}` values while keeping static markup intact.

::code-wrapper{language="javascript"}
```javascript
const ESC = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };
const escapeHtml = (v) => String(v).replace(/[&<>"']/g, (c) => ESC[c]);

function html(strings, ...values) {
  return strings.reduce((out, s, i) =>
    out + s + (i < values.length ? escapeHtml(values[i] ?? "") : ""), "");
}
console.log(html`<div>${'<script>alert(1)</script>'}</div>`);
// "<div>&lt;script&gt;alert(1)&lt;/script&gt;</div>"
```
::

**Why**: V8 caches the frozen `strings` template array per call site, allowing libraries like Lit, GraphQL (`gql`), and SQL query builders (`sql`) to parse the static structure once and treat every `${value}` as a safe parameterized binding.

## Extracting & Replacing Without Traps

JavaScript carries three legacy substring methods, and two of them behave unpredictably on negative or reversed indices:

| Expression | `.slice(start, end)` | `.substring(start, end)` | Verdict |
| :--- | :--- | :--- | :--- |
| `("hello", -3)` | `"llo"` (counts from end) | `"hello"` (clamps negative to `0`) | Always prefer `.slice()` |
| `("hello", 4, 1)` | `""` (empty when `start > end`) | `"ell"` (silently swaps `1` and `4`!) | `.substring()` hides index bugs |

::code-wrapper{language="javascript"}
```javascript
console.log("hello".slice(-2));        // "lo"
console.log("hello".at(-1));           // "o" (cleanest single-unit tail read)
console.log("a-a-a".replace("-", "_"));// "a_a-a" (string pattern replaces FIRST only!)
console.log("a-a-a".replaceAll("-", "_")); // "a_a_a" (replaces all without regex escaping)
```
::

## Unicode Normalization & Locale Sorting

Identical-looking text from macOS (HFS+/APFS uses decomposed NFD) and Windows/Linux (precomposed NFC) can fail `===` equality, `Set` deduplication, and database lookups:

::code-wrapper{language="javascript"}
```javascript
const macName = "cafe\u0301"; // 'e' + combining acute (length 5)
const webName = "caf\u00E9";  // precomposed 'é' (length 4)

console.log(macName === webName); // false!
console.log(macName.normalize("NFC") === webName.normalize("NFC")); // true
```
::

Always normalize external user input to `"NFC"` at system boundaries, and sort human-facing text with `Intl.Collator` rather than default UTF-16 code-unit `.sort()`:

::code-wrapper{language="javascript"}
```javascript
const words = ["éclair", "apple", "Éclair", "banana"];
const collator = new Intl.Collator("fr", { sensitivity: "base" });
console.log(words.toSorted(collator.compare)); // ["apple", "banana", "éclair", "Éclair"]
```
::

## 💡 Tips & Tricks

- **Idiom**: Use `String.raw` when writing regex strings or Windows file paths so you don't have to double-escape backslashes (`String.raw`C:\Users\name``).
- **Performance**: Reuse `Intl.Segmenter` and `Intl.Collator` instances outside loops — constructing locale data tables is orders of magnitude slower than calling `.segment()` or `.compare()`.
- **Clarity**: Format fixed-width IDs, timers, and hex codes cleanly with `.padStart()` instead of manual string slicing:

::code-wrapper{language="javascript"}
```javascript
const formatTime = (m, s) => `${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
console.log(formatTime(4, 7)); // "04:07"
```
::

- **Safety**: Use `.startsWith()`, `.endsWith()`, and `.includes()` instead of `indexOf(...) !== -1` to avoid off-by-one and bitwise `~` readability traps.
- **Performance**: V8 optimizes `+=` and template literals using **ConsStrings** (rope-like tree pointers in the heap) that flatten lazily only when indexed or passed to regex/I/O.

## ⚠️ Edge Cases & Gotchas

- **Gotcha (Stateful `/g` and `/y` RegExps)**: Calling `.test()` or `.exec()` on a global regex mutates its `lastIndex`, causing alternating `true`/`false` bugs across calls!

::code-wrapper{language="javascript"}
```javascript
const re = /id_\d+/g;
console.log(re.test("id_1"), re.test("id_1")); // true, then FALSE (lastIndex advanced to 4!)
```
::

- **Gotcha (Lone Surrogates in Network Payloads)**: Truncating a string via `str.slice(0, 100)` can slice a surrogate pair in half, producing an ill-formed UTF-16 string that breaks strict UTF-8 encoders. Use `str.isWellFormed()` and `str.toWellFormed()` (ES2024) before serialization:

::code-wrapper{language="javascript"}
```javascript
const broken = "Hi 😀".slice(0, 4); // Slices high surrogate only
console.log(broken.isWellFormed(), broken.toWellFormed()); // false "Hi "
```
::

- **Gotcha (`.at()` Still Reads UTF-16 Code Units)**: `"😀".at(-1)` returns the lone low surrogate `"\uDE00"`, not `"😀"`. Slice by `[...str].at(-1)` or `Intl.Segmenter` when text may contain emoji.
- **Gotcha (NFKC Alters Meaning)**: `"NFKC"` folds compatibility characters like `"²"` → `"2"` and `"ﬁ"` → `"fi"`. Use `"NFKC"` for search indexing, never for lossless storage where `"NFC"` belongs.
- **Gotcha (Multiline Template Indentation)**: Every leading space and newline inside backticks becomes part of the literal string; trim or strip common indentation when generating plain-text payloads.

## 🧠 Quick Quiz

What does this snippet log, and why?

::code-wrapper{language="javascript"}
```javascript
const a = "𝕏";          // Mathematical double-struck X (U+1D54F)
const b = "e\u0301";     // 'e' + combining acute accent
console.log(a.length, [...a].length);
console.log(b.length, [...b].length);
console.log(b === "é");
```
::

<details>
<summary>Answer</summary>

::code-wrapper{language="javascript"}
```javascript
2 1
2 2
false
```
::

1. **`a` (`"𝕏"`, `U+1D54F`)** lies outside the BMP, so UTF-16 encodes it as a 2-unit surrogate pair (`a.length === 2`), while `[...a]` iterates by Unicode code points (`1`).
2. **`b` (`"e\u0301"`)** consists of two distinct BMP code points (`U+0065` and `U+0301`), so *both* `.length` and `[...b].length` return `2`! Spread (`[...]`) does **not** merge combining marks — only `Intl.Segmenter` counts `b` as `1` grapheme.
3. **`b === "é"` is `false`** because `"é"` is precomposed (`U+00E9`, 1 unit). Calling `b.normalize("NFC") === "é"` evaluates to `true`.

</details>
