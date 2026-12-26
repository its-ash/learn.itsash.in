---
title: "13 — Production Script Architecture: Structure, Idioms & Safety"
description: "Production script architecture (`main` pattern, `BASH_SOURCE[0]` + symlink resolution), library sourcing with guards, `readonly`/`local` hygiene, `eval` avoidance, idempotent design."
section: "Advanced"
tags: ["best", "practices"]
---

# 13 — Production Script Architecture: Structure, Idioms & Safety

A throwaway 10-line command sequence mutates global variables at the top level, breaks if invoked via a symlink from another directory, clobbers files halfway on crash, and turns user input into accidental code execution. A pro structures Bash like real systems software: encapsulating logic inside `local`-scoped functions driven by a guarded `main "$@"` entrypoint, resolving real paths through symlinks, keeping `stdout` pure for machine data, and designing mutations to be **atomic and idempotent**.

**Practice goal** · Print an arbitrary string (even `-n`, `-e`, or `%s`) safely without flag or format interpretation.

## Quick prediction

What happens here, and why?

::code-wrapper{language="bash"}
```bash
name="-n"; printf '%s\n' "$name"
```
::

<details>
<summary>Check your reasoning</summary>

Prints the literal text `-n` followed by a newline. Whereas `echo "$name"` interprets `-n` as the "no trailing newline" flag and prints nothing, `printf '%s\n' "$name"` separates the constant format specification (`'%s\n'`) from the data argument (`"$name"`).

</details>

## The `main "$@"` Entrypoint & Source Guard Architecture

Bash parses and executes a file line by line as it reads from disk — meaning if an active script is edited mid-run, Bash can read half of the old file and half of the new file! Wrapping all code inside functions and invoking `main "$@"` on the final line forces Bash to parse the entire file into memory before execution starts.

Gate `main "$@"` behind an executed-vs-sourced check (`[[ ${BASH_SOURCE[0]} == "$0" ]]`) so the exact same file can be **executed** in production and **sourced** in `bats` unit tests without triggering side effects or poisoning the caller's shell with `set -e`:

::code-wrapper{language="bash"}
```bash
#!/usr/bin/env bash

greet_target() {
    local target=${1:?missing target}
    printf 'Deploying to %s\n' "$target"
}

main() {
    set -Eeuo pipefail
    shopt -s inherit_errexit 2>/dev/null || true
    greet_target "${1:-staging}"
}

if [[ ${BASH_SOURCE[0]} == "$0" ]]; then
    main "$@"
fi
```
::

Notice where `set -Eeuo pipefail` lives: **inside `main()` (or inside the `BASH_SOURCE` guard)**, never at top level of a file that might be `source`d! Sourcing a file that runs top-level `set -euo pipefail` silently mutates the caller's interactive terminal or test runner.

## Symlink-Safe `SCRIPT_DIR` Resolution

Relying on `dirname "$0"` fails whenever your script is `source`d (`$0` becomes `-bash`) or invoked through a symlink like `/usr/local/bin/mytool -> /opt/mytool/bin/run.sh` (`dirname "$0"` resolves `/usr/local/bin`, breaking relative `../lib/` imports!).

Walk symlinks on `${BASH_SOURCE[0]}` using pure built-ins + `readlink` so it works identically on Linux and macOS (even where `realpath` is absent):

::code-wrapper{language="bash"}
```bash
resolve_script_dir() {
    local src=${BASH_SOURCE[0]} dir
    while [[ -L $src ]]; do
        dir=$(cd -P "$(dirname "$src")" && pwd)
        src=$(readlink "$src")
        [[ $src != /* ]] && src="$dir/$src"
    done
    cd -P "$(dirname "$src")" && pwd
}
SCRIPT_DIR=$(resolve_script_dir)
readonly SCRIPT_DIR
```
::

With `SCRIPT_DIR` locked in, relative imports work regardless of the caller's current working directory (`$PWD`):

::code-wrapper{language="bash"}
```bash
# shellcheck source=lib/log.sh
source "$SCRIPT_DIR/lib/log.sh"
```
::

## Library Hygiene, Scope & Include Guards

Variables declared inside a Bash function **without `local` become global** the moment that function runs! Follow strict naming and scoping discipline:

| Category | Convention | Declaration |
|---|---|---|
| Environment / exported vars | `UPPER_SNAKE` (`DATABASE_URL`) | Read via `${DATABASE_URL:?}` |
| Script constants | `UPPER_SNAKE` (`MAX_RETRIES`) | `readonly MAX_RETRIES=3` (or `local -r` in functions) |
| Function-scoped variables | `lower_snake` (`retry_count`) | `local retry_count=0` |
| Reusable library files | Include guard + `return` (never `exit`!) | `[[ -n ${_LOG_LIB_LOADED:-} ]] && return 0` |

Here is a clean, re-source-safe library pattern (`lib/log.sh`):

::code-wrapper{language="bash"}
```bash
# Guard against double-sourcing; use `return`, NEVER `exit`, in libraries!
[[ -n ${_LOG_LIB_LOADED:-} ]] && return 0
readonly _LOG_LIB_LOADED=1

log_info() { printf '[INFO] %s\n' "$*" >&2; }
log_err()  { printf '[ERROR] %s\n' "$*" >&2; return 1; }
```
::

## Eliminating `eval`: Arrays, `${!var}`, and Namerefs

`eval` parses a string through the full shell grammar **twice**, turning any `$()`, backticks, or `;` inside data into remote code execution (command injection). Almost every historical use of `eval` has a safe, built-in replacement:

### 1. Dynamic Command Building → Use Arrays, Not Strings

Storing a command in a flat string breaks on arguments with spaces and tempts people into `eval "$cmd"`. Store tokens in an **array** instead:

::code-wrapper{language="bash"}
```bash
# ❌ Vulnerable & broken on spaces:
# cmd="curl -H 'X-Name: $user_input' https://api.example.com"; eval "$cmd"

# ✅ Pro: array preserves exact argument boundaries with zero eval!
cmd=(curl --fail --silent -H "X-Name: $user_input")
[[ $insecure == true ]] && cmd+=(--insecure)
"${cmd[@]}" "https://api.example.com"
```
::

### 2. Indirect Variable Lookup & Mutation → `${!name}` & `local -n`

Read or write a variable by name without `eval` using `${!var}` (read) or a Bash 4.3+ `local -n` nameref (read/write):

::code-wrapper{language="bash"}
```bash
set_field() {
    local var_name=$1 val=$2
    [[ $var_name =~ ^[a-zA-Z_][a-zA-Z0-9_]*$ ]] || return 2   # validate identifier!
    local -n target_ref=$var_name
    target_ref=$val
}
set_field result_host "db.internal"
printf '%s\n' "$result_host"   # db.internal
```
::

## Idempotency, Atomic Writes & Single-Instance Locking

Production automation scripts get retried by cron, systemd, and CI runners after network hiccups or crashes. Every operation should be **idempotent** (safe to run N times with the exact same end state) and **atomic** (readers never observe half-written files):

::code-wrapper{language="bash"}
```bash
# Atomic & idempotent file replacement (same filesystem -> atomic rename(2) syscall)
atomic_write() {
    local dest=$1 content=$2 dir tmp
    dir=$(dirname "$dest")
    mkdir -p "$dir"
    tmp=$(mktemp "$dir/.${dest##*/}.tmp.XXXXXX")
    printf '%s\n' "$content" > "$tmp"
    mv -f "$tmp" "$dest"
}
```
::

Prevent overlapping cron runs from corrupting shared state using a kernel-managed `flock` file descriptor lock (automatically released by the kernel even if the script is `kill -9`'d!):

::code-wrapper{language="bash"}
```bash
exec 9>"/tmp/${0##*/}.lock"
flock -n 9 || { printf 'Instance already running; exiting.\n' >&2; exit 0; }
```
::

## Stream Discipline: `stdout` for Data, `stderr` for Humans

Whenever a function returns text via `result=$(compute_hash "$file")`, **anything printed to `stdout` becomes part of `$result`**. Keep human logs on `stderr` (`>&2`) and machine payloads on `stdout`:

::code-wrapper{language="bash"}
```bash
# ❌ Bug: status message pollutes stdout and corrupts $token!
bad_token()  { echo "fetching token..."; echo "tok_live_99a"; }

# ✅ Pro: logs go to stderr (>&2); stdout carries only the clean payload
good_token() { printf 'fetching token...\n' >&2; printf '%s\n' "tok_live_99a"; }
token=$(good_token)   # token == "tok_live_99a"
```
::

## 💡 Tips & Tricks

- **Safety**: Prefer `printf '%s\n' "$var"` over `echo "$var"` whenever `$var` could start with `-` (`-n`, `-e`, `-E`) or contain backslashes.
- **Safety**: Always separate options from dynamic paths with `--` (`rm -rf -- "$dir"`, `grep -- "$pattern" "$file"`) so paths starting with `-` cannot inject flags.
- **Operations**: Fail clearly at startup if invoked on an ancient Bash (like macOS's `/bin/bash` 3.2) when using Bash 4+ features:
::code-wrapper{language="bash"}
```bash
(( BASH_VERSINFO[0] >= 4 )) || { echo "Requires Bash 4+" >&2; exit 1; }
```
::
- **Idiom**: Use idempotent primitives by default: `mkdir -p`, `ln -sfn` (`-n` prevents creating a link *inside* an existing symlinked directory!), and `rm -f`.

## ⚠️ Edge Cases & Gotchas

- **ALLCAPS Variable Collisions**: Naming a loop variable `PATH`, `USER`, `HOST`, `IFS`, `SECONDS`, or `RANDOM` overwrites live shell/OS environment variables (`PATH=/tmp/out` instantly breaks `ls`, `cp`, and `rm`!). Reserve `UPPER_CASE` for exported environment variables and `readonly` constants; use `lower_case` for script variables.
- **`ln -sf` Directory Symlink Trap**: If `current` is already a symlink pointing to `releases/v1/`, running `ln -sf releases/v2 current` creates a symlink **inside** `releases/v1/v2` instead of updating `current`! Always pass **`-n`** (`ln -sfn releases/v2 current`) when atomically flipping directory symlinks.
- **Dynamic Scoping of `local`**: Bash uses **dynamic scoping**, not lexical scoping! A `local x` declared in `caller()` is visible and mutable inside `callee()` unless `callee()` also declares `local x` (and watch nameref collisions: if `callee()` uses `local -n ref=$1` and the caller passed a variable also named `ref`, Bash throws a circular name reference error — prefix namerefs like `local -n _out_ref=$1`).
- **Cross-Filesystem `mv` Is Not Atomic**: `mktemp` defaults to `/tmp`, which is often a separate `tmpfs` mount from `/etc` or `/var`. `mv /tmp/foo /etc/bar` degrades to a non-atomic copy+delete! Always create the temp file in the **same directory** as the destination (`mktemp "$dir/.tmp.XXXXXX"`).

## 🔍 Spot the Bug

What security and reliability bugs exist in this wrapper function?

::code-wrapper{language="bash"}
```bash
run_backup() {
    SRC=$1
    DST=$2
    CMD="tar -czf $DST/backup.tgz $SRC"
    echo "Running: $CMD"
    eval "$CMD"
}
```
::

<details>
<summary>Answer</summary>

There are **four** distinct bugs:
1. **Command Injection (`eval`)**: If `$SRC` or `$DST` comes from external input (e.g., `foo; rm -rf /` or `$(whoami)`), `eval "$CMD"` executes arbitrary shell commands.
2. **Word-Splitting Breakage**: Even with benign paths like `/Users/Alice/My Docs`, unquoted `$SRC` splits into `/Users/Alice/My` and `Docs`.
3. **Global Scope Leak & ALLCAPS**: `SRC`, `DST`, and `CMD` omit `local`, polluting global scope in `ALLCAPS`.
4. **Stdout Pollution**: `echo "Running: ..."` writes a human log to `stdout` instead of `stderr` (`>&2`), and lacks `--` protection.

**The pro fix**:

::code-wrapper{language="bash"}
```bash
run_backup() {
    local src=${1:?missing src} dst=${2:?missing dst}
    local cmd=(tar -czf "$dst/backup.tgz" -- "$src")
    printf 'Running:' >&2; printf ' %q' "${cmd[@]}" >&2; printf '\n' >&2
    "${cmd[@]}"
}
```
::

</details>
