---
title: "01 — Introduction & Setup"
description: "Proxy reactivity internals, `createApp` isolation, SFC compilation pipeline, multi-instance mounting."
section: "Foundations"
tags: ["introduction", "setup"]
---

# 01 — Introduction & Setup

When you mount a Vue 3 application, you are wiring together two systems: an ES6 `Proxy` reactivity engine that intercepts state reads and writes, and a compiled Single-File Component (`.vue`) render pipeline that patches only the exact DOM nodes affected. Unlike older frameworks that relied on a single global runtime, Vue 3 isolates every `createApp()` instance so plugins, directives, and state never leak across apps or tests. Mastering how an app boots, compiles, and mounts prevents hard-to-trace startup bugs before your codebase grows.

**Practice goal** · Unmount the application cleanly by preserving the original `App` instance rather than the root component return value.

## Quick prediction

What does `mount('#app')` actually return in this one-liner?

::code-wrapper{language="typescript"}
```typescript
const result = createApp(App).mount('#app')
```
::

<details>
<summary>Check your reasoning</summary>

`mount()` returns the **root component instance** (`ComponentPublicInstance`), **not** the `App` instance! If you chain `createApp(App).mount('#app')`, you lose the `app` reference and cannot call `app.unmount()` later. Always store `const app = createApp(App)` first, then call `app.mount('#app')`.

</details>

## Vue 3 Reactivity Under the Hood: ES6 `Proxy`

Vue 2 walked objects once at initialization with `Object.defineProperty`, which meant adding new keys (`obj.newKey = 1`), deleting keys (`delete obj.key`), or setting array indices (`arr[5] = 'x'`) silently failed to update the UI.

Vue 3 wraps objects in an ES6 `Proxy` instead. Every property read, write, array mutation, and `delete` goes through traps at runtime with zero property-walking overhead upfront:

::code-wrapper{language="javascript" filename="reactivity-proxy.js"}
```javascript
const handler = {
  get(target, key, receiver) {
    track(target, key) // record active effect reading this key
    return Reflect.get(target, key, receiver)
  },
  set(target, key, value, receiver) {
    const ok = Reflect.set(target, key, value, receiver)
    trigger(target, key) // re-run effects subscribed to this key
    return ok
  },
}
```
::

Because `Proxy` guards the object container itself rather than pre-existing keys, dynamic operations are reactive out of the box:

::code-wrapper{language="javascript"}
```javascript
const state = new Proxy({ items: [] }, handler)
state.newProp = 'hello' // ✅ intercepted by set()
state.items[3] = 'x'    // ✅ index write triggers updates
```
::

## Application Bootstrap & `createApp` Isolation

Every call to `createApp(RootComponent)` creates a completely isolated application context. Plugins (`app.use()`), dependency injection (`app.provide()`), directives (`app.directive()`), and error handlers (`app.config.errorHandler`) belong strictly to that instance.

::code-wrapper{language="typescript" filename="src/main.ts"}
```typescript
import { createApp } from 'vue'
import { createPinia } from 'pinia'
import AppRoot from './App.vue'

export function mountApp(selector = '#app') {
  const app = createApp(AppRoot)
  app.config.errorHandler = (err, _vm, info) => reportError(err, info)
  app.use(createPinia())
  app.provide('apiBase', import.meta.env.VITE_API_BASE ?? '/api')
  app.mount(selector)
  return app // keep App reference so caller can call app.unmount()
}
```
::

You can safely mount two independent Vue widgets onto a server-rendered page (`mountApp('#header')` and `mountApp('#sidebar')`) with zero shared globals.

### Configure Before Mounting

**❌ Naive — Configuring `app` after `.mount()`:**

::code-wrapper{language="typescript"}
```typescript
const app = createApp(App)
app.mount('#app')
app.use(createPinia()) // ❌ too late — root tree already rendered without Pinia!
```
::

**✅ Pro Fix — Register all plugins, providers, and config before `.mount()`:**

::code-wrapper{language="typescript"}
```typescript
const app = createApp(App)
app.use(createPinia())
app.provide('featureFlags', { betaNav: true })
app.mount('#app') // ✅ every component sees plugins and providers on initial setup
```
::

**Why:** `app.mount()` synchronously runs `setup()` and initial rendering for the component tree. Anything registered after `mount()` is invisible to already-created components, causing "broken on first load, works after route change" bugs.

## Single-File Component (SFC) Compilation Pipeline

A `.vue` file is never shipped raw to the browser in a Vite build. `@vitejs/plugin-vue` compiles the three blocks ahead of time so the browser skips template parsing completely:

| SFC Block | What the Vite Compiler Produces | Runtime Cost |
|---|---|---|
| `<script setup lang="ts">` | `setup()` function; top-level bindings automatically exposed to template | Zero extra wrapper overhead |
| `<template>` | Optimized `render(_ctx)` function with hoisted static nodes and `PatchFlags` | Fast targeted DOM patching |
| `<style scoped>` | Adds `data-v-<hash>` attributes to elements and rewrites CSS selectors at build time | Zero runtime CSS-in-JS cost |

Here is a clean, idiomatic Vue 3.5+ Single-File Component using reactive props destructuring:

::code-wrapper{language="html" filename="Greeting.vue"}
```html
<script setup lang="ts">
import { ref, computed } from 'vue'

const { name, enthusiasm = 1 } = defineProps<{ name: string; enthusiasm?: number }>()
const clicks = ref(0)
const bangs = computed(() => '!'.repeat(enthusiasm + clicks.value))
</script>

<template>
  <button class="greeting" @click="clicks++">Hello, {{ name }}{{ bangs }}</button>
</template>

<style scoped>
.greeting { color: #42b883; }
</style>
```
::

## No-Build CDN Mode vs Bundler Imports

Vue can progressively enhance static HTML without Vite using the global or ESM CDN build. Notice that `mount('#app')` replaces `#app`'s *inner HTML*, not the `#app` element itself:

::code-wrapper{language="html" filename="index.html"}
```html
<div id="app"><button @click="count++">Count: {{ count }}</button></div>
<script type="module">
  import { createApp, ref } from 'https://unpkg.com/vue@3/dist/vue.esm-browser.prod.js'
  createApp({
    setup() {
      const count = ref(0)
      return { count } // raw setup() must explicitly return template bindings
    },
  }).mount('#app')
</script>
```
::

**❌ Naive — Pasting global CDN syntax into a Vite project:**

::code-wrapper{language="javascript"}
```javascript
const { ref } = Vue // ❌ ReferenceError: Vue is not defined in ES module builds
```
::

**✅ Pro Fix — Use named ES module imports:**

::code-wrapper{language="typescript"}
```typescript
import { ref } from 'vue' // ✅ tree-shakeable ESM import
```
::

**Why:** The npm `vue` package exports pure ES modules without polluting `window.Vue`, allowing Vite/Rollup to tree-shake unused Vue features out of your production bundle.

## Vite Configuration Essentials

In a Vite + TypeScript setup, `@vitejs/plugin-vue` compiles `.vue` files while the `@` path alias keeps imports clean across `src/components`, `src/composables`, and `src/stores`:

::code-wrapper{language="typescript" filename="vite.config.ts"}
```typescript
import { defineConfig } from 'vite'
import vue from '@vitejs/plugin-vue'
import { fileURLToPath, URL } from 'node:url'

export default defineConfig({
  plugins: [vue()],
  resolve: {
    alias: { '@': fileURLToPath(new URL('./src', import.meta.url)) },
  },
})
```
::

## 💡 Tips & Tricks

- **Performance**: Enable Vue's built-in component timing marks in development to inspect `init`, `render`, and `patch` durations directly inside the Chrome DevTools Performance timeline:

::code-wrapper{language="typescript"}
```typescript
app.config.performance = import.meta.env.DEV
```
::

- **Idiom**: Prefer `app.provide(key, value)` + `inject(key)` or dedicated composables (`useFormatDate()`) over `app.config.globalProperties.$formatDate`. Composables tree-shake cleanly and preserve full TypeScript inference without magic globals.
- **Operations**: Scaffold new projects non-interactively in CI or scripts with flags:

::code-wrapper{language="bash"}
```bash
npm create vue@latest my-app -- --ts --router --pinia --vitest
```
::

- **Debug**: Reproduce bugs in seconds on `https://play.vuejs.org` — it compiles SFCs in the browser, lets you inspect the exact compiled JS render function tab, and encodes the snippet into a shareable URL hash.

## ⚠️ Edge Cases & Gotchas

- **Performance (`toRaw` escape hatch)**: Passing a `reactive()` object directly to heavy third-party libraries (Chart.js, Three.js, Mapbox) triggers thousands of accidental Proxy `get` traps. Unwrap with `toRaw(state)` when handing data to non-Vue imperative engines:

::code-wrapper{language="typescript"}
```typescript
import { reactive, toRaw } from 'vue'
const chartData = reactive({ points: [10, 20, 30] })
externalChart.setData(toRaw(chartData)) // bypasses Proxy tracking
```
::

- **Gotcha (Multi-root fragments & `$attrs`)**: Vue 3 components allow multiple root elements (fragments), such as `<header /><main /><footer />`. When a component has multiple roots, Vue cannot guess which element should receive parent `class` or `data-*` attributes — bind `v-bind="$attrs"` explicitly on the target element or Vue emits a runtime warning.
- **Gotcha (Plain object key coercion vs `Map`)**: `reactive({})` coerces keys to strings just like plain JS objects, whereas `reactive(new Map())` natively tracks non-string keys (objects, numbers, DOM elements) reactively.
- **Safety (Options API `data()` shared reference)**: Whenever maintaining legacy Options API components, `data()` must create and return a **fresh** object literal inside the function body — returning an external module-scoped variable shares state across every mounted instance.

## 🔍 Spot the Bug

A developer reports: *"Clicking one Accordion card expands and collapses every Accordion card on the page simultaneously!"*

::code-wrapper{language="html" filename="AccordionCard.vue"}
```html
<script lang="ts">
const initialState = { expanded: false }

export default {
  data() {
    return initialState
  },
}
</script>

<template>
  <button @click="expanded = !expanded">{{ expanded ? 'Open' : 'Closed' }}</button>
</template>
```
::

<details>
<summary>Answer</summary>

`initialState` is allocated **once** at module evaluation time. Every `<AccordionCard>` instance calls `data()` and receives a Proxy wrapping that exact same underlying `initialState` object in memory, so toggling `expanded` on one card mutates all of them.

**Fix** — return a fresh object inside `data()`, or better yet, use `<script setup>` where each component setup invocation creates an isolated `ref(false)`:

::code-wrapper{language="html" filename="AccordionCard.vue"}
```html
<script setup lang="ts">
import { ref } from 'vue'
const expanded = ref(false) // fresh ref per component instance
</script>

<template>
  <button @click="expanded = !expanded">{{ expanded ? 'Open' : 'Closed' }}</button>
</template>
```
::

</details>
