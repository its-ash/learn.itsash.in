---
title: "24 — Exercises & Projects"
description: "Capstone projects: Kanban board, real-time WebSocket chat, SSR Nuxt blog, generic TypeScript component library."
section: "Practice"
tags: ["exercises", "projects"]
---

# 24 — Exercises & Projects

Isolated features are easy; real applications break at the seams where reactivity meets network latency, browser storage, server hydration, and type boundaries. These four capstone architectures combine everything you have learned into production-ready blueprints. Under the hood, a Staff Vue engineer treats every feature as an isolated reactive state machine with explicit lifecycle cleanup, deterministic SSR data keys, and zero-overhead compile-time generics.

**Practice goal** · Cancel a pending search and ignore a late response.

## Quick prediction

What happens when the user types rapidly into `search` in this Vue 3.5+ watcher?

::code-wrapper{language="typescript"}
```typescript
watch(search, (q) => {
  const ctrl = new AbortController()
  const id = setTimeout(() => load(q, ctrl.signal), 250)
  onWatcherCleanup(() => { clearTimeout(id); ctrl.abort() })
})
```
::

<details>
<summary>Check your reasoning</summary>

Each keystroke within 250 ms clears the previous debounce timer before `load()` ever fires. If 250 ms already elapsed and a fetch is in flight when the user types again, `ctrl.abort()` cancels that request immediately so a slow older response can never overwrite newer results.

</details>

## Project 1 — Reactive Kanban Board

A Kanban board needs normalized state, O(N) column grouping, atomic card moves, and persistence that does not block the main thread. Beginners often store nested card objects directly inside each column and save synchronously on every mutation.

### State Shape & Derived Grouping

Keep `columns` and `cards` flat so moving a card or editing its title never requires scanning deeply nested arrays. Derive the grouped view with `computed`.

❌ **Naive: Filtering inside the template per column**

::code-wrapper{language="html"}
```html
<div v-for="col in columns" :key="col.id">
  <CardItem v-for="c in cards.filter(x => x.columnId === col.id)" :key="c.id" />
</div>
```
::

✅ **Pro Fix: Single-pass `computed` lookup map**

::code-wrapper{language="typescript" filename="kanban/useBoard.ts"}
```typescript
const cardsByColumn = computed(() => {
  const map = new Map<string, Card[]>(columns.value.map(c => [c.id, []]))
  for (const card of cards.value) map.get(card.columnId)?.push(card)
  for (const list of map.values()) list.sort((a, b) => a.order - b.order)
  return map
})
```
::

**Why**: Filtering inside `v-for` re-runs O(C × N) array allocations on every unrelated component re-render. A `computed` `Map` caches the grouped, sorted lists and only recomputes when `columns` or `cards` actually mutate.

### Atomic Card Movement

When dragging a card across columns, splice its ID into the target position and re-index `order` sequentially so sort order never drifts.

::code-wrapper{language="typescript" filename="kanban/moveCard.ts"}
```typescript
function moveCard(cardId: string, toColId: string, toIdx: number) {
  const card = cards.value.find(c => c.id === cardId)
  const from = columns.value.find(c => c.id === card?.columnId)
  const to = columns.value.find(c => c.id === toColId)
  if (!card || !from || !to) return

  from.cardIds = from.cardIds.filter(id => id !== cardId)
  to.cardIds.splice(toIdx, 0, cardId)
  card.columnId = toColId
  to.cardIds.forEach((id, i) => {
    const item = cards.value.find(c => c.id === id)
    if (item) item.order = i
  })
}
```
::

### Debounced `localStorage` Persistence

❌ **Naive: Synchronous deep watcher on every keystroke**

::code-wrapper{language="typescript"}
```typescript
watch([columns, cards], () => {
  localStorage.setItem('kanban', JSON.stringify({ columns: columns.value, cards: cards.value }))
}, { deep: true })
```
::

✅ **Pro Fix: Debounced persistence with cleanup**

::code-wrapper{language="typescript" filename="kanban/persist.ts"}
```typescript
watch([columns, cards], () => {
  const id = setTimeout(() => {
    const payload = JSON.stringify({ columns: columns.value, cards: cards.value })
    localStorage.setItem('kanban', payload)
  }, 300)
  onWatcherCleanup(() => clearTimeout(id))
}, { deep: true })
```
::

**Why**: `localStorage.setItem` and `JSON.stringify` are synchronous main-thread blockers. Debouncing inside `watch` with `onWatcherCleanup` coalesces rapid card edits or drag events into a single disk write.

---

## Project 2 — Real-Time Chat with WebSocket

A production WebSocket composable must handle connection drops with exponential backoff, buffer or reject sends when disconnected, and tear down cleanly when its owning effect scope is disposed.

### Lifecycle & Exponential Backoff Reconnection

| Event | State Transition | Action |
|---|---|---|
| `onopen` | `connected = true` | Reset `attempts = 0` and clear `error` |
| `onmessage` | Append parsed payload | Push validated message into `messages.value` |
| `onclose` (unexpected) | `connected = false` | Schedule retry in `min(1000 * 2^attempts, 30_000)` ms |
| `onScopeDispose` | `disposed = true` | Cancel retry timer and close socket without reconnecting |

::code-wrapper{language="typescript" filename="chat/useChat.ts"}
```typescript
export function useChat(roomId: string) {
  const messages = ref<ChatMessage[]>([]), connected = ref(false)
  let ws: WebSocket | null = null, timer: ReturnType<typeof setTimeout> | undefined
  let attempts = 0, disposed = false
  function connect() {
    ws?.close()
    ws = new WebSocket(`wss://chat.example.com/rooms/${roomId}`)
    ws.onopen = () => { connected.value = true; attempts = 0 }
    ws.onmessage = (e) => messages.value.push(JSON.parse(e.data))
    ws.onclose = () => {
      connected.value = false
      if (!disposed && attempts < 5) timer = setTimeout(connect, Math.min(1000 * 2 ** attempts++, 30_000))
    }
  }
  onScopeDispose(() => { disposed = true; clearTimeout(timer); ws?.close() })
  connect()
  return { messages, connected }
}
```
::

### Safe Outbound Messaging

Always check `WebSocket.OPEN` before calling `ws.send()`. Calling `send()` while the socket is still in `CONNECTING` (`0`) throws a synchronous `InvalidStateError`.

::code-wrapper{language="typescript" filename="chat/send.ts"}
```typescript
function send(text: string): boolean {
  if (ws?.readyState !== WebSocket.OPEN) return false
  ws.send(JSON.stringify({ text, timestamp: Date.now() }))
  return true
}
```
::

---

## Project 3 — SSR Blog with Nuxt

In Nuxt, dynamic content pages must fetch once on the server, serialize the payload for zero-refetch client hydration, emit reactive SEO tags, and sanitize rendered Markdown against XSS.

### Route-Keyed SSR Fetching

❌ **Naive: Raw `$fetch` or static `useAsyncData` key**

::code-wrapper{language="typescript"}
```typescript
const post = await $fetch(`/api/posts/${route.params.slug}`) // Runs twice: SSR + client!
```
::

✅ **Pro Fix: Reactive getter key in `useAsyncData`**

::code-wrapper{language="typescript" filename="app/pages/blog/[slug].vue"}
```typescript
const route = useRoute()
const { data: post, error } = await useAsyncData(
  () => `post:${route.params.slug}`,
  () => $fetch(`/api/posts/${route.params.slug}`)
)
```
::

**Why**: Calling `$fetch` directly in `<script setup>` executes on the server and *again* during client hydration (double network hit + potential hydration mismatch). `useAsyncData` serializes the SSR response into `window.__NUXT__` and re-fetches automatically when the reactive key getter changes across client routes.

### Reactive SEO & XSS-Safe Markdown

Use getter functions inside `useHead` so meta tags update dynamically on client-side navigation, and always sanitize HTML before binding to `v-html`.

::code-wrapper{language="typescript" filename="app/pages/blog/[slug]-seo.ts"}
```typescript
useHead({
  title: () => post.value?.title ?? 'Post Not Found',
  meta: [{ name: 'description', content: () => post.value?.excerpt ?? '' }],
})

const safeHtml = computed(() =>
  post.value?.content ? DOMPurify.sanitize(marked.parse(post.value.content) as string) : ''
)
```
::

::code-wrapper{language="html" filename="app/pages/blog/[slug]-template.html"}
```html
<article v-if="post">
  <h1>{{ post.title }}</h1>
  <div class="prose" v-html="safeHtml" />
</article>
<p v-else-if="error">Post not found.</p>
```
::

### Nitro Server Endpoint

Server routes in `server/api/` map file names directly to HTTP verbs (`[slug].get.ts` → `GET /api/posts/:slug`) and return structured HTTP errors via `createError`.

::code-wrapper{language="typescript" filename="server/api/posts/[slug].get.ts"}
```typescript
export default defineEventHandler(async (event) => {
  const slug = getRouterParam(event, 'slug')
  const post = await db.prepare('SELECT * FROM posts WHERE slug = ?').get(slug)
  if (!post) throw createError({ statusCode: 404, statusMessage: 'Post not found' })
  return post
})
```
::

---

## Project 4 — Component Library with TypeScript Generics

Vue 3.3+ `<script setup lang="ts" generic="T">` lets you build reusable UI primitives (`DataSelect`, `DataTable`) where TypeScript infers row and key types directly from the props passed at the call site.

### Generic `DataSelect` with `defineModel`

Constrain `T extends { id: string }` so the component knows every item has a unique `id`, while restricting `labelKey` to valid keys of `T`.

::code-wrapper{language="typescript" filename="library/DataSelect.ts"}
```typescript
// Inside <script setup lang="ts" generic="T extends { id: string }">
const props = defineProps<{ items: T[]; labelKey: keyof T; placeholder?: string }>()
const model = defineModel<string>()
const isOpen = ref(false)

const selected = computed(() => props.items.find(i => i.id === model.value) ?? null)
function select(id: string) { model.value = id; isOpen.value = false }
```
::

::code-wrapper{language="html" filename="library/DataSelect.html"}
```html
<div class="data-select">
  <button type="button" @click="isOpen = !isOpen">
    {{ selected ? selected[labelKey] : (placeholder ?? 'Select...') }}
  </button>
  <ul v-if="isOpen">
    <li v-for="item in items" :key="item.id" @click="select(item.id)">
      {{ item[labelKey] }}
    </li>
  </ul>
</div>
```
::

### Generic `DataTable` with `defineSlots` & Immutable Sort

❌ **Naive: Sorting `props.data` in place and untyped slots**

::code-wrapper{language="typescript"}
```typescript
const sorted = computed(() => props.data.sort((a, b) => (a[key] > b[key] ? 1 : -1)))
```
::

✅ **Pro Fix: Copy-before-sort (`toSorted`) + `defineSlots` for typed `#cell`**

::code-wrapper{language="typescript" filename="library/DataTable.ts"}
```typescript
// Inside <script setup lang="ts" generic="T extends Record<string, unknown>">
const props = defineProps<{ data: T[]; columns: { key: keyof T & string; label: string }[] }>()
defineSlots<{ cell(props: { row: T; key: keyof T & string; value: T[keyof T] }): any }>()

const sortBy = ref<(keyof T & string) | null>(null)
const sorted = computed(() => {
  const k = sortBy.value
  return k ? props.data.toSorted((a, b) => (a[k] < b[k] ? -1 : a[k] > b[k] ? 1 : 0)) : props.data
})
```
::

**Why**: `Array.prototype.sort()` mutates the source array in place — violating Vue's one-way data flow and triggering unexpected parent watchers. `toSorted()` returns a fresh sorted shallow copy, and `defineSlots` propagates `T` directly into the parent's `#cell="{ row, value }"` template scope.

::code-wrapper{language="html" filename="library/DataTable.html"}
```html
<table>
  <thead>
    <tr><th v-for="c in columns" :key="c.key" @click="sortBy = c.key">{{ c.label }}</th></tr>
  </thead>
  <tbody>
    <tr v-for="(row, i) in sorted" :key="i">
      <td v-for="c in columns" :key="c.key">
        <slot name="cell" :row="row" :key="c.key" :value="row[c.key]">{{ row[c.key] }}</slot>
      </td>
    </tr>
  </tbody>
</table>
```
::

## 💡 Tips & Tricks

- **Type Safety**: Use `<script setup lang="ts" generic="T extends { id: string }">` with `defineSlots` so consumers get autocomplete on both props and scoped slot variables without manual type casting.
- **Performance**: Debounce `localStorage` writes inside `watch` (250–500 ms) or offload large board state to IndexedDB; synchronous `JSON.stringify` on large reactive graphs drops animation frames during drag-and-drop.
- **Resilience**: Cap WebSocket exponential backoff with jitter (`Math.min(1000 * 2 ** attempts, 30_000) + Math.random() * 250`) so thousands of clients do not stampede your server simultaneously after a deploy.
- **Caching**: Always give Nuxt `useAsyncData` a route-derived getter key (`() => \`post:\${route.params.slug}\``) so navigating from `/blog/a` to `/blog/b` never renders stale cached payload from post A.
- **Idiom**: Use `onScopeDispose` instead of `onUnmounted` inside framework-agnostic composables (`useChat`, `useKanbanBoard`) so cleanup works inside Pinia setup stores and standalone `effectScope()` blocks too.

## ⚠️ Edge Cases & Gotchas

- **Runtime Erasure**: Generic `T` in `<script setup generic="T">` vanishes at compile time. Never attempt `item instanceof T` or runtime type checks on `T`; pass an explicit validator prop or key string when runtime branching is required.
- **Zombie Sockets**: Calling `ws.close()` during unmount still fires `ws.onclose` asynchronously. Without a `disposed` boolean guard, your `onclose` backoff handler will silently spawn a zombie WebSocket in the background!
- **Serialization Loss**: `JSON.stringify` turns `Date` into ISO strings, `Map`/`Set` into `{}`, and drops `undefined` keys. Store plain primitives (`timestamp: number`, `ids: string[]`) in persisted state.
- **SSR 500 Crashes**: If `useAsyncData`'s fetcher throws an unhandled error during SSR, Nuxt aborts rendering unless you handle the `error` ref returned by `useAsyncData` instead of letting an awaited `$fetch` reject raw in setup.
- **HTML5 Drag Trap**: Native `drop` events never fire unless `dragover` explicitly calls `event.preventDefault()`.

::code-wrapper{language="html"}
```html
<section @dragover.prevent @drop="onDrop($event, col.id)" />
```
::

## 🔍 Spot the Bug

A WebSocket chat composable keeps reconnecting in the background even after the user leaves the chat page. Why?

::code-wrapper{language="typescript" filename="WSBug.ts"}
```typescript
let ws: WebSocket | null = null

function connect() {
  ws = new WebSocket(url)
  ws.onclose = () => setTimeout(connect, 1000)
}

onScopeDispose(() => ws?.close())
```
::

<details>
<summary>Answer</summary>

Calling `ws.close()` inside `onScopeDispose` triggers the socket's `onclose` event listener, which schedules `setTimeout(connect, 1000)` and opens a brand-new leaking connection after disposal.

 Guard `onclose` with an explicit `disposed` flag (and clear any pending timer) before closing:

::code-wrapper{language="typescript" filename="WSFixed.ts"}
```typescript
let ws: WebSocket | null = null, disposed = false, timer: ReturnType<typeof setTimeout>

function connect() {
  ws = new WebSocket(url)
  ws.onclose = () => { if (!disposed) timer = setTimeout(connect, 1000) }
}

onScopeDispose(() => { disposed = true; clearTimeout(timer); ws?.close() })
```
::

</details>
