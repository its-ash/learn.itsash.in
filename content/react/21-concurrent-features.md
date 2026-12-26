---
title: "21 — Concurrent Features"
description: "`useTransition`, `useDeferredValue`, Suspense."
section: "Advanced"
tags: ["concurrent", "features"]
---

# 21 — Concurrent Features

Historically, once React started rendering a component tree, it monopolized the main thread until every node finished—freezing text inputs if a 20,000-row table happened to re-render on the same keystroke. Concurrent React changes the scheduler from blocking to **interruptible**: you mark urgent updates (the character appearing in an `<input>`) separately from non-urgent transitions (filtering the table). Under the hood, React prepares the slow tree in memory across small time slices, pauses to let the browser handle fresh keystrokes, and even discards stale in-progress renders if newer input arrives.

**Practice goal** · Keep typing responsive during an expensive filter.

## Quick prediction

What happens in this component or test?

::code-wrapper{language="javascript"}
```javascript
<input
  value={query}
  onChange={e => startTransition(() => setQuery(e.target.value))}
/>
```
::

<details>
<summary>Check your reasoning</summary>

Wrapping a controlled `<input>`'s state setter inside `startTransition` marks the keystroke itself as low-priority! During heavy CPU work, typed characters will visibly lag or drop cursor positions. Always update controlled input state urgently outside `startTransition` and defer only the expensive downstream state or value.

</details>

## Automatic Batching & `flushSync`

React 18+ automatically batches multiple `setState` calls into a **single re-render** everywhere—not just inside React click handlers, but also inside `async/await`, `Promise.then`, `setTimeout`, and native DOM listeners.

::code-wrapper{language="javascript"}
```javascript
async function handleSave() {
  setIsSaving(true)
  try {
    await api.save()
  } finally {
    setLastSaved(Date.now())
    setIsSaving(false) // Batched with setLastSaved -> 1 commit, not 2!
  }
}
```
::

In the rare case you *must* read freshly committed DOM geometry (e.g., scrolling a newly appended chat message into view immediately), opt out of batching with `flushSync`:

::code-wrapper{language="javascript"}
```javascript
import { flushSync } from 'react-dom'

function appendMessage(msg) {
  flushSync(() => setMessages(prev => [...prev, msg]))
  listRef.current?.scrollTo({ top: listRef.current.scrollHeight })
}
```
::

## `useTransition`: Deprioritizing Expensive State Updates

`useTransition` splits an interaction into an urgent state update and an interruptible background transition, returning `isPending` so you can dim stale content instead of flashing a jarring spinner.

::code-wrapper{language="javascript"}
```javascript
function ProductSearch({ catalog }) {
  const [query, setQuery] = useState('')
  const [results, setResults] = useState(catalog)
  const [isPending, startTransition] = useTransition()
  function onChange(e) {
    const next = e.target.value
    setQuery(next) // 1. Urgent: paint keystroke immediately
    startTransition(() => setResults(catalog.filter(p => p.name.includes(next))))
  }
  return (
    <>
      <input value={query} onChange={onChange} />
      <div style={{ opacity: isPending ? 0.6 : 1 }}><Grid items={results} /></div>
    </>
  )
}
```
::

### The `await` Boundary Trap in Transitions

**❌ Naive Async Transition**:

::code-wrapper{language="javascript"}
```javascript
startTransition(async () => {
  const data = await searchApi(query)
  setResults(data) // ❌ After `await`, transition context is lost in React 18 (needs wrap)!
})
```
::

**✅ Pro Fix (Wrap State Setters After `await`)**:

::code-wrapper{language="javascript"}
```javascript
startTransition(async () => {
  const data = await searchApi(query)
  startTransition(() => setResults(data)) // Guarantees transition priority after await
})
```
::

**Why**: JavaScript lacks automatic async context propagation across `await` microtasks, so React 19 supports async Action transitions (`isPending` tracks the promise) while still requiring state updates *after* an `await` to be wrapped in `startTransition` to remain non-blocking transitions.

## `useDeferredValue`: Deferring Props You Don't Own

When you receive a rapidly changing value via props or a third-party hook (where you don't own the `setState` call), `useDeferredValue` gives you a "lagging" copy that updates at transition priority. Pair it with `React.memo` on the slow child!

::code-wrapper{language="javascript"}
```javascript
const SlowList = memo(({ query, items }) => {
  const matches = items.filter(i => i.name.toLowerCase().includes(query.toLowerCase()))
  return <ul>{matches.map(m => <li key={m.id}>{m.name}</li>)}</ul>
})

function SearchPane({ items }) {
  const [query, setQuery] = useState('')
  const deferredQuery = useDeferredValue(query)
  return (
    <>
      <input value={query} onChange={e => setQuery(e.target.value)} />
      <SlowList query={deferredQuery} items={items} />
    </>
  )
}
```
::

**Why `memo` is required**: Without `memo` on `SlowList`, the urgent `setQuery` render immediately re-renders `SlowList` anyway—defeating `useDeferredValue`! With `memo`, React sees `deferredQuery` hasn't changed yet during the urgent render and bails out instantly.

### `useTransition` vs `useDeferredValue`

| Situation | Reach For |
|---|---|
| You call `setState` or trigger a route/tab change / form Action | `useTransition` (`[isPending, startTransition]`) |
| You receive a raw value from props or an external hook | `useDeferredValue(value, initialValue?)` + `memo` child |

## Suspense for Data & Smooth Tab Transitions

Wrapping `<Suspense>` boundaries with `useTransition` tells React: *"If the new tab suspends, keep the current tab visible and interactive instead of jarring the user back to a skeleton spinner."*

::code-wrapper{language="javascript"}
```javascript
function AnalyticsTabs() {
  const [tab, setTab] = useState('overview')
  const [isPending, startTransition] = useTransition()
  return (
    <div>
      <button onClick={() => startTransition(() => setTab('reports'))}>
        Reports {isPending && '…'}
      </button>
      <Suspense fallback={<Skeleton />}>
        {tab === 'overview' ? <Overview /> : <Reports />}
      </Suspense>
    </div>
  )
}
```
::

### Never Throw Uncached Promises Manually

**❌ Naive Render Fetch**:

::code-wrapper{language="javascript"}
```javascript
function BrokenUser({ id }) {
  throw fetch(`/api/users/${id}`) // ❌ Infinite loop! Fresh Promise thrown on every retry
}
```
::

**✅ Pro Fix**: Always use a Suspense-integrated cache (`useSuspenseQuery` in TanStack Query, Relay, or React 19's `use(cachedPromise)`) where the promise reference is deduplicated and cached across render retries.

## Concurrent Rendering Demands Render Purity

Because React can start rendering a transition, pause halfway, **throw that render away**, and start over with newer state, your component body may run multiple times for a single DOM commit.

**❌ Impure Render Mutation**:

::code-wrapper{language="javascript"}
```javascript
let seenCount = 0
function ItemCard({ name }) {
  seenCount++ // ❌ Over-counts whenever React discards an interrupted transition render!
  return <div>{name} (#{seenCount})</div>
}
```
::

**✅ Pro Rule**: Component render bodies and `useMemo` callbacks must be 100% pure functions of props and state. All mutations, subscriptions, and analytics belong in event handlers or `useEffect` (which runs *only* after a render actually commits to the DOM).

## 💡 Tips & Tricks

- **UX**: Wrap tab and client-route switches in `startTransition` when children use `<Suspense>`—React preserves the old screen with a subtle pending state instead of flashing blank skeletons on already-visited shells.
- **Performance**: Remember that transitions **do not reduce total CPU cycles** (unlike debouncing, which skips intermediate calls completely); transitions yield between renders and abort stale React trees on rapid input. Combine debouncing for network calls with `useDeferredValue` for heavy local CPU rendering.
- **Idiom**: Compare `const isStale = query !== deferredQuery` to detect when a `useDeferredValue` render is lagging behind live input and lower opacity to `0.6`.
- **Performance**: Pass React 19's optional second argument `useDeferredValue(value, '')` when you want the initial mount to render a fast empty state first and defer heavy hydration/mount work into a background render.

## ⚠️ Edge Cases & Gotchas

- **Gotcha**: Never wrap a controlled `<input>`'s own state update inside `startTransition`—React treats controlled inputs as synchronous invariants, causing caret jumps and laggy typing.
- **Gotcha**: `useDeferredValue` without `React.memo` (or `useMemo`) around the expensive consumer does **double the work** (rendering once urgently with the old value because the parent re-rendered, and a second time in the background with the new value).
- **Gotcha**: Calling `flushSync` inside a lifecycle method or `useEffect` logs a warning and does nothing; `flushSync` is strictly for event handlers and external callbacks.
- **Gotcha**: Because transitions are interruptible, heavy synchronous loops inside *one single giant component function* (`for (let i = 0; i < 1e7; i++)`) still block the main thread—React can only yield *between* individual component fiber renders, not mid-loop inside JS.

## 🔍 Spot the Bug

A developer uses `useDeferredValue` to keep a search bar snappy while rendering 15,000 `<Row>` components, yet every keystroke still blocks typing just as badly as before. Why?

::code-wrapper{language="javascript"}
```javascript
function SlowList({ filter, items }) {
  const visible = items.filter(i => i.title.includes(filter))
  return <ul>{visible.map(i => <Row key={i.id} item={i} />)}</ul>
}

export default function Search({ items }) {
  const [text, setText] = useState('')
  const deferredText = useDeferredValue(text)
  return (
    <>
      <input value={text} onChange={e => setText(e.target.value)} />
      <SlowList filter={deferredText} items={items} />
    </>
  )
}
```
::

<details>
<summary>Answer</summary>

`SlowList` is **not wrapped in `React.memo`**. When `setText` triggers an urgent render on every keystroke, `Search` re-renders, and because React re-renders un-memoized children unconditionally whenever their parent renders, `SlowList` synchronously re-runs its 15,000-row render during the urgent pass (with the old `deferredText`), and *then* renders a second time when `deferredText` catches up!

**Fix**: Wrap `SlowList` in `memo` (and ensure `items` is referentially stable) so React skips `SlowList` completely during the urgent input render:

::code-wrapper{language="javascript"}
```javascript
const SlowList = memo(function SlowList({ filter, items }) {
  const visible = items.filter(i => i.title.includes(filter))
  return <ul>{visible.map(i => <Row key={i.id} item={i} />)}</ul>
})
```
::

</details>
