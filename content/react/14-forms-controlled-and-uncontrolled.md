---
title: "14 — Forms: Controlled & Uncontrolled"
description: "Input state, validation, refs vs. state."
section: "Intermediate"
tags: ["forms", "controlled", "uncontrolled"]
---

# 14 — Forms: Controlled & Uncontrolled

Browser form elements (`<input>`, `<select>`, `<textarea>`) already store their own mutable state inside the native DOM. Whenever you render a form in React, you decide per field whether **React state** becomes the single source of truth (controlled) or the **browser DOM** keeps ownership until submit time (uncontrolled). A pro picks controlled inputs when keystrokes drive live UI (formatting, disabling buttons, cross-field rules) and uncontrolled `FormData` when zero-rerender simplicity wins.

**Practice goal** · Clear a controlled field when a record disappears.

## Quick prediction

What happens in this component or test?

::code-wrapper{language="javascript"}
```javascript
<input value={user.name ?? ''} onChange={edit} />
```
::

<details>
<summary>Check your reasoning</summary>

Stays controlled from the very first render, even before `user.name` loads. Passing `value={undefined}` initially makes React mount an uncontrolled input and throw a mode-switch warning once a string arrives.

</details>

## Controlled vs. Uncontrolled Ownership

| Dimension | Controlled (`value` + `onChange`) | Uncontrolled (`defaultValue` + `FormData` / `ref`) |
| --- | --- | --- |
| **Source of truth** | React state (`useState` / `useReducer`) | Native DOM element |
| **Re-renders** | Every keystroke | Zero keystroke re-renders |
| **Live formatting & masking** | Trivial (transform before `setState`) | Difficult (requires imperative DOM mutation) |
| **Programmatic reset/sync** | `setValue('')` updates DOM immediately | `formEl.reset()` or `key` remount |
| **File inputs (`type="file"`)** | Impossible (browser security blocks setting `.value`) | Required (`e.target.files` or `FormData`) |

### Controlled Input Loop & Mode-Switch Trap

In a controlled input, every character flows `DOM input event → onChange → setState → re-render → DOM value`.

**❌ Naive Uninitialized State**

::code-wrapper{language="javascript"}
```javascript
const [email, setEmail] = useState() // email is undefined on render 1!
return <input value={email} onChange={e => setEmail(e.target.value)} />
```
::

**✅ Pro Fix**

::code-wrapper{language="javascript"}
```javascript
const [email, setEmail] = useState('')
return <input value={email} onChange={e => setEmail(e.target.value)} />
```
::

**Why**: React treats `value={undefined}` as *"this input is uncontrolled"*. On the first keystroke, `email` becomes `"a"`, flipping the input to controlled mid-lifecycle and triggering `"A component is changing an uncontrolled input to be controlled"`.

## Live Input Formatting

Because controlled inputs intercept every keystroke before painting, you can normalize or format user input inline:

::code-wrapper{language="javascript"}
```javascript
function PromoCodeInput() {
  const [code, setCode] = useState('')
  const onChange = e => setCode(e.target.value.replace(/[^a-z0-9]/gi, '').toUpperCase().slice(0, 8))
  return <input value={code} onChange={onChange} placeholder="SAVE2026" />
}
```
::

## Uncontrolled Forms with Native `FormData`

When you only need field values on submit, skip `useState` and `useRef` boilerplate altogether — read named inputs straight from `new FormData(e.currentTarget)`:

::code-wrapper{language="javascript"}
```javascript
function ContactForm({ onSend }) {
  function handleSubmit(e) {
    e.preventDefault()
    const data = Object.fromEntries(new FormData(e.currentTarget))
    onSend(data) // { name: '...', email: '...' }
    e.currentTarget.reset()
  }

  return (
    <form onSubmit={handleSubmit}>
      <input name="name" defaultValue="" required />
      <input name="email" type="email" defaultValue="" required />
      <button type="submit">Send</button>
    </form>
  )
}
```
::

## File Inputs (Always Uncontrolled)

Browsers forbid JavaScript from setting `<input type="file" value="..." />` (except `""` to clear) so malicious scripts cannot silently upload `/etc/passwd`. Read files from `e.target.files` and revoke preview blob URLs on cleanup:

::code-wrapper{language="javascript"}
```javascript
function AvatarPicker({ onSelect }) {
  const [preview, setPreview] = useState(null)
  useEffect(() => () => { if (preview) URL.revokeObjectURL(preview) }, [preview])

  function handleFile(e) {
    const file = e.target.files?.[0]
    if (!file) return
    setPreview(URL.createObjectURL(file))
    onSelect(file)
  }
  return <input type="file" accept="image/*" onChange={handleFile} />
}
```
::

## Multi-Field State & Blur-First Validation

For 4–12 controlled fields, bind field `name` attributes to one state object. Validate **on blur** first (so users aren't scolded on character 1 of typing an email), then re-validate **on change** once a field has been touched:

::code-wrapper{language="javascript"}
```javascript
function LoginFields({ onSubmit }) {
  const [v, setV] = useState({ email: '', password: '' })
  const [touched, setTouched] = useState({})
  const err = { email: v.email.includes('@') ? null : 'Invalid email', password: v.password.length >= 8 ? null : 'Min 8 chars' }
  const update = e => setV(s => ({ ...s, [e.target.name]: e.target.value }))
  const touch = e => setTouched(t => ({ ...t, [e.target.name]: true }))

  return (
    <form noValidate onSubmit={e => { e.preventDefault(); if (!err.email && !err.password) onSubmit(v) }}>
      <input name="email" value={v.email} onChange={update} onBlur={touch} />
      {touched.email && err.email && <span>{err.email}</span>}
      <input name="password" type="password" value={v.password} onChange={update} onBlur={touch} />
      {touched.password && err.password && <span>{err.password}</span>}
      <button type="submit">Sign In</button>
    </form>
  )
}
```
::

Notice how `err` is **derived during render** rather than duplicated into a third `useState` — eliminating stale validation bugs!

## 💡 Tips & Tricks

- **Idiom**: Derive synchronous `errors` straight from `values` during render instead of syncing `setErrors(...)` across three handlers — derived state can never go out of sync.
- **Safety**: Always revoke `URL.createObjectURL(file)` inside a `useEffect` cleanup function; otherwise every previewed image leaks raw file bytes in browser memory until tab close.
- **Idiom**: When passing `FormData` with file uploads to `fetch('/upload', { method: 'POST', body: formData })`, **never** manually set the `Content-Type` header — the browser auto-generates `multipart/form-data; boundary=...`.
- **Clarity**: Add `noValidate` to `<form>` when rendering custom accessible error messages so native browser tooltips don't overlap your UI, while keeping HTML attributes (`required`, `type="email"`) for mobile keyboards.
- **Performance**: For 30+ field enterprise forms with complex nested arrays, reach for `react-hook-form` (uncontrolled subscription model) to isolate re-renders to individual dirty fields.

## ⚠️ Edge Cases & Gotchas

- **Gotcha (`value` Without `onChange` Freezes the Input)**: Rendering `<input value={name} />` without `onChange` makes React overwrite every user keystroke back to `name` on commit, locking the field (and logging a warning unless `readOnly` is explicit).
- **Gotcha (`defaultValue` Ignores Prop Updates)**: `defaultValue={user.bio}` is read **only on initial mount**. If `user` switches to a different record without unmounting, the old bio stays in the DOM. Force a clean reset with `<form key={user.id}>`:

::code-wrapper{language="javascript"}
```javascript
<form key={user.id}>
  <textarea name="bio" defaultValue={user.bio} />
</form>
```
::

- **Gotcha (Checkboxes Use `checked`, Not `value`)**: On `<input type="checkbox" />` and `<input type="radio" />`, `value` sets the string submitted in `FormData`, **not** the toggle state. Always bind `checked` + `e.target.checked` (or `defaultChecked`).
- **Gotcha (`Object.fromEntries(formData)` Drops Multi-Checkboxes)**: If three `<input type="checkbox" name="tags" />` boxes are checked, `Object.fromEntries(formData)` keeps only the **last** value. Read multi-value fields explicitly with `formData.getAll('tags')`.
- **Gotcha (Numeric Inputs Snapping to `0` on Backspace)**: Coercing `parseInt(e.target.value, 10) || 0` turns an empty string (`NaN`) into `0`, preventing users from clearing the input to type a new first digit. Keep raw text in state and parse numbers on blur/submit.

## 🔍 Spot the Bug

Users trying to clear a price input to type `25` get stuck because pressing Backspace on the last digit immediately forces `0` back into the box, resulting in `025`:

::code-wrapper{language="javascript"}
```javascript
function PriceField({ onPriceChange }) {
  const [price, setPrice] = useState(10)
  function handleChange(e) {
    const next = Number.parseFloat(e.target.value)
    setPrice(next)
    onPriceChange(next)
  }
  return <input type="number" value={price || 0} onChange={handleChange} />
}
```
::

<details>
<summary>Answer</summary>

When the user clears the last character, `e.target.value` is `""`. `Number.parseFloat("")` returns `NaN`. On the next render, `price || 0` evaluates `NaN || 0` → `0`, forcing `"0"` right back into the DOM input and blocking an empty intermediate draft!

**Fix**: store the raw input string in state so `""` is preserved while typing, and emit parsed finite numbers upward:

::code-wrapper{language="javascript"}
```javascript
function PriceField({ onPriceChange }) {
  const [raw, setRaw] = useState('10')
  function handleChange(e) {
    setRaw(e.target.value)
    const num = Number.parseFloat(e.target.value)
    if (Number.isFinite(num)) onPriceChange(num)
  }
  return <input type="number" value={raw} onChange={handleChange} />
}
```
::

</details>
