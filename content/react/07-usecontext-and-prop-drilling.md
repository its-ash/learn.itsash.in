---
title: "07 — `useContext` & Prop Drilling"
description: "Sharing state without threading props."
section: "Intermediate"
tags: ["usecontext", "prop", "drilling"]
---

# 07 — `useContext` & Prop Drilling

Threading `user`, `theme`, or `locale` through five layers of layout components that never read them turns refactors into brittle plumbing exercises. Context lets an ancestor broadcast data across an entire component subtree without intermediate prop forwarding. Under the hood, a Context Provider maintains a dependency list on its Fiber node: whenever its `value` fails `Object.is`, React walks the subtree and schedules a re-render on **every** subscribed consumer — bypassing `React.memo` boundaries along the way.

**Practice goal** · Compare an absent provider with an explicit undefined value.

## Quick prediction

Suppose `const ThemeContext = createContext('dark')`. What is `theme` inside `<ThemeContext.Provider value={undefined}>`?

::code-wrapper{language="javascript"}
```javascript
const theme = useContext(ThemeContext)
```
::

<details>
<summary>Check your reasoning</summary>

`theme` is `undefined`, **not** `'dark'`. The default value passed to `createContext('dark')` is only used when React walks all the way to the root of the Fiber tree and finds **no matching Provider** above the component. Once a Provider exists, its `value` wins literally — unlike JavaScript default parameters (`theme = 'dark'`).

</details>

## Prop Drilling vs Component Composition vs Context

Before reaching for Context, distinguish when intermediate components actually need decoupling versus simple composition:

**❌ Naive Prop Drilling** — Intermediate layout wrappers forced to forward props they don't use:

::code-wrapper{language="javascript"}
```javascript
function App({ user }) { return <Layout user={user} /> }
function Layout({ user }) { return <Sidebar user={user} /> }
function Sidebar({ user }) { return <Avatar user={user} /> } // 3 layers coupled to user
```
::

**✅ Fix 1: `children` Composition** — Often better than Context when `App` already owns the leaf JSX:

::code-wrapper{language="javascript"}
```javascript
function App({ user }) {
  return <Layout><Sidebar><Avatar user={user} /></Sidebar></Layout>
}
```
::

**✅ Fix 2: Context** — Best when distant, arbitrary descendants across many routes need low-frequency ambient state (`auth`, `theme`, `locale`):

::code-wrapper{language="javascript" filename="auth_context.js"}
```javascript
const AuthContext = createContext(undefined)

function App() {
  const [user, setUser] = useState(null)
  const value = useMemo(() => ({ user, setUser }), [user])
  return <AuthContext.Provider value={value}><Layout /></AuthContext.Provider>
}
```
::

*(Note: In React 19+, you can render `<AuthContext value={value}>` directly without `.Provider`.)*

## Guarded Custom Consumer Hooks

Always initialize `createContext(undefined)` and wrap `useContext` in a dedicated hook so missing providers fail loudly with an actionable stack trace instead of `Cannot destructure property 'user' of null`:

::code-wrapper{language="javascript" filename="use_auth.js"}
```javascript
export function useAuth() {
  const ctx = useContext(AuthContext)
  if (ctx === undefined) throw new Error('useAuth must be used inside <AuthProvider>')
  return ctx
}
```
::

## Context Re-render Mechanics & Referential Stability

React compares `prevValue` and `nextValue` on the Provider using `Object.is`. Whenever that check returns `false`, **every** component calling `useContext(ThatContext)` re-renders — even if the consumer is wrapped in `React.memo`.

**❌ Naive Provider** — Inline object literal invalidates every consumer on unrelated parent renders:

::code-wrapper{language="javascript"}
```javascript
function AppShell() {
  const [user, setUser] = useState(null)
  const [sidebarOpen, setSidebarOpen] = useState(false) // unrelated UI state
  return (
    <AuthContext.Provider value={{ user, setUser }}>
      <Main onToggle={() => setSidebarOpen(o => !o)} />
    </AuthContext.Provider>
  )
}
```
::

**✅ Pro Fix** — Isolate provider state into a dedicated wrapper component (and memoize object values):

::code-wrapper{language="javascript" filename="auth_provider.js"}
```javascript
export function AuthProvider({ children }) {
  const [user, setUser] = useState(null)
  const value = useMemo(() => ({ user, setUser }), [user])
  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>
}
```
::

**Why**: Two things protect performance here. First, `useMemo` keeps `value` referentially identical until `user` changes. Second, because `children` is passed into `AuthProvider` as an already-created React element prop from its parent, even when `user` updates, non-consumer components inside `children` bail out automatically!

## Splitting State and Actions Contexts

Even with `useMemo`, combining `{ user, setUser }` in one context means a `<LogoutButton />` that only calls `setUser(null)` still re-renders every time `user.lastSeen` updates. Pros split high-churn state from stable dispatchers:

| Context Pattern | Consumer Re-renders When... | Best For |
|---|---|---|
| Single `{ state, dispatch }` context | Any field in `state` changes | Tiny trees, rare updates (theme toggle) |
| Split `StateContext` + `DispatchContext` | Action-only components **never** re-render on state changes | Auth, modals, toasts, form wizards |
| External store (`useSyncExternalStore` / Zustand) | Only the specific selected slice changes | High-frequency cross-tree state (live tickers, carts) |

::code-wrapper{language="javascript" filename="split_context.js"}
```javascript
const CartStateCtx = createContext(undefined)
const CartDispatchCtx = createContext(undefined)

export function CartProvider({ children }) {
  const [cart, dispatch] = useReducer(cartReducer, [])
  return (
    <CartDispatchCtx.Provider value={dispatch}>
      <CartStateCtx.Provider value={cart}>{children}</CartStateCtx.Provider>
    </CartDispatchCtx.Provider>
  )
}
```
::

Now an `<AddToCartButton />` calling `useContext(CartDispatchCtx)` receives `dispatch` (guaranteed stable by React) and **zero** re-renders when items are added to the cart.

## 💡 Tips & Tricks

- **Architecture**: Reach for component composition (`children` or slot props) before Context when you only need to bypass 1–2 layout wrappers; reserve Context for genuinely ambient or compound-component state (e.g., `<Tabs>` + `<Tab>`).
- **Performance**: Scope Providers to the **lowest common subtree** that needs them rather than piling 15 global providers onto `<App />`.
- **Idiom**: In React 19, `use(ThemeContext)` can also read context — and unlike `useContext`, `use()` is allowed inside `if` blocks and early returns!
- **Safety**: Pair `createContext(undefined)` with a custom `useX()` guard hook so unit tests and Storybook stories immediately tell you which Provider wrapper is missing.

## ⚠️ Edge Cases & Gotchas

- **Gotcha (`React.memo` Does Not Block Context)**: `React.memo` only compares **props**. If a memoized child calls `useContext(UserContext)` and `UserContext` emits a new value reference, React pierces straight through `React.memo` and re-renders the consumer.
- **Gotcha (No Built-in Slice Selectors)**: Calling `const { theme } = useContext(AppSettingsContext)` still re-renders your component when `AppSettingsContext.notifications` changes. Split unrelated domains into separate contexts (`ThemeContext` vs `NotificationsContext`).
- **Gotcha (Consuming in the Same Component That Renders the Provider)**: `useContext` looks **upward** in the Fiber tree above the calling component, never downward into JSX it returns:

::code-wrapper{language="javascript"}
```javascript
function Page() {
  const theme = useContext(ThemeContext) // reads ancestor above Page, NOT 'light' below!
  return <ThemeContext.Provider value="light"><Header /></ThemeContext.Provider>
}
```
::

- **Gotcha (Shadowed Nested Providers)**: Nesting two Providers of the same Context is legal — React resolves to the **nearest** ancestor Provider. This is great for scoped dark-mode cards, and confusing if done accidentally.

## 🔍 Spot the Bug

`<ResetButton />` is wrapped in `React.memo` and takes zero props, yet React DevTools Profiler shows it re-rendering on every single mouse move:

::code-wrapper{language="javascript" filename="spot_the_bug.js"}
```javascript
function Canvas({ children }) {
  const [pos, setPos] = useState({ x: 0, y: 0 })
  const reset = useCallback(() => setPos({ x: 0, y: 0 }), [])
  return (
    <div onMouseMove={e => setPos({ x: e.clientX, y: e.clientY })}>
      <MouseContext.Provider value={{ pos, reset }}>{children}</MouseContext.Provider>
    </div>
  )
}
const ResetButton = memo(() => <button onClick={useContext(MouseContext).reset}>Reset</button>)
```
::

<details>
<summary>Answer</summary>

Even though `reset` is stabilized with `useCallback` and `ResetButton` is wrapped in `memo`, `{ pos, reset }` is a brand-new object literal on every mouse move (`pos` changed). Because `ResetButton` subscribes to `MouseContext`, **any** change to `MouseContext`'s value forces `ResetButton` to re-render — `React.memo` only checks props, not context!

**Fix**: Split `MousePosContext` and `MouseResetContext` (since `pos` changes at 60Hz while `reset` is permanently stable):

::code-wrapper{language="javascript"}
```javascript
<MouseResetContext.Provider value={reset}>
  <MousePosContext.Provider value={pos}>{children}</MousePosContext.Provider>
</MouseResetContext.Provider>
```
::

</details>
