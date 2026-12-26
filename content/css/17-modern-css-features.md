---
title: "17 — Modern CSS (2023+): Nesting, :has(), Layers, Style Queries & color-mix"
description: "Native nesting, `:has()`, `@layer`, container style queries, `color-mix`, scroll-driven animations."
section: "Advanced"
tags: ["modern", "css", "features"]
---

# 17 — Modern CSS (2023+): Nesting, :has(), Layers, Style Queries & color-mix

For years, UI engineers needed Sass to nest selectors, JavaScript observers to style a parent card based on child state, and strict naming rules to survive specificity wars. Modern browser engines now solve all of these natively inside the style, cascade, and compositor pipelines. A pro pictures these features as zero-runtime architectural primitives: `@layer` ranks entire stylesheets *before* specificity is even checked, `:has()` queries live DOM subtrees in C++, and `animation-timeline` binds keyframes directly to scroll offsets off the main thread.

**Practice goal** · Style a parent card conditionally based on direct vs nested children and derive runtime theme tokens without JS.

## Quick prediction

Which card switches to CSS Grid when the image is wrapped inside an `<a href="...">` tag?

::code-wrapper{language="css"}
```css
.card-a:has(> img) { display: grid; }
.card-b:has(img)   { display: grid; }
```
::

<details>
<summary>Check your reasoning</summary>

Only **`.card-b`** switches to Grid. `:has(> img)` uses a relative direct-child combinator anchored to `.card-a`, so wrapping `<img>` inside `<a>` breaks the direct parent-child link. `.card-b:has(img)` matches any `<img>` descendant at any depth (including inside nested sub-cards, which is why scoping `:has(> a > img, > img)` is often safer).

</details>

## Native CSS Nesting

Native nesting lets you co-locate pseudo-classes, child rules, and `@media` / `@container` queries inside a single component block without a build step:

::code-wrapper{language="css"}
```css
.card {
  padding: 1rem;
  &:hover, &:focus-within { border-color: var(--accent); }
  & .title { font-weight: 600; }
  @media (width >= 48rem) { padding: 2rem; }
}
```
::

Unlike Sass, native `&` behaves like `:is(...)` under the hood — it never concatenates strings like `&-title` to form `.card-title`, and its specificity equals the highest-specificity selector in a comma-separated parent list.

## `:has()` — The Relational Parent & Sibling Selector

`:has()` lets an element inspect its descendants or following siblings, eliminating dozens of JS state-sync classes:

::code-wrapper{language="css"}
```css
.field:has(:user-invalid) { border-color: oklch(0.6 0.22 25); }
.modal-open:has(dialog[open]) { overflow: hidden; }
h2:has(+ .subtitle) { margin-block-end: 0.25rem; }
```
::

**❌ Naive — Shorthand base rule placed *after* a `:has()` property override**:

::code-wrapper{language="css"}
```css
.panel:has(.alert) { border-color: red; }
/* Later in a higher-specificity or equal context: */
.app .panel { border: 1px solid gray; }
```
::

**✅ Pro — Base rules first, relational state overrides after**:

::code-wrapper{language="css"}
```css
.panel { border: 1px solid gray; }
.panel:has(.alert) { border-color: oklch(0.6 0.22 25); }
```
::

**Why**: `:has()` adds the specificity of its most specific argument (`.panel:has(.alert)` is `(0, 2, 0)`), which beats `.panel` `(0, 1, 0)`, *unless* an ancestor-scoped shorthand like `.app .panel` `(0, 2, 0)` appears later and resets `border-color` back to `gray`. Declaring base styles first and state overrides second keeps cascade order aligned with intent.

## Cascade Layers (`@layer`)

`@layer` creates explicit priority buckets evaluated **before** selector specificity. A single-class utility in a later layer beats a triple-class component selector in an earlier layer without `!important`:

::code-wrapper{language="css"}
```css
@layer reset, base, components, utilities;

@layer components {
  .card .header .title { margin-block-end: 1.5rem; } /* (0,3,0) */
}
@layer utilities {
  .mb-0 { margin-block-end: 0; } /* (0,1,0) — WINS because utilities > components! */
}
```
::

## `light-dark()`, `color-mix()` & Relative Colors

Modern CSS computes theme palettes and interactive states dynamically in perceptually uniform `oklch` space:

::code-wrapper{language="css"}
```css
:root {
  color-scheme: light dark;
  --surface: light-dark(oklch(0.99 0 0), oklch(0.18 0.01 255));
  --brand: oklch(0.62 0.18 245);
  --brand-tint: color-mix(in oklch, var(--brand) 14%, transparent);
}
```
::

## Container Style Queries, Typography & Native Motion

| Feature | What It Replaces | Engine Mechanism |
| :--- | :--- | :--- |
| `@container style(--variant: loud)` | Prop-drilled modifier classes on every child | Queries computed custom property values on an ancestor |
| `text-wrap: balance` / `pretty` | Manual `<br>` tags & JS widow-fixers | Balances heading line widths (≤6 lines) / avoids paragraph orphans |
| `animation-timeline: scroll()` | `window.addEventListener('scroll', ...)` | Drives keyframe progress `0%→100%` directly on the compositor thread |
| `@starting-style` + `allow-discrete` | JS `requestAnimationFrame` mount delays | Defines initial before-change styles when transitioning from `display: none` |
| `document.startViewTransition()` | Heavy FLIP layout animation libraries | Captures GPU snapshots of old/new DOM states and cross-fades/morphs them |

Here is a zero-JavaScript scroll progress bar running purely on the compositor:

::code-wrapper{language="css"}
```css
@keyframes grow-x { from { scale: 0 1; } to { scale: 1 1; } }
.reading-bar {
  transform-origin: 0 50%;
  animation: grow-x linear;
  animation-timeline: scroll(root block);
}
```
::

And a native `<dialog>` that smoothly fades in from `display: none` using `@starting-style`:

::code-wrapper{language="css"}
```css
dialog[open] {
  opacity: 1;
  transition: opacity 0.2s ease-out, display 0.2s allow-discrete;
  @starting-style { opacity: 0; }
}
```
::

## 💡 Tips & Tricks

- **Idiom**: Declare your entire `@layer` order on line 1 of your entry stylesheet (`@layer reset, tokens, base, components, utilities;`) so third-party or async CSS chunks can never hijack layer precedence.
- **Performance**: Scope `:has()` to direct or shallow combinators (`.row:has(> input:checked)`) instead of unbounded universal searches (`body:has(.active)`) so DOM mutations only invalidate a tiny local subtree.
- **Clarity**: Pair `text-wrap: balance` on `h1`–`h3` with `text-wrap: pretty` on body `<p>` elements for instant editorial polish without touching markup.
- **Idiom**: Theme native checkboxes, radios, and range sliders in one line with `accent-color: var(--brand)` before reaching for custom ARIA widgets.

## ⚠️ Edge Cases & Gotchas

- **Unlayered CSS Wins Everything**: Any normal rule written *outside* an `@layer` block automatically beats **every** normal layered rule, regardless of specificity. Put third-party resets inside `@import url("vendor.css") layer(vendor);` so they don't clobber your layered components.
- **`!important` Reverses Layer Priority**: Inside `@layer`, `!important` flips the order — `!important` in your **earliest** layer (`reset`) beats `!important` in your **latest** layer (`utilities`). Reserve `!important` strictly for defensive accessibility overrides like `prefers-reduced-motion`.
- **Native Nesting Specificity (`:is()` Wrapping)**: Nesting `&` inside `#hero, .card { & .title { ... } }` desugars to `:is(#hero, .card) .title`, giving `.card .title` ID-level specificity `(1, 0, 1)`! Keep grouped parent selectors free of stray IDs.
- **Style Queries Only Read Custom Properties**: `@container style(--tone: danger)` works across modern engines, whereas querying standard CSS properties like `@container style(background: red)` does not match universally.
- **`text-wrap: balance` Line Cap**: Browsers cap `text-wrap: balance` at ~6 wrapped lines (Chromium) or ~10 lines (Firefox) to protect layout speed; beyond that limit, it silently falls back to normal greedy wrapping.

## 🔍 Spot the Bug

Why does `.btn` render with a **gray** background instead of the `.bg-brand` utility's blue background?

::code-wrapper{language="css"}
```css
@layer components, utilities;

.btn { background: gray; }

@layer utilities {
  .bg-brand { background: oklch(0.62 0.18 245); }
}
```
::

<details>
<summary>Answer</summary>

`.btn` is **unlayered**! In the CSS Cascade specification, unlayered normal styles live in an implicit top-tier bucket that always overrides **all** normal `@layer` blocks — even `utilities`. Because `.btn` sits outside `@layer components { ... }`, `background: gray` beats `@layer utilities`. Wrap `.btn` inside `@layer components { .btn { background: gray; } }` so `utilities` wins as intended.

</details>
