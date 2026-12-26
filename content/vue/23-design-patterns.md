---
title: "23 — Design Patterns"
description: "Store pattern, renderless components, composable composition, provider/consumer DI, observer event bus, feature modules."
section: "Advanced"
tags: ["design", "patterns"]
---

# 23 — Design Patterns

As a Vue codebase grows from 10 components to 300, raw `ref()` and props alone start tangling: sibling trees drill 8 props deep, UI primitives duplicate dropdown keyboard math, and global singletons mutate unpredictably from 40 files at once. Vue 3's Composition API unlocks clean architectural patterns—**read-only action stores**, **typed Provider/Consumer dependency injection**, **composable pipelines**, and **renderless slot components**—that decouple *how state behaves* from *how markup looks* while keeping every mutation traceable.

**Practice goal** · Share a live count while blocking child mutation.

## Quick prediction

What happens in this Vue example?

::code-wrapper{language="typescript"}
```typescript
provide('limit', limit.value)
```
::

<details>
<summary>Check your reasoning</summary>

`limit.value` unwraps the ref right now and passes a dead primitive snapshot (`number`), so descendants never see future updates. Pass `provide('limit', readonly(limit))` to share live reactivity while blocking children from mutating `.value`.

</details>

## Pattern Selection Matrix

| Problem to Solve | Best Vue 3 Pattern | Avoid When... |
|---|---|---|
| Share headless reactive logic (fetch, timers, shortcuts) | **Composable Pipeline (`useX`)** | You need to inject wrapper DOM/template structure |
| Reuse complex behavior while letting callers own 100% of HTML | **Renderless Scoped-Slot Component** | Pure JS logic with zero template slots (`useX` is lighter) |
| Share subtree context (tabs, forms, modals, theme) without prop drilling | **Typed `InjectionKey` Provider / Consumer** | App-wide state needed inside router guards or SSR payload (use Pinia) |
| Broadcast one-off ephemeral events (toast, shortcut trigger) | **Scoped Event Bus (`onScopeDispose`)** | Storing persistent domain state (turns into untraceable spaghetti) |

## Read-Only Action Store (SPA Singleton)

For small client-only SPAs without Pinia, keep reactive state private at module scope, expose `readonly()` views, and force all mutations through named action functions:

::code-wrapper{language="typescript" filename="useTodoStore.ts"}
```typescript
import { computed, readonly, ref } from 'vue'

const _todos = ref<{ id: string; text: string; done: boolean }[]>([])

export function useTodoStore() {
  const remaining = computed(() => _todos.value.filter(t => !t.done).length)
  const add = (text: string) => _todos.value.push({ id: crypto.randomUUID(), text, done: false })
  const toggle = (id: string) => {
    const item = _todos.value.find(t => t.id === id)
    if (item) item.done = !item.done
  }
  return { todos: readonly(_todos), remaining, add, toggle }
}
```
::

If any consumer tries `todos.value.push(...)`, Vue warns and blocks the write—every state transition flows cleanly through `add` or `toggle`. *(Warning: never use module-scoped singletons in SSR; use Pinia or `useState` so state doesn't leak across HTTP requests!)*

## Renderless Components — Behavior via Scoped Slots

A renderless component manages state, ARIA attributes, or focus logic and renders **only** `<slot />`, delegating 100% of visual markup to the parent via scoped slot props:

::code-wrapper{language="html" filename="DisclosurePrimitive.vue"}
```html
<script setup lang="ts">
import { ref } from 'vue'
const isOpen = ref(false)
const toggle = () => { isOpen.value = !isOpen.value }
const close = () => { isOpen.value = false }
</script>
<template>
  <slot :is-open="isOpen" :toggle="toggle" :close="close" />
</template>
```
::

Two totally different designs can now share the exact same state machine without CSS overrides:

::code-wrapper{language="html" filename="FaqSection.vue"}
```html
<DisclosurePrimitive v-slot="{ isOpen, toggle }">
  <button :aria-expanded="isOpen" @click="toggle">
    {{ isOpen ? 'Hide Answer' : 'Show Answer' }}
  </button>
  <p v-if="isOpen">Renderless slots decouple state machines from markup!</p>
</DisclosurePrimitive>
```
::

## Composable Composition — `MaybeRefOrGetter` Pipelines

Pro composables accept `MaybeRefOrGetter<T>` (`T | Ref<T> | () => T`) and normalize inputs with Vue 3.3+'s `toValue()`. That allows small single-purpose composables to snap together like LEGO bricks and react automatically when upstream IDs change:

::code-wrapper{language="typescript" filename="useUserDashboard.ts"}
```typescript
import { computed, toValue, type MaybeRefOrGetter } from 'vue'

export function useUserDashboard(userId: MaybeRefOrGetter<string>) {
  // Passing a getter () => ... keeps the URL reactive whenever userId changes!
  const user = useFetch<User>(() => `/api/users/${toValue(userId)}`)
  const posts = useFetch<Post[]>(() => `/api/users/${toValue(userId)}/posts`)

  const isLoading = computed(() => user.loading.value || posts.loading.value)
  return { user: user.data, posts: posts.data, isLoading }
}
```
::

## Typed Provider / Consumer (`InjectionKey`)

Raw string keys (`inject('toast')`) lose TypeScript types, risk naming collisions, and silently return `undefined` when a parent forgets to `provide()`. Wrap `InjectionKey<T>` inside paired `provide*` and `use*` helpers that fail fast with a clear message:

::code-wrapper{language="typescript" filename="toastContext.ts"}
```typescript
import { inject, provide, readonly, ref, type InjectionKey, type Ref } from 'vue'

interface ToastCtx { items: Readonly<Ref<string[]>>; push: (msg: string) => void }
const ToastKey: InjectionKey<ToastCtx> = Symbol('ToastContext')

export function provideToasts() {
  const items = ref<string[]>([])
  const ctx: ToastCtx = { items: readonly(items), push: m => items.value.push(m) }
  provide(ToastKey, ctx)
  return ctx
}

export function useToasts(): ToastCtx {
  const ctx = inject(ToastKey)
  if (!ctx) throw new Error('useToasts() requires an ancestor calling provideToasts()')
  return ctx
}
```
::

## Scoped Observer Pattern & Feature Modules

When using a lightweight pub/sub emitter for ephemeral events (`toast:error`, `editor:focus`), tie listener teardown directly to `onScopeDispose` so unmounted components never leak zombie callbacks:

::code-wrapper{language="typescript" filename="useBus.ts"}
```typescript
import { onScopeDispose } from 'vue'

const listeners = new Map<string, Set<(payload: unknown) => void>>()

export function useEventListener<T>(event: string, fn: (payload: T) => void) {
  if (!listeners.has(event)) listeners.set(event, new Set())
  const cb = fn as (payload: unknown) => void
  listeners.get(event)!.add(cb)
  onScopeDispose(() => listeners.get(event)?.delete(cb)) // auto-cleans in components & effectScopes!
}
```
::

At the folder level, group large apps by **business feature** (`src/features/checkout/{components,composables,types,index.ts}`) rather than dumping 200 unrelated files into one flat `src/components/` directory. Export **only** the feature's public contract from `index.ts`:

::code-wrapper{language="typescript" filename="src/features/auth/index.ts"}
```typescript
export { default as LoginForm } from './components/LoginForm.vue'
export { useAuth } from './composables/useAuth'
export type { AuthUser } from './types'
// Internal helpers like tokenParser.ts stay private inside features/auth/!
```
::

## 💡 Tips & Tricks

- **Idiom (`onScopeDispose` > `onUnmounted`)**: Inside reusable composables, prefer `onScopeDispose()` over `onUnmounted()`—it runs both when a hosting component unmounts **and** when a standalone `effectScope()` stops in Vitest or Pinia stores.
- **Architecture (Compound Components)**: Combine `provide`/`inject` with slots (`<Tabs>` providing active tab state to `<Tab>` and `<TabPanel>` children) so callers get clean declarative markup without passing `:active-tab` and `@change` to every child manually.
- **Performance (Composable vs Renderless)**: Every renderless component still allocates a Vue component instance in the tree. Inside a `v-for` of 1,000 rows, extract pure logic into a composable (`useRowState()`) instead of wrapping 1,000 `<RenderlessRow>` components.
- **Safety**: Return plain object literals of refs (`return { count, open }`) from composables rather than `return reactive({ count, open })` so callers can destructure `const { count } = useModal()` without breaking reactivity.

## ⚠️ Edge Cases & Gotchas

- **Gotcha (SSR Singleton Bleed)**: The module-scoped `const _todos = ref([])` store pattern is **SPA-only**. In Nuxt or SSR, module scope is shared across all concurrent visitors—use Pinia or `provide()` at the app root instead.
- **Gotcha (`shallowReadonly` vs `readonly`)**: `readonly(obj)` wraps nested objects deeply in read-only proxies (which costs CPU on giant trees), whereas `shallowReadonly(obj)` only locks top-level properties and leaves `obj.nested.x` mutable! Match the wrapper to your data shape.
- **Gotcha (Async `provide()` After `await`)**: `provide()` and `inject()` must be called **synchronously** during `setup()`. Calling `provide()` *after* an `await fetch(...)` loses the active component instance context and silently fails to register for children!
- **Gotcha (Circular Feature Barrels)**: If `features/orders/index.ts` imports from `features/users` and `features/users/index.ts` imports from `features/orders`, Rollup/Vite can evaluate an uninitialized `undefined` export at module load. Move shared contracts into `src/shared/types/`.

## 🔍 Spot the Bug

`ChildSettings.vue` calls `useTheme()` and throws `"useTheme() requires provideTheme()"`—even though `ParentLayout.vue` calls `provideTheme()` in `<script setup>`! Why did `provide()` fail?

::code-wrapper{language="html" filename="ParentLayout.vue"}
```html
<script setup lang="ts">
import { provide, ref } from 'vue'
import { ThemeKey } from './themeContext'

const prefs = await fetch('/api/preferences').then(r => r.json())
const theme = ref(prefs.theme)
provide(ThemeKey, theme)
</script>
```
::

<details>
<summary>Answer</summary>

`provide()` is called **after** top-level `await fetch(...)`! Vue tracks the currently executing component instance on a synchronous global variable during `setup()`. Once execution hits `await` and suspends, Vue clears that active instance pointer—so calling `provide()` after the `await` has no active component to attach the context to (unless transformed by `<script setup>` compiler magic for lifecycle hooks, which **does not** retroactively cover `provide()` inside helper functions or after async suspension).

Create the `ref` and call `provide(ThemeKey, theme)` **before** the first `await`, then populate `theme.value` once the Promise resolves:

::code-wrapper{language="typescript"}
```typescript
const theme = ref('light')
provide(ThemeKey, theme) // ✅ registered synchronously while active instance exists!

const prefs = await fetch('/api/preferences').then(r => r.json())
theme.value = prefs.theme
```
::

</details>
