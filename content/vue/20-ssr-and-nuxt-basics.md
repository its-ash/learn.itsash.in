---
title: "20 — SSR & Nuxt Basics"
description: "Hydration lifecycle, `onServerPrefetch`, state serialization, hydration mismatch causes, Nuxt `useFetch`, SSR-safe composables."
section: "Advanced"
tags: ["ssr", "nuxt", "basics"]
---

# 20 — SSR & Nuxt Basics

In Server-Side Rendering (SSR), your Vue code runs twice in two radically different worlds: once in a Node/Nitro server process to emit fast, indexable HTML, and a second time in the user's browser to **hydrate**—walking the existing server DOM and attaching event listeners without re-creating elements. This dual execution hides two classic traps: **cross-request state leaks** (when a singleton server variable shows User A's session to User B) and **hydration mismatches** (when server HTML and client VNodes disagree on timestamps, IDs, or browser globals). A pro writes universal Vue where the initial render is 100% deterministic across server and browser, deferring browser-only APIs to `onMounted`.

**Practice goal** · Keep a generated identifier stable through hydration.

## Quick prediction

What happens in this Vue example?

::code-wrapper{language="typescript"}
```typescript
const id = useState('id', () => Math.random())
```
::

<details>
<summary>Check your reasoning</summary>

No hydration mismatch! Nuxt's `useState` runs the initializer factory once on the server, serializes the number into the HTML payload, and restores that exact value during client hydration instead of calling `Math.random()` a second time. (For DOM `id` attributes in Vue 3.5+, prefer Vue's built-in SSR-stable `useId()`.)

</details>

## SSR vs Client Hydration Lifecycle

| Phase | Server (Node / Nitro) | Client Hydration (Browser) |
|---|---|---|
| **App Instance** | Fresh `createSSRApp()` per HTTP request | Single `createSSRApp()` mounted to `#app` |
| **`setup()`** | Runs once to build initial state | Runs once to build matching VNode tree |
| **Watchers / Effects** | Disabled (no reactive re-renders on server) | Active and tracking dependencies |
| **`onServerPrefetch`** | Awaited before `renderToString()` | Ignored |
| **`onMounted` / `onUnmounted`** | **Never runs** (no DOM exists) | Runs *after* hydration succeeds |

Hydration is **not** a fresh render. Vue walks the server's real DOM nodes alongside its client VNodes; if tag names or text differ, Vue bails out, logs a Hydration Mismatch warning, destroys the server DOM subtree, and re-renders from scratch—causing layout shift and flickering UI.

## Raw Vue SSR — `onServerPrefetch` & Request Isolation

On a server, module-level singletons persist across every user's HTTP request. Always instantiate `createSSRApp` and `createPinia` inside the request handler, serialize Pinia's state into the HTML response, and restore it before client mount.

::code-wrapper{language="typescript" filename="entry-server.ts"}
```typescript
export async function renderRequest() {
  const pinia = createPinia() // fresh per HTTP request — prevents user data bleed!
  const app = createSSRApp(App).use(pinia)
  const html = await renderToString(app)
  const payload = JSON.stringify(pinia.state.value).replace(/</g, '\\u003c')
  return `<div id="app">${html}</div><script>window.__PINIA__=${payload}</script>`
}
```
::

Notice `.replace(/</g, '\\u003c')`: if a user's name contains `</script>`, raw `JSON.stringify` breaks out of the script tag and triggers XSS! On the client, restore `pinia.state.value = window.__PINIA__` before `app.mount('#app')`.

Inside raw SSR components, pre-populate data with `onServerPrefetch` and guard client-only SPA navigations in `onMounted`:

::code-wrapper{language="typescript" filename="useSSRProfile.ts"}
```typescript
const profile = ref<Profile | null>(null)
onServerPrefetch(async () => { profile.value = await api.getProfile() })
onMounted(async () => {
  if (!profile.value) profile.value = await api.getProfile() // SPA nav fallback
})
```
::

## Hydration Mismatches — Classic Traps & Pro Fixes

Any non-deterministic value or browser API read synchronously inside `<script setup>` or `<template>` guarantees a crash or hydration mismatch.

❌ **Naive `<script setup>` (crashes SSR on `window` & mismatches on `Math.random`)**:

::code-wrapper{language="typescript"}
```typescript
const inputId = `field-${Math.random()}` // ❌ Server ID !== Client ID
const width = ref(window.innerWidth)     // ❌ ReferenceError: window is not defined
```
::

✅ **Pro fix — `useId()` for deterministic IDs + `onMounted` for browser APIs**:

::code-wrapper{language="typescript" filename="SSRSafeField.ts"}
```typescript
import { ref, onMounted, onUnmounted, useId } from 'vue'

const inputId = useId() // ✅ Vue 3.5+ deterministic tree-based ID on server & client
const width = ref(0)    // ✅ Both server & initial hydration render 0

onMounted(() => {
  const sync = () => { width.value = window.innerWidth }
  sync()
  window.addEventListener('resize', sync)
  onUnmounted(() => window.removeEventListener('resize', sync))
})
```
::

## Nuxt — Universal Data Fetching & Payload Forwarding

Nuxt eliminates manual state serialization with `useFetch`, `useAsyncData`, and `useState`.

❌ **Naive raw `$fetch` in `<script setup>` (double-fetches on server AND client!)**:

::code-wrapper{language="typescript"}
```typescript
// ❌ Runs on server during SSR, throws away result, then fetches AGAIN on hydration!
const users = await $fetch('/api/users')
```
::

✅ **Pro fix — `useFetch` / `useAsyncData` for SSR payload deduplication**:

::code-wrapper{language="typescript" filename="app/pages/users.vue"}
```typescript
// ✅ Fetches once on server, embeds in Nuxt payload, hydrates with 0 client network calls
const { data: users, status, error, refresh } = await useFetch('/api/users', {
  pick: ['id', 'name'], // trims unused JSON fields from HTML payload size
})
```
::

Reserve raw `$fetch('/api/users', { method: 'POST' })` for client-side event handlers (button clicks, form submissions), and wrap third-party canvas/map widgets in Nuxt's `<ClientOnly>`:

::code-wrapper{language="html"}
```html
<ClientOnly fallback-tag="div" fallback="Loading interactive map...">
  <LeafletMap />
</ClientOnly>
```
::

## 💡 Tips & Tricks

- **Tree-Shaking**: Gate environment-specific logic with `if (import.meta.client)` or `if (import.meta.server)` instead of `typeof window !== 'undefined'`—Vite statically eliminates dead branches so server secrets never enter client bundles.
- **Performance (Nuxt Route Rules)**: Mix rendering modes per route in `nuxt.config.ts` via `routeRules`—prerender static marketing pages (`'/': { prerender: true }`), cache product pages at the edge (`'/shop/**': { swr: 3600 }`), and run private dashboards client-only (`'/admin/**': { ssr: false }`).
- **Performance (Lazy Hydration)**: Defer hydrating below-the-fold components in Vue 3.5+ / Nuxt (`<LazyComments hydrate-on-visible />`) so main-thread JS stays idle until the user scrolls down.
- **Safety**: Use `useState('key', () => init)` instead of module-level `export const state = ref(...)` in Nuxt composables so state stays isolated per request on the server.

## ⚠️ Edge Cases & Gotchas

- **Gotcha (Timezone Mismatch)**: `new Date(post.createdAt).toLocaleTimeString()` formats in `UTC` on most cloud servers and in the user's local timezone on the browser, triggering a text mismatch. Format localized dates inside `<ClientOnly>` / `<NuxtTime>` or enforce an explicit `timeZone` in `Intl.DateTimeFormat`.
- **Gotcha (Invalid HTML Nesting)**: Putting a `<div>` inside a `<p>` or omitting `<tbody>` inside `<table>` causes the browser's HTML parser to silently rewrite the server DOM before Vue hydrates, breaking Vue's VNode cursor walk.
- **Gotcha (Uncaught `onServerPrefetch` Rejections)**: An unhandled rejection inside `onServerPrefetch` aborts `renderToString()` and turns the whole HTTP request into a `500` error. Catch non-critical failures gracefully.
- **Gotcha (SSR Memory Leaks)**: Registering `setInterval` or global event listeners directly inside `<script setup>` (outside `onMounted`) leaks forever in the Node server process because `onUnmounted` never executes on the server!

## 🔍 Spot the Bug

Two concurrent users hit this SSR app at the same millisecond. User B suddenly sees User A's shopping cart! Where is the leak?

::code-wrapper{language="typescript" filename="composables/useCart.ts"}
```typescript
import { ref } from 'vue'

const items = ref<string[]>([])

export function useCart() {
  const add = (sku: string) => items.value.push(sku)
  return { items, add }
}
```
::

<details>
<summary>Answer</summary>

`const items = ref([])` is declared at **ES module scope**. In a browser SPA, one tab serves one user; in a Node/Nitro SSR server, a single Node process imports `useCart.ts` once and shares that module-scoped `items` array across **every user's HTTP request** (Cross-Request State Pollution).

Move shared SSR state into a request-scoped Pinia store or Nuxt's `useState`:

::code-wrapper{language="typescript"}
```typescript
export function useCart() {
  const items = useState<string[]>('cart-items', () => []) // isolated per SSR request!
  const add = (sku: string) => items.value.push(sku)
  return { items, add }
}
```
::

Never mutate module-level `ref` or `reactive` singletons during SSR.

</details>
