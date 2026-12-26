---
title: "01 — Introduction & Setup"
description: "Toolchain, project scaffolding, mental model."
section: "Foundations"
tags: ["introduction", "setup"]
---

# 01 — Introduction & Setup

In plain DOM code, you manually hunt down HTML elements and mutate them step by step—a fragile approach that turns into spaghetti as soon as multiple UI parts depend on the same data. React flips this upside down with one equation: **`UI = f(state)`**, where components are pure functions that return a lightweight description of the screen. Under the hood, a pro pictures React in two distinct phases: **Render** (calling your component functions to build a virtual element tree) and **Commit** (diffing that tree against the previous one and applying only the exact DOM mutations needed).

**Practice goal** · Understand how React mounts, compiles JSX into element objects, and enforces render purity.

## Quick prediction

What happens immediately on the line after `createRoot(node).render(<App />)` executes?

::code-wrapper{language="javascript"}
```javascript
createRoot(document.getElementById('root')).render(<App />)
console.log(document.querySelector('h1'))
```
::

<details>
<summary>Check your reasoning</summary>

`console.log` may log `null`! With React 18+'s concurrent root (`createRoot`), `.render()` schedules work and can return before child components finish rendering or effects fire. Always inspect or measure mounted DOM inside a `useEffect` or callback `ref`, never synchronously after `.render()`.

</details>

## Declarative vs. Imperative UI

Imperative code tells the browser *how* to mutate existing nodes step by step. Declarative React code describes *what* the UI must look like for the current state, letting React calculate the DOM transition.

| Approach | How You Update a Badge | Failure Mode at Scale |
|---|---|---|
| **Imperative (Vanilla / jQuery)** | Find `.badge`, set `textContent`, toggle `.hidden` class manually in every caller. | Easy to forget one caller and leave the badge out of sync with actual data. |
| **Declarative (React)** | Return `{count > 0 && <span className="badge">{count}</span>}` from state. | Impossible for the badge text and visibility to drift out of sync with `count`. |

**❌ Naive Imperative Thinking Inside React**:

::code-wrapper{language="javascript"}
```javascript
function BadStatus({ isOnline }) {
  useEffect(() => {
    document.getElementById('dot').style.background = isOnline ? 'green' : 'gray'
  }, [isOnline])
  return <span id="dot" />
}
```
::

**✅ Pro Declarative Fix**:

::code-wrapper{language="javascript"}
```javascript
function GoodStatus({ isOnline }) {
  return <span style={{ background: isOnline ? 'green' : 'gray' }} />
}
```
::

**Why**: React owns the DOM nodes it renders. Bypassing React with `document.getElementById` breaks down when multiple `<BadStatus />` instances mount (duplicate IDs) or when React replaces the node during reconciliation and wipes your manual mutation.

## Mounting: `createRoot` vs. `hydrateRoot`

React 18+ mounts through `react-dom/client`, unlocking concurrent rendering, automatic state batching, and transitions.

::code-wrapper{language="javascript" filename="src/main.jsx"}
```javascript
import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import App from './App'

const root = createRoot(document.getElementById('root'))
root.render(<StrictMode><App /></StrictMode>)
```
::

If your server already rendered the HTML (SSR/SSG), attach event listeners without destroying existing DOM nodes using `hydrateRoot`:

::code-wrapper{language="javascript"}
```javascript
import { hydrateRoot } from 'react-dom/client'

hydrateRoot(document.getElementById('root'), <App />)
```
::

## Scaffolding with Vite

Create React App (CRA) is deprecated. Modern single-page React projects use **Vite**, which transforms JSX rapidly via Oxc/esbuild/SWC in dev and bundles optimized chunks for production.

::code-wrapper{language="bash"}
```bash
npm create vite@latest my-app -- --template react-ts
cd my-app && npm install && npm run dev
```
::

A minimal `vite.config.ts` wires up the React fast-refresh plugin:

::code-wrapper{language="typescript" filename="vite.config.ts"}
```typescript
import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'

export default defineConfig({
  plugins: [react()],
  server: { port: 3000, open: true },
})
```
::

Keep your `src/` folder organized around features and clear responsibilities rather than dumping 80 components into one flat directory:

| Path | Responsibility |
|---|---|
| `src/main.tsx` | Entry point: `createRoot`, `StrictMode`, and top-level providers. |
| `src/App.tsx` | Application shell, top-level error boundary, and router setup. |
| `src/features/<domain>/` | Co-located feature components, hooks, API queries, and types. |
| `src/components/ui/` | Reusable design-system primitives (`Button`, `Modal`, `Input`). |
| `src/hooks/` & `src/utils/` | Shared cross-feature custom hooks and pure JS helper functions. |

## What JSX Actually Compiles To (and `$$typeof` Security)

Browsers do not understand JSX. Your build tool transforms every `<Tag>` into a JSX runtime call (`_jsx` in React 17+ automatic runtime, or `React.createElement` classically) that returns a plain JavaScript object:

::code-wrapper{language="javascript"}
```javascript
// What you write:
const el = <h1 className="hero">Hi, {user.name}</h1>

// What React creates in memory at runtime:
const rawObject = {
  $$typeof: Symbol.for('react.transitional.element'), // XSS shield!
  type: 'h1',
  key: null,
  props: { className: 'hero', children: ['Hi, ', user.name] },
}
```
::

Why does `$$typeof` use a `Symbol`? Because **JSON cannot serialize Symbols**. If an attacker tricks your API into returning a malicious JSON object shaped like `{ type: 'script', props: { ... } }` and you render `{apiResponse}`, `JSON.parse` produces an object without the `Symbol`, and React refuses to render it.

## Why `<StrictMode>` Double-Renders in Development

`<StrictMode>` intentionally invokes your component functions **twice** and runs `mount → cleanup → mount` on every `useEffect` in development builds (never in production). It exists to expose impure renders early.

**❌ Impure Render Exposed by `StrictMode`**:

::code-wrapper{language="javascript"}
```javascript
let guestCount = 0

function GuestBadge() {
  guestCount += 1 // Mutates external variable during render!
  return <p>Guest #{guestCount}</p> // Shows #2, #4, #6 in StrictMode!
}
```
::

**✅ Pure Component Fix**:

::code-wrapper{language="javascript"}
```javascript
function GuestBadge({ guestNumber }) {
  return <p>Guest #{guestNumber}</p> // Same input → exact same output
}
```
::

**Why**: Concurrent React may pause, discard, or restart an in-progress render before committing to the DOM. If your render function mutates outer variables or touches `document.title`, abandoned renders corrupt application state.

## 💡 Tips & Tricks

- **Idiom**: Always mount with `createRoot` from `react-dom/client`—legacy `ReactDOM.render` was removed in React 19 and disables concurrent features.
- **Debug**: When `console.log` inside a component fires twice locally, don't remove `<StrictMode>` to hide it—check whether your render or `useEffect` is missing a cleanup function.
- **Architecture**: Keep `main.tsx` boring: mount the root and wrap global providers (`StrictMode`, `QueryClientProvider`, `RouterProvider`). Put real UI and layout inside `App.tsx` or routes so components stay easy to test in isolation.
- **Safety**: Never hand-craft `{ type, props }` objects to pretend they are React elements; let JSX or `createElement` attach the genuine `$$typeof` symbol automatically.
- **Performance**: Prefer the `react-ts` Vite template from day one—TypeScript catches mistyped prop names at zero runtime cost.

## ⚠️ Edge Cases & Gotchas

- **Gotcha**: Calling `createRoot(el)` more than once on the same DOM container throws a warning and corrupts the Fiber root. Store the returned `root` once if you ever need to call `root.render(...)` or `root.unmount()` again.
- **Gotcha**: `"Target container is not a DOM element"` means your JS bundle executed before `<div id="root"></div>` was parsed. Use `<script type="module" src="/src/main.tsx">` (modules defer automatically) inside `index.html`.
- **Gotcha**: In `StrictMode`, an effect that opens a `WebSocket` or `setInterval` without returning a cleanup function immediately leaks **two** active connections on mount:

::code-wrapper{language="javascript"}
```javascript
useEffect(() => {
  const ws = new WebSocket('wss://example.com/live')
  return () => ws.close() // Mandatory: closes the first dev mount cleanly
}, [])
```
::

- **Gotcha**: Hydration mismatches (`hydrateRoot`) happen whenever initial render output differs between server and browser—classic culprits are `new Date().toLocaleTimeString()`, `Math.random()`, or reading `window.innerWidth` during the first render.

## 🔍 Spot the Bug

Why is writing to `document.title` directly inside the component body a subtle production bug?

::code-wrapper{language="javascript"}
```javascript
function UnreadTitle({ unread }) {
  document.title = `(${unread}) Inbox`
  return <span>{unread} unread messages</span>
}
```
::

<details>
<summary>Answer</summary>

`document.title = ...` is an external DOM side effect executing during the **Render** phase instead of after the **Commit** phase. Under concurrent features (like `useTransition`), React may render `<UnreadTitle unread={5} />` in memory to prepare a background transition, then bail out or delay committing it—yet `document.title` has already been mutated to `(5) Inbox` while the screen still shows old UI!

Move external synchronization into `useEffect`, which runs strictly *after* React commits the render to the real DOM:

::code-wrapper{language="javascript"}
```javascript
function UnreadTitle({ unread }) {
  useEffect(() => {
    document.title = `(${unread}) Inbox`
  }, [unread])
  return <span>{unread} unread messages</span>
}
```
::

</details>
