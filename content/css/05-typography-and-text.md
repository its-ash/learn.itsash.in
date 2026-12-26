---
title: "05 — Typography Engine: Font Loading, Variable Fonts & Text Overflow"
description: "`font-display` strategies, variable font axes, unitless line-height, single/multi-line truncation."
section: "Foundations"
tags: ["typography", "text"]
---

# 05 — Typography Engine: Font Loading, Variable Fonts & Text Overflow

Roughly 80% of every web interface is text, which means the browser's typography engine directly dictates both your Largest Contentful Paint (LCP) and your Cumulative Layout Shift (CLS). Beginners drop four `@font-face` files on a page without `font-display`, set `line-height: 24px` on `<body>`, and watch mobile headings overlap while text stays invisible for three seconds on slow 4G. A pro controls the exact font-loading timeline, ships a single **variable WOFF2** file with declared axis ranges, uses **unitless `line-height`**, and handles dynamic user strings with resilient wrapping and clamping rules.

**Practice goal** · Load web fonts without invisible text flashes or layout jumps, prevent `line-height` overlap at any zoom level, and truncate unpredictable strings cleanly.

## Quick prediction

What is the computed `line-height` (in pixels) of `<strong>` inside `<p>`?

::code-wrapper{language="css"}
```css
p { font-size: 16px; line-height: 1.5; }
p strong { font-size: 24px; }
```
::

<details>
<summary>Check your reasoning</summary>

**`36px`** (`1.5 × 24px`). Because `1.5` is **unitless**, descendants inherit the *raw multiplier* `1.5` and recompute `line-height` against their own `font-size`. Had `p` used `line-height: 1.5em` or `24px`, `p` would have computed `24px` once and passed that fixed `24px` down to `24px` `<strong>` text, cramming lines together!

</details>

## System Font Stacks & Web Font Loading (`font-display`)

Every `font-family` list is a fallback cascade evaluated per glyph (if an emoji or CJK character is missing from the first font, the engine falls through to the next font for *just that character*).

::code-wrapper{language="css"}
```css
:root {
  --font-sans: "Inter Variable", system-ui, -apple-system, "Segoe UI", Roboto, sans-serif;
  --font-mono: ui-monospace, "SFMono-Regular", Menlo, Consolas, monospace;
}
```
::

When loading a custom `@font-face`, `font-display` controls the tradeoff between **FOIT** (Flash of Invisible Text) and **FOUT / CLS** (Flash of Unstyled Text / Layout Shift):

| `font-display` | Block (Invisible) Window | Swap Window | When Pros Use It |
|---|---|---|---|
| `swap` | ~`0ms` (shows fallback immediately) | Infinite | Brand headings & primary UI fonts where readability beats waiting |
| `optional` | ~`100ms` | **None** (uses cached/fast font or sticks to fallback for this pageview) | **Zero-CLS performance apps** — eliminates mid-read text reflow completely |
| `fallback` | ~`100ms` | ~`3s` | Balanced middle ground for body copy |
| `block` *(avoid)* | Up to **`3000ms`** invisible! | Infinite | Icon fonts only (where fallback letters look broken) |

### ❌ Naive: Unoptimized `@font-face` causes invisible text & fails variable weights

::code-wrapper{language="css"}
```css
/* Missing font-display (3s blank text on 3G!) and missing weight range (550 fails) */
@font-face {
  font-family: "Inter";
  src: url("/fonts/inter.ttf");
}
```
::

### ✅ Pro: WOFF2 Variable Font + `font-display` + Metric Matching

::code-wrapper{language="css"}
```css
@font-face {
  font-family: "Inter Variable";
  src: url("/fonts/inter-var-latin.woff2") format("woff2");
  font-weight: 100 900; /* unlocks EVERY weight from 100..900 in a single file! */
  font-style: normal;
  font-display: swap;
  unicode-range: U+0000-00FF, U+2000-206F; /* downloads only when Latin glyphs appear */
}
```
::

Pair your critical primary WOFF2 font with `<link rel="preload">` (note that **`crossorigin` is mandatory** on font preloads, even for same-origin files, or the browser downloads the font twice!):

::code-wrapper{language="html"}
```html
<link rel="preload" href="/fonts/inter-var-latin.woff2" as="font" type="font/woff2" crossorigin>
```
::

## Why `line-height` Must Be Unitless on Containers

### ❌ Naive: Length or `em` `line-height` inherits as a frozen pixel value

::code-wrapper{language="css"}
```css
body { font-size: 16px; line-height: 1.5em; } /* computes to 24px on body */
h1   { font-size: 3rem; } /* 48px text stuck inside an inherited 24px line box → OVERLAPS! */
```
::

### ✅ Pro: Unitless `line-height` scales per element automatically

::code-wrapper{language="css"}
```css
body       { line-height: 1.5; }  /* 16px → 24px; 32px → 48px */
h1, h2, h3 { line-height: 1.15; text-wrap: balance; } /* tighter leading + balanced lines */
p          { max-inline-size: 65ch; text-wrap: pretty; } /* prevents lonely 1-word orphans */
```
::

## Truncation, Line Clamping & Wrapping Matrix

### Single-Line & Multi-Line Ellipsis (`…`)

::code-wrapper{language="css"}
```css
/* Single-line ellipsis: requires ALL THREE declarations (and min-width: 0 inside flex/grid!) */
.truncate {
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
```
::

::code-wrapper{language="css"}
```css
/* Multi-line clamp (3 lines max): universal baseline across all modern engines */
.line-clamp-3 {
  display: -webkit-box;
  -webkit-box-orient: vertical;
  -webkit-line-clamp: 3;
  overflow: hidden;
}
```
::

### `white-space` & Word-Breaking Quick Matrix

| Property / Value | Spaces & Tabs | `\n` Newlines | Soft Line Wrap | Best Use Case |
|---|---|---|---|---|
| `white-space: normal` | Collapse | Collapse | Wraps | Standard prose |
| `white-space: nowrap` | Collapse | Collapse | **Never wraps** | Badges, tabs, `.truncate` |
| `white-space: pre-wrap` | **Preserve** | **Preserve** | Wraps | Code blocks & chat/LLM markdown |
| `white-space: pre-line` | Collapse | **Preserve** | Wraps | User comments (`textarea` output without `<br>`) |
| `overflow-wrap: anywhere` | — | — | Breaks long URLs/tokens **only if needed** | Safe default for user-generated URLs/hashes |
| `word-break: break-all` | — | — | Splits **every** word mid-syllable at edge | Avoid for English prose (ruins readability) |

## Numeric Alignment for Dashboards & Timers

Proportional fonts give `"1"` a narrower glyph box than `"8"`, making live counters, prices, and table columns jitter left and right on every update.

::code-wrapper{language="css"}
```css
.stat-value, td.numeric, .countdown {
  font-variant-numeric: tabular-nums lining-nums;
}
```
::

## 💡 Tips & Tricks

- **CLS Elimination**: Add `size-adjust`, `ascent-override`, and `descent-override` inside a fallback `@font-face` (using `local("Arial")`) so your fallback font occupies the exact vertical and horizontal footprint of your web font before `font-display: swap` completes.
- **Polish**: Apply `text-wrap: balance` to hero headlines, card titles, and empty-state messages (browsers automatically cap it to short ~6-line blocks so layout stays instant).
- **Polish**: Enable `font-variant-numeric: tabular-nums` on every price column, timer, badge counter, and progress readout so updating digits never causes horizontal jitter.
- **Performance**: Always serve `.woff2` exclusively for modern browsers — WOFF2 Brotli compression is ~30% smaller than WOFF and ~60% smaller than raw `.ttf`/`.otf`, with >98% global support.
- **Accessibility**: Never truncate critical error messages or legal labels with `.truncate` unless full text remains accessible without hover (touch and keyboard users cannot see `title="..."` tooltips!).

## ⚠️ Edge Cases & Gotchas

- **Double Download Trap**: Preloading a font `<link rel="preload" as="font" href="...">` **without the `crossorigin` attribute** forces the browser to ignore the preloaded cache entry and download the entire font file a **second time** when `@font-face` requests it via anonymous CORS mode!
- **Fake Bold / Italic ("Faux Synthesis")**: If you apply `font-weight: 700` or `font-style: italic` to a `@font-face` that only loaded weight `400`, the browser smears and slants glyphs algorithmically, ruining CJK and display typefaces. Either load the true axis/file or disable synthesis on display/icon fonts with `font-synthesis: none;`.
- **Flex Truncation Failure**: `.truncate` (`text-overflow: ellipsis`) **silently fails inside a flex item** unless the flex item (or its flex wrapper ancestor) has `min-width: 0` (or `overflow: hidden`) — otherwise the flex item simply expands to fit the entire unwrapped string!
- **Padding Clip on `.line-clamp-3`**: Never put `padding-bottom` directly on an element with `-webkit-line-clamp` and `overflow: hidden` — hidden lines continue rendering inside the bottom padding zone and peek out cut in half! Put padding on an outer wrapper instead.
- **Hyphenation Silent No-Op**: `hyphens: auto;` does **nothing** unless the ancestor HTML element declares an explicit language attribute (`<html lang="en">`), because hyphenation dictionaries are language-specific.

## 🔍 Spot the Bug

Two subtle production bugs appear here: the preloaded font downloads **twice** in the DevTools Network tab, and `.filename` overflows the card instead of showing `…`:

::code-wrapper{language="html"}
```html
<link rel="preload" href="/fonts/geist.woff2" as="font" type="font/woff2">
<div class="file-row">
  <span class="filename">quarterly_consolidated_audit_2026_final_v9.pdf</span>
</div>
```
::

::code-wrapper{language="css"}
```css
.file-row { display: flex; }
.filename { white-space: nowrap; text-overflow: ellipsis; }
```
::

<details>
<summary>Answer</summary>

1. **Missing `crossorigin` on `<link rel="preload" as="font">`**: Font fetches always use anonymous CORS mode in CSS, so omitting `crossorigin` causes a cache-key mismatch and downloads `geist.woff2` twice.
2. **Missing `overflow: hidden` (and `min-width: 0`) on `.filename`**: `text-overflow: ellipsis` does nothing unless `overflow: hidden` (or `clip`) clips the text box, and inside `display: flex`, `min-width: 0` ensures the item can shrink below its content length.

**Fix**:

::code-wrapper{language="html"}
```html
<link rel="preload" href="/fonts/geist.woff2" as="font" type="font/woff2" crossorigin>
```
::

::code-wrapper{language="css"}
```css
.file-row { display: flex; }
.filename { min-inline-size: 0; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
```
::

</details>
