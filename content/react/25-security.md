---
title: "25 — Security"
description: "XSS boundaries, dependency risk, secrets, CSP."
section: "Advanced"
tags: ["security"]
---

# 25 — Security

React eliminates classic template-concatenation Cross-Site Scripting (XSS) by binding JSX text expressions directly to DOM `textContent` nodes instead of parsing strings as raw HTML. Because that default is so solid, engineers often drop their guard at the exact boundaries where React steps aside: raw HTML injection (`dangerouslySetInnerHTML`), dynamic URL attributes (`href`, `src`, `formAction`), SSR JSON hydration payloads, and secrets bundled into public client JavaScript. Thinking like a Staff Frontend Architect means mapping every trust boundary where untrusted bytes cross into executable browser contexts—and layering sanitization, URL parsing, HTTP-only cookies, and Content Security Policy (CSP) headers around them.

**Practice goal** · Render a user-supplied tag literally.

## Quick prediction

What renders on screen—and does the script execute—when `comment` is `'<img src=x onerror=alert(1)>'`?

::code-wrapper{language="javascript"}
```javascript
<p>{comment}</p>
```
::

<details>
<summary>Check your reasoning</summary>

The literal string `<img src=x onerror=alert(1)>` renders visibly as harmless plain text, and **zero JavaScript executes**. React assigns string children via DOM text nodes (and escapes `<`, `>`, `&`, `"`, `'` during SSR), so the browser's HTML parser never interprets `{comment}` as an element tag.

</details>

## Where React Protects You—and Where It Doesn't

| Rendering Surface | Protected by React? | Browser Execution Risk | Required Defense |
| :--- | :--- | :--- | :--- |
| `{userText}` in JSX children | **Yes** | None (rendered as `textContent`) | Keep untrusted strings inside `{}` |
| `dangerouslySetInnerHTML` | **No** | Full DOM XSS (`<img onerror=...>`, `<svg onload=...>`) | Sanitize with `DOMPurify.sanitize()` right before render |
| `<a href={url}>` / `<iframe src={url}>` | **Partial / No** | `javascript:` or `data:text/html` URI execution | Parse with `new URL()` and allowlist `http:` / `https:` |
| `ref.current.innerHTML = str` | **No** | Direct imperative DOM XSS bypassing React | Use `textContent` or sanitize with DOMPurify |
| `import.meta.env.VITE_*` / `NEXT_PUBLIC_*` | **No** | Inlined verbatim into public `.js` bundle | Keep secrets on the server; proxy via `/api/*` |

## The Raw HTML Escape Hatch: `dangerouslySetInnerHTML`

Whenever product requirements demand rendering rich HTML or converted Markdown, `dangerouslySetInnerHTML` hands raw strings straight to the browser's `innerHTML` parser.

**❌ Naive: Injecting unsanitized HTML into the DOM**

::code-wrapper{language="javascript"}
```javascript
function UnsafeComment({ html }) {
  return <div dangerouslySetInnerHTML={{ __html: html }} />
}
```
::

**✅ Pro Fix: Strict allowlist sanitization with DOMPurify**

::code-wrapper{language="javascript"}
```javascript
import DOMPurify from 'dompurify'

function SafeComment({ html }) {
  const clean = DOMPurify.sanitize(html, {
    ALLOWED_TAGS: ['b', 'i', 'em', 'strong', 'a', 'p', 'br', 'code'],
    ALLOWED_ATTR: ['href', 'rel'],
  })
  return <div dangerouslySetInnerHTML={{ __html: clean }} />
}
```
::

**Why**: Even without `<script>` tags (which browsers ignore when inserted via `innerHTML` per the HTML5 spec), attackers execute arbitrary JS through `<img src=x onerror="fetch(...)">` or `<svg onload="...">`. `DOMPurify` parses the markup into an inert DOM tree and strips every event handler, dangerous tag, and `javascript:` attribute before React touches it.

## URL & `href` Protocol Injection

React escapes quotes inside attributes (`href={userUrl}` cannot break out of the `href="..."` attribute), **but the URL value itself is still interpreted by the browser when clicked or loaded**.

**❌ Naive: Prefix string check or unvalidated `href`**

::code-wrapper{language="javascript"}
```javascript
function BadLink({ url, children }) {
  if (url.startsWith('javascript:')) return null
  return <a href={url}>{children}</a>
}
```
::

**✅ Pro Fix: Canonical `URL` parsing with strict protocol allowlisting**

::code-wrapper{language="javascript"}
```javascript
const SAFE_PROTOCOLS = new Set(['http:', 'https:', 'mailto:', 'tel:'])

function SafeLink({ href, children }) {
  let parsed
  try { parsed = new URL(href, window.location.origin) } catch { return null }
  if (!SAFE_PROTOCOLS.has(parsed.protocol)) return null
  return <a href={parsed.href} target="_blank" rel="noopener noreferrer">{children}</a>
}
```
::

**Why**: Attackers bypass `url.startsWith('javascript:')` effortlessly with uppercase letters, leading control characters, or HTML whitespace (`"  JaVaScRiPt:alert(1)"` or `"\tjavascript:alert(1)"`). The native `new URL()` parser normalizes case, strips leading/tab whitespace per the WHATWG URL standard, and exposes the true canonical `parsed.protocol`.

## Client Bundle Secrets & Auth Storage

Every byte imported by a Client Component is shipped to the user's browser and readable in DevTools Sources. Environment prefixes like `VITE_` or `NEXT_PUBLIC_` are **build-time string replacements**, not secret vaults.

**❌ Naive: Bundling API keys and storing JWTs in `localStorage`**

::code-wrapper{language="javascript"}
```javascript
const token = localStorage.getItem('auth_jwt') // Any XSS script reads this instantly
fetch(`https://api.vendor.com/pay?key=${import.meta.env.VITE_SECRET_KEY}`)
```
::

**✅ Pro Fix: Backend BFF proxy with `HttpOnly` session cookies**

::code-wrapper{language="javascript"}
```javascript
// Browser calls your own backend; server attaches vendor key & reads HttpOnly cookie
const res = await fetch('/api/pay', {
  method: 'POST',
  credentials: 'same-origin',
})
```
::

**Why**: `localStorage` is readable by any JavaScript running on your origin (one XSS bug or compromised npm package drains every active user token). An `HttpOnly; Secure; SameSite=Lax` cookie is invisible to `document.cookie` while automatically authenticating same-origin `/api/*` requests—provided your backend enforces CSRF defenses on state-changing endpoints.

## Defense-in-Depth: Content Security Policy (CSP) & Dependency Audits

Even if an XSS payload slips past sanitization, a strict **Content Security Policy** HTTP response header instructs the browser to refuse executing unauthorized inline scripts or exfiltrating data to attacker domains.

::code-wrapper{language="ini" filename="csp-response-header.ini"}
```ini
Content-Security-Policy:
  default-src 'self';
  script-src 'self' 'nonce-rAnd0mPerReq';
  style-src 'self' 'unsafe-inline';
  img-src 'self' data: https:;
  connect-src 'self' https://api.example.com;
  frame-ancestors 'none';
  base-uri 'self';
```
::

Pair CSP with automated supply-chain hygiene in CI so vulnerable transitive packages fail the build before reaching production:

::code-wrapper{language="bash" filename="ci-security.sh"}
```bash
npm ci                        # Enforce exact lockfile hashes from package-lock.json
npm audit --audit-level=high  # Fail CI on high/critical CVEs
```
::

## 💡 Tips & Tricks

- **Safety**: Never write regex-based HTML sanitizers—nested tags like `<scr<script>ipt>` and malformed SVG attributes defeat regexes reliably. Always delegate to `DOMPurify` (and `isomorphic-dompurify` when rendering on Node/SSR).
- **Safety**: Audit all URL-bearing props across your design system—`<a href>`, `<iframe src>`, `<form action>`, `<button formAction>`, and `<object data>` all accept dangerous URI schemes if unvalidated.
- **Operations**: Search your production `dist/` assets in CI for accidental secret leaks before deploying:

::code-wrapper{language="bash"}
```bash
grep -RInE "(sk_live_|ghp_|AKIA[0-9A-Z]{16})" dist/ && exit 1 || true
```
::

- **Idiom**: When listening to `window.addEventListener('message', handler)` for cross-window `postMessage` workflows, check `event.origin` against an exact allowlist as line 1 of the handler.

::code-wrapper{language="javascript"}
```javascript
window.addEventListener('message', (e) => {
  if (e.origin !== 'https://checkout.trusted.com') return
  handleCheckoutResult(e.data)
})
```
::

## ⚠️ Edge Cases & Gotchas

- **Gotcha**: SSR frameworks that serialize initial state into an inline `<script>window.__DATA__ = ${JSON.stringify(data)}</script>` suffer full XSS if `data` contains `"</script><script>alert(1)</script>"`, because the browser's HTML parser closes the `<script>` tag before JS even parses! Escape `<` as `\u003c`:

::code-wrapper{language="javascript"}
```javascript
const safeJson = JSON.stringify(initialState).replace(/</g, '\\u003c')
```
::

- **Gotcha**: In React Server Components (Next.js App Router), passing a full database user record from a Server Component into a Client Component prop (`<ProfileCard user={dbUser} />`) serializes *every* field—including `passwordHash` or `stripeSecret`—into the public RSC flight payload visible in the Network tab. Map to a minimal DTO or guard server modules with `import 'server-only'`.
- **Gotcha**: `<iframe srcDoc={userHtml} />` executes scripts inside your **own origin** unless you lock it down with an empty `sandbox=""` attribute (never combine `allow-scripts` and `allow-same-origin` on untrusted `srcDoc` content, or the iframe can remove its own sandbox attribute!).
- **Gotcha**: Spreading untrusted JSON directly onto DOM elements (`<div {...untrustedProps} />`) lets an attacker pass `{ dangerouslySetInnerHTML: { __html: '<img src=x onerror=alert(1)>' } }` in the JSON payload and trigger XSS without your source code ever mentioning `dangerouslySetInnerHTML`! Always destructure explicit, known props.

## 🔍 Spot the Bug

An internal dashboard renders rich announcements authored only by authenticated staff members, so the team skips sanitization because "the API only returns admin-created HTML":

::code-wrapper{language="javascript"}
```javascript
function StaffBanner({ announcement }) {
  return (
    <section className="banner">
      <div dangerouslySetInnerHTML={{ __html: announcement.bodyHtml }} />
    </section>
  )
}
```
::

<details>
<summary>Answer</summary>

"Internal/admin-only content" is **not a sanitization boundary**—it turns any single compromised staff account, poisoned webhook, or copy-pasted third-party snippet into **Stored XSS** executing inside every administrator's browser session simultaneously.

Always sanitize untrusted or database-stored HTML right at the sink (or transform Markdown into React elements without raw HTML enabled):

::code-wrapper{language="javascript"}
```javascript
import DOMPurify from 'dompurify'

function StaffBanner({ announcement }) {
  const safeHtml = DOMPurify.sanitize(announcement.bodyHtml)
  return <section className="banner" dangerouslySetInnerHTML={{ __html: safeHtml }} />
}
```
::

</details>
