---
title: "14 — Dynamic & Async Components"
description: "`component :is`, `defineAsyncComponent` states, KeepAlive LRU caching, `shallowRef` for component refs, Suspense."
section: "Intermediate"
tags: ["dynamic", "async", "components"]
---

# 14 — Dynamic & Async Components

Real dashboards, tabbed workspaces, and plugin-driven editors rarely know at compile time which view sits on screen—or want to ship every heavy chart library in the initial JavaScript bundle. Vue solves runtime view switching with `<component :is="...">`, preserves off-screen component instances in an in-memory LRU cache via `<KeepAlive>`, and splits lazy chunks on demand with `defineAsyncComponent`. Under the hood, Vue swaps VNode component definitions, moves detached DOM subtrees into a hidden storage container instead of destroying them, and coordinates chunk promises before mounting.

**Practice goal** · Switch panels while preserving a draft for each ID.

## Quick prediction

A user types unsaved text inside `<EditorPanel>`, then switches `recordId` from `'doc-1'` to `'doc-2'` and back to `'doc-1'`. Is `'doc-1'`'s draft preserved?

::code-wrapper{language="html"}
```html
<component :is="EditorPanel" :key="recordId" />
```
::

<details>
<summary>Check your reasoning</summary>

**No.** Changing `:key` without `<KeepAlive>` tells Vue's patch algorithm to completely unmount and destroy the `'doc-1'` instance (wiping its local refs) and mount a brand-new `'doc-2'` instance. Wrap `<component :is="..." :key="recordId" />` inside `<KeepAlive>` if you want Vue to cache separate component instances per key!

</details>

## `<component :is>` & the `reactive()` Proxy Trap

`<component :is="activeView" />` renders whichever imported component object `activeView` holds. When `activeView` changes, Vue unmounts the previous component and mounts the new one.

Never store component definitions inside `ref()` or `reactive()`! Deep reactivity wraps every internal property of the component object (`render`, `setup`, `__vccOpts`) in ES `Proxy` traps—wasting memory and triggering a Vue runtime warning.

**❌ Naive Reactive Component Map (Deep Proxy Overhead & Warning)**

::code-wrapper{language="typescript"}
```typescript
// ⚠️ [Vue warn]: Vue received a Component that was made a reactive object.
const currentTab = ref(OverviewTab)
```
::

**✅ Pro Fix (`shallowRef` or `markRaw`)**

::code-wrapper{language="html" filename="WorkspaceTabs.vue"}
```html
<script setup lang="ts">
import { shallowRef } from 'vue'
import OverviewTab from './OverviewTab.vue'
import BillingTab from './BillingTab.vue'

const tabs = { Overview: OverviewTab, Billing: BillingTab } as const
const currentTab = shallowRef<typeof OverviewTab | typeof BillingTab>(OverviewTab)
</script>

<template>
  <button v-for="(comp, label) in tabs" :key="label" @click="currentTab = comp">
    {{ label }}
  </button>
  <component :is="currentTab" />
</template>
```
::

`shallowRef` tracks `.value` reassignment to trigger re-renders without proxying the component definition itself.

## `<KeepAlive>` — In-Memory LRU Instance Caching

Wrapping dynamic components in `<KeepAlive>` detaches inactive DOM nodes into memory rather than destroying their state, and `:max` evicts the **least-recently activated** instance when the cache fills up:

::code-wrapper{language="html" filename="CachedTabs.vue"}
```html
<template>
  <KeepAlive :include="['OverviewTab', 'DraftEditor']" :max="5">
    <component :is="currentTab" :key="activeDocId" />
  </KeepAlive>
</template>
```
::

Cached components shift from standard mount/unmount lifecycles to activation hooks:

| Lifecycle Hook | Without `<KeepAlive>` | Inside `<KeepAlive>` |
|---|---|---|
| `onMounted` | Every tab visit | **Once** on initial creation |
| `onActivated` | Never fires | Every visit (**including** initial mount) |
| `onDeactivated` | Never fires | Every time switched away (cached in RAM) |
| `onUnmounted` | Every time switched away | Only on `:max` LRU eviction or parent unmount |

::code-wrapper{language="typescript" filename="LiveTickerTab.ts"}
```typescript
defineOptions({ name: 'OverviewTab' }) // matches KeepAlive :include

let timer: ReturnType<typeof setInterval>
onActivated(() => { timer = setInterval(pollPrices, 3000) })
onDeactivated(() => clearInterval(timer)) // pause background work while hidden!
```
::

## `defineAsyncComponent` — Code Splitting & Retry Control

Bundlers (Vite/Rolldown) split dynamic `import('./HeavyChart.vue')` calls into separate `.js` chunks downloaded only when rendered. `defineAsyncComponent` adds anti-flicker delays, timeouts, and retry hooks:

::code-wrapper{language="typescript" filename="AsyncChart.ts"}
```typescript
import { defineAsyncComponent } from 'vue'
import ChartSkeleton from './ChartSkeleton.vue'
import ChartError from './ChartError.vue'

export const AsyncChart = defineAsyncComponent({
  loader: () => import('./HeavyChart.vue'),
  loadingComponent: ChartSkeleton,
  delay: 200, // wait 200ms before showing skeleton to avoid flash on fast Wi-Fi
  errorComponent: ChartError,
  timeout: 8000,
  onError(err, retry, fail, attempts) {
    attempts <= 3 ? setTimeout(retry, attempts * 1000) : fail()
  },
})
```
::

## Lazy Hydration Strategies (Vue 3.5+ SSR)

In SSR apps (Nuxt 4 / Vue 3.5+), downloading and hydrating below-the-fold interactive widgets on page load hurts Interaction to Next Paint (INP). Vue 3.5+ builds hydration triggers directly into `defineAsyncComponent`:

::code-wrapper{language="typescript" filename="LazyHydrateComments.ts"}
```typescript
import { defineAsyncComponent, hydrateOnVisible, hydrateOnIdle } from 'vue'

export const CommentsSection = defineAsyncComponent({
  loader: () => import('./CommentsSection.vue'),
  hydrate: hydrateOnVisible({ rootMargin: '100px' }), // hydrates when scrolled near
})

export const AnalyticsDrawer = defineAsyncComponent({
  loader: () => import('./AnalyticsDrawer.vue'),
  hydrate: hydrateOnIdle(4000), // hydrates during browser requestIdleCallback
})
```
::

## 💡 Tips & Tricks

- **Performance**: Prefetch async component chunks on pointer hover/focus (`@pointerenter="() => import('./HeavyChart.vue')"`) so the browser caches the module ~150ms before the user finishes clicking.
- **Safety**: Always set `:max="5"` (or a bounded integer) on `<KeepAlive>` around parameterized views (`:key="route.fullPath"`). Unbounded `<KeepAlive>` caches every visited record forever, creating a steady DOM + closure memory leak.
- **Idiom**: Declare `defineOptions({ name: 'ExactName' })` explicitly whenever you rely on `<KeepAlive include="...">` so minifiers or file renames never silently break cache matching.
- **Suspense Control**: By default, `defineAsyncComponent` is `suspensible: true`, meaning an outer `<Suspense>` overrides its `loadingComponent`. Pass `suspensible: false` when a widget should manage its own local spinner independently of page-level `<Suspense>`:

::code-wrapper{language="typescript"}
```typescript
const SelfContainedWidget = defineAsyncComponent({
  loader: () => import('./Widget.vue'),
  loadingComponent: MiniSpinner,
  suspensible: false, // opts out of parent <Suspense>
})
```
::

## ⚠️ Edge Cases & Gotchas

- **String `:is` Trap**: `<component :is="'MyButton'" />` looks up `'MyButton'` in `app.component()` global registrations—it **cannot** find components locally imported in `<script setup>`! Pass the imported identifier `:is="MyButton"`, or pass native HTML tag strings like `:is="href ? 'a' : 'button'"`.
- **Single-Child Rule**: `<KeepAlive>` requires **at most one** active child component VNode at any moment (`v-if`/`v-else-if` or `<component :is>`). Wrapping multiple sibling components or a `v-for` inside `<KeepAlive>` throws a runtime compilation error.
- **Chunk Load Errors After Deploy**: When you deploy a new build with fresh content hashes (`HeavyChart.9f2a.js`), users with an old tab open will request the deleted old hash (`HeavyChart.1b4c.js`) and get a `404` / MIME error. Handle `vite:preloadError` or `onError` to trigger a clean navigation reload.
- **Background Watchers in `<KeepAlive>`**: Reactive `watch` effects attached to global Pinia stores **stay active while a component is deactivated** inside `<KeepAlive>`! Pause expensive watchers or heavy subscriptions in `onDeactivated` if off-screen tabs shouldn't recompute on store changes.

## 🔍 Spot the Bug

Why does `<KeepAlive include="UserEditor">` fail to preserve form inputs when switching tabs, and why does Vue log a warning on startup?

::code-wrapper{language="html" filename="BrokenSwitcher.vue"}
```html
<script setup lang="ts">
import EditorFile from './user-editor-panel.vue' // no defineOptions({ name })
const active = ref(EditorFile)
</script>

<template>
  <KeepAlive include="UserEditor">
    <component :is="active" />
  </KeepAlive>
</template>
```
::

<details>
<summary>Answer</summary>

Two bugs:
1. **`ref(EditorFile)` proxies a component object**: `ref()` deeply wraps `EditorFile` in `reactive()`, logging `[Vue warn]: Vue received a Component that was made a reactive object`. Use `shallowRef(EditorFile)`.
2. **`include="UserEditor"` mismatches inferred component name**: Without `defineOptions({ name: 'UserEditor' })`, Vue infers the component's name from its filename (`user-editor-panel`), so `include="UserEditor"` misses and unmounts the form on every switch.

**Pro Fix**:

::code-wrapper{language="typescript"}
```typescript
// Inside user-editor-panel.vue:
defineOptions({ name: 'UserEditor' })

// Inside parent switcher:
const active = shallowRef<typeof EditorFile | typeof PreviewFile>(EditorFile)
```
::

</details>
