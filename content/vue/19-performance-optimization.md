---
title: "19 — Performance Optimization"
description: "Patch flag compiler hints, `v-memo` for large lists, `shallowRef` for big data, `v-once`, manual chunk splitting."
section: "Advanced"
tags: ["performance", "optimization"]
---

# 19 — Performance Optimization

Vue 3 is fast out of the box because its template compiler analyzes static vs dynamic bindings at build time, stamping every virtual node with bitmask hints so the runtime skips static subtrees. Performance bottlenecks in real Vue apps rarely come from the Virtual DOM diff itself—they come from **over-proxying** (wrapping 20,000 immutable API rows in deep `Proxy` traps) and **over-recreating VNodes** when one tiny field changes in a massive list. A pro fixes slow renders by cutting reactive proxy depth with `shallowRef` and short-circuiting list subtrees with `v-memo` or virtualization.

**Practice goal** · Update one row in a shallow collection and trigger a render.

## Quick prediction

What happens in this Vue example?

::code-wrapper{language="typescript"}
```typescript
const rows = shallowRef([{ id: 1 }]); rows.value[0].id++
```
::

<details>
<summary>Check your reasoning</summary>

Nothing re-renders. `shallowRef` only tracks `.value` reassignment—nested objects are plain unproxied JS objects. Replace the array (`rows.value = [...]`) or call `triggerRef(rows)` to notify subscribers.

</details>

## Compiler Patch Flags — Build-Time Diff Hints

When `@vitejs/plugin-vue` compiles an SFC `<template>`, it hoists static HTML nodes outside the render function and tags dynamic VNodes with bitmask **PatchFlags**:

| PatchFlag | Value | What the Runtime Diffs |
|---|---|---|
| `TEXT` | `1` | Text content only (`{{ msg }}`) — skips all attributes |
| `CLASS` / `STYLE` | `2` / `4` | Only `:class` or `:style` bindings |
| `PROPS` | `8` | Only the explicit dynamic prop names recorded by the compiler |
| `FULL_PROPS` | `16` | Dynamic key (`v-bind="obj"`) — falls back to full prop diff |
| `HOISTED` | `-1` | Static subtree hoisted once at module load — zero diff cost |

::code-wrapper{language="html"}
```html
<!-- Compiler tags this VNode with PatchFlag 3 (TEXT | CLASS): -->
<div :class="{ active: isActive }" data-role="badge">{{ count }}</div>
```
::

Avoid spreading `v-bind="dynamicAttrs"` onto hot-path list items unless needed—it forces `FULL_PROPS` (`16`) and disables targeted prop fast-paths.

## `v-memo` — Subtree Memoization for Large Lists

In a 10,000-row list, mutating one row's selection state re-runs the parent's `v-for` loop and allocates 10,000 fresh VNodes unless you guard each row with `v-memo`.

❌ **Naive `v-for` (selecting 1 row recreates all 10,000 row VNodes)**:

::code-wrapper{language="html"}
```html
<div v-for="item in items" :key="item.id" :class="{ selected: item.id === selectedId }">
  {{ item.name }} — {{ item.status }}
</div>
```
::

✅ **Pro fix — cache VNodes until exact dependencies change**:

::code-wrapper{language="html" filename="FastList.vue"}
```html
<div
  v-for="item in items"
  :key="item.id"
  v-memo="[item.status, item.id === selectedId]"
  :class="{ selected: item.id === selectedId }"
>
  {{ item.name }} — {{ item.status }}
</div>
```
::

When `selectedId` changes from `4` to `5`, `item.id === selectedId` flips for only **two** rows (`4` and `5`). Vue reuses the cached VNodes for the other 9,998 rows with zero subtree diffing.

❌ **Trap — unstable `v-memo` dependencies**:

::code-wrapper{language="html"}
```html
<!-- ❌ updatedAt changes on every tick → memo cache misses 100% of the time -->
<div v-for="item in items" :key="item.id" v-memo="[item.updatedAt]">{{ item.name }}</div>
```
::

Comparing `v-memo` dependency arrays adds CPU overhead if dependencies change on every render. Only memoize against stable primitives or booleans.

## `shallowRef` — Big Data Without Deep Proxy Tax

`ref()` wraps arrays and nested objects recursively in `reactive()` ES6 Proxies (`O(N × depth)` memory and initialization overhead). For large read-heavy datasets—chart points, GeoJSON maps, 10,000-row API payloads—use `shallowRef()`.

❌ **Naive deep `ref` on 20,000 API records**:

::code-wrapper{language="typescript"}
```typescript
const dataset = ref(await fetch20kRows()) // ❌ allocates 20,000+ nested Proxy wrappers
```
::

✅ **Pro fix — `shallowRef` with immutable replacement or `triggerRef`**:

::code-wrapper{language="typescript" filename="shallowDataset.ts"}
```typescript
import { shallowRef, triggerRef } from 'vue'

const dataset = shallowRef<Row[]>(await fetch20kRows()) // O(1) — zero nested Proxies

// Pattern A: immutable replacement triggers render automatically
dataset.value = dataset.value.filter(r => r.active)

// Pattern B: in-place mutation requires manual triggerRef()
dataset.value[0].active = false
triggerRef(dataset)
```
::

## `v-once` — Render Once, Freeze Forever

`v-once` tells Vue to render an element or component on initial mount and treat it as a static hoisted node on every future update—ignoring all reactive changes inside it.

::code-wrapper{language="html" filename="StaticTerms.vue"}
```html
<article v-once class="prose" v-html="compiledLegalHtml" />
```
::

Use `v-once` only for genuinely immutable content (rendered changelogs, SVG icon sprites, static footers). Never slap `v-once` onto dynamic UI to "fix" slowness—it silently freezes stale data.

## Code Splitting & Runtime Profiling

Split heavy route views with dynamic `import()` and group stable framework dependencies into cacheable chunks in `vite.config.ts`:

::code-wrapper{language="typescript" filename="router.ts"}
```typescript
const routes = [
  { path: '/', component: () => import('@/views/HomeView.vue') },
  { path: '/analytics', component: () => import('@/views/HeavyChartsView.vue') },
]
```
::

Enable Vue's component-level User Timing marks in development before chasing micro-optimizations:

::code-wrapper{language="typescript" filename="main.ts"}
```typescript
const app = createApp(App)
if (import.meta.env.DEV) app.config.performance = true // emits Marks to Chrome DevTools Timeline
app.mount('#app')
```
::

## 💡 Tips & Tricks

- **Performance**: Virtualize lists exceeding ~500 complex DOM rows with `@tanstack/vue-virtual` or `vue-virtual-scroller`—even `v-memo` cannot save the browser layout engine from painting 50,000 real DOM nodes at once.
- **Performance**: Replace `watch(bigState, cb, { deep: true })` (which walks every nested key on every trigger in `O(N)`) with targeted getter watchers like `watch(() => bigState.filter.query, cb)`.
- **Idiom**: Prefer `v-show` (toggles `display: none`) for tabs or popovers toggled dozens of times per minute; prefer `v-if` (destroys/mounts VNodes) for heavy modals that stay closed 95% of the session.
- **Vapor Mode (Vue 3.6+)**: For extreme low-overhead widgets, `<script setup vapor>` compiles templates straight to fine-grained DOM operations without allocating Virtual DOM nodes at all.
- **Caching**: Wrap pure derived filters and sorts in `computed()` rather than template method calls (`{{ formatRows(rows) }}`), which re-run whenever any unrelated ref in the component updates.

## ⚠️ Edge Cases & Gotchas

- **Gotcha (`shallowRef` + `v-model`)**: Binding `v-model="shallowForm.name"` mutates `.name` in place without reassigning `shallowForm.value`, leaving dependent `computed` properties and sibling views completely out of sync. Use standard `ref()` for interactive forms.
- **Gotcha (Index Keys)**: Using `:key="index"` on a filtered or sorted `v-for` tricks Vue into patching DOM nodes by array position—leaking `<input>` focus, CSS transitions, and component state onto the wrong item.
- **Gotcha (Over-Chunking)**: Splitting every tiny npm package into its own `manualChunks` entry creates dozens of parallel HTTP Waterfall requests that load slower than one compressed chunk. Only split genuinely heavy, rarely changed libraries (e.g., Chart.js, Monaco, Three.js).
- **Gotcha (Impure `computed`)**: Reading non-reactive values like `localStorage.getItem()` or `Date.now()` inside `computed()` caches the initial result forever because Vue tracks zero reactive dependencies inside the getter.

## 🔍 Spot the Bug

Clicking "Highlight" on one row takes 90ms in a 10,000-row table even though `v-memo` is attached. Why does `v-memo` fail to skip the other 9,999 rows?

::code-wrapper{language="html" filename="SlowTable.vue"}
```html
<tr
  v-for="row in rows"
  :key="row.id"
  v-memo="[{ active: row.id === activeId }]"
>
  <td>{{ row.title }}</td>
</tr>
```
::

<details>
<summary>Answer</summary>

`v-memo` compares each item in its dependency array using shallow `Object.is` equality (`===`). Passing an inline object literal `{ active: row.id === activeId }` allocates a **brand-new object reference** on every render, so `prevDep === nextDep` is always `false` and all 10,000 rows re-render every time!

Pass primitive values directly in the `v-memo` array:

::code-wrapper{language="html"}
```html
<tr v-for="row in rows" :key="row.id" v-memo="[row.id === activeId]">
  <td>{{ row.title }}</td>
</tr>
```
::

Booleans, numbers, and strings compare by value, allowing Vue to skip 9,998 unchanged rows in `O(1)`.

</details>
