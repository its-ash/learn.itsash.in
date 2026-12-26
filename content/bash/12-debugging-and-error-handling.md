---
title: "12 — Error Handling Architecture: Strict Mode, Traps & Logging Internals"
description: "`set -e` full exception model, `local` masking, `inherit_errexit`, `trap ERR` call-stack logging, exit code conventions (128+N), structured logging, dry-run pattern."
section: "Advanced"
tags: ["debugging", "error", "handling"]
---

# 12 — Error Handling Architecture: Strict Mode, Traps & Logging Internals

By default, Bash behaves like an interactive REPL from the 1970s: if `cd "$build_dir"` fails because `$build_dir` was misspelled, Bash cheerfully prints a one-line warning and executes `rm -rf *` in whatever directory you happened to be standing in. A pro locks down every production script with **strict mode** (`set -Eeuo pipefail`), understands the exact edge cases where `set -e` is silently bypassed, wires deterministic `ERR` and `EXIT` traps for stack traces and temp-file cleanup, and routes structured logs strictly to `stderr`.

**Practice goal** · Identify which pipeline stage failed when two exit nonzero.

## Quick prediction

What happens here, and why?

::code-wrapper{language="bash"}
```bash
false | true; echo "$?"
```
::

<details>
<summary>Check your reasoning</summary>

Prints `0` under default Bash settings! Without `set -o pipefail`, a pipeline's exit status is solely the exit status of its **last** command (`true`), hiding upstream crashes like a failed `curl`, `mysqldump`, or `tar`.

</details>

## Strict Mode (`set -Eeuo pipefail`) & Its Sharp Edges

Putting `set -Eeuo pipefail` (plus `shopt -s inherit_errexit` on Bash 4.4+) at the top of a script transforms four dangerous defaults:

| Flag / Option | Default Behavior | Strict Behavior |
|---|---|---|
| `-e` (`errexit`) | Ignore nonzero exit codes and keep running | Abort immediately on untested nonzero exit |
| `-u` (`nounset`) | Expand unset variables silently to `""` | Abort immediately on unset variable expansion |
| `-o pipefail` | Pipeline returns only the **last** stage's status | Pipeline returns the **rightmost nonzero** status |
| `-E` (`errtrace`) | Functions/subshells drop `trap ... ERR` | Functions and command substitutions inherit `ERR` traps |
| `inherit_errexit` | `$(...)` subshells clear `-e`! | `$(...)` command substitutions inherit `-e` (Bash 4.4+) |

### Where `set -e` Is Silently Disabled!

`set -e` is **not** try/catch — POSIX disables `-e` completely whenever a command's failure is considered "tested":
1. Any condition after `if`, `while`, or `until` (even **deep inside a function** called from `if my_func; then`!).
2. Any command on the **left** side of `&&` or `||`, or negated with `!`.
3. Commands whose exit status is masked by a built-in declaration like `local`, `declare`, `export`, or `readonly`.

Look closely at the infamous `local` masking bug and the `if fn` cascade trap:

::code-wrapper{language="bash"}
```bash
set -Eeuo pipefail

# ❌ Bug 1: `local` is itself a command that succeeds (exit 0), masking $(false)!
bad_fetch() { local data=$(false); echo "still running!"; }

# ✅ Pro: declare `local` first, then assign on a separate line
good_fetch() {
    local data
    data=$(false)      # returns 1 -> triggers set -e immediately!
}
```
::

And watch what happens when you call a multi-line function inside `if`:

::code-wrapper{language="bash"}
```bash
set -e
deploy_steps() {
    false              # DOES NOT EXIT if deploy_steps was called inside `if` or `||`!
    echo "ran step 2 anyway!"
}
if deploy_steps; then :; fi   # prints "ran step 2 anyway!" because `if` suspends -e!
```
::

Inside functions that might be tested by callers, always chain critical steps explicitly (`step1 || return $?`).

## Pipeline Failure Inspection (`PIPESTATUS`)

`set -o pipefail` returns the rightmost nonzero code, while the built-in `PIPESTATUS` array records the exact exit status of **every** stage in the most recent foreground pipeline (copy it immediately before running another command!):

::code-wrapper{language="bash"}
```bash
set -o pipefail
(exit 3) | (exit 0) | (exit 7) || rc=("${PIPESTATUS[@]}")
printf 'Stage codes: %s\n' "${rc[*]}"   # Stage codes: 3 0 7
```
::

## `trap ERR` & `trap EXIT`: Stack Traces and Crash-Safe Cleanup

Separate **error diagnostics** (`ERR`) from **resource cleanup** (`EXIT`):
- `trap ... ERR` fires whenever `set -e` would abort (requires `set -E` to fire inside functions).
- `trap ... EXIT` fires on **every** shell exit path: reaching EOF, explicit `exit`, `set -e` abort, or unhandled `SIGINT`/`SIGTERM`.

Capture `$?` on the **very first line** of your trap handler before any other command overwrites it:

::code-wrapper{language="bash"}
```bash
#!/usr/bin/env bash
set -Eeuo pipefail
shopt -s inherit_errexit 2>/dev/null || true

on_err() {
    local rc=$? line=$1 cmd=$2
    printf 'ERROR (exit %d) at %s:%s in %s(): %s\n' \
        "$rc" "${BASH_SOURCE[1]}" "$line" "${FUNCNAME[1]:-main}" "$cmd" >&2
}
trap 'on_err "$LINENO" "$BASH_COMMAND"' ERR
```
::

Register temp directory cleanup **before** populating secrets or artifacts, and guard against empty paths:

::code-wrapper{language="bash"}
```bash
tmpdir=""
cleanup() {
    local rc=$?
    [[ -n $tmpdir && -d $tmpdir ]] && rm -rf -- "$tmpdir"
    exit "$rc"
}
trap cleanup EXIT
tmpdir=$(mktemp -d)
```
::

Remember: setting a second `trap ... EXIT` **overwrites** the first one. Consolidate all cleanup tasks into a single `cleanup()` function.

## Unix Exit Code Conventions (`0–255` & `128 + N`)

Unix process exit codes are **unsigned 8-bit integers (`0–255`)**. Exiting outside that range wraps modulo 256 — meaning **`exit 256` wraps to `0` (success!)**!

| Code | Standard Meaning | Example Cause |
|---|---|---|
| `0` | Success | Clean completion |
| `1` | General runtime error | Failed API request, missing data |
| `2` | CLI misuse / bad arguments | Unknown flag, missing required option |
| `126` | Found, not executable | Missing `chmod +x` or bad permissions |
| `127` | Command not found | Binary missing from `PATH` |
| `128 + N` | Killed by signal `N` | `130` (`SIGINT` = 2), `137` (`SIGKILL` = 9), `143` (`SIGTERM` = 15) |

Fail fast on missing dependencies at script startup using `command -v` (a POSIX built-in, unlike external `which`):

::code-wrapper{language="bash"}
```bash
die() { printf '[%s] FATAL: %s\n' "$(date -u +%FT%TZ)" "$*" >&2; exit "${2:-1}"; }
require_cmd() { command -v "$1" >/dev/null 2>&1 || { printf 'Missing command: %s\n' "$1" >&2; exit 127; }; }

require_cmd jq
require_cmd curl
```
::

## Structured Logging & `--dry-run` Execution Wrapper

Logs belong on **`stderr` (`>&2`)** so `stdout` stays clean for pipes and command substitution. Pair level-filtered logging with a 5-line `run` wrapper to get safe `--dry-run` previews for free:

::code-wrapper{language="bash"}
```bash
declare -A LVL=([DEBUG]=0 [INFO]=1 [WARN]=2 [ERROR]=3)
LOG_THRESHOLD=${LOG_THRESHOLD:-1}

log() {
    local lvl=$1; shift
    (( ${LVL[$lvl]:-1} >= LOG_THRESHOLD )) || return 0
    printf '%s [%-5s] %s\n' "$(date -u +%FT%TZ)" "$lvl" "$*" >&2
}
```
::

::code-wrapper{language="bash"}
```bash
DRY_RUN=${DRY_RUN:-false}
run() {
    if [[ $DRY_RUN == true ]]; then
        printf '[DRY-RUN]' >&2; printf ' %q' "$@" >&2; printf '\n' >&2
    else
        "$@"
    fi
}
run rm -f -- "$target_file"   # prints shell-quoted preview when DRY_RUN=true!
```
::

## Surgical Debugging: `PS4`, `BASH_XTRACEFD`, and `declare -p`

Plain `set -x` dumps unlabelled `+ cmd` lines directly onto `stderr`, corrupting tools whose `stderr` is being captured. Fix both problems by customizing `PS4` with file/line metadata and routing trace output to a dedicated file descriptor via **`BASH_XTRACEFD`**:

::code-wrapper{language="bash"}
```bash
exec 19>/tmp/deploy.trace.log
export BASH_XTRACEFD=19
export PS4='+ ${BASH_SOURCE[0]##*/}:${LINENO} (${FUNCNAME[0]:-main}): '
set -x
# All trace lines go cleanly into /tmp/deploy.trace.log without polluting stderr!
```
::

When inspecting tricky arrays or quoting bugs, prefer `declare -p varname` over `echo "$var"` — `declare -p` prints the exact type attributes and escaped element boundaries (`declare -a arr=([0]="a b" [1]="")`).

## 💡 Tips & Tricks

- **Safety**: Under `set -euo pipefail`, `grep "pat" file` returns `1` when zero lines match, killing your script! Guard expected non-matches explicitly: `grep "pat" file || [[ $? -eq 1 ]]` (which ignores "no match" exit `1` while still failing on exit `2` for unreadable/missing files!).
- **Safety**: Watch arithmetic increments under `set -e`! `(( count++ ))` evaluates to the **old** value `0` when `count=0`, which `(( 0 ))` translates into **exit status `1`** — aborting your script! Write `(( ++count ))` or `(( count += 1 ))` instead.
- **Debug**: Validate syntax without executing a single command using `bash -n script.sh`, and run `shellcheck script.sh` in CI to catch `local` masking and unquoted expansions statically.
- **Operations**: Use `${var:-default}` for optional environment variables so `set -u` protects typos without rejecting legitimate optional settings.

## ⚠️ Edge Cases & Gotchas

- **`(( 0 ))` Exits Under `set -e`**: Arithmetic evaluation `(( expr ))` returns exit code `1` whenever `expr` evaluates to `0`. If `i=0`, `(( i++ ))` returns `1` and kills the script under `set -e`! Use `(( i += 1 ))` or `(( ++i ))`.
- **`SIGPIPE` (`141`) With `pipefail`**: In `generate_million_lines | head -n 1`, `head` closes the pipe after line 1, causing the writer to die with `SIGPIPE` (exit `141`). Under `set -o pipefail`, the pipeline exits `141`! Consume or ignore `141` when early truncation with `head`/`grep -q` is intentional.
- **`local`/`export`/`readonly` Masking**: `local x=$(cmd)`, `export x=$(cmd)`, and `readonly x=$(cmd)` all overwrite `cmd`'s exit status with `0` (`SC2155` in ShellCheck). Always split declaration and assignment onto two lines.
- **Subshell `exit` Scope**: Calling `exit 1` inside `( ... )` or `val=$(my_func)` only exits the **child subshell**, not the parent script (unless the parent checks the subshell's return status or `inherit_errexit` + `set -e` catches the assignment).

## 🔍 Spot the Bug

Why does this strict-mode counter script crash immediately on its very first iteration?

::code-wrapper{language="bash"}
```bash
#!/usr/bin/env bash
set -Eeuo pipefail

processed=0
for item in alpha beta gamma; do
    (( processed++ ))
    printf 'Item %d: %s\n' "$processed" "$item"
done
```
::

<details>
<summary>Answer</summary>

On the first iteration, `processed` starts at `0`. The post-increment expression `(( processed++ ))` increments `processed` to `1`, **but evaluates to the old value (`0`)**. In Bash, `(( 0 ))` returns **exit status `1`** (falsy), which immediately triggers `set -e` and aborts the script before `printf` ever runs!

**The fix**: use pre-increment `(( ++processed ))` (evaluates to `1`, exit status `0`), or `processed=$(( processed + 1 ))`, or `(( processed++ )) || true`:

::code-wrapper{language="bash"}
```bash
(( ++processed ))
```
::

</details>
