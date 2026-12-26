---
title: "08 — Lifecycle Hooks"
description: "Full lifecycle sequence, `onMounted` DOM init, `onUnmounted` cleanup, KeepAlive activation, `onErrorCaptured` boundaries."
section: "Intermediate"
tags: ["lifecycle", "hooks"]
---

# 08 — Lifecycle Hooks

Every Vue component moves through a predictable birth, update, cache, and teardown timeline—from running reactive `setup()` logic in memory, to mounting real DOM nodes, patching updates, and disposing listeners. Mastering lifecycle hooks separates components that crash on Server-Side Rendering (SSR) or leak timers in `<KeepAlive>` tabs from components that initialize browser APIs at the exact moment the DOM exists and clean up cleanly. Under the hood, Vue pushes each hook callback onto arrays on the active component instance during synchronous `setup()`, flushing them at exact renderer checkpoints.

**Practice goal** · Read a browser-only value safely in a server-rendered component.

## Quick prediction

What happens in this Vue example?

::code-wrapper{language="typescript"}
```typescript
onMounted(() => console.log(window.innerWidth))
```
::

<details>
<summary>Check your reasoning</summary>

Safely logs the viewport width **only in the browser** after the component's DOM tree is inserted. During Server-Side Rendering (SSR), Vue executes `setup()` and `onServerPrefetch` to render HTML strings, completely skipping `onMounted` and `onUpdated`—preventing `ReferenceError: window is not defined`.

</details>

## The Complete Lifecycle Timeline

Unlike Options API methods (`mounted()`), Composition API hooks are additive registrations—calling `onMounted()` three times across different composables fires all three callbacks in registration order.

| Phase | Hook | Runs on SSR? | DOM & Template Refs State |
|---|---|---|---|
| **Init** | `<script setup>` | Yes | Not created yet (`ref` is `null`) |
| **SSR Fetch** | `onServerPrefetch` | Server only | Awaited before server renders HTML |
| **Mount** | `onBeforeMount` → `onMounted` | Client only | `onMounted`: child tree & DOM refs ready |
| **Patch** | `onBeforeUpdate` → `onUpdated` | Client only | `onBeforeUpdate`: old DOM; `onUpdated`: patched DOM |
| **Cache** | `onActivated` / `onDeactivated` | Client only | `<KeepAlive>` DOM attached / detached |
| **Teardown** | `onBeforeUnmount` → `onUnmounted` | Client only | `onUnmounted`: DOM removed, effects stopped |
| **Boundary** | `onErrorCaptured` | Both | Catches errors thrown by any descendant |

Parent and child mounting runs outside-in for `setup`, then inside-out for `onMounted`: `Parent setup` → `Child setup` → `Child onMounted` → `Parent onMounted`. When `Parent onMounted` fires, every synchronous child component is already in the DOM.

## `onMounted` & `onBeforeUnmount` — Third-Party DOM Integration

Template refs (`useTemplateRef` in Vue 3.5+) remain `null` during `<script setup>` and populate only when Vue finishes creating DOM nodes right before `onMounted`. Always store heavy third-party class instances (Chart.js, Mapbox, Monaco) in `shallowRef` so Vue never wraps their internal private fields in deep `Proxy` traps.

::code-wrapper{language="html" filename="BarChart.vue"}
```html
<script setup lang="ts">
import { useTemplateRef, shallowRef, onMounted, onBeforeUnmount } from 'vue'
import Chart from 'chart.js/auto'

const canvas = useTemplateRef<HTMLCanvasElement>('canvas')
const chart = shallowRef<Chart | null>(null)

onMounted(() => {
  if (!canvas.value) return
  chart.value = new Chart(canvas.value, { type: 'bar', data: { labels: ['A'], datasets: [] } })
})
onBeforeUnmount(() => chart.value?.destroy())
</script>
<template>
  <canvas ref="canvas" />
</template>
```
::

## `onBeforeUpdate` & `onUpdated` — Avoiding Infinite Render Loops

`onBeforeUpdate` lets you measure the DOM *before* Vue applies a reactive patch (such as capturing scroll height before new chat messages arrive). `onUpdated` runs immediately *after* the DOM patch—mutating tracked state inside `onUpdated` schedules another patch and locks the browser tab in an infinite loop.

**❌ Infinite Render Loop — Mutating Tracked State Inside `onUpdated`**

::code-wrapper{language="typescript" filename="infinite-loop.ts"}
```typescript
const renderCount = ref(0)
onUpdated(() => {
  renderCount.value++ // ❌ Triggers another DOM patch → fires onUpdated forever!
})
```
::

**✅ Pro Fix — Read-Only DOM Measurements across `onBeforeUpdate` / `onUpdated`**

::code-wrapper{language="typescript" filename="scroll-anchor.ts"}
```typescript
let prevHeight = 0
onBeforeUpdate(() => { prevHeight = listEl.value?.scrollHeight ?? 0 })
onUpdated(() => {
  if (listEl.value) listEl.value.scrollTop += listEl.value.scrollHeight - prevHeight
})
```
::

**Why**: Direct DOM property adjustments like `scrollTop` do not touch Vue's reactive `Proxy` graph, updating the scroll anchor smoothly without scheduling a secondary virtual-DOM diff.

## `<KeepAlive>` Caching — `onActivated` vs `onMounted`

Wrapping dynamic tabs or views in `<KeepAlive :max="5">` caches inactive component instances in memory instead of destroying them. Because a cached tab never unmounts when hidden, `onMounted` and `onUnmounted` fire **only once**—use `onActivated` and `onDeactivated` for live polling, WebSockets, or window listeners that should pause while hidden.

::code-wrapper{language="html" filename="LiveTickerTab.vue"}
```html
<script setup lang="ts">
import { ref, onActivated, onDeactivated } from 'vue'
defineOptions({ name: 'LiveTickerTab' })

const price = ref(0)
let timer: ReturnType<typeof setInterval>

onActivated(() => {
  timer = setInterval(async () => { price.value = await fetchTick() }, 2000)
})
onDeactivated(() => clearInterval(timer))
</script>
<template>
  <span>{{ price }}</span>
</template>
```
::

Setting `defineOptions({ name: 'LiveTickerTab' })` gives `<KeepAlive :include="['LiveTickerTab']">` an explicit stable component name to match against even after minification.

## Error Boundaries with `onErrorCaptured`

An uncaught error inside a child's render function or watcher can unmount the entire application tree. `onErrorCaptured` turns a wrapper component into an isolated fault boundary; returning `false` stops the error from propagating up to `app.config.errorHandler`.

::code-wrapper{language="html" filename="ErrorBoundary.vue"}
```html
<script setup lang="ts">
import { shallowRef, onErrorCaptured } from 'vue'

const err = shallowRef<Error | null>(null)
onErrorCaptured((e) => {
  err.value = e instanceof Error ? e : new Error(String(e))
  return false // swallow error so sibling UI subtrees stay interactive
})
</script>
<template>
  <div v-if="err" role="alert">
    <p>Widget failed: {{ err.message }}</p>
    <button @click="err = null">Retry</button>
  </div>
  <slot v-else />
</template>
```
::

## 💡 Tips & Tricks

- **SSR Safety**: Guard direct `window`, `document`, or `localStorage` reads by placing them inside `onMounted`. Top-level `<script setup>` code runs on Node/Edge servers where browser globals throw `ReferenceError`.
- **Performance**: Always configure `:max="10"` on `<KeepAlive>` around `<RouterView>` or dynamic components. Unbounded `<KeepAlive>` caches every visited route forever, turning long sessions into out-of-memory browser crashes.
- **Precision**: Prefer `watch(specificSource, ..., { flush: 'post' })` over `onUpdated()` when you only care about DOM updates caused by *one* specific ref. `onUpdated` fires after **every** unrelated re-render in the component.
- **Teardown**: Use `onBeforeUnmount` when cleanup needs to read live DOM metrics or child component refs; by the time `onUnmounted` runs, child components are destroyed and template refs are `null`.

## ⚠️ Edge Cases & Gotchas

- **Gotcha — Registering Hooks Asynchronously Fails**: Calling `setTimeout(() => onMounted(fn), 0)` or calling `onUnmounted` after an `await` fails because Vue's current component pointer is only set during synchronous `setup()` execution.
- **Trap — `v-if` Template Refs Are Still `null` in `onMounted`**: If `<canvas v-if="ready" ref="canvas" />` starts with `ready = false`, `canvas.value` is `null` inside `onMounted`. Watch the template ref directly (`watch(canvas, (el) => { if (el) init(el) })`) for conditional DOM nodes.
- **Gotcha — `<KeepAlive>` Fires Both `onMounted` AND `onActivated` on Initial Mount**: On first mount inside `<KeepAlive>`, Vue fires `onMounted` followed immediately by `onActivated`. Do not start a timer in *both* hooks or two intervals will run simultaneously!
- **Edge Case — Async Event Handlers Bypass `onErrorCaptured`?** Synchronous and `async` DOM `@click` errors in Vue 3 ARE routed through `callWithAsyncErrorHandling` to `onErrorCaptured`, *except* raw detached callbacks like `setTimeout(() => { throw new Error() })`, which escape Vue completely to `window.onerror`.
- **Gotcha — `AsyncComponent` Children Finish Mounting After Parent `onMounted`**: Synchronous children mount before parent `onMounted`, but `defineAsyncComponent` children resolve over the network later—do not assume async child refs exist in parent `onMounted`.

## 🔍 Spot the Bug

Why does this `<KeepAlive>` tab component leak background CPU and fail to remove its `scroll` listener even when evicted from the cache?

::code-wrapper{language="html" filename="ScrollTabBug.vue"}
```html
<script setup lang="ts">
import { ref, onMounted, onUnmounted } from 'vue'
const y = ref(0)
onMounted(() => window.addEventListener('scroll', () => { y.value = window.scrollY }))
onUnmounted(() => window.removeEventListener('scroll', () => { y.value = window.scrollY }))
</script>
```
::

<details>
<summary>Answer</summary>

Two classic bugs:
1. Passing two distinct inline arrow functions `() => ...` to `addEventListener` and `removeEventListener` means `removeEventListener` never matches the original function reference—it removes nothing!
2. Inside `<KeepAlive>`, switching away from the tab triggers `onDeactivated`, **not** `onUnmounted`, so the listener keeps firing on every scroll while the tab is hidden.

**Fix** — share a single function reference across `onActivated` and `onDeactivated`:

::code-wrapper{language="typescript"}
```typescript
const y = ref(0)
const onScroll = () => { y.value = window.scrollY }
onActivated(() => window.addEventListener('scroll', onScroll, { passive: true }))
onDeactivated(() => window.removeEventListener('scroll', onScroll))
```
::

</details>
