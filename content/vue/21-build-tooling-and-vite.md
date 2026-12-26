---
title: "21 — Build Tooling & Vite"
description: "HMR internals, plugin pipeline, env variables, CSS scoped/modules/preprocessors, production build optimization."
section: "Advanced"
tags: ["build", "tooling", "vite"]
---

# 21 — Build Tooling & Vite

Vite splits your workflow into two distinct engines: in **development**, it skips bundling entirely and serves `.vue` and `.ts` files on demand as native browser ES modules for instant cold starts and surgical Hot Module Replacement (HMR). In **production**, it compiles, tree-shakes, and splits your entire dependency graph into hashed static chunks (powered by Rollup, or Rolldown + Oxc in Vite 8+). Understanding how Vite transforms SFC blocks, inlines `VITE_*` constants at compile time, and scopes CSS prevents "works on localhost, breaks in prod" surprises.

**Practice goal** · Distinguish a missing environment flag from the string false.

## Quick prediction

What happens in this Vue example?

::code-wrapper{language="typescript"}
```typescript
console.log(import.meta.env.VITE_PUBLIC_FLAG === 'true')
```
::

<details>
<summary>Check your reasoning</summary>

Every `.env` value is parsed as a **string** (or `undefined` if unset). Writing `if (import.meta.env.VITE_PUBLIC_FLAG)` is a classic bug because the string `"false"` is truthy in JavaScript—strict equality `=== 'true'` is the right check.

</details>

## Vue SFC HMR — Surgical Block Updates

When you save a `.vue` file in dev mode, `@vitejs/plugin-vue` compares which SFC block changed and broadcasts the narrowest possible WebSocket update:

| Changed Block | What Vite Replaces in Browser | Component Reactive State |
|---|---|---|
| `<style scoped>` | Hot-swaps the `<style>` tag only (zero JS execution) | Preserved |
| `<template>` | Replaces the compiled `render()` function and re-renders | Preserved (`ref` values survive!) |
| `<script setup>` | Reloads and re-mounts the component instance | Reset to initial values |

For custom vanilla stores or timers outside `.vue` files, clean up side effects via `import.meta.hot` (Vite strips `if (import.meta.hot)` blocks completely from production builds):

::code-wrapper{language="typescript" filename="poller.ts"}
```typescript
const timer = setInterval(syncClock, 1000)

if (import.meta.hot) {
  import.meta.hot.dispose(() => clearInterval(timer)) // prevents duplicate intervals on save
  import.meta.hot.accept()
}
```
::

## Vite Plugin Pipeline & Alias Configuration

`@vitejs/plugin-vue` splits a single `.vue` file into virtual submodules (`Comp.vue?vue&type=template`, `Comp.vue?vue&type=style`) so CSS preprocessors and TypeScript transforms can process each block natively:

::code-wrapper{language="typescript" filename="vite.config.ts"}
```typescript
import { fileURLToPath, URL } from 'node:url'
import { defineConfig } from 'vite'
import vue from '@vitejs/plugin-vue'
import vueDevTools from 'vite-plugin-vue-devtools'

export default defineConfig({
  plugins: [vue(), vueDevTools()],
  resolve: {
    alias: { '@': fileURLToPath(new URL('./src', import.meta.url)) },
  },
  server: {
    proxy: { '/api': { target: 'http://localhost:8080', changeOrigin: true } },
  },
})
```
::

## Environment Variables — Prefix & String Traps

Vite loads `.env` → `.env.local` → `.env.[mode]` → `.env.[mode].local` (later files override earlier ones), and **statically replaces** `import.meta.env.VITE_*` references with literal strings at build time.

❌ **Naive `.env` usage (unprefixed key is `undefined` + boolean coercion bug)**:

::code-wrapper{language="typescript"}
```typescript
// .env has: API_SECRET=xyz  and  VITE_ENABLE_BETA=false
const secret = import.meta.env.API_SECRET       // ❌ undefined (not prefixed with VITE_)
if (import.meta.env.VITE_ENABLE_BETA) runBeta() // ❌ runs anyway! "false" is truthy!
```
::

✅ **Pro fix — `VITE_` for public values only + explicit string parsing**:

::code-wrapper{language="typescript" filename="env.ts"}
```typescript
export const API_URL = import.meta.env.VITE_API_URL ?? 'https://api.example.com'
export const ENABLE_BETA = import.meta.env.VITE_ENABLE_BETA === 'true'
```
::

Never prefix real secrets (`VITE_STRIPE_SECRET_KEY`) just to make them accessible—every `VITE_*` value is hardcoded directly into your public JavaScript bundle for anyone to read in DevTools!

## Scoped CSS, `:deep()`, & Reactive `v-bind()`

| CSS Mechanism | Syntax | Runtime Cost & Mechanism |
|---|---|---|
| Scoped CSS | `<style scoped>` | **Zero runtime cost**: build rewrites `.btn` → `.btn[data-v-7ba5bd90]` |
| Deep Piercing | `:deep(.child-input)` | **Zero runtime cost**: compiles to `[data-v-7ba5bd90] .child-input` |
| CSS Modules | `<style module>` | **Zero runtime cost**: hashes class names into `$style.btn` object |
| Reactive CSS | `color: v-bind(accent)` | **Small runtime cost**: binds inline `--7ba5bd90-accent` CSS variable on root |

::code-wrapper{language="html" filename="ThemedBadge.vue"}
```html
<script setup lang="ts">
const { accent = '#42b883' } = defineProps<{ accent?: string }>()
</script>
<template>
  <span class="badge"><slot /></span>
</template>
<style scoped>
.badge { border: 1px solid v-bind(accent); }
.badge :deep(svg) { fill: currentColor; }
</style>
```
::

## Production Build Optimization

Keep source maps hidden from public browsers (upload `.map` files privately to Sentry) and split heavy core frameworks from fast-changing feature code:

::code-wrapper{language="typescript" filename="vite.build.ts"}
```typescript
export default defineConfig({
  build: {
    target: 'es2022',
    sourcemap: 'hidden', // generates .map files without appending //# sourceMappingURL
    rollupOptions: {     // note: use rolldownOptions on Vite 8+
      output: {
        manualChunks: { 'vue-vendor': ['vue', 'vue-router', 'pinia'] },
      },
    },
  },
})
```
::

## 💡 Tips & Tricks

- **Safety (CI Typechecking)**: `vite build` transpiles TypeScript without checking types for speed—always run `vue-tsc --noEmit` before `vite build` in CI so broken props or emits fail the build.
- **Performance (Avoid Barrel Files)**: Import utilities directly (`import { format } from '@/utils/date'`) instead of giant `index.ts` barrels (`import { format } from '@/utils'`)—barrels force Vite's dev server to fetch and parse hundreds of unused modules on cold start.
- **Idiom (`import.meta.glob`)**: Load plugin directories or markdown routes declaratively with `const pages = import.meta.glob('./views/*.vue')` instead of hand-maintaining giant switch statements.
- **Monorepo**: Add `resolve: { dedupe: ['vue'] }` in workspaces or linked packages so two copies of the Vue runtime never load simultaneously (which silently breaks `inject()`, `ref()`, and `instanceof` checks).

## ⚠️ Edge Cases & Gotchas

- **Gotcha (Dynamic `import.meta.env[key]`)**: Because Vite replaces `import.meta.env.VITE_FOO` via static AST substitution at build time, dynamic bracket lookups like `const k = 'VITE_FOO'; import.meta.env[k]` evaluate to `undefined` in production builds!
- **Gotcha (`loadEnv` Empty Prefix Leak)**: Calling `loadEnv(mode, process.cwd(), '')` in `vite.config.ts` and passing the result into `define` dumps **every** host OS environment variable (including CI cloud credentials and SSH paths) into your client bundle. Always keep the `'VITE_'` prefix filter.
- **Gotcha (Child Root Class Bleed in `<style scoped>`)**: A child component's root element receives **both** its own `data-v-child` attribute and the parent's `data-v-parent` attribute, meaning parent `.card` rules can accidentally style the child's outer wrapper!
- **Gotcha (`v-bind()` in CSS on 60fps Animations)**: Updating a ref bound via CSS `v-bind(mouseX + 'px')` triggers inline style mutations through Vue's reactivity flush on every frame. Update `el.style.setProperty('--x', ...)` directly in `requestAnimationFrame` for high-frequency pointer motion.
- **Gotcha (Stale Chunk 404s on Deploy)**: When you deploy a new build with fresh `[hash].js` filenames, users with an open tab clicking a lazy route will `404` on the old deleted chunk hash. Handle `vite:preloadError` on `window` to trigger a clean `window.location.reload()`.

## 🔍 Spot the Bug

This helper works in Node tests when `process.env` is mocked, why does `getEnv('VITE_API_URL')` return `undefined` in a production Vite bundle even though `VITE_API_URL` is set in `.env.production`?

::code-wrapper{language="typescript" filename="config.ts"}
```typescript
export function getEnv(name: string): string | undefined {
  return import.meta.env[name]
}

export const apiUrl = getEnv('VITE_API_URL')
```
::

<details>
<summary>Answer</summary>

In production builds, Vite statically replaces **exact property accesses** like `import.meta.env.VITE_API_URL` with string literals (`"https://api.myapp.com"`) so unused env variables can be tree-shaken. Dynamic computed indexing (`import.meta.env[name]`) prevents static replacement, returning `undefined` when bundled.

Read the full static property path directly:

::code-wrapper{language="typescript"}
```typescript
export const apiUrl = import.meta.env.VITE_API_URL
```
::

</details>
