---
title: "10 — Floats, z-index & the Stacking Context Model"
description: "Stacking-context creation rules, the ancestor-z-index trap, `isolation: isolate`, `clip-path`."
section: "Intermediate"
tags: ["floats", "positioning"]
---

# 10 — Floats, z-index & the Stacking Context Model

Developers waste hours escalating `z-index: 999999` because they picture `z-index` as one flat global number across the entire page. Under the hood, the browser paints the DOM as a **tree of nested stacking contexts**—atomic composited layers flattened into their parent before competing with outside siblings. A `z-index: 9999` modal trapped inside a `z-index: 1` (or `transform`) parent can *never* paint above an outside sibling at `z-index: 2`, and mastering what spawns a stacking context makes layering 100% deterministic.

**Practice goal** · Contain a float without clipping a dropdown.

## Quick prediction

What problem does `display: flow-root` solve on `.article` when it contains a floated pull-quote and an overflowing tooltip?

::code-wrapper{language="css"}
```css
.article { display: flow-root; }
```
::

<details>
<summary>Check your reasoning</summary>

`display: flow-root` establishes a clean **Block Formatting Context (BFC)**, forcing `.article` to expand its height around floated children and contain internal child margins—*without* the clipping or unexpected scrollbars caused by the old `overflow: hidden` / `overflow: auto` clearfix workarounds.

</details>

## Floats & Modern BFC Containment (`flow-root`)

Floats belong strictly to **editorial text wrapping** around inline figures (never multi-column page layouts—that's Flexbox and Grid). Because floated boxes leave normal block flow, a parent containing only floated children collapses to `0px` height unless it establishes a Block Formatting Context.

::code-wrapper{language="css"}
```css
.article { display: flow-root; } /* modern zero-side-effect clearfix */
.pull-figure {
  float: inline-start;           /* logical: left in LTR, right in RTL */
  margin-inline-end: 1.25rem;
  margin-block-end: 0.75rem;
}
```
::

## `z-index` & What Spawns a Stacking Context

`z-index` is ignored on `position: static` elements—Wait: **flex and grid items** are an exception! Direct children of `display: flex` or `display: grid` honor `z-index` even when `position: static`.

More importantly, over a dozen CSS properties silently spawn a brand-new **stacking context**, flattening all descendants into one sealed layer:

| Trigger Category | Exact CSS Properties That Create a Stacking Context |
| :--- | :--- |
| **Positioned + explicit z** | `position: relative \| absolute` with `z-index` other than `auto` |
| **Viewport/scroll pinned** | `position: fixed` or `position: sticky` (**always**, even with `z-index: auto`!) |
| **Flex / Grid child + z** | Flex or Grid item with `z-index` other than `auto` |
| **Compositor effects** | `opacity < 1`, `transform ≠ none`, `translate`, `scale`, `rotate`, `filter`, `backdrop-filter` |
| **Clipping & blending** | `clip-path`, `mask`, `mix-blend-mode ≠ normal`, `perspective` |
| **Explicit containment** | `isolation: isolate`, `contain: layout \| paint \| strict \| content`, `container-type: size \| inline-size` |
| **Pre-promotion** | `will-change` naming any property above (e.g., `will-change: transform`) |

## The #1 Bug: Ancestor Context Traps `z-index: 9999`

Consider a DOM where `.app` uses `transform` (spawning a stacking context at effective root level `0`), `.modal` sits inside `.app` with `z-index: 9999`, and `.header` is a sibling outside `.app` with `z-index: 10`:

- **Root context** compares `.app` (layer `0`) vs `.header` (layer `10`) → **`.header` wins**.
- `.modal`'s `9999` only orders it against siblings *inside* `.app`. Because `.app` as a whole paints below `.header`, `.header` covers `.modal`!

### ❌ Naive: Escalating Child `z-index` Inside a Transformed Ancestor

::code-wrapper{language="css"}
```css
.app    { transform: translateZ(0); }         /* creates stacking context at z-order 0 */
.modal  { position: fixed; z-index: 99999; }  /* trapped inside .app! */
.header { position: sticky; top: 0; z-index: 10; } /* outside .app: 10 > 0, covers .modal */
```
::

### ✅ Pro: Portal Overlays to `<body>` (or `<dialog>` Top Layer)

::code-wrapper{language="css"}
```css
/* Native <dialog>.showModal() or [popover] renders in the browser Top Layer,
   bypassing EVERY ancestor z-index, transform, and overflow: hidden cage! */
dialog::backdrop { background: rgb(0 0 0 / 0.5); }
```
::

**Why**: Rendering modals via `<dialog>` (`showModal()`) or the Popover API promotes them to the browser's **Top Layer**, completely outside the document's stacking-context tree. When portals aren't used, remove unnecessary `transform` / `opacity` on layout wrappers or elevate the ancestor wrapper's own `z-index`.

## `isolation: isolate` & Semantic `z-index` Scales

When a component uses negative `z-index: -1` for a decorative glow behind text, that `-1` can slip *behind* an ancestor's opaque background and vanish. `isolation: isolate` creates a clean stacking boundary with zero positioning or transform side effects:

::code-wrapper{language="css"}
```css
.hero-btn { position: relative; isolation: isolate; } /* seals z-index: -1 inside .hero-btn */
.hero-btn::before {
  content: "";
  position: absolute;
  inset: -4px;
  z-index: -1; /* guaranteed to paint above parent canvas, behind button label */
}
```
::

Replace magic numbers (`999`, `9999`) with a flat, documented token scale on `:root` used only at top-level layout layers:

::code-wrapper{language="css"}
```css
:root {
  --z-sticky: 100;
  --z-dropdown: 200;
  --z-overlay: 300;
  --z-modal: 400;
  --z-toast: 500;
}
```
::

## Clipping Mechanisms Compared: `overflow` vs `clip-path`

| Technique | Creates BFC / Scroll Container? | Shape Support | Clips Shadows & Outlines? |
| :--- | :--- | :--- | :--- |
| `overflow: hidden` | Yes (programmatic scroll still works!) | Box (`border-radius`) | Yes |
| `overflow: clip` | **No** (forbids all scrolling; allows `overflow-clip-margin`) | Box (`border-radius`) | Yes (expandable via `overflow-clip-margin`) |
| `clip-path: ...` | Creates **stacking context** (no BFC) | Any polygon, circle, inset, SVG path | Yes, along exact vector contour |

::code-wrapper{language="css"}
```css
.card-shell {
  overflow: clip;
  overflow-clip-margin: 4px; /* gives 2px focus outlines room without enabling scroll */
}
.angled-badge { clip-path: polygon(0 0, 100% 0, 92% 100%, 0 100%); }
```
::

## 💡 Tips & Tricks

- **Idiom**: Use `isolation: isolate` on self-contained UI widgets so internal `z-index: 1`, `2`, or `-1` layers never collide with neighboring components on the page.
- **Idiom**: Prefer native `<dialog>` + `showModal()` or HTML `popover` for modals, menus, and tooltips—the browser's **Top Layer** sits above every `z-index` on the page automatically.
- **Idiom**: Prefer `overflow: clip` over `overflow: hidden` when you purely want visual clipping; `overflow: clip` lets `position: sticky` work on ancestors along the unclipped axis (`overflow-x: clip` doesn't break vertical `sticky`!).
- **Debug**: Chrome and Edge DevTools have a **Layers** panel (and CSS `z-index` badges in Elements) that tells you the exact ancestor responsible for trapping an element's stacking context.

## ⚠️ Edge Cases & Gotchas

- **`transform` hijacks `position: fixed` too**: Any ancestor with `transform`, `filter`, `backdrop-filter`, or `perspective` becomes the containing block for `position: fixed` descendants—pinning your "viewport modal" to a small card instead of the screen!
- **Fading an ancestor changes z-order mid-animation**: Animating a parent from `opacity: 0` to `opacity: 1` spawns a temporary stacking context while `opacity < 1` and destroys it at `1`, causing children to abruptly jump behind or in front of siblings at animation end.
- **Flex & Grid items obey `z-index` without `position: relative`**: Setting `z-index: 2` on a flex child creates a stacking context immediately, even with `position: static`.
- **`overflow-x: hidden` forces `overflow-y: auto`**: Per CSS spec, pairing `visible` on one axis with `hidden` on the other computes `visible` to `auto`, breaking `position: sticky` inside. Use `overflow-x: clip` instead, which leaves `overflow-y: visible` intact!

## 🔍 Spot the Bug

Why does `.glow` completely disappear behind `.dark-section`'s solid `#111` background?

::code-wrapper{language="css"}
```css
.dark-section { background: #111; }
.cta-button   { position: relative; }
.cta-button .glow {
  position: absolute;
  inset: -6px;
  z-index: -1;
  background: hotpink;
}
```
::

<details>
<summary>Answer</summary>

`.cta-button` has `position: relative`, **without** an explicit `z-index` (`z-index: auto`), so it does **not** create a stacking context! Therefore `.glow`'s `z-index: -1` participates in the root/ancestor stacking context and paints *behind* `.dark-section`'s opaque `#111` background. Adding `isolation: isolate` (or `z-index: 0`) to `.cta-button` establishes a stacking context on the button so `z-index: -1` stops above `.dark-section` and directly behind `.cta-button`'s text.

</details>
