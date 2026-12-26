---
title: "09 — Responsive Design: Media Queries, Container Queries & Fluid CSS"
description: "Mobile-first, fluid `clamp`/`auto-fit`, container queries, `prefers-*` media features."
section: "Intermediate"
tags: ["responsive", "design"]
---

# 09 — Responsive Design: Media Queries, Container Queries & Fluid CSS

Responsive CSS adapts one codebase from a 320px watch or phone up to a 5K ultrawide display—and across touch pointers, dark mode, and reduced-motion preferences. Under the hood, modern engines evaluate layout responsiveness in three tiers: **intrinsic fluid math** (`clamp()`, `auto-fit`, `flex-wrap`), **component container queries** (`@container` measuring an ancestor box), and **viewport media queries** (`@media` measuring the browser window and OS capabilities). Pros exhaust fluid math and container queries first, reserving `@media` strictly for page-shell topology shifts and user-preference gates.

**Practice goal** · Test one pixel below the breakpoint and exactly at it.

## Quick prediction

At a `768px` viewport when `:root { font-size: 10px; }` is declared in your stylesheet, does this query match?

::code-wrapper{language="css"}
```css
@media (width >= 48rem) { nav { display: flex; } }
```
::

<details>
<summary>Check your reasoning</summary>

**Yes, it matches at 768px.** Inside `@media` and `@container` conditions, `rem` and `em` always resolve against the browser's **initial user-preference font size** (typically `16px`, so `48 * 16px = 768px`), completely ignoring `:root { font-size: 10px }`. Using `rem` in breakpoints ensures users who raise their browser default font size to `24px` trigger roomy single-column mobile layouts earlier (`48 * 24px = 1152px`).

</details>

## Viewport Meta & Mobile-First Range Syntax

Without the viewport meta tag, mobile browsers emulate a ~980px desktop canvas and shrink text down to unreadable miniatures:

::code-wrapper{language="html"}
```html
<meta name="viewport" content="width=device-width, initial-scale=1.0">
```
::

Modern Media Queries Level 4 range operators (`>=`, `<`, `<=`) eliminate off-by-one `767px` vs `768px` overlaps where a fractional DPI viewport (`767.5px`) fell into a dead zone between `max-width: 767px` and `min-width: 768px`.

### ❌ Naive: Overlapping Desktop-First `min`/`max` Pairs

::code-wrapper{language="css"}
```css
@media (max-width: 767px) { .nav { display: none; } }
@media (min-width: 768px) { .nav { display: flex; } } /* 767.5px matches NEITHER rule! */
```
::

### ✅ Pro: Mobile-First Range Syntax in `rem`

::code-wrapper{language="css"}
```css
.shell { padding: 1rem; }
@media (width >= 48rem) { .shell { padding: 2rem; } }
@media (48rem <= width < 64rem) { .sidebar { inline-size: 14rem; } }
```
::

**Why**: Mobile-first base styles ship minimal single-column layout rules to constrained devices, while half-open intervals (`48rem <= width < 64rem`) guarantee every fractional pixel matches one deterministic branch.

## Tier 1: Fluid CSS Without Breakpoints

Continuous scaling via `clamp(min, preferred, max)` removes abrupt jumps between arbitrary breakpoints. Always blend a `rem` base with `vw` or `cqi` in the middle argument so browser zoom (`Cmd +`) still scales text proportionally (pure `font-size: 4vw` fails WCAG 1.4.4 zoom requirements).

::code-wrapper{language="css"}
```css
:root {
  --text-h1: clamp(1.75rem, 1.2rem + 2.5vw, 3.25rem); /* zooms cleanly via 1.2rem base */
  --space-section: clamp(2rem, 1rem + 4vw, 5rem);
}
```
::

## Tier 2: Container Queries (`@container`)

A reusable card placed inside both a `240px` sidebar and an `800px` main feed cannot rely on `@media`, because the viewport is wide in both cases. `container-type: inline-size` turns the parent wrapper into an independent measurement boundary and unlocks `cqi` (`1%` of the container's inline width).

::code-wrapper{language="css"}
```css
.slot { container: card-slot / inline-size; } /* shorthand: container-name / container-type */

@container card-slot (width >= 26rem) {
  .media-card { display: grid; grid-template-columns: 10rem minmax(0, 1fr); gap: 1rem; }
}
.media-card__title { font-size: clamp(1rem, 0.75rem + 2cqi, 1.5rem); }
```
::

## Tier 3: User-Preference & Pointer Capability Queries

Width is only one dimension of responsiveness. Query input hardware and OS accessibility preferences directly instead of guessing "mobile = touch" from pixel width:

| Media Query | What It Detects | Pro Action |
| :--- | :--- | :--- |
| `(hover: hover) and (pointer: fine)` | True mouse/trackpad cursor | Gate `:hover` transforms & tooltips so touch taps don't stick |
| `(pointer: coarse)` | Finger touch input | Expand interactive hit targets to `>= 44px` |
| `(prefers-reduced-motion: reduce)` | OS vestibular motion opt-out | Replace travel/zoom animations with short opacity cross-fades |
| `(prefers-color-scheme: dark)` | OS dark appearance | Resolve semantic tokens via `light-dark()` or dark token overrides |

::code-wrapper{language="css"}
```css
@media (hover: hover) and (pointer: fine) {
  .card:hover { translate: 0 -2px; } /* never sticks after a tap on touchscreens */
}
```
::

## Responsive Media & Dynamic Viewport Units

Mobile browser address bars slide in and out during scroll, making `100vh` clip bottom buttons behind browser chrome. Modern viewport units reflect live toolbar state:

- **`100svh`** (small viewport): height with browser bars expanded—safe minimum without overflow.
- **`100dvh`** (dynamic viewport): updates live as toolbars collapse; ideal for full-screen shells (`min-block-size: 100dvh`).
- **`100lvh`** (large viewport): height with browser bars retracted (matches classic `100vh`).

Pair `srcset` + `sizes` in HTML with `aspect-ratio` in CSS so the browser reserves exact layout space *before* downloading the optimal resolution file (zero Cumulative Layout Shift):

::code-wrapper{language="html"}
```html
<img src="hero-800.avif"
     srcset="hero-480.avif 480w, hero-800.avif 800w, hero-1600.avif 1600w"
     sizes="(width < 48rem) 100vw, 50vw"
     width="1600" height="900" alt="Product workspace overview">
```
::

::code-wrapper{language="css"}
```css
img { max-inline-size: 100%; block-size: auto; aspect-ratio: 16 / 9; object-fit: cover; }
```
::

## 💡 Tips & Tricks

- **Idiom**: Order responsiveness from inside out: intrinsic fluid CSS (`clamp`, `auto-fit`) → component `@container` queries → macro `@media` queries.
- **Safety**: Always pair `vw` or `cqi` with a `rem` term inside `clamp()` typography (`0.9rem + 1.5vw`) so users zooming to 200% aren't locked to fixed viewport proportions.
- **Performance**: Always provide HTML `width` and `height` attributes (or CSS `aspect-ratio`) on responsive images so the layout engine reserves the exact aspect box prior to network decode.
- **Idiom**: Name containers explicitly (`container: sidebar / inline-size`) when nesting components so inner `@container` rules query the intended ancestor rather than the nearest unnamed wrapper.

## ⚠️ Edge Cases & Gotchas

- **An element cannot query itself**: `@container` always measures the nearest *ancestor* with `container-type`, never the element matching the inner selector. Wrap components or declare `container-type: inline-size` on the slot parent.
- **`container-type: size` collapses auto height**: `size` enables block-axis containment, causing a container without an explicit `block-size` to collapse to `0px`. Use `inline-size` in 99% of layouts.
- **`container-type` creates a stacking context and fixed containing block**: Like `transform`, size containment traps `position: fixed` descendants inside the container box.
- **`@media` and `@container` add zero specificity**: If a base rule appears *after* a `@media` block with identical selector specificity, the base rule wins regardless of screen width.
- **`100vw` includes desktop classic scrollbars**: Setting `inline-size: 100vw` on a section inside a vertically scrolling page adds ~15px of horizontal overflow on Windows/Linux; use `100%` instead.

## 🔍 Spot the Bug

Why does `.card` stay in a single column even when `.card` is `600px` wide?

::code-wrapper{language="css"}
```css
.card {
  container-type: inline-size;
}
@container (width >= 400px) {
  .card { display: grid; grid-template-columns: 1fr 2fr; }
}
```
::

<details>
<summary>Answer</summary>

A container cannot query **itself**—if `.card` could change its own `display` or width based on its own `inline-size`, it could trigger infinite layout loops. `@container` always looks **up the ancestor chain** for the nearest parent with `container-type: inline-size`. Move `container-type: inline-size` onto `.card`'s parent wrapper (e.g., `.card-wrapper`), or style an inner child wrapper (`.card__inner`) inside `.card`.

</details>
