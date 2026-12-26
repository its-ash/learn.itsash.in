---
title: "20 — Browser Compatibility: Prefixes, @supports & Progressive Enhancement"
description: "Autoprefixer/browserslist, `@supports` feature detection, the Safari `-webkit-` laggard trap."
section: "Advanced"
tags: ["browser", "compatibility"]
---

# 20 — Browser Compatibility: Prefixes, @supports & Progressive Enhancement

Your users do not run your latest development build of Chrome — they open your app inside locked corporate browsers, budget Android WebViews, and two-year-old iOS Safari releases tied to OS updates. Fortunately, the CSS parser has a superpower built into its grammar: **forgiving error recovery**, where any unrecognized property, value, or `@supports` block is cleanly discarded without crashing the stylesheet. A pro builds resilient layers from the bottom up — shipping a rock-solid baseline first, detecting capabilities with `@supports` (never fragile User-Agent strings), and delegating the few remaining vendor prefixes to `browserslist` tooling.

**Practice goal** · Layer modern CSS enhancements over an accessible baseline that never hides content when unsupported.

## Quick prediction

In an older browser that understands `oklch()` **neither** in declarations nor in `@supports`, what background color does `.badge` render with?

::code-wrapper{language="css"}
```css
.badge {
  background: #2563eb;
  background: oklch(0.55 0.2 255);
}
```
::

<details>
<summary>Check your reasoning</summary>

**`#2563eb`!** During CSS parsing, the engine evaluates declarations top-to-bottom and keeps the **last valid, supported declaration**. When an older parser hits `oklch(...)` and doesn't recognize the color function, it drops that single line and keeps `background: #2563eb`.

</details>

## Progressive Declaration Fallbacks

For single-property upgrades (like `dvh` viewport units or `oklch()` colors), stack the universal fallback immediately *before* the modern value:

::code-wrapper{language="css"}
```css
.hero {
  min-block-size: 100vh;  /* fallback for legacy WebViews */
  min-block-size: 100dvh; /* accounts for dynamic mobile URL bars when supported */
}
```
::

## `@supports` — Multi-Property & Selector Detection

When an enhancement spans **multiple coupled declarations** (where partial application would break contrast or layout!), wrap the entire upgrade inside `@supports`:

::code-wrapper{language="css"}
```css
/* Baseline: opaque readable card everywhere */
.glass-header { background: oklch(0.98 0 0 / 0.96); }

/* Upgrade ONLY if blur is actually supported */
@supports ((-webkit-backdrop-filter: blur(12px)) or (backdrop-filter: blur(12px))) {
  .glass-header {
    background: oklch(0.98 0 0 / 0.65);
    -webkit-backdrop-filter: blur(12px);
    backdrop-filter: blur(12px);
  }
}
```
::

You can also test whether the engine's selector parser understands newer pseudo-classes using `selector(...)`:

::code-wrapper{language="css"}
```css
@supports selector(:has(> img)) {
  .card:has(> img) { padding-block-start: 0; }
}
```
::

## Automated Vendor Prefixes via `browserslist`

Never hand-author obsolete `-moz-` or `-ms-` prefixes across your source code. Declare your audience support floor once in `package.json` and let Lightning CSS or PostCSS Autoprefixer emit only the exact prefixes required today:

::code-wrapper{language="json"}
```json
{
  "browserslist": ["baseline widely available", "not dead"]
}
```
::

Even in modern browsers, a small handful of visual properties still require `-webkit-` in certain WebKit/Blink versions if you write raw unbundled CSS:

| Property | Prefix Status | Ordering Rule |
| :--- | :--- | :--- |
| `backdrop-filter` | `-webkit-backdrop-filter` needed on older Safari | Prefixed *first*, standard *last* |
| `background-clip: text` | `-webkit-background-clip: text` still required in Safari | Prefixed *first*, standard *last* |
| `mask-image` | Unprefixed since Baseline 2024; `-webkit-mask-image` for older iOS | Prefixed *first*, standard *last* |
| `user-select: none` | `-webkit-user-select: none` required on Safari/iOS | Prefixed *first*, standard *last* |

## Forgiving Selector Lists: `:is()` vs Comma Lists

A single unknown selector inside a normal comma-separated list **invalidates the entire rule**, whereas `:is()` and `:where()` parse forgivingly:

**❌ Naive — Unknown vendor pseudo-element kills the whole rule in other engines**:

::code-wrapper{language="css"}
```css
/* Firefox drops BOTH selectors if it rejects the -webkit- pseudo-class! */
.btn:focus-visible, .btn:-webkit-any-link:focus { outline: 2px solid blue; }
```
::

**✅ Pro — Split vendor-specific pseudo-elements or wrap inside forgiving `:is()`**:

::code-wrapper{language="css"}
```css
.btn:is(:focus-visible, :-webkit-any-link:focus) { outline: 2px solid blue; }
```
::

## 💡 Tips & Tricks

- **Portability**: Target Web Platform **Baseline** ("Newly available" vs "Widely available — 30 months across Chrome, Edge, Firefox, and Safari") when deciding whether a feature needs an `@supports` fallback.
- **Safety**: Always test on real WebKit (macOS Safari / iOS Simulator) — every browser on iOS outside regional EU engines uses WebKit, and iOS Safari updates are coupled to major iOS OS versions.
- **Idiom**: Combine `@supports` with `@media (prefers-reduced-transparency: no-preference)` when shipping translucent glass surfaces so both older browsers and low-vision users get crisp, high-contrast backgrounds.
- **Clarity**: Put the `-webkit-` prefixed property *before* the unprefixed standard property so browsers supporting both always execute the standardized spec behavior.

## ⚠️ Edge Cases & Gotchas

- **The `var()` Fallback Trap**: CSS custom properties are substituted at **computed-value time**, *after* parse-time fallback elimination! In `background: blue; background: oklch(var(--c));`, the parser sees `var(--c)` as syntactically valid and **throws away `background: blue`**. If `oklch()` later fails at runtime, `background` resets to `transparent` (`unset`), NOT `blue`! Always guard `var()`-driven modern functions inside `@supports`.
- **`@supports not (...)` Operator Precedence**: `@supports` requires explicit parentheses around every condition and prohibits mixing bare `and` / `or` without grouping: write `@supports (not (display: subgrid))` or `@supports ((a: 1) and ((b: 2) or (c: 3)))` — missing outer parens silently invalidates the entire `@supports` block!
- **Claimed Support ≠ Bug-Free Support**: `@supports (gap: 1rem)` only tests whether the CSS parser recognizes the property+value pair (which matched Grid `gap` in older Safari long before Flexbox `gap` worked!). Verify behavioral quirks on MDN / Can I Use.
- **Never Gate Core Content Visibility Behind New Motion APIs**: Setting `.card { opacity: 0; animation-timeline: view(); }` leaves `.card` permanently invisible (`opacity: 0`) in browsers without scroll-driven animations! Gate the `opacity: 0` inside `@supports (animation-timeline: view())`.

## 🔍 Spot the Bug

An engineer wanted white text over a dark blue fallback `#1e3a8a`, upgrading to `color-mix()` using a CSS variable in modern browsers. Why does the button turn **completely invisible** (white text on a transparent background) in a legacy browser that doesn't support `color-mix()`?

::code-wrapper{language="css"}
```css
.cta-btn {
  color: white;
  background: #1e3a8a;
  background: color-mix(in oklch, var(--brand) 85%, black);
}
```
::

<details>
<summary>Answer</summary>

Because the second `background` declaration contains `var(--brand)`, the CSS parser cannot validate `color-mix(...)` at parse time — it assumes any declaration containing `var()` might become valid after variable substitution and **discards `background: #1e3a8a`**! At computed-value time, the legacy engine substitutes `--brand`, fails to evaluate `color-mix()`, and marks `background` as **invalid at computed-value time (IACVT)**, falling back to `initial` (`transparent`). Fix: wrap the `color-mix()` override inside `@supports (background: color-mix(in oklch, blue, black)) { ... }`.

</details>
