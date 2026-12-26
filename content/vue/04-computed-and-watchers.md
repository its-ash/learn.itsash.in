---
title: "04 — Computed & Watchers"
description: "Computed dirty flag caching, watch vs watchEffect, flush timing, deep watch cost, race condition cleanup."
section: "Foundations"
tags: ["computed", "watchers"]
---

# 04 — Computed & Watchers

In Vue, `computed` and `watch` solve two fundamentally different problems: **`computed` declares pure, cached derived state**, while **`watch` / `watchEffect` schedules imperative side effects** (network calls, timers, `localStorage`, DOM measurement) in response to state changes. Under the hood, a `computed` ref uses a lazy **dirty flag** — mutating an upstream ref merely flips `dirty = true` without running your calculation until something actually reads `.value` (and in Vue 3.4+, downstream watchers don't even fire if the recomputed result equals `Object.is(oldVal, newVal)`). Knowing when to derive with `computed` versus react with `watch` — and how to clean up stale async requests — keeps components fast, deterministic, and bug-free.

**Practice goal** · Drive time-based state from a cleaned-up interval `ref` rather than a non-reactive `Date.now()` call inside `computed()`.

## Quick prediction

Will `now` ever update on screen after the initial render?

::code-wrapper{language="typescript"}
```typescript
const now = computed(() => Date.now())
```
::

<details>
<summary>Check your reasoning</summary>

No — it stays **frozen forever** at the initial timestamp! `Date.now()` is a plain browser API, not a Vue reactive `ref` or `reactive` property, so `track()` records **zero reactive dependencies**. Nothing will ever mark `now` dirty. Update a `const now = ref(Date.now())` via `setInterval` and clear it in `onUnmounted`.

</details>

## `computed()` — Lazy Dirty-Flag Caching

A `computed()` getter runs **lazily** on first `.value` read, caches the result, and stays cached across any number of template reads until a tracked reactive dependency mutates:

::code-wrapper{language="typescript"}
```typescript
import { ref, computed } from 'vue'

const items = ref([{ price: 20, qty: 2 }, { price: 15, qty: 1 }])
const subtotal = computed(() => items.value.reduce((sum, i) => sum + i.price * i.qty, 0))
```
::

### Anti-Pattern: Syncing Derived State with `watch`

**❌ Naive — Using `watch` to manually keep a second `ref` in sync:**

::code-wrapper{language="typescript"}
```typescript
const first = ref('Ada')
const last = ref('Lovelace')
const full = ref('Ada Lovelace')
// ❌ Extra mutable state, imperative sync boilerplate, easy to drift:
watch([first, last], ([f, l]) => { full.value = `${f} ${l}` })
```
::

**✅ Pro Fix — Declare derived values as a single pure `computed()`:**

::code-wrapper{language="typescript"}
```typescript
const full = computed(() => `${first.value} ${last.value}`)
```
::

**Why:** Imperatively syncing derived state creates redundant refs, risks forgetting `{ immediate: true }`, and can schedule extra watcher ticks. `computed()` guarantees `full.value` is never out of sync with `first` and `last`.

When a form control legitimately needs to write back through a derived value, use a **writable `computed({ get, set })`** that distributes writes back to the underlying source refs:

::code-wrapper{language="typescript"}
```typescript
const fullName = computed({
  get: () => `${first.value} ${last.value}`,
  set(val: string) {
    const [f = '', ...rest] = val.trim().split(' ')
    first.value = f
    last.value = rest.join(' ')
  },
})
```
::

## `watch` vs `watchEffect` — Decision Matrix

Reserve watchers strictly for **side effects** (fetching, analytics, storage, DOM APIs). Pick the right variant for the job:

| Feature | `watch(source, cb, options)` | `watchEffect(effectFn, options)` |
|---|---|---|
| **Dependency tracking** | Explicit `source` only (callback body is NOT tracked!) | Auto-tracks every reactive property read synchronously inside `effectFn` |
| **Initial execution** | Lazy by default (runs on change; opt in via `{ immediate: true }`) | Runs **immediately** on creation, then on dependency change |
| **Previous value** | ✅ Receives `(newVal, oldVal)` | ❌ No access to previous value |
| **Best for** | Reacting to one prop/route ID, comparing `oldVal` vs `newVal`, debounced triggers | Syncing multiple reactive settings at once (e.g. URL query params or canvas redraw) |

### Valid `watch` Sources Trap

**❌ Naive — Passing a reactive object property directly instead of a getter:**

::code-wrapper{language="typescript"}
```typescript
const filters = reactive({ page: 1, tag: 'vue' })
// ❌ Passes the primitive number `1` — Vue warns and never fires!
watch(filters.page, (page) => fetchPage(page))
```
::

**✅ Pro Fix — Wrap reactive object properties in a getter `() => ...`:**

::code-wrapper{language="typescript"}
```typescript
watch(() => filters.page, (page, prevPage) => fetchPage(page))
```
::

**Why:** JavaScript evaluates arguments before calling `watch(...)`, so `filters.page` hands `watch` the raw number `1`. Passing `() => filters.page` gives Vue a function it can invoke inside an effect to call `track(filters, 'page')`.

## Preventing Async Race Conditions (`onWatcherCleanup`)

If a user types `"v"`, `"vu"`, `"vue"` rapidly, the slow network response for `"v"` can resolve *after* `"vue"` and overwrite the UI with stale search results! Always cancel in-flight work using `onWatcherCleanup` (Vue 3.5+) or the third callback parameter `onCleanup`:

::code-wrapper{language="typescript" filename="search-watcher.ts"}
```typescript
import { ref, watch, onWatcherCleanup } from 'vue'

const query = ref('')
const results = ref<string[]>([])

watch(query, async (q) => {
  const ctrl = new AbortController()
  // Registered synchronously BEFORE the first `await`!
  onWatcherCleanup(() => ctrl.abort())

  const res = await fetch(`/api/search?q=${encodeURIComponent(q)}`, { signal: ctrl.signal })
  results.value = await res.json()
})
```
::

## Watcher Flush Timing (`pre`, `post`, `sync`)

By default, Vue batches mutations and flushes watchers **before** the component's DOM updates (`flush: 'pre'`). Change flush timing when reading the updated DOM:

| Option | Shorthand | When Callback Runs | Use Case |
|---|---|---|---|
| `flush: 'pre'` (default) | `watch` / `watchEffect` | Batched, **before** Vue patches component DOM | Updating other state without causing a double DOM render |
| `flush: 'post'` | `watchPostEffect` | Batched, **after** Vue patches component DOM | Measuring DOM height, scrolling a chat list to bottom, third-party DOM libs |
| `flush: 'sync'` | `watchSyncEffect` | **Synchronously** on every single `.value` write (no batching!) | Rare: boolean invariants or synchronous buffer cursors (avoid heavy work!) |

::code-wrapper{language="typescript"}
```typescript
import { watchPostEffect, useTemplateRef } from 'vue'
const listEl = useTemplateRef<HTMLElement>('listEl')

watchPostEffect(() => {
  if (messages.value.length && listEl.value) {
    listEl.value.scrollTop = listEl.value.scrollHeight // DOM already reflects new message!
  }
})
```
::

## Deep Watching Cost (`deep: true` vs `deep: number`)

Watching a `reactive()` object directly defaults to `deep: true`, traversing **every nested key** in the entire object graph on every trigger (`O(N)` where `N` is total nested properties).

**❌ Naive — Deep-watching a massive state tree:**

::code-wrapper{language="typescript"}
```typescript
// ❌ Traverses 50,000 nested properties on every trigger:
watch(hugeEditorStore, () => autoSave(), { deep: true })
```
::

**✅ Pro Fix — Watch the exact getter path, or bound traversal depth (`deep: 2` in Vue 3.5+):**

::code-wrapper{language="typescript"}
```typescript
watch(() => hugeEditorStore.documentVersion, () => autoSave())
// Or cap depth to top 2 levels in Vue 3.5+:
watch(() => hugeEditorStore.meta, () => syncMeta(), { deep: 2 })
```
::

## 💡 Tips & Tricks

- **Clarity (`computed` previous value in Vue 3.4+)**: Computed getters receive the previous computed result as their first argument `computed((prev) => ...)`, letting you return `prev` directly when a new array/object is structurally identical so downstream watchers skip firing!

::code-wrapper{language="typescript"}
```typescript
const evenIds = computed<number[]>((prev) => {
  const next = ids.value.filter(n => n % 2 === 0)
  return prev && prev.length === next.length && prev.every((v, i) => v === next[i]) ? prev : next
})
```
::

- **Idiom (`once: true` in Vue 3.4+)**: Pass `{ once: true }` to `watch(isReady, initSdk, { once: true })` to automatically dispose the watcher after its very first trigger without manually storing and calling a `stop()` handle.
- **Performance (`pause()` / `resume()` in Vue 3.5+)**: `const { stop, pause, resume } = watch(src, cb)` lets you temporarily suspend an expensive watcher during bulk batch imports and resume afterwards.

## ⚠️ Edge Cases & Gotchas

- **Gotcha (`watchEffect` misses dependencies after `await`)**: `watchEffect` only auto-tracks reactive reads executed **synchronously before the first `await`**. Anything read *after* an `await` will NOT trigger re-runs! Read all reactive values at the top of the function before `await`, or use explicit `watch([depA, depB], ...)`.

::code-wrapper{language="typescript"}
```typescript
watchEffect(async () => {
  const id = userId.value // ✅ tracked (before await)
  const profile = await fetchProfile(id)
  console.log(theme.value, profile) // ❌ theme.value is NOT tracked (after await)!
})
```
::

- **Gotcha (`newVal === oldVal` when watching mutable objects)**: When watching a `reactive` object or mutating an object in place, `newVal` and `oldVal` point to the **exact same mutated object reference**, so `newVal === oldVal` is `true`! Return a shallow clone in the getter `() => ({ ...form })` only when you genuinely need previous field values.
- **Safety (Never cause side effects inside `computed`)**: Mutating other refs, writing to `localStorage`, or firing `fetch()` inside a `computed()` getter breaks unidirectional state flow and triggers Vue warnings. Keep `computed` 100% pure and deterministic.
- **Safety (Async dynamically created watchers leak!)**: Watchers created *synchronously* inside `<script setup>` auto-dispose on component unmount. Watchers created *later* inside a `setTimeout` or after an `await` escape the component's `effectScope` and **leak memory forever** unless you capture and call `const stop = watch(...)` in `onUnmounted(stop)`.

## 🔍 Spot the Bug

A product details drawer watches `category` and `sortBy` using `watchEffect`, yet changing `sortBy` in the dropdown **never** triggers a refetch!

::code-wrapper{language="typescript" filename="ProductList.ts"}
```typescript
import { ref, watchEffect } from 'vue'

const category = ref('laptops')
const sortBy = ref<'price' | 'rating'>('price')
const products = ref([])

watchEffect(async () => {
  const token = await getAuthToken()
  const res = await fetch(`/api/items?cat=${category.value}&sort=${sortBy.value}`, {
    headers: { Authorization: `Bearer ${token}` },
  })
  products.value = await res.json()
})
```
::

<details>
<summary>Answer</summary>

`await getAuthToken()` suspends execution **before** either `category.value` or `sortBy.value` is read! Because `watchEffect` only tracks reactive properties accessed synchronously during its initial synchronous frame, **neither** `category` nor `sortBy` was ever subscribed — `watchEffect` ran once on setup and never re-ran again.

**Fix** — either read reactive dependencies synchronously before the first `await`, or better yet, use explicit `watch([category, sortBy], ..., { immediate: true })` with `onWatcherCleanup`:

::code-wrapper{language="typescript"}
```typescript
watch([category, sortBy], async ([cat, sort]) => {
  const ctrl = new AbortController()
  onWatcherCleanup(() => ctrl.abort())
  const token = await getAuthToken()
  const res = await fetch(`/api/items?cat=${cat}&sort=${sort}`, {
    headers: { Authorization: `Bearer ${token}` },
    signal: ctrl.signal,
  })
  products.value = await res.json()
}, { immediate: true })
```
::

</details>
