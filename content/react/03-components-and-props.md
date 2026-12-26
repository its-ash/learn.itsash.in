---
title: "03 — Components & Props"
description: "Composition unit, prop patterns, children."
section: "Foundations"
tags: ["components", "props"]
---

# 03 — Components & Props

Components are the LEGO bricks of React: plain JavaScript functions that accept a single **props** object as input and return JSX (or `null`) as output. Why does React enforce strict **one-way data flow** where children can never mutate their props? Under the hood, React's Fiber reconciler skips whole subtrees by comparing previous and next props using `Object.is` referential equality—so treating props as immutable read-only contracts keeps rendering fast, predictable, and free of action-at-a-distance bugs.

**Practice goal** · Design clean, type-safe component APIs using destructured defaults, `children` slots, discriminated unions, and compound components.

## Quick prediction

Can a caller still click this button if they pass `props = { disabled: false }`?

::code-wrapper{language="javascript"}
```javascript
function LockedButton(props) {
  return <button disabled {...props}>Confirm Transfer</button>
}
```
::

<details>
<summary>Check your reasoning</summary>

Yes—the button becomes **enabled**! `<button disabled {...props}>` compiles to an object merge where keys after `{...props}` override keys before it, so `props.disabled: false` overwrites `disabled: true`. Always place enforced security or invariant props **after** the spread: `<button {...props} disabled />`.

</details>

## Pure Function Components & PascalCase

A function component has no `this`, no class lifecycle boilerplate, and one ironclad naming rule: **PascalCase**. JSX compiles `<userCard />` as an unknown HTML tag `<usercard>`, whereas `<UserCard />` passes your function reference to React.

::code-wrapper{language="javascript"}
```javascript
export function UserCard({ name, role, avatarUrl }) {
  if (!name) return null // Returning null produces zero DOM nodes
  return (
    <article className="card">
      <img src={avatarUrl} alt={`${name} avatar`} />
      <h3>{name} — {role}</h3>
    </article>
  )
}
```
::

A component can return a single JSX element, a Fragment (`<>...</>`), `null`, a string/number, an array of keyed elements, or a `createPortal(...)` target.

## Destructuring Defaults & The `null` Trap

`Component.defaultProps` on function components is deprecated in React 18.3+ and bypassed in React 19. Use standard JavaScript parameter destructuring instead—your function signature becomes self-documenting API docs:

::code-wrapper{language="javascript"}
```javascript
function Button({ label, variant = 'primary', type = 'button', ...rest }) {
  return <button type={type} className={`btn-${variant}`} {...rest}>{label}</button>
}
```
::

Watch out for the subtle JavaScript difference between `undefined` and `null` when APIs return nullable JSON columns:

**❌ Naive Default When API Passes `null`**:

::code-wrapper{language="javascript"}
```javascript
function Avatar({ size = 40, src }) {
  return <img src={src} width={size} height={size} alt="" />
}
// <Avatar size={null} /> → size is null, NOT 40!
```
::

**✅ Pro Nullish Coalescing Fallback**:

::code-wrapper{language="javascript"}
```javascript
function Avatar({ size, src }) {
  const px = size ?? 40 // Falls back to 40 for BOTH undefined and null
  return <img src={src} width={px} height={px} alt="" />
}
```
::

**Why**: ES6 default parameters (`size = 40`) only trigger when the argument is strictly `undefined`. `null` counts as an explicit value and bypasses the default.

## Props Are Read-Only (Referential Equality Contract)

Never mutate an object or array prop in place. Objects in JavaScript are passed by reference, so mutating `props.items` silently corrupts the parent's memory without changing the pointer React checks.

**❌ Naive In-Place Prop Mutation**:

::code-wrapper{language="javascript"}
```javascript
function SortedScores({ scores }) {
  scores.sort((a, b) => b - a) // Mutates parent's array in place!
  return <p>Top score: {scores[0]}</p>
}
```
::

**✅ Pro Immutable Derivation**:

::code-wrapper{language="javascript"}
```javascript
function SortedScores({ scores }) {
  const sorted = scores.toSorted((a, b) => b - a) // Fresh sorted copy
  return <p>Top score: {sorted[0]}</p>
}
```
::

**Why**: `Array.prototype.sort()` mutates the shared array reference in place, reordering items in sibling components that expected original insertion order while keeping `Object.is(prevScores, nextScores)` equal to `true`.

## Replace Boolean Prop Explosion with Discriminated Unions

Passing four independent booleans (`isLoading`, `isError`, `isEmpty`, `isSuccess`) permits impossible states like `isLoading && isError`. In TypeScript, model mutually exclusive states with a **discriminated union**:

::code-wrapper{language="typescript"}
```typescript
type StatusProps<T> =
  | { status: 'loading' }
  | { status: 'error'; message: string; onRetry: () => void }
  | { status: 'success'; data: T }

function AsyncPanel<T>(props: StatusProps<T>) {
  if (props.status === 'loading') return <Spinner />
  if (props.status === 'error') {
    return <button onClick={props.onRetry}>Failed: {props.message}</button>
  }
  return <pre>{JSON.stringify(props.data)}</pre>
}
```
::

Now `<AsyncPanel status="error" />` without `message` and `onRetry` fails at compile time before hitting production.

## `children`, Slots & Compound Components

Anything nested between `<Card>...</Card>` arrives automatically in `props.children`. You can also pass JSX into named props ("slots") for multi-region layouts without any special slot syntax:

::code-wrapper{language="javascript"}
```javascript
function PageShell({ header, sidebar, children }) {
  return (
    <div className="shell">
      <header>{header}</header>
      <aside>{sidebar}</aside>
      <main>{children}</main>
    </div>
  )
}
```
::

When a family of components needs to coordinate shared state (like `<Tabs>` and `<Tab>`) without prop drilling or brittle `Children.map` / `cloneElement` loops, pair composition with a small internal Context (**Compound Components**):

::code-wrapper{language="javascript"}
```javascript
const TabsCtx = createContext(null)

export function Tabs({ defaultTab, children }) {
  const [active, setActive] = useState(defaultTab)
  return <TabsCtx.Provider value={{ active, setActive }}>{children}</TabsCtx.Provider>
}

export function Tab({ id, children }) {
  const { active, setActive } = useContext(TabsCtx)
  return (
    <button role="tab" aria-selected={active === id} onClick={() => setActive(id)}>
      {children}
    </button>
  )
}
```
::

Consumers now compose `<Tabs defaultTab="code"><Tab id="code">Code</Tab></Tabs>` freely—even wrapping `<Tab>` inside custom flex containers without breaking state wiring.

## 💡 Tips & Tricks

- **Idiom**: Use `interface ComponentProps` for standard object props and `type` for discriminated unions or intersections; in React 19, `ref` is also passed as a regular prop—no `forwardRef` wrapper needed!
- **Architecture**: Before reaching for Context to cure prop drilling, try **passing already-rendered JSX down** (`<Page userMenu={<Avatar user={user} />} />`). Intermediate layout wrappers no longer need to know `user` exists.
- **Safety**: Don't call `children.map(...)` directly—when a parent passes a single child, `children` is a single object/string, not an array, and `.map` throws `TypeError`. Prefer Context-based compound components, or `Children.toArray(children)` when inspecting direct children is unavoidable.
- **Clarity**: Name callback props `on<Event>` (`onSave`, `onSelect`) in component APIs and `handle<Event>` (`handleSave`, `handleSelect`) for the internal handler functions implementing them.

## ⚠️ Edge Cases & Gotchas

- **Gotcha**: Never declare a component *inside* another component's body!

::code-wrapper{language="javascript"}
```javascript
function Parent() {
  // ❌ Brand-new function reference every render → unmounts & remounts input, losing focus!
  function InnerInput() { return <input /> }
  return <InnerInput />
}
```
::

Every time `Parent` renders, `InnerInput` gets a brand-new function identity (`prevType !== nextType`), forcing React to destroy the entire DOM subtree, wipe local state, and drop keyboard focus on every keystroke. Always define components at module top level.

- **Gotcha**: `key` and (prior to React 19) `ref` are reserved by React and stripped from `props`—if a child component reads `props.key`, it receives `undefined`. Pass an explicit prop like `id={item.id}` alongside `key={item.id}` when the child needs the value.
- **Gotcha**: Forwarding arbitrary custom props via `{...rest}` onto native HTML tags (`<div {...rest} />`) triggers React's `"Invalid DOM property"` warning if `rest` still contains custom camelCase flags like `isActive`. Destructure all custom props out before collecting `...rest`.

## 🔍 Spot the Bug

Toggling the notification checkbox works once, then silently corrupts a sibling profile widget on the same screen that reads from the same `prefs` cache object. Why?

::code-wrapper{language="javascript"}
```javascript
function EmailToggle({ prefs, onSave }) {
  function handleChange() {
    prefs.emailAlerts = !prefs.emailAlerts
    onSave(prefs)
  }
  return <input type="checkbox" checked={prefs.emailAlerts} onChange={handleChange} />
}
```
::

<details>
<summary>Answer</summary>

`prefs.emailAlerts = !prefs.emailAlerts` mutates the incoming `prefs` object **in place**, then passes the *exact same object reference* back to `onSave(prefs)`. If `onSave` calls `setPrefs(nextPrefs)`, React compares `Object.is(prevPrefs, nextPrefs)`, sees they point to the identical memory address (`true`), and **bails out of re-rendering**—while any sibling holding that reference now reads mutated state out of band!

Create and pass a brand-new object copy instead:

::code-wrapper{language="javascript"}
```javascript
function EmailToggle({ prefs, onSave }) {
  return (
    <input
      type="checkbox"
      checked={prefs.emailAlerts}
      onChange={() => onSave({ ...prefs, emailAlerts: !prefs.emailAlerts })}
    />
  )
}
```
::

</details>
