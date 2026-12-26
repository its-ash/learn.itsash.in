---
title: "26 — Exercises & Projects"
description: "From beginner to pro."
section: "Practice"
tags: ["exercises", "projects"]
---

# 26 — Exercises & Projects

Reading twenty-five chapters builds vocabulary, but hitting real state-teardown bugs, stale closures, and slow re-renders is what builds Staff-level engineering intuition. A pro pictures every feature below in terms of state ownership, fiber reconciliation identity (`key`), synchronization lifecycles, and network/security boundaries before typing a single JSX tag. Work through these progressive drills and capstone builds—whenever you hit friction, jump back to the linked chapter where the exact runtime mechanism lives.

**Practice goal** · Switch users without retaining the previous shopping cart.

## Quick prediction

What happens to all nested local state inside `<Cart />` (promo draft input, open drawer state, optimistic item counts) when `accountId` changes from `'user_1'` to `'user_2'`?

::code-wrapper{language="javascript"}
```javascript
<Cart key={accountId} />
```
::

<details>
<summary>Check your reasoning</summary>

Changing `key` tells React's reconciler that this `<Cart />` is a brand-new component instance rather than an update to the previous one. React unmounts the old fiber subtree (running all `useEffect` cleanups) and mounts a fresh `<Cart />` with clean initial state—eliminating stale cross-account leaks without writing a single `useEffect` reset.

</details>

## Phase 1: Foundations Drills (Chapters 3–14)

Build all five in a single focused session without looking up syntax unless stuck.

| # | Drill | Core Requirement | Pro Stretch Goal | Chapters |
| :--- | :--- | :--- | :--- | :--- |
| **1** | **Toggle & Reset** | Toggle a button between `"ON"` and `"OFF"` with `useState`. | Add a `"Reset"` button that disables itself whenever state is already `"OFF"`. | [Ch 4](/react/04-state-and-usestate), [Ch 12](/react/12-conditional-rendering-patterns) |
| **2** | **Controlled Greeting** | Controlled input rendering `Hello, {name}!` live as you type. | Hide greeting when trimmed input is empty; derive remaining character budget without extra `useState`. | [Ch 5](/react/05-event-handling), [Ch 14](/react/14-forms-controlled-and-uncontrolled) |
| **3** | **Live RGB Swatch** | Three range sliders (`0–255`) driving a preview box's RGB background. | Compute the `#RRGGBB` hex string and contrast text color purely as derived values during render. | [Ch 3](/react/03-components-and-props), [Ch 4](/react/04-state-and-usestate) |
| **4** | **Keyed Todo List** | Add items with stable `crypto.randomUUID()` IDs and remove any row via `"×"`. | Sync list changes to `localStorage` via a reusable `useLocalStorage` custom hook. | [Ch 11](/react/11-custom-hooks), [Ch 13](/react/13-lists-keys-and-reconciliation) |
| **5** | **Pausable Clock** | Live clock ticking every second via `setInterval` inside `useEffect`. | Add a `12h / 24h` toggle and a `"Pause"` toggle that cleanly clears the timer without drift. | [Ch 6](/react/06-useeffect-and-lifecycle), [Ch 8](/react/08-useref-and-dom-access) |

## Phase 2: Architecture & Hooks Drills (Chapters 6–18)

Pick at least three drills targeting your weakest mental models around closures, context boundaries, and async race conditions.

| # | Drill | Core Requirement | Pro Stretch Goal | Chapters |
| :--- | :--- | :--- | :--- | :--- |
| **6** | **Debounced Search** | Filter 500 items using a `300ms` `useDebounce(query, 300)` hook. | Wrap heavy filtering in `useMemo` and confirm non-matching siblings stay idle in React Profiler. | [Ch 9](/react/09-usememo-and-usecallback), [Ch 11](/react/11-custom-hooks), [Ch 20](/react/20-performance-optimization) |
| **7** | **Accessible Accordion** | Multi-panel accordion where opening one panel closes the previous one. | Compose compound `<Accordion.Item>` children with full keyboard navigation and `aria-expanded`. | [Ch 7](/react/07-usecontext-and-prop-drilling), [Ch 15](/react/15-composition-vs-inheritance) |
| **8** | **Abortable Fetch** | Fetch user details by ID and cancel in-flight requests via `AbortController` on rapid ID switches. | Extract into `useFetch(url)` handling `loading`, `error`, `data`, and ignoring `AbortError` cleanly. | [Ch 6](/react/06-useeffect-and-lifecycle), [Ch 17](/react/17-fetching-data) |
| **9** | **Guarded Theme Context** | Light/dark Context applying `data-theme` to `document.documentElement` + `localStorage`. | Expose `useTheme()` that throws a clear descriptive error whenever called outside `<ThemeProvider>`. | [Ch 7](/react/07-usecontext-and-prop-drilling), [Ch 11](/react/11-custom-hooks) |
| **10** | **Typed Cart Reducer** | `useReducer` cart supporting `add`, `remove`, and `setQty` with derived subtotal. | Convert to TypeScript discriminated unions with an exhaustive `const _exhaustive: never = action` check. | [Ch 10](/react/10-usereducer-and-complex-state), [Ch 23](/react/23-typescript-with-react) |

## Phase 3: Staff-Level Systems Drills (Chapters 20–25)

These five drills test the exact mechanisms that separate senior React specialists from tutorial builders.

1. **Windowed 10,000-Row Table ([Ch 20](/react/20-performance-optimization))**: Compute `startIndex` and `endIndex` from scroll offset + viewport height so the DOM mounts ~25 rows instead of 10,000. *Stretch*: Measure variable row heights dynamically with callback refs.
2. **Optimistic Like Button with Rollback ([Ch 17](/react/17-fetching-data), [Ch 21](/react/21-concurrent-features))**: Increment count instantly on click, simulate a `30%` network failure rate after `800ms`, and roll back cleanly with an accessible `role="alert"` toast on failure.
3. **Polymorphic `<Box as="...">` ([Ch 8](/react/08-useref-and-dom-access), [Ch 23](/react/23-typescript-with-react))**: Type `<Box as="a" href="/docs">` so TypeScript enforces valid `<a>` attributes when `as="a"` and rejects `href` when `as="button"`, including forwarded ref types.
4. **Behavioral Component Test Suite ([Ch 24](/react/24-testing))**: Write 5 Vitest + Testing Library + `userEvent` tests for an editable `<TodoRow />` covering render, toggle, inline edit (`{Enter}` to save, `{Escape}` to cancel), delete, and zero `getByTestId` escapes.
5. **Hardened Markdown Comment Renderer ([Ch 25](/react/25-security))**: Render user Markdown via `DOMPurify` + `dangerouslySetInnerHTML`, and verify in a Vitest test that `<img src=x onerror=alert(1)>` and `<a href="   javascript:alert(1)">` are neutralized.

**❌ Naive Reset Pattern (Watch out for this in your projects!)**

::code-wrapper{language="javascript"}
```javascript
function ProfileEditor({ user }) {
  const [bio, setBio] = useState(user.bio)
  useEffect(() => { setBio(user.bio) }, [user.id]) // Double-renders with stale bio first!
  return <textarea value={bio} onChange={(e) => setBio(e.target.value)} />
}
```
::

**✅ Pro Fix: Resetting subtree identity with `key`**

::code-wrapper{language="javascript"}
```javascript
// Parent resets ProfileEditor cleanly in a single render pass whenever user.id changes
<ProfileEditor key={user.id} user={user} />
```
::

**Why**: Syncing props to local state inside `useEffect` paints one frame with the *old* user's `bio` mixed with the *new* user's props before scheduling a cascading second render. Passing `key={user.id}` discards the old state immediately during reconciliation.

## Capstone Projects

| Project | Tier | Core Architecture | Staff-Level Stretch |
| :--- | :--- | :--- | :--- |
| **1. Cross-Tab Synced Todo App** | Beginner → Intermediate | `useReducer` state + `localStorage` persistence + filter views ([Ch 6](/react/06-useeffect-and-lifecycle), [Ch 10](/react/10-usereducer-and-complex-state)) | Subscribe to browser `storage` events via `useSyncExternalStore` for instant multi-tab sync ([Ch 18](/react/18-context-and-state-management-libraries)) |
| **2. URL-Driven Product Catalog** | Intermediate | React Router detail views + URL search params as single source of truth for filters ([Ch 19](/react/19-routing-react-router)) | Route-level `React.lazy` + `Suspense`, Zustand cart store, and `useDeferredValue` filter transitions ([Ch 18](/react/18-context-and-state-management-libraries), [Ch 21](/react/21-concurrent-features)) |
| **3. Real-Time WebSocket Chat** | Intermediate → Advanced | WebSocket lifecycle hook, auto-scroll pinned only when near bottom, typing status ([Ch 6](/react/06-useeffect-and-lifecycle), [Ch 8](/react/08-useref-and-dom-access)) | Virtualize 5,000+ messages and solve stale closures inside `ws.onmessage` without reconnecting ([Ch 8](/react/08-useref-and-dom-access), [Ch 20](/react/20-performance-optimization)) |
| **4. Accessible Design System** | Advanced | 6 generic TypeScript components (`Button`, `Dialog`, `Tabs`, `Select`, `Tooltip`, `DataTable`) ([Ch 15](/react/15-composition-vs-inheritance), [Ch 23](/react/23-typescript-with-react)) | Portal focus trapping in `Dialog`, Error Boundary isolation, and 100% `userEvent` + ARIA test suite ([Ch 16](/react/16-error-boundaries), [Ch 24](/react/24-testing)) |
| **5. Streaming RSC Publishing App** | Staff Capstone | Server Components for zero-bundle markdown posts + streamed `Suspense` comments island ([Ch 22](/react/22-server-components-and-ssr)) | Strict nonce-based CSP header, DTO boundary (`server-only`), and Core Web Vitals (LCP/INP) audit ([Ch 22](/react/22-server-components-and-ssr), [Ch 25](/react/25-security)) |

## 10-Question Staff Mastery Self-Check

Test yourself closed-book before calling the track complete—if any answer feels fuzzy, jump straight to the linked chapter:

1. **Stale Closures ([Ch 6](/react/06-useeffect-and-lifecycle), [Ch 8](/react/08-useref-and-dom-access))**: Why does an interval inside `useEffect(..., [])` read `count === 0` forever, and when do you fix it with a functional updater (`setCount(c => c + 1)`) versus `useEffectEvent` / a ref?
2. **Memoization Cost ([Ch 9](/react/09-usememo-and-usecallback), [Ch 20](/react/20-performance-optimization))**: Why does wrapping a callback in `useCallback` do nothing for render count if the child receiving it is not wrapped in `React.memo` (or using it in an effect dep array)?
3. **Reconciliation Identity ([Ch 13](/react/13-lists-keys-and-reconciliation))**: What exact DOM and uncontrolled-input bug occurs when you delete item `0` from a list keyed by array index (`key={i}`)?
4. **Context Blast Radius ([Ch 7](/react/07-usecontext-and-prop-drilling), [Ch 18](/react/18-context-and-state-management-libraries))**: Why does putting high-frequency mouse coordinates or typing state into a top-level Context degrade INP, and how do selector-based external stores (`useSyncExternalStore` / Zustand) avoid it?
5. **Concurrent Scheduling ([Ch 21](/react/21-concurrent-features))**: How do `useTransition` and `useDeferredValue` differ when you own the state setter versus when you only receive a fast-changing prop?
6. **RSC Serialization Boundary ([Ch 22](/react/22-server-components-and-ssr))**: Why can a Server Component pass JSX `<ServerChild />` as `children` into a `'use client'` wrapper without turning `ServerChild` into a Client Component?
7. **TypeScript Children & Generics ([Ch 23](/react/23-typescript-with-react))**: Why is `React.ReactNode` strictly preferred over `JSX.Element` for `children`, and why does `<T,>(props: ListProps<T>)` need a trailing comma in `.tsx` files?
8. **Async Testing ([Ch 24](/react/24-testing))**: When do you choose `getByRole`, `queryByRole`, `findByRole`, and `waitForElementToBeRemoved`?
9. **XSS Trust Boundaries ([Ch 25](/react/25-security))**: Name three places in a React codebase where JSX's automatic text escaping will **not** save you from XSS.
10. **Token & Secret Architecture ([Ch 25](/react/25-security))**: Why are `VITE_*` variables and `localStorage` JWTs exposed in the browser, and how does an `HttpOnly` cookie + BFF proxy change the threat model?

## 💡 Tips & Tricks

- **Performance**: Record a real user interaction trace in React DevTools Profiler *before* adding `useMemo`, `useCallback`, or virtualization—measure the actual bottleneck commit first.
- **Architecture**: Keep URL-worthy state (search query, active tab, sort order, pagination page) in URL search params rather than ephemeral `useState` so deep links, refreshes, and browser Back/Forward work out of the box.
- **Workflow**: Build every capstone project with TypeScript `strict: true` and write one integration-level `userEvent` test per user flow as you build, rather than bolting tests on at the end.

## ⚠️ Edge Cases & Gotchas

- **Gotcha**: Defining a child component function *inside* another component's render body (`function Parent() { function Child() { ... } }`) creates a brand-new function reference every render—forcing React to unmount and destroy `Child`'s DOM focus and state on every keystroke!
- **Gotcha**: Mutating state in place (`items.push(newItem); setItems(items)`) keeps the exact same `Object.is` reference, causing React to bail out of re-rendering entirely. Always return new array/object references (`setItems(prev => [...prev, newItem])`).
- **Gotcha**: Firing `fetch` inside `useEffect` without an `AbortController` or `let ignore = false` cleanup guard causes **out-of-order race conditions**, where a slow earlier response overwrites a fast newer response on screen.

## 🔍 Spot the Bug

In Drill #8 (Searchable User Directory), clicking `"Alice"` (slow `900ms` response) and immediately clicking `"Bob"` (fast `100ms` response) briefly shows Bob, then overwrites the screen with Alice `800ms` later:

::code-wrapper{language="javascript"}
```javascript
useEffect(() => {
  fetch(`/api/users/${userId}`)
    .then((r) => r.json())
    .then((data) => setUser(data))
}, [userId])
```
::

<details>
<summary>Answer</summary>

The effect has **no cleanup cancellation**, so when `userId` changes from `'alice'` to `'bob'`, Alice's stale Promise stays alive and calls `setUser(aliceData)` whenever it finishes last.

Pass an `AbortController` signal and abort it in the cleanup function (or track `let active = true` and ignore stale resolutions):

::code-wrapper{language="javascript"}
```javascript
useEffect(() => {
  const controller = new AbortController()
  fetch(`/api/users/${userId}`, { signal: controller.signal })
    .then((r) => r.json())
    .then(setUser)
    .catch((e) => { if (e.name !== 'AbortError') setError(e) })
  return () => controller.abort()
}, [userId])
```
::

</details>
