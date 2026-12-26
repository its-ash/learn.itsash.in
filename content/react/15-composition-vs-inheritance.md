---
title: "15 — Composition vs. Inheritance"
description: "Slots, render props, compound components."
section: "Intermediate"
tags: ["composition", "vs", "inheritance"]
---

# 15 — Composition vs. Inheritance

Object-oriented UI toolkits reuse widgets through class hierarchies (`class DangerModal extends BaseModal`), tightly coupling subclasses to parent internals that break whenever requirements diverge. React intentionally has **zero component inheritance**: components compose like LEGO bricks by passing JSX elements as props (`children` and named slots), sharing implicit group state via Context (compound components), and extracting behavior into custom hooks. A pro models UI APIs around explicit slots so callers control structure without explosion of boolean configuration props.

**Practice goal** · Keep a draft across a cosmetic layout change.

## Quick prediction

What happens in this component or test?

::code-wrapper{language="javascript"}
```javascript
<Panel><Editor key={id} /></Panel>
```
::

<details>
<summary>Check your reasoning</summary>

`Panel` simply renders its `children` slot without knowing `Editor`'s internals; `Editor`'s state survives cosmetic changes to `Panel` and resets only when `id` changes.

</details>

## Composition Patterns at a Glance

| Pattern | Mechanism | When to Reach for It |
| --- | --- | --- |
| **Containment (`children`)** | Wrapper renders `{children}` | Cards, modals, borders, single-region wrappers |
| **Named Slots** | Props holding JSX (`header={<Nav />}`) | Multi-region layouts (shell with `sidebar` + `main` + `footer`) |
| **Specialization** | Thin wrapper sets default props + forwards `...rest` | `<DangerButton>` wrapping `<Button variant="danger">` |
| **Compound Components** | Parent Context + composable sub-components | `<Tabs>` + `<Tabs.Tab>` + `<Tabs.Panel>` with flexible markup |
| **Render Props** | Function prop (`children(state)`) | Delegating *how* to render dynamic state (virtual rows, drag handles) |
| **Custom Hooks** | Plain JS function calling hooks | Sharing non-visual stateful logic across unrelated components |

## Containment & Named Slots (Killing Prop Explosion)

Instead of adding 12 boolean/string config props to a `Dialog` (`showIcon`, `iconName`, `secondaryBtnText`, `hideFooter`), pass JSX directly into `children` and named slot props.

**❌ Naive Boolean-Soup Component**

::code-wrapper{language="javascript"}
```javascript
<PageHeader title="Billing" subtitle="Manage cards" showExport onExport={dl} badgeText="Pro" />
```
::

**✅ Pro Slot Composition**

::code-wrapper{language="javascript"}
```javascript
function PageHeader({ title, actions, children }) {
  return (
    <header className="page-header">
      <div><h1>{title}</h1>{children}</div>
      <div className="actions">{actions}</div>
    </header>
  )
}
// Caller owns exact JSX inside each slot:
// <PageHeader title="Billing" actions={<ExportBtn />}><ProBadge /> Manage cards</PageHeader>
```
::

**Why**: `PageHeader` now controls **spatial layout** without coupling to buttons, badges, or business callbacks. Plus, passing `<Child />` through `{children}` means `PageHeader`'s own internal state updates don't even re-execute `<Child />` unless the parent caller re-renders!

## Specialization via Prop Forwarding

Where OOP uses `class DangerButton extends Button`, React wraps and forwards `...props`:

::code-wrapper{language="javascript"}
```javascript
function Button({ variant = 'primary', className = '', ...props }) {
  return <button className={`btn btn-${variant} ${className}`} {...props} />
}

function DangerButton(props) {
  return <Button variant="danger" {...props} />
}
```
::

Any future attribute `Button` supports (`disabled`, `aria-busy`, `ref` in React 19) automatically works on `DangerButton`.

## Compound Components (Context-Backed Groups)

When 4+ related sub-parts share state (like `<select>` and `<option>`), named slots turn ugly (`avatarSlot`, `titleSlot`, `tabsSlot`, `panelSlot`). Compound components share state implicitly over Context while letting the caller arrange markup freely:

::code-wrapper{language="javascript"}
```javascript
const TabsCtx = createContext(null)

function useTabs() {
  const ctx = useContext(TabsCtx)
  if (!ctx) throw new Error('Tabs sub-components must render inside <Tabs>')
  return ctx
}

export function Tabs({ defaultTab, children }) {
  const [active, setActive] = useState(defaultTab)
  return <TabsCtx.Provider value={{ active, setActive }}>{children}</TabsCtx.Provider>
}
```
::

Sub-components read `useTabs()` so the consumer never drills `active` or `setActive`:

::code-wrapper{language="javascript"}
```javascript
Tabs.Tab = function Tab({ id, children }) {
  const { active, setActive } = useTabs()
  return <button role="tab" aria-selected={active === id} onClick={() => setActive(id)}>{children}</button>
}

Tabs.Panel = function Panel({ id, children }) {
  const { active } = useTabs()
  return active === id ? <section role="tabpanel">{children}</section> : null
}
```
::

## Render Props vs. Higher-Order Components (HOCs)

- **Render prop**: Pass a function (`children={state => <View {...state} />}`) when a wrapper owns DOM measurement or virtualization geometry and the consumer owns the item JSX.
- **HOC (`withAuth(Comp)`)**: Legacy wrapper factory. Avoid in new code — custom hooks (`const user = useAuth()`) eliminate wrapper hell in DevTools, ref-dropping bugs, and hidden prop collisions.

If maintaining a legacy HOC, **never** call the factory inside a component's render body:

**❌ HOC Inside Render (Destroys State Every Render)**

::code-wrapper{language="javascript"}
```javascript
function Screen() {
  const Guarded = withAuth(Settings) // creates brand-new component reference every render!
  return <Guarded />
}
```
::

**✅ Hoisted Outside Render**

::code-wrapper{language="javascript"}
```javascript
const GuardedSettings = withAuth(Settings)
function Screen() {
  return <GuardedSettings />
}
```
::

**Why**: Every call to `withAuth(Settings)` returns a new function object (`prevType !== nextType`). React's reconciler tears down the entire `<Guarded />` DOM and state tree on every parent render.

## 💡 Tips & Tricks

- **Performance**: Passing heavy subtrees via `{children}` acts as a free render optimization — when a stateful wrapper (`ScrollTracker`) updates its own `useState`, React skips re-rendering `{children}` because the `children` JSX reference came from the parent above!
- **Safety**: Always wrap compound-component `useContext` calls in a helper (`useTabs()`) that throws a clear `<Tabs.Tab> must be inside <Tabs>` message when context is `null`.
- **Idiom**: Prefer **Context-based** compound components over `React.Children.map` + `cloneElement` — Context works seamlessly even when a user wraps `<Tabs.Tab>` inside a custom `<div>` or `<Tooltip>`, whereas `cloneElement` breaks across intermediate wrappers.
- **Clarity**: Cap named slots at 2–3 regions (`header`, `sidebar`, `footer`). Once a component demands 5+ slots, promote it to a compound component family.

## ⚠️ Edge Cases & Gotchas

- **Gotcha (Slot JSX Evaluates Eagerly)**: Passing `sidebar={<HeavyAdminTree />}` creates the React element object immediately, and once mounted by the layout, renders it. If the layout conditionally hides `sidebar` before mounting, pass a render function (`renderSidebar={() => <HeavyAdminTree />}`) when even constructing props is expensive.
- **Gotcha (`cloneElement` Fails Through Wrappers)**: Injecting props via `Children.map(children, c => cloneElement(c, { isActive }))` injects `isActive` onto only **direct** children. Wrapping `<Option>` in `<div>` or `<MyOption>` silently drops the injected prop.
- **Gotcha (Static Properties Are Cosmetic)**: `Modal.Close = CloseButton` does not enforce hierarchy — someone rendering `<Modal.Close />` *outside* `<Modal>` will read `undefined`/`null` from `ModalContext`.
- **Gotcha (Prop Order in Specialization Wrappers)**: Put `{...props}` in the position that matches your override contract:

::code-wrapper{language="javascript"}
```javascript
// {...props} BEFORE locked prop prevents accidental override; AFTER allows caller override
const SubmitButton = props => <Button {...props} type="submit" />
```
::

- **Gotcha (Inline Render Props Break `React.memo`)**: Passing `<VirtualList>{row => <Row {...row} />}</VirtualList>` creates a fresh closure every render; wrap the render callback in `useCallback` if `VirtualList` is memoized.

## 🔍 Spot the Bug

A team wraps `<Editor />` in a responsive `<LayoutShell>` that switches between mobile and desktop wrappers when the window crosses `768px`, and users complain that resizing the browser wipes out everything they typed:

::code-wrapper{language="javascript"}
```javascript
function Workspace({ isMobile }) {
  function MobileCard({ children }) { return <section className="m-card">{children}</section> }
  function DesktopCard({ children }) { return <div className="d-card">{children}</div> }

  const Shell = isMobile ? MobileCard : DesktopCard
  return <Shell><Editor /></Shell>
}
```
::

<details>
<summary>Answer</summary>

There are **two** compound composition bugs here:
1. `MobileCard` and `DesktopCard` are defined **inside** `Workspace`, creating brand-new component function identities on *every single render* — so `<Editor />` unmounts on every re-render of `Workspace` even without resizing!
2. Even hoisted outside, switching the root wrapper component from `MobileCard` (`<section>`) to `DesktopCard` (`<div>`) changes the parent Fiber type, tearing down its entire subtree (including `<Editor />`).

**Fix**: hoist a single consistent wrapper element and vary styling via props/classes so `<Editor />`'s Fiber path never changes:

::code-wrapper{language="javascript"}
```javascript
function LayoutCard({ isMobile, children }) {
  return <div className={isMobile ? 'm-card' : 'd-card'}>{children}</div>
}

function Workspace({ isMobile }) {
  return <LayoutCard isMobile={isMobile}><Editor /></LayoutCard>
}
```
::

</details>
