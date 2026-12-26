---
title: "22 — Exercises & Projects: Production CSS Systems"
description: "7 projects: layered reset, navbar, grid dashboard, glassmorphism, tooltips, loaders, capstone."
section: "Practice"
tags: ["exercises", "projects"]
---

# 22 — Exercises & Projects: Production CSS Systems

Knowing individual CSS properties is one thing; composing cascade layers, intrinsic grids, logical spacing, accessible focus states, and GPU-safe motion into cohesive components without a single line of sloppy override code is what makes a design-systems engineer. Under the hood, every production UI kit boils down to seven foundational blueprints: a layered token reset, responsive navigation, intrinsic 2D shells, translucent surfaces, anchored overlays, reduced-motion indicators, and a full page composition. Work through each compact blueprint below, stress-testing it at 320px width, 200% browser zoom, keyboard-only navigation, and `dir="rtl"`.

**Practice goal** · Build seven production-grade CSS blueprints that hold up at 192px narrow slots and 1280px viewports with zero horizontal overflow.

## Quick prediction

Why do pros write `min(100%, 16rem)` inside `minmax(...)` instead of `minmax(16rem, 1fr)`?

::code-wrapper{language="css"}
```css
.gallery {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(min(100%, 16rem), 1fr));
}
```
::

<details>
<summary>Check your reasoning</summary>

With plain `minmax(16rem, 1fr)`, placing `.gallery` inside a `12rem` narrow mobile screen or sidebar forces every column to stay at least `16rem` wide — causing horizontal overflow! Wrapping `min(100%, 16rem)` lets the column shrink smoothly to `100%` whenever the container drops below `16rem`.

</details>

## Project 1 — Layered Reset & `light-dark()` Token Foundation

Lock your cascade layer priority on line 1, strip user-agent quirks cleanly, and define automatic light/dark `oklch` design tokens without duplicating `@media` blocks:

::code-wrapper{language="css"}
```css
@layer reset, tokens, base, components, utilities;

@layer reset {
  *, *::before, *::after { box-sizing: border-box; margin: 0; }
  img, svg, video { display: block; max-inline-size: 100%; }
  input, button, textarea, select { font: inherit; }
}
```
::

Now wire your semantic tokens and fluid typographic base layer:

::code-wrapper{language="css"}
```css
@layer tokens {
  :root {
    color-scheme: light dark;
    --bg: light-dark(oklch(0.99 0 0), oklch(0.16 0.01 255));
    --fg: light-dark(oklch(0.2 0.01 255), oklch(0.95 0 0));
    --brand: oklch(0.6 0.18 250);
  }
}
@layer base {
  body { font: 400 clamp(1rem, 0.95rem + 0.25vw, 1.125rem)/1.55 system-ui, sans-serif; background: var(--bg); color: var(--fg); }
  :focus-visible { outline: 2px solid var(--brand); outline-offset: 2px; }
}
```
::

## Project 2 — Responsive Navbar with GPU Underline & Native Disclosure

Use logical properties and a compositor-only `scaleX()` underline for desktop links, pairing `<details>` or Popover API for accessible mobile disclosure without fragile checkbox hacks:

::code-wrapper{language="css"}
```css
.nav { display: flex; align-items: center; justify-content: space-between; padding: 1rem 1.5rem; }
.nav__list { display: flex; gap: 1.5rem; list-style: none; padding: 0; }
.nav__link { position: relative; color: inherit; text-decoration: none; padding-block: 0.25rem; }
```
::

Animate the active/hover underline purely on the GPU compositor:

::code-wrapper{language="css"}
```css
.nav__link::after {
  content: ""; position: absolute; inset-block-end: 0; inset-inline: 0;
  block-size: 2px; background: var(--brand);
  scale: 0 1; transform-origin: 0 50%; transition: scale 0.2s ease-out;
}
.nav__link:is(:hover, :focus-visible)::after { scale: 1 1; }
```
::

## Project 3 — Intrinsic 2D Dashboard Shell + Container-Aware Cards

Combine named `grid-template-areas` for the outer shell (`100dvh`, never `100vh`) with intrinsic `auto-fit` card tracks inside `<main>`:

::code-wrapper{language="css"}
```css
.shell {
  display: grid;
  min-block-size: 100dvh;
  grid: "head head" auto "nav main" 1fr / 15rem 1fr;
}
@media (width < 48rem) {
  .shell { grid: "head" auto "main" 1fr / 1fr; }
}
```
::

Make every card container-query-aware so nested cards adapt to their slot width automatically:

::code-wrapper{language="css"}
```css
.card-grid { display: grid; gap: 1.25rem; grid-template-columns: repeat(auto-fit, minmax(min(100%, 16rem), 1fr)); }
.card-slot { container-type: inline-size; }
@container (width >= 24rem) {
  .metric-card { display: flex; justify-content: space-between; align-items: center; }
}
```
::

## Project 4 — Resilient Glassmorphism Auth Card

Guard `backdrop-filter` with both `@supports` and `prefers-reduced-transparency` so older browsers and low-vision users get a crisp, readable opaque surface:

::code-wrapper{language="css"}
```css
.auth-card {
  inline-size: min(26rem, 100% - 2rem);
  padding: 2rem; border-radius: 16px;
  background: oklch(0.2 0.02 255 / 0.94);
  border: 1px solid oklch(1 0 0 / 0.16);
}
```
::

Layer the frosted blur progressively only when supported and permitted:

::code-wrapper{language="css"}
```css
@supports ((-webkit-backdrop-filter: blur(16px)) or (backdrop-filter: blur(16px))) {
  @media (prefers-reduced-transparency: no-preference) {
    .auth-card {
      background: oklch(0.2 0.02 255 / 0.55);
      -webkit-backdrop-filter: blur(16px); backdrop-filter: blur(16px);
    }
  }
}
```
::

## Project 5 — Keyboard-Accessible No-JS Tooltip

A hover-only tooltip fails WCAG 1.4.13 because keyboard users tabbing to an icon button never see it. Trigger on `:is(:hover, :focus-visible)` and keep `pointer-events: none` or hoverable bridge spacing clean:

::code-wrapper{language="css"}
```css
.tip-wrap { position: relative; display: inline-flex; }
.tip-bubble {
  position: absolute; inset-block-end: calc(100% + 8px); inset-inline-start: 50%;
  translate: -50% 4px; opacity: 0; visibility: hidden;
  padding: 0.375rem 0.625rem; border-radius: 6px; white-space: nowrap;
  background: oklch(0.2 0 0); color: oklch(0.98 0 0);
  transition: opacity 0.15s ease-out, translate 0.15s ease-out, visibility 0.15s;
}
.tip-wrap:is(:hover, :focus-within) .tip-bubble { opacity: 1; visibility: visible; translate: -50% 0; }
```
::

## Project 6 — Compositor-Only Loaders with Reduced-Motion Fallback

Never leave users staring at a frozen, dead-looking spinner when `prefers-reduced-motion: reduce` is active — swap kinetic rotation for a gentle opacity pulse:

::code-wrapper{language="css"}
```css
@keyframes spin { to { rotate: 1turn; } }
@keyframes breathe { 50% { opacity: 0.35; } }

.spinner {
  inline-size: 1.5rem; aspect-ratio: 1; border-radius: 50%;
  border: 2.5px solid oklch(0.5 0 0 / 0.2); border-block-start-color: var(--brand);
  animation: spin 0.75s linear infinite;
}
@media (prefers-reduced-motion: reduce) {
  .spinner { border-color: var(--brand); animation: breathe 1.6s ease-in-out infinite; }
}
```
::

## Project 7 — Capstone Design-System Landing Page

Combine Projects 1–6 into a complete single-page product showcase meeting every production preflight gate below:

| Audit Pillar | Mandatory Implementation Gate |
| :--- | :--- |
| **Cascade & Tokens** | `@layer reset, tokens, base, components, utilities;` + `oklch()` & `light-dark()` tokens |
| **Intrinsic Layout** | Zero horizontal scroll from `320px` to `2560px`; `100dvh` hero; `@container` card variants |
| **Internationalization** | 100% logical properties (`inline`/`block`); passes instant `<html dir="rtl">` mirror test |
| **Accessibility** | `:focus-visible` ring ≥ 3:1 contrast; ≥ 24px (44px touch) hit targets; `200%` text zoom no clip |
| **Performance** | Animations strictly `translate`/`scale`/`rotate`/`opacity`; `content-visibility: auto` below fold |

## 💡 Tips & Tricks

- **Workflow**: Stress-test every finished layout with three chaos inputs before shipping: a 60-character unbroken German compound word (`overflow-wrap: break-word`), a missing broken `<img>` URL (`aspect-ratio`), and `<html dir="rtl">`.
- **Idiom**: Use individual transform properties (`translate`, `rotate`, `scale`) instead of overwriting a single `transform` string so hover `scale` and entrance `translate` compose cleanly without clobbering each other.
- **Accessibility**: Pair `prefers-reduced-motion: reduce` with gentle `opacity` cross-fades rather than `animation: none` on loading indicators so users still know an async request is alive.
- **Sizing**: Use concentric border radii (`--outer-radius: calc(var(--inner-radius) + var(--card-padding))`) whenever a padded card frames an inner image or button so corners align optically.

## ⚠️ Edge Cases & Gotchas

- **Fixed Block Sizes Clip Zoomed & Translated Copy**: Setting `block-size: 48px` (instead of `min-block-size: 48px`) on banners or cards clips text as soon as a user enables 200% browser font scaling or switches from English to 35%-longer German/French strings.
- **`100vw` Creates Phantom Horizontal Scrollbars**: On operating systems with classic non-overlay scrollbars, `100vw` includes the scrollbar track width, causing a permanent 15px horizontal overflow whenever vertical scrolling appears. Use `100%` or Grid full-bleed tracks instead.
- **Sticky Headers Obscuring `:focus-visible` Targets**: When a sticky navbar sits at `inset-block-start: 0`, tabbing backward or clicking `#anchor` links slides focused elements *underneath* the header (failing WCAG 2.4.11 Focus Not Obscured). Add `scroll-padding-block-start: var(--nav-height)` on `html`!
- **`visibility: hidden` Transition Timing**: When hiding a tooltip (`Project 5`), transitioning `opacity` without including `visibility` in `transition` snaps `visibility: hidden` at `0ms`, cutting off the fade-out instantly.

## 🔍 Spot the Bug

This pricing card grid works on a 1440px laptop, and the sticky top navbar looks sleek — yet mobile QA reports a horizontal scrollbar on 360px phones, and accessibility QA reports that `#pricing` anchor links hide the heading behind the sticky navbar. Spot both bugs:

::code-wrapper{language="css"}
```css
.sticky-nav { position: sticky; inset-block-start: 0; block-size: 4rem; }
.pricing-grid {
  inline-size: 100vw;
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(22rem, 1fr));
}
```
::

<details>
<summary>Answer</summary>

1. **Mobile & scrollbar overflow (two culprits)**: `inline-size: 100vw` includes the vertical scrollbar width on desktop, and `minmax(22rem, 1fr)` (`352px` + any outer padding) refuses to shrink inside a `320px–360px` phone viewport! Fix: remove `inline-size: 100vw` (block elements naturally fill `100%`) and write `minmax(min(100%, 22rem), 1fr)`.
2. **Obscured anchor & focus target**: `.sticky-nav` covers the top `4rem` of the viewport, so jumping to `#pricing` or tabbing up hides content underneath it. Fix: add `html { scroll-padding-block-start: 4.5rem; }`.

</details>
