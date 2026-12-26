---
title: "23 — TypeScript with React"
description: "Typed props, hooks, generics, event types."
section: "Advanced"
tags: ["typescript", "with", "react"]
---

# 23 — TypeScript with React

In plain JavaScript, an impossible prop combination—like `<Button href="/docs" disabled />` or `<Modal isOpen onClose={undefined} />`—silently slips into production until a user clicks it. TypeScript turns your component APIs into compile-time contracts: the compiler verifies every JSX tree, narrows event targets automatically, and guides teammates with instant autocomplete. Staff engineers don't slap `any` or loose optional bags onto components; they model valid UI states with **discriminated unions**, **generic components**, and built-in `ComponentProps` helpers so illegal UI states cannot even compile.

**Practice goal** · Require a handler only in editable mode.

## Quick prediction

What happens in this component or test?

::code-wrapper{language="typescript"}
```typescript
type Props = { mode: 'read' } | { mode: 'edit'; onSave: () => void }
// Caller renders: <Editor mode="edit" />
```
::

<details>
<summary>Check your reasoning</summary>

TypeScript fails at compile time with *"Property 'onSave' is missing in type '{ mode: \"edit\"; }'"*. Because `Props` is a discriminated union on `mode`, narrowing `mode` to `'edit'` makes `onSave` strictly required, whereas `<Editor mode="read" />` forbids passing `onSave` altogether.

</details>

## Typing Component Props & `ReactNode`

Use `interface` (or `type`) for component props and type `children` as `ReactNode`—which accepts elements, strings, numbers, fragments, booleans, and `null`.

**❌ Too Narrow (`JSX.Element`)**:

::code-wrapper{language="typescript"}
```typescript
// ❌ Rejects strings (<Badge>New</Badge>) and conditional children ({count > 0 && <Icon />})!
interface BadBadgeProps { children: React.JSX.Element }
```
::

**✅ Pro Fix (`ReactNode`)**:

::code-wrapper{language="typescript"}
```typescript
import type { ReactNode } from 'react'

interface ButtonProps {
  variant?: 'primary' | 'ghost' | 'danger'
  children: ReactNode
  onClick?: () => void
}
```
::

## Discriminated Unions Beat Optional Prop Bags

**❌ Naive Bag of Optionals**: Allows invalid combos like `<Alert status="error" />` missing `errorMessage`, or `<Alert status="ok" errorMessage="failed" />`.

::code-wrapper{language="typescript"}
```typescript
interface LooseAlertProps {
  status: 'ok' | 'error'
  errorMessage?: string
}
```
::

**✅ Pro Discriminated Union**:

::code-wrapper{language="typescript"}
```typescript
type AlertProps =
  | { status: 'ok'; message: string }
  | { status: 'error'; errorMessage: string; retry: () => void }

function Alert(props: AlertProps) {
  if (props.status === 'error') {
    return <div role="alert">{props.errorMessage} <button onClick={props.retry}>Retry</button></div>
  }
  return <div>{props.message}</div>
}
```
::

**Why**: Narrowing on `props.status` gives exhaustive type-checking inside the component while preventing callers from omitting required fields for a specific mode.

## Generic Components

When a reusable list, select dropdown, or table works over any item shape `T`, make the component function itself generic so callbacks infer the exact item type without `any`:

::code-wrapper{language="typescript"}
```typescript
interface SelectListProps<T> {
  items: readonly T[]
  getKey: (item: T) => string | number
  onSelect: (item: T) => void
  renderItem: (item: T) => React.ReactNode
}

export function SelectList<T>({ items, getKey, onSelect, renderItem }: SelectListProps<T>) {
  return (
    <ul>
      {items.map(item => (
        <li key={getKey(item)} onClick={() => onSelect(item)}>{renderItem(item)}</li>
      ))}
    </ul>
  )
}
```
::

*(Note: In `.tsx` files, if you write a generic arrow function `<T,>(props: Props<T>) => ...`, the trailing comma in `<T,>` is required so the parser doesn't confuse `<T>` with a JSX tag. Regular `function SelectList<T>(...)` needs no comma.)*

## Typing DOM Events

Inline JSX handlers (`onChange={e => ...}`) infer `e` automatically! When extracting named event handlers, parameterize React's SyntheticEvent by the specific HTML element:

| Event | TypeScript Type | `e.currentTarget` Type |
|---|---|---|
| Input / Select change | `React.ChangeEvent<HTMLInputElement>` | `HTMLInputElement` (`.value`, `.checked`) |
| Form submission | `React.FormEvent<HTMLFormElement>` | `HTMLFormElement` (`new FormData(e.currentTarget)`) |
| Button click | `React.MouseEvent<HTMLButtonElement>` | `HTMLButtonElement` (`.disabled`) |
| Keyboard press | `React.KeyboardEvent<HTMLInputElement>` | `HTMLInputElement` (`e.key === 'Enter'`) |

::code-wrapper{language="typescript"}
```typescript
function LoginForm() {
  function handleSubmit(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault()
    const data = new FormData(e.currentTarget) // Always prefer currentTarget over target!
  }
  return <form onSubmit={handleSubmit}><button type="submit">Sign In</button></form>
}
```
::

**Why `e.currentTarget` over `e.target`**: `e.target` is typed merely as `EventTarget` (whatever nested `<span>` or `<svg>` was clicked), whereas `e.currentTarget` is strictly typed as the `<form>` or `<button>` element the listener is attached to.

## Typing Hooks (`useState`, `useRef`, `useReducer`, Context)

TypeScript infers primitives (`useState(0)` → `number`), but empty initial states (`null` or `[]`) require an explicit type argument so they aren't inferred as `null` or `never[]`:

::code-wrapper{language="typescript"}
```typescript
const [user, setUser] = useState<User | null>(null)
const inputRef = useRef<HTMLInputElement>(null) // RefObject<HTMLInputElement | null>
const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
```
::

Type `createContext` with `undefined` default plus a custom guard hook so consumers never have to write `ctx!` non-null assertions:

::code-wrapper{language="typescript"}
```typescript
const AuthContext = createContext<AuthValue | undefined>(undefined)

export function useAuth(): AuthValue {
  const ctx = useContext(AuthContext)
  if (!ctx) throw new Error('useAuth must be used inside <AuthProvider>')
  return ctx // Narrowed to AuthValue!
}
```
::

For `useReducer`, model actions as a discriminated union so invalid payloads fail at compile time:

::code-wrapper{language="typescript"}
```typescript
type Action = { type: 'reset' } | { type: 'step'; delta: number }

function reducer(state: number, action: Action): number {
  return action.type === 'reset' ? 0 : state + action.delta
}
```
::

## Wrapping Native Elements & Refs (`ComponentProps`)

When building design-system wrappers around native `<button>` or `<input>`, inherit every valid HTML attribute (`aria-*`, `disabled`, `type`, `ref`) via `ComponentProps<'button'>` and `Omit` only what you override.

In **React 19+**, `ref` is passed directly as a regular prop—no `forwardRef` wrapper needed!

::code-wrapper{language="typescript"}
```typescript
import type { ComponentProps } from 'react'

type IconButtonProps = Omit<ComponentProps<'button'>, 'onClick'> & {
  label: string
  onPress: () => void
}

export function IconButton({ label, onPress, ...rest }: IconButtonProps) {
  return <button aria-label={label} onClick={onPress} {...rest} />
}
```
::

For **React 18** codebases that still require `forwardRef`, note that the generic parameter order is reversed (`<RefElement, Props>`):

::code-wrapper{language="typescript"}
```typescript
const TextInput = forwardRef<HTMLInputElement, ComponentProps<'input'>>(
  function TextInput(props, ref) {
    return <input ref={ref} {...props} />
  }
)
```
::

## 💡 Tips & Tricks

- **Idiom**: Use `ComponentProps<typeof ThirdPartyChart>` when wrapping external components whose prop interfaces weren't exported by the library author.
- **Safety**: Return `as const` from tuple custom hooks (`return [isOpen, toggle] as const`) so TypeScript infers a fixed `[boolean, () => void]` tuple instead of `(boolean | (() => void))[]`.
- **Idiom**: Prefer domain-level callback signatures on custom components (`onChange: (value: string) => void`) rather than leaking raw DOM events (`React.ChangeEvent<HTMLInputElement>`) to callers.
- **Portability**: Type timer refs with `ReturnType<typeof setTimeout>` instead of `number` or `NodeJS.Timeout` so code compiles cleanly across both browser and Node/SSR environments.

## ⚠️ Edge Cases & Gotchas

- **Gotcha**: Without `as const`, custom tuple hooks widen into an unordered union array, letting callers call a boolean as a function or pass a function as text:

::code-wrapper{language="typescript"}
```typescript
function useToggle(init = false) {
  const [on, setOn] = useState(init)
  return [on, () => setOn(v => !v)] as const // ✅ [boolean, () => void]
}
```
::

- **Gotcha**: Enabling `"exactOptionalPropertyTypes": true` in `tsconfig.json` means `{ size?: 'sm' | 'lg' }` rejects `<Btn size={undefined} />` unless you explicitly write `{ size?: 'sm' | 'lg' | undefined }`.
- **Gotcha**: `React.FC` (`FunctionComponent`) is discouraged in modern React + TypeScript: it prevents clean generic component declarations (`function List<T>`) and adds wrapper noise compared to typing `(props: Props)` directly.
- **Gotcha**: `forwardRef` strips generic type parameters, turning a generic component's `T` into `unknown` unless you cast its signature or upgrade to React 19's direct `ref` prop (`ComponentPropsWithRef`).

## 🔍 Spot the Bug

A developer writes a custom `useDisclosure` tuple hook, yet calling `toggle()` inside a button throws a TypeScript error: *"This expression is not callable. Not all constituents of type 'boolean | (() => void)' are callable."* Why?

::code-wrapper{language="typescript"}
```typescript
function useDisclosure(initial = false) {
  const [isOpen, setIsOpen] = useState(initial)
  const toggle = () => setIsOpen(prev => !prev)
  return [isOpen, toggle]
}

function ModalDemo() {
  const [isOpen, toggle] = useDisclosure()
  return <button onClick={toggle}>{isOpen ? 'Close' : 'Open'}</button>
}
```
::

<details>
<summary>Answer</summary>

By default, TypeScript infers an array literal `[isOpen, toggle]` as a mutable homogeneous array `(boolean | (() => void))[]`, meaning both `isOpen` and `toggle` receive the union type `boolean | (() => void)`.

**Fix**: Append `as const` (or add an explicit return tuple annotation `: [boolean, () => void]`) so TypeScript locks each positional index to its exact type:

::code-wrapper{language="typescript"}
```typescript
function useDisclosure(initial = false) {
  const [isOpen, setIsOpen] = useState(initial)
  const toggle = () => setIsOpen(prev => !prev)
  return [isOpen, toggle] as const
}
```
::

</details>
