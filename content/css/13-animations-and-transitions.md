---
title: "13 — Animations & Transitions: The Compositor Pipeline"
description: "GPU vs layout-triggering properties, `cubic-bezier` overshoot, the `height: auto` trap, `grid-template-rows`."
section: "Intermediate"
tags: ["animations", "transitions"]
---

# 13 — Animations & Transitions: The Compositor Pipeline

Every 60Hz or 120Hz frame gives the browser just `16.6ms` (or `8.3ms`) to walk four rendering stages: **Style → Layout → Paint → Composite**. When you animate geometric layout properties like `width`, `height`, `top`, or `margin`, you force the main CPU thread to recalculate neighbor geometry and re-rasterize pixels on every single tick—dropping frames whenever JavaScript is busy. Pros restrict continuous motion to **compositor-only properties** (`transform`, `translate`, `scale`, `rotate`, `opacity`, `clip-path`) so the GPU slides pre-painted textures smoothly even while the main thread is blocked.

**Practice goal** · Start three loaders at different points in the same cycle.

## Quick prediction

At `t = 0s` when the page first renders, where is `.dot-2` in its `2s` pulse cycle?

::code-wrapper{language="css"}
```css
.dot-2 { animation: pulse 2s ease-in-out -1s infinite; }
```
::

<details>
<summary>Check your reasoning</summary>

**Already 50% (`1s`) through the animation immediately on mount!** A negative `animation-delay` (`-1s`) fast-forwards the animation clock as if it started 1 second prior to page load. Using `-0s`, `-0.33s`, and `-0.66s` across three loading dots staggers them cleanly from frame zero without an awkward initial pause.

</details>

## The Render Pipeline Cost Table

| CSS Property | Pipeline Stages Triggered | Runs Off Main Thread? | Verdict |
| :--- | :--- | :--- | :--- |
| `transform` (`translate`, `scale`, `rotate`) | **Composite only** | **Yes (GPU)** | Default for movement & scaling |
| `opacity` | **Composite only** | **Yes (GPU)** | Default for fades & cross-dissolves |
| `clip-path`, `filter` | Composite / GPU shader | Mostly (expensive on huge areas) | Great for reveals; avoid huge blurs |
| `background-color`, `color`, `outline-color` | Paint + Composite | No | Fine for short `<200ms` UI state shifts |
| `width`, `height`, `top`, `left`, `padding`, `margin` | **Layout + Paint + Composite** | **No (CPU reflow!)** | Avoid; causes scroll/JS jank & CLS |

## Transitions & Physics-Tuned Easing

Never use `transition: all`—it animates unintended properties (like `padding` or `outline-offset` during responsive resize or focus) and wastes style-diff checks. Name explicit properties and tune curves by direction:

- **Entrances / UI responses (`ease-out`)**: Start fast so the click feels immediate, decelerate gently into place (`cubic-bezier(0.16, 1, 0.3, 1)`). Never use `ease-in` on interactive responses—it feels sluggish at the moment of click!
- **Spring overshoot**: A `y` control point `> 1` (`cubic-bezier(0.34, 1.56, 0.64, 1)`) overshoots 100% slightly before settling back.
- **Exits**: Make exits ~30% shorter than entrances (`150ms` out vs `220ms` in) so dismissed UI clears out of the user's way briskly.

::code-wrapper{language="css"}
```css
.toast {
  transition:
    translate 220ms cubic-bezier(0.16, 1, 0.3, 1),
    opacity 180ms ease-out;
}
```
::

## Solving the `height: 0 → auto` Accordion Trap

Historically, `height: 0` to `height: auto` failed to transition because `auto` wasn't an interpolable length, tempting developers to hardcode `max-height: 999px` (which breaks timing because `800px` of invisible dead space eats 80% of the duration!).

### ❌ Naive: Hardcoded `max-height` or `height` Layout Thrash

::code-wrapper{language="css"}
```css
.panel { max-height: 0; overflow: hidden; transition: max-height 400ms ease; }
.panel.open { max-height: 1000px; } /* ❌ delayed close + per-frame CPU layout reflow */
```
::

### ✅ Pro Pattern A: `grid-template-rows: 0fr → 1fr` (Exact Auto Height)

::code-wrapper{language="css"}
```css
.accordion { display: grid; grid-template-rows: 0fr; transition: grid-template-rows 240ms ease-out; }
.accordion.open { grid-template-rows: 1fr; }
.accordion > .inner { overflow: hidden; } /* required: allows 0fr track minimum to collapse to 0! */
```
::

### ✅ Pro Pattern B: Modern `interpolate-size: allow-keywords` (Progressive Enhancement)

::code-wrapper{language="css"}
```css
:root { interpolate-size: allow-keywords; } /* enables native height: 0 <-> auto transitions */
```
::

**Why**: The `0fr → 1fr` grid wrapper works across all modern evergreen browsers today with exact content timing; just remember `.inner { overflow: hidden }` (without it, `min-height: auto` prevents the `0fr` row from collapsing below content).

## Animating From `display: none` (`@starting-style` & `allow-discrete`)

Previously, toggling a popover or dialog from `display: none` to `display: block` skipped entry transitions because the element had no prior computed style frame, and skipped exit transitions because `display: none` hid it on frame 1. Modern CSS solves both natively:

::code-wrapper{language="css"}
```css
dialog {
  opacity: 0;
  translate: 0 8px;
  transition: opacity 200ms ease-out, translate 200ms ease-out,
              display 200ms allow-discrete, overlay 200ms allow-discrete;
}
dialog[open] {
  opacity: 1;
  translate: 0 0;
  @starting-style { opacity: 0; translate: 0 8px; } /* initial frame when entering from display:none */
}
```
::

## `@keyframes`, Fill Modes & `will-change` Discipline

Without `animation-fill-mode: forwards` (or `both`), an element snaps abruptly back to its pre-animation CSS the instant a one-shot `@keyframes` sequence ends:

::code-wrapper{language="css"}
```css
@keyframes fade-up {
  from { opacity: 0; translate: 0 12px; }
  to   { opacity: 1; translate: 0 0; }
}
.hero-card { animation: fade-up 280ms cubic-bezier(0.16, 1, 0.3, 1) 80ms both; }
```
::

Here `both` applies the `from` keyframe (`opacity: 0`) *during* the `80ms` delay (preventing a flash of visible card before the delay finishes) and retains `to` (`forwards`) afterward.

## Respecting `prefers-reduced-motion` Without Removing Feedback

Users with vestibular disorders get physically dizzy from sweeping spatial translations, zooms, and parallax—not from subtle color or opacity state changes. Avoid nuclear `* { transition: none !important }` rules that strip helpful visual confirmation; instead replace spatial motion with a fast, gentle cross-fade:

::code-wrapper{language="css"}
```css
@media (prefers-reduced-motion: reduce) {
  *, *::before, *::after {
    animation-duration: 0.01ms !important;
    animation-iteration-count: 1 !important;
    scroll-behavior: auto !important;
  }
  .toast, dialog { translate: none !important; transition: opacity 150ms linear; }
}
```
::

## 💡 Tips & Tricks

- **Performance**: Prefer individual transform properties (`translate`, `scale`, `rotate`) so hover `scale: 1.03` doesn't accidentally overwrite an entry `translate: 0 4px` the way monolithic `transform` shorthands do.
- **Idiom**: Use `animation-fill-mode: both` whenever pairing a one-shot entrance `@keyframes` with a positive `animation-delay` so the element doesn't flash visible before its delay expires.
- **Performance**: Treat `will-change: transform` like surgical anesthesia—apply it right before complex interactive drags, never globally (`* { will-change: transform }`), because every promoted layer allocates dedicated GPU VRAM textures and can crash mobile tabs.
- **Accessibility**: Keep UI transitions crisp (`150ms–260ms`); transitions over `400ms` make power users wait for software instead of software keeping up with their hands.

## ⚠️ Edge Cases & Gotchas

- **`grid-template-rows: 0fr` fails without `.inner { overflow: hidden }`**: Because grid items default to `min-height: auto`, a direct child without `overflow: hidden` (or `min-height: 0`) refuses to collapse below its text height even at `0fr`.
- **`animation-fill-mode: forwards` overrides normal hover rules!**: In the CSS cascade, active/filled `@keyframes` declarations sit *above* normal author rules—so if an entrance animation ends with `scale: 1` + `forwards`, a later `.card:hover { scale: 1.05 }` is **completely ignored**! Use a `@starting-style` transition for interactive elements instead, or omit `scale` from the `to` keyframe.
- **`will-change` creates a stacking context**: Adding `will-change: transform` or `will-change: opacity` immediately changes z-index layering and traps `position: fixed` descendants inside that element.
- **Subpixel blur on odd dimensions**: Scaling or translating text by fractional percentages (`translate: -50% -50%` on a `101px` box) can land glyphs on half-pixels; prefer Flexbox/Grid `place-items: center` for centering crisp text.

## 🔍 Spot the Bug

Why does `.btn:hover` **never scale up** after `.btn`'s entrance animation finishes?

::code-wrapper{language="css"}
```css
@keyframes pop-in {
  from { opacity: 0; transform: scale(0.9); }
  to   { opacity: 1; transform: scale(1); }
}
.btn { animation: pop-in 250ms ease-out forwards; transition: transform 150ms ease-out; }
.btn:hover { transform: scale(1.06); }
```
::

<details>
<summary>Answer</summary>

In the CSS Cascade origin order, **active animations (including ones persisted by `animation-fill-mode: forwards`) beat all normal author rules**, regardless of selector specificity! Because `pop-in` holds `transform: scale(1)` indefinitely via `forwards`, `.btn:hover { transform: scale(1.06) }` loses the cascade forever. Fix it by replacing `@keyframes` + `forwards` with `@starting-style` + `transition`, by animating the individual `scale` property consistently, or by omitting `transform: scale(1)` from the `to` keyframe so it falls back to the base style once complete.

</details>
