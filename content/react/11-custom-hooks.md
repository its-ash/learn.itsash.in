---
title: "11 — Custom Hooks"
description: "Extracting and reusing stateful logic."
section: "Intermediate"
tags: ["custom", "hooks"]
---

# 11 — Custom Hooks

Copy-pasting the same `useState` + `useEffect` resize listener, debounced search timer, or `localStorage` sync across six components guarantees six slightly different bugs. Custom hooks let you extract and compose **stateful behavior** into clean, reusable JavaScript functions whose names begin with `use`. Under the hood, there is zero magic boundary: calling a custom hook simply attaches its inner `useState` and `useEffect` slots directly onto the **calling component's Fiber node**, meaning custom hooks share **logic**, never **state**.

**Practice goal** · Share one counter across two controls.

## Quick prediction

If `Toolbar` calls `const a = useCounter()` and `Sidebar` calls `const b = useCounter()`, what happens to `b.count` when `a.increment()` runs?

::code-wrapper{language="javascript"}
```javascript
const a = useCounter(); const b = useCounter()
```
::

<details>
<summary>Check your reasoning</summary>

`b.count` does **not** change! Even inside the *same* component, two calls to `useCounter()` allocate two completely independent `useState` cells in React's hook list. Custom hooks reuse stateful **logic**; to share a single **state** value between controls, lift `useCounter()` to a common parent or provide its return value via Context.

</details>

## Why the `use` Prefix Is Non-Negotiable

React tracks hooks by their **exact call index** on every render (`hook[0]`, `hook[1]`, `hook[2]`). Naming a function `use...` signals `eslint-plugin-react-hooks` (and **React Compiler**) that the function contains hooks and must obey the **Rules of Hooks**:

1. **Top-level only**: Never call a hook inside `if`, `for`, `while`, `try/catch`, or event callbacks.
2. **React callers only**: Call hooks only from React function components or other `use...` custom hooks.

**❌ Naive Helper** — Hiding `useState` inside a non-`use` helper called conditionally:

::code-wrapper{language="javascript"}
```javascript
function formatCurrency(amount) {
  const [locale] = useState('en-US') // linter misses this because name lacks "use"!
  return new Intl.NumberFormat(locale).format(amount)
}
// Calling: if (price > 0) formatCurrency(price) → corrupts Fiber hook indices & crashes!
```
::

**✅ Pro Fix** — Name every hook-calling function `use...` and invoke it unconditionally at the top of the component:

::code-wrapper{language="javascript"}
```javascript
function useCurrencyFormatter() {
  const [locale] = useState('en-US')
  return useCallback((amount) => new Intl.NumberFormat(locale).format(amount), [locale])
}
```
::

## Essential Production Custom Hooks

### 1. `useDebounce` — Taming Rapid Value Churn

Delays propagating fast-changing input (like search keystrokes) until the user pauses for `delay` milliseconds:

::code-wrapper{language="javascript" filename="useDebounce.js"}
```javascript
export function useDebounce(value, delay = 300) {
  const [debounced, setDebounced] = useState(value)

  useEffect(() => {
    const id = setTimeout(() => setDebounced(value), delay)
    return () => clearTimeout(id)
  }, [value, delay])

  return debounced
}
```
::

### 2. `useLocalStorage` — Lazy SSR-Safe Persistence + Cross-Tab Sync

Reads storage lazily once on mount, guards against SSR / private-browsing quota errors, and syncs across browser tabs via the `storage` event:

::code-wrapper{language="javascript" filename="useLocalStorage.js"}
```javascript
export function useLocalStorage(key, initialValue) {
  const [value, setValue] = useState(() => {
    if (typeof window === 'undefined') return initialValue
    try { return JSON.parse(localStorage.getItem(key) ?? 'null') ?? initialValue }
    catch { return initialValue }
  })
  useEffect(() => {
    try { localStorage.setItem(key, JSON.stringify(value)) } catch {}
  }, [key, value])
  useEffect(() => {
    const sync = (e) => { if (e.key === key && e.newValue) setValue(JSON.parse(e.newValue)) }
    window.addEventListener('storage', sync)
    return () => window.removeEventListener('storage', sync)
  }, [key])
  return [value, setValue]
}
```
::

### 3. `useMediaQuery` with `useSyncExternalStore`

For external browser subscriptions (`matchMedia`, `navigator.onLine`, external stores), pros prefer React's `useSyncExternalStore` over `useState` + `useEffect` — it prevents concurrent tearing and accepts an explicit SSR snapshot:

::code-wrapper{language="javascript" filename="useMediaQuery.js"}
```javascript
import { useCallback, useSyncExternalStore } from 'react'

export function useMediaQuery(query, serverFallback = false) {
  const subscribe = useCallback((onChange) => {
    const mql = window.matchMedia(query)
    mql.addEventListener('change', onChange)
    return () => mql.removeEventListener('change', onChange)
  }, [query])

  return useSyncExternalStore(subscribe, () => window.matchMedia(query).matches, () => serverFallback)
}
```
::

## Designing Clean Hook APIs & Return Shapes

| Hook Return Shape | Example | Why Pros Choose It |
|---|---|---|
| 2-item Tuple (`as const` in TS) | `const [isOpen, toggle] = useToggle()` | Easy for callers to rename on destructuring (`[modalOpen, toggleModal]`) |
| Named Object (3+ fields) | `const { data, error, retry } = useQuery(url)` | Callers cherry-pick fields in any order without positional `_` placeholders |

Always stabilize functions returned from custom hooks with `useCallback` — callers frequently pass your hook's returned handlers straight into `useEffect` dependency arrays or `React.memo` children!

::code-wrapper{language="typescript" filename="useToggle.ts"}
```typescript
export function useToggle(initial = false) {
  const [on, setOn] = useState(initial)
  const toggle = useCallback(() => setOn(prev => !prev), [])
  return [on, toggle, setOn] as const
}
```
::

## Composing Small Hooks Into Domain Hooks

Custom hooks shine when small, single-purpose primitives compose into higher-level feature hooks without wrapper hell:

::code-wrapper{language="javascript" filename="useSearchProducts.js"}
```javascript
export function useSearchProducts() {
  const [query, setQuery] = useLocalStorage('recent-search', '')
  const debouncedQuery = useDebounce(query, 350)
  const isCompact = useMediaQuery('(max-width: 640px)')
  return { query, setQuery, debouncedQuery, isCompact }
}
```
::

## 💡 Tips & Tricks

- **Architecture**: Don't extract a custom hook just to wrap every single `useEffect` (`useMountLogger`). Extract hooks when **two or more components** share stateful coordination, or when isolating a self-contained browser API boundary improves readability and testing.
- **TypeScript**: Always append `as const` when returning tuples (`return [value, setValue] as const`); otherwise TypeScript infers `(boolean | (() => void))[]` instead of `[boolean, () => void]`.
- **Testing**: Test custom hooks directly with `renderHook` and `act` from `@testing-library/react` when the hook is a shared library utility; test application-specific hooks through real user interactions on the component using them.
- **Safety**: Guard every `window`, `document`, or `localStorage` access during initial render (`typeof window !== 'undefined'`) or defer browser reads into `useEffect` / `useSyncExternalStore`'s client snapshot so SSR and static prerendering never crash.

## ⚠️ Edge Cases & Gotchas

- **Gotcha (Unstable Object/Callback Arguments Cause Infinite Loops)**: If your custom hook puts an `options` object or `onSuccess` callback parameter directly into an internal `useEffect` dependency array, any caller passing inline `usePoll(url, { interval: 5000 })` triggers an infinite effect loop! Destructure primitive fields (`const { interval = 5000 } = options ?? {}`) or wrap callback args in `useEffectEvent`:

::code-wrapper{language="javascript"}
```javascript
function useInterval(callback, delayMs) {
  const onTick = useEffectEvent(callback) // callers can pass inline () => ... safely!
  useEffect(() => {
    if (delayMs == null) return
    const id = setInterval(() => onTick(), delayMs)
    return () => clearInterval(id)
  }, [delayMs])
}
```
::

- **Gotcha (Returning Un-memoized Action Functions)**: Returning `const reset = () => setState(init)` without `useCallback` creates a new `reset` reference every render. If a consumer writes `useEffect(() => { reset() }, [id, reset])`, that effect fires on **every single render**!
- **Gotcha (Hooks Returning JSX Elements)**: Avoid `useModal()` hooks that return `[ModalComponent, open]` where `ModalComponent` is defined inside the hook body. Defining a component function inside a hook creates a brand-new component type every render, destroying and remounting its DOM and input focus on every state change!

## 🔍 Spot the Bug

A consumer uses `useFetchJson` with an inline headers object, and the browser tab immediately freezes under thousands of network requests per second:

::code-wrapper{language="javascript" filename="spot_the_bug.js"}
```javascript
function useFetchJson(url, options = {}) {
  const [data, setData] = useState(null)
  useEffect(() => {
    fetch(url, options).then(r => r.json()).then(setData)
  }, [url, options])
  return data
}
function Profile({ token }) {
  const user = useFetchJson('/api/me', { headers: { Authorization: token } })
  return <div>{user?.name}</div>
}
```
::

<details>
<summary>Answer</summary>

Here is the infinite loop chain:

1. `Profile` passes an inline object `{ headers: { Authorization: token } }` to `options`.
2. `useFetchJson` completes the first fetch and calls `setData`, triggering a re-render of `Profile`.
3. `Profile` re-executes and creates a **brand-new** `options` object reference.
4. `Object.is(prevOptions, nextOptions)` is `false`, so `useEffect` fires `fetch` again → `setData` → re-render → infinite network DDOS! (Even calling `useFetchJson('/api/me')` with no 2nd arg loops because `options = {}` creates a new default `{}` every render!)

**Fix**: Accept primitive dependencies (or stabilize/serialize headers inside the hook) and cancel in-flight requests with `AbortController`:

::code-wrapper{language="javascript"}
```javascript
function useFetchJson(url, token) {
  const [data, setData] = useState(null)
  useEffect(() => {
    const ctrl = new AbortController()
    fetch(url, { headers: token ? { Authorization: token } : undefined, signal: ctrl.signal })
      .then(r => r.json()).then(setData).catch(e => { if (e.name !== 'AbortError') throw e })
    return () => ctrl.abort()
  }, [url, token])
  return data
}
```
::

</details>
