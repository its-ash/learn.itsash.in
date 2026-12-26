---
title: "22 — Server Components and SSR"
description: "RSC, streaming, hydration."
section: "Advanced"
tags: ["server", "components", "ssr"]
---

# 22 — Server Components and SSR

Traditional Client-Side Rendering (CSR) ships an empty HTML shell and makes the browser download megabytes of JavaScript before fetching any data; classic Server-Side Rendering (SSR) paints HTML fast on the server, yet *still* ships every component's JavaScript to the browser for hydration. React Server Components (RSC) split the component tree across two machines: **Server Components** run exclusively on the server, query databases directly, and contribute **zero bytes** to the client JS bundle, while **`'use client'` Components** hydrate interactive islands in the browser. Staff engineers picture SSR and RSC as complementary axes—SSR controls *when* HTML first paints, whereas RSC controls *where* component code permanently lives.

**Practice goal** · Hydrate the same timestamp in two time zones.

## Quick prediction

What happens in this component or test?

::code-wrapper{language="javascript"}
```javascript
'use client'
export function Clock() {
  return <time>{new Date().toLocaleTimeString()}</time>
}
```
::

<details>
<summary>Check your reasoning</summary>

`'use client'` components still pre-render to HTML on the server during the initial page load! Because the server's clock and timezone differ from the user's browser a few hundred milliseconds later, hydration fails with a **hydration mismatch**, forcing React to throw away or patch the server DOM node. Format a fixed server-passed timestamp in UTC, or defer browser-local formatting to `useEffect` (or pass `suppressHydrationWarning` on `<time>` when intentional).

</details>

## CSR vs Classic SSR vs RSC

| Model | Initial HTML | Where Components Run | Client JS Bundle Cost | Data Fetching |
|---|---|---|---|---|
| **CSR (SPA)** | Empty `<div id="root">` | Browser only | 100% of app + libraries | Client `useEffect` / loaders |
| **Classic SSR** | Full HTML pre-rendered | Server once, then Browser | 100% of app + libraries | Route-level server loaders |
| **RSC + SSR** | Full HTML (streamable) | Server-only by default; `'use client'` on both | **Only `'use client'` islands** | Direct `async/await` in components |

## Server Components: Zero-Bundle Async Components

In RSC frameworks (like Next.js App Router), components are Server Components by default. They can be `async`, query databases or filesystems directly, and import heavy libraries (markdown parsers, syntax highlighters) with **zero client bundle impact**. They *cannot* use `useState`, `useEffect`, or DOM event handlers (`onClick`).

::code-wrapper{language="javascript"}
```javascript
import { marked } from 'marked' // 0 KB shipped to browser!
import { db } from '@/lib/db'
import LikeButton from './LikeButton'

export default async function PostPage({ params }) {
  const { slug } = await params // Next.js 15+: params is an async Promise
  const post = await db.post.findUnique({ where: { slug } })
  return (
    <article>
      <div dangerouslySetInnerHTML={{ __html: marked.parse(post.markdown) }} />
      <LikeButton postId={post.id} initialLikes={post.likes} />
    </article>
  )
}
```
::

## Client Components: The `'use client'` Boundary

Adding `'use client'` at the very top of a file marks the **module serialization boundary**: this file—and *every relative module it imports*—enters the client JavaScript bundle so it can use hooks, event listeners, and browser APIs.

::code-wrapper{language="javascript"}
```javascript
'use client'
import { useState } from 'react'

export default function LikeButton({ postId, initialLikes }) {
  const [likes, setLikes] = useState(initialLikes)
  return <button onClick={() => setLikes(n => n + 1)}>♥ {likes}</button>
}
```
::

### The One-Way Import Rule & The `children` Slot Escape Hatch

A Client Component **cannot** `import` a Server Component directly (because everything imported by a client module is pulled into the browser bundle, where DB secrets and Node APIs would crash or leak).

**❌ Broken Direct Import**:

::code-wrapper{language="javascript"}
```javascript
'use client'
import ServerReviews from './ServerReviews' // ❌ Build error / pulls server deps to client!

export function CollapsiblePanel() {
  const [open, setOpen] = useState(false)
  return <div><button onClick={() => setOpen(!open)}>Toggle</button>{open && <ServerReviews />}</div>
}
```
::

**✅ Pro Fix (Pass Server Components Through `children` Slots)**:

::code-wrapper{language="javascript" filename="CollapsiblePanel.js"}
```javascript
'use client'
import { useState } from 'react'

export function CollapsiblePanel({ children }) {
  const [open, setOpen] = useState(false)
  return <div><button onClick={() => setOpen(!open)}>Toggle</button>{open && children}</div>
}
```
::

Compose them inside a Server Component parent above the client boundary:

::code-wrapper{language="javascript" filename="ProductPage.js"}
```javascript
import { CollapsiblePanel } from './CollapsiblePanel'
import ServerReviews from './ServerReviews'

export default function ProductPage({ id }) {
  return (
    <CollapsiblePanel>
      <ServerReviews productId={id} /> {/* Rendered on server, passed as serialized RSC payload! */}
    </CollapsiblePanel>
  )
}
```
::

## Eliminating Server Waterfalls & Streaming with `<Suspense>`

**❌ Sequential Server Waterfall**:

::code-wrapper{language="javascript"}
```javascript
// ❌ Waits 150ms for user BEFORE even starting the 200ms orders query (350ms total)
const user = await getUser(id)
const orders = await getOrders(id)
```
::

**✅ Parallel Sibling Components + `<Suspense>` Streaming**:

::code-wrapper{language="javascript"}
```javascript
export default function AccountPage({ id }) {
  return (
    <main>
      <UserHeader id={id} /> {/* Streams immediately when ready */}
      <Suspense fallback={<OrdersSkeleton />}>
        <OrderHistory id={id} /> {/* Streams HTML chunk later over the same HTTP connection! */}
      </Suspense>
    </main>
  )
}
```
::

**Why**: Wrapping slow async Server Components in `<Suspense>` lets the server flush `<UserHeader>` HTML immediately (`Transfer-Encoding: chunked`) and stream inline replacement HTML + RSC payload chunks as `<OrderHistory>` resolves—preventing one slow microservice from blocking Time to First Byte (TTFB).

## Hydration & Serialization Rules

1. **Props crossing Server → Client must be serializable**: Strings, numbers, plain objects, arrays, Promises, JSX elements, and `'use server'` Server Actions can cross; regular closures (`onClick={() => {}}`), class instances (`new Map()`), and DOM nodes cannot.
2. **Server HTML must match the first Client render**: Reading `window.innerWidth`, `localStorage`, `Math.random()`, or local `Date` during initial render diverges from the server output.

**✅ Safe Browser-Only Read Pattern**:

::code-wrapper{language="javascript"}
```javascript
'use client'
function SavedThemeBadge() {
  const [theme, setTheme] = useState(null)
  useEffect(() => setTheme(localStorage.getItem('theme') ?? 'system'), [])
  return <span>{theme ?? '…'}</span> // Server & 1st client render both output '…'
}
```
::

## 💡 Tips & Tricks

- **Architecture**: Push `'use client'` as far **down to the leaves** as possible—make `<SearchInput>` a client component while keeping `<Navbar>` and `<PageLayout>` as Server Components.
- **Safety**: Add `import 'server-only'` at the top of modules containing database clients or API keys so the bundler fails the build immediately if any `'use client'` file transitively imports them.
- **Performance**: Kick off independent promises early or split them into sibling async Server Components wrapped in `<Suspense>` so slow queries stream progressively instead of serializing.
- **SEO**: Export `metadata` or `generateMetadata` from Server Components rather than mutating `document.title` inside `useEffect`, ensuring social unfurlers and non-JS crawlers read full OpenGraph tags in the initial HTML response.

## ⚠️ Edge Cases & Gotchas

- **Gotcha**: `'use client'` **does not disable SSR**! Client Components still execute once on the Node/Edge server to generate initial HTML; guarding `window` with `useEffect` (not bare render access) is still mandatory.
- **Gotcha**: Putting `'use client'` at the top of a barrel file (`components/index.js`) drags *every* exported component in that barrel into the client JS bundle—even purely static ones.
- **Gotcha**: `createContext` / `useContext` does not work inside Server Components because Server Components have no client re-render lifecycle. Wrap Context Providers inside a thin `'use client'` wrapper that renders `{children}` so Server Component children stay server-rendered:

::code-wrapper{language="javascript"}
```javascript
'use client'
export function ThemeProvider({ children }) {
  const [theme, setTheme] = useState('dark')
  return <ThemeCtx.Provider value={{ theme, setTheme }}>{children}</ThemeCtx.Provider>
}
```
::

- **Gotcha**: Invalid HTML nesting (like `<p><div>...</div></p>` or `<table><tr>` without `<tbody>`) causes the browser's HTML parser to silently rearrange DOM nodes before React hydrates, triggering baffling hydration mismatch errors.

## 🔍 Spot the Bug

A team migrates a documentation article page to React Server Components so the 150KB syntax highlighter (`shiki` / `highlight.js`) stays off the client bundle, yet bundle analysis shows all 150KB still shipping to browsers. Why?

::code-wrapper{language="javascript" filename="ArticlePage.js"}
```javascript
'use client'
import { useState } from 'react'
import { highlightCode } from './highlighter' // Imports 150KB syntax library

export default function ArticlePage({ title, rawCode }) {
  const [copied, setCopied] = useState(false)
  const html = highlightCode(rawCode)
  return (
    <article>
      <h1>{title}</h1>
      <button onClick={() => { navigator.clipboard.writeText(rawCode); setCopied(true) }}>
        {copied ? 'Copied' : 'Copy'}
      </button>
      <div dangerouslySetInnerHTML={{ __html: html }} />
    </article>
  )
}
```
::

<details>
<summary>Answer</summary>

Marking the top-level `ArticlePage` with `'use client'` just for the small `copied` button pulls **every import in that file**—including `highlightCode` and its 150KB grammar tables—into the client JavaScript bundle.

**Fix**: Keep `ArticlePage` as a Server Component so `highlightCode` executes strictly on the server, and extract only the tiny `<CopyButton>` leaf into a `'use client'` module:

::code-wrapper{language="javascript" filename="CopyButton.js"}
```javascript
'use client'
import { useState } from 'react'

export function CopyButton({ text }) {
  const [copied, setCopied] = useState(false)
  return (
    <button onClick={() => { navigator.clipboard.writeText(text); setCopied(true) }}>
      {copied ? 'Copied' : 'Copy'}
    </button>
  )
}
```
::

</details>
