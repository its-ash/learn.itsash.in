---
title: "21 — Packages & Modules"
description: "Module versioning (v2+ paths), `internal/` enforcement, workspaces, `replace` directives, private modules, `go.sum`."
section: "Advanced"
tags: ["packages", "modules"]
---

# 21 — Packages & Modules

Packages and modules are how Go scales a codebase across hundreds of engineers without circular dependency tangles or "dependency hell" lockfile roulette. Every directory of `.go` files compiles as one unit (a **package**), and a `go.mod` file groups a tree of packages into a versioned, cryptographically verified release unit (a **module**). Under the hood, Go resolves dependency graphs deterministically using **Minimal Version Selection (MVS)** — always picking the *oldest* allowed minor/patch version that satisfies every `go.mod` requirement rather than silently floating to the newest release on the internet.

**Practice goal** · Enforce compile-time package boundaries and inspect module resolution deterministically.

## Quick prediction

What happens here, and why?

::code-wrapper{language="bash"}
```bash
go list -m all
```
::

<details>
<summary>Check your reasoning</summary>

Prints the active root module followed by every direct and transitive module version selected by Minimal Version Selection (MVS). By contrast, `go list ./...` lists **packages** inside the current directory tree.

</details>

## Package Layout & `internal/` Enforcement

Go enforces visibility purely through identifier casing and directory ancestry — zero header files or `public`/`private`/`friend` keywords:

| Mechanism | Scope | Enforced By |
|---|---|---|
| `ExportedName` (uppercase initial) | Importing packages allowed by directory path | Compiler symbol visibility |
| `unexportedName` (lowercase initial) | All `.go` files in the **same directory/package** | Compiler symbol visibility |
| `.../internal/...` directory | Only packages rooted at the **immediate parent** of `internal/` | `cmd/go` toolchain at compile time |

Keep project trees flat and purpose-driven — avoid Java-style `src/` or catch-all `utils/` folders:

::code-wrapper{language="bash"}
```bash
example.com/billing/
├── go.mod                   # module example.com/billing
├── go.sum                   # SHA-256 cryptographic checksums
├── cmd/billingd/main.go     # package main (thin wiring entrypoint)
└── internal/
    ├── invoice/invoice.go   # package invoice (domain logic, private to billing)
    └── pgstore/store.go     # package pgstore (DB adapter, private to billing)
```
::

If an external module writes `import "example.com/billing/internal/invoice"`, compilation fails immediately with `use of internal package example.com/billing/internal/invoice not allowed`.

## Semantic Import Versioning (`/v2+`) & MVS

Go's **Import Compatibility Rule** states: if an old package and a new package share the same import path, the new package must be backwards-compatible. Therefore, major versions `v2` and higher **must** include `/vN` in both `go.mod` and every `import` statement:

**❌ Naive Major Bump (Breaks Go Module Resolution)**

::code-wrapper{language="go"}
```go
// go.mod tagged at git tag v2.0.0 WITHOUT /v2 suffix:
module github.com/acme/sdk
```
::

**✅ Pro Fix (`/v2` Suffix in `go.mod` + Imports)**

::code-wrapper{language="go"}
```go
// go.mod:
module github.com/acme/sdk/v2

// consumer.go — can even import v1 and v2 side-by-side during migration!
import sdkv2 "github.com/acme/sdk/v2"
```
::

**Why**: Embedding `/v2` in the module path treats breaking versions as distinct namespaces, allowing gradual diamond-dependency migrations within a single binary without SAT-solver conflicts.

### Common Dependency Commands & Tool Dependencies (Go 1.24+)

::code-wrapper{language="bash"}
```bash
go get github.com/jackc/pgx/v5@v5.7.2     # pin exact version
go get -tool golang.org/x/vuln/cmd/govulncheck@latest # record CLI tool in go.mod (1.24+)
go tool govulncheck ./...                 # run tracked tool version reproducibly
go mod tidy                               # prune unused & add missing requirements
```
::

Go 1.24's `tool` directive in `go.mod` replaces the old `tools.go` blank-import hack (`_ "pkg/cmd"`).

## Local Multi-Module Dev: `replace` vs `go.work`

**❌ Naive Committed `replace` in a Library `go.mod`**

::code-wrapper{language="go"}
```go
module github.com/acme/payments

replace github.com/acme/core => ../core // ❌ breaks CI and external consumers!
```
::

**✅ Pro Fix (`go.work` Gitignored Locally)**

::code-wrapper{language="bash"}
```bash
go work init ./payments ../core  # creates local go.work without dirtying go.mod
```
::

**Why**: Go ignores `replace` and `exclude` directives in transitive dependencies (causing version mismatch surprises for downstream users) and fails builds in CI when `../core` does not exist; `go.work` layers a local workspace view above clean `go.mod` files.

## Private Modules & `go.sum` Supply-Chain Integrity

By default, `go get` fetches modules via `proxy.golang.org` and verifies cryptographic hashes against `sum.golang.org` (a tamper-evident transparency log) plus your local `go.sum`:

::code-wrapper{language="bash"}
```bash
go env -w GOPRIVATE="github.com/your-org/*,internal.corp.dev/*"
go mod verify  # checks local module cache zips against SHA-256 hashes in go.sum
```
::

Setting `GOPRIVATE` automatically sets both `GONOPROXY` and `GONOSUMDB` for matching prefixes so private repository paths never leak to public Google proxies and fall back straight to authenticated Git (`SSH` or `~/.netrc`).

## 💡 Tips & Tricks

- **Safety**: Enforce `go mod tidy -diff` (Go 1.23+) and `go test -mod=readonly ./...` in CI so uncommitted dependency edits fail fast instead of mutating `go.mod` silently.
- **Idiom**: Default new packages to `internal/` first; promote a package outside `internal/` only when external repositories actually need a stability guarantee.
- **Idiom**: Use `go get -tool <pkg>` + `go tool <name>` (Go 1.24+) to lock linters, `sqlc`, and code generators to reproducible versions in `go.mod`.
- **Debug**: Run `go mod why -m <module>` and `go mod graph | grep <module>` to trace the exact import chain pulling in an unexpected transitive dependency.
- **Safety**: Always commit **both** `go.mod` and `go.sum` to Git (even for libraries) — `go.sum` is not a lockfile (MVS already makes `go.mod` deterministic!), it is a cryptographic tamper-detection ledger.

## ⚠️ Edge Cases & Gotchas

- **Gotcha (Cyclic package imports)**: Go forbids import cycles at compile time (`import cycle not allowed`). Break cycles by extracting small consumer-side interfaces or moving shared value types into a leaf domain package.
- **Gotcha (`init()` execution order & side effects)**: Every `func init()` in an imported dependency graph runs synchronously on a single goroutine before `main()` starts, ordered by dependency depth and lexical filename. Hidden network calls or flag mutations inside `init()` break tests and slow startup — prefer explicit constructors.
- **Gotcha (Transitive `replace` ignored)**: `replace` and `exclude` directives ONLY apply when building the **main (top-level) module**. If library `A` uses `replace` to patch `B`, application `C` importing `A` completely ignores `A`'s `replace`!
- **Gotcha (`+incompatible` suffix)**: Tagging `v2.0.0` on a legacy non-module repo (or forgetting `/v2` in `go.mod`) can produce `v2.0.0+incompatible` or fail `go get`. Always add `/v2` to `module ...` before tagging `v2.0.0`.
- **Gotcha (Forgotten `go.work` masking `go.mod` bugs)**: If a local `go.work` supplies a newer sibling module version than `go.mod` lists, `go test` passes locally and breaks in CI. Run `GOWORK=off go test ./...` or `go work sync` before pushing.

## 🧠 Quick Quiz

Module `app` requires `libA v1.1.0` and `libB v1.0.0`:
- `libA v1.1.0` requires `util v1.2.0`
- `libB v1.0.0` requires `util v1.4.0`
- Upstream `util` has published `v1.2.0`, `v1.4.0`, and `v1.6.0` on GitHub today.

Without running `go get -u`, which version of `util` does Go compile into `app`?

<details>
<summary>Answer</summary>

**`util v1.4.0`**.

Under **Minimal Version Selection (MVS)**, Go collects the minimum required version across the module graph (`max(v1.2.0, v1.4.0) = v1.4.0`) and **never** queries the registry for newer untargeted releases (`v1.6.0`). Builds tomorrow or next year compile the exact same `v1.4.0` without needing a separate version lockfile.

</details>

## 📚 What's Next

→ [22 — I/O, Files & the io Package](/go/22-io-and-files) — `io.Reader`/`Writer` contracts, `io.Copy`, `bufio.Scanner` limits, `os.Root` path confinement, and file durability.
