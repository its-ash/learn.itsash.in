---
title: "12 — Fetching Data & Async"
description: "AbortController race prevention, request deduplication, SWR pattern, pagination, optimistic updates, Suspense."
section: "Intermediate"
tags: ["fetching", "data", "async"]
---

# 12 — Fetching Data & Async

Fetching data in a reactive UI looks like a simple `await fetch()`, until fast user input fires overlapping requests that resolve out of order. In real apps, network responses arrive at unpredictable latencies, components mount concurrently asking for the same resource, and failed mutations must roll back cleanly. A Staff Vue engineer treats async state as a coordinated lifecycle: reactive triggers auto-cancel stale work via `AbortController` (`onWatcherCleanup`), share in-flight promises to avoid duplicate round-trips, and serve cached data while revalidating in the background.

**Practice goal** · Handle an HTTP error before parsing the success body.

## Quick prediction

What happens when `/api/items` returns a `404 Not Found` HTML error page?

::code-wrapper{language="typescript"}
```typescript
const res = await fetch('/api/items')
const items = await res.json()
```
::

<details>
<summary>Check your reasoning</summary>

`fetch()` only rejects on network failures (DNS, offline, CORS), **never** on HTTP 4xx/5xx status codes. Because `res.ok` wasn't checked first, `res.json()` tries to parse an HTML `404` page and throws an unhelpful `SyntaxError: Unexpected token '<'`. Always guard with `if (!res.ok) throw new Error(...)` before parsing.

</details>

## Preventing Race Conditions with `AbortController`

When a user types `"v"`, `"vu"`, `"vue"`, three requests leave the browser. If the `"v"` response stalls and arrives *after* `"vue"`, a naive watcher overwrites fresh results with stale ones.

**❌ Naive Watcher (Last-Resolved Wins)**

::code-wrapper{language="typescript"}
```typescript
watch(url, async (nextUrl) => {
  const res = await fetch(nextUrl)
  data.value = await res.json() // stale slow request overwrites newer fast one!
})
```
::

**✅ Pro Composable (`onWatcherCleanup` + `AbortController`)**

In Vue 3.5+, `onWatcherCleanup` cancels the previous `AbortController` automatically whenever the reactive `url` getter changes or the component unmounts:

::code-wrapper{language="typescript" filename="useFetch.ts"}
```typescript
export function useFetch<T>(url: MaybeRefOrGetter<string>) {
  const data = ref<T | null>(null), error = ref<Error | null>(null), loading = ref(false)
  watchEffect(async () => {
    const ctrl = new AbortController()
    onWatcherCleanup(() => ctrl.abort()) // cancels prior in-flight fetch
    loading.value = true; error.value = null
    try {
      const res = await fetch(toValue(url), { signal: ctrl.signal })
      if (!res.ok) throw new Error(`HTTP ${res.status}`)
      data.value = await res.json()
    } catch (e) {
      if ((e as Error).name !== 'AbortError') error.value = e as Error
    } finally {
      if (!ctrl.signal.aborted) loading.value = false
    }
  })
  return { data, error, loading }
}
```
::

Notice two subtle pro details: `AbortError` is ignored because cancellation is intentional, and `loading.value = false` is skipped if `ctrl.signal.aborted` is true so an aborted request does not prematurely hide the spinner of the new request.

## Request Deduplication — Coalescing Concurrent Fetches

If `NavbarAvatar`, `SidebarProfile`, and `SettingsCard` mount in the same render tick and all call `fetch('/api/me')`, the browser fires three identical HTTP requests. Deduplicating caches the **in-flight `Promise`** (not just the final data) and clears it once settled:

::code-wrapper{language="typescript" filename="dedupFetch.ts"}
```typescript
const inflight = new Map<string, Promise<unknown>>()

export function dedupFetch<T>(url: string): Promise<T> {
  if (inflight.has(url)) return inflight.get(url) as Promise<T>

  const req = fetch(url)
    .then((r) => (r.ok ? r.json() : Promise.reject(new Error(`HTTP ${r.status}`))))
    .finally(() => inflight.delete(url)) // evict once settled so future refreshes re-fetch

  inflight.set(url, req)
  return req
}
```
::

## SWR (Stale-While-Revalidate) Caching

Spinners on every route revisit make apps feel sluggish. SWR paints cached data synchronously on frame 1, then silently fetches fresh data in the background when the cache entry is older than `ttl`:

| Cache State | Immediate UI (`data`) | `loading` | Network Action |
|---|---|---|---|
| **Miss** (first visit) | `null` | `true` | Fetch & populate cache |
| **Fresh Hit** (`age < ttl`) | Cached value | `false` | None |
| **Stale Hit** (`age >= ttl`) | Cached value | `false` | Background revalidate & swap |

::code-wrapper{language="typescript" filename="useSWR.ts"}
```typescript
const swrCache = new Map<string, { data: unknown; at: number }>()

export function useSWR<T>(key: MaybeRefOrGetter<string>, ttl = 30_000) {
  const data = ref<T | null>(null), loading = ref(true)
  watchEffect(async () => {
    const url = toValue(key), hit = swrCache.get(url)
    if (hit) {
      data.value = hit.data as T; loading.value = false
      if (Date.now() - hit.at < ttl) return // still fresh
    }
    const res = await fetch(url)
    if (res.ok) swrCache.set(url, { data: (data.value = await res.json()), at: Date.now() })
    loading.value = false
  })
  return { data, loading }
}
```
::

## Cursor Pagination — Appending Without Duplicate Rows

Offset pagination (`?page=2`) skips or duplicates items whenever rows are inserted on the server. Cursor pagination tracks an opaque `nextCursor` token and appends pages cleanly:

::code-wrapper{language="typescript" filename="useCursorPage.ts"}
```typescript
export function useCursorPage<T>(baseUrl: string) {
  const items = ref<T[]>([]) as Ref<T[]>
  const cursor = ref<string | null>(null)
  const hasMore = ref(true)
  const loading = ref(false)

  async function loadNext() {
    if (loading.value || !hasMore.value) return
    loading.value = true
    const qs = cursor.value ? `?cursor=${encodeURIComponent(cursor.value)}` : ''
    const page = await fetch(`${baseUrl}${qs}`).then((r) => r.json())
    items.value.push(...page.items)
    cursor.value = page.nextCursor
    hasMore.value = Boolean(page.nextCursor)
    loading.value = false
  }
  return { items, hasMore, loading, loadNext }
}
```
::

## Optimistic Updates with Rollback

Mutating a todo or like button should feel instantaneous. Snapshot the previous array slice, apply the patch immediately, and restore the snapshot if the server rejects the write:

::code-wrapper{language="typescript" filename="useOptimistic.ts"}
```typescript
export async function toggleTodoOptimistic(todos: Ref<Todo[]>, id: string) {
  const prev = todos.value.map((t) => ({ ...t })) // snapshot before mutation
  todos.value = todos.value.map((t) => (t.id === id ? { ...t, done: !t.done } : t))

  try {
    const res = await fetch(`/api/todos/${id}/toggle`, { method: 'POST' })
    if (!res.ok) throw new Error(`HTTP ${res.status}`)
  } catch (err) {
    todos.value = prev // rollback UI to server truth
    throw err
  }
}
```
::

## Async `<script setup>` & `<Suspense>`

Top-level `await` inside `<script setup>` compiles `setup()` into an `async` function. Vue cannot mount an async child synchronously, so an ancestor `<Suspense>` boundary must coordinate the loading fallback and an `onErrorCaptured` hook must catch rejections:

::code-wrapper{language="html" filename="UserStats.vue"}
```html
<script setup lang="ts">
const res = await fetch('/api/stats')
if (!res.ok) throw new Error('Stats unavailable')
const stats = await res.json()
</script>

<template>
  <p>Active users: {{ stats.active }}</p>
</template>
```
::

::code-wrapper{language="html" filename="DashboardPage.vue"}
```html
<script setup lang="ts">
import { ref, onErrorCaptured } from 'vue'
import UserStats from './UserStats.vue'

const err = ref<Error | null>(null)
onErrorCaptured((e) => { err.value = e as Error; return false })
</script>

<template>
  <p v-if="err" role="alert">{{ err.message }}</p>
  <Suspense v-else>
    <UserStats />
    <template #fallback><p>Loading stats…</p></template>
  </Suspense>
</template>
```
::

## 💡 Tips & Tricks

- **Cleanup**: Prefer `onWatcherCleanup()` (Vue 3.5+) inside `watch` or `watchEffect` — just register it **synchronously before the first `await`**, because Vue loses track of the active watcher context across `await` boundaries.
- **Safety**: Use `AbortSignal.timeout(8000)` or `AbortSignal.any([ctrl.signal, AbortSignal.timeout(8000)])` so hung sockets fail predictably instead of leaving `loading` stuck at `true` forever.
- **Performance**: Run independent requests concurrently with `Promise.all([fetchUser(), fetchPosts()])` inside async `setup()` rather than sequential `await` waterfalls that add round-trip latencies together.

::code-wrapper{language="typescript"}
```typescript
// ❌ Waterfall (300ms + 300ms = 600ms) vs ✅ Parallel (max 300ms)
const [user, posts] = await Promise.all([dedupFetch('/api/user'), dedupFetch('/api/posts')])
```
::

- **Idiom**: Accept `MaybeRefOrGetter<string>` in every data composable and unwrap with `toValue(url)` inside `watchEffect` so callers can pass `'/api/items'`, `urlRef`, or `() => `/api/items/${id.value}`` interchangeably.
- **Operations**: Use exponential backoff with jitter (`2 ** attempt * 500 + Math.random() * 200`) ONLY for transient `502`/`503`/`504` or network errors — never retry `400`/`401`/`422` validation failures.

## ⚠️ Edge Cases & Gotchas

- **Gotcha**: Registering watchers or lifecycle hooks *after* a top-level `await` in `<script setup>` binds them after the synchronous component instance context has exited, causing leaks or missed cleanups. Declare all `watch`, `computed`, and `onMounted` calls **above** the first `await`.
- **Silent Bug**: Resetting `loading.value = false` unconditionally in `finally` causes UI flicker when Request A aborts while Request B is still pending. Guard `finally` with `if (!ctrl.signal.aborted) loading.value = false`.
- **Stale Cursor**: Keeping an old pagination `cursor` when a search filter changes sends the previous query's cursor to a brand-new endpoint query. Watch filter refs and reset `items = []`, `cursor = null`, and `hasMore = true`.
- **SSR Leak**: Module-level `Map` caches (`const cache = new Map()`) in SSR apps (like Nuxt) live in Node/Nitro server memory across *all users*, leaking User A's private payload to User B. Scope caches per request/app instance (`provide` or Nuxt `useState` / `useAsyncData`).
- **Suspense Silence**: `<Suspense>` has no `#error` slot. Without `onErrorCaptured` in an ancestor component, a rejected `await` inside `<script setup>` leaves the fallback stuck or crashes unhandled.

## 🔍 Spot the Bug

Why does changing `category` sometimes flash the empty state or leak the interval timer?

::code-wrapper{language="typescript" filename="PollerBug.ts"}
```typescript
watchEffect(async () => {
  const res = await fetch(`/api/feed?cat=${category.value}`)
  feed.value = await res.json()

  onWatcherCleanup(() => console.log('cleaning up'))
  const id = setInterval(() => refreshFeed(category.value), 5000)
})
```
::

<details>
<summary>Answer</summary>

Two bugs:
1. **`onWatcherCleanup` is called after `await`**: Vue only tracks the active watcher synchronously before the first `await`. Calling `onWatcherCleanup` after `await fetch(...)` throws a warning and never registers cleanup.
2. **Uncleaned `setInterval` & un-aborted `fetch`**: `clearInterval(id)` is never called, spawning a new 5-second timer on every `category` change, and slow fetches aren't aborted.

**Pro Fix** — create the `AbortController`, timer, and `onWatcherCleanup` synchronously at the top of `watchEffect`:

::code-wrapper{language="typescript"}
```typescript
watchEffect(async () => {
  const cat = category.value
  const ctrl = new AbortController()
  const id = setInterval(() => refreshFeed(cat), 5000)
  onWatcherCleanup(() => { ctrl.abort(); clearInterval(id) })

  const res = await fetch(`/api/feed?cat=${cat}`, { signal: ctrl.signal })
  if (res.ok) feed.value = await res.json()
})
```
::

</details>
