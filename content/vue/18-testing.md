---
title: "18 — Testing"
description: "Vue Test Utils mounting, `effectScope` for composable tests, Pinia store mocking, async test patterns, `flushPromises`."
section: "Advanced"
tags: ["testing"]
---

# 18 — Testing

In Vue, a click triggers two separate asynchronous queues: JavaScript's microtask queue (where API Promises resolve) and Vue's scheduler flush queue (where reactive state patches the DOM). When tests flake or mysteriously fail, it is almost always because an assertion ran between those two queues. A pro tests Vue by controlling isolation boundaries—mounting components with explicit stubs, wrapping stateful composables in `effectScope`, and flushing both Promises and DOM ticks deterministically.

**Practice goal** · Wait for both an API response and a DOM update.

## Quick prediction

What happens in this Vue example?

::code-wrapper{language="typescript"}
```typescript
await wrapper.find('button').trigger('click')
```
::

<details>
<summary>Check your reasoning</summary>

`await trigger('click')` flushes Vue's synchronous event handler and one `nextTick()` DOM patch, **not** pending network Promises. If the click handler calls `fetch()`, you must also `await flushPromises()` before asserting on the rendered response.

</details>

## Component Mount — `mount` vs `shallowMount`

| Strategy | Child Components | Best For | Hidden Risk |
|---|---|---|---|
| `mount(Comp)` | Rendered normally | Integration-style UI & slot verification | Slow or brittle if children hit network/WebGL |
| `shallowMount(Comp)` | Auto-stubbed (`<child-stub>`) | Strict unit isolation of complex parents | Masks broken child props or slot contracts |
| `mount` + selective `stubs` | Only named heavy children stubbed | Production sweet spot | None — real children run, heavy widgets stub out |

Mount with props, slots, and selective `global` stubs so tests verify real rendering without booting routers or heavy charts:

::code-wrapper{language="typescript" filename="UserCard.spec.ts"}
```typescript
import { mount } from '@vue/test-utils'
import { createTestingPinia } from '@pinia/testing'
import UserCard from './UserCard.vue'

const wrapper = mount(UserCard, {
  props: { user: { id: 1, name: 'Ada' } },
  slots: { header: '<h2>Profile</h2>' },
  global: {
    plugins: [createTestingPinia()],
    stubs: { RouterLink: true, HeavyChart: '<div />' },
    provide: { apiBase: 'https://test.local' },
  },
})
```
::

Assert emitted events and `v-model` updates by awaiting every DOM interaction:

::code-wrapper{language="typescript" filename="UserCardEvents.spec.ts"}
```typescript
await wrapper.find('[data-testid="delete-btn"]').trigger('click')
expect(wrapper.emitted('delete')?.[0]).toEqual([1])

await wrapper.find('input').setValue('Grace')
expect(wrapper.emitted('update:modelValue')?.[0]).toEqual(['Grace'])
```
::

## Testing Composables — `effectScope` Cleanup

If a composable creates `watch` or `watchEffect` timers and you call it bare inside `it()`, those reactive effects stay alive in memory after the test finishes, polluting later tests.

❌ **Naive composable call (leaks active watchers across tests)**:

::code-wrapper{language="typescript"}
```typescript
it('increments', () => {
  const { count, increment } = useCounter() // ❌ internal watch() never stops!
  increment()
  expect(count.value).toBe(1)
})
```
::

✅ **Pro fix — isolate every test inside an `effectScope()`**:

::code-wrapper{language="typescript" filename="useCounter.spec.ts"}
```typescript
let scope = effectScope()
beforeEach(() => { scope = effectScope() })
afterEach(() => { scope.stop() }) // disposes all watchers/timers created inside

it('notifies watchers inside scope', async () => {
  const spy = vi.fn()
  const { count, increment } = scope.run(() => {
    const api = useCounter()
    watch(api.count, spy)
    return api
  })!
  increment()
  await nextTick()
  expect(spy).toHaveBeenCalledWith(1, 0)
})
```
::

`scope.stop()` triggers `onScopeDispose` hooks and tears down every `watch` registered inside `scope.run()`, matching what Vue does when a real component unmounts.

## Testing Pinia Stores

Use a fresh `createPinia()` per test when testing real store logic with mocked API modules, or `createTestingPinia()` when mounting components that only need stubbed store actions.

::code-wrapper{language="typescript" filename="userStore.spec.ts"}
```typescript
beforeEach(() => {
  setActivePinia(createPinia()) // fresh singleton per test — zero state bleed
})

it('authenticates and stores token', async () => {
  vi.spyOn(api, 'login').mockResolvedValue({ user: { id: 1, name: 'Ada' }, token: 't1' })
  const store = useUserStore()

  await store.login({ email: 'ada@dev.io', password: 'secret' })
  expect(store.isAuthenticated).toBe(true)
  expect(store.token).toBe('t1')
})
```
::

## Async Testing — `flushPromises` vs `nextTick`

- **`nextTick()`** waits one cycle of Vue's internal reactivity scheduler so synchronous state mutations reach the DOM.
- **`flushPromises()`** drains resolved Promise chains (mocked `fetch`, Axios, dynamic imports) AND triggers the resulting Vue DOM update.

❌ **Naive async test (asserts while `fetch` microtask is still pending)**:

::code-wrapper{language="typescript"}
```typescript
const wrapper = mount(AsyncProfile) // calls fetch('/api/me') in onMounted
await nextTick()
expect(wrapper.text()).toContain('Ada') // ❌ Fails: still renders "Loading..."
```
::

✅ **Pro fix — drain pending Promises with `flushPromises()`**:

::code-wrapper{language="typescript" filename="AsyncProfile.spec.ts"}
```typescript
vi.spyOn(globalThis, 'fetch').mockResolvedValue({
  ok: true,
  json: () => Promise.resolve({ name: 'Ada' }),
} as Response)

const wrapper = mount(AsyncProfile, { props: { userId: 1 } })
expect(wrapper.text()).toContain('Loading')

await flushPromises() // drains fetch() + res.json() + Vue DOM patch
expect(wrapper.text()).toContain('Ada')

await wrapper.setProps({ userId: 2 })
await flushPromises()
expect(fetch).toHaveBeenLastCalledWith('/api/users/2')
```
::

## 💡 Tips & Tricks

- **Resilience**: Query elements via `data-testid` (`wrapper.find('[data-testid="submit"]')`) instead of CSS classes—Tailwind utilities and design refactors change constantly, while test IDs express stable intent.
- **Determinism**: Stub `<Transition>` and `<TransitionGroup>` globally (`stubs: { Transition: true }`) in unit tests so leave animations finish synchronously instead of hanging DOM removal.
- **Mocking**: Hoist API module mocks at the top of the file with `vi.mock('@/api/client')` and call `vi.clearAllMocks()` in `beforeEach` so call counts never leak across tests.
- **Idiom**: Inspect `wrapper.emitted('save')` carefully—it returns an array of payload tuples (`[[firstCallArg1], [secondCallArg1]]`), not the raw payload directly.
- **Debug**: When a test fails unexpectedly, log `wrapper.html()` to inspect stub tags and conditional `v-if` branches right at the failure moment.

## ⚠️ Edge Cases & Gotchas

- **Gotcha (`v-model.lazy`)**: `input.setValue('x')` dispatches an `input` event, which leaves `v-model.lazy` untouched because `.lazy` listens for `change`. Set `input.element.value = 'x'` and `await input.trigger('change')` instead.
- **Gotcha (Setup Store `$reset`)**: Calling `store.$reset()` throws an error on Composition API (`setup()`) Pinia stores unless you explicitly define and return a custom `$reset()` action.
- **Gotcha (Parameterized Getters)**: Pinia getters that return a lookup function (`store.byId(42)`) are plain function calls under the hood—they are not cached by `computed` and run fresh on every invocation.
- **Gotcha (Teleport Targets)**: Components using `<Teleport to="#modal-root">` throw or render outside `wrapper.html()` unless you create `<div id="modal-root">` in `document.body` during `beforeEach` (or stub `Teleport: true`).
- **Gotcha (Fake Timers + Promises)**: When testing debounced watchers with `vi.useFakeTimers()`, advance the clock first (`vi.advanceTimersByTime(300)`) and then `await nextTick()` so the scheduled Vue watcher flush actually runs.

## 🔍 Spot the Bug

Why does `expect(wrapper.emitted('increment'))` fail with `undefined` here?

::code-wrapper{language="typescript" filename="Counter.spec.ts"}
```typescript
it('emits increment on click', () => {
  const wrapper = mount(Counter)
  wrapper.find('button').trigger('click')
  expect(wrapper.emitted('increment')).toBeTruthy()
})
```
::

<details>
<summary>Answer</summary>

`trigger('click')` is asynchronous and returns a Promise. Without `await`, the `expect(...)` line runs synchronously before Vue Test Utils dispatches and flushes the click event.

Make the test `async` and `await` the trigger:

::code-wrapper{language="typescript"}
```typescript
it('emits increment on click', async () => {
  const wrapper = mount(Counter)
  await wrapper.find('button').trigger('click')
  expect(wrapper.emitted('increment')).toBeTruthy()
})
```
::

Every DOM mutation helper in Vue Test Utils (`trigger`, `setValue`, `setProps`) returns a Promise that must be awaited.

</details>
