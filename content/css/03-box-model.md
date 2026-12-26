---
title: "03 — The Box Model: Formatting Contexts & Margin Collapse"
description: "`box-sizing`, BFC, margin-collapse rules, the `min-width: auto` flex/grid killer."
section: "Foundations"
tags: ["box", "model"]
---

# 03 — The Box Model: Formatting Contexts & Margin Collapse

Every HTML tag on a page renders as a rectangular box made of four concentric layers: **content → padding → border → margin**. In real interfaces, the two layout bugs that burn the most hours — *"why did my `width: 100%` input cause a horizontal scrollbar?"* and *"why did my child's `margin-top` push its parent background down?"* — come directly from default 1990s box math and Block Formatting Context (BFC) rules. A pro resets `box-sizing: border-box` globally, pictures exactly where formatting-context boundaries seal margins, and unlocks intrinsic sizing traps with `min-width: 0`.

**Practice goal** · Keep padded inputs flush inside containers, stop unwanted margin leaks with `display: flow-root`, and prevent flex/grid content blowouts.

## Quick prediction

Inside a `300px`-wide parent with browser default styles, how wide is the painted border box of `.field`?

::code-wrapper{language="css"}
```css
.field { width: 100%; padding: 16px; border: 2px solid slategray; }
```
::

<details>
<summary>Check your reasoning</summary>

**`336px` wide** (`300px` content + `32px` left/right padding + `4px` left/right border), overflowing the `300px` parent by `36px`! By default, browsers use `box-sizing: content-box`, where `width` measures *only* the inner text area. Adding `box-sizing: border-box` makes the total outer border box exactly `300px`.

</details>

## `content-box` vs `border-box`

| `box-sizing` Mode | What `width: 200px` Means | Effect of Adding `padding: 20px` |
|---|---|---|
| `content-box` *(browser default)* | Content area is `200px`; padding and border add **outside** | Outer box balloons to `240px` + borders |
| `border-box` *(production standard)* | Outer border-to-border box is `200px`; padding/border sit **inside** | Outer box stays `200px`; inner content shrinks cleanly to `160px` |

### ❌ Naive: Relying on default `content-box`

::code-wrapper{language="css"}
```css
/* 100% + 24px padding + 2px border = horizontal overflow! */
input { width: 100%; padding: 12px; border: 1px solid #cbd5e1; }
```
::

### ✅ Pro: Global `border-box` reset on every element and pseudo-element

::code-wrapper{language="css"}
```css
*, *::before, *::after { box-sizing: border-box; }
input { inline-size: 100%; padding: 12px; border: 1px solid #cbd5e1; }
```
::

## Vertical Margin Collapsing & Block Formatting Contexts (BFC)

In normal block flow, vertical (`block`-axis) margins **do not add together** — adjacent vertical margins merge ("collapse") into a single gap equal to the **largest** margin.

| Scenario | What Collapses? | When Does Collapsing STOP? |
|---|---|---|
| **Adjacent siblings** | `<p>` with `margin-bottom: 24px` above `<p>` with `margin-top: 16px` → **`24px` gap** (not `40px`) | Inside **Flex** or **Grid** containers (use `gap` instead!) |
| **Parent ↔ First/Last child** | Child's `margin-top` leaks *outside* the parent if no border/padding separates them! | Parent establishes a **BFC** (`display: flow-root`), or has padding/border |
| **Horizontal (`inline`) margins** | **Never collapse** — left/right margins always sum (`16px + 16px = 32px`) | Always additive |

### ❌ Naive: Child `margin-top` leaks out of a borderless parent

::code-wrapper{language="css"}
```css
.hero-banner { background: midnightblue; color: white; }
.hero-banner h1 { margin-top: 2rem; } /* pushes .hero-banner DOWN, leaving a white gap above it! */
```
::

### ✅ Pro: Seal the parent with `display: flow-root` (or use parent `padding`)

::code-wrapper{language="css"}
```css
.hero-banner {
  display: flow-root; /* creates a clean BFC: child margins stay inside, zero clipping! */
  background: midnightblue;
  color: white;
}
```
::

**Why `flow-root` beats `overflow: hidden`**: Old tutorials used `overflow: hidden` to force a BFC, which accidentally clips dropdown menus, focus rings, and card `box-shadow`s. `display: flow-root` creates a dedicated Block Formatting Context with zero clipping side effects.

## The `min-width: auto` Intrinsic Floor (Flex & Grid Killer)

Every Flex and Grid item defaults to `min-width: auto` (and `min-height: auto`), telling the browser: *"Never shrink me narrower than my longest unbreakable word, URL, or child `<pre>` block."*

### ❌ Naive: A long URL or filename blows out a `flex: 1` column

::code-wrapper{language="css"}
```css
.card-row { display: flex; gap: 1rem; }
.card-body { flex: 1; } /* refuses to shrink past a 60-char URL → breaks page width! */
```
::

### ✅ Pro: Release the intrinsic floor with `min-width: 0`

::code-wrapper{language="css"}
```css
.card-row { display: flex; gap: 1rem; }
.card-body { flex: 1; min-inline-size: 0; overflow-wrap: break-word; }
```
::

## Intentional Negative Margins & Fluid Containers

While positive spacing belongs to `gap` and `padding`, two negative-margin and auto-margin idioms remain essential:

::code-wrapper{language="css"}
```css
/* Centered, bounded responsive wrapper without media queries */
.container {
  inline-size: min(100% - 2rem, 75rem);
  margin-inline: auto;
}
```
::

::code-wrapper{language="css"}
```css
/* Overlap stacked avatar rings by 8px */
.avatar-stack > * + * { margin-inline-start: -0.5rem; }
```
::

## 💡 Tips & Tricks

- **Idiom**: Use `display: flow-root` whenever a container needs to trap child vertical margins or floated elements without clipping shadows or popovers.
- **Idiom**: Prefer `overflow: clip` over `overflow: hidden` when you strictly want visual clipping (e.g., rounded card media) — `overflow: clip` does not create a programmatic scroll container (so scripts/keyboard focus can't scroll hidden pixels into view) and even lets you clip a single axis via `overflow-x: clip`.
- **Sizing**: Replace the legacy `padding-top: 56.25%` 16:9 hack with native `aspect-ratio: 16 / 9;` on video wrappers, skeleton placeholders, and hero cards.
- **Idiom**: Prevent horizontal layout jump when a page transitions between scrollable and non-scrollable states by adding `scrollbar-gutter: stable;` on `html`.
- **Portability**: Write `margin-inline: auto` and `padding-block: 2rem` instead of physical `left`/`right`/`top`/`bottom` so components adapt cleanly across LTR, RTL, and vertical writing modes.

## ⚠️ Edge Cases & Gotchas

- **Percentage Trap**: Percentage `padding-top` / `padding-bottom` and `margin-top` / `margin-bottom` resolve against the parent's **WIDTH (`inline-size`)**, *not* its height! `padding-top: 50%` inside a `600px × 200px` box adds `300px` of top padding.
- **Height Collapse**: `height: 100%` on a child resolves to `auto` (content height, often `0px`) unless the parent has a **definite height** (like `height: 24rem`, `min-height: 100dvh` via flex/grid stretch).
- **Precedence**: When `width`, `min-width`, and `max-width` conflict, **`min-width` always wins** (`min-width > max-width > width`). Setting `min-width: 320px; max-width: 100%` will still overflow a `280px` container!
- **Negative Margin Collapse**: When positive and negative vertical margins collapse together, the browser adds the **largest positive margin + most negative margin** (e.g., `30px` and `-12px` collapse to `18px`).
- **Inline Elements**: `<span>`, `<a>`, and `<strong>` (`display: inline`) completely **ignore `width`, `height`, `margin-top`, and `margin-bottom`**, while horizontal margins and padding still apply (vertical padding paints visually without pushing adjacent lines apart!).

## 🔍 Spot the Bug

A developer builds two stacked alert cards expecting `32px` (`16px + 16px`) between them, and `24px` inside the top of `.wrapper`. Instead, `.wrapper` gets pushed `24px` away from the top of the screen, and the gap between alerts is only `16px`:

::code-wrapper{language="css"}
```css
.wrapper { background: #f1f5f9; }
.alert { margin-block: 16px; }
.alert:first-child { margin-block-start: 24px; }
```
::

<details>
<summary>Answer</summary>

Two vertical margin-collapse rules fired simultaneously:
1. `.wrapper` has no top border, top padding, or BFC, so `.alert:first-child`'s `24px` top margin **collapsed through the parent** and pushed `.wrapper` itself downward.
2. Between sibling `.alert` elements, `margin-block-end: 16px` and `margin-block-start: 16px` **collapsed to `max(16px, 16px) = 16px`**.

**Fix**: Let the parent own inner padding and use `display: grid; gap: 32px` (or `display: flow-root`) so sibling gaps are explicit and never collapse:

::code-wrapper{language="css"}
```css
.wrapper {
  display: grid;
  gap: 32px;
  padding-block: 24px;
  background: #f1f5f9;
}
```
::

</details>
