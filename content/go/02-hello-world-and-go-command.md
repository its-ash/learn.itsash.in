---
title: "02 — Package Anatomy & the go Command"
description: "Compilation pipeline, `init()` ordering, `go` subcommands, test cache, `os.Args`/`flag`/`cobra`."
section: "Foundations"
tags: ["hello", "world", "go", "command"]
---

# 02 — Package Anatomy & the go Command

In Go, the unit of compilation, visibility, and encapsulation is not a single `.go` file — it is the **directory**. Every `.go` file inside a folder belongs to one shared package namespace, compiled together into a single archive before the linker wires the dependency graph into an executable. A pro visualizes startup as a strict topological cascade: imported packages initialize depth-first, package-level variables evaluate, `init()` functions run, and only then does `main.main()` take control.

**Practice goal** · Split a package across sibling files, inspect the compiled binary's embedded build metadata, and wire clean CLI exit paths without skipping `defer` cleanup.

## Quick prediction

Suppose a folder has `main.go` (which calls `greet()`) and `helper.go` (which defines `greet()`). What happens if you run `go run main.go` versus `go run .`?

::code-wrapper{language="bash"}
```bash
go run main.go
```
::

<details>
<summary>Check your reasoning</summary>

`go run main.go` fails with `undefined: greet`! Passing an explicit filename tells Go to compile *only* that single file. Passing a package directory (`go run .`) compiles all non-test `.go` files in the directory matching the active build constraints.

</details>

## The Compilation & Startup Pipeline

When you run `go build`, the toolchain processes your dependency graph bottom-up (leaves first) in four compiler stages before linking:

| Stage | What the Toolchain Does | Failure Caught Here |
|---|---|---|
| **1. Parse** | `go/scanner` + `go/parser` turn `.go` files in a folder into ASTs | Syntax errors, missing package clauses |
| **2. Type-Check** | Resolves identifiers across sibling files and checks import DAG | Type mismatches, unused imports/locals, **circular imports** |
| **3. SSA & Codegen** | Lowers AST to Static Single Assignment IR, optimizes, emits `.a` archive | Compiler bounds/escape analysis diagnostics (`-gcflags='-m'`) |
| **4. Link & Boot** | `go tool link` merges `.a` archives + Go runtime; at runtime, scheduler & GC boot before `main()` | Missing `main.main` in `package main`, symbol collisions |

You can inspect everything embedded inside a compiled Go binary using standard subcommands:

::code-wrapper{language="bash"}
```bash
go version -m bin/myapp                        # print Go version, module deps, and build flags
go tool nm bin/myapp | head -n 5               # inspect symbol table entries
go tool objdump -s 'main\.main' bin/myapp      # disassemble main.main to native instructions
```
::

## Package Anatomy & Capitalization Visibility

Go has no `public`, `private`, or `protected` keywords. Visibility across package boundaries is controlled by a single rule: **an identifier starting with an uppercase letter is exported; lowercase is package-private**.

::code-wrapper{language="go" filename="user/fetch.go"}
```go
package user

import "errors"

// User is exported (uppercase U); Email is exported, passwordHash is package-private.
type User struct {
	ID           int64
	Email        string
	passwordHash string
}

var errEmptyEmail = errors.New("user: empty email") // visible to all files in package user
```
::

A sibling file in the exact same directory shares private types, variables, and helpers automatically — no local file import needed:

::code-wrapper{language="go" filename="user/validate.go"}
```go
package user

func New(id int64, email string) (*User, error) {
	if email == "" {
		return nil, errEmptyEmail // accesses private var from fetch.go directly
	}
	return &User{ID: id, Email: email}, nil
}
```
::

### Package Naming & Import Modifiers

Name packages with short, lowercase singular nouns describing *what they provide* (`user`, `ratelimiter`, `postgres`) — never catch-all drawers like `util`, `common`, or `helpers`. When imports collide or exist solely for registration side effects, use import modifiers sparingly:

::code-wrapper{language="go"}
```go
import (
	stdjson "encoding/json" // alias: disambiguates colliding package names
	_ "time/tzdata"         // blank import: runs package init() to embed timezone DB
)
```
::

## `init()` Execution Order — and Why Pros Avoid It

Before `main()` runs, Go initializes every package in the import DAG once, single-threaded, in this exact sequence:

1. Imported packages initialize recursively (depth-first).
2. Package-level `var` declarations evaluate in dependency/declaration order.
3. `init()` functions execute (multiple `init()` functions are legal even in one file).

**❌ Naive Beginner Pattern** — Performing file I/O or network connections inside `init()`:

::code-wrapper{language="go"}
```go
func init() {
	cfg, err := os.ReadFile("/etc/myapp/config.json")
	if err != nil {
		panic(err) // crashes tests that merely import this package!
	}
	globalConfig = parse(cfg)
}
```
::

**✅ Pro Fix** — Return an explicit constructor called from `main()` so errors propagate cleanly and unit tests stay isolated:

::code-wrapper{language="go"}
```go
func LoadConfig(path string) (*Config, error) {
	raw, err := os.ReadFile(path)
	if err != nil {
		return nil, fmt.Errorf("load config: %w", err)
	}
	return parse(raw)
}
```
::

**Why**: Hidden `init()` side effects execute the instant *any* test imports the package, making configuration impossible to mock, swallowing structured errors into startup panics, and hiding startup latency. Reserve `init()` strictly for deterministic, zero-I/O registration (like `sql.Register` or compiling static regexes).

## Essential `go` Subcommands & the Test Cache

Daily production workflows rely on a tight set of `go` subcommands:

::code-wrapper{language="bash"}
```bash
go build ./...                                 # type-check and compile all packages (no output binary)
gofmt -w -s .                                  # canonical formatting + AST simplifications
go test -race -shuffle=on ./...                # detect data races and test-order coupling
go test -run '^TestNew$' -v ./internal/user    # run one specific test regex verbosely
go doc -src sync.Once.Do                       # read stdlib implementation directly in terminal
```
::

### Understanding `(cached)` Test Runs

When you run `go test ./...` twice without changing code, Go prints `(cached)` instead of re-executing the binary. Package-mode test results are cached in `$GOCACHE` keyed by compiled code, test flags, and read environment variables/files.

::code-wrapper{language="bash"}
```bash
go test -count=1 ./...       # idiomatic bypass: forces fresh execution without clearing cache
go clean -testcache          # wipe all cached test results across the workspace
```
::

## Implicit Filename Build Constraints

You do not always need `//go:build` headers. The Go toolchain automatically filters files whose names end with `_$GOOS.go`, `_$GOARCH.go`, `_$GOOS_$GOARCH.go`, or `_test.go`:

| Filename | Compiled When |
|---|---|
| `poller_linux.go` | `GOOS=linux` only |
| `poller_darwin_arm64.go` | Apple Silicon macOS (`GOOS=darwin` and `GOARCH=arm64`) only |
| `poller_test.go` | `go test` only — completely excluded from production `go build` binaries |

## CLI Arguments (`flag`) & Exit Code Hygiene

For simple CLIs without nested subcommands (`git commit`, `kubectl get` — where `spf13/cobra` shines), the standard `flag` package parses flags cleanly:

::code-wrapper{language="go" filename="cmd/serve/main.go"}
```go
package main

import (
	"flag"
	"fmt"
)

func main() {
	port := flag.Int("port", 8080, "HTTP listen port")
	debug := flag.Bool("debug", false, "enable verbose logs")
	flag.Parse() // must run before reading *port, *debug, or flag.Args()
	fmt.Printf("listening on :%d (debug=%v, extra=%v)\n", *port, *debug, flag.Args())
}
```
::

### The `os.Exit` / `log.Fatal` Defer Trap

**❌ Naive Beginner Mistake** — Calling `os.Exit(1)` or `log.Fatalf(...)` inside business logic that relies on `defer`:

::code-wrapper{language="go"}
```go
func run() {
	f, _ := os.Create("audit.log")
	defer f.Close() // NEVER RUNS if log.Fatal or os.Exit executes below!

	if err := process(f); err != nil {
		log.Fatalf("failed: %v", err) // calls os.Exit(1) immediately, losing buffered bytes
	}
}
```
::

**✅ Pro Fix** — Isolate `os.Exit` to a 5-line `main()` wrapper and return regular `error` values from `run()`:

::code-wrapper{language="go"}
```go
func main() {
	if err := run(); err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
}
```
::

**Why**: `os.Exit` terminates the OS process immediately via syscall without unwinding the Go stack, so every pending `defer` (flushing buffers, releasing distributed locks, closing DB pools) is silently skipped.

## 💡 Tips & Tricks

- **Idiom**: Use `-shuffle=on` in `go test` so Go randomizes test execution order and prints the seed — immediately exposing tests that accidentally mutate shared package-level state.
- **Debug**: Compile with `go build -gcflags="all=-N -l"` before attaching the Delve debugger (`dlv`); disabling optimizations (`-N`) and inlining (`-l`) stops local variables from being optimized out of stack frames.
- **Performance**: Control parallel package compilation on memory-constrained CI runners via `go build -p 2` if large generics-heavy packages trigger compiler OOM kills.
- **Clarity**: Keep `cmd/<app>/main.go` under ~25 lines by delegating to `func run(ctx context.Context, args []string, stdout io.Writer) error` — now your entire CLI entry point is unit-testable in memory without spawning subprocesses!

## ⚠️ Edge Cases & Gotchas

- **Gotcha (Stdlib `flag` stops at the first positional argument)**: Running `./serve config.yaml -port=9090` leaves `*port` at its default `8080` and puts `"-port=9090"` inside `flag.Args()`! Always place flags *before* positional args with stdlib `flag`, or use `spf13/pflag` for POSIX interspersed flags.
- **Gotcha (Cross-file `init()` ordering)**: Within one package, Go passes files to the compiler sorted lexically by filename (`a.go` before `b.go`). Renaming a file can silently reorder two `init()` blocks — never split order-dependent startup logic across files.
- **Gotcha (Unused imports & local variables fail compilation)**: Go treats unused imports and unread local variables as hard compile errors to prevent dead code accumulation and bloated build times. Configure `goimports` on save so imports manage themselves automatically.
- **Gotcha (External test packages `package foo_test`)**: A `_test.go` file inside `foo/` can declare `package foo_test` instead of `package foo`. That forces black-box testing against exported APIs only and breaks circular import cycles when tests need helper packages that import `foo`.

## 🔍 Spot the Bug

What gets written to `out.txt` and printed to the terminal when this program runs?

::code-wrapper{language="go"}
```go
package main

import (
	"bufio"
	"fmt"
	"os"
)

func main() {
	f, _ := os.Create("out.txt")
	w := bufio.NewWriter(f)
	defer f.Close()
	defer w.Flush()
	w.WriteString("hello")
	fmt.Println("flushing...")
	os.Exit(0)
}
```
::

<details>
<summary>Answer</summary>

The terminal prints `flushing...`, and **`out.txt` is completely empty (0 bytes)**!

Even though the two `defer` statements were stacked in the right LIFO order (`defer w.Flush()` registered second so it runs *before* `defer f.Close()`), calling `os.Exit(0)` terminates the process immediately without running **any** deferred functions. Because `"hello"` was sitting in `bufio.Writer`'s user-space RAM buffer, it was never flushed to the OS file descriptor. Remove `os.Exit(0)` and let `main()` return naturally so the stack unwinds.

</details>

## 📚 What's Next

→ [03 — Variables, Constants & Types](/go/03-variables-constants-and-types) — zero-value memory layout, arbitrary-precision untyped constants, `iota` bitmask flags, named domain types, and the `:=` shadowing trap.
