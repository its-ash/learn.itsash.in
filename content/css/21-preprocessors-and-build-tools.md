---
title: "21 — Preprocessors & Build Tools: Sass, PostCSS, Vite & CSS Modules"
description: "`@use` vs deprecated `@import`, compile-time vs runtime variables, PostCSS chains, CSS Modules."
section: "Advanced"
tags: ["preprocessors", "build", "tools"]
---

# 21 — Preprocessors & Build Tools: Sass, PostCSS, Vite & CSS Modules

Now that native CSS ships variables, nesting, `calc()`, and `color-mix()`, why do production apps still run CSS build pipelines? Because **author-time ergonomics** and **delivery optimization** happen at two completely different moments: bundlers like Vite and Lightning CSS hash class names into collision-free CSS Modules, lower bleeding-edge syntax to match your `browserslist`, and tree-shake dead bytes before shipping a single compressed file over the wire. A pro knows the exact boundary between **compile-time constants** (erased before the browser ever sees a byte) and **runtime CSS custom properties** (alive in the DOM cascade).

**Practice goal** · Choose the right build-time vs runtime CSS tool and avoid compile-time scoping traps.

## Quick prediction

What happens if a broken minifier or Sass expression strips the spaces around `-` inside `calc(100%-2rem)`?

::code-wrapper{language="css"}
```css
.panel-broken { inline-size: calc(100%-2rem); }
.panel-valid  { inline-size: calc(100% - 2rem); }
```
::

<details>
<summary>Check your reasoning</summary>

**`.panel-broken` becomes invalid CSS and is dropped!** Because CSS dimension units can contain hyphens (like custom `--` tokens or vendor units), the CSS tokenizer lexes `100%-2rem` without spaces as a percentage immediately followed by a negative number (`-2rem`) with no operator in between. Whitespace around `+` and `-` inside `calc()` is mandatory in the CSS spec.

</details>

## Modern Tooling Landscape — What Does What?

Each tool in a modern frontend stack operates at a distinct stage of the CSS lifecycle:

| Tool | Lifecycle Stage | Primary Job Today | When You Need It |
| :--- | :--- | :--- | :--- |
| **Native Custom Properties** | Browser Runtime | Live theming, `@media` / JS reactivity, DOM inheritance | Always — your primary token layer |
| **Lightning CSS / PostCSS** | Build Transform | Syntax lowering, `browserslist` prefixing, minification | Every production build (built into Vite) |
| **CSS Modules** (`.module.css`) | Build Bundler | Hashes `.btn` → `._btn_a8f2c_1` for file-local isolation | Component apps (React / Solid / Preact) |
| **Sass (`dart-sass`)** | Pre-CSS Compile | `@for` codegen loops, complex `@mixin` AST templates | Legacy codebases or static utility generation |

## The Compile-Time vs Runtime Variable Trap

Sass `$variables` vanish during `npm run build` — they have zero awareness of the DOM, viewport width, or dark-mode toggles.

**❌ Naive — Reassigning a Sass `$variable` inside `@media` or `[data-theme]`**:

::code-wrapper{language="css"}
```css
/* SCSS input: $accent is lexically scoped to the @media block at build time! */
/* $accent: blue; @media (width < 48rem) { $accent: red; } .btn { background: $accent; } */

/* Actual compiled CSS sent to the browser — red completely disappeared: */
.btn { background: blue; }
```
::

**✅ Pro — Runtime CSS custom properties for anything responsive or themeable**:

::code-wrapper{language="css"}
```css
:root { --accent: oklch(0.58 0.2 250); }
@media (width < 48rem) { :root { --accent: oklch(0.6 0.22 25); } }
.btn { background: var(--accent); }
```
::

**Why**: Sass evaluates variables lexically on the server during compilation without knowing the user's screen size, so `$accent` outside the `@media` block resolves to `blue` and emits zero media query rules. Native `--accent` lives inside the browser's cascade and updates dynamically on resize or theme switch.

## Modern Sass Modules: `@use` & `@forward` (Never `@import`)

Dart Sass officially deprecated `@import` (and is removing it in Dart Sass 3.0) because it dumped variables into one polluted global namespace and re-executed files on every import. If you maintain SCSS, use explicit namespaced `@use`:

::code-wrapper{language="javascript"}
```javascript
// vite.config.js — inject shared SCSS tokens cleanly using modern @use
export default {
  css: {
    transformer: 'lightningcss',
    preprocessorOptions: {
      scss: { additionalData: '@use "@/styles/tokens" as *;\n' },
    },
  },
};
```
::

## CSS Modules — Zero-Runtime Scoped Classes

CSS Modules compile standard `.module.css` files into deterministic hashed class names at build time — giving you strict component encapsulation with **zero JavaScript runtime overhead**:

::code-wrapper{language="css"}
```css
/* Card.module.css */
.card { padding: 1.25rem; border-radius: 12px; }
.card :global(.prose) { line-height: 1.65; } /* opt out of hashing for inner Markdown */
```
::

::code-wrapper{language="javascript"}
```javascript
import styles from './Card.module.css';
export const Card = ({ children }) => <article className={styles.card}>{children}</article>;
```
::

## PostCSS Pipeline Configuration

When using PostCSS (for Tailwind or custom AST plugins), plugin array order runs **top-to-bottom**:

::code-wrapper{language="javascript"}
```javascript
// postcss.config.mjs
export default {
  plugins: {
    '@tailwindcss/postcss': {},
    autoprefixer: {},
  },
};
```
::

## 💡 Tips & Tricks

- **Performance**: Switch Vite's CSS engine to **Lightning CSS** (`css: { transformer: 'lightningcss' }` + `build: { cssMinify: 'lightningcss' }`) for Rust-speed prefixing, modern `oklch()` / nesting lowering, and smaller minified bundles than PostCSS + `cssnano`.
- **Idiom**: Skip Sass entirely on greenfield projects unless you genuinely generate static class grids via loops — native CSS nesting, `@layer`, `calc()`, and `color-mix()` cover 95% of classic SCSS use cases with faster builds.
- **Clarity**: In CSS Modules, use camelCase class names (`.cardHeader`) or enable `localsConvention: 'camelCaseOnly'` in Vite so `styles.cardHeader` reads cleanly in JSX without bracket notation (`styles['card-header']`).
- **Safety**: Bridge Sass build math into CSS custom properties explicitly with `#{...}` interpolation (`--grid-cols: #{$cols};`) because Sass treats custom property values as raw unparsed strings by default.

## ⚠️ Edge Cases & Gotchas

- **Pure Tag Selectors Leak Out of CSS Modules**: CSS Modules **only** hash class (`.btn`) and ID (`#hero`) names! Writing a bare tag selector like `button { border: 0; }` inside `Modal.module.css` compiles to a **global** `button { border: 0; }` rule that hits every button in your entire app! Always anchor rules to a local class (`.modal button`).
- **Sass `rgb()` / `min()` / `max()` Collisions**: Older SCSS expressions like `max(100px, $w)` or `hsl($h, 50%, 50%)` can be hijacked by Sass's own built-in functions at compile time instead of emitting native CSS `max(20vw, 12rem)` when units match. Use capital or interpolated CSS functions or pure `.css` files for dynamic math.
- **Webpack Loader Execution Order Is Reversed**: Unlike PostCSS plugins (top-to-bottom), webpack `use: ['style-loader', 'css-loader', 'postcss-loader', 'sass-loader']` executes **right-to-left** (`sass` → `postcss` → `css` → `style`). Putting `postcss-loader` *after* `sass-loader` crashes when PostCSS chokes on uncompiled SCSS syntax.
- **Unsafe `cssnano` Optimizations**: Aggressive `cssnano` presets (`preset: 'advanced'`) rewrite `z-index` integers and merge `@keyframes` names across files, breaking stacking order across portals and micro-frontends. Always stick to `preset: 'default'` or Lightning CSS.

## 🔍 Spot the Bug

An engineer wrote `Alert.module.css` for a single React notification toast, imported it, and suddenly every `<h2>` heading across the entire marketing website shrunk to `0.875rem`. Why?

::code-wrapper{language="css"}
```css
/* Alert.module.css */
.alert {
  padding: 0.75rem 1rem;
  border-radius: 8px;
}
h2 {
  font-size: 0.875rem;
  margin: 0;
}
```
::

<details>
<summary>Answer</summary>

CSS Modules only hash **class and ID selectors** (`.alert` becomes `._alert_19x2a_1`), leaving bare element selectors like `h2` **100% global** in the bundled stylesheet! As soon as `Alert.module.css` is imported anywhere in the bundle, `h2 { font-size: 0.875rem; }` applies to every `<h2>` on the page. Fix: use a local class (`.title`) or nest/qualify it under a local class (`.alert h2 { ... }`) so the hashed parent class scopes the rule.

</details>
