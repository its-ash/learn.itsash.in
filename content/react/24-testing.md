---
title: "24 — Testing"
description: "React Testing Library, mocking, interaction tests."
section: "Advanced"
tags: ["testing"]
---

# 24 — Testing

Component tests fail in real engineering teams not because assertions are missing, but because tests assert internal state hooks and CSS class names that break on every innocent refactor. Staff engineers picture a component test as an automated screen-reader user: it mounts the React fiber tree into a simulated DOM (`jsdom`), queries accessible ARIA roles and labels, dispatches full browser event sequences (`focus` → `keydown` → `input` → `click`), and asserts visible outcomes. Testing observable behavior gives you fearless refactoring without brittle test suites.

**Practice goal** · Wait for an alert to disappear after retry.

## Quick prediction

What happens when this query runs on an alert that is already visible, and you want to verify it disappears after clicking "Retry"?

::code-wrapper{language="javascript"}
```javascript
await screen.findByRole('alert')
```
::

<details>
<summary>Check your reasoning</summary>

`findByRole` resolves immediately because the alert is *already* in the DOM—it waits for appearance, not removal. To assert immediate absence use `expect(screen.queryByRole('alert')).not.toBeInTheDocument()`, and to wait for an existing element to unmount asynchronously use `await waitForElementToBeRemoved(() => screen.queryByRole('alert'))`.

</details>

## Setup: Vitest + React Testing Library

Install Vitest, `jsdom` for fast Node-based DOM simulation, React Testing Library for rendering and queries, `user-event` for realistic browser input sequences, and `jest-dom` for semantic DOM matchers like `toBeInTheDocument()`.

::code-wrapper{language="bash" filename="install.sh"}
```bash
npm install -D vitest @testing-library/react @testing-library/user-event @testing-library/jest-dom jsdom
```
::

Register `jest-dom` matchers once in a setup file so every test file inherits assertions like `toHaveAccessibleName()` and `toBeDisabled()`.

::code-wrapper{language="javascript" filename="vitest.setup.js"}
```javascript
import '@testing-library/jest-dom/vitest'
```
::

Configure Vitest to mount components inside `jsdom` and skip redundant CSS parsing during unit tests.

::code-wrapper{language="javascript" filename="vitest.config.js"}
```javascript
import { defineConfig } from 'vitest/config'
import react from '@vitejs/plugin-react'

export default defineConfig({
  plugins: [react()],
  test: {
    environment: 'jsdom',
    setupFiles: ['./vitest.setup.js'],
    globals: true,
    css: false,
  },
})
```
::

## The Core Pattern: Render → Interact → Assert

Every resilient React test follows three steps: render the component with real props, locate elements the way an assistive-technology user finds them (`getByRole`), and drive interactions asynchronously with `userEvent`.

::code-wrapper{language="javascript" filename="Button.test.jsx"}
```javascript
import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { expect, it, vi } from 'vitest'
import Button from './Button'

it('fires onClick when activated by the user', async () => {
  const user = userEvent.setup()
  const handleClick = vi.fn()
  render(<Button label="Save" onClick={handleClick} />)

  await user.click(screen.getByRole('button', { name: 'Save' }))
  expect(handleClick).toHaveBeenCalledOnce()
})
```
::

## Query Priority & Async Variants

Choosing the right query enforces accessibility for free: if `getByRole('button', { name: 'Submit' })` cannot find your button, a real screen-reader user cannot find it either.

| Priority | Query | Primary Use Case |
| :--- | :--- | :--- |
| **1 (Best)** | `getByRole` | Interactive controls, headings, landmarks, alerts (`{ name: '...' }`) |
| **2** | `getByLabelText` | Form inputs, selects, and textareas bound to a `<label>` |
| **3** | `getByPlaceholderText` | Fallback only when no visible label exists (fix the UI if possible) |
| **4** | `getByText` | Non-interactive paragraphs, badges, and status messages |
| **5** | `getByDisplayValue` / `getByAltText` | Pre-filled form values and `<img alt="...">` elements |
| **6 (Last Resort)** | `getByTestId` | Canvas nodes or dynamic containers with no semantic role or text |

Each query comes in three timing/cardinality variants:
- **`getBy*` / `getAllBy*`**: Synchronous; throws immediately if `0` matches (or `>1` for `getBy*`). Use for elements already rendered.
- **`queryBy*` / `queryAllBy*`**: Synchronous; returns `null` (or `[]`) when absent. Use **only** to assert an element is *not* in the DOM.
- **`findBy*` / `findAllBy*`**: Asynchronous; polls with `MutationObserver` up to `1000ms` by default. Use whenever rendering waits on a `Promise` or state transition.

**❌ Naive: Coupling tests to `data-testid`**

::code-wrapper{language="javascript"}
```javascript
expect(screen.getByTestId('submit-btn')).toBeInTheDocument()
```
::

**✅ Pro Fix: Querying by accessible role and name**

::code-wrapper{language="javascript"}
```javascript
expect(screen.getByRole('button', { name: /submit/i })).toBeEnabled()
```
::

**Why**: A `<div data-testid="submit-btn">` passes the naive test even though keyboard users cannot focus or activate it; `getByRole('button')` verifies semantic HTML, accessible naming, and interactive state in one line.

## `userEvent` over `fireEvent`

**❌ Naive: Dispatching a synthetic `change` event directly**

::code-wrapper{language="javascript"}
```javascript
fireEvent.change(input, { target: { value: 'hello' } })
```
::

**✅ Pro Fix: Simulating the full browser interaction pipeline**

::code-wrapper{language="javascript"}
```javascript
const user = userEvent.setup()
await user.type(input, 'hello')
await user.keyboard('{Enter}')
```
::

**Why**: `fireEvent.change` dispatches a single synthetic DOM event, bypassing `focus`, `keydown`, `keyup`, and disabled/readOnly checks—so broken `onKeyDown` handlers or unfocusable inputs slip right past your test suite. `userEvent` runs the exact browser event sequence per character and respects element visibility and disabled attributes.

## Testing Async Components & Removal

When a component fetches data, combine `findBy*` (to await the resolved UI) with `waitForElementToBeRemoved` or `queryBy*` (to verify loading spinners or error banners clear cleanly).

::code-wrapper{language="javascript" filename="UserProfile.test.jsx"}
```javascript
import { render, screen, waitForElementToBeRemoved } from '@testing-library/react'
import { expect, it, vi } from 'vitest'
import UserProfile from './UserProfile'

it('replaces loading spinner with fetched user name', async () => {
  vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
    Response.json({ name: 'Alice' })
  )
  render(<UserProfile userId={1} />)

  await waitForElementToBeRemoved(() => screen.queryByRole('status'))
  expect(screen.getByRole('heading', { name: 'Alice' })).toBeInTheDocument()
})
```
::

For network-layer mocking across multiple endpoints without monkey-patching `globalThis.fetch` in every test, teams use **MSW (Mock Service Worker)** to intercept requests at the Fetch/XHR boundary while keeping component code untouched.

## Testing Context Providers & Custom Hooks

Never mock `React.useContext` unless you are explicitly testing a missing-provider error boundary. Wrap the component under test in the real provider via a small helper so provider state and consumer logic run together.

::code-wrapper{language="javascript" filename="renderWithTheme.jsx"}
```javascript
import { render, screen } from '@testing-library/react'
import { ThemeProvider } from './ThemeContext'

function renderWithTheme(ui, { theme = 'dark' } = {}) {
  return render(<ThemeProvider initialTheme={theme}>{ui}</ThemeProvider>)
}

it('applies dark theme state from provider', () => {
  renderWithTheme(<ThemedCard />, { theme: 'dark' })
  expect(screen.getByRole('region')).toHaveAttribute('data-theme', 'dark')
})
```
::

To test a standalone custom hook that returns state and callbacks rather than JSX, use `renderHook` and wrap direct state mutations in `act`.

::code-wrapper{language="javascript" filename="useCounter.test.js"}
```javascript
import { renderHook, act } from '@testing-library/react'
import { useCounter } from './useCounter'

it('increments count safely', () => {
  const { result } = renderHook(() => useCounter(0))
  act(() => result.current.increment())
  expect(result.current.count).toBe(1)
})
```
::

## 💡 Tips & Tricks

- **Idiom**: Assert user-visible behavior (roles, accessible names, form values, URL changes) rather than internal hook state or private helper calls so internal refactors never break green tests.
- **Idiom**: Scope queries inside repeating rows, cards, or sidebars with `within(container)` instead of indexing fragile arrays from `getAllByRole`.

::code-wrapper{language="javascript"}
```javascript
const row = screen.getByRole('row', { name: /invoice #104/i })
await user.click(within(row).getByRole('button', { name: 'Delete' }))
```
::

- **Debug**: Call `screen.debug()` to print the live DOM tree—or `screen.logTestingPlaygroundURL()` to inspect the exact `getByRole` query React Testing Library recommends for your markup.
- **Safety**: Restore spies and timers after every test (`afterEach(() => vi.restoreAllMocks())`) so one test's mocked `fetch` rejection never leaks into the next test.
- **Clarity**: Prefer explicit semantic assertions (`toHaveTextContent`, `toHaveAttribute`, `toBeDisabled`) over `toMatchSnapshot()`. Giant DOM snapshots break on every Tailwind class tweak and train developers to press `u` blindly without reading diffs.

## ⚠️ Edge Cases & Gotchas

- **Gotcha**: Calling `expect(await screen.findByRole('alert')).not.toBeInTheDocument()` always fails—`findBy*` throws a timeout error if the element is absent instead of returning `null`. Use `expect(screen.queryByRole('alert')).not.toBeInTheDocument()` for immediate absence.
- **Gotcha**: Calling `userEvent.setup()` at the `describe` block top level shares keyboard/pointer modifier state across tests. Always call `const user = userEvent.setup()` inside each `it(...)` block (or a per-test factory).
- **Gotcha**: `vi.mock('./api')` is hoisted by Vite's transform above all `import` statements at compile time. Referencing a local top-level variable inside the mock factory throws a `ReferenceError` unless declared with `vi.hoisted()`.

::code-wrapper{language="javascript"}
```javascript
const { mockFetchUser } = vi.hoisted(() => ({ mockFetchUser: vi.fn() }))
vi.mock('./api', () => ({ fetchUser: mockFetchUser }))
```
::

- **Gotcha**: Combining `vi.useFakeTimers()` with `userEvent` deadlocks `await user.click(...)` unless you pass `advanceTimers` so `userEvent`'s internal macrotask delays advance under fake clocks.

::code-wrapper{language="javascript"}
```javascript
vi.useFakeTimers()
const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime })
```
::

- **Gotcha**: `findBy*` defaults to a `1000ms` timeout. When testing debounced inputs or slow transitions under real timers, pass `{ timeout: 3000 }` in the third argument: `await screen.findByText('Saved', {}, { timeout: 3000 })`.

## 🔍 Spot the Bug

This test renders an open `<Modal>` containing a background page button and a modal close button, yet `getByRole('button', { name: 'Delete' })` fails or matches unexpectedly when `<Modal>` sets `aria-hidden="true"` on `#root` and portals into `document.body`:

::code-wrapper{language="javascript"}
```javascript
it('clicks Confirm inside the modal', () => {
  const user = userEvent.setup()
  render(<DeleteAccountPage />)
  user.click(screen.getByRole('button', { name: 'Open Modal' }))
  expect(screen.getByRole('dialog')).toBeInTheDocument()
})
```
::

<details>
<summary>Answer</summary>

`user.click(...)` returns a **Promise** because `userEvent` dispatches pointer, focus, and click events asynchronously across microtasks. Without `await` (and an `async` test function), `expect(screen.getByRole('dialog'))` runs synchronously *before* the click finishes and before React commits the open modal state!

Fix it by making the test `async` and awaiting both the interaction and any async dialog appearance:

::code-wrapper{language="javascript"}
```javascript
it('clicks Confirm inside the modal', async () => {
  const user = userEvent.setup()
  render(<DeleteAccountPage />)
  await user.click(screen.getByRole('button', { name: 'Open Modal' }))
  expect(screen.getByRole('dialog')).toBeInTheDocument()
})
```
::

</details>
