---
title: "06 — Component Communication"
description: "Props down/events up contract, `provide`/`inject` with typed `InjectionKey`, `$attrs` forwarding, multi-v-model."
section: "Intermediate"
tags: ["component", "communication"]
---

# 06 — Component Communication

Components in a real application rarely work alone—they pass state down a hierarchy, bubble user actions back up, and share cross-cutting context like themes or auth sessions without prop drilling. Under the hood, Vue enforces a strict unidirectional data contract where parent state flows down as read-only props and child updates flow up as explicit emitted events or `defineModel` bindings, keeping every state mutation traceable to a single owner.

**Practice goal** · Forward an event carrying zero through a wrapper.

## Quick prediction

What happens in this Vue example?

::code-wrapper{language="typescript"}
```typescript
emit('save', 0)
```
::

<details>
<summary>Check your reasoning</summary>

Passes `0` as a valid payload to the direct parent listener (`@save`). Unlike native DOM events, Vue component events do **not** bubble up to grandparents—wrappers must explicitly re-emit or forward `$attrs`.

</details>

## Props Down, Events Up — The Unidirectional Contract

In Vue, a parent owns the reactive state and passes it down via props; a child never mutates a prop directly and instead emits an event asking the parent to update its state.

| Channel | Direction | Mechanism | Mutability in Child |
|---|---|---|---|
| **Props** | Parent → Child | `defineProps<T>()` | Read-only (`shallowReadonly` proxy in dev) |
| **Events** | Child → Parent | `defineEmits<T>()` | Dispatches payload to direct parent only |
| **Two-way Sugar** | Parent ↔ Child | `v-model` / `defineModel()` | Compiles to `:modelValue` prop + `@update:modelValue` emit |
| **Deep Context** | Ancestor → Descendant | `provide()` / `inject()` | Read-only by convention (wrap in `readonly()`) |

**❌ Naive Beginner Pattern — Mutating a Prop Reference Directly**

::code-wrapper{language="html" filename="UserFormBad.vue"}
```html
<script setup lang="ts">
const props = defineProps<{ user: { name: string } }>()
</script>
<template>
  <input v-model="props.user.name" />
</template>
```
::

**✅ Pro Fix — Emit an Immutable Update or Use `defineModel`**

::code-wrapper{language="html" filename="UserFormGood.vue"}
```html
<script setup lang="ts">
const props = defineProps<{ user: { name: string } }>()
const emit = defineEmits<{ 'update:user': [val: { name: string }] }>()
const onInput = (e: Event) =>
  emit('update:user', { ...props.user, name: (e.target as HTMLInputElement).value })
</script>
<template>
  <input :value="props.user.name" @input="onInput" />
</template>
```
::

**Why**: Nested object mutation bypasses Vue's top-level prop warning, silently mutating shared memory in place. When the parent later re-fetches or replaces `user`, the child's untracked edit is overwritten and parent watchers watching the `user` reference never fire.

## Multi-v-model & Custom Modifiers (`defineModel`)

Vue 3.4+ `defineModel()` compiles away the manual `modelValue` prop and `update:modelValue` emit boilerplate, and destructuring it gives you instant access to custom modifiers like `v-model.trim` or `v-model:phone.digits`.

::code-wrapper{language="html" filename="PhoneAndDateInput.vue"}
```html
<script setup lang="ts">
const start = defineModel<string>('start', { required: true })
const [phone, modifiers] = defineModel<string, 'digits'>('phone', {
  set: (v) => (modifiers.digits ? v.replace(/\D/g, '').slice(0, 10) : v),
})
</script>
<template>
  <input type="date" v-model="start" />
  <input type="tel" v-model="phone" />
</template>
```
::

In the parent, `<PhoneAndDateInput v-model:start="startDate" v-model:phone.digits="rawPhone" />` binds both channels independently, running the `set` transformer automatically before emitting `update:phone`.

## Typed Dependency Injection (`provide` / `inject`)

When passing state across 4+ levels (such as a theme, form group context, or authenticated user), prop drilling couples intermediate layout components to data they never use. `InjectionKey<T>` binds a `Symbol` to a TypeScript interface so providers and consumers stay type-safe without string-key collisions.

::code-wrapper{language="typescript" filename="useThemeContext.ts"}
```typescript
import { provide, inject, ref, readonly, type InjectionKey, type Ref } from 'vue'

interface ThemeCtx { theme: Readonly<Ref<'light' | 'dark'>>; toggle: () => void }
const THEME_KEY: InjectionKey<ThemeCtx> = Symbol('theme')

export function provideTheme(initial: 'light' | 'dark' = 'light') {
  const theme = ref(initial)
  const toggle = () => { theme.value = theme.value === 'dark' ? 'light' : 'dark' }
  provide(THEME_KEY, { theme: readonly(theme), toggle })
}

export function useTheme(): ThemeCtx {
  const ctx = inject(THEME_KEY)
  if (!ctx) throw new Error('useTheme() requires provideTheme()')
  return ctx
}
```
::

Wrapping `theme` in `readonly()` ensures no deep descendant can accidentally write `theme.value = 'dark'`, forcing every mutation through the explicit `toggle()` action.

## Fallthrough `$attrs` Forwarding in Wrapper Components

When a component has a single root element, undeclared props, classes, and `@click` listeners automatically fall through to that root DOM node. Multi-root (fragment) components or input wrappers must disable automatic inheritance on the outer wrapper and bind `$attrs` to the inner target element.

::code-wrapper{language="html" filename="LabeledInput.vue"}
```html
<script setup lang="ts">
defineOptions({ inheritAttrs: false })
defineProps<{ label: string }>()
const model = defineModel<string>()
</script>
<template>
  <label class="field">
    <span>{{ label }}</span>
    <input v-bind="$attrs" v-model="model" />
  </label>
</template>
```
::

Without `inheritAttrs: false`, passing `placeholder="Email"` or `@focus="onFocus"` to `<LabeledInput>` attaches them to the outer `<label>` instead of the `<input>`.

## 💡 Tips & Tricks

- **Reactivity**: Always pass the `Ref` object itself to `provide(KEY, myRef)`, never `provide(KEY, myRef.value)`. Passing `.value` ships a dead primitive snapshot that never updates descendants.
- **Safety**: Use the 3-argument factory overload `inject(CONFIG_KEY, () => createDefault(), true)` when a default fallback is expensive to construct so the factory runs only if no ancestor provided the key.
- **Idiom**: Emit events in `camelCase` (`emit('updateUser', id)`) inside `<script setup>` and listen in `kebab-case` (`@update-user="onUpdate"`) in templates—Vue's template compiler normalizes event listener case automatically.
- **TypeScript**: Prefer Vue 3.3+ call-free tuple syntax in `defineEmits` for cleaner event payload signatures:

::code-wrapper{language="typescript"}
```typescript
const emit = defineEmits<{ save: [id: number]; cancel: [] }>()
```
::

- **Encapsulation**: Keep component instances closed by default in `<script setup>`. Only expose imperative methods (like `focus()` or `reset()`) via `defineExpose({ focus })` when declarative props cannot express the action.

## ⚠️ Edge Cases & Gotchas

- **Gotcha — Component Events Never Bubble**: Emitting `emit('save', 0)` from a `<BaseButton>` inside `<Toolbar>` will **not** reach `@save` on `<Toolbar>`'s parent unless `<Toolbar>` explicitly re-emits `@save="$emit('save', $event)"` or forwards `v-bind="$attrs"`.
- **Silent Failure — Missing Provider Returns `undefined`**: Calling `inject(KEY)` without a provider up the component tree returns `undefined` instead of throwing. Always wrap `inject` in a custom `useXxx()` composable that throws a descriptive setup error when `!ctx`.
- **Trap — Sibling Components Cannot `inject` Each Other**: `provide`/`inject` walks strictly up the parent prototype chain (`instance.parent.provides`). Sibling trees must coordinate through a shared parent state or a Pinia store.
- **Gotcha — Multi-Root Components Drop `$attrs` in Production**: If a template has two root nodes and omits `v-bind="$attrs"`, Vue logs a dev warning and silently discards `class`, `style`, and DOM listeners passed by the parent.
- **Edge Case — Falsy Payloads (`0`, `""`, `false`)**: Guarding payload forwarding with `if (val) emit('save', val)` drops legitimate `0` or `false` values. Always check `val !== undefined` instead of truthiness.

## 🔍 Spot the Bug

A wrapper component passes a reactive count via `provide`, why does the child display `0` forever even when the parent increments `count`?

::code-wrapper{language="typescript" filename="ParentSetup.ts"}
```typescript
const count = ref(0)
provide('counter', count.value)
const increment = () => { count.value++ }
```
::

<details>
<summary>Answer</summary>

`provide('counter', count.value)` unwraps the ref immediately during `setup()`, passing the plain primitive number `0` into the `provides` dictionary. Primitive numbers in JavaScript are passed by value, severing all connection to `count`'s reactive `Dep` tracker.

**Fix** — provide the `Ref` (wrapped in `readonly` if consumers shouldn't mutate it):

::code-wrapper{language="typescript"}
```typescript
provide('counter', readonly(count))
```
::

</details>
