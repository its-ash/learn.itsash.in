---
title: "16 — Error Boundaries"
description: "Catching render errors, fallback UI."
section: "Advanced"
tags: ["error", "boundaries"]
---

# 16 — Error Boundaries

Without a safety net, a single `undefined.toFixed(2)` inside a minor sidebar widget unmounts your **entire** React application to a blank white screen — React deliberately tears down corrupted UI rather than leaving half-updated state visible. Under the hood, an Error Boundary acts like a `try / catch` block for the **declarative Fiber tree**, intercepting synchronous errors thrown while rendering descendants and swapping that broken subtree for fallback UI. A pro isolates blast radius at route and widget boundaries while handling async and event errors separately at their source.

**Practice goal** · Display an asynchronous save error beside the submit button.

## Quick prediction

What happens in this component or test?

::code-wrapper{language="javascript"}
```javascript
<button onClick={() => { throw new Error('save') }}>Save</button>
```
::

<details>
<summary>Check your reasoning</summary>

Throws outside React's render phase — **no Error Boundary catches it**. The button stays on screen while an uncaught error logs to the console. Handle action failures inside `onClick` with `try / catch` and local error state.

</details>

## What Error Boundaries Catch vs. Miss

Error boundaries are the **one permanent exception** requiring a class component (or the thin `react-error-boundary` wrapper around one), because hooks run *within* a render pass rather than intercepting child Fiber unwinding via `getDerivedStateFromError` and `componentDidCatch`.

| Error Origin | Caught by Error Boundary? | How a Pro Handles It |
| --- | --- | --- |
| Synchronous JSX render (`user.name.trim()`) | **Yes** | Nearest ancestor `<ErrorBoundary>` |
| `useMemo` / `useState` initializer / child lifecycle | **Yes** | Nearest ancestor `<ErrorBoundary>` |
| `React.Suspense` / `use(promise)` rejection | **Yes** | Wrap `<Suspense>` inside `<ErrorBoundary>` |
| Event handlers (`onClick`, `onSubmit`) | **No** | `try / catch` → `setError(err)` (or `showBoundary(err)`) |
| Async callbacks (`fetch().then`, `setTimeout`) | **No** | `.catch()` / `try / catch` → `setError(err)` |
| Error inside the boundary's **own** `render()` | **No** | Bubbles up to the *parent* `<ErrorBoundary>` |

## Anatomy of a Minimal Error Boundary

React splits error recovery across its two engine phases:

1. **`static getDerivedStateFromError(error)`** *(Render Phase — MUST be pure)*: Returns updated state (`{ error }`) so React paints fallback JSX. Never log here (Strict Mode can invoke render-phase methods twice).
2. **`componentDidCatch(error, info)`** *(Commit Phase — side effects allowed)*: Reports `error` plus `info.componentStack` to Sentry/Datadog after the fallback commits.

::code-wrapper{language="javascript"}
```javascript
import { Component } from 'react'

export class ErrorBoundary extends Component {
  state = { error: null }
  static getDerivedStateFromError(error) { return { error } }
  componentDidCatch(error, info) { this.props.onError?.(error, info.componentStack) }
  reset = () => this.setState({ error: null })

  render() {
    const { error } = this.state
    if (!error) return this.props.children
    return typeof this.props.fallback === 'function'
      ? this.props.fallback(error, this.reset)
      : this.props.fallback
  }
}
```
::

## Controlling Blast Radius (Granular Placement)

Wrapping only `<App />` turns every minor widget crash into a fatal full-screen outage. Layer boundaries by criticality:

::code-wrapper{language="javascript"}
```javascript
function DashboardPage() {
  return (
    <ErrorBoundary fallback={<RouteCrashPanel />}>
      <PrimaryMetrics />
      <ErrorBoundary fallback={<p>Feed temporarily unavailable.</p>}>
        <ActivityFeed />
      </ErrorBoundary>
      <ErrorBoundary fallback={null}>
        <PromoChatWidget />
      </ErrorBoundary>
    </ErrorBoundary>
  )
}
```
::

If `<PromoChatWidget />` crashes, `fallback={null}` makes it vanish cleanly while `<PrimaryMetrics />` and `<ActivityFeed />` keep working undisturbed.

## Resetting Without Immediate Re-Crash

Simply flipping `this.state.error` back to `null` re-renders the exact same children with the exact same inputs — often throwing again immediately! Pair retries with `resetKeys` (or a `key` change) and cache cleanup using `react-error-boundary`:

::code-wrapper{language="javascript"}
```javascript
import { ErrorBoundary } from 'react-error-boundary'

function OrderView({ orderId, queryClient }) {
  return (
    <ErrorBoundary
      resetKeys={[orderId]} // auto-resets when user navigates to another order!
      onReset={() => queryClient.resetQueries({ queryKey: ['order', orderId] })}
      fallbackRender={({ error, resetErrorBoundary }) => (
        <div role="alert">
          <p>Failed: {error.message}</p>
          <button onClick={resetErrorBoundary}>Retry</button>
        </div>
      )}
    >
      <OrderDetails orderId={orderId} />
    </ErrorBoundary>
  )
}
```
::

## Handling Event & Async Failures Properly

**❌ Naive Rethrow Inside `.catch()`**

::code-wrapper{language="javascript"}
```javascript
async function handleSave() {
  await saveProfile().catch(err => { throw err }) // unhandled promise rejection, boundary blind!
}
```
::

**✅ Pro Local Action Error State**

::code-wrapper{language="javascript"}
```javascript
function SaveButton({ data }) {
  const [saveErr, setSaveErr] = useState(null)
  async function handleSave() {
    try { setSaveErr(null); await saveProfile(data) }
    catch (err) { setSaveErr(err.message) }
  }
  return (
    <>
      <button onClick={handleSave}>Save</button>
      {saveErr && <span role="alert">{saveErr}</span>}
    </>
  )
}
```
::

**Why**: Event handlers execute on an asynchronous browser task outside React's Fiber render loop. Storing `saveErr` in `useState` keeps the user's unsaved form intact and displays inline feedback right beside the button (or call `useErrorBoundary().showBoundary(err)` only if you *want* to replace the whole region with the boundary fallback).

## 💡 Tips & Tricks

- **Idiom**: Use `react-error-boundary` in production codebases — it provides `resetKeys`, `onReset`, `fallbackRender`, and `useErrorBoundary()` in ~2KB without hand-maintaining class boilerplate.
- **Debug**: Always attach `info.componentStack` to Sentry/Datadog payloads in `componentDidCatch` — minified JS stack traces lose which specific `<Card>` instance failed, whereas `componentStack` prints the exact JSX parent chain.
- **Operations**: Catch `ChunkLoadError` (caused when a new deploy deletes hashed JS bundles an open tab tries to `React.lazy` load) in your route boundary and prompt or trigger a one-time `window.location.reload()`.
- **Safety**: Redact auth tokens, passwords, and PII before serializing component props into telemetry inside `componentDidCatch`.

## ⚠️ Edge Cases & Gotchas

- **Gotcha (Side Effects in `getDerivedStateFromError`)**: Calling `Sentry.captureException(err)` inside `getDerivedStateFromError` fires duplicate alerts under Strict Mode or concurrent aborted renders. Log strictly inside `componentDidCatch`.
- **Gotcha (Dev Overlay Still Appears When Caught)**: In local development builds, frameworks (Vite/Next.js) often pop up an error overlay even when an `<ErrorBoundary>` successfully caught the crash. Close the overlay (or test a production build) to see your fallback UI underneath.
- **Gotcha (`<Suspense>` Inside vs. Outside `<ErrorBoundary>`)**: Always place `<ErrorBoundary>` **outside** `<Suspense>`. If `<ErrorBoundary>` is inside `<Suspense>` and a lazy chunk upload fails, the promise rejection occurs at the `<Suspense>` level above your boundary and escapes uncaught!

::code-wrapper{language="javascript"}
```javascript
<ErrorBoundary fallback={<ChunkFailed />}>
  <Suspense fallback={<Spinner />}><LazyReport /></Suspense>
</ErrorBoundary>
```
::

- **Gotcha (Crashing Fallback UI)**: If your `FallbackComponent` itself throws (e.g., reading `error.response.data.msg` on a `TypeError`), the current boundary cannot catch its own fallback crash — it bubbles up to the parent boundary (or blanks the screen if none exists). Keep fallbacks dead-simple and defensive (`error?.message ?? 'Unexpected error'`).

## 🔍 Spot the Bug

A developer builds a reusable `SafeBoundary`, notices double error tickets appearing in Sentry during development, and wonders why clicking "Try again" crashes the fallback itself when a string is thrown (`throw "offline"`):

::code-wrapper{language="javascript"}
```javascript
class SafeBoundary extends Component {
  state = { err: null }
  static getDerivedStateFromError(err) {
    reportToSentry(err)
    return { err }
  }
  render() {
    return this.state.err
      ? <button onClick={() => this.setState({ err: null })}>{this.state.err.message.toUpperCase()}</button>
      : this.props.children
  }
}
```
::

<details>
<summary>Answer</summary>

Three bugs are packed into this boundary:
1. **Impure `getDerivedStateFromError`**: `reportToSentry(err)` runs during the render phase (invoked twice by React Strict Mode), sending duplicate alerts. Move logging to `componentDidCatch`.
2. **Truthiness Trap**: If code ever throws a falsy value (`throw ""` or `throw 0`), `if (this.state.err)` evaluates to `false` and fails to render fallback UI! Track an explicit boolean `hasError: true`.
3. **Crashing Fallback**: When `throw "offline"` throws a string instead of an `Error` instance, `this.state.err.message` is `undefined`, so `.toUpperCase()` throws a `TypeError` inside `SafeBoundary.render()`, escaping the boundary completely!

**Fix**:

::code-wrapper{language="javascript"}
```javascript
class SafeBoundary extends Component {
  state = { hasError: false, err: null }
  static getDerivedStateFromError(err) { return { hasError: true, err } }
  componentDidCatch(err, info) { reportToSentry(err, info.componentStack) }
  render() {
    if (!this.state.hasError) return this.props.children
    const msg = this.state.err instanceof Error ? this.state.err.message : String(this.state.err)
    return <button onClick={() => this.setState({ hasError: false, err: null })}>Retry ({msg})</button>
  }
}
```
::

</details>
