---
title: "06 — `useEffect` & Lifecycle"
description: "Synchronization, cleanup, dependency arrays."
section: "Intermediate"
tags: ["useeffect", "lifecycle"]
---

# 06 — `useEffect` & Lifecycle

Components render pure snapshots of UI, while the outside world — WebSockets, timers, network sockets, and browser APIs — is stateful and imperative. `useEffect` is React's synchronization bridge: after the browser paints a committed frame, React runs your effect to align external systems with your latest props and state. A pro does not think in class lifecycles (`componentDidMount`); a pro thinks in **start synchronizing** and **stop synchronizing** cycles driven by `Object.is` dependency diffs.

**Practice goal** · Switch subscriptions twice and check cleanup counts.

## Quick prediction

What happens when `id` changes from `1` to `2` in this component?

::code-wrapper{language="javascript"}
```javascript
useEffect(() => subscribe(id), [id])
```
::

<details>
<summary>Check your reasoning</summary>

React only cleans up the previous subscription if `subscribe(id)` returns a cleanup function! If `subscribe` returns an object, promise, or `undefined`, the old listener for `id = 1` leaks and stays active alongside `id = 2`. Always return an explicit teardown arrow `() => unsubscribe(id)`.

</details>

## The Synchronization Lifecycle

`useEffect` runs **asynchronously after the browser paints**, so it never blocks visual updates. The dependency array controls when React tears down the old sync cycle and starts a new one:

| Dependency Array | When the Effect Body Runs | When Cleanup Runs |
|---|---|---|
| `[a, b]` | On mount + after any render where `Object.is(prev, next)` is `false` | Before the next effect re-run **and** on unmount |
| `[]` | Once after initial mount (twice in dev `StrictMode`) | Only on unmount |
| *(omitted)* | After **every** committed render | Before every subsequent effect **and** on unmount |

When `roomId` changes from `'general'` to `'random'`, React paints the new UI first, runs the **previous** render's cleanup (`'general'`), and then runs the **new** render's effect (`'random'`):

::code-wrapper{language="javascript" filename="chat_sync.js"}
```javascript
function ChatRoom({ roomId }) {
  useEffect(() => {
    const socket = connectToRoom(roomId)
    return () => socket.disconnect() // runs before next roomId effect & on unmount
  }, [roomId])

  return <h2>Room: {roomId}</h2>
}
```
::

## Dependency Arrays & `Object.is` Traps

React compares each dependency entry between renders using `Object.is(prevDep, nextDep)`. Primitives compare by value, whereas objects, arrays, and functions compare by **memory reference**.

**❌ Naive Beginner Snippet** — Passing an inline object literal into `deps`:

::code-wrapper{language="javascript"}
```javascript
function Feed({ page }) {
  const options = { page, limit: 20 } // brand-new object reference every render
  useEffect(() => { fetchFeed(options) }, [options]) // re-runs on EVERY render!
}
```
::

**✅ Pro Fix** — Depend on primitive values directly (or construct the object inside the effect):

::code-wrapper{language="javascript"}
```javascript
function Feed({ page }) {
  useEffect(() => {
    fetchFeed({ page, limit: 20 })
  }, [page]) // Object.is(1, 1) === true → only runs when page actually changes
}
```
::

**Why**: `{ page: 1 } !== { page: 1 }` in JavaScript. Creating non-primitive values during render defeats `Object.is` in the Fiber hook list, causing unnecessary re-subscriptions or infinite render loops if the effect also updates state.

## Async Race Conditions & `AbortController`

Network responses do not arrive in the order requests were sent. If a user clicks User 1 (slow 800ms response) and immediately clicks User 2 (fast 100ms response), User 1's response resolves **last** and overwrites User 2's profile on screen.

**❌ Naive Fetch** — No cancellation on dependency change:

::code-wrapper{language="javascript"}
```javascript
useEffect(() => {
  fetch(`/api/users/${userId}`)
    .then(res => res.json())
    .then(setProfile) // stale response from previous userId can win the race!
}, [userId])
```
::

**✅ Pro Fix** — Cancel in-flight requests in cleanup with `AbortController`:

::code-wrapper{language="javascript" filename="abort_fetch.js"}
```javascript
useEffect(() => {
  const controller = new AbortController()
  fetch(`/api/users/${userId}`, { signal: controller.signal })
    .then(res => { if (!res.ok) throw new Error(`HTTP ${res.status}`); return res.json() })
    .then(setProfile)
    .catch(err => { if (err.name !== 'AbortError') setError(err.message) })
  return () => controller.abort() // aborts stale request immediately when userId changes
}, [userId])
```
::

**Why**: When `userId` changes, React invokes the previous effect's cleanup before firing the next fetch. `controller.abort()` rejects the outdated `fetch` promise with an `AbortError`, guaranteeing stale payloads never call `setProfile`. (For non-abortable APIs, track `let ignore = false` inside the effect and set `ignore = true` in cleanup.)

## Debouncing Input Without Extra Libraries

Because cleanup runs before every effect re-execution, `setTimeout` + `clearTimeout` naturally creates a debounce timer that waits until the user pauses typing:

::code-wrapper{language="javascript" filename="debounced_search.js"}
```javascript
useEffect(() => {
  if (!query.trim()) return
  const id = setTimeout(() => onSearch(query), 300)
  return () => clearTimeout(id) // keystroke within 300ms cancels the pending timer
}, [query, onSearch])
```
::

## Anti-Pattern: Effects for Derived State

**❌ Naive Approach** — Syncing derived state with `useState` + `useEffect`:

::code-wrapper{language="javascript"}
```javascript
const [filtered, setFiltered] = useState(items)
useEffect(() => {
  setFiltered(items.filter(i => i.category === filter))
}, [items, filter]) // renders stale list first, paints, then triggers a 2nd render!
```
::

**✅ Pro Fix** — Compute derived data directly during render:

::code-wrapper{language="javascript"}
```javascript
const filtered = items.filter(i => i.category === filter)
```
::

**Why**: Scheduling `setState` inside `useEffect` forces React to commit and paint an outdated frame first, then immediately run a second full render pass. Pure calculations belong in the render body (wrapped in `useMemo` only if profiling proves the calculation is expensive and React Compiler is not active).

## Non-Reactive Callbacks with `useEffectEvent`

Sometimes an effect needs to read the latest prop or state (like an analytics theme) **without** reconnecting whenever that value changes. React 19's `useEffectEvent` extracts non-reactive logic out of the dependency array cleanly:

::code-wrapper{language="javascript" filename="effect_event.js"}
```javascript
import { useEffect, useEffectEvent } from 'react'

function Chat({ roomId, theme }) {
  const onConnected = useEffectEvent(() => showToast(`Joined in ${theme} mode`))
  useEffect(() => {
    const socket = connectToRoom(roomId, onConnected)
    return () => socket.disconnect()
  }, [roomId]) // theme changes never reconnect the socket, yet onConnected reads fresh theme!
}
```
::

## 💡 Tips & Tricks

- **Idiom**: Frame every `useEffect` around the external system being synchronized (DOM listener, WebSocket, timer), never around "when the component mounts". For server state in production apps, prefer TanStack Query or framework loaders over hand-rolled `useEffect` fetches.
- **Performance**: Resetting child state when an `id` prop changes does not need an effect — pass `key={userId}` to the child component and React cleanly remounts fresh state in a single pass.
- **Safety**: Never suppress `eslint-plugin-react-hooks` (`exhaustive-deps`) with `// eslint-disable`. Lying about dependencies creates stale closures; instead, move functions inside the effect, depend on primitives, or use `useEffectEvent`.
- **Debug**: Leave `<StrictMode>` enabled in development. React intentionally mounts → runs cleanup → re-mounts every component once on startup to expose missing teardown logic immediately.

## ⚠️ Edge Cases & Gotchas

- **Gotcha (`async` Effect Callback)**: Passing `async () => {}` directly to `useEffect` is a bug because `async` functions implicitly return a `Promise`, while React expects either `undefined` or a cleanup function. Define and invoke an inner `async` function instead:

::code-wrapper{language="javascript"}
```javascript
useEffect(() => {
  async function load() { setData(await fetchJson(url)) }
  load()
}, [url])
```
::

- **Gotcha (Visual Flicker After Paint)**: `useEffect` fires *after* the browser paints. If your effect reads DOM geometry (`getBoundingClientRect`) and updates layout coordinates, users see a 1-frame jump. Use `useLayoutEffect` for synchronous pre-paint DOM measurement.
- **Gotcha (Infinite Update Loops)**: Reading `count` and calling `setCount(count + 1)` when `[count]` is in `deps` triggers an endless render cycle. Switch to a functional updater so `count` is no longer a dependency:

::code-wrapper{language="javascript"}
```javascript
useEffect(() => {
  const id = setInterval(() => setCount(c => c + 1), 1000)
  return () => clearInterval(id)
}, []) // functional updater always receives latest state without re-creating the interval
```
::

- **Gotcha (User Events in Effects)**: Sending a `POST /api/buy` request inside `useEffect` can double-fire under `StrictMode` or activity restoration. Trigger user-initiated mutations directly inside event handlers (`onClick`, `onSubmit`), never in effects.

## 🔍 Spot the Bug

This live ticker logs `1` every second forever instead of `1, 2, 3...`, and leaks timers if re-mounted:

::code-wrapper{language="javascript" filename="spot_the_bug.js"}
```javascript
function LiveTicker() {
  const [ticks, setTicks] = useState(0)

  useEffect(() => {
    setInterval(() => {
      setTicks(ticks + 1)
    }, 1000)
  }, [])

  return <span>{ticks}</span>
}
```
::

<details>
<summary>Answer</summary>

There are **two bugs**:

1. **Stale closure**: Because `deps` is `[]`, the interval callback closes over the initial render's `ticks` (`0`) forever. Every second it computes `0 + 1` and sets state to `1`.
2. **Missing cleanup**: `setInterval` is never cleared, so unmounting (or `StrictMode`'s dev remount) leaks active background timers.

**Fix**: Use a functional updater `t => t + 1` and return `clearInterval`:

::code-wrapper{language="javascript"}
```javascript
useEffect(() => {
  const id = setInterval(() => setTicks(t => t + 1), 1000)
  return () => clearInterval(id)
}, [])
```
::

</details>
