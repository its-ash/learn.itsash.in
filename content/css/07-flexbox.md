---
title: "07 — Flexbox: One-Dimensional Layout & the flex Algorithm"
description: "grow/shrink/basis resolution, `min-width: auto`, gap, the app-layout pattern."
section: "Intermediate"
tags: ["flexbox"]
---

# 07 — Flexbox: One-Dimensional Layout & the flex Algorithm

Flexbox is a **one-dimensional space-distribution engine** built for laying out items along a single primary axis (a horizontal row or a vertical stack) with optional wrapping. Beginners treat `justify-content`, `align-items`, and `flex: 1` like trial-and-error switches, getting stuck whenever axes rotate in `flex-direction: column` or when a single long filename blows out a row. A pro pictures the exact two-axis coordinate system (**Main Axis** vs **Cross Axis**) and reads `flex: <grow> <shrink> <basis>` as a deterministic three-step sizing equation: **start at `basis` → distribute positive free space by `grow` → absorb overflow by `shrink` (down to `min-width`)**.

**Practice goal** · Distribute space predictably across navbars, button groups, cards, and full-height app shells without overflow bugs.

## Quick prediction

Two sibling items sit inside a `600px`-wide `display: flex` row (with `gap: 0`). Item A contains `"Hi"` (`20px` natural width) and Item B contains `"Account Settings"` (`140px` natural width). Are both items `300px` wide here, or is Item B wider?

::code-wrapper{language="css"}
```css
.row  { display: flex; width: 600px; }
.item { flex: 1; }
```
::

<details>
<summary>Check your reasoning</summary>

**Both items are `300px` wide!** The shorthand `flex: 1` expands to `flex: 1 1 0%` — setting `flex-basis` to **`0%`**, so both items start from zero width and split the full `600px` equally (`300px` each). By contrast, `flex: auto` (`flex: 1 1 auto`) starts from each item's *content width* (`20px` and `140px`) and splits only the leftover `440px` (`220px` each → `240px` vs `360px`!).

</details>

## Two Axes: Main Axis vs Cross Axis

Everything in Flexbox rotates when `flex-direction` switches between `row` and `column`:

| `flex-direction` | Main Axis (`justify-content`, `flex-basis`) | Cross Axis (`align-items`, `align-self`) |
|---|---|---|
| `row` *(default)* | Inline / Horizontal (`start → end`) | Block / Vertical (`top → bottom`) |
| `column` | Block / Vertical (`top → bottom`) | Inline / Horizontal (`start → end`) |

::code-wrapper{language="css"}
```css
.toolbar {
  display: flex;
  flex-wrap: wrap;                /* allow items to wrap onto new lines instead of overflowing */
  gap: 0.75rem 1rem;              /* row-gap: 0.75rem, column-gap: 1rem (zero outer-edge margin mess!) */
  justify-content: space-between; /* distributes FREE space along the Main Axis */
  align-items: center;            /* aligns items along the Cross Axis */
}
```
::

## Decoding the `flex` Shorthand (`grow`, `shrink`, `basis`)

Always write the **`flex` shorthand** on flex items instead of standalone `flex-grow` — the shorthand resets omitted values to sensible layout defaults (`flex: 1` sets `flex-basis: 0%`, whereas writing `flex-grow: 1` alone leaves `flex-basis: auto`!).

| Shorthand | Expands To (`grow shrink basis`) | Exact Sizing Behavior |
|---|---|---|
| *(initial default)* | `0 1 auto` | Doesn't grow; shrinks if row is tight; sized by content or `width` |
| `flex: 1` | `1 1 0%` | **Equal columns**: ignores natural content size, shares space equally |
| `flex: auto` | `1 1 auto` | **Content-weighted**: starts at content width, shares remaining space |
| `flex: none` | `0 0 auto` | **Rigid**: never grows, never shrinks (icons, avatars, fixed CTAs) |
| `flex: 0 0 16rem` | `0 0 16rem` | **Locked track**: always exactly `16rem` (fixed sidebars) |

## Fixing the #1 Flexbox Production Bug (`min-width: auto`)

Even when `flex-shrink: 1` is active, flex items refuse to shrink narrower than their `min-width: auto` intrinsic content floor (an unbroken filename, email address, or nested `.truncate` span).

### ❌ Naive: Unbroken text forces `.file-name` past the action button

::code-wrapper{language="css"}
```css
.file-row  { display: flex; align-items: center; gap: 0.75rem; }
.file-name { flex: 1; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.save-btn  { flex: none; } /* pushed off-screen when .file-name has a 70-char string! */
```
::

### ✅ Pro: Set `min-inline-size: 0` (`min-width: 0`) on the flexible item

::code-wrapper{language="css"}
```css
.file-row  { display: flex; align-items: center; gap: 0.75rem; }
.file-name { flex: 1; min-inline-size: 0; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.save-btn  { flex: none; } /* always visible; .file-name shrinks and truncates cleanly! */
```
::

## High-Signal Production Flexbox Patterns

### 1. Sticky-Footer Vertical Card or Full-Height Page Shell

Push a card footer (or page `<footer>`) to the bottom automatically regardless of how short the body text is, using `margin-block-start: auto`:

::code-wrapper{language="css"}
```css
.card {
  display: flex;
  flex-direction: column;
  gap: 0.75rem;
}
.card-footer {
  margin-block-start: auto; /* absorbs ALL remaining vertical free space above the footer! */
}
```
::

### 2. Navbar with Split Action Cluster (`margin-inline-start: auto`)

Instead of wrapping nav items in extra `<div>` groups just for `justify-content: space-between`, let one auto margin create the split:

::code-wrapper{language="css"}
```css
.nav { display: flex; align-items: center; gap: 1.25rem; }
.nav-cta { margin-inline-start: auto; } /* pushes .nav-cta (and anything after it) to the far end! */
```
::

### 3. Sidebar + Fluid Main App Shell

::code-wrapper{language="css"}
```css
.app-shell { display: flex; min-block-size: 100dvh; }
.sidebar   { flex: 0 0 16rem; }
.main-pane { flex: 1; min-inline-size: 0; }
```
::

## 💡 Tips & Tricks

- **Idiom**: Use `auto` margins inside Flexbox (`margin-inline-start: auto` or `margin-block-start: auto`) as surgical spring spacers — an `auto` margin gobbles up free space on that side *before* `justify-content` even runs!
- **Typography Alignment**: When a row mixes a large price (`2rem`), currency symbol (`1rem`), and `/month` label (`0.875rem`), use `align-items: baseline` instead of `center` so all three text baselines sit on one crisp typographic line.
- **Icons & Buttons**: Put `flex: none` (or `flex-shrink: 0`) on every `<svg>` icon and avatar inside a flex button or list row — otherwise a multi-line text label will squash your `20px × 20px` circular icon into a skinny `9px × 20px` oval!
- **Flex vs Grid Rule**: Reach for **Flexbox** when content sizes should drive item widths along one axis (tags, navbars, button toolbars); reach for **CSS Grid** when you want strict 2D column alignment across rows (card grids, dashboards).

## ⚠️ Edge Cases & Gotchas

- **Accessibility Trap (`order` / `row-reverse`)**: Changing visual order with `order: -1` or `flex-direction: row-reverse` **does NOT change keyboard `Tab` order or screen-reader reading order** (which strictly follow HTML DOM order), violating WCAG 1.3.2 / 2.4.3 when interactive controls jump backwards! Reorder the HTML instead.
- **Stretched Images**: Because `align-items` defaults to **`stretch`**, placing a raw `<img>` directly as a flex child without an explicit cross-axis size stretches the image vertically, distorting its aspect ratio! Add `align-self: center` (or `start`) on direct `<img>` flex items.
- **`align-content` Single-Line No-Op**: `align-content` distributes space *between wrapped flex lines* — it does **zero work** on a default single-line (`flex-wrap: nowrap`) container! Use `align-items` to vertically align a single row.
- **Centering Overflow Clip Hazard**: If a centered flex container (`justify-content: center` or `align-items: center`) holds a modal or table **larger** than the viewport, the top/left overflow shifts into negative coordinates where **scrollbars cannot scroll back to reach it**! Use `justify-content: safe center` (or `margin: auto` on the child) so oversized children fall back to `start` alignment and remain 100% scrollable.
- **`column` Percentage Basis**: Inside `flex-direction: column`, `flex-basis` measures **height** (block size), not width! Writing `flex: 0 0 240px` on a card inside a column stack locks the card's *height* to `240px`, not its width.

## 🔍 Spot the Bug

A button row displays a `20px` SVG warning icon next to a dynamic alert message. When a long two-line warning arrives on mobile, the `20px` round SVG icon gets squished into a tiny `8px`-wide sliver:

::code-wrapper{language="css"}
```css
.alert-banner {
  display: flex;
  align-items: center;
  gap: 0.75rem;
}
.alert-icon {
  width: 20px;
  height: 20px;
}
```
::

<details>
<summary>Answer</summary>

Every flex item starts with `flex-shrink: 1` by default (`flex: 0 1 auto`). When `.alert-banner` runs out of horizontal space for the long message text, the flex algorithm shrinks **every** child proportionally — including `.alert-icon`, overriding its `width: 20px`!

**Fix**: Set `flex: none;` (which sets `flex-grow: 0; flex-shrink: 0; flex-basis: auto;`) on fixed icons and avatars so they never compress:

::code-wrapper{language="css"}
```css
.alert-icon {
  flex: none;
  inline-size: 20px;
  block-size: 20px;
}
```
::

</details>
