---
title: "01 — Introduction & Setup"
description: "Toolchain internals, module graph (MVS), build tags, cross-compilation, `embed`, `cgo`, race detector, Docker."
section: "Foundations"
tags: ["introduction", "setup"]
---

# 01 — Introduction & Setup

Most languages scatter building, dependency locking, formatting, testing, and cross-compiling across half a dozen external tools. Go ships a single integrated `go` toolchain that compiles your source directly into a native, statically linked executable in milliseconds — complete with its own scheduler and garbage collector baked in. A pro pictures `go build` as a deterministic pipeline: resolve the module graph via Minimal Version Selection (MVS), compile packages in parallel into cached `.a` archives, and link one self-contained binary ready to drop onto an empty container.

**Practice goal** · Compare module lookup inside a project directory versus outside one, and produce a reproducible static binary.

## Quick prediction

What does this print when you run it outside any Go project folder?

::code-wrapper{language="bash"}
```bash
go env GOMOD
```
::

<details>
<summary>Check your reasoning</summary>

Outside a module directory, it prints `/dev/null` (on Unix/macOS) or `NUL` (on Windows). Always verify `go env GOMOD` points to your project's `go.mod` before running `go get`, or Go will complain that no module exists in the working tree.

</details>

## Toolchain Internals & Production Flags

The `go` command orchestrates `go tool compile` (parallel per-package compilation) and `go tool link` (combining archives + the Go runtime into one executable). The flags below control how that binary behaves in production:

| Flag | Effect on Compiled Binary |
|---|---|
| `-trimpath` | Strips local filesystem paths (like `/Users/alice/...`) from stack traces for reproducible builds |
| `-ldflags='-s -w'` | Omits symbol table (`-s`) and DWARF debug info (`-w`), shrinking binary size ~25–30% |
| `-ldflags='-X pkg.Var=val'` | Injects a string value (e.g., Git tag or commit SHA) directly into a package variable at link time |
| `-mod=readonly` | Refuses to build if `go.mod` or `go.sum` is out of sync with imports (essential in CI) |
| `CGO_ENABLED=0` | Disables C bindings and emits a pure-Go static binary with zero libc dependency |

::code-wrapper{language="go" filename="cmd/myapp/main.go"}
```go
package main

import "fmt"

var Version = "dev" // overridden at link time via -ldflags '-X main.Version=...'

func main() {
	fmt.Printf("myapp %s\n", Version)
}
```
::

Compile it with link-time version injection and stripped paths:

::code-wrapper{language="bash"}
```bash
CGO_ENABLED=0 go build -trimpath \
  -ldflags="-s -w -X main.Version=v1.4.0" \
  -mod=readonly -o bin/myapp ./cmd/myapp
```
::

### The `GODEBUG` Runtime Switch

`GODEBUG` lets you inspect the garbage collector and scheduler on an already-compiled binary without recompiling:

::code-wrapper{language="bash"}
```bash
GODEBUG=gctrace=1 ./bin/myapp                  # log every GC cycle and heap size
GODEBUG=schedtrace=1000 ./bin/myapp            # log G-M-P scheduler state every 1000ms
GODEBUG=checkptr=1 go test -race ./...         # panic on unsafe pointer alignment bugs
```
::

## Managing Go Versions & Cross-Compilation

Since Go 1.21, the `go` directive in `go.mod` (e.g., `go 1.23.0`) tells your local `go` binary which toolchain version the project needs. When `GOTOOLCHAIN=auto` (the default), Go automatically downloads and runs the exact required toolchain if yours is older. Set `GOTOOLCHAIN=local` in air-gapped CI to forbid automatic downloads.

::code-wrapper{language="bash"}
```bash
go version                  # active toolchain version and host OS/arch
go env GOROOT GOPATH        # SDK location vs workspace/cache root (~/go)
go env GOMODCACHE GOCACHE   # downloaded modules vs compiled object cache
```
::

Because the Go compiler includes backends for every major CPU architecture out of the box, pure-Go cross-compilation is a one-liner — no cross-compiler SDK required:

::code-wrapper{language="bash"}
```bash
GOOS=linux   GOARCH=amd64 CGO_ENABLED=0 go build -o bin/myapp-linux-amd64 ./cmd/myapp
GOOS=linux   GOARCH=arm64 CGO_ENABLED=0 go build -o bin/myapp-linux-arm64 ./cmd/myapp
GOOS=windows GOARCH=amd64 CGO_ENABLED=0 go build -o bin/myapp.exe         ./cmd/myapp
```
::

## Module Graph & Minimal Version Selection (MVS)

A module starts at a directory containing `go.mod`. Alongside it, `go.sum` stores cryptographic SHA-256 hashes of every direct and transitive dependency's source archive and `go.mod` — protecting your build from tampered upstream tags.

::code-wrapper{language="bash"}
```bash
go mod init example.com/myapp
go get github.com/jackc/pgx/v5@v5.7.2   # pin an exact tagged release
go mod tidy                             # prune unused deps and sync go.sum
go mod verify                           # verify cached zips match go.sum hashes
go mod why -m github.com/jackc/pgx/v5   # show shortest import chain to a module
```
::

Unlike `npm` or `cargo` — which pick the *newest* compatible SemVer release — Go uses **Minimal Version Selection (MVS)**: it always picks the **lowest** version that satisfies every `require` in the build graph.

| Scenario | `npm` / `cargo` (Newest Compatible) | Go MVS (Minimum Satisfying) |
|---|---|---|
| `app` wants `libB >= v1.1.0`, `libA` wants `libB >= v1.2.0` | Picks latest published (e.g., `v1.9.4` released 5 minutes ago) | Deterministically picks `v1.2.0` — every machine builds the exact same graph without a separate lockfile solver |
| Force an upgrade to `libB v1.4.0` | Bump lockfile | Run `go get example.com/libB@v1.4.0` to raise the floor in your `go.mod` |

### Multi-Module Local Development (`go.work`)

**❌ Naive Beginner Habit** — Adding a local `replace` directive directly into `go.mod`:

::code-wrapper{language="go" filename="go.mod"}
```go
module example.com/myapp

go 1.23.0

replace example.com/mylib => ../mylib // breaks CI because ../mylib doesn't exist there!
```
::

**✅ Pro Fix** — Use a local, gitignored `go.work` workspace file so `go.mod` stays clean for CI:

::code-wrapper{language="bash"}
```bash
go work init ./myapp ../mylib   # creates local go.work pointing at both modules
echo "go.work*" >> .gitignore
```
::

**Why**: The `go` command automatically detects `go.work` in parent directories and resolves `example.com/mylib` to `../mylib` locally without dirtying committed `go.mod` files.

## Build Constraints (Tags)

Use `//go:build` on the very first line of a file (followed by a blank line!) to compile platform-specific or feature-flagged implementations behind the same function signature.

::code-wrapper{language="go" filename="random_linux.go"}
```go
//go:build linux && amd64

package fast

import "syscall"

func FillRandom(b []byte) (int, error) {
	return syscall.Getrandom(b, 0)
}
```
::

Provide the portable fallback for every other OS/architecture:

::code-wrapper{language="go" filename="random_other.go"}
```go
//go:build !(linux && amd64)

package fast

import "crypto/rand"

func FillRandom(b []byte) (int, error) {
	return rand.Read(b)
}
```
::

Custom tags work the same way (`//go:build integration`) and are activated via `go test -tags=integration ./...`.

## Project Layout & `internal/` Privacy

Go does not force a framework layout, but production services converge on three directories:

- `cmd/<binary>/main.go`: Thin entry point that parses configuration, sets up signal handling, wires dependencies, and starts the server.
- `internal/...`: Private application packages (`config`, `domain`, `store`, `http`). **Enforced by the compiler** — no external module can import anything under your `internal/` tree.
- `pkg/...` (or root packages): Only for libraries explicitly meant for outside modules to import.

::code-wrapper{language="go" filename="cmd/myapp/main.go"}
```go
package main

import (
	"context"
	"log"
	"os/signal"
	"syscall"
)

func main() {
	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM)
	defer stop()

	if err := runServer(ctx); err != nil {
		log.Fatalf("server exited: %v", err)
	}
}
```
::

## Embedding Static Assets (`//go:embed`)

`//go:embed` bundles SQL migrations, HTML templates, or an entire frontend bundle straight into your compiled binary at build time — zero external files to ship.

**❌ Naive Beginner Mistake** — Leaving a blank line after `//go:embed` or trying to escape the package folder with `..`:

::code-wrapper{language="go"}
```go
//go:embed ../migrations/*.sql

var Bad embed.FS // misplaced directive + illegal ".." parent path
```
::

**✅ Pro Fix** — Place `//go:embed` directly above the variable inside the directory that owns the assets:

::code-wrapper{language="go" filename="assets/assets.go"}
```go
package assets

import "embed"

//go:embed migrations/*.sql
var Migrations embed.FS
```
::

**Why**: The compiler attaches `//go:embed` strictly to the declaration on the immediately following line, and forbids `..` paths so modules remain hermetic and reproducible.

## `cgo`, the Race Detector, and Static Analysis

### The `cgo` Trade-Off

`import "C"` lets Go call C libraries (like `libsqlite3`), but every C boundary crossing costs ~50–100 ns, blocks an OS thread outside Go's preemptive scheduler, links against system `libc`, and breaks zero-setup cross-compilation. Prefer pure-Go libraries (`pgx`, `modernc.org/sqlite`) unless a C binding is unavoidable.

### Race Detection & Linting

Go's race detector instruments every shared memory read and write at compile time, catching concurrent data races with exact stack traces for both racing goroutines. Always gate CI on `go vet`, `golangci-lint`, and `go test -race`:

::code-wrapper{language="bash"}
```bash
go vet ./...                            # fast compiler-backed correctness checks
golangci-lint run                       # errcheck, staticcheck, gosec, bodyclose
go test -race -count=1 ./...            # run uncached suite with data-race detector
```
::

## Production Multi-Stage Docker Build

Because `CGO_ENABLED=0` produces a static binary, your production runtime image does not even need a shell or OS userland — just `scratch` (0 MB) plus TLS root certificates:

::code-wrapper{language="dockerfile" filename="Dockerfile"}
```dockerfile
FROM golang:1.23-alpine AS builder
WORKDIR /src
COPY go.mod go.sum ./
RUN go mod download
COPY . .
RUN CGO_ENABLED=0 go build -trimpath -ldflags="-s -w" -o /out/myapp ./cmd/myapp

FROM scratch
COPY --from=builder /etc/ssl/certs/ca-certificates.crt /etc/ssl/certs/
COPY --from=builder /out/myapp /myapp
USER 65534:65534
ENTRYPOINT ["/myapp"]
```
::

## 💡 Tips & Tricks

- **Performance**: Cache both `GOMODCACHE` (`~/go/pkg/mod`) and `GOCACHE` in CI workflows — cached package archives turn 2-minute cold builds into 4-second incremental builds.
- **Idiom**: Install developer CLI tools globally with `go install pkg@version` (or track them via Go 1.24+ `go get -tool` in `go.mod`) rather than `go get`, which is strictly for library dependencies.
- **Debug**: Run `go build -gcflags='-m'` to print compiler escape-analysis and inlining decisions line by line — essential when hunting unexpected heap allocations.
- **Security**: Run `govulncheck ./...` in CI; unlike naive dependency scanners, it analyzes your actual call graph and alerts only if your code invokes a vulnerable function.
- **Operations**: In containers, set `GOMEMLIMIT` (e.g., `GOMEMLIMIT=450MiB` for a 512 MiB pod) so the garbage collector paces collections aggressively before hitting the Linux OOM killer.

## ⚠️ Edge Cases & Gotchas

- **Gotcha (`go run` signal & recompile cost)**: `go run` compiles a fresh binary into `$TMPDIR` on every invocation and sits as a parent process that may not forward `SIGTERM` cleanly in Docker. Always `go build` an executable for containers and benchmarks.
- **Gotcha (Stripping `-s -w` vs profiling)**: `-ldflags='-s -w'` shrinks binaries, but wait — stripping all symbols can degrade external native debuggers like `dlv`. Go's built-in `runtime/pprof` still keeps minimal PCLN table info, though DWARF debuggers require an unstripped build.
- **Gotcha (`scratch` missing CA certs & timezone DB)**: An HTTPS call inside `FROM scratch` fails with `x509: certificate signed by unknown authority` unless you copy `ca-certificates.crt`, and `time.LoadLocation` fails unless you copy zoneinfo or import `_ "time/tzdata"`.
- **Gotcha (`GOPRIVATE` proxy leaks)**: Fetching internal Git repos fails (and leaks module names to `proxy.golang.org`) unless you export `GOPRIVATE=github.com/your-org/*`.
- **Gotcha (Tabs are mandatory)**: `gofmt` enforces hard tabs for indentation. Configure your editor to format on save via `gopls` instead of fighting whitespace rules manually.

## 🔍 Spot the Flaw

A teammate writes this CI release script. Find the three production bugs hiding in these three lines:

::code-wrapper{language="bash"}
```bash
go get ./...
go build -o myapp ./cmd/myapp
docker build -t registry.example.com/myapp:latest .
```
::

<details>
<summary>Answer</summary>

1. **Mutating dependencies during CI (`go get ./...`)**: `go get` resolves and upgrades packages, silently rewriting `go.mod`/`go.sum` so CI builds untested versions. Use `go mod download` and `go build -mod=readonly` to enforce exact committed versions.
2. **Dynamic `libc` linkage & leaked host paths**: Without `CGO_ENABLED=0` and `-trimpath`, the binary dynamically links against the CI runner's `glibc` (crashing on Alpine or `scratch` containers) and embeds runner directory paths into panic stack traces.
3. **Mutable `:latest` image tag**: Overwriting `:latest` destroys rollback safety and deployment traceability. Tag images with an immutable Git tag or commit SHA.

::code-wrapper{language="bash"}
```bash
SHA=$(git rev-parse --short HEAD)
CGO_ENABLED=0 go build -trimpath -mod=readonly -ldflags="-s -w -X main.Commit=$SHA" -o myapp ./cmd/myapp
docker build -t "registry.example.com/myapp:$SHA" .
```
::

</details>

## 📚 What's Next

→ [02 — Package Anatomy & the `go` Command](/go/02-hello-world-and-go-command) — multi-file packages, visibility rules, `init()` ordering traps, test result caching, CLI flags, and exit code hygiene.
