---
title: "04 — Color Spaces, Units & the Fluid Math of CSS"
description: "OKLCH perceptual uniformity, em/rem compounding, `calc`/`min`/`max`/`clamp`, `color-mix`."
section: "Foundations"
tags: ["colors", "units"]
---

# 04 — Color Spaces, Units & the Fluid Math of CSS

Every pixel on screen comes down to two calculations: **what color value it paints** and **what length unit sizes it**. Beginners reach for `px`, `100vh`, and `hsl()` everywhere, then wonder why zooming breaks accessibility, mobile address bars chop off hero buttons, and a "50% lightness" yellow looks blinding compared to a "50% lightness" blue. A pro knows **what every CSS unit resolves against** and models design tokens in **perceptually uniform `oklch()`** paired with bounded fluid math (`clamp()`, `min()`, `max()`).

**Practice goal** · Build accessible fluid scales with `rem` + `clamp()`, fix mobile viewport clipping with `dvh`, and derive consistent tints in `oklch()`.

## Quick prediction

If the parent element has `font-size: 16px`, how many pixels of `padding` does `.badge` receive?

::code-wrapper{language="css"}
```css
.badge { font-size: 2em; padding: 1em; }
```
::

<details>
<summary>Check your reasoning</summary>

**`32px` of padding** (not `16px`!). On the `font-size` property itself, `em` resolves against the **parent's** `font-size` (`2 × 16px = 32px`). On **every other property** (`padding`, `margin`, `border-radius`, `width`), `em` resolves against the **element's own computed `font-size`** (`1 × 32px = 32px`). Use `1rem` if you want `16px` regardless of `.badge`'s text size.

</details>

## Perceptually Uniform Color: Why `oklch()` Replaces `hsl()`

In `hsl()`, "50% Lightness" is purely mathematical sRGB math, not human vision: `hsl(60 100% 50%)` (yellow) has ~0.93 perceived luminance while `hsl(240 100% 50%)` (blue) has ~0.32 — unreadable contrast swings if you swap brand hues!

`oklch(L C H)` separates **Perceptual Lightness (`0` to `1`)**, **Chroma (`0` to ~`0.37`)**, and **Hue (`0` to `360`)** so two colors with `L = 0.62` appear equally bright to the human eye across every hue.

### ❌ Naive: `hsl()` palette shifts contrast wildly across hues

::code-wrapper{language="css"}
```css
:root {
  --warn-bg: hsl(55 95% 50%);   /* blindingly bright: white text fails WCAG contrast! */
  --info-bg: hsl(240 95% 50%);  /* dark royal blue: white text passes easily */
}
```
::

### ✅ Pro: `oklch()` + `color-mix()` for predictable contrast & runtime tints

::code-wrapper{language="css"}
```css
:root {
  --brand: oklch(0.58 0.19 255);
  --danger: oklch(0.58 0.21 25); /* identical 0.58 perceptual lightness as --brand! */
  --brand-hover: color-mix(in oklch, var(--brand) 85%, black);
  --brand-soft: color-mix(in oklch, var(--brand) 14%, transparent);
}
```
::

## Subtree `opacity` vs Alpha Channel Transparency

Setting `opacity` fades the **entire element subtree** (text, icons, children) and creates a new stacking context; an alpha channel (`oklch(L C H / alpha)` or `rgb(r g b / alpha)`) makes **only that single paint property** translucent.

::code-wrapper{language="css"}
```css
.card--faded   { opacity: 0.5; }                         /* ❌ dims child text too! */
.card--glass   { background: oklch(0.2 0.02 250 / 0.6); } /* ✅ crisp opaque child text */
.icon-matching { fill: currentColor; }                    /* inherits text `color` automatically */
```
::

## CSS Units Reference: What Each Unit Resolves Against

| Unit | Relative To | Pro Rule of Thumb |
|---|---|---|
| `rem` | Root (`<html>`) `font-size` (default `16px`) | **Default choice** for `font-size`, spacing tokens, and media queries (respects user zoom/font prefs) |
| `em` | Parent `font-size` (for `font-size`), or **own** `font-size` (all other properties) | Great for pill badge padding (`0.25em 0.6em`) or inline SVG icons (`1em`); **avoid** on nested font sizes |
| `px` | 1 CSS reference pixel (`1/96th` inch) | Borders (`1px`), hairlines, shadow offsets — **never** lock body `font-size` in `px` |
| `%` | Parent's **same-axis** dimension *(except vertical margin/padding → parent width!)* | `width: 100%` works anywhere; `height: 100%` fails if parent is `height: auto` |
| `vw` / `vh` | Legacy viewport width / large viewport height | ⚠️ `100vw` includes desktop scrollbar width; `100vh` clips behind mobile URL bars |
| `dvh` / `svh` | **Dynamic** (`dvh`) or **Small** (`svh`) viewport height | Use `min-block-size: 100dvh` for full-screen mobile heroes and modals |
| `ch` | Width of the `"0"` glyph in the element's font | Use `max-inline-size: 65ch` on articles for ideal 60–70 character reading lines |
| `cqi` | `1%` of a `@container`'s inline size | Component-level fluid typography inside cards and sidebars |

### ❌ Naive: Nested `em` typography compounds exponentially

::code-wrapper{language="css"}
```css
.panel { font-size: 1.2em; }      /* 19.2px */
.panel .list { font-size: 1.2em; } /* 1.2 × 1.2 = 23.04px — accidental escalation! */
```
::

### ✅ Pro: `rem` for font sizes, `em` only for local proportional padding

::code-wrapper{language="css"}
```css
.panel { font-size: 1.125rem; }            /* always 18px at 16px root */
.panel .chip { font-size: 0.875rem; padding: 0.25em 0.75em; } /* never compounds */
```
::

## Fluid Math: `calc()`, `min()`, `max()`, and `clamp()`

`clamp(MIN, PREFERRED, MAX)` smoothly scales values between a minimum floor and maximum ceiling without breakpoint jumps.

::code-wrapper{language="css"}
```css
:root {
  /* Always include `rem` inside the preferred term so browser text-only zoom still scales! */
  --text-h1: clamp(1.75rem, 1.2rem + 2.5vw, 3.25rem);
  --space-section: clamp(2rem, 1rem + 4vw, 5rem);
}

.content-shell {
  inline-size: min(100% - 2rem, 72rem); /* fluid 1rem side gutters below 72rem, capped above */
  margin-inline: auto;
}
```
::

To convert a unitless CSS custom property (`--cols: 3`) into pixels or percentages inside `calc()`, multiply by `1` of the target unit:

::code-wrapper{language="css"}
```css
.bar { inline-size: calc(var(--score) * 1%); }
```
::

## 💡 Tips & Tricks

- **Accessibility**: Never write `clamp(1.5rem, 4vw, 3rem)` with a pure `vw` middle argument — if `4vw` has no `+ 1rem` base term, a user zooming their default browser font size to 200% sees **zero text growth** at midrange widths! Always combine `rem + vw` (e.g., `1rem + 2.5vw`).
- **Theming**: Use modern relative color syntax `oklch(from var(--brand) calc(l + 0.12) c h)` or `color-mix(in oklch, ...)` to compute hover, active, and subtle badge fills from a single brand token.
- **Layout**: Replace `width: 100vw` on full-bleed sections with `width: 100%` — on Windows/Linux (or macOS with "Always show scrollbars"), `100vw` includes the `15px` vertical scrollbar track and forces a horizontal scrollbar on the entire site!
- **Viewport**: Prefer `100svh` when you want zero height reflow as a mobile browser's URL bar collapses during scroll, and `100dvh` for fixed app shells (chat UIs, drawers) that must match the exact visible screen.

## ⚠️ Edge Cases & Gotchas

- **Syntax**: `calc()` **requires spaces around `+` and `-`**! Writing `calc(100%-2rem)` is tokenized as `100%` followed by a negative dimension `-2rem` with no operator, making the entire property invalid and dropped. Always write `calc(100% - 2rem)`.
- **Root Override Trap**: Setting `html { font-size: 10px; }` (or `62.5%` for "easy base-10 math") overrides the user's browser default font size if written in `px`, and shrinks third-party widgets expecting `1rem === 16px`. Keep `html` at `100%` and let `rem` math (`12px = 0.75rem`, `20px = 1.25rem`) stay standard.
- **Gradient Muddy Midpoints**: Interpolating gradients in default sRGB (`linear-gradient(to right, blue, yellow)`) passes through a dull muddy gray center. Specify perceptual interpolation explicitly: `linear-gradient(in oklch, oklch(0.6 0.2 250), oklch(0.85 0.18 95))`.
- **Gamut Clipping**: High-chroma `oklch(0.7 0.32 150)` displays vividly on Display-P3 screens (modern Macs/phones) and automatically gamut-maps on older sRGB monitors. Keep chroma `C ≤ 0.22` for core UI tokens if you need identical saturation across sRGB and P3 displays.

## 🔍 Spot the Bug

Two bugs hide in this full-screen mobile hero header — one cuts off the CTA button on iOS/Android, and one silently drops the inner card width calculation:

::code-wrapper{language="css"}
```css
.hero {
  width: 100vw;
  height: 100vh;
}
.hero-card {
  width: calc(100%-32px);
}
```
::

<details>
<summary>Answer</summary>

1. **`calc(100%-32px)` has no spaces around `-`**: The CSS tokenizer parses `-32px` as a signed number token instead of subtraction, invalidating `width` completely!
2. **`width: 100vw` + `height: 100vh`**: `100vw` causes a horizontal scrollbar on desktop OSes with visible scrollbars, and `100vh` measures the *expanded* mobile viewport, hiding the bottom of `.hero` behind the mobile browser's visible address bar.

**Fix**:

::code-wrapper{language="css"}
```css
.hero {
  inline-size: 100%;
  min-block-size: 100dvh;
}
.hero-card {
  inline-size: calc(100% - 2rem);
}
```
::

</details>
