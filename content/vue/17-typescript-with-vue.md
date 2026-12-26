---
title: "17 — TypeScript with Vue"
description: "`defineProps` generics, `defineEmits` signatures, `InjectionKey` typing, generic composables, template type narrowing."
section: "Advanced"
tags: ["typescript", "with", "vue"]
---

# 17 — TypeScript with Vue

TypeScript in Vue 3.5+ extends strict compile-time checking across the entire `<script setup lang="ts">` **and** `<template>` boundary. Under the hood, Vue's language tools (`vue-tsc` / Volar) compile your template expressions into a virtual TypeScript render block—meaning mistyped props, missing union guards in `v-if`, invalid emit payloads, and un-narrowed template refs fail the build before code ever ships. A Staff Vue engineer uses type-based compiler macros, reactive prop destructuring, `InjectionKey` symbols, and generic `<script setup generic="T">` components to eliminate runtime casts (`as any`) and non-null assertions (`!`).

**Practice goal** · Render a missing user without a non-null assertion.

## Quick prediction

Does `vue-tsc` allow `{{ user.id }}` inside the `v-if` block without `user!.id`?

::code-wrapper{language="html"}
```html
<script setup lang="ts">
const user = ref<{ id: number } | null>(null)
</script>

<template>
  <span v-if="user">{{ user.id }}</span>
</template>
```
::

<details>
<summary>Check your reasoning</summary>

**Yes!** Vue compiles `v-if="user"` into a standard TypeScript conditional branch (`user.value ? user.value.id : ...`). TypeScript narrows `user` from `{ id: number } | null` to `{ id: number }` inside that branch—never write `user!.id`, which hides crashes if the `v-if` guard is later removed.

</details>

## Reactive Props Destructure (Vue 3.5+) vs `withDefaults`

Before Vue 3.5, destructuring `defineProps<Props>()` stripped reactivity and required noisy `withDefaults()` wrappers with factory lambdas. In Vue 3.5+, **Reactive Props Destructure** is built directly into the compiler: standard JavaScript default values set runtime defaults *and* compile reads like `role` into reactive ` __props.role` lookups!

**❌ Legacy Verbose Boilerplate (`withDefaults`)**

::code-wrapper{language="typescript"}
```typescript
const props = withDefaults(defineProps<{ role?: 'admin' | 'user'; tags?: string[] }>(), {
  role: 'user',
  tags: () => [],
})
```
::

**✅ Modern Vue 3.5+ Idiom (Native Destructure + Reactive Getter Watch)**

::code-wrapper{language="html" filename="UserBadge.vue"}
```html
<script setup lang="ts">
import { watch } from 'vue'

interface Props {
  userId: string
  role?: 'admin' | 'user' | 'guest'
  tags?: string[]
}

const { userId, role = 'user', tags = [] } = defineProps<Props>()

// Wrap destructured props in a getter () => prop when passing to watch/composables!
watch(() => userId, (nextId) => console.log('Switched to', nextId))
</script>
```
::

## Typed Emits & Two-Way `defineModel`

Use Vue 3.3+ named tuple syntax in `defineEmits` for concise, self-documenting event signatures, and `defineModel<T>()` (Vue 3.4+) to replace manual `modelValue` + `update:modelValue` pairs:

::code-wrapper{language="typescript" filename="SearchBarMacros.ts"}
```typescript
// Named tuple emit syntax: eventName: [arg1: Type, arg2: Type]
const emit = defineEmits<{
  submit: [query: string, exact: boolean]
  clear: []
}>()

// Creates typed modelValue prop + update:modelValue emit returning Ref<string>
const query = defineModel<string>({ required: true })
const page = defineModel<number>('page', { default: 1 }) // v-model:page
```
::

## Typed Template Refs with `useTemplateRef` (Vue 3.5+) & `ComponentExposed`

Typing template refs with `const el = ref<HTMLInputElement | null>(null)` relied on fragile variable-name matching. Vue 3.5+ introduces `useTemplateRef()`, decoupling the variable name from the template `ref="..."` string:

::code-wrapper{language="html" filename="TypedRefs.vue"}
```html
<script setup lang="ts">
import { useTemplateRef, onMounted } from 'vue'
import VideoPlayer from './VideoPlayer.vue'

const searchInput = useTemplateRef<HTMLInputElement>('search-box')
const player = useTemplateRef<InstanceType<typeof VideoPlayer>>('video-player')

onMounted(() => {
  searchInput.value?.focus()
  player.value?.play() // typed from VideoPlayer's defineExpose({ play })!
})
</script>

<template>
  <input ref="search-box" />
  <VideoPlayer ref="video-player" />
</template>
```
::

## Generic Components (`generic="T"`) & `defineSlots`

Design-system components like `<SelectMenu>` or `<DataList>` shouldn't erase item types to `any`. Add `generic="T"` on `<script setup>` so props, emits, and scoped slots preserve the caller's exact type `T`:

::code-wrapper{language="html" filename="GenericSelect.vue"}
```html
<script setup lang="ts" generic="T extends { id: string }">
defineProps<{ options: T[]; selected: T | null }>()
defineEmits<{ select: [item: T] }>()
defineSlots<{ option: (props: { item: T }) => any }>()
</script>

<template>
  <ul>
    <li v-for="opt in options" :key="opt.id" @click="$emit('select', opt)">
      <slot name="option" :item="opt" />
    </li>
  </ul>
</template>
```
::

## Type-Safe Dependency Injection (`InjectionKey`)

String keys (`provide('auth', ctx)`) lose all type information in consumers (`inject('auth')` becomes `unknown`). Bind the type directly onto a `Symbol` via `InjectionKey<T>` and wrap `inject` in a guard helper:

::code-wrapper{language="typescript" filename="authContext.ts"}
```typescript
import { provide, inject, type InjectionKey, type Readonly, type Ref } from 'vue'

export interface AuthContext {
  user: Readonly<Ref<User | null>>
  logout: () => Promise<void>
}

export const AUTH_KEY: InjectionKey<AuthContext> = Symbol('auth')

export function useAuth(): AuthContext {
  const ctx = inject(AUTH_KEY)
  if (!ctx) throw new Error('useAuth() called outside AuthProvider')
  return ctx // narrowed to AuthContext (never undefined)
}
```
::

## Discriminated Unions in Templates

Prefer a single discriminated union ref over three boolean/nullable refs (`loading`, `error`, `data`) that allow impossible states like `loading: false, error: null, data: null`:

::code-wrapper{language="html" filename="UnionState.vue"}
```html
<script setup lang="ts">
type State<T> =
  | { status: 'pending' }
  | { status: 'error'; message: string }
  | { status: 'ready'; items: T[] }

const state = ref<State<{ id: number; title: string }>>({ status: 'pending' })
</script>

<template>
  <p v-if="state.status === 'pending'">Loading…</p>
  <p v-else-if="state.status === 'error'">{{ state.message }}</p>
  <ul v-else>
    <li v-for="item in state.items" :key="item.id">{{ item.title }}</li>
  </ul>
</template>
```
::

Notice how `v-else` automatically narrows `state` to the remaining `'ready'` member!

## 💡 Tips & Tricks

- **CI Verification**: Standard `tsc --noEmit` **ignores `.vue` files**. Always run `vue-tsc --noEmit` (or `nuxt typecheck`) in CI so template expressions and slot contracts are verified alongside `.ts` modules.
- **Composable Inputs**: Type reactive composable arguments as `MaybeRefOrGetter<T>` and read them with `toValue(arg)` so consumers can pass raw constants, `Ref<T>`, `ComputedRef<T>`, or `() => T` getters seamlessly.
- **Build Speed**: Use `import type { User } from './types'` (`verbatimModuleSyntax: true`) so Vite/Rolldown erases type-only imports without pulling extra modules into client chunks.
- **Event Typing**: When extracting a DOM handler to `<script setup>`, type the parameter explicitly as `Event` or narrow `e.currentTarget as HTMLInputElement`—inline `@input="(e) => ..."` infers `Event` automatically from the native HTML tag.

## ⚠️ Edge Cases & Gotchas

- **Watching Destructured Props Directly**: Passing a Vue 3.5 destructured prop straight into `watch(userId, ...)` passes its current primitive string value—not a reactive source—which triggers a compiler error/warning! Always pass a getter: `watch(() => userId, ...)` (or wrap with `toRef(() => userId)` for composables expecting a `Ref`).
- **Optional Prop ≠ Default Value**: In `defineProps<{ count?: number }>()`, `count` is `number | undefined` at runtime unless you assign a default (`const { count = 0 } = defineProps<...>()`).
- **`InstanceType` on Generic SFCs**: `InstanceType<typeof GenericSelect>` struggles because generic SFCs export a generic function signature, not a plain constructor class. Use `ComponentExposed<typeof GenericSelect>` from `vue-component-type-helpers` when you need `defineExpose` types from a generic component.
- **Runtime vs Type-Only `defineProps`**: Type-based `defineProps<{ count: number }>()` compiles down to `{ count: { type: Number, required: true } }`, checking primitive constructor types in dev mode, **not** deep structural validation of nested API payloads—validate external JSON boundaries with Zod or Valibot before trusting TS interfaces.

## 🔍 Spot the Bug

Why does `useDebounce(searchQuery)` fail to react when the parent updates `<SearchInput :search-query="term" />` in Vue 3.5+?

::code-wrapper{language="html" filename="SearchInputBug.vue"}
```html
<script setup lang="ts">
import { useDebounce } from './useDebounce' // signature: useDebounce<T>(val: MaybeRefOrGetter<T>)

const { searchQuery = '' } = defineProps<{ searchQuery?: string }>()

// Passed directly to an external function outside the component's reactive template/watch!
const debounced = useDebounce(searchQuery)
</script>
```
::

<details>
<summary>Answer</summary>

Vue 3.5's compiler rewrites `searchQuery` to `__props.searchQuery` inside expressions, **except** when passing it by value as a plain argument to an external function at setup time—JavaScript evaluates `__props.searchQuery` once right then and passes a static primitive `string` (`''`) into `useDebounce`!

**Pro Fix** — pass a getter `() => searchQuery` so `useDebounce` (`toValue(val)`) tracks `__props.searchQuery` reactively:

::code-wrapper{language="typescript"}
```typescript
const debounced = useDebounce(() => searchQuery)
```
::

</details>
