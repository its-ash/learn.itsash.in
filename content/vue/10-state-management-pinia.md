---
title: "10 — State Management with Pinia"
description: "Setup vs options store, `$patch` batch mutations, cross-store deps, persistence plugin, SSR hydration."
section: "Intermediate"
tags: ["state", "management", "pinia"]
---

# 10 — State Management with Pinia

When unrelated parts of your application—a top navbar badge, a slide-out cart drawer, and a checkout route guard—all read and mutate the same domain state, prop drilling and ad-hoc singletons quickly break down. Pinia is Vue's official state layer: it eliminates Vuex's verbose string mutations, gives you full TypeScript inference out of the box, hooks directly into Vue DevTools time-travel, and isolates state per HTTP request during SSR. Under the hood, every Pinia store is a reactive object mounted inside an app-level `effectScope` managed by `createPinia()`, automatically unwrapping internal `ref`s and `computed`s on the store instance.

**Practice goal** · Keep a store field reactive after extraction.

## Quick prediction

What happens in this Vue example?

::code-wrapper{language="typescript"}
```typescript
const { count } = useCartStore()
```
::

<details>
<summary>Check your reasoning</summary>

`count` loses all reactivity! Because a Pinia store instance is wrapped in `reactive()`, plain object destructuring copies the current primitive number (`0`) once. Always extract state and getters with `const { count } = storeToRefs(useCartStore())`, while destructuring actions directly from `useCartStore()`.

</details>

## Setup Stores vs Options Stores

Pinia supports two store definitions. Modern Vue 3 & Pinia 3 codebases strongly favor **Setup Stores** because they let you use any composable (`useLocalStorage`, watchers, injected dependencies) directly inside the store.

| Store Concept | Options Store (`{ state, getters, actions }`) | Setup Store (`() => { ... }`) |
|---|---|---|
| **State** | `state: () => ({ count: 0 })` | `const count = ref(0)` |
| **Getters** | `getters: { double: (s) => s.count * 2 }` | `const double = computed(() => count.value * 2)` |
| **Actions** | `actions: { inc() { this.count++ } }` | `function inc() { count.value++ }` |
| **Built-in `$reset()`** | Automatic (re-runs `state()`) | Must define a custom `reset()` function (or plugin) |
| **Composables / Watchers** | Awkward / limited | Native Composition API ergonomics |

::code-wrapper{language="typescript" filename="stores/cart.ts"}
```typescript
import { defineStore } from 'pinia'
import { ref, computed } from 'vue'

export const useCartStore = defineStore('cart', () => {
  const items = ref<{ id: string; price: number; qty: number }[]>([])
  const count = computed(() => items.value.reduce((n, i) => n + i.qty, 0))
  const total = computed(() => items.value.reduce((s, i) => s + i.price * i.qty, 0))

  function addItem(item: { id: string; price: number }) {
    const found = items.value.find((i) => i.id === item.id)
    found ? found.qty++ : items.value.push({ ...item, qty: 1 })
  }
  function reset() { items.value = [] }

  return { items, count, total, addItem, reset }
})
```
::

## Extracting State Safely (`storeToRefs`) & Batching (`$patch`)

Destructuring a store directly breaks reactivity for state and getters, while updating five store fields one by one emits five separate DevTools/subscriber events.

**❌ Naive Store Usage — Broken Destructuring & Fragmented Mutations**

::code-wrapper{language="typescript" filename="cart-bad.ts"}
```typescript
const cart = useCartStore()
const { count, total, addItem } = cart // ❌ count & total are dead number snapshots!
cart.items.push({ id: '1', price: 10, qty: 1 })
cart.items.push({ id: '2', price: 20, qty: 1 }) // fires two separate $subscribe mutations
```
::

**✅ Pro Fix — `storeToRefs` for State/Getters + `$patch` for Grouped Updates**

::code-wrapper{language="typescript" filename="cart-good.ts"}
```typescript
import { storeToRefs } from 'pinia'

const cart = useCartStore()
const { count, total } = storeToRefs(cart) // ✅ Live reactive Refs
const { addItem } = cart                   // ✅ Actions destructure directly

cart.$patch((state) => {
  state.items.push({ id: '1', price: 10, qty: 1 }, { id: '2', price: 20, qty: 1 })
})
```
::

**Why**: `storeToRefs()` skips methods/non-reactive keys and wraps every state property and getter in a linked `Ref`. `store.$patch(fn)` groups arbitrarily complex array mutations into a single atomic DevTools entry and single `$subscribe` flush.

## Composing Multiple Stores Without Circular Deadlocks

One store can read state or call actions from another store, provided you follow two rules: never call `useOtherStore()` at module top-level (before `createPinia()` mounts), and if two stores depend on *each other*, call the peer store **inside an action or getter**, not at the top of the setup function.

::code-wrapper{language="typescript" filename="stores/checkout.ts"}
```typescript
import { defineStore } from 'pinia'
import { useCartStore } from './cart'
import { useAuthStore } from './auth'

export const useCheckoutStore = defineStore('checkout', () => {
  async function pay() {
    const auth = useAuthStore()
    const cart = useCartStore()
    if (!auth.token) throw new Error('Unauthenticated')
    await fetch('/api/pay', { method: 'POST', body: JSON.stringify(cart.items) })
    cart.reset()
  }
  return { pay }
})
```
::

## Pinia Plugins — Declarative Persistence & Telemetry

`pinia.use()` runs a plugin hook once per store right as it initializes, letting you hydrate state from `localStorage`, attach `$subscribe` persistence, or wrap `$onAction` error telemetry across your entire app in 15 lines.

::code-wrapper{language="typescript" filename="plugins/persist.ts"}
```typescript
import type { PiniaPluginContext } from 'pinia'

export function persistPlugin({ store }: PiniaPluginContext) {
  if (typeof window === 'undefined') return // guard SSR
  const key = `app:${store.$id}`
  const saved = localStorage.getItem(key)
  if (saved) store.$patch(JSON.parse(saved))

  store.$subscribe((_mutation, state) => {
    localStorage.setItem(key, JSON.stringify(state))
  }, { detached: true })
}
```
::

Passing `{ detached: true }` keeps the `$subscribe` callback alive even after the first component that instantiated the store unmounts.

## SSR Hydration & Request Isolation

On a Node/Edge SSR server, calling `createPinia()` once at module scope shares a single store dictionary across every concurrent visitor—leaking private cart and auth state! Always create a **fresh** `createPinia()` instance per incoming HTTP request, serialize `pinia.state.value` into the HTML response, and hydrate it on the client before mounting.

::code-wrapper{language="typescript" filename="entry-client.ts"}
```typescript
import { createApp } from 'vue'
import { createPinia } from 'pinia'
import App from './App.vue'

const pinia = createPinia()
if (window.__PINIA_STATE__) {
  pinia.state.value = window.__PINIA_STATE__ // hydrate before any useXxxStore() call
}
createApp(App).use(pinia).mount('#app')
```
::

*(Note: Nuxt's `@pinia/nuxt` module handles per-request isolation and `devalue` payload serialization automatically.)*

## 💡 Tips & Tricks

- **DevTools**: Return **every** state `ref` from a Setup Store—even private internal state! Pinia cannot track, SSR-serialize, or DevTools-inspect `ref`s hidden inside a setup closure that aren't returned.
- **Testing**: Use `@pinia/testing`'s `createTestingPinia()` in Vitest component tests—it stubs all actions by default so components render against initial state without firing real API calls.
- **Observability**: Hook `store.$onAction(({ name, after, onError }) => ...)` in a Pinia plugin to stream failed store actions and durations directly to Sentry or OpenTelemetry.
- **Performance**: Do not replicate server cache pagination manually in Pinia if TanStack Query (`@tanstack/vue-query`) or Nuxt `useAsyncData` already manages deduplication, stale-while-revalidate, and cache eviction.

## ⚠️ Edge Cases & Gotchas

- **Gotcha — Calling `useXxxStore()` Outside `setup()` Before `app.use(pinia)`**: Calling `const auth = useAuthStore()` at the top level of `router/index.ts` throws `"getActivePinia() was called with no active Pinia"`. Always call `useAuthStore()` *inside* the `router.beforeEach(() => { ... })` callback.
- **Trap — `$reset()` Throws on Setup Stores**: Calling `store.$reset()` on a function-based Setup Store throws a runtime error because Pinia cannot re-execute your closure without duplicating watchers. Either expose an explicit `reset()` action or register a 5-line `cloneDeep` reset plugin.
- **Gotcha — Parameterized Getters Are Not Cached**: A getter that returns a function (`const byId = computed(() => (id: string) => items.value.find(...))`) caches only the outer function wrapper—every call `store.byId('42')` in a template `v-for` re-runs `.find()` from scratch. Build a `computed` `Map<string, Item>` lookup instead!
- **Security — `JSON.stringify(pinia.state.value)` XSS in Raw SSR**: Embedding raw `JSON.stringify(state)` inside an HTML `<script>` tag lets a user whose name contains `</script><script>alert(1)` break out of the script block. Always serialize SSR state with `devalue` (as Nuxt does) or escape `<` as `\u003c`.

## 🔍 Spot the Bug

Why does this application crash on startup when importing the router in `main.ts`?

::code-wrapper{language="typescript" filename="router/index.ts"}
```typescript
import { createRouter, createWebHistory } from 'vue-router'
import { useAuthStore } from '@/stores/auth'

const auth = useAuthStore() // 💥 Crashes immediately at import time!
export const router = createRouter({ history: createWebHistory(), routes: [] })
router.beforeEach((to) => (to.meta.auth && !auth.token ? '/login' : true))
```
::

<details>
<summary>Answer</summary>

ES module `import` statements are hoisted and evaluated *before* `main.ts` runs `app.use(createPinia())`. Calling `useAuthStore()` at module top-level fails immediately because no active Pinia instance exists yet (and in SSR, module-level store references leak state across requests).

**Fix** — defer `useAuthStore()` until inside the `router.beforeEach` navigation callback, which runs after `app.use(pinia)`:

::code-wrapper{language="typescript"}
```typescript
router.beforeEach((to) => {
  const auth = useAuthStore()
  return to.meta.auth && !auth.token ? '/login' : true
})
```
::

</details>
