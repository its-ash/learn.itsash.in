---
title: "19 — Routing with React Router"
description: "Client-side navigation, dynamic routes."
section: "Advanced"
tags: ["routing", "react", "router"]
---

# 19 — Routing with React Router

In a multi-page app, the browser tears down the entire document on every click; client-side routing intercepts URL transitions with the History API and swaps only the changed UI subtree. Modern React Router (`createBrowserRouter`) upgrades the router from a passive URL-to-JSX switchboard into a data coordinator: it runs route **loaders** in parallel with lazy code chunks *before* rendering, and automatically revalidates page data after form **actions**. Staff engineers treat the URL as the primary state manager for anything bookmarkable, shareable, or refresh-safe.

**Practice goal** · Resolve a link under a nested settings route.

## Quick prediction

What happens in this component or test?

::code-wrapper{language="javascript"}
```javascript
// Currently viewing /account/profile
<Link to="settings">Settings</Link>
```
::

<details>
<summary>Check your reasoning</summary>

Without a leading slash, `"settings"` resolves relative to the matched route hierarchy (e.g., `/account/settings` if rendered inside the `/account` layout, or `/account/profile/settings` if `/account/profile` is its own parent route). Use an absolute path (`to="/settings"`) for top-level destinations.

</details>

## Data Router Setup: `createBrowserRouter`

Prefer `createBrowserRouter` + `<RouterProvider>` over legacy JSX `<BrowserRouter><Routes>`. Only the data router unlocks loaders, actions, automatic revalidation, and route-scoped `errorElement` boundaries.

::code-wrapper{language="javascript"}
```javascript
import { createBrowserRouter, RouterProvider } from 'react-router-dom'

const router = createBrowserRouter([
  { path: '/', element: <HomePage /> },
  { path: '/about', element: <AboutPage /> },
  { path: '*', element: <NotFound /> }, // Splat catches unmatched URLs
])

export default function App() {
  return <RouterProvider router={router} />
}
```
::

## Declarative `<Link>` vs Imperative `useNavigate`

Use `<Link>` or `<NavLink>` for user clicks so native browser behaviors (middle-click new tab, right-click copy URL, keyboard focus) continue working. Reserve `useNavigate()` strictly for programmatic redirects after async events.

::code-wrapper{language="javascript"}
```javascript
function ProductCard({ product }) {
  const navigate = useNavigate()
  async function buyNow() {
    const order = await createOrder(product.id)
    navigate(`/orders/${order.id}`, { replace: true })
  }
  return (
    <div>
      <Link to={`/products/${product.id}`}>{product.name}</Link>
      <button onClick={buyNow}>Buy</button>
    </div>
  )
}
```
::

Pass `end` to root `<NavLink>` items so `/` does not prefix-match every route in the app:

::code-wrapper{language="javascript"}
```javascript
<NavLink to="/" end className={({ isActive }) => (isActive ? 'active' : '')}>
  Home
</NavLink>
```
::

## Dynamic Segments & `useParams`

Dynamic segments (`:productId`) and splats (`*`) are extracted from the URL string, so **every value in `useParams()` is either a `string` or `undefined`**.

**❌ Naive Comparison**:

::code-wrapper{language="javascript"}
```javascript
const { productId } = useParams()
const featured = products.find(p => p.id === productId) // ❌ 42 === "42" is always false!
```
::

**✅ Pro Fix**:

::code-wrapper{language="javascript"}
```javascript
const { productId } = useParams()
const id = Number(productId)
if (Number.isNaN(id)) throw new Response('Invalid ID', { status: 400 })
```
::

## Nested Layouts & `<Outlet />`

Parent layout routes stay mounted while users navigate between child routes—preserving scroll position, sidebar state, and media playback. `<Outlet />` marks where the matched child renders.

::code-wrapper{language="javascript"}
```javascript
const router = createBrowserRouter([
  {
    path: '/',
    element: <RootLayout />,
    errorElement: <RootError />,
    children: [
      { index: true, element: <HomePage /> },
      { path: 'account', element: <AccountLayout />, children: [
        { index: true, element: <AccountOverview /> },
        { path: 'settings', element: <AccountSettings /> },
      ]},
    ],
  },
])
```
::

Inside `RootLayout`, `<Outlet />` renders `HomePage` at `/` and `AccountLayout` at `/account/*`:

::code-wrapper{language="javascript"}
```javascript
function RootLayout() {
  return (
    <div>
      <SiteNav />
      <main><Outlet /></main>
    </div>
  )
}
```
::

## Loaders: Fetch Before Render (No Waterfall)

Fetching inside `useEffect` creates a render-then-fetch waterfall (`navigate → mount spinner → fetch → render`). Route `loader` functions start fetching immediately on click and pass an `AbortSignal` (`request.signal`) that cancels stale requests if the user clicks elsewhere mid-flight.

::code-wrapper{language="javascript"}
```javascript
async function productLoader({ params, request }) {
  const res = await fetch(`/api/products/${params.productId}`, { signal: request.signal })
  if (res.status === 404) throw new Response('Not Found', { status: 404 })
  if (!res.ok) throw new Response('Upstream error', { status: res.status })
  return res.json()
}

function ProductDetail() {
  const product = useLoaderData() // Already resolved!
  return <h1>{product.name}</h1>
}
```
::

When a route needs multiple independent endpoints, parallelize inside the loader with `Promise.all` rather than awaiting sequentially:

::code-wrapper{language="javascript"}
```javascript
async function dashboardLoader({ request }) {
  const [me, stats] = await Promise.all([
    fetch('/api/me', { signal: request.signal }).then(r => r.json()),
    fetch('/api/stats', { signal: request.signal }).then(r => r.json()),
  ])
  return { me, stats }
}
```
::

## Actions & Automatic Revalidation

Submitting a React Router `<Form method="post">` invokes the route's `action` and **automatically re-runs all active loaders on the page** once the mutation resolves—keeping navbar counts and lists fresh with zero manual cache glue.

::code-wrapper{language="javascript"}
```javascript
async function editProductAction({ params, request }) {
  const body = Object.fromEntries(await request.formData())
  const res = await fetch(`/api/products/${params.id}`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  })
  return res.ok ? { ok: true } : { errors: await res.json() }
}
```
::

Read validation errors via `useActionData()` and pending state via `useNavigation()`:

::code-wrapper{language="javascript"}
```javascript
function EditProduct() {
  const actionData = useActionData()
  const { state } = useNavigation()
  return (
    <Form method="post">
      <input name="name" />
      {actionData?.errors?.name && <p>{actionData.errors.name}</p>}
      <button disabled={state === 'submitting'}>Save</button>
    </Form>
  )
}
```
::

## Scoped Error Boundaries (`errorElement`)

Errors thrown in loaders, actions, or component renders bubble up to the nearest `errorElement`, keeping the outer layout shell interactive while isolating the failed pane.

::code-wrapper{language="javascript"}
```javascript
function ProductError() {
  const err = useRouteError()
  if (isRouteErrorResponse(err)) {
    return <p>{err.status === 404 ? 'Product missing' : err.statusText}</p>
  }
  return <p>Unexpected failure: {err instanceof Error ? err.message : 'Unknown'}</p>
}
```
::

## Three-State Protected Routes

**❌ Naive Two-State Guard (`user | null`)**: Treating `user === null` as logged out flashes `/login` for authenticated users while the initial session check is still in flight.

**✅ Pro Three-State Guard (`loading | authed | guest`)**:

::code-wrapper{language="javascript"}
```javascript
function RequireAuth() {
  const { status } = useAuth()
  const location = useLocation()
  if (status === 'loading') return <Spinner />
  if (status === 'guest') return <Navigate to="/login" state={{ from: location }} replace />
  return <Outlet />
}
```
::

**Why `replace`**: Without `replace`, clicking the browser Back button from `/login` returns to the protected route, which immediately redirects forward to `/login` again in a trap loop.

## Route-Level Code Splitting (`lazy`)

React Router's route `lazy` property loads both the component and its loader on demand in parallel:

::code-wrapper{language="javascript"}
```javascript
const router = createBrowserRouter([
  {
    path: '/admin',
    lazy: () => import('./routes/AdminRoute'), // Exports Component, loader, ErrorBoundary
  },
])
```
::

## URL Search Params (`useSearchParams`)

Store filters, sort order, and pagination in `?sort=price&page=2` rather than `useState` so views survive page reloads and link sharing.

**❌ Naive Keystroke Sync**: Calling `setSearchParams({ q: e.target.value })` on every keystroke pushes dozens of entries onto the browser History stack.

**✅ Pro Fix (Replace History on Continuous Input)**:

::code-wrapper{language="javascript"}
```javascript
function updateFilter(setSearchParams, query) {
  setSearchParams(prev => {
    const next = new URLSearchParams(prev)
    query ? next.set('q', query) : next.delete('q')
    next.set('page', '1') // Reset pagination when filter changes!
    return next
  }, { replace: true })
}
```
::

## 💡 Tips & Tricks

- **Idiom**: Always pass `request.signal` from loaders into `fetch()` so abandoned navigations cancel inflight network requests automatically.
- **Performance**: Split routes using React Router's `lazy: () => import(...)` so non-admin visitors never download admin charts or dependencies.
- **Idiom**: Return validation errors as data (`return { errors }`) from `action` functions instead of throwing—throwing unmounts the form and swaps in `errorElement`, wiping user input.
- **Safety**: Provide a safe fallback when navigating back after login (`navigate(location.state?.from?.pathname || '/dashboard', { replace: true })`) instead of `navigate(-1)`, which leaves your domain if the user opened the link directly.
- **UX**: Reset `page` to `'1'` inside `setSearchParams` whenever a filter or sort parameter changes so users aren't stranded on an empty page 8.

## ⚠️ Edge Cases & Gotchas

- **Gotcha**: Parent layouts do **not** remount when navigating between sibling child routes, and the same route component does **not** remount when `:productId` changes from `/products/1` to `/products/2`. Reset local form draft state with `key={product.id}` on the child form if needed:

::code-wrapper{language="javascript"}
```javascript
function ProductPage() {
  const product = useLoaderData()
  return <ReviewDraftForm key={product.id} productId={product.id} />
}
```
::

- **Gotcha**: `searchParams.get('q')` returns `null` (not `''`) when `?q=` is absent. Calling `searchParams.get('q').trim()` crashes—always coalesce (`(searchParams.get('q') ?? '').trim()`).
- **Gotcha**: `isRouteErrorResponse(err)` only returns `true` when a `Response` object (or `data()` helper) was thrown. Plain `throw new Error('boom')` falls through to standard `Error` handling.
- **Gotcha**: Loaders re-run after every action and on browser back/forward navigation. Never put non-idempotent mutations or page-view analytics side effects inside a loader.

## 🔍 Spot the Bug

When clicking from `/products/1` to `/products/2` over a slow connection, the page keeps displaying Product 1's details with zero visual feedback until Product 2's loader finishes. Why, and how do you give instant feedback?

::code-wrapper{language="javascript"}
```javascript
function ProductDetail() {
  const product = useLoaderData()
  return (
    <article>
      <h1>{product.name}</h1>
    </article>
  )
}
```
::

<details>
<summary>Answer</summary>

Data routers intentionally keep the current route rendered on screen while the next route's loader runs in the background (avoiding jarring full-screen white flashes). Until `/products/2`'s loader resolves, `useLoaderData()` still holds Product 1's payload.

**Fix**: Read `useNavigation().state` to dim the stale view or show a progress bar while `state === 'loading'`:

::code-wrapper{language="javascript"}
```javascript
function ProductDetail() {
  const product = useLoaderData()
  const { state } = useNavigation()
  return <article style={{ opacity: state === 'loading' ? 0.5 : 1 }}><h1>{product.name}</h1></article>
}
```
::

</details>
