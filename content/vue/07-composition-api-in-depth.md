---
title: "07 — Composition API In Depth"
description: "`setup()` vs `<script setup>`, composable patterns, module-scoped singletons, `effectScope` cleanup, async setup."
section: "Intermediate"
tags: ["composition", "api", "in", "depth"]
---

# 07 — Composition API In Depth

As components grow, grouping code by options (`data`, `methods`, `watch`) scatters a single feature across hundreds of lines, while Vue 2 mixins hide where properties come from and collide on names. The Composition API solves this by letting you extract reactive state, watchers, and lifecycle teardown into plain TypeScript functions (*composables*). Under the hood, `<script setup>` compiles your top-level bindings directly into an `effectScope`-bound `setup()` closure so every watcher and `onScopeDispose` hook cleans up automatically when the component unmounts.

**Practice goal** · Copy a ref value without linking future updates.

## Quick prediction

What happens in this Vue example?

::code-wrapper{language="typescript"}
```typescript
const a = ref(1); const b = ref(a); b.value++; console.log(a.value)
```
::

<details>
<summary>Check your reasoning</summary>

Prints `2`. Calling `ref()` on an existing `Ref` is idempotent—it returns the exact same `Ref` reference unchanged (`a === b`). To create an independent copy of the current value, unwrap it first: `const b = ref(a.value)` or `ref(toValue(a))`.

</details>

## `<script setup>` vs Raw `setup()` — What the Compiler Generates

`<script setup>` is compile-time syntactic sugar that eliminates manual `return` boilerplate and unlocks better TypeScript inference and smaller bundle output.

| Feature | Raw `setup(props, ctx)` | `<script setup lang="ts">` |
|---|---|---|
| **Template exposure** | Must manually return an object of every binding | Compiler auto-exposes top-level bindings and imports |
| **Props & Emits** | Runtime object declarations (`props: { ... }`) | Zero-runtime type macros (`defineProps<T>()`, `defineEmits<T>()`) |
| **Public instance** | Open by default (parent template ref sees all returned keys) | Closed by default (must opt in via `defineExpose()`) |
| **Top-level `await`** | Must mark `async setup()` manually | Automatically compiles into an async `setup()` for `<Suspense>` |

::code-wrapper{language="html" filename="CounterCard.vue"}
```html
<script setup lang="ts">
import { ref, computed } from 'vue'

const { step = 1 } = defineProps<{ step?: number }>()
const count = ref(0)
const doubled = computed(() => count.value * 2)
const inc = () => { count.value += step }
</script>
<template>
  <button @click="inc">{{ count }} ({{ doubled }})</button>
</template>
```
::

In Vue 3.5+, destructuring `defineProps` (`const { step = 1 } = ...`) is reactive at compile time: the compiler rewrites reads of `step` inside closures and effects to `props.step` automatically.

## Flexible Composable Inputs with `MaybeRefOrGetter` & `toValue`

A great composable works seamlessly whether the caller passes a static string (`'/api/users'`), a `ref(url)`, or a reactive getter (`() => '/api/users/' + props.id`). Vue 3.3+ `toValue()` normalizes all three inside reactive effects, and Vue 3.5+ `onWatcherCleanup()` aborts stale in-flight requests to prevent out-of-order race conditions.

**❌ Naive Composable — Only Accepts Static Strings & Races on Fast Changes**

::code-wrapper{language="typescript" filename="useFetchBad.ts"}
```typescript
export function useFetchBad(url: string) {
  const data = ref(null)
  fetch(url).then((r) => r.json()).then((d) => { data.value = d })
  return { data }
}
```
::

**✅ Pro Fix — Reactive `MaybeRefOrGetter` Input + `AbortController` Cleanup**

::code-wrapper{language="typescript" filename="useFetch.ts"}
```typescript
import { shallowRef, ref, watchEffect, toValue, onWatcherCleanup, type MaybeRefOrGetter } from 'vue'

export function useFetch<T>(urlSource: MaybeRefOrGetter<string>) {
  const data = shallowRef<T | null>(null)
  const pending = ref(false)
  watchEffect(async () => {
    const ctrl = new AbortController()
    onWatcherCleanup(() => ctrl.abort())
    pending.value = true
    try {
      const res = await fetch(toValue(urlSource), { signal: ctrl.signal })
      data.value = (await res.json()) as T
    } finally {
      if (!ctrl.signal.aborted) pending.value = false
    }
  })
  return { data, pending }
}
```
::

**Why**: Reading `toValue(urlSource)` synchronously before the first `await` registers the underlying ref or prop getter with `watchEffect`. When the URL changes, `onWatcherCleanup` immediately aborts the previous `fetch`, guaranteeing a slow old response never overwrites a fast new response.

## Scope-Safe Teardown (`effectScope` & `onScopeDispose`)

Unlike `onUnmounted` (which requires an active component instance), `onScopeDispose` attaches cleanup to the enclosing `EffectScope`—meaning your composable works identically inside a component, a Pinia setup store, or a standalone unit test wrapped in `effectScope()`.

::code-wrapper{language="typescript" filename="useEventListener.ts"}
```typescript
import { onScopeDispose, toValue, type MaybeRefOrGetter } from 'vue'

export function useEventListener<K extends keyof WindowEventMap>(
  target: MaybeRefOrGetter<Window>,
  event: K,
  handler: (e: WindowEventMap[K]) => void
) {
  const el = toValue(target)
  el.addEventListener(event, handler)
  onScopeDispose(() => el.removeEventListener(event, handler))
}
```
::

To run or test composables outside any component tree and dispose every watcher and listener in one call:

::code-wrapper{language="typescript" filename="standalone-scope.ts"}
```typescript
import { effectScope } from 'vue'

const scope = effectScope()
scope.run(() => useEventListener(window, 'resize', () => console.log('resized')))
scope.stop() // disposes all watchers and runs every onScopeDispose callback
```
::

## Per-Call vs Module-Scoped State (and the SSR Trap)

Declaring a `ref` *outside* the composable function turns it into a module-level singleton shared across all callers. While handy in client-only SPAs, module-scoped state is dangerous in SSR (Nuxt / Node servers) because one Node process serves thousands of users concurrently.

::code-wrapper{language="typescript" filename="state-scoping.ts"}
```typescript
import { ref } from 'vue'

const globalToast = ref<string | null>(null) // ⚠️ Module singleton: shared across ALL callers!

export function useToast() {
  const localDraft = ref('') // ✅ Call-scoped: fresh ref per component instance
  return { globalToast, localDraft }
}
```
::

For global state in SSR apps, always use Pinia or `provide`/`inject` anchored to `createApp()`, which isolates state per HTTP request.

## Async `<script setup>` & Watcher Registration Order

Using top-level `await` inside `<script setup>` turns the component into an async dependency that requires a `<Suspense>` ancestor. Crucially, Vue pauses and loses the synchronous current-instance context *after* the first `await` statement.

**❌ Broken — Registering Hooks or Watchers After `await`**

::code-wrapper{language="html" filename="AsyncBad.vue"}
```html
<script setup lang="ts">
import { onUnmounted } from 'vue'
const user = await fetch('/api/me').then((r) => r.json())
onUnmounted(() => console.log('cleanup')) // ❌ Fails: active instance lost after await!
</script>
```
::

**✅ Pro Fix — Register Hooks Synchronously Before Any `await`**

::code-wrapper{language="html" filename="AsyncGood.vue"}
```html
<script setup lang="ts">
import { onUnmounted } from 'vue'
onUnmounted(() => console.log('cleanup')) // ✅ Bound before setup suspends
const user = await fetch('/api/me').then((r) => r.json())
</script>
```
::

**Why**: Vue tracks the active component via a single-threaded global pointer during synchronous `setup()` execution. Once `await` yields to the microtask queue, another component may begin mounting and overwrite that pointer, leaving post-`await` hooks orphaned.

## 💡 Tips & Tricks

- **Idiom**: Always return plain objects containing `ref`s (`return { x, y }`) from composables rather than `reactive({ x, y })`. Callers can destructure `{ x, y } = useMouse()` without breaking reactivity, whereas destructuring `reactive()` detaches primitives.
- **Performance**: Use `shallowRef` inside data-fetching composables (`const data = shallowRef<User[]>([])`). API payloads rarely need deep property-level Proxy wrapping, saving thousands of proxy allocations on large JSON arrays.
- **Safety**: Wrap internal mutable state in `readonly()` before returning it from a composable (`return { count: readonly(count), increment }`) so consumers cannot mutate state behind the composable's back.
- **Vue 3.5+**: When watching a destructured prop from `defineProps()`, pass a getter (`watch(() => step, ...)`), never the bare identifier (`watch(step, ...)` passes a plain number value).

## ⚠️ Edge Cases & Gotchas

- **Gotcha — `ref(existingRef)` Shares Identity**: Passing a `Ref` into `ref()` does **not** clone it. Both variables point to the same underlying `.value`. Clone explicitly with `ref(structuredClone(toRaw(a.value)))` or `ref(a.value)` for primitives.
- **Security — SSR Cross-Request State Pollution**: Any `const user = ref(null)` declared at module top-level in an SSR app persists across HTTP requests, leaking User A's session data to User B. Keep composable state inside the exported function or inside Pinia.
- **Trap — Calling Composables Inside Event Handlers**: Calling `useFetch()` or `useMouse()` inside an `@click` callback runs outside `setup()`'s `EffectScope`. Any watchers created inside will never auto-dispose, leaking memory until page reload.
- **Gotcha — Async Setup Requires `<Suspense>`**: Adding a single top-level `await` to `<script setup>` without a `<Suspense>` boundary higher in the tree causes Vue to render a blank comment node and emit a runtime warning.

## 🔍 Spot the Bug

Why does this composable leak a `mousemove` listener every time a component mounts and unmounts, and fail completely when tested inside `effectScope()`?

::code-wrapper{language="typescript" filename="useCursorBug.ts"}
```typescript
import { ref, onMounted } from 'vue'

export function useCursor() {
  const x = ref(0)
  onMounted(() => {
    window.addEventListener('mousemove', (e) => { x.value = e.clientX })
  })
  return { x }
}
```
::

<details>
<summary>Answer</summary>

Two bugs:
1. It passes an anonymous arrow function to `addEventListener` and never removes it, leaking the closure (and `x`) forever after unmount.
2. Relying on `onMounted` prevents the composable from working outside a component lifecycle (such as inside a standalone `effectScope` or Pinia store).

**Fix** — store a named handler reference, guard `window` for SSR, and clean up via `onScopeDispose`:

::code-wrapper{language="typescript"}
```typescript
import { ref, onScopeDispose } from 'vue'

export function useCursor() {
  const x = ref(0)
  const onMove = (e: MouseEvent) => { x.value = e.clientX }
  if (typeof window !== 'undefined') {
    window.addEventListener('mousemove', onMove)
    onScopeDispose(() => window.removeEventListener('mousemove', onMove))
  }
  return { x }
}
```
::

</details>
