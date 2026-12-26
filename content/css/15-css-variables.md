---
title: "15 — CSS Variables: Custom Properties as the Theming Engine"
description: "Cascade/inheritance, invalid-value semantics, runtime theming, JS `setProperty` bridge."
section: "Advanced"
tags: ["css", "variables"]
---

# 15 — CSS Variables: Custom Properties as the Theming Engine

CSS custom properties (`--*`) look like Sass `$variables` on the surface, yet they work nothing alike: Sass variables vanish at build time, whereas CSS custom properties live **inside the browser's live DOM cascade**—inheriting down subtrees, switching automatically inside `@media` or `[data-theme]`, and responding in a single frame to JavaScript `setProperty()` updates. Under the hood, unregistered `--*` tokens store raw token streams without knowing whether they will eventually feed `color`, `padding`, or `calc()`, deferring type validation until **computed-value time** on each consuming property. Understanding that deferred resolution—and how `@property` upgrades tokens with real types—unlocks bulletproof design-system theming.

**Practice goal** · Handle both a missing token and an invalid length token.

## Quick prediction

What text color does `<p>` render with when its parent `<body>` has `color: navy`?

::code-wrapper{language="css"}
```css
p { --ink: 12px; color: var(--ink, crimson); }
```
::

<details>
<summary>Check your reasoning</summary>

**`navy` (inherited from `<body>`)—NOT `crimson`!** Because `--ink` *is* defined (`12px`), `var(--ink, crimson)` discards the `crimson` fallback and substitutes `color: 12px`. Only then does the engine realize `12px` is illegal for `color`, making the declaration **Invalid at Computed-Value Time (IACVT)**—which resets `color` to `unset` (`inherit` for inherited properties like `color`, `initial` for non-inherited ones like `padding`).

</details>

## Three-Tier Design Token Architecture & Scoped Overrides

Production design systems layer custom properties into three tiers so swapping a theme or overriding one card variant never touches component rules:

1. **Primitive palette** (`--blue-600`): Raw `oklch()` / `px` scale values—never referenced directly inside components.
2. **Semantic tokens** (`--c-surface`, `--c-accent`): Intent-based aliases that flip automatically via `light-dark()` or `[data-theme="dark"]`.
3. **Component tokens** (`--btn-bg`): Scoped hooks defaulting to semantic tokens (`var(--_bg, var(--c-accent))`).

::code-wrapper{language="css"}
```css
:root {
  color-scheme: light dark; /* unlocks native light-dark() + themed scrollbars & form controls */
  --c-canvas: light-dark(oklch(0.985 0.003 250), oklch(0.16 0.01 250));
  --c-surface: light-dark(oklch(1 0 0), oklch(0.21 0.012 250));
  --c-ink: light-dark(oklch(0.2 0.01 250), oklch(0.94 0.005 250));
}
[data-theme="light"] { color-scheme: light; } /* 1-line manual toggle override! */
[data-theme="dark"]  { color-scheme: dark; }
```
::

Setting `color-scheme: light` or `dark` on `[data-theme]` flips **every `light-dark()` token across the entire app** without duplicating a second `:root` block of dark variables!

## The Invalid-at-Computed-Value-Time (IACVT) Trap

Unlike standard CSS cascade fallbacks (where `color: red; color: 12px;` discards `12px` at parse time and keeps `red`), the browser **cannot know at parse time** that `color: var(--ink)` will fail! By the time `var(--ink)` substitutes at computed-value time, earlier `color: red` rules in the cascade have **already been discarded**.

### ❌ Naive: Expecting Parse-Time Cascade Fallback or Unitless Lengths

::code-wrapper{language="css"}
```css
:root { --space: 16; } /* unitless number */
.box {
  padding: 1rem;
  padding: var(--space, 24px); /* ❌ substitutes padding: 16 -> IACVT -> padding resets to 0px! */
}
```
::

### ✅ Pro: Explicit Units (or `calc(var(--n) * 1px)`) + Typed `@property`

::code-wrapper{language="css"}
```css
@property --space {
  syntax: "<length>";
  inherits: true;
  initial-value: 16px;
}
:root { --space: 16; } /* rejected AT PARSE TIME because "16" violates <length>; keeps 16px! */
.box  { padding: var(--space); }
```
::

**Why**: Registering a token with `@property` teaches the CSS parser its exact grammar (`<length>`, `<color>`, `<number>`, `<angle>`). Invalid assignments like `--space: 16` are rejected early instead of poisoning downstream properties into `0px`, **and** typed variables become smoothly animatable inside `@keyframes` and `transition` (e.g., animating a gradient's `--angle` or `--stop-color`)!

## The Inheritance Performance Trap on `:root` & `*`

Custom properties inherit down the entire DOM tree by default. Two patterns silently cause expensive style recalculations:

1. **Mutating `:root` on `pointermove` / `scroll`**: Setting `document.documentElement.style.setProperty('--mouse-x', ...)` at 120Hz invalidates inherited styles across **all 3,000+ DOM nodes** on the page! Scope rapidly changing JS coordinates strictly to the lowest leaf element (`card.style.setProperty('--x', ...)`), and register non-inheriting dynamic properties with `inherits: false`.
2. **Inheritance Breaking Component Defaults**: If `.parent` sets `--card-bg: navy`, an inner nested `.card` expecting its own fallback `var(--card-bg, white)` inherits `navy` from `.parent` unless `.card` resets `--card-bg: initial` (or uses `@property` with `inherits: false`).

::code-wrapper{language="javascript"}
```javascript
// Scope pointer-tracking variables to the target card—NEVER documentElement!
card.addEventListener("pointermove", (e) => {
  const rect = e.currentTarget.getBoundingClientRect();
  e.currentTarget.style.setProperty("--spot-x", `${e.clientX - rect.left}px`);
  e.currentTarget.style.setProperty("--spot-y", `${e.clientY - rect.top}px`);
});
```
::

::code-wrapper{language="css"}
```css
@property --spot-x { syntax: "<length>"; inherits: false; initial-value: 0px; }
@property --spot-y { syntax: "<length>"; inherits: false; initial-value: 0px; }
```
::

## Responsive Tokens Inside `@media`

You **cannot** use `var()` inside `@media` query conditions (`@media (width >= var(--bp-md))` is invalid because `:root` styles depend on `@media`, which would create a circular dependency!). Flip the mental model: redefine the **tokens** inside `@media`, and every component automatically adapts without component-level media queries.

::code-wrapper{language="css"}
```css
:root { --grid-cols: 1; --gutter: 1rem; }
@media (width >= 48rem) { :root { --grid-cols: 3; --gutter: 1.5rem; } }

.dashboard { display: grid; grid-template-columns: repeat(var(--grid-cols), minmax(0, 1fr)); gap: var(--gutter); }
```
::

## 💡 Tips & Tricks

- **Idiom**: Combine `:root { color-scheme: light dark; }` with `light-dark(lightVal, darkVal)` so OS preference AND manual `[data-theme="dark"] { color-scheme: dark; }` switches share a single non-duplicated token list.
- **Idiom**: Prefix private component-internal variables with an underscore (`--_pad: var(--btn-pad, 0.75rem)`) to signal public theming tokens (`--btn-pad`) vs local implementation math (`--_pad`).
- **Idiom**: Use the **space-toggle** or `@container style(--variant: danger)` query when one semantic token controls multiple distinct CSS properties on a component variant.
- **Performance**: Always set `inherits: false` inside `@property` for per-element animation or pointer variables (`--spot-x`, `--spin-angle`) so updates don't walk the descendant DOM subtree.

## ⚠️ Edge Cases & Gotchas

- **`url(var(--path))` is a syntax error**: In the CSS tokenizer, legacy unquoted `url(...)` parses as a single raw `url-token` rather than a function call, so `url(var(--img))` fails! Store the entire `url("/bg.avif")` inside the variable (`--bg-img: url("/bg.avif"); background-image: var(--bg-img);`).
- **`--foo: initial` makes `--foo` guaranteed-invalid (unset!)**: Setting `--brand: initial` resets the variable to the empty guaranteed-invalid state, which triggers `var(--brand, fallback)` fallbacks on children (useful for resetting leaked inherited variables!).
- **Cyclic references reset BOTH variables to guaranteed-invalid**: Writing `--a: var(--b); --b: var(--a);` detects the cycle at computed-value time and marks both unset.
- **Custom properties are strictly case-sensitive**: Unlike standard CSS properties (`COLOR` === `color`), `--Brand` and `--brand` are two completely separate variables!
- **One bad `var()` kills an entire shorthand**: In `border: 1px solid var(--missing-without-fallback)`, if `--missing-without-fallback` is unset, the entire `border` shorthand becomes IACVT—wiping out `1px` and `solid` too.

## 🔍 Spot the Bug

Why does `.card` render with **zero border at all** instead of falling back to the `2px solid black` declaration right above it?

::code-wrapper{language="css"}
```css
.card {
  border: 2px solid black;
  border: 2px solid var(--accent-border); /* --accent-border is never defined anywhere */
}
```
::

<details>
<summary>Answer</summary>

Cascade resolution happens **before** custom-property substitution! At parse time, `border: 2px solid var(--accent-border)` is syntactically valid, so the cascade **throws away** the earlier `border: 2px solid black`. Later, at computed-value time, `--accent-border` resolves as undefined with no fallback, making the entire `border` declaration **Invalid at Computed-Value Time (IACVT)**—which resets `border` to its initial value (`none`), **not** the discarded `2px solid black` rule! Fix it by putting the fallback inside `var()`: `border: 2px solid var(--accent-border, black);`.

</details>
