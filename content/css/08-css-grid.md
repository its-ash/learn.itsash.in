---
title: "08 — CSS Grid: Two-Dimensional Layout & Track Resolution"
description: "`fr` distribution, `minmax(0, 1fr)` overflow fix, `auto-fit` vs `auto-fill`, `grid-template-areas`, subgrid."
section: "Intermediate"
tags: ["css", "grid"]
---

# 08 — CSS Grid: Two-Dimensional Layout & Track Resolution

CSS Grid coordinates rows and columns together so page shells, bento dashboards, and card galleries align across both axes without wrapper bloat. Under the hood, the browser runs a track-sizing pass first—locking fixed lengths, resolving intrinsic `min-content` floors, and slicing leftover free space among `fr` fractions—before placing items into grid lines. Once you picture `1fr` as `minmax(auto, 1fr)` instead of "an equal slice of the container," every mysterious column blowout makes immediate sense.

**Practice goal** · Collapse the first track without moving the second offscreen.

## Quick prediction

What happens when long unbroken text lands inside the first column here, and why?

::code-wrapper{language="css"}
```css
.grid { display: grid; grid-template-columns: minmax(0, 1fr) 8rem; }
```
::

<details>
<summary>Check your reasoning</summary>

`minmax(0, 1fr)` drops the first track's minimum size to `0`, letting it shrink below its content's intrinsic minimum width so the `8rem` column stays onscreen. A bare `1fr` expands to `minmax(auto, 1fr)`, which refuses to shrink past long content and pushes the second track out of the container.

</details>

## Track Sizing: `fr` and the `minmax(0, 1fr)` Floor

`fr` distributes **remaining free space** after fixed tracks, `gap` gutters, and intrinsic minimums are subtracted.

| Track Definition | Minimum Size | Maximum Size | Behavior Under Long Content |
| :--- | :--- | :--- | :--- |
| `200px` | `200px` | `200px` | Rigid width; overflows inside cell |
| `1fr` | `auto` (intrinsic content min) | `1fr` share | Expands to fit long words/pre blocks, squeezing neighbors |
| `minmax(0, 1fr)` | `0` | `1fr` share | Stays strictly proportional; pair with `overflow-wrap: anywhere` |
| `minmax(16rem, 1fr)` | `16rem` | `1fr` share | Guarantees readable minimum card width before wrapping |

### ❌ Naive: Bare `1fr` with Unbounded Content

::code-wrapper{language="css"}
```css
.two-col { display: grid; grid-template-columns: 1fr 1fr; gap: 1rem; }
```
::

### ✅ Pro: Explicit Zero Minimum on Fluid Tracks

::code-wrapper{language="css"}
```css
.two-col { display: grid; grid-template-columns: minmax(0, 1fr) minmax(0, 1fr); gap: 1rem; }
.two-col > * { overflow-wrap: break-word; } /* wrap long tokens inside the 0-min cell */
```
::

**Why**: A `<pre>` block, URL, or wide table inside a `1fr` column inflates `auto` minimum width, leaving less free space for the sibling `1fr` track. Setting `minmax(0, 1fr)` forces strict 50/50 track math regardless of child content.

## `auto-fit` vs `auto-fill`: Intrinsic Responsive Grids

Both keywords calculate how many tracks fit in the container without overflowing, eliminating manual `@media` breakpoints for card grids. The difference appears when **fewer items exist than available slots**:

- **`auto-fill`** preserves empty generated tracks at their `minmax` minimum, keeping a single card pinned to its single-column width.
- **`auto-fit`** collapses empty tracks to `0px`, letting existing items stretch via `1fr` to fill the entire row.

::code-wrapper{language="css"}
```css
.cards {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(min(100%, 16rem), 1fr)); /* safe on <16rem screens */
  gap: 1.5rem;
}
```
::

Wrapping `16rem` inside `min(100%, 16rem)` prevents horizontal overflow when a narrow phone viewport drops below `16rem`.

## `grid-template-areas`: ASCII Page Topology

Named areas decouple visual geometry from DOM order cleanly for macro layouts. Every named region must form a **single contiguous rectangle** (no L-shapes or T-shapes), every row string must declare the exact same cell count, and `.` marks an empty cell.

::code-wrapper{language="css"}
```css
.shell {
  display: grid;
  grid-template-areas: "head head" "nav main" "foot foot";
  grid-template-columns: 15rem minmax(0, 1fr);
  grid-template-rows: auto 1fr auto;
  min-block-size: 100dvh;
}
.shell > header { grid-area: head; }
.shell > main   { grid-area: main; }
```
::

## Line-Based Placement & Implicit Tracks

Grid lines are **1-indexed** from the start edge and **`-1`-indexed** from the end edge of the *explicit* grid.

::code-wrapper{language="css"}
```css
.hero-banner { grid-column: 1 / -1; }      /* span full explicit row regardless of column count */
.feature     { grid-column: 2 / span 2; }  /* start at line 2, cross 2 tracks */
```
::

When items land outside explicit tracks, the engine synthesizes **implicit tracks** sized by `grid-auto-rows` / `grid-auto-columns`:

::code-wrapper{language="css"}
```css
.masonry-ish {
  display: grid;
  grid-template-columns: repeat(4, minmax(0, 1fr));
  grid-auto-rows: minmax(8rem, auto);
  grid-auto-flow: row dense; /* backfills earlier holes; ⚠️ disconnects visual & Tab order */
}
```
::

## Subgrid: Cross-Card Interior Alignment

Without `subgrid`, three cards side-by-side have independent heights for their titles, bodies, and footers. Setting `grid-template-rows: subgrid` delegates a child's internal tracks directly to the parent grid's shared row lines.

::code-wrapper{language="css"}
```css
.pricing-grid { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 1.5rem; }
.plan-card {
  display: grid;
  grid-row: span 3;             /* reserve 3 parent row tracks: header, body, CTA */
  grid-template-rows: subgrid;  /* lock internal rows across all sibling cards */
}
```
::

## Two-Axis Alignment Cheat Sheet

Grid exposes six alignment properties split across **tracks inside the container** (`*-content`), **items inside their cells** (`*-items`), and **individual item overrides** (`*-self`):

| Axis | Align Whole Tracks (`content`) | Align All Cell Items (`items`) | Align Single Item (`self`) |
| :--- | :--- | :--- | :--- |
| **Inline (row)** | `justify-content` | `justify-items` | `justify-self` |
| **Block (column)** | `align-content` | `align-items` | `align-self` |
| **Shorthand (`<block> <inline>`)** | `place-content` | `place-items` | `place-self` |

::code-wrapper{language="css"}
```css
.centered-cell { display: grid; place-items: center; }
.badge-pin     { place-self: start end; } /* top-right corner of its grid cell */
```
::

## 💡 Tips & Tricks

- **Idiom**: Use `minmax(min(100%, 16rem), 1fr)` inside `repeat(auto-fit, ...)` so narrow viewports narrower than `16rem` shrink gracefully instead of triggering horizontal scrollbars.
- **Idiom**: Overlap elements cleanly without `position: absolute` by assigning two children the same `grid-area: 1 / 1`—both remain in flow and expand the cell to the taller item's height.
- **Clarity**: Reach for **Grid** when track sizes dictate child geometry (2D shells, card matrices); reach for **Flexbox** when child intrinsic sizes dictate distribution along a single line (button bars, pills).
- **Performance**: `subgrid` participates in a single parent track-sizing pass, avoiding ResizeObserver scripts previously needed to equalize card headers across columns.

## ⚠️ Edge Cases & Gotchas

- **Negative line `-1` stops at the explicit grid**: If `grid-template-rows` is omitted, all rows are *implicit*, so `grid-row: 1 / -1` spans only the first row instead of the whole height.
- **`auto-fit` stretches lone items**: If a search filter returns 1 card in an `auto-fit` gallery, that single card stretches across 100% of a wide monitor. Switch to `auto-fill` when cards should keep column proportions even when sparse.
- **`dense` breaks keyboard navigation**: `grid-auto-flow: dense` visually moves small later items ahead of earlier wide items while DOM `Tab` order stays unchanged, violating WCAG focus-order expectations on interactive controls.
- **Subgrid inherits parent `gap`**: A `subgrid` copies its parent's track gap automatically; override `row-gap: 0.5rem` on the subgrid child when internal card spacing differs from outer grid gutters.

## 🔍 Spot the Bug

Why does `.full-height-sidebar` fail to span all three rows of this dynamically generated dashboard?

::code-wrapper{language="css"}
```css
.dashboard {
  display: grid;
  grid-template-columns: 14rem minmax(0, 1fr);
}
.full-height-sidebar { grid-row: 1 / -1; }
```
::

<details>
<summary>Answer</summary>

`grid-row: 1 / -1` targets the last line of the **explicit** row grid, not implicit rows. Because `.dashboard` defines `grid-template-columns` without `grid-template-rows`, the explicit row count is zero/one and extra rows created by content are implicit—so `1 / -1` stops after row 1. Fix it by declaring explicit rows (e.g., `grid-template-rows: auto 1fr auto`) or spanning an explicit count (`grid-row: 1 / span 3`).

</details>
