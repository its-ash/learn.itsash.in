---
title: "11 — Argument Parsing Internals: getopts, Subcommands & CLI Design"
description: "`getopts` state machine (OPTIND/OPTARG), manual long-option parsing, `--flag=value` extraction, subcommand dispatch, stdin detection (`[[ -t 0 ]]`)."
section: "Advanced"
tags: ["command", "line", "arguments"]
---

# 11 — Argument Parsing Internals: getopts, Subcommands & CLI Design

To the OS kernel, a CLI invocation is not a single string — it is an exact `argv` array of null-terminated byte strings passed straight into your script's positional parameters (`$1`, `$2`, ...). A pro preserves those exact token boundaries with `"$@"`, knows when the built-in `getopts` state machine is enough versus when a manual `while / case` loop is required for `--long-options` and subcommands, and adapts output automatically depending on whether `stdin`/`stdout` are interactive terminals (`[[ -t 0 ]]`).

**Practice goal** · Preserve an empty option value and a path containing spaces.

## Quick prediction

What happens here, and why?

::code-wrapper{language="bash"}
```bash
set -- "a b" ""; printf '<%s>\n' "$@"
```
::

<details>
<summary>Check your reasoning</summary>

Prints `<a b>` on line 1 and `<>` on line 2. Double-quoted `"$@"` expands each positional parameter as its own distinct word, preserving both interior spaces (`"a b"`) and zero-length arguments (`""`). Unquoted `$@` or `"$*"` would destroy those boundaries!

</details>

## Positional Parameters & `shift` Mechanics

Bash exposes the incoming `argv` vector through special parameters. Once you cross `$9`, curly braces (`${10}`) are mandatory because `$10` parses as `$1` followed by a literal `0`.

| Parameter | Meaning | Quoting Rule |
|---|---|---|
| `$0` | How the script was invoked (path or shell name) | Prefer `${BASH_SOURCE[0]}` for real file path |
| `$1` .. `$9`, `${10}` | Individual positional arguments | Always quote: `"$1"`, `"${10}"` |
| `$#` | Number of positional arguments currently left | Integer (`0`, `1`, ...) |
| `"$@"` | Every argument as a **separate** word | **Default choice** (`for a in "$@"`) |
| `"$*"` | All arguments joined into **one string** by `${IFS:0:1}` | Only when intentionally joining |

`shift [N]` pops `N` arguments (default `1`) off the front of the vector and decrements `$#`:

::code-wrapper{language="bash"}
```bash
set -- "first file.txt" "second" "third"
shift 1
printf 'Remaining (%d): [%s]\n' "$#" "$@"
```
::

## `getopts`: The Built-In Short-Option State Machine

`getopts` is a POSIX built-in that parses single-letter flags (`-v`, `-o out.txt`, `-voout.txt`) without spawning a subprocess. It tracks progress across calls using two shell variables: **`OPTIND`** (1-based index of the next argument to inspect) and **`OPTARG`** (value captured for an option followed by `:` in the spec).

Prefixing the option spec with a leading colon (`:hvo:`) switches `getopts` into **silent error mode**, putting you in full control of invalid flags (`\?`) and missing arguments (`:`):

::code-wrapper{language="bash"}
```bash
verbose=false output=""
while getopts ":hvo:" opt; do
    case "$opt" in
        h) printf 'Usage: %s [-v] [-o FILE] [ARGS...]\n' "$0"; exit 0 ;;
        v) verbose=true ;;
        o) output=$OPTARG ;;
        :) printf 'Option -%s requires an argument\n' "$OPTARG" >&2; exit 2 ;;
        \?) printf 'Unknown option: -%s\n' "$OPTARG" >&2; exit 2 ;;
    esac
done
shift $((OPTIND - 1))   # strip parsed options so "$@" holds only positionals!
```
::

### Anti-Pattern: Forgetting `shift $((OPTIND - 1))` or `OPTIND=1`

`getopts` never mutates `"$@"` on its own, and `OPTIND` is **global**. That creates two classic traps:

::code-wrapper{language="bash"}
```bash
# ❌ Bug 1: omitting shift leaves "-v -o out.txt" inside "$@"
# ❌ Bug 2: calling getopts inside a function a second time silently skips everything!

parse_fn_opts() {
    local OPTIND=1 opt   # ✅ Pro: localize & reset OPTIND inside functions
    while getopts ":f:" opt; do
        [[ $opt == f ]] && printf 'file=%s\n' "$OPTARG"
    done
}
```
::

## Long Options & `--flag=value`: Manual `while / case` Loop

`getopts` only understands single-character short options and stops dead at the first positional argument. Also **avoid external `/usr/bin/getopt`** — BSD/macOS `getopt` cannot parse `--long` flags and behaves incompatibly with GNU `getopt`.

For `--verbose`, `--output FILE`, `--output=FILE`, and `--` end-of-options markers, write a deterministic `while / case` loop in pure Bash:

::code-wrapper{language="bash"}
```bash
verbose=false output="" positionals=()
while (($# > 0)); do
    case "$1" in
        -v|--verbose) verbose=true; shift ;;
        -o|--output)
            (($# >= 2)) || { echo "error: $1 needs a value" >&2; exit 2; }
            output=$2; shift 2 ;;
        --output=*)   output=${1#*=}; shift ;;
        --)           shift; positionals+=("$@"); break ;;
        -*)           printf 'Unknown flag: %s\n' "$1" >&2; exit 2 ;;
        *)            positionals+=("$1"); shift ;;
    esac
done
set -- "${positionals[@]}"
```
::

Notice two critical guards pros never skip:
1. **`(($# >= 2))` before `shift 2`**: If a user runs `./tool --output` with no value at the end of the line, `shift 2` under `set -e` fails cryptically (or under `set -u`, `$2` crashes with `unbound variable`).
2. **`--` sentinel**: Stops flag scanning so filenames starting with a dash (like `-weird.txt`) can be passed safely as `./tool -- -weird.txt`.

## Subcommand Dispatch Architecture

Modern CLIs (`git`, `docker`, `kubectl`) parse global options up to the first non-flag token, shift off that subcommand name, and forward the remaining `"$@"` untouched to a dedicated `cmd_<name>` function:

::code-wrapper{language="bash"}
```bash
verbose=false
while (($# > 0)); do
    case "$1" in
        -v|--verbose) verbose=true; shift ;;
        -h|--help)    echo "Usage: tool [-v] <build|deploy> [opts]"; exit 0 ;;
        -*)           printf 'Unknown global option: %s\n' "$1" >&2; exit 2 ;;
        *)            break ;;   # first non-flag token is the subcommand
    esac
done
```
::

Dispatch cleanly with a `case` block, letting each subcommand parse its own scoped flags:

::code-wrapper{language="bash"}
```bash
subcmd=${1:-help}
(($# > 0)) && shift

case "$subcmd" in
    build)  cmd_build "$@" ;;
    deploy) cmd_deploy "$@" ;;
    help)   echo "Commands: build, deploy" ;;
    *)      printf 'Unknown command: %s\n' "$subcmd" >&2; exit 2 ;;
esac
```
::

And inside `cmd_deploy`, parse subcommand-specific options independently:

::code-wrapper{language="bash"}
```bash
cmd_deploy() {
    local env="staging" dry_run=false
    while (($# > 0)); do
        case "$1" in
            -e|--env)   (($# >= 2)) || return 2; env=$2; shift 2 ;;
            --env=*)    env=${1#*=}; shift ;;
            --dry-run)  dry_run=true; shift ;;
            *)          printf 'deploy: unknown arg %s\n' "$1" >&2; return 2 ;;
        esac
    done
    printf 'Deploying env=%s dry_run=%s\n' "$env" "$dry_run"
}
```
::

## Interactive TTY vs Pipe Detection (`[[ -t FD ]]`)

Well-behaved Unix tools work seamlessly with both file arguments and piped `stdin`, and automatically disable ANSI colors when `stdout` is redirected to a file or pipe. `[[ -t FD ]]` tests whether file descriptor `FD` (`0` = stdin, `1` = stdout, `2` = stderr) is attached to an interactive terminal (TTY):

::code-wrapper{language="bash"}
```bash
# Read from file arg if given, otherwise require piped/redirected stdin
if (($# > 0)); then
    exec < "$1"
elif [[ -t 0 ]]; then
    printf 'Usage: %s <file>  OR  cat <file> | %s\n' "$0" "$0" >&2
    exit 2
fi

while IFS= read -r line; do
    printf 'line: %s\n' "$line"
done
```
::

Gate ANSI color sequences on `[[ -t 2 ]]` (for stderr logs) and respect the `NO_COLOR` standard:

::code-wrapper{language="bash"}
```bash
if [[ -t 2 && -z ${NO_COLOR:-} ]]; then
    RED=$'\e[31m' RESET=$'\e[0m'
else
    RED="" RESET=""
fi
printf '%sERROR:%s invalid flag\n' "$RED" "$RESET" >&2
```
::

## 💡 Tips & Tricks

- **Safety**: Exit with status **`2`** (standard Unix convention for CLI usage/argument errors) when rejecting invalid flags, reserving `1` for runtime operational failures.
- **Idiom**: Support repeatable flags (e.g., `--include '*.sh' --include '*.py'`) by appending to an array: `includes+=("$2"); shift 2`.
- **Portability**: Never rely on external `getopt`; stick to built-in `getopts` for POSIX short flags or a pure-Bash `while / case` loop for GNU-style long options.
- **Safety**: When forwarding parsed positional filenames to downstream commands (`rm`, `cp`, `grep`), always insert `--` (`rm -f -- "$@"`) so a filename starting with `-` is never misinterpreted as a flag.

## ⚠️ Edge Cases & Gotchas

- **Unquoted Trap**: `for arg in $@` splits arguments containing spaces and expands `*` against the current directory! Write `for arg in "$@"` (or simply `for arg; do`, which defaults to `"$@"` safely!).
- **`set -u` Empty Array Crash**: On Bash < 4.4 (including stock macOS `/bin/bash` 3.2), `"${positionals[@]}"` throws `unbound variable` under `set -u` when the array is empty. Guard with `(("${#positionals[@]}" > 0)) && set -- "${positionals[@]}"`.
- **`shift` Out of Range**: Running `shift 2` when only 1 argument remains returns nonzero and aborts the script under `set -e` without a helpful message. Always validate `(($# >= 2))` before `shift 2`.
- **`--flag=` Empty Value**: `--output=` with an empty value matches `--output=*` and sets `output=""`. Validate `[[ -n $output ]]` if empty strings are illegal for that option.
- **`getopts` Ordering Stop**: `./script.sh input.txt -v` stops `getopts` at `input.txt`, leaving `-v` unparsed inside `"$@"`. Use manual `while / case` parsing if users expect interleaved flags and positional arguments.

## 🔍 Spot the Bug

Why does `./deploy.sh --env` crash with a cryptic `unbound variable` error instead of printing the custom error message?

::code-wrapper{language="bash"}
```bash
#!/usr/bin/env bash
set -euo pipefail

while (($# > 0)); do
    case "$1" in
        --env)
            [[ -n "$2" ]] || { echo "Error: --env requires a value" >&2; exit 2; }
            env="$2"
            shift 2
            ;;
    esac
done
```
::

<details>
<summary>Answer</summary>

When `--env` is passed with no argument after it, `$#` is `1` and **`$2` is unset**. Because `set -u` (`nounset`) is enabled, evaluating `"$2"` inside `[[ -n "$2" ]]` immediately aborts the shell (`bash: $2: unbound variable`) before `||` ever executes!

**The fix**: check the argument count `$#` (or use `${2:-}`) before referencing `$2`:

::code-wrapper{language="bash"}
```bash
--env)
    (($# >= 2)) && [[ -n $2 ]] || { echo "Error: --env requires a value" >&2; exit 2; }
    env=$2
    shift 2
    ;;
```
::

</details>
