---
title: "14 — Testing Architecture: bats, Mocking & CI Integration"
description: "`bats` test structure, `run`/`$status`/`$output` mechanics, `bats-assert` assertions, function mocking with `export -f`, parameterized tests, CI integration."
section: "Advanced"
tags: ["testing"]
---

# 14 — Testing Architecture: bats, Mocking & CI Integration

Untested shell scripts rot silently until a refactoring or OS upgrade breaks production at 2 AM — usually on an edge case involving exit codes, `stderr` leaks, or spaces in filenames. A pro pairs static analysis (**ShellCheck**) with automated behavioral tests in **`bats-core`** (Bash Automated Testing System): sourcing pure functions directly, isolating external side effects (`curl`, `git`, `systemctl`) with `PATH` stubs or `export -f` mocks, and running every test inside ephemeral temp directories in CI.

**Practice goal** · Detect one extra trailing newline in a snapshot.

## Quick prediction

What happens here, and why?

::code-wrapper{language="bash"}
```bash
actual=$(printf 'ok\n\n'); [[ $actual == ok ]]
```
::

<details>
<summary>Check your reasoning</summary>

Evaluates to **true** (exit `0`)! Command substitution `$(...)` strips **all** trailing newlines (`\n`), whether there is one, two, or fifty. To assert exact trailing-byte fidelity, redirect output to a file and compare with `cmp -s expected actual` (or preserve trailing newlines with a sentinel character like `x=$(cmd; printf .); x=${x%.}`).

</details>

## How `bats-core` Executes Your Tests

A `.bats` file is valid Bash preprocessed into isolated test functions. Every `@test "name" { ... }` block runs in its **own fresh subshell** with `set -e` enabled on test assertions: if every statement in the block exits `0`, the test passes; the first statement that exits nonzero fails the test cleanly without aborting sibling tests.

`bats-core` provides built-in lifecycle hooks and pre-managed temp directories (cleaned up automatically!):

| Hook / Variable | Lifecycle Scope | Use Case |
|---|---|---|
| `setup_file()` / `teardown_file()` | **Once** per `.bats` file | Expensive fixtures (SQLite DB, local server) |
| `setup()` / `teardown()` | Before / after **each** `@test` | Per-test config files, resetting mocks |
| `$BATS_TEST_TMPDIR` | Unique empty dir per `@test` | Scratch files (auto-deleted by `bats`!) |
| `$BATS_FILE_TMPDIR` | Unique dir shared across file | Shared read-only fixtures from `setup_file` |
| `$BATS_TEST_DIRNAME` | Directory containing the `.bats` file | Reliable relative `source` paths |

Here is a minimal, self-contained `test/slug_test.bats` testing a sourced library function:

::code-wrapper{language="bash"}
```bash
#!/usr/bin/env bats

setup() {
    source "$BATS_TEST_DIRNAME/../lib/slug.sh"
}

@test "slugify lowercases and replaces spaces with hyphens" {
    result=$(slugify "Hello   World")
    [[ $result == "hello-world" ]]
}
```
::

Because `source` executes inside the test shell, this is why Chapter 13 placed `set -Eeuo pipefail` and `main "$@"` inside `if [[ ${BASH_SOURCE[0]} == "$0" ]]`!

## `run`, `$status`, `$output`, and `$lines`

If you invoke a failing command directly inside `@test`, `bats`'s `set -e` trap immediately marks the test as **failed** — making it impossible to test error paths directly! Wrap commands under test with `bats`'s **`run`** helper instead: `run` catches any nonzero exit without failing the test and populates:
- **`$status`**: the integer exit code (`0–255`).
- **`$output`**: captured output (by default combined `stdout` + `stderr`, trailing newlines stripped).
- **`$lines`**: array of non-empty lines from `$output` (note: blank lines are omitted from `$lines`!).

::code-wrapper{language="bash"}
```bash
@test "cli rejects unknown flag with exit code 2 on stderr" {
    bats_require_minimum_version 1.5.0
    run -2 --separate-stderr "$BATS_TEST_DIRNAME/../bin/deploy.sh" --bogus
    [[ -z $output ]]
    [[ $stderr == *"Unknown flag: --bogus"* ]]
}
```
::

On `bats-core` 1.5+, `run -2` asserts `$status == 2` directly (`run -0` asserts success, `run !` asserts any nonzero failure), and `--separate-stderr` splits `stdout` (`$output`) from `stderr` (`$stderr`) so you can verify stream discipline!

### Readable Failure Diffs with `bats-assert`

Raw `[[ $output == "expected" ]]` prints zero values when it fails. Loading `bats-support` and `bats-assert` prints clear expected-vs-actual diffs on failure:

::code-wrapper{language="bash"}
```bash
setup() {
    load 'test_helper/bats-support/load'
    load 'test_helper/bats-assert/load'
}

@test "version flag prints semver" {
    run "$BATS_TEST_DIRNAME/../bin/deploy.sh" --version
    assert_success
    assert_output --regexp '^v[0-9]+\.[0-9]+\.[0-9]+$'
}
```
::

### Anti-Pattern: Calling the Target Twice (`run` + `$(...)`)

Never call `run fn` and then immediately call `$(fn)` in an assertion — that runs side effects twice and completely ignores `run`'s captured `$status` and `$output`!

::code-wrapper{language="bash"}
```bash
# ❌ Bug: executes create_user twice and never inspects $status or $output!
@test "broken double invocation" {
    run create_user "alice"
    [[ $(create_user "alice") == "created: alice" ]]
}

# ✅ Pro: execute once via `run`, then assert on $status and $output
@test "single invocation via run" {
    run create_user "alice"
    [[ $status -eq 0 ]]
    [[ $output == "created: alice" ]]
}
```
::

## Mocking External Binaries: `PATH` Stubs vs `export -f`

Real unit tests must never hit production APIs, push to `git`, or restart `systemd` services. You have two clean ways to intercept external commands:

### 1. `export -f` Function Mocks (Fast In-Shell Interception)

When testing sourced functions or child Bash scripts invoked without absolute paths (`/usr/bin/curl`), define a shell function with the binary's name and `export -f` it so subshells spawned by `run` inherit the override:

::code-wrapper{language="bash"}
```bash
@test "healthcheck handles HTTP 503 failure" {
    curl() {
        printf '%s\n' "$*" >> "$BATS_TEST_TMPDIR/curl.calls"
        printf '503'
        return 22
    }
    export -f curl

    run "$BATS_TEST_DIRNAME/../bin/healthcheck.sh" "https://api.internal/ping"
    [[ $status -eq 1 ]]
    grep -q -- "--silent https://api.internal/ping" "$BATS_TEST_TMPDIR/curl.calls"
}
```
::

Because each `@test` runs in its own isolated subshell, an `export -f curl` declared *inside* `@test` automatically disappears when that test ends!

### 2. Executable `PATH` Stubs (Works Across Non-Bash Subprocesses)

If your script runs commands through `xargs`, `find -exec`, `env`, or `/bin/sh` (which ignore Bash's `export -f` functions!), drop a tiny executable stub into `$BATS_TEST_TMPDIR/bin` and prepend it to `PATH`:

::code-wrapper{language="bash"}
```bash
setup() {
    mkdir -p "$BATS_TEST_TMPDIR/bin"
    cat <<'EOF' > "$BATS_TEST_TMPDIR/bin/git"
#!/usr/bin/env bash
printf 'git %s\n' "$*" >> "$BATS_TEST_TMPDIR/git.log"
EOF
    chmod +x "$BATS_TEST_TMPDIR/bin/git"
    PATH="$BATS_TEST_TMPDIR/bin:$PATH"
}
```
::

## Table-Driven Tests & Debugging with FD `3`

`bats` captures `stdout` and `stderr` during test runs, only printing them if a test fails. To print live diagnostic messages straight to your terminal even during passing tests, redirect to **file descriptor `3` (`>&3`)**:

::code-wrapper{language="bash"}
```bash
@test "table-driven port validator" {
    local cases=("80:0" "443:0" "0:1" "70000:1" "abc:1") entry port want
    for entry in "${cases[@]}"; do
        IFS=':' read -r port want <<< "$entry"
        run validate_port "$port"
        if [[ $status -ne $want ]]; then
            printf '# FAIL port=%s got=%d want=%d\n' "$port" "$status" "$want" >&3
            return 1
        fi
    done
}
```
::

## Static + Behavioral CI Pipeline (ShellCheck + `bats`)

`bats` proves runtime behavior; **ShellCheck** catches unquoted variables, `local` exit-code masking (`SC2155`), and Bashism/POSIX mismatches across code paths your tests might miss. Always run both in CI:

::code-wrapper{language="yaml"}
```yaml
name: Shell CI
on: [push, pull_request]
jobs:
  verify:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - run: sudo apt-get update && sudo apt-get install -y shellcheck bats
      - run: shellcheck bin/* lib/*.sh
      - run: bats --print-output-on-failure test/
```
::

## 💡 Tips & Tricks

- **Performance**: Run independent test files concurrently across CPU cores with GNU Parallel installed: `bats --jobs 4 test/`.
- **Debug**: Print live trace lines from inside a test directly to the terminal using FD 3 (`printf '# status=%d out=%s\n' "$status" "$output" >&3`). Note the leading `# ` required by TAP (Test Anything Protocol) formatting!
- **Operations**: Gate OS-specific or slow integration tests cleanly using `skip`:
::code-wrapper{language="bash"}
```bash
@test "systemd reload" {
    [[ $(uname -s) == Linux ]] || skip "Linux-only test"
    run reload_unit
    [[ $status -eq 0 ]]
}
```
::
- **Safety**: Use `$BATS_TEST_TMPDIR` instead of manual `mktemp -d` whenever possible — `bats` guarantees cleanup even on timeout or test failure.

## ⚠️ Edge Cases & Gotchas

- **`$lines` Drops Blank Lines**: `bats` populates `${lines[@]}` by splitting `$output` on `\n`, which **discards empty lines**! If `"a\n\nb"` is printed, `${#lines[@]}` is `2` (`"a"` and `"b"`), not `3`. Use `run --keep-empty-lines` (`bats-core` 1.5+) or assert against `$output` / redirected files when blank lines matter.
- **`export -f` Ignored by `env` / `xargs` / `/bin/sh`**: Exported Bash functions exist as `BASH_FUNC_name%%` environment variables that only `bash` (when not invoked in POSIX `sh` mode) imports. Use executable **`PATH` stubs** whenever a child process isn't Bash.
- **FD `3` Leaks Into Background Daemons**: If a script under test spawns a background daemon (`my_daemon &`) without closing inherited file descriptors, `bats` will **hang forever** waiting for FD `3` to close! Redirect `</dev/null >/dev/null 2>&1 3>&-` when backgrounding long-lived processes inside a test.
- **Sourcing Scripts Without a `BASH_SOURCE` Guard**: Sourcing a script that runs top-level `set -u` or `exit 1` can crash `bats`'s internal test harness variables. Always guard executable entrypoints with `if [[ ${BASH_SOURCE[0]} == "$0" ]]; then main "$@"; fi`.

## 🔍 Spot the Bug

Why does this test **pass** even when `render_report` contains a bug that omits the blank separator line between the header and body?

::code-wrapper{language="bash"}
```bash
# Expected report format:
#   TITLE
#   <blank line>
#   BODY

@test "report includes blank separator line" {
    run render_report
    [[ $status -eq 0 ]]
    [[ ${lines[0]} == "TITLE" ]]
    [[ ${lines[1]} == "BODY" ]]
}
```
::

<details>
<summary>Answer</summary>

By default, `bats`'s `run` helper populates the `$lines` array using `IFS=$'\n'`, which **strips out empty lines**! Whether `render_report` outputs `"TITLE\n\nBODY"` (correct, 3 lines) or `"TITLE\nBODY"` (broken, missing blank line), `${lines[0]}` is `"TITLE"` and `${lines[1]}` is `"BODY"` in **both** cases!

**The fix**: pass `--keep-empty-lines` (`bats_require_minimum_version 1.5.0`) or assert directly against `$output` using ANSI-C `$'...'` quoting:

::code-wrapper{language="bash"}
```bash
@test "report includes blank separator line" {
    run render_report
    [[ $status -eq 0 ]]
    [[ $output == $'TITLE\n\nBODY' ]]
}
```
::

</details>
