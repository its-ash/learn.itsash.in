---
title: "18 — Context & State Management Libraries"
description: "Redux, Zustand, when Context isn't enough."
section: "Advanced"
tags: ["context", "state", "management", "libraries"]
---

# 18 — Context & State Management Libraries

React Context passes data straight down the component tree without prop drilling, which works well for low-frequency settings like themes or locales. Once high-frequency state enters a shared Context, every consumer re-renders on every update—even if the slice it reads never changed. Staff engineers picture Context as a dependency-injection pipe rather than a state store: you split Contexts first, and reach for external stores (Zustand, Redux Toolkit, Jotai) only when you need selector-based subscriptions or non-React state access.

**Practice goal** · Compare consumer renders with a stable provider value.

## Quick prediction

What happens in this component or test?

::code-wrapper{language="javascript"}
```javascript
<ThemeContext.Provider value={{ theme }}>{children}</ThemeContext.Provider>
```
::

<details>
<summary>Check your reasoning</summary>

`{ theme }` allocates a brand-new object reference every time the parent renders. Every `useContext(ThemeContext)` consumer re-renders even when `theme` itself has not changed. Pass a primitive directly (`value={theme}`) or memoize multi-field objects with `useMemo`.

</details>

## Where Context Alone Starts to Hurt

Context has two structural limits at scale:
1. **All-or-nothing subscriptions**: Every consumer re-renders whenever the Provider's `value` reference changes; there is no built-in selector to watch one field.
2. **React-tree boundary**: You cannot read or mutate Context inside plain utilities, WebSocket callbacks, or non-React analytics modules.

**❌ Naive "God Context" Snippet**:

::code-wrapper{language="javascript"}
```javascript
function AppProvider({ children }) {
  const [theme, setTheme] = useState('light')
  const [notifications, setNotifications] = useState([])
  return (
    <AppContext.Provider value={{ theme, setTheme, notifications, setNotifications }}>
      {children}
    </AppContext.Provider>
  )
}
```
::

**Why it hurts**: Every incoming notification allocates a fresh `value` object and forces every `ThemeToggle` consumer across the app to re-render.

### Fix 1: Split Into Domain Contexts

Split unrelated update frequencies into separate Contexts before adding a third-party dependency.

**✅ Pro Fix**:

::code-wrapper{language="javascript"}
```javascript
function AppProvider({ children }) {
  return (
    <ThemeContext.Provider value={useState('light')}>
      <NotificationContext.Provider value={useState([])}>
        {children}
      </NotificationContext.Provider>
    </ThemeContext.Provider>
  )
}
```
::

### Fix 2: Split Value and Setter Contexts

`useState` and `useReducer` return referentially stable dispatchers. Putting the value and setter in separate Contexts prevents action-only buttons from re-rendering when state changes.

::code-wrapper{language="javascript"}
```javascript
function ThemeProvider({ children }) {
  const [theme, setTheme] = useState('light')
  return (
    <ThemeValueContext.Provider value={theme}>
      <ThemeSetterContext.Provider value={setTheme}>{children}</ThemeSetterContext.Provider>
    </ThemeValueContext.Provider>
  )
}
```
::

Action-only components subscribe solely to `ThemeSetterContext` and never re-render on theme toggles:

::code-wrapper{language="javascript"}
```javascript
function GoDarkButton() {
  const setTheme = useContext(ThemeSetterContext)
  return <button onClick={() => setTheme('dark')}>Dark Mode</button>
}
```
::

### Fix 3: Fine-Grained Subscriptions with `useSyncExternalStore`

React 18's `useSyncExternalStore` is the exact primitive external state libraries build on. It lets components subscribe to an external store and re-render only when a selected slice changes (`Object.is`).

::code-wrapper{language="javascript"}
```javascript
function createStore(initial) {
  let state = initial
  const listeners = new Set()
  return {
    getState: () => state,
    setState: fn => { state = fn(state); listeners.forEach(l => l()) },
    subscribe: l => (listeners.add(l), () => listeners.delete(l)),
  }
}
```
::

Consumers pass a slice selector as `getSnapshot`:

::code-wrapper{language="javascript"}
```javascript
function ThemeToggle({ store }) {
  const theme = useSyncExternalStore(store.subscribe, () => store.getState().theme)
  return <button onClick={() => store.setState(s => ({ ...s, theme: 'dark' }))}>{theme}</button>
}
```
::

## Zustand: Minimal, Selector-Driven Global State

Zustand creates a module-scoped singleton store without requiring a `<Provider>`. Components subscribe via selectors, and external non-React code reads or updates state directly via `.getState()`.

::code-wrapper{language="javascript"}
```javascript
import { create } from 'zustand'

export const useCartStore = create((set, get) => ({
  items: [],
  addItem: item => set(s => ({ items: [...s.items, item] })),
  total: () => get().items.reduce((sum, i) => sum + i.price, 0),
}))
```
::

Non-React code (like a WebSocket listener) updates the store directly:

::code-wrapper{language="javascript"}
```javascript
socket.on('cart:push', item => useCartStore.getState().addItem(item))
```
::

### The Selector Trap in Zustand

**❌ Naive Destructuring**:

::code-wrapper{language="javascript"}
```javascript
function CartBadge() {
  const { items } = useCartStore() // Subscribes to the ENTIRE store!
  return <span>{items.length}</span>
}
```
::

**✅ Pro Fix (Atomic Selector or `useShallow`)**:

::code-wrapper{language="javascript"}
```javascript
import { useShallow } from 'zustand/react/shallow'

function CartBadge() {
  const count = useCartStore(s => s.items.length)
  const { addItem } = useCartStore(useShallow(s => ({ addItem: s.addItem })))
  return <button onClick={() => addItem({ id: 1, price: 9 })}>{count}</button>
}
```
::

**Why**: Calling `useCartStore()` with no selector returns the root state object, causing re-renders on every field update. Returning an inline object literal without `useShallow` allocates a new reference every check and triggers an infinite render loop.

### Zustand Persistence Middleware

`persist` hydrates from storage automatically and `partialize` keeps transient fields out of `localStorage`:

::code-wrapper{language="javascript"}
```javascript
import { create } from 'zustand'
import { persist } from 'zustand/middleware'

export const useAuthStore = create(
  persist(
    set => ({ user: null, token: null, login: (user, token) => set({ user, token }) }),
    { name: 'auth', partialize: state => ({ token: state.token }) }
  )
)
```
::

## Redux Toolkit: Explicit Actions & Reducers

Redux Toolkit (RTK) enforces traceable state transitions via dispatched actions, pure reducers backed by Immer, and time-travel DevTools.

::code-wrapper{language="javascript"}
```javascript
import { createSlice, configureStore } from '@reduxjs/toolkit'

const cartSlice = createSlice({
  name: 'cart',
  initialState: { items: [] },
  reducers: {
    addItem: (state, action) => { state.items.push(action.payload) }, // Immer draft!
  },
})

export const { addItem } = cartSlice.actions
export const store = configureStore({ reducer: { cart: cartSlice.reducer } })
```
::

Components read slices with `useSelector` (strict `===` check on the returned value) and trigger updates via `useDispatch`:

::code-wrapper{language="javascript"}
```javascript
function CartSummary() {
  const count = useSelector(state => state.cart.items.length)
  const dispatch = useDispatch()
  return <button onClick={() => dispatch(addItem({ id: 1 }))}>{count} items</button>
}
```
::

## Jotai: Bottom-Up Atomic State

Jotai models state as composable atoms rather than one top-down object tree—ideal for spreadsheets, node editors, or interdependent form fields.

::code-wrapper{language="javascript"}
```javascript
import { atom, useAtomValue, useSetAtom } from 'jotai'

const itemsAtom = atom([])
const countAtom = atom(get => get(itemsAtom).length) // Derived read-only atom

function CartSummary() {
  const count = useAtomValue(countAtom)
  const setItems = useSetAtom(itemsAtom) // Write-only: never re-renders on item changes!
  return <button onClick={() => setItems(p => [...p, 'x'])}>{count}</button>
}
```
::

## Server State vs Client State

Conflating API responses with local UI state is the #1 architectural bug in React codebases.

| Dimension | Server State (API / DB) | Client State (UI / Drafts) |
|---|---|---|
| **Source of truth** | Remote database (your copy can go stale) | Browser memory (always current) |
| **Core challenges** | Caching, deduping, background refetch, invalidation, retries | Fine-grained subscriptions, cross-tree access |
| **Right tool** | TanStack Query, SWR, RTK Query | `useState`, Context, Zustand, Redux Toolkit, Jotai |

**❌ Naive Pattern**: Fetching inside `useEffect` and dumping API payloads into Zustand or Redux forces you to hand-roll cache invalidation, request deduplication, and race-condition guards.

## State Tool Comparison & Decision Matrix

| Tool | Provider Needed? | Subscription Granularity | Outside-React Access | Best Fit |
|---|---|---|---|---|
| **React Context** | Yes | Coarse (entire Provider value) | No | Theme, locale, auth user, DI clients |
| **Zustand** | No | Fine (selector functions) | `store.getState()` | Fast-changing global UI state with zero ceremony |
| **Redux Toolkit** | Yes | Fine (`useSelector`) | `store.getState()` | Large teams needing strict action logs & DevTools |
| **Jotai** | Optional | Fine (per-atom graph) | `getDefaultStore()` | Fine-grained interdependent / derived values |

## 💡 Tips & Tricks

- **Idiom**: Split one bloated Context into narrow domain Contexts (`ThemeContext`, `ModalContext`) before installing a state library—zero bundle cost often solves the re-render issue completely.
- **Performance**: Pair a `ValueContext` with a `DispatchContext` whenever many components trigger updates without reading state.
- **Architecture**: Keep server cache in TanStack Query / SWR and reserve Zustand / Redux strictly for synchronous client UI state.
- **Idiom**: Use Jotai's `useSetAtom(myAtom)` when a component only writes to an atom so it never subscribes to read updates.
- **Debug**: Name Zustand actions in `devtools` middleware (`set({ items }, false, 'cart/addItem')`) when debugging complex state flows.

## ⚠️ Edge Cases & Gotchas

- **Gotcha**: Passing an un-memoized object literal to `<MyContext.Provider value={{ a, b }}>` creates a new reference on every parent render, forcing every consumer to re-render even when `a` and `b` are unchanged.
- **Gotcha**: RTK's `state.items.push(x)` syntax works *only* inside `createSlice` / `createReducer` because Immer intercepts proxy mutations. Copying that line into `useState` or Zustand mutates state in place and breaks rendering.
- **Gotcha**: Returning a fresh object from a Zustand or Redux selector triggers wasted renders or infinite `useSyncExternalStore` loops:

::code-wrapper{language="javascript"}
```javascript
// ❌ New object every call -> infinite loop in Zustand v5 / React 18+
const data = useCartStore(s => ({ items: s.items, total: s.total }))
```
::

- **Gotcha**: Jotai identifies atoms by object reference, not string keys. Calling `atom(0)` inside a component body creates a brand-new atom every render and wipes state:

::code-wrapper{language="javascript"}
```javascript
const countAtom = atom(0) // ✅ Module scope — stable reference
```
::

- **Gotcha**: Singleton stores (Zustand, module-level Redux stores) leak state across requests if rendered on a Node.js SSR server. Always scope stores per request via Context when server-rendering user-specific state.

## 🔍 Spot the Bug

A `ThemeToggle` button feels sluggish on click even though toggling dark mode should be instant. Why?

::code-wrapper{language="javascript"}
```javascript
function AppProvider({ children }) {
  const [theme, setTheme] = useState('light')
  const [ticker, setTicker] = useState([])
  useEffect(() => {
    const id = setInterval(() => fetchPrices().then(setTicker), 200)
    return () => clearInterval(id)
  }, [])
  return <AppContext.Provider value={{ theme, setTheme, ticker }}>{children}</AppContext.Provider>
}
```
::

<details>
<summary>Answer</summary>

`ticker` updates 5 times per second and shares a single `AppContext.Provider` value object with `theme`. Every 200ms, `AppProvider` allocates a fresh `value` object and forces **every** consumer of `AppContext`—including `ThemeToggle`—to re-render continuously.

**Fix**: Move `ticker` out of `AppContext` (ideally into TanStack Query or its own `TickerContext` / Zustand store) and memoize `ThemeContext`'s value:

::code-wrapper{language="javascript"}
```javascript
const themeValue = useMemo(() => ({ theme, setTheme }), [theme])
return <ThemeContext.Provider value={themeValue}>{children}</ThemeContext.Provider>
```
::

</details>
