---
title: "16 — Logical Properties & Writing Modes: i18n-Ready CSS"
description: "inline/block axes, logical equivalents, vertical-rl, the logical/physical mixing trap."
section: "Advanced"
tags: ["logical", "properties", "writing", "modes"]
---

# 16 — Logical Properties & Writing Modes: i18n-Ready CSS

Physical directions like `left` and `top` break the moment your product ships in Arabic, Hebrew, or vertical Japanese, forcing painful `[dir="rtl"]` override sheets. Under the hood, browser layout engines map every box onto two flow-relative axes: **inline** (the direction words run within a line) and **block** (the direction lines stack). Writing logical CSS ties your spacing, borders, and offsets directly to those text-flow axes so layouts mirror and rotate automatically at zero extra cost.

**Practice goal** · Mirror a navigation row in RTL without physical offsets.

## Quick prediction

Which physical side receives the `1rem` padding here, and why?

::code-wrapper{language="css"}
```css
[dir="rtl"] .nav-item { padding-inline-start: 1rem; }
```
::

<details>
<summary>Check your reasoning</summary>

The **right** side receives `1rem` of padding. In horizontal right-to-left (`rtl`) flow, the inline axis runs from right to left, so `inline-start` resolves to `right`. Switch `dir="ltr"` and the exact same rule pads the left side without a single override.

</details>

## The Logical Axes — `inline` vs `block`

Instead of memorizing screen edges (`top`, `right`, `bottom`, `left`), picture two perpendicular arrows that rotate with the language's `writing-mode` and `direction`:

- **Inline axis**: The direction characters flow inside a line (horizontal in English and Arabic; vertical in traditional Japanese).
- **Block axis**: The direction new paragraphs and lines stack (top-to-bottom in English and Arabic; right-to-left in vertical Japanese).

| Writing Mode & Direction | `inline-start` → `inline-end` | `block-start` → `block-end` | `inline-size` / `block-size` |
| :--- | :--- | :--- | :--- |
| Horizontal LTR (`horizontal-tb`, `ltr`) | `left` → `right` | `top` → `bottom` | `width` / `height` |
| Horizontal RTL (`horizontal-tb`, `rtl`) | `right` → `left` (flipped) | `top` → `bottom` | `width` / `height` |
| Vertical RL (`vertical-rl`, `ltr`) | `top` → `bottom` (rotated) | `right` → `left` (swapped) | `height` / `width` |

## Physical-to-Logical Property Mapping

Replace directional box-model properties with their flow-relative equivalents so a single rule works across every locale:

| Physical (Horizontal LTR) | Logical Equivalent | Multi-Side Shorthand |
| :--- | :--- | :--- |
| `width` / `height` | `inline-size` / `block-size` | — |
| `margin-left` / `margin-right` | `margin-inline-start` / `margin-inline-end` | `margin-inline` |
| `padding-top` / `padding-bottom` | `padding-block-start` / `padding-block-end` | `padding-block` |
| `left` / `right` | `inset-inline-start` / `inset-inline-end` | `inset-inline` |
| `top` / `bottom` | `inset-block-start` / `inset-block-end` | `inset-block` |
| `text-align: left` / `right` | `text-align: start` / `end` | — |
| `border-top-left-radius` | `border-start-start-radius` (`block-inline` order) | — |

Here is a card component authored cleanly with logical sizing, spacing, and alignment:

::code-wrapper{language="css"}
```css
.card {
  inline-size: min(100%, 24rem);
  padding-block: 1.5rem;
  padding-inline: 1.25rem;
  border-inline-start: 3px solid oklch(0.62 0.18 245);
  text-align: start;
}
```
::

## Writing Modes & Bidirectional Isolation

`writing-mode` rotates the entire block/inline coordinate system, which is indispensable for East Asian typography or vertical decorative labels on data tables:

::code-wrapper{language="css"}
```css
.jp-column { writing-mode: vertical-rl; } /* lines run top→bottom, stack right→left */
.axis-label { writing-mode: sideways-lr; } /* rotates horizontal text 90° counter-clockwise */
```
::

When embedding dynamic user strings (like LTR phone numbers, prices, or Latin usernames) inside an RTL sentence, the Unicode Bidirectional Algorithm can scramble surrounding punctuation. Isolate untrusted inline text so its directionality stays self-contained:

::code-wrapper{language="css"}
```css
.user-handle, bdi { unicode-bidi: isolate; }
```
::

## The Mixing Trap — Logical Spacing + Physical Offsets

The #1 internationalization bug happens when an author mixes logical box-model spacing with physical positioning on the same element.

**❌ Naive — Logical padding paired with physical `left`**:

::code-wrapper{language="css"}
```css
.search-input { padding-inline-start: 2.5rem; }
.search-icon { position: absolute; left: 0.75rem; } /* stays pinned left in RTL! */
```
::

**✅ Pro — Consistent logical coordinates**:

::code-wrapper{language="css"}
```css
.search-input { padding-inline-start: 2.5rem; }
.search-icon { position: absolute; inset-inline-start: 0.75rem; }
```
::

**Why**: In RTL (`dir="rtl"`), `padding-inline-start` moves the empty icon gutter to the **right**, while `left: 0.75rem` leaves the icon stranded on the **left** right on top of the user's typed text. Using `inset-inline-start` moves the icon and its reserved gutter together.

## When Physical Properties Are Actually Right

Keep physical coordinates for visual physics that do not depend on reading order — such as a light source casting a drop shadow or a physical geographic map control:

::code-wrapper{language="css"}
```css
.elevated-panel {
  box-shadow: 0 8px 24px oklch(0 0 0 / 0.12); /* overhead light stays physical */
}
```
::

## 💡 Tips & Tricks

- **Idiom**: Use two-value logical shorthands (`margin-inline: auto`, `padding-block: 1rem`, `inset-inline: 0`) instead of four-value physical shorthands so you never accidentally reset vertical margins when centering horizontally.
- **Safety**: Wrap dynamic usernames, SKUs, and currency figures in `<bdi>` or `unicode-bidi: isolate` so embedded LTR tokens never reorder adjacent RTL punctuation.
- **Clarity**: Prefer `text-align: start` and `text-align: end` over `left` and `right` globally; tables with numeric columns aligned to `end` automatically stay flush against the trailing edge in RTL.
- **Portability**: Flip directional UI icons (chevrons, back/next arrows) in RTL with a single attribute rule while leaving universal icons (checkmarks, magnifying glasses, clocks) unmirrored:

::code-wrapper{language="css"}
```css
[dir="rtl"] .icon-directional { scale: -1 1; }
```
::

## ⚠️ Edge Cases & Gotchas

- **Shorthand Trap**: `inset: 1rem 2rem 3rem 4rem` is **always physical** (`top right bottom left`), despite sharing the `inset-*` prefix with logical `inset-block` and `inset-inline`. Never assume `inset` flips in RTL!
- **Corner Naming Order**: Logical border-radius properties always list the **block** edge before the **inline** edge (`border-start-end-radius` = top-right in LTR, top-left in RTL). Reversing the mental order rounds the wrong corner.
- **Transform Axis**: `translateX(100%)` is strictly physical (+X always moves right). If a slide-out drawer enters from `inset-inline-end: 0`, flip its off-screen transform in `[dir="rtl"]` or calculate a `--dir: 1` / `-1` custom property.
- **Dimension Collisions**: Setting both `width: 200px` and `inline-size: 300px` on the same rule resolves by **source order** in horizontal mode because the engine aliases them to the same underlying dimension, then splits them apart into width *and* height if a parent switches to `vertical-rl`.

## 🔍 Spot the Bug

A badge sits tucked into the top-trailing corner of an avatar card, and its outer corner is rounded to match the card's border radius. Why does this break in Arabic (`dir="rtl"`)?

::code-wrapper{language="css"}
```css
.card { position: relative; border-radius: 12px; }
.badge {
  position: absolute;
  inset-block-start: 0;
  inset-inline-end: 0;
  border-top-right-radius: 12px;
}
```
::

<details>
<summary>Answer</summary>

`inset-inline-end: 0` correctly moves `.badge` to the **top-left** corner in RTL (`dir="rtl"`), because `inline-end` is `left`. However, `border-top-right-radius: 12px` is physical, so it still rounds the badge's **top-right** inner corner while leaving the outer top-left corner sharp and poking past `.card`! Replace the physical corner property with `border-start-end-radius: 12px` (`block-start` + `inline-end`) so the rounded corner mirrors alongside the badge's position.

</details>
