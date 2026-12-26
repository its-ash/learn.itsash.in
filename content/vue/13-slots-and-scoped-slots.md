---
title: "13 — Slots & Scoped Slots"
description: "Default/named slots, scoped slot data passing, renderless components, slot compilation, conditional slots."
section: "Intermediate"
tags: ["slots", "scoped", "slots"]
---

# 13 — Slots & Scoped Slots

Props pass data values down, while slots pass **template fragments** down so a parent controls markup inside a child's layout shell. Under the hood, Vue compiles every slot into a **lazy function** `(slotProps) => VNode[]` created in the parent's lexical scope and invoked by the child during its own render pass. Mastering that single mental model—*slots are functions passed from parent to child*—unlocks reusable design-system shells, type-safe data tables, and zero-markup renderless primitives.

**Practice goal** · Compare fallback rendering with and without a supplied slot.

## Quick prediction

What renders inside `<header>` here?

::code-wrapper{language="html"}
```html
<!-- Child Card.vue: <header><slot name="header">Default Title</slot></header> -->
<Card>
  <template #header></template>
</Card>
```
::

<details>
<summary>Check your reasoning</summary>

An **empty `<header></header>`** renders—*not* `"Default Title"`. Fallback slot content only renders when the parent omits `#header` completely (`slots.header === undefined`). Passing `<template #header></template>` supplies a slot function that returns an empty VNode list, so Vue treats the slot as filled.

</details>

## Default & Named Slots — Layout Composition

A layout component defines named outlets (`<slot name="header" />`) and an unnamed default outlet (`<slot />`), while the parent targets them with `#name` (`v-slot:name` shorthand):

::code-wrapper{language="html" filename="BaseCard.vue"}
```html
<template>
  <article class="card">
    <header class="card-head"><slot name="header" /></header>
    <div class="card-body"><slot>No content provided.</slot></div>
    <footer class="card-foot"><slot name="footer" /></footer>
  </article>
</template>
```
::

::code-wrapper{language="html" filename="ProfileCard.vue"}
```html
<template>
  <BaseCard>
    <template #header><h2>Ada Lovelace</h2></template>
    <p>Staff Distributed Systems Engineer</p>
    <template #footer><button>Follow</button></template>
  </BaseCard>
</template>
```
::

Any top-level nodes inside `<BaseCard>` not wrapped in a named `<template #...>` are implicitly grouped into the `#default` slot function.

## Avoiding Empty Wrapper Elements with `$slots`

If a parent omits `#footer`, `<footer class="card-foot"></footer>` above still renders in the DOM with padding and borders! Guard structural wrappers with `$slots`:

**❌ Naive Slot Wrapper (Renders Empty `<footer class="p-4 border-t">`)**

::code-wrapper{language="html"}
```html
<footer class="p-4 border-t">
  <slot name="footer" />
</footer>
```
::

**✅ Pro Guard (`v-if="$slots.footer"`)**

::code-wrapper{language="html"}
```html
<footer v-if="$slots.footer" class="p-4 border-t">
  <slot name="footer" />
</footer>
```
::

Because `$slots.footer` is `undefined` when the parent omits `<template #footer>`, Vue skips mounting the `<footer>` DOM element entirely.

## Scoped Slots — Inverted Control (Child Data → Parent Markup)

How can a `<DataTable>` own sorting, selection, and iteration while letting the parent customize how each cell looks? Pass data *out* through `<slot>` attributes, and destructure those **slot props** in the parent's `#row` template:

::code-wrapper{language="html" filename="DataTable.vue"}
```html
<script setup lang="ts" generic="T extends { id: string | number }">
defineProps<{ rows: T[] }>()
</script>

<template>
  <table>
    <tr v-for="(row, index) in rows" :key="row.id">
      <slot name="row" :row="row" :index="index">
        <td>{{ row.id }}</td>
      </slot>
    </tr>
  </table>
</template>
```
::

::code-wrapper{language="html" filename="UsersPage.vue"}
```html
<template>
  <DataTable :rows="users">
    <template #row="{ row, index }">
      <td>#{{ index + 1 }}</td>
      <td><strong>{{ row.name }}</strong></td>
      <td><button @click="removeUser(row.id)">Delete</button></td>
    </template>
  </DataTable>
</template>
```
::

Notice the scope rule: `row` and `index` come from the child (`DataTable`), while `removeUser` comes directly from the parent (`UsersPage`) where the template is authored.

## How Slots Compile Under the Hood

Understanding compilation explains performance and reactivity behavior. A template with slots compiles directly to an object of functions passed as the 3rd argument to `h()`:

| Authoring Syntax | Compiled Render Function Equivalent | When Does It Execute? |
|---|---|---|
| `Prop: :title="msg"` | `h(Card, { title: msg.value })` | Parent render pass |
| `Slot: <Card>{{ msg }}</Card>` | `h(Card, null, { default: () => [msg.value] })` | Child render pass (lazy!) |
| `Scoped: <List v-slot="{ item }">` | `h(List, null, { default: ({ item }) => ... })` | Child render pass per item |

::code-wrapper{language="typescript" filename="compiled-slots.ts"}
```typescript
import { h } from 'vue'
import DataTable from './DataTable.vue'

// <DataTable :rows="users"><template #row="{ row }"><td>{{ row.name }}</td></template></DataTable>
export const render = () =>
  h(DataTable, { rows: users.value }, {
    row: ({ row }: { row: User }) => [h('td', row.name)],
  })
```
::

Because the slot body runs inside `DataTable`'s render effect, reading reactive dependencies used *only* inside the slot triggers a re-render of the child rather than forcing the parent to re-run first.

## Dynamic Slot Names & Renderless Components

Dynamic slot names (`#[column.key]`) let schema-driven grids expose one custom slot per column, while **renderless components** omit their own DOM wrapper and delegate 100% of rendering to a default scoped slot:

::code-wrapper{language="html" filename="DynamicColumnSlot.vue"}
```html
<!-- Parent targets any column dynamically via #[colName] -->
<SmartGrid :columns="['name', 'status']" :rows="orders">
  <template #[activeColumn]="{ value }">
    <span class="badge">{{ value }}</span>
  </template>
</SmartGrid>
```
::

::code-wrapper{language="html" filename="TogglePrimitive.vue"}
```html
<script setup lang="ts">
import { ref } from 'vue'
const open = ref(false)
const toggle = () => { open.value = !open.value }
</script>

<template>
  <slot :open="open" :toggle="toggle" />
</template>
```
::

## 💡 Tips & Tricks

- **Architecture**: Prefer **composables** (`useMouse()`, `useToggle()`) over renderless components for pure state logic—composables allocate zero component instance overhead. Reach for renderless components only when coordinating scoped DOM subtrees or vnode injection.
- **Type Safety**: Combine `<script setup lang="ts" generic="T">` with `defineSlots()` (Vue 3.3+) to enforce exact slot names and scoped prop types in consumer templates:

::code-wrapper{language="typescript"}
```typescript
defineSlots<{
  default?: () => any
  item: (props: { row: T; selected: boolean }) => any
}>()
```
::

- **Shorthand**: When a component only uses the **default** scoped slot, bind `v-slot` directly on the component tag (`<TogglePrimitive v-slot="{ open, toggle }">`) instead of adding an extra `<template #default>`.
- **Forwarding**: To forward all incoming slots from a wrapper component down to an inner base component, iterate `$slots`:

::code-wrapper{language="html"}
```html
<BaseInput v-bind="$attrs">
  <template v-for="(_, name) in $slots" #[name]="slotProps">
    <slot :name="name" v-bind="slotProps ?? {}" />
  </template>
</BaseInput>
```
::

## ⚠️ Edge Cases & Gotchas

- **Scope Confusion**: Expressions inside `<Child>{{ count }}</Child>` **always** resolve against the parent's `<script setup>`, never the child's internal variables—unless explicitly passed via scoped slot props.
- **Empty Slot Trap**: `$slots.header` is truthy even when the parent passes `<template #header><!-- comment --></template>` or `<template #header><span v-if="false" /></template>`. Check the returned VNodes (filtering out `Comment` VNodes) if you must detect visually empty slots:

::code-wrapper{language="typescript"}
```typescript
import { Comment, useSlots } from 'vue'
const slots = useSlots()
const hasRealHeader = () => slots.header?.().some((v) => v.type !== Comment) ?? false
```
::

- **Syntax Error**: Mixing shorthand default `v-slot="{ x }"` on the component tag together with named `<template #footer>` children is a Vue compiler error because slot scope becomes ambiguous. Wrap the default slot in `<template #default="{ x }">` whenever named slots are also present.
- **Tag Restriction**: `v-slot` / `#name` is only valid on `<template>` or custom component tags—putting `#header` on a plain `<div #header>` fails template compilation.

## 🔍 Spot the Bug

Why does this template fail to compile?

::code-wrapper{language="html" filename="AmbiguousSlots.vue"}
```html
<template>
  <PaginatedList :items="products" v-slot="{ item }">
    <ProductRow :product="item" />

    <template #empty>
      <p>No products match your filter.</p>
    </template>
  </PaginatedList>
</template>
```
::

<details>
<summary>Answer</summary>

Vue throws `v-slot can only be used on components or <template> tags, and cannot be mixed with named slots`. When `v-slot` is placed directly on `<PaginatedList>`, Vue treats *everything* inside as the default slot and cannot cleanly separate `<template #empty>` scope.

**Pro Fix** — wrap the default scoped slot in an explicit `<template #default="{ item }">` sibling:

::code-wrapper{language="html"}
```html
<template>
  <PaginatedList :items="products">
    <template #default="{ item }">
      <ProductRow :product="item" />
    </template>
    <template #empty>
      <p>No products match your filter.</p>
    </template>
  </PaginatedList>
</template>
```
::

</details>
