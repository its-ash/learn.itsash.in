---
title: "17 — Fetching Data"
description: "Effects, loading/error states, aborting requests."
section: "Advanced"
tags: ["fetching", "data"]
---

# 17 — Fetching Data

Network requests violate every assumption of synchronous UI code: responses fail silently on HTTP 500s, arrive out of order when users click quickly, and go stale while tabs sit in the background. Under the hood, synchronizing remote **server state** into local React state requires explicit status state machines, effect cleanup cancellation, and cache deduplication. A pro knows both how to write a race-proof `AbortController` effect from scratch *and* why production apps delegate server-state caching to TanStack Query, SWR, or framework loaders.

**Practice goal** · Prevent an older response from replacing a newer result.

## Quick prediction

What happens in this component or test?

::code-wrapper{language="javascript"}
```javascript
const response = await fetch('/orders/42')
```
::

<details>
<summary>Check your reasoning</summary>

`fetch()` resolves normally on HTTP `404` and `500`! It rejects **only** on network-layer failures (DNS error, offline, CORS block, or `AbortController.abort()`). Always guard with `if (!response.ok) throw new Error(...)` before parsing JSON.

</details>

## Explicit Status Machine Over Boolean Soup

Tracking separate `isLoading`, `data`, and `error` `useState` variables lets impossible states slip through (like `isLoading: false, error: null, data: null` crashing `data.name`). Model fetches with a single `status` union (`'idle' | 'loading' | 'success' | 'error'`).

**❌ Naive `fetch` Effect (Swallows 404s & Races)**

::code-wrapper{language="javascript"}
```javascript
useEffect(() => {
  fetch(`/api/users/${id}`).then(r => r.json()).then(setUser)
}, [id])
```
::

**✅ Pro Race-Proof `AbortController` Effect**

::code-wrapper{language="javascript"}
```javascript
useEffect(() => {
  const ctrl = new AbortController()
  setState({ status: 'loading', data: null, error: null })

  fetch(`/api/users/${id}`, { signal: ctrl.signal })
    .then(r => { if (!r.ok) throw new Error(`HTTP ${r.status}`); return r.json() })
    .then(data => setState({ status: 'success', data, error: null }))
    .catch(err => {
      if (err.name !== 'AbortError') setState({ status: 'error', data: null, error: err })
    })
  return () => ctrl.abort()
}, [id])
```
::

**Why**: If `id` switches rapidly from `1` → `2`, request `1` might take 800ms while request `2` finishes in 100ms. Without `ctrl.abort()` in the cleanup function, request `1` resolves 700ms later and overwrites user `2`'s profile with stale user `1` data! Filtering out `err.name === 'AbortError'` ensures expected cancellations don't flash a false error UI.

## Eliminating Request Waterfalls

Firing dependent `await` calls sequentially inside effects or nested child components sums every round-trip latency (`200ms + 200ms + 200ms = 600ms`). Run independent requests concurrently with `Promise.all` (or `Promise.allSettled` when partial UI degradation is better than total failure):

::code-wrapper{language="javascript"}
```javascript
async function loadDashboard(userId, signal) {
  const get = url => fetch(url, { signal }).then(r => {
    if (!r.ok) throw new Error(`HTTP ${r.status}`)
    return r.json()
  })
  const [user, stats, feed] = await Promise.all([
    get(`/api/users/${userId}`),
    get(`/api/users/${userId}/stats`),
    get(`/api/users/${userId}/feed`),
  ])
  return { user, stats, feed } // total time = max(200ms), not sum(600ms)
}
```
::

## Avoiding Spinner Flash on Fast Networks

Showing a spinner immediately on a 40ms cache hit creates jarring visual flicker. Delay displaying loading chrome by ~200–300ms so fast responses transition instantaneously:

::code-wrapper{language="javascript"}
```javascript
function useDelayedSpinner(isLoading, delayMs = 250) {
  const [visible, setVisible] = useState(false)
  useEffect(() => {
    if (!isLoading) return setVisible(false)
    const t = setTimeout(() => setVisible(true), delayMs)
    return () => clearTimeout(t)
  }, [isLoading, delayMs])
  return visible
}
```
::

## Server-State Libraries: TanStack Query vs. SWR vs. `useEffect`

Hand-rolled `useEffect` fetches hit a steep ceiling once two components read the same endpoint or mutations need to refresh stale views.

| Capability | Raw `useEffect` | TanStack Query (`useQuery`) | SWR (`useSWR`) |
| --- | --- | --- | --- |
| **Request deduplication & shared cache** | Manual | Automatic via `queryKey` | Automatic via key string |
| **Race conditions & Strict Mode double-mount** | Manual `AbortController` | Handled out of the box | Handled out of the box |
| **Mutations & optimistic rollbacks** | Manual | First-class `useMutation` + `onMutate` | `mutate(optimisticData, ...)` |
| **Bundle size & DevTools** | 0 KB | ~13 KB + rich Query DevTools | ~5 KB, minimal API |

::code-wrapper{language="javascript"}
```javascript
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query'

function UserCard({ userId }) {
  const { data, isPending, isFetching, error } = useQuery({
    queryKey: ['user', userId],
    queryFn: ({ signal }) => fetch(`/api/users/${userId}`, { signal }).then(r => {
      if (!r.ok) throw new Error(`HTTP ${r.status}`)
      return r.json()
    }),
    staleTime: 60_000,
  })
  if (isPending) return <Skeleton />
  if (error) return <ErrorBanner error={error} />
  return <div>{isFetching && <SyncDot />}<Profile user={data} /></div>
}
```
::

After a mutation succeeds, invalidate the key so every mounted subscriber refetches fresh server truth automatically:

::code-wrapper{language="javascript"}
```javascript
const qc = useQueryClient()
const saveUser = useMutation({
  mutationFn: body => fetch(`/api/users/${id}`, { method: 'PATCH', body: JSON.stringify(body) }),
  onSuccess: () => qc.invalidateQueries({ queryKey: ['user', id] }),
})
```
::

## Declarative Suspense Fetching (React 18/19)

With `useSuspenseQuery` (or React 19's `use(promise)`), loading and error branches lift out of the component into declarative parent boundaries — `data` is guaranteed non-null on line 1 of render:

::code-wrapper{language="javascript"}
```javascript
function OrderSummary({ orderId }) {
  const { data } = useSuspenseQuery({ queryKey: ['order', orderId], queryFn: () => fetchOrder(orderId) })
  return <h2>Order #{data.number} — ${data.total}</h2>
}
// Parent wraps: <ErrorBoundary fallback={...}><Suspense fallback={<Skeleton />}><OrderSummary /></Suspense></ErrorBoundary>
```
::

## 💡 Tips & Tricks

- **Clarity**: Distinguish **initial load** (`isPending` / no cached data → render `<Skeleton />`) from **background revalidation** (`isFetching` with cached `data` present → keep content interactive and show a subtle top shimmer).
- **Performance**: Forward TanStack Query's `{ signal }` argument (`queryFn: ({ signal }) => fetch(url, { signal })`) so unmounted or superseded queries abort in-flight TCP streams automatically.
- **Operations**: Retry transient 502/503/network errors with exponential backoff (`500ms * 2 ** attempt`), **never** retrying `4xx` client validation/auth errors (`401`, `403`, `404`, `422`).
- **Performance**: Lift data fetching to route loaders or parent containers so child components don't mount one after another and trigger nested fetch waterfalls.

## ⚠️ Edge Cases & Gotchas

- **Gotcha (`async` Function Passed Directly to `useEffect`)**: Writing `useEffect(async () => { ... }, [])` makes the callback return a `Promise` instead of a cleanup function — React rejects it because cleanup functions must be returned synchronously. Define an `async` helper inside the effect or chain `.then()`.
- **Gotcha (Treating `AbortError` as a Real Failure)**: Calling `ctrl.abort()` rejects the `fetch` promise with `DOMException: AbortError`. Without `if (err.name === 'AbortError') return`, every keystroke in a search box flashes your error state!
- **Gotcha (React Strict Mode Double-Fetch in Dev)**: In development, React 18+ runs `setup → cleanup → setup` on mount to surface missing cleanups. Seeing two network requests in DevTools (with the first marked `(canceled)`) proves your `AbortController` cleanup works properly.
- **Gotcha (Object/Array Reference in `useEffect` Deps → Infinite DDoS Loop)**: Passing an inline filter object (`options = { page: 1 }`) into `useEffect(..., [options])` creates a new reference every render, re-firing `fetch` in an infinite loop:

::code-wrapper{language="javascript"}
```javascript
// Depend on primitive fields, not unstable inline object references!
useEffect(() => { /* fetch */ }, [options.page, options.sort])
```
::

- **Gotcha (`res.json()` Crash on Empty `204 No Content` or HTML Proxy Error)**: Calling `res.json()` on a `204` response or an NGINX HTML `502` page throws `SyntaxError: Unexpected end of JSON input`. Check `res.status === 204` or `res.headers.get('content-type')` when endpoints can return empty bodies.

## 🔍 Spot the Bug

A live search box uses `AbortController` to cancel old queries, yet typing `"re"` quickly flashes `"Search failed! The operation was aborted."` between every character:

::code-wrapper{language="javascript"}
```javascript
function LiveSearch({ query }) {
  const [state, setState] = useState({ items: [], error: null })
  useEffect(() => {
    const ctrl = new AbortController()
    fetch(`/api/search?q=${encodeURIComponent(query)}`, { signal: ctrl.signal })
      .then(r => { if (!r.ok) throw new Error(`HTTP ${r.status}`); return r.json() })
      .then(d => setState({ items: d.items, error: null }))
      .catch(e => setState({ items: [], error: e.message }))
    return () => ctrl.abort()
  }, [query])
  return state.error ? <p>Search failed! {state.error}</p> : <List items={state.items} />
}
```
::

<details>
<summary>Answer</summary>

When the user types `"e"` after `"r"`, React runs the previous effect's cleanup (`ctrl.abort()`). Aborting a `fetch` rejects its promise with `err.name === 'AbortError'`. Because `.catch()` unconditionally calls `setState({ items: [], error: e.message })`, the aborted `"r"` request wipes out results and sets an error banner right while `"re"` is in flight — and if `"r"`'s microtask settles weirdly or `"re"` aborts next, the UI flashes `"Search failed!"` on normal typing!

**Fix**: ignore `AbortError` inside `.catch()` so superseded requests exit silently:

::code-wrapper{language="javascript"}
```javascript
.catch(e => {
  if (e.name !== 'AbortError') setState({ items: [], error: e.message })
})
```
::

</details>
