---
title: "11 — Routing with Vue Router"
description: "Lazy loading + code splitting, guard composition, scroll restoration, `beforeRouteUpdate`, typed routes."
section: "Intermediate"
tags: ["routing", "vue", "router"]
---

# 11 — Routing with Vue Router

In a Single-Page Application, the URL is your application's most important state container—driving deep links, browser back/forward history, code-split chunk loading, authentication redirects, and scroll restoration. Under the hood, Vue Router 4 intercepts History API transitions, runs an async pipeline of navigation guards against matched route records (`to.matched`), dynamically imports only the JavaScript chunk needed for the target view, and patches `<RouterView>` while reusing existing component instances whenever only dynamic route parameters change.

**Practice goal** · Fetch both the initial route ID and its replacement.

## Quick prediction

What happens in this Vue example?

::code-wrapper{language="typescript"}
```typescript
watch(() => route.params.id, load)
```
::

<details>
<summary>Check your reasoning</summary>

`watch` is **lazy by default**—it skips the initial `route.params.id` when `/users/1` first mounts and only calls `load` after the user navigates to `/users/2`! Pass `{ immediate: true }` (or use `watchEffect`) so `load` runs on both initial mount and subsequent param transitions.

</details>

## Lazy Route Splitting, Props Mode & Scroll Restoration

Never statically `import` every page view at the top of `router/index.ts`—doing so bundles your entire admin dashboard and settings pages into the landing page download. Passing dynamic `() => import(...)` functions tells Vite/Rollup to split each route into an on-demand chunk.

::code-wrapper{language="typescript" filename="router/index.ts"}
```typescript
import { createRouter, createWebHistory } from 'vue-router'

export const router = createRouter({
  history: createWebHistory(import.meta.env.BASE_URL),
  routes: [
    { path: '/', name: 'home', component: () => import('@/views/HomeView.vue') },
    {
      path: '/users/:id',
      name: 'user',
      props: true, // passes route.params.id as a normal `id` prop to UserView!
      meta: { requiresAuth: true },
      component: () => import('@/views/UserView.vue'),
    },
    { path: '/:pathMatch(.*)*', name: 'not-found', component: () => import('@/views/NotFound.vue') },
  ],
  scrollBehavior: (to, _from, saved) => saved ?? (to.hash ? { el: to.hash } : { top: 0 }),
})
```
::

Setting `props: true` decouples `UserView.vue` from `useRoute()`, letting you mount and unit-test `<UserView id="42" />` like any ordinary component.

## Same-Route Param Reuse — Why `onMounted` Doesn't Re-Fire

When navigating from `/users/1` to `/users/2`, Vue Router **reuses** the mounted `UserView` instance for performance rather than tearing down and recreating the DOM. Because the component never unmounts, `onMounted` will not fire again.

**❌ Broken — Fetching Route Params Only Inside `onMounted`**

::code-wrapper{language="typescript" filename="user-fetch-bad.ts"}
```typescript
const route = useRoute()
onMounted(() => fetchUser(route.params.id as string)) // ❌ Stale when clicking /users/1 → /users/2!
```
::

**✅ Pro Fix — Reactive `watch` with `{ immediate: true }` (or `onBeforeRouteUpdate`)**

::code-wrapper{language="typescript" filename="user-fetch-good.ts"}
```typescript
const route = useRoute()
watch(
  () => route.params.id,
  (id) => { if (typeof id === 'string') fetchUser(id) },
  { immediate: true }
)
```
::

**Why**: Watching `() => route.params.id` with `{ immediate: true }` executes once synchronously during initial mount *and* re-runs every time the `:id` parameter changes on the reused component instance.

## Modern Navigation Guards (Return Values, No `next()`)

In Vue Router 4, the legacy `next()` callback argument is deprecated because calling `next()` twice (or forgetting to call it in one `if` branch) hangs navigation permanently. Return values control the pipeline cleanly:

| Guard Return Value | Navigation Effect |
|---|---|
| `undefined` or `true` | Allow navigation to proceed |
| `false` | Cancel navigation (URL reverts if triggered via browser Back) |
| `'/login'` or `{ name: 'login', query: ... }` | Abort current navigation and redirect to target location |

::code-wrapper{language="typescript" filename="router/guards.ts"}
```typescript
import type { Router } from 'vue-router'
import { useAuthStore } from '@/stores/auth'

export function registerAuthGuard(router: Router) {
  router.beforeEach((to) => {
    const auth = useAuthStore()
    if (to.meta.requiresAuth && !auth.isAuthenticated) {
      return { name: 'login', query: { redirect: to.fullPath } }
    }
    if (to.name === 'login' && auth.isAuthenticated) return { name: 'home' }
  })
}
```
::

Because `route.meta` merges parent and child `meta` objects automatically across nested routes, checking `to.meta.requiresAuth` protects an entire `/dashboard/*` subtree when placed on the parent route record.

## End-to-End Type-Safe Routes & `RouteMeta`

By augmenting `vue-router`'s `RouteMeta` and `RouteNamedMap` interfaces (or using `unplugin-vue-router` for file-based auto-generation), TypeScript catches misspelled route names and missing params at compile time.

::code-wrapper{language="typescript" filename="types/router.d.ts"}
```typescript
import 'vue-router'
import type { RouteRecordInfo } from 'vue-router'

declare module 'vue-router' {
  interface RouteMeta {
    requiresAuth?: boolean
    roles?: ('admin' | 'editor')[]
  }
  interface RouteNamedMap {
    home: RouteRecordInfo<'home', '/', Record<never, never>, Record<never, never>>
    user: RouteRecordInfo<'user', '/users/:id', { id: string | number }, { id: string }>
  }
}
```
::

With `RouteNamedMap` active, `router.push({ name: 'user' })` immediately flags a compile error because `params: { id }` is missing.

## 💡 Tips & Tricks

- **UX**: Use `router.replace({ name: 'home' })` instead of `router.push()` after a successful login or OAuth callback so clicking the browser **Back** button doesn't trap the user on `/login` again.
- **Idiom**: Navigate by route `name` (`router.push({ name: 'user', params: { id } })`) rather than hardcoded string interpolation (`'/users/' + id`). Named routes automatically URL-encode parameters and survive URL path refactors.
- **Escape Hatch**: If a view owns complex third-party state that is safer to recreate from scratch on param changes, bind `<RouterView :key="$route.path" />` (use `path`, not `fullPath`, unless query string filters should also destroy the view).
- **Resilience**: Handle Vite/Rollup chunk-load errors after deployments (`router.onError((err, to) => ...)`) by triggering `window.location.assign(to.fullPath)` when a lazy-loaded chunk hash no longer exists on the CDN.

## ⚠️ Edge Cases & Gotchas

- **Gotcha — Route `params` and `query` Are Always Strings (or `string[]`)**: Even on `/users/:id(\\d+)`, `route.params.id` is `"42"`, never `42`—and a repeated query `?tag=a&tag=b` makes `route.query.tag` an **array** `['a', 'b']`! Never assume `typeof route.query.q === 'string'` without normalizing first.
- **Security — Open Redirect Vulnerability on `?redirect=`**: Blindly running `window.location.href = route.query.redirect` after login lets attackers craft `?redirect=https://evil.example`. Ensure redirect targets start with a single `/` (`typeof r === 'string' && r.startsWith('/') && !r.startsWith('//')`) before passing to `router.replace(r)`.
- **Trap — Destructuring `useRoute()` Breaks Reactivity**: `const { params } = useRoute()` extracts a one-time reference that goes stale or detaches primitives (`const { id } = route.params`). Always read `route.params.id` inside `computed(() => route.params.id)` or a watcher getter.
- **Deployment — History Mode 404s on Page Refresh**: `createWebHistory()` uses clean URLs like `/users/42`. Without an NGINX `try_files $uri /index.html` or CDN SPA fallback rule, refreshing `/users/42` hits the static file server directly and returns a `404 Not Found`.
- **Gotcha — Cancelled `router.push()` Resolves Instead of Rejecting**: When a guard returns `false`, `await router.push('/admin')` does **not** throw—it resolves to a `NavigationFailure` object. Check `const failure = await router.push(...); if (isNavigationFailure(failure)) ...` when running post-navigation logic.

## 🔍 Spot the Bug

An auth login handler redirects users back to their requested page after sign-in. What security and runtime bug hides in these 4 lines?

::code-wrapper{language="typescript" filename="LoginRedirectBug.ts"}
```typescript
async function onLoginSuccess() {
  const redirect = route.query.redirect
  if (redirect) window.location.assign(redirect as string)
  else await router.replace('/')
}
```
::

<details>
<summary>Answer</summary>

Two severe bugs:
1. **Open Redirect vulnerability**: If an attacker sends a victim `https://yourapp.com/login?redirect=https://phishing.site` (or protocol-relative `//phishing.site`), `window.location.assign` navigates the authenticated user straight off your domain to the phishing page.
2. **Array query crash & full reload**: If the URL has `?redirect=/a&redirect=/b`, `route.query.redirect` is `['/a', '/b']`, coercing to `"/a,/b"`, and `window.location.assign` triggers a slow full-page reload instead of client-side SPA routing.

**Fix** — validate that `redirect` is a single internal relative path starting with `/` (and not `//`), then use `router.replace`:

::code-wrapper{language="typescript"}
```typescript
const raw = Array.isArray(route.query.redirect) ? route.query.redirect[0] : route.query.redirect
const target = raw && raw.startsWith('/') && !raw.startsWith('//') ? raw : '/'
await router.replace(target)
```
::

</details>
