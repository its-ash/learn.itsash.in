---
title: "14 — Filters, Blend Modes & Masking: Compositing Pipeline"
description: "`drop-shadow` vs `box-shadow`, `backdrop-filter` translucency, `mix-blend-mode` contexts, `mask` soft fades."
section: "Advanced"
tags: ["filters", "blend", "modes", "masking"]
---

# 14 — Filters, Blend Modes & Masking: Compositing Pipeline

Filters, blend modes, and masks bring GPU fragment-shader pipelines straight into CSS—letting you cast alpha-hugging shadows around irregular SVGs, frost live scrolling content behind translucent headers, blend duotone photography, and feather overflowing lists without opaque gradient overlay hacks. Under the hood, the compositor renders the target subtree into an **offscreen texture buffer**, runs pixel math (`filter`, `backdrop-filter`, `mix-blend-mode`, or `mask-image`), and composites the result back into the parent layer. Because offscreen buffers seal descendants together, every single one of these properties spawns a stacking context—and nested `backdrop-filter` traps are one of the trickiest production bugs in modern UI.

**Practice goal** · Dim a photograph while keeping its caption fully opaque.

## Quick prediction

What happens to the white `.caption` text placed *inside* `.hero` here?

::code-wrapper{language="css"}
```css
.hero { filter: brightness(0.5); }
.hero .caption { color: #ffffff; }
```
::

<details>
<summary>Check your reasoning</summary>

`.caption` turns dull medium gray (`#808080`)! `filter` applies to the **entire rendered group**—parent background, borders, *and every descendant*—after they paint together into one offscreen texture. To dim only the photo while keeping `.caption` crisp white, apply `filter: brightness(0.5)` strictly to a sibling `<img class="hero__bg">` (or overlay a dark gradient scrim inside `background`).

</details>

## `filter` Pipeline & `drop-shadow()` vs `box-shadow`

Chained `filter` functions execute **left-to-right** on the rendered pixel buffer (`grayscale(1) contrast(1.2)`). Most striking is `filter: drop-shadow()`, which traces the element's **actual non-transparent alpha contour** rather than its rectangular CSS layout box:

| Feature | `box-shadow` | `filter: drop-shadow()` |
| :--- | :--- | :--- |
| **Geometry** | Rectangular border-box only | True **alpha pixel silhouette** (transparent PNGs, SVGs, `clip-path` polygons, CSS tooltip triangles!) |
| **Supports `inset` & `spread`?** | Yes (`inset`, 4th `<spread>` length) | **No** (`offset-x offset-y blur color` only—4th length is a syntax error!) |
| **Side Effects** | Pure paint decoration | Spawns a **stacking context** + fixed-position containing block |

::code-wrapper{language="css"}
```css
/* Casts a unified contour shadow around BOTH the tooltip box AND its ::after CSS triangle! */
.tooltip { filter: drop-shadow(0 6px 16px rgb(15 23 42 / 0.18)); }
```
::

## `backdrop-filter`: Frosted Glass & Accessibility Fallback

`backdrop-filter` samples pixels **behind** an element's box, runs the filter shader (`blur()`, `saturate()`), and paints the element's own translucent `background` over top. Two rules govern clean frosted glass:

1. **Surface alpha must stay low (`0.55–0.75` light / `0.45–0.65` dark)**—an opaque `0.95` background hides the blur completely, wasting GPU frame budget for nothing.
2. **Respect `prefers-reduced-transparency: reduce`**—vision-impaired users enable OS Reduce Transparency because busy blurred text behind a navbar makes foreground links unreadable.

### ❌ Naive: Near-Opaque Surface With No Transparency Fallback

::code-wrapper{language="css"}
```css
.glass-nav {
  background: rgb(255 255 255 / 0.92); /* ❌ hides blur while still paying GPU sampling cost! */
  backdrop-filter: blur(16px);
}
```
::

### ✅ Pro: Tinted Translucent Surface + `prefers-reduced-transparency` Gate

::code-wrapper{language="css"}
```css
.glass-nav {
  background: oklch(0.98 0.005 250 / 0.68);
  -webkit-backdrop-filter: blur(12px) saturate(1.4);
  backdrop-filter: blur(12px) saturate(1.4);
  border-block-end: 1px solid oklch(0.2 0 0 / 0.08);
}
@media (prefers-reduced-transparency: reduce) {
  .glass-nav { background: oklch(0.98 0.005 250); backdrop-filter: none; -webkit-backdrop-filter: none; }
}
```
::

**Why**: Pairing moderate `blur(12px)` with `saturate(1.4)` keeps underlying colors vibrant instead of muddy gray, while `@media (prefers-reduced-transparency: reduce)` drops GPU sampling and switches to a crisp 100% opaque surface when requested.

## Blend Modes (`mix-blend-mode` vs `background-blend-mode`)

- **`mix-blend-mode`** blends the **entire element** with ancestor layers painted beneath it (stopped by the nearest ancestor with `isolation: isolate`!).
- **`background-blend-mode`** blends an element's **own multiple `background` layers** together in complete isolation from the rest of the page.

| Blend Mode | Pixel Math Intuition | Common Design-System Pattern |
| :--- | :--- | :--- |
| **`multiply`** | Darkens (`white = transparent`, `black = black`) | Knock out white backgrounds on dark product logos/line-art |
| **`screen`** | Lightens (`black = transparent`, `white = white`) | Composite glowing light leaks or particles on black assets |
| **`overlay`** | Boosts contrast (multiplies darks, screens lights) | Duotone brand tinting over grayscale photography |
| **`difference`** | `\|A - B\|` (white inverts backdrop; black does nothing) | High-craft editorial cursor/headline inverting across B&W media |

::code-wrapper{language="css"}
```css
.blend-scope  { isolation: isolate; } /* prevents child mix-blend-mode from bleeding into page canvas */
.logo-on-tint { mix-blend-mode: multiply; }
```
::

## `mask-image`: True Alpha Feathering Over Any Backdrop

Beginners often fake a "fade-out horizontal scroll strip" by placing a `linear-gradient(to right, transparent, white)` `::after` overlay on top—which breaks the moment the card sits on a dark theme, gradient, or textured canvas! `mask-image` multiplies the element's **own alpha channel**, fading content cleanly to true transparency regardless of what sits behind it.

::code-wrapper{language="css"}
```css
.tag-scroller {
  overflow-x: auto;
  /* Opaque in center, smoothly feathers 24px at both left and right edges over ANY theme! */
  mask-image: linear-gradient(to right, transparent, black 24px, black calc(100% - 24px), transparent);
}
```
::

In alpha masking (`mask-mode: alpha`, the default), the RGB color of the mask (`black`, `red`, `#fff`) doesn't matter—only its **alpha channel** (`1` = visible, `0` = invisible)!

## 💡 Tips & Tricks

- **Idiom**: Use `mask-image: linear-gradient(...)` instead of solid-color `::after` gradient overlays for faded scroll edges and truncated card previews—it works automatically across light mode, dark mode, and image backdrops with zero color tokens.
- **Idiom**: Wrap `mix-blend-mode` compositions inside an `isolation: isolate` parent container so blending stops cleanly at the component boundary instead of reacting unpredictably with page backgrounds.
- **Idiom**: When clipping a shape with `clip-path: polygon(...)`, wrap it in a parent with `filter: drop-shadow(...)` if you want a shadow! Applying `filter: drop-shadow()` on the *same* element *before* `clip-path` is clipped away (`clip-path` runs after `filter` on the same element).
- **Performance**: Keep `backdrop-filter` blur radii modest (`8px–16px`) and never animate `blur()` radius continuously on scroll—huge blur kernels sample hundreds of neighbor texels per pixel and tank mobile battery and frame rates.

## ⚠️ Edge Cases & Gotchas

- **Nested `backdrop-filter` failure (the Backdrop Root trap!)**: If a parent `.header` has `backdrop-filter: blur(10px)` (or `filter` / `opacity < 1`), it forms a **Backdrop Root**. Any child `.dropdown` placed *inside* `.header` with its own `backdrop-filter: blur(12px)` **cannot see or blur the page behind `.header`**—it renders completely unblurred! Move popovers/dropdowns outside filtered parents (or use HTML `popover` / `<dialog>`).
- **Adding a 4th spread length to `drop-shadow()` breaks the entire `filter`**: Writing `filter: drop-shadow(0 4px 12px -2px black)` is invalid CSS because `drop-shadow()` does not accept a spread parameter; the browser silently discards the whole `filter` declaration.
- **`clip-path` clips `filter` on the same node**: On a single element, CSS applies `filter` *first* and `clip-path` *second*, slicing off `drop-shadow()`! Put `clip-path` on the child and `filter: drop-shadow(...)` on its wrapper.
- **`mix-blend-mode: difference` vanishes on mid-gray**: White (`255`) differenced against `#808080` (`128`) produces `127` (`#7f7f7f`)—zero contrast (`1:1`), making white `difference` text completely unreadable over mid-tone photos.

## 🔍 Spot the Bug

Why does `.badge` cast **no shadow at all**, even though `clip-path` renders the hexagon properly?

::code-wrapper{language="css"}
```css
.badge {
  clip-path: polygon(25% 0%, 75% 0%, 100% 50%, 75% 100%, 25% 100%, 0% 50%);
  filter: drop-shadow(0 8px 16px rgb(0 0 0 / 0.35));
}
```
::

<details>
<summary>Answer</summary>

In the CSS compositing order on a **single element**, `filter` executes **before** `clip-path`! So `drop-shadow()` paints a shadow outside `.badge`'s unclipped box first, and then `clip-path` crops the element right along the `0%–100%` hexagon boundary—slicing off every pixel of shadow outside the polygon! Wrap `.badge` in a parent `<div class="badge-shadow">` and put `filter: drop-shadow(...)` on the wrapper while keeping `clip-path` on the inner `.badge`.

</details>
