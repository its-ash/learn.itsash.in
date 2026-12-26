---
title: "12 — Borders, Shadows, Outlines & Focus States"
description: "Layered elevation, `outline` vs `border` (layout shift), `:focus-visible`, the overflow-clips-shadow trap."
section: "Intermediate"
tags: ["borders", "shadows", "outlines"]
---

# 12 — Borders, Shadows, Outlines & Focus States

Borders, box shadows, and outlines all trace the perimeter of an element, yet the browser treats them completely differently across layout, paint, clipping, and accessibility modes. Under the hood, `border` participates in the **box model** (consuming layout pixels and triggering reflow if thickened on hover), whereas `box-shadow` and `outline` are **purely painted decorations** outside layout math. Knowing when to use concentric borders, layered shadows, and `:focus-visible` outlines prevents jittery hover shifts, clipped focus rings, and invisible dark-mode or Forced-Colors states.

**Practice goal** · Keep focus visible inside a clipped toolbar.

## Quick prediction

What happens to neighboring buttons in a toolbar when a user tabs onto `button`, and what happens if the toolbar has `overflow: hidden`?

::code-wrapper{language="css"}
```css
button:focus-visible { outline: 2px solid currentColor; outline-offset: 2px; }
```
::

<details>
<summary>Check your reasoning</summary>

Neighboring buttons **do not shift by a single pixel** because `outline` takes zero layout box space. However, if the parent toolbar has `overflow: hidden` (or `overflow: clip`) tightly hugging the button edges, the `2px` offset + `2px` outline extends `4px` outside the button box and **gets clipped**! Fix it by adding padding to the toolbar, using negative `outline-offset: -3px` inset inside the button, or expanding `overflow-clip-margin: 4px`.

</details>

## `border` vs `outline` vs `box-shadow`

| Property | Consumes Layout Space? | Follows `border-radius`? | Survives Windows High Contrast (`forced-colors`)? | Per-Side Control? |
| :--- | :--- | :--- | :--- | :--- |
| **`border`** | **Yes** (`border-box` shrinks content; `content-box` grows box) | Yes | **Yes** (system text/border color) | Yes (`border-inline-start`, etc.) |
| **`outline`** | **No** (zero layout shift) | **Yes** (all modern engines!) | **Yes** (gold standard for focus rings!) | No (always full perimeter + `outline-offset`) |
| **`box-shadow`** | **No** (zero layout shift) | Yes | **No — stripped to invisible!** | Simulated via `x`/`y` offsets |

## Borders & Concentric Corner Radii

Two geometric rules separate polished UI cards from sloppy boxes:

1. **`border-style` defaults to `none`**: Declaring `border-width: 2px; border-color: blue;` renders nothing because computed `border-width` forces to `0` whenever `border-style` is `none`.
2. **Concentric Radii (`R_outer = R_inner + padding`)**: When a padded card (`padding: 12px`) wraps a rounded image (`border-radius: 8px`), giving both `12px` radius makes the corners look pinched and uneven. The outer radius must equal the inner radius plus the gap (`8px + 12px = 20px`).

::code-wrapper{language="css"}
```css
.card {
  --inner-r: 8px;
  --pad: 12px;
  padding: var(--pad);
  border-radius: calc(var(--inner-r) + var(--pad)); /* 20px concentric outer curve */
  border: 1px solid oklch(0.5 0 0 / 0.18);          /* subtle full-perimeter hairline */
}
.card > img { border-radius: var(--inner-r); }
```
::

## Layered Elevation & 60fps Shadow Transitions

Real light casts two shadows simultaneously: a tight **contact/ambient shadow** directly beneath the card and a soft, diffuse **key shadow** offset downward.

::code-wrapper{language="css"}
```css
.elevated-card {
  /* 1px translucent ring (works on dark surfaces too) + tight contact + soft key shadow */
  box-shadow:
    0 0 0 1px rgb(15 23 42 / 0.06),
    0 1px 2px rgb(15 23 42 / 0.08),
    0 8px 24px -4px rgb(15 23 42 / 0.12); /* negative spread (-4px) tucks shadow neatly under card */
}
```
::

### ❌ Naive: Transitioning `box-shadow` Directly on Hover

::code-wrapper{language="css"}
```css
.card { transition: box-shadow 250ms ease; } /* ❌ repaints blur kernel on CPU/paint every frame */
.card:hover { box-shadow: 0 16px 40px rgb(0 0 0 / 0.2); }
```
::

### ✅ Pro: Pre-Paint Hover Shadow on `::after` and Transition `opacity`

::code-wrapper{language="css"}
```css
.card { position: relative; }
.card::after {
  content: "";
  position: absolute;
  inset: 0;
  border-radius: inherit;
  box-shadow: 0 16px 40px -6px rgb(15 23 42 / 0.2);
  opacity: 0;
  pointer-events: none;
  transition: opacity 200ms ease-out; /* compositor-only 60fps fade */
}
.card:hover::after { opacity: 1; }
```
::

**Why**: Interpolating blur radii forces rasterization repaints on every frame across dense card grids; fading a pre-painted pseudo-element's `opacity` runs solely on the GPU compositor thread.

## Accessible Focus States with `:focus-visible`

`:focus` fires on every mouse click, tempting designers to write `outline: none`—which destroys keyboard accessibility. `:focus-visible` applies **only when the browser heuristics detect keyboard navigation** (or text inputs where typing always expects a focus cue).

### ❌ Naive: `outline: none` + `box-shadow` Focus Ring

::code-wrapper{language="css"}
```css
.btn { outline: none; } /* ❌ invisible in Windows High Contrast Mode! */
.btn:focus { box-shadow: 0 0 0 3px #3b82f6; } /* shows on mouse click AND vanishes in forced-colors */
```
::

### ✅ Pro: `outline: 2px solid transparent` Fallback + `:focus-visible`

::code-wrapper{language="css"}
```css
.btn:focus { outline: 2px solid transparent; } /* suppresses mouse ring, STILL renders in forced-colors! */
.btn:focus-visible {
  outline: 2px solid var(--c-focus, #2563eb);
  outline-offset: 2px;
}
```
::

**Why**: Windows High Contrast (`forced-colors: active`) strips **all `box-shadow` declarations** to protect contrast, leaving `outline: none` buttons completely without a focus indicator. Using `outline-color: transparent` (instead of `outline: none`) hides the default ring visually while allowing Forced-Colors mode to override `transparent` with the user's high-contrast system focus color!

## 💡 Tips & Tricks

- **Safety**: Never write `outline: none` or `outline: 0`; use `outline: 2px solid transparent` when replacing default rings so Forced-Colors / High-Contrast users keep a visible 2px system outline.
- **Idiom**: Use negative spread (`0 12px 24px -6px ...`) on directional shadows so blur falls cleanly *beneath* the card instead of bleeding out equally across top and side edges.
- **Idiom**: In dark mode, dark drop shadows against `#0b0f19` backgrounds are invisible—pair dark cards with a `1px` light top/perimeter inset highlight (`inset 0 1px 0 rgb(255 255 255 / 0.08)`) to communicate surface elevation.
- **Clarity**: Reserve `border-radius: 9999px` (pill radius) for badges and capsule buttons; unlike `border-radius: 50%` (which warps wide rectangles into football ellipses), a large pixel length caps cleanly into semicircular ends.

## ⚠️ Edge Cases & Gotchas

- **Sticky headers obscuring `:focus-visible` fail WCAG 2.2 (2.4.11 Focus Not Obscured)**: When a user tabs down a page with a `64px` sticky navbar, focused buttons scroll right *behind* the header unless you set `scroll-padding-top: 5rem` on `html`!
- **`border-radius: 50%` vs `9999px`**: `50%` resolves percentages against width and height independently (`200px × 40px` gets `100px / 20px` elliptical radii), whereas `9999px` clamps proportionally to `20px` true circular end-caps.
- **Hover borders shifting layout**: Adding `border: 2px solid blue` on `:hover` shifts text by `2px` on every side. Always declare `border: 2px solid transparent` in the resting state—or use `outline` / `inset box-shadow`.
- **Clipped toolbar focus rings**: Inside `overflow: clip` or `overflow: hidden` wrappers without inner padding, external `outline-offset: 2px` gets chopped off. Use `outline-offset: -3px` (inset ring) inside flush list rows or tabs.

## 🔍 Spot the Bug

Why does `.pill-button` render like a stretched oval/almond instead of a clean stadium pill with circular end-caps?

::code-wrapper{language="css"}
```css
.pill-button {
  inline-size: 160px;
  block-size: 40px;
  border-radius: 50%;
}
```
::

<details>
<summary>Answer</summary>

Percentage `border-radius` resolves horizontal radius against **width** (`50%` of `160px = 80px`) and vertical radius against **height** (`50%` of `40px = 20px`), turning every corner into an `80px / 20px` ellipse across the entire button! `border-radius: 50%` only produces a circle when `width === height` (`aspect-ratio: 1`). For stadium/pill shapes on wide rectangular buttons, use a large length like `border-radius: 9999px` (or `100vmax`), which CSS automatically scales down uniformly to half the `40px` height (`20px` true circular ends with straight top/bottom edges).

</details>
