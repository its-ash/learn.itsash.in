---
title: "16 — Teleport & Suspense"
description: "Teleport stacking context escape, `disabled` prop, nested Suspense boundaries, async error handling, SSR-safe teleport."
section: "Advanced"
tags: ["teleport", "suspense"]
---

# 16 — Teleport & Suspense

Complex interfaces constantly hit two tree mismatches: **spatial mismatches** (a modal belongs logically inside a deeply nested card, yet CSS `overflow: hidden` or `transform` clips its DOM node) and **temporal mismatches** (three child components fetch data asynchronously and otherwise pop in at jarring, staggered times). `<Teleport>` decouples physical DOM placement from Vue's logical VNode hierarchy, while `<Suspense>` coordinates an entire subtree of async dependencies behind a single unified loading transition.

**Practice goal** · Check injection inside a teleported dialog.

## Quick prediction

`SidebarCard` calls `provide('theme', 'midnight')` and renders a `<Teleport to="body"><SettingsDialog /></Teleport>`. What does `inject('theme')` return inside `SettingsDialog`?

::code-wrapper{language="html"}
```html
<!-- Inside SidebarCard.vue (which provides 'theme' = 'midnight') -->
<Teleport to="body">
  <SettingsDialog />
</Teleport>
```
::

<details>
<summary>Check your reasoning</summary>

It returns **`'midnight'`**. `<Teleport>` only alters where the real DOM nodes are appended (`document.body`). Inside Vue's virtual component tree, `SettingsDialog` remains a direct child of `SidebarCard`, so `provide`/`inject`, props, and emitted Vue events work identically to in-place rendering.

</details>

## `<Teleport>` — Escaping CSS Stacking Contexts

Any ancestor CSS rule with `overflow: hidden`, `transform`, `filter`, `perspective`, or `backdrop-filter` creates a new browser **stacking context** and Containing Block—trapping `position: fixed` and `z-index: 9999` inside that box!

**❌ Naive In-Place Modal (Clipped by Transformed Ancestor)**

::code-wrapper{language="html"}
```html
<div class="card" style="overflow: hidden; transform: translateZ(0)">
  <!-- position: fixed is trapped relative to .card, NOT the viewport! -->
  <div v-if="open" class="fixed inset-0 z-50">Clipped Modal</div>
</div>
```
::

**✅ Pro `<Teleport>` Escape**

::code-wrapper{language="html" filename="BaseModal.vue"}
```html
<script setup lang="ts">
defineProps<{ open: boolean; inline?: boolean }>()
const emit = defineEmits<{ close: [] }>()
</script>

<template>
  <Teleport to="body" :disabled="inline">
    <div v-if="open" role="dialog" aria-modal="true" class="modal-backdrop" @click.self="emit('close')">
      <div class="modal-panel"><slot /></div>
    </div>
  </Teleport>
</template>
```
::

Setting `:disabled="isMobileInline"` toggles smoothly between portaling to `<body>` and rendering inline in its original slot without unmounting and losing inner form state!

## Same-Cycle Targets with `<Teleport defer>` (Vue 3.5+)

Prior to Vue 3.5, `<Teleport to="#drawer-slot">` failed if `#drawer-slot` was rendered by Vue *later in the same component or render tick*, because `#drawer-slot` wasn't in `document` yet when `<Teleport>` mounted. Adding `defer` waits until the current render cycle finishes mounting before resolving the target:

::code-wrapper{language="html" filename="DeferredTeleport.vue"}
```html
<template>
  <!-- Works in Vue 3.5+ even though #toolbar-portal appears below it! -->
  <Teleport defer to="#toolbar-portal">
    <button>Export CSV</button>
  </Teleport>

  <header id="toolbar-portal" />
</template>
```
::

## `<Suspense>` — Coordinating Async Subtrees

Without `<Suspense>`, three child components that each load data display three separate spinners that pop in randomly (layout shift city). `<Suspense>` tracks every async descendant—components with top-level `await` in `<script setup>` or `defineAsyncComponent`—and holds the `#fallback` until the entire boundary resolves:

::code-wrapper{language="html" filename="ProfileBoundary.vue"}
```html
<script setup lang="ts">
const error = ref<Error | null>(null), retryKey = ref(0)
onErrorCaptured((err) => { error.value = err as Error; return false })
</script>

<template>
  <div v-if="error" role="alert">
    <p>{{ error.message }}</p>
    <button @click="error = null; retryKey++">Retry</button>
  </div>
  <Suspense v-else :timeout="150">
    <div :key="retryKey">
      <AsyncUserHeader />
      <AsyncBillingSummary />
    </div>
    <template #fallback><ProfileSkeleton /></template>
  </Suspense>
</template>
```
::

Incrementing `retryKey` forces Vue to discard the failed child subtree and re-execute its async `setup()`.

## Nested `<Suspense>` & Router Transition Order

If `AsyncRecommendations` takes 3 seconds while `AsyncArticle` takes 80ms, putting both in one `<Suspense>` blocks the article for 3 seconds. Add a **nested `<Suspense>`** around slow secondary panels so primary content paints immediately:

::code-wrapper{language="html" filename="ArticleLayout.vue"}
```html
<template>
  <Suspense>
    <main>
      <AsyncArticle />
      <Suspense>
        <AsyncRecommendations />
        <template #fallback><SidebarSkeleton /></template>
      </Suspense>
    </main>
    <template #fallback><ArticleSkeleton /></template>
  </Suspense>
</template>
```
::

When combining `<RouterView>`, `<Transition>`, `<KeepAlive>`, and `<Suspense>`, Vue requires a strict nesting order so transitions animate resolved views and cached views preserve state:

| Outer → Inner Order | Responsibility |
|---|---|
| 1. `<RouterView v-slot="{ Component }">` | Supplies current route component |
| 2. `<Transition mode="out-in">` | Animates outgoing/incoming view |
| 3. `<KeepAlive>` | Caches resolved component instances |
| 4. `<Suspense>` → `<component :is="Component">` | Awaits async `setup()` inside the boundary |

## 💡 Tips & Tricks

- **UX Polish (`timeout` prop)**: When swapping the root child inside an *already-resolved* `<Suspense>` (e.g., navigating routes), Vue keeps showing the previous content briefly and only switches to `#fallback` if the new async child takes longer than `:timeout="200"` ms—eliminating jarring skeleton flashes on fast connections!
- **Events**: Listen to `@pending`, `@resolve`, and `@fallback` on `<Suspense>` to drive a top navigation progress bar without coupling child components to global loading stores.
- **Stacking Order**: Multiple active `<Teleport to="#toast-root">` components append their DOM nodes into `#toast-root` in mount order (FIFO), making distributed toast or notification queues effortless.
- **Accessibility**: Moving a modal to `<body>` fixes CSS clipping, **not** keyboard focus. Trap `Tab` focus inside the modal, restore focus to the trigger button on close, and set `inert` on your `#app` root while a modal is open.

## ⚠️ Edge Cases & Gotchas

- **DOM vs Vue Event Bubbling**: Native DOM events (`click`, `keydown`) bubble through the **real DOM tree** (from teleported content up to `<body>`), whereas Vue component emits (`emit('save')`) follow the **Vue VNode tree**! Watch out for global `document` click-outside handlers catching clicks inside a teleported dropdown.
- **Single Root Child in `<Suspense>`**: `<Suspense>`'s `#default` slot must contain **exactly one immediate child VNode** (an element or component). Putting two sibling components directly inside `<Suspense>` without a wrapping `<div>` triggers a runtime warning and breaks transitions.
- **Lifecycle Hooks After `await`**: Inside an async `<script setup>`, register `onMounted`, `onUnmounted`, `watch`, and `provide` **before the first `await`**. After `await`, the synchronous `currentInstance` pointer is gone unless Vue's compiler transform can restore it—which fails inside helper functions!
- **SSR Teleport Caveat**: Server-side `renderToString` cannot mutate `document.body` directly; Vue collects teleported HTML into `ctx.teleports` (`ssrContext.teleports['body']`), which your SSR HTML shell (handled automatically by Nuxt) must inject before `</body>` to avoid hydration mismatches.

## 🔍 Spot the Bug

Why does clicking inside the open `<DropdownMenu>` immediately close itself?

::code-wrapper{language="html" filename="SelfClosingDropdown.vue"}
```html
<script setup lang="ts">
const open = ref(false), box = useTemplateRef('box')
onMounted(() => document.addEventListener('click', (e) => {
  if (!box.value?.contains(e.target as Node)) open.value = false
}))
</script>
<template>
  <div ref="box">
    <button @click="open = true">Menu</button>
    <Teleport to="body"><ul v-if="open"><li>Profile</li></ul></Teleport>
  </div>
</template>
```
::

<details>
<summary>Answer</summary>

`Element.prototype.contains()` checks the **physical DOM hierarchy**, not Vue's component tree! Because `<ul>` was teleported to `document.body`, `box.value.contains(e.target)` evaluates to `false` whenever the user clicks `"Profile"`, causing the outside-click listener to close the menu during interaction.

**Pro Fix** — hold a template ref on the teleported menu element too, and check both containers:

::code-wrapper{language="typescript"}
```typescript
const menu = useTemplateRef('menu') // add ref="menu" on the teleported <ul>
const isInside = (t: Node) => box.value?.contains(t) || menu.value?.contains(t)
```
::

</details>
