---
title: "04 — Control Flow Internals, Loop Patterns & Exit Status Mechanics"
description: "Exit status as control flow, `while IFS= read -r` internals, pipe-into-while subshell trap, `case` glob dispatch, `;;&`/`;&` fall-through, retry-with-backoff pattern."
section: "Foundations"
tags: ["control", "flow"]
---

# 04 — Control Flow Internals, Loop Patterns & Exit Status Mechanics

Newcomers often think `if [[ $x == 1 ]]` evaluates a special boolean object like `True` in Python—in reality, `if` in Bash simply **runs whatever command follows it** and branches on whether that process exited with `0` (success) or `1–255` (failure). Notice the inversion from C and JavaScript: in Unix, **`0` means true/success** (one way to succeed) and **non-zero means false/error** (255 ways to fail). Once that single mental shift clicks, `if`, `while`, `until`, `&&`, and `||` become effortless process orchestrators.

**Practice goal** · Drive branches and loops directly with process exit codes, read arbitrary lines/files without whitespace corruption or subshell data loss, and dispatch CLI commands cleanly with `case`.

## Quick prediction

What does this line print, and why?

::code-wrapper{language="bash"}
```bash
if false; then echo "sent"; fi; echo "$?"
```
::

<details>
<summary>Check your reasoning</summary>

It prints `0`. According to POSIX, when an `if` condition fails and there is no `else` branch executed, the overall `if ... fi` compound command exits with **`0` (success)**! If callers rely on a failure status when an upload is skipped, add an explicit `else return 1; fi` branch.

</details>

## `if` Tests Commands, Not Booleans

Because `if` inspects exit status `0`, you never need to capture output into a variable first (`res=$(grep ...); if [[ ... ]]`). Run the command directly as the condition—and remember `!` negates any exit status:

::code-wrapper{language="bash"}
```bash
if grep -q "FATAL" app.log; then
    printf 'Fatal errors detected\n' >&2
elif ! command -v jq >/dev/null 2>&1; then
    printf 'jq is not installed\n' >&2
else
    printf 'System healthy\n'
fi
```
::

## Short-Circuit Guards (`&&` and `||`) — And the `a && b || c` Trap

`cmd1 && cmd2` runs `cmd2` only if `cmd1` exited `0`; `cmd1 || cmd2` runs `cmd2` only if `cmd1` exited non-zero. Guard clauses with `|| { ...; exit 1; }` are idiomatic and crisp—just make sure you use `{ ...; }` (same shell), **not** `( ... )` (subshell, where `exit 1` wouldn't stop the main script!):

::code-wrapper{language="bash"}
```bash
[[ -n "${DATABASE_URL:-}" ]] || { printf 'Missing DATABASE_URL\n' >&2; exit 1; }
cd -- "$build_dir" || { printf 'Cannot enter %s\n' "$build_dir" >&2; exit 1; }
```
::

Never treat `cond && action_ok || action_fail` as a general replacement for `if / else`! If `cond` is true **but `action_ok` fails**, `|| action_fail` runs **both** branches:

::code-wrapper{language="bash"}
```bash
# ❌ BUG: if $ok is true AND deploy_prod fails, rollback_noop/else branch ALSO runs!
[[ $env == "prod" ]] && deploy_prod || deploy_staging

# ✅ Always use `if / else` whenever the true branch can return non-zero
if [[ $env == "prod" ]]; then
    deploy_prod
else
    deploy_staging
fi
```
::

## `for` Loops: Globs, Arrays, and C-Style Counters

Iterate directly over globs, `"$@"` arguments, or quoted array elements `"${items[@]}"`—each item remains an intact token regardless of spaces:

::code-wrapper{language="bash"}
```bash
for file in *.json; do
    [[ -e "$file" ]] || continue    # Guards against literal "*.json" if nullglob is off
    printf 'Validating %s\n' "$file"
done
```
::

For numeric ranges or index stepping, use Bash's built-in C-style `for (( init; cond; step ))` loop instead of spawning `/usr/bin/seq`:

::code-wrapper{language="bash"}
```bash
hosts=("web-1" "web-2" "web-3")
for (( i = 0; i < ${#hosts[@]}; i++ )); do
    printf '[%d] %s\n' "$i" "${hosts[i]}"
done
```
::

## Reading Lines Safely: `while IFS= read -r`

Beginners often write `for line in $(cat file.txt)`, which slurps the entire file into RAM, splits every line apart on spaces/tabs, and expands `*` wildcards against the directory!

The universal pro idiom is `while IFS= read -r line`, where every piece has a specific job:
- **`IFS=`** (empty for just the `read` call): Prevents stripping leading and trailing spaces/tabs from the line.
- **`-r`**: Raw mode—prevents `read` from eating `\` backslashes or joining lines ending in `\`.
- **`|| [[ -n "$line" ]]`**: Ensures the final line is still processed even if the file lacks a trailing newline at EOF!

::code-wrapper{language="bash"}
```bash
while IFS= read -r line || [[ -n "$line" ]]; do
    [[ -z "$line" || "$line" =~ ^[[:space:]]*# ]] && continue
    printf 'config: %s\n' "$line"
done < app.conf
```
::

To split structured lines (like CSV or `/etc/passwd`) into fields on the fly, scope `IFS` solely to `read`—note the last variable automatically receives any remaining unsplit columns:

::code-wrapper{language="bash"}
```bash
while IFS=: read -r user _ uid gid _ home shell; do
    (( uid >= 1000 )) && printf '%s -> %s\n' "$user" "$shell"
done < /etc/passwd
```
::

## Avoiding the Pipe-into-`while` Subshell Trap

In Bash, every stage of a `|` pipeline runs in its own **child subshell**. If you pipe data into a `while` loop (`cmd | while read ...`), any counters or arrays modified inside the loop vanish the instant the loop finishes! Feed `while` via **process substitution `< <(cmd)`** so the loop stays in your main shell:

::code-wrapper{language="bash"}
```bash
# ❌ Naive: right side of `|` is a subshell — `errors` stays 0 outside!
errors=0
grep "500" access.log | while IFS= read -r _; do (( ++errors )); done

# ✅ Pro: `< <(...)` keeps `while` in the main shell — `errors` persists!
errors=0
while IFS= read -r _; do
    (( ++errors ))
done < <(grep "500" access.log)
```
::

## `case`: Fast Glob-Based Dispatch & Fall-Through

`case` matches a string against **glob patterns** (not regexes!) separated by `|`, making it cleaner than long `elif` chains for CLI flags, file extensions, and subcommands:

::code-wrapper{language="bash"}
```bash
case "${1:-help}" in
    build|compile) shift; run_build "$@" ;;
    deploy)        shift; run_deploy "$@" ;;
    -h|--help|help) show_usage ;;
    --*)           printf 'Unknown flag: %s\n' "$1" >&2; exit 2 ;;
    *)             printf 'Unknown command: %s\n' "$1" >&2; exit 2 ;;
esac
```
::

Bash 4+ adds two specialized terminators alongside standard `;;` (stop matching):
- **`;;&`**: Continue testing subsequent patterns below (multi-match tagging).
- **`; &` (`;&`)**: Unconditionally execute the very next block without testing its pattern (C-style fall-through).

::code-wrapper{language="bash"}
```bash
artifact="backup.sql.gz"
case "$artifact" in
    *.sql*) printf 'Contains SQL dump\n' ;;&   # Keeps testing patterns below!
    *.gz)   printf 'Compressed with gzip\n' ;;
esac
```
::

## Exit Codes (`0`–`255`) & Exponential Backoff Retries

Unix exit codes are **8-bit unsigned integers (`0`–`255`)**—passing `exit 256` wraps modulo 256 back to **`0` (success)**! Standard Unix meanings you will see in logs and CI:

| Exit Code | Standard Meaning |
|---|---|
| `0` | Success |
| `1` | General runtime error |
| `2` | CLI misuse / invalid flags |
| `126` | Command found on disk, not executable (permission denied) |
| `127` | Command not found in `$PATH` |
| `128 + N` | Terminated by signal `N` (`130` = `SIGINT`/Ctrl-C, `137` = `SIGKILL`/OOM, `143` = `SIGTERM`) |

Combining `until`/loops, exit status capture, and arithmetic gives a clean production retry helper with exponential backoff:

::code-wrapper{language="bash"}
```bash
retry() {
    local max=$1 delay=$2 attempt=1 code=0; shift 2
    while true; do
        "$@" && return 0 || code=$?
        (( attempt >= max )) && return "$code"
        printf 'Attempt %d/%d failed (exit %d); retrying in %ds...\n' \
            "$attempt" "$max" "$code" "$delay" >&2
        sleep "$delay"
        delay=$(( delay * 2 > 30 ? 30 : delay * 2 ))
        (( ++attempt ))
    done
}
```
::

## 💡 Tips & Tricks

- **Safety**: Handle filenames that might even contain literal newline characters (`$'\n'`) by pairing `find ... -print0` with `read -r -d ''` (NUL-byte delimiter—the only byte forbidden in Unix filenames):

::code-wrapper{language="bash"}
```bash
while IFS= read -r -d '' path; do
    chmod 0644 -- "$path"
done < <(find ./dist -type f -print0)
```
::

- **Idiom**: Use `until cmd; do sleep 1; done` when polling for a service to come online (`until` loops while the command fails and stops once it exits `0`).
- **Clarity**: `break N` and `continue N` take a nesting depth integer (`break 2` exits two nested `for` loops cleanly without awkward boolean flag variables).
- **Operations**: Use `select choice in "${envs[@]}" "Quit"; do ...` with `PS3="Select target: "` for quick interactive operator menus; `$REPLY` holds the raw typed input.

## ⚠️ Edge Cases & Gotchas

- **`$?` Overwrites Instantly**: Every single command resets `$?`—even a debug `echo` or `log` line! Capture `status=$?` on the **very first statement** after the command you care about.
- **Commands Inside `while read` Stealing `stdin`**: If your `while IFS= read -r host` loop runs `ssh "$host" uptime` inside the body, `ssh` greedily consumes the rest of `stdin`—causing your loop to exit after the **first host**! Pass `ssh -n` (or `< /dev/null`, or read `while` from a separate fd `3< hosts.txt` with `read -r -u 3 host`):

::code-wrapper{language="bash"}
```bash
while IFS= read -r -u 3 host; do
    ssh "$host" 'uname -r'      # Cannot eat fd 3! Loop processes every host
done 3< hosts.txt
```
::

- **Exit Code Modulo-256 Wraparound**: Never write `exit "$error_count"`! If exactly `256` tests fail, `256 % 256 == 0`, turning a massive test failure into a green CI build. Use `(( error_count == 0 ))` or `exit 1`.
- **Missing Final Newline Drops Last Row**: Plain `while IFS= read -r line; do` returns non-zero at EOF; if the last line of a CSV lacks `\n`, `read` populates `$line` **and** returns `1`, skipping the loop body unless you add `|| [[ -n "$line" ]]`.

## 🔍 Spot the Bug

An engineer wrote this script to run commands across three servers listed in `servers.txt`. Every server is reachable, yet the script stops after running on only **the first server**. Why?

::code-wrapper{language="bash"}
```bash
while IFS= read -r server; do
    printf 'Checking %s...\n' "$server"
    ssh "$server" "df -h /"
done < servers.txt
```
::

<details>
<summary>Answer</summary>

`< servers.txt` redirects standard input (fd `0`) for the **entire `while` loop**, including every child process launched inside it. By default, `ssh` reads from `stdin` to forward input to the remote command—so the very first `ssh` call drains the remaining lines of `servers.txt`! When `read` runs on iteration 2, `stdin` is already at EOF.

**Fix**: Either pass `-n` to `ssh` (`ssh -n "$server" "df -h /"` redirects `ssh`'s stdin from `/dev/null`), or feed the `while` loop on a dedicated file descriptor (`read -r -u 3 server ... done 3< servers.txt`).

</details>
