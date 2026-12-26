---
title: "15 — Production Projects: Backup, Deploy, Monitor & Capstone"
description: "7 production projects: backup with retention, log analyzer, pre-commit hook, process supervisor with backoff, parallel image resizer, dotfile manager, capstone deployment script."
section: "Practice"
tags: ["exercises", "projects"]
---

# 15 — Production Projects: Backup, Deploy, Monitor & Capstone

Production Bash scripts fail at the seams—partial file writes, zombie child processes, unverified archives, and filenames containing spaces or newlines. A pro treats every operational script as a tiny transaction engine: validate inputs early, gate destructive commands behind a dry-run wrapper, switch state atomically with symlinks or `mv`, and guarantee cleanup through `EXIT` traps. Here you will assemble seven battle-tested patterns from compact, composable building blocks.

**Practice goal** · Process arbitrary filenames safely, gate side effects behind dry-run wrappers, supervise crashing processes with exponential backoff, and deploy atomically with zero-downtime symlink switches.

## Quick prediction

What happens here, and why?

::code-wrapper{language="bash"}
```bash
printf '%s\0' $'report\tv1.csv' $'line1\nline2.txt' | tr -cd '\000' | wc -c
```
::

<details>
<summary>Check your reasoning</summary>

It prints `2`. Because `\0` (NUL) is the only byte forbidden inside Unix filenames, NUL-delimited streams preserve tabs, spaces, and even embedded newlines as two exact records instead of splitting them into broken fragments.

</details>

---

## Project 1 — Timestamped Backup with Retention & Verification

A backup you have never verified is just an expensive empty file, and a retention loop driven by `ls` breaks the moment a path contains whitespace or non-sortable dates. Build backups around ISO timestamps (`YYYYMMDD_HHMMSS`), dry-run wrappers, archive integrity checks, and NUL-safe glob arrays.

### Dry-Run Wrapper & Cleanup Trap

Wrap every state-changing command in `run()` so `-n` / `--dry-run` logs exact argv tokens without executing them, and capture `$?` on line 1 of your `EXIT` trap so failure exit codes survive cleanup.

::code-wrapper{language="bash"}
```bash
#!/usr/bin/env bash
set -Eeuo pipefail
DRY_RUN=false; RETENTION=5; tmpfile=""
log() { printf '[%s] %s\n' "$(date -Iseconds)" "$*" >&2; }
die() { log "FATAL: $*"; exit 1; }
cleanup() { local code=$?; [[ -n "$tmpfile" ]] && rm -f -- "$tmpfile"; exit "$code"; }
trap cleanup EXIT
run() { $DRY_RUN && { log "DRY RUN: $*"; return 0; }; "$@"; }
```
::

### Flag Parsing & Validation

Validate option arguments immediately with `${2:?message}` and enforce directory checks before touching disk.

::code-wrapper{language="bash"}
```bash
while [[ $# -gt 0 ]]; do
    case "$1" in
        -n|--dry-run) DRY_RUN=true; shift ;;
        -k|--keep)    RETENTION="${2:?--keep requires N}"; shift 2 ;;
        --)           shift; break ;;
        -*)           die "unknown option: $1" ;;
        *)            break ;;
    esac
done
readonly SRC="${1:?missing <src>}" DST="${2:?missing <dst>}"
[[ -d "$SRC" ]] || die "source not a directory: $SRC"
run mkdir -p -- "$DST"
```
::

### Atomic Archive Creation & Integrity Check

❌ **Naive**: Writing directly to the final `.tar.gz` leaves a corrupt partial archive on disk if the disk fills up or `tar` is killed mid-stream—and retention might delete a good older backup to make room for it.

::code-wrapper{language="bash"}
```bash
# ❌ Partial archive looks like a valid backup if interrupted!
tar -czf "$DST/backup_$(date +%s).tar.gz" "$SRC"
```
::

✅ **Pro**: Stream into a temporary file inside `$DST` (same filesystem), verify gzip + tar headers, then atomically `mv` into place.

::code-wrapper{language="bash"}
```bash
ts=$(date +%Y%m%d_%H%M%S)
archive="$DST/backup_${ts}.tar.gz"
if ! $DRY_RUN; then
    tmpfile=$(mktemp "$DST/.backup_${ts}.XXXXXX")
    tar -czf "$tmpfile" -C "$(dirname "$SRC")" "$(basename "$SRC")"
    gzip -t "$tmpfile" && tar -tzf "$tmpfile" >/dev/null || die "corrupt archive"
    mv -f -- "$tmpfile" "$archive"
    tmpfile=""
else
    log "DRY RUN: tar + verify -> $archive"
fi
```
::

### Safe Retention Pruning

❌ **Naive**: Parsing `ls -1` splits filenames on whitespace and fails under `pipefail` when no backups exist yet.

✅ **Pro**: Expand globs directly into a Bash array with `nullglob`; ISO timestamps sort chronologically by default, so array slicing cleanly isolates expired archives.

::code-wrapper{language="bash"}
```bash
shopt -s nullglob
backups=("$DST"/backup_*.tar.gz)
if (( ${#backups[@]} > RETENTION )); then
    expired=$(( ${#backups[@]} - RETENTION ))
    for old in "${backups[@]:0:expired}"; do
        log "pruning: $old"
        run rm -f -- "$old"
    done
fi
```
::

---

## Project 2 — Single-Pass Access Log Analyzer

Beginners often scan a 5 GB NGINX access log six separate times—once for total lines, once for top IPs, once for status codes, and once for error rates. Reading the file in a single `awk` pass cuts I/O by 80% while keeping Bash strictly as the report orchestrator.

❌ **Naive**: Re-reading `$LOG` repeatedly in separate pipelines wastes disk I/O and drifts if the log is actively appended.

::code-wrapper{language="bash"}
```bash
# ❌ Scans the entire multi-GB log file 3 separate times
total=$(wc -l < "$LOG")
errors=$(awk '$9 >= 400' "$LOG" | wc -l)
awk '{print $1}' "$LOG" | sort | uniq -c | sort -rn | head -5
```
::

✅ **Pro**: Aggregate totals, status buckets, and hourly traffic inside one `awk` pass, and use dedicated top-K pipelines only when bounded sorting is required.

::code-wrapper{language="bash"}
```bash
#!/usr/bin/env bash
set -euo pipefail
readonly LOG="${1:-access.log}"
[[ -r "$LOG" ]] || { printf 'unreadable log: %s\n' "$LOG" >&2; exit 1; }

awk '
  { total++; status[$9]++; split($4, t, ":"); hour[t[2]]++ }
  $9 >= 400 { err++ }
  END {
    if (!total) exit 0
    printf "Requests: %d | Error Rate: %.2f%%\n", total, (err / total) * 100
    for (s in status) printf "  HTTP %s: %d\n", s, status[s]
  }
' "$LOG"
```
::

To extract Top 10 offending endpoints on 4xx/5xx responses without shell-injection risks from `bash -c` string interpolation, pass `$LOG` directly to `awk` under `LC_ALL=C` (which speeds up byte-wise `sort` by 3–5x):

::code-wrapper{language="bash"}
```bash
printf '\n=== Top 10 Error URLs (4xx/5xx) ===\n'
LC_ALL=C awk '$9 >= 400 { print $7 }' "$LOG" \
    | LC_ALL=C sort | uniq -c | LC_ALL=C sort -rn | head -n 10
```
::

---

## Project 3 — NUL-Safe Git Pre-Commit Hook

A pre-commit hook sits directly in every developer's inner loop: it must lint *only* staged files, survive paths with spaces, and skip cleanly when zero matching files are staged.

❌ **Naive**: `git diff --name-only | grep '\.sh$' | xargs shellcheck` splits filenames containing spaces and runs `shellcheck` with *no arguments* on macOS/BSD `xargs` when nothing matches (causing `shellcheck` to fail!).

::code-wrapper{language="bash"}
```bash
# ❌ Breaks on "scripts/deploy prod.sh" and empty file lists on BSD xargs
git diff --cached --name-only | grep '\.sh$' | xargs shellcheck
```
::

✅ **Pro**: Use `git diff -z` to emit NUL-terminated paths into a Bash array, filter extensions natively with `[[ $f == *.sh ]]`, and invoke `shellcheck` + `bats` only when non-empty.

::code-wrapper{language="bash"}
```bash
#!/usr/bin/env bash
set -euo pipefail
sh_files=(); bats_files=()
while IFS= read -r -d '' f; do
    [[ $f == *.sh ]]   && sh_files+=("$f")
    [[ $f == *.bats ]] && bats_files+=("$f")
done < <(git diff --cached -z --name-only --diff-filter=ACM)

(( ${#sh_files[@]} ))   && shellcheck -- "${sh_files[@]}"
(( ${#bats_files[@]} )) && shellcheck --shell=bash -- "${bats_files[@]}"
```
::

Run your `bats` test suite when present, using `nullglob` instead of `ls test/*.bats` to test file existence cleanly:

::code-wrapper{language="bash"}
```bash
shopt -s nullglob
tests=(test/*.bats)
if (( ${#tests[@]} > 0 )); then
    printf '[pre-commit] running %d bats suite(s)...\n' "${#tests[@]}" >&2
    bats -- "${tests[@]}"
fi
```
::

---

## Project 4 — Process Supervisor with Exponential Backoff

When writing a lightweight daemon wrapper, **do not enable `set -e`**: a crashing child returns a non-zero status to `wait`, which is the exact event your supervisor exists to catch and recover from. Furthermore, Bash ignores trapped signals *while waiting on a foreground command*, so you must run the child in the background (`"$@" &`) and `wait "$child_pid"` for `TERM`/`INT` traps to fire immediately!

### Graceful Signal Forwarding Trap

Send `SIGTERM` first, poll liveness cheaply with `kill -0`, and escalate to `SIGKILL` only if the child refuses to exit within the grace window.

::code-wrapper{language="bash"}
```bash
#!/usr/bin/env bash
set -uo pipefail  # Omit -e: non-zero child exits drive our restart loop
[[ $# -ge 1 ]] || { printf 'usage: %s <cmd> [args...]\n' "$0" >&2; exit 2; }
child_pid=0

shutdown() {
    if (( child_pid > 0 )) && kill -0 "$child_pid" 2>/dev/null; then
        kill -TERM "$child_pid" 2>/dev/null
        for _ in {1..10}; do kill -0 "$child_pid" 2>/dev/null || break; sleep 1; done
        kill -KILL "$child_pid" 2>/dev/null || true
    fi
    exit 0
}
trap shutdown INT TERM
```
::

### Exponential Backoff & Flap Reset Loop

Double the delay (`1s → 2s → 4s … 60s`) on rapid crashes so a broken config does not peg CPU or DDoS downstream databases, and reset backoff to `1s` whenever the child stays healthy for at least 30 seconds.

::code-wrapper{language="bash"}
```bash
backoff=1; max_backoff=60
while true; do
    start_ts=$SECONDS
    "$@" &
    child_pid=$!
    wait "$child_pid" && break  # Clean exit 0 stops the supervisor
    rc=$?
    (( SECONDS - start_ts >= 30 )) && backoff=1
    printf '[supervisor] pid %d exited (%d); retry in %ds\n' "$child_pid" "$rc" "$backoff" >&2
    sleep "$backoff"
    backoff=$(( backoff * 2 > max_backoff ? max_backoff : backoff * 2 ))
done
```
::

---

## Project 5 — Bounded Parallel Batch Resizer (`wait -n`)

Batch workers often throttle jobs in rigid chunks of 4 (`((++count % 4 == 0)) && wait`). That "batch barrier" stalls three idle CPU cores whenever one huge image takes 10x longer than the others.

❌ **Naive**: Waiting for all 4 jobs in a batch to finish before starting job #5 creates straggler bottlenecks.

::code-wrapper{language="bash"}
```bash
# ❌ Straggler trap: 3 cores sit idle waiting for the slowest image in each batch of 4
(( ++count % 4 == 0 )) && wait
```
::

✅ **Pro**: Use Bash 4.3+ `wait -n` as a sliding concurrency pool—the instant *any single* worker finishes, launch the next file immediately, and redirect worker stdin from `</dev/null` so background jobs never contend on pipe descriptors.

::code-wrapper{language="bash"}
```bash
#!/usr/bin/env bash
set -euo pipefail
readonly SIZE="${1:?usage: $0 <WxH> [dir]}" DIR="${2:-.}" MAX_JOBS=4
command -v magick &>/dev/null || { echo "ImageMagick (magick) required" >&2; exit 1; }

resize_one() {
    local f=$1 sz=$2 out="${1%.*}_${2}.${1##*.}"
    magick "$f" -resize "$sz" "$out" </dev/null
    printf '%s -> %s\n' "$f" "$out"
}
```
::

Feed files via NUL-delimited `find -print0` and keep exactly `MAX_JOBS` active slots:

::code-wrapper{language="bash"}
```bash
active=0; total=0
while IFS= read -r -d '' img; do
    resize_one "$img" "$SIZE" &
    (( ++active >= MAX_JOBS )) && { wait -n; (( active-- )); }
    (( ++total ))
done < <(find "$DIR" -maxdepth 1 -type f \( -iname '*.jpg' -o -iname '*.png' \) -print0)
wait
printf 'resized %d image(s)\n' "$total"
```
::

---

## Project 6 — Idempotent Dotfile Symlink Manager

Symlinking config files into `$HOME` has a famous trap: `ln -sf /repo/nvim ~/.config/nvim` when `~/.config/nvim` is already a symlink to a *directory* creates a nested symlink *inside* the target directory instead of replacing the link! Always pass `-n` (`--no-dereference`, i.e., `ln -sfn`).

### Setup & Backup-Safe `link` Command

Back up real files before linking, and use `ln -sfn` so re-running `link` is 100% idempotent.

::code-wrapper{language="bash"}
```bash
#!/usr/bin/env bash
set -euo pipefail
readonly REPO_DIR=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)
readonly DOTFILES=(bashrc vimrc gitconfig tmux.conf zshrc)

cmd_link() {
    for dot in "${DOTFILES[@]}"; do
        local src="$REPO_DIR/$dot" dst="$HOME/.$dot"
        [[ -e "$src" ]] || continue
        [[ -e "$dst" && ! -L "$dst" ]] && mv -- "$dst" "$dst.bak.$(date +%s)"
        ln -sfn -- "$src" "$dst"
        printf 'linked .%s -> %s\n' "$dot" "$src"
    done
}
```
::

### Drift-Aware `status` & `unlink` Commands

Check both `-L` (is it a symlink?) and `readlink` target equality so pointing at a stale repo checkout is flagged immediately.

::code-wrapper{language="bash"}
```bash
cmd_status() {
    for dot in "${DOTFILES[@]}"; do
        local src="$REPO_DIR/$dot" dst="$HOME/.$dot"
        if [[ -L "$dst" ]]; then
            [[ "$(readlink "$dst")" == "$src" ]] \
                && printf '  OK   .%s\n' "$dot" \
                || printf '  WARN .%s -> %s (wrong target)\n' "$dot" "$(readlink "$dst")"
        elif [[ -e "$dst" ]]; then printf '  FILE .%s (unmanaged file)\n' "$dot"
        else printf '  MISS .%s\n' "$dot"; fi
    done
}
cmd_unlink() {
    for dot in "${DOTFILES[@]}"; do [[ -L "$HOME/.$dot" ]] && rm -- "$HOME/.$dot"; done
}
case "${1:-status}" in link|status|unlink) "cmd_${1:-status}" ;; *) exit 2 ;; esac
```
::

---

## Project 7 — Capstone: Atomic Symlink Deployment & Rollback

Zero-downtime release scripts never overwrite live files in place (`rsync dist/ /var/www/app/`), because mid-sync HTTP requests read half-old, half-new assets. Instead, upload into an immutable timestamped directory (`releases/20261227_010000`), flip `current` atomically, verify `/health`, and auto-rollback if health probes fail.

| Stage | Operational Invariant | Why It Matters |
| :--- | :--- | :--- |
| **1. Pre-flight** | Clean `git status --porcelain`; `prod` requires `main` branch | Prevents deploying untracked local hacks to production |
| **2. Stage Release** | `rsync` to new `$REMOTE_PATH/releases/$ts` | Live traffic keeps serving old release untouched during upload |
| **3. Atomic Cutover** | `ln -sfn releases/$ts current_tmp && mv -Tf current_tmp current` | `rename(2)` swaps the symlink in a single kernel metadata operation |
| **4. Health & Rollback** | Poll `/health` with `--max-time`; re-point `current` if failing | Limits blast radius of bad builds to seconds instead of manual pages |

### Environment Config & Pre-Flight Gate

Store per-environment settings in an associative array and fail fast before building if git state or required binaries are invalid.

::code-wrapper{language="bash"}
```bash
#!/usr/bin/env bash
set -Eeuo pipefail
declare -A CFG=(
    [staging_host]="staging.example.com" [staging_path]="/var/www/staging"
    [prod_host]="prod.example.com"       [prod_path]="/var/www/prod"
)
ENV="${1:?usage: $0 <staging|prod> [--dry-run|--rollback]}"; shift
DRY_RUN=false; ROLLBACK=false
for arg in "$@"; do
    case "$arg" in --dry-run) DRY_RUN=true ;; --rollback) ROLLBACK=true ;; *) exit 2 ;; esac
done
HOST="${CFG[${ENV}_host]:?invalid env: $ENV}"; RPATH="${CFG[${ENV}_path]}"
run() { $DRY_RUN && { printf '[DRY] %s\n' "$*" >&2; return 0; }; "$@"; }
```
::

Enforce branch and clean-tree invariants before building artifacts:

::code-wrapper{language="bash"}
```bash
pre_check() {
    for bin in git ssh rsync curl; do command -v "$bin" &>/dev/null || exit 1; done
    if [[ "$ENV" == "prod" && "$(git rev-parse --abbrev-ref HEAD)" != "main" ]]; then
        printf 'FATAL: prod deploy requires main branch\n' >&2; exit 1
    fi
    if ! $DRY_RUN && [[ -n "$(git status --porcelain)" ]]; then
        printf 'FATAL: dirty working tree\n' >&2; exit 1
    fi
}
```
::

### True Atomic Symlink Cutover

❌ **Naive**: `ln -sfn "$new" "$RPATH/current"` actually executes `unlink("current")` followed by `symlink(...)`—leaving a brief microsecond window where `current` does not exist!

✅ **Pro**: Create a temporary symlink next to `current` and atomically replace `current` via `mv -Tf` (GNU coreutils `rename(2)`).

::code-wrapper{language="bash"}
```bash
deploy_release() {
    local ts rel
    ts=$(date +%Y%m%d_%H%M%S); rel="$RPATH/releases/$ts"
    run npm run build
    run ssh "$HOST" "mkdir -p '$rel'"
    run rsync -az --delete dist/ "$HOST:$rel/"
    run ssh "$HOST" "ln -sfn '$rel' '$RPATH/.current.tmp' && mv -Tf '$RPATH/.current.tmp' '$RPATH/current'"
    run ssh "$HOST" "sudo systemctl reload-or-restart 'myapp-$ENV'"
}
```
::

### Retrying Health Probe & Rollback

Do not mask SSH failures with `|| true` inside command substitutions; query sorted releases cleanly and revert `current` automatically if `/health` fails 5 consecutive probes.

::code-wrapper{language="bash"}
```bash
health_check() {
    $DRY_RUN && return 0
    for attempt in {1..5}; do
        curl -fsS --max-time 5 "https://$HOST/health" >/dev/null && return 0
        sleep 3
    done
    return 1
}
rollback() {
    local prev
    prev=$(ssh "$HOST" "find '$RPATH/releases' -mindepth 1 -maxdepth 1 -type d | sort -r | sed -n '2p'")
    [[ -n "$prev" ]] || { printf 'FATAL: no prior release found\n' >&2; exit 1; }
    run ssh "$HOST" "ln -sfn '$prev' '$RPATH/.current.tmp' && mv -Tf '$RPATH/.current.tmp' '$RPATH/current'"
    run ssh "$HOST" "sudo systemctl reload-or-restart 'myapp-$ENV'"
}
```
::

### Orchestrating `main` with Auto-Rollback & Retention

Wire the stages together so a failed health check triggers an immediate rollback, and prune releases beyond the newest 5 only after health succeeds.

::code-wrapper{language="bash"}
```bash
prune_releases() {
    run ssh "$HOST" "find '$RPATH/releases' -mindepth 1 -maxdepth 1 -type d | sort -r | tail -n +6 | xargs -r rm -rf --"
}
main() {
    pre_check
    if $ROLLBACK; then rollback; return 0; fi
    deploy_release
    if ! health_check; then
        printf 'ERROR: health check failed; rolling back!\n' >&2
        rollback; exit 1
    fi
    prune_releases
}
main
```
::

---

## Production Readiness Reference

| Guardrail | Standard Pattern | Failure Prevented |
| :--- | :--- | :--- |
| **Strict Header** | `#!/usr/bin/env bash` + `set -Eeuo pipefail` | Silent mid-pipeline failures & uninherited `ERR` traps |
| **Exit Cleanup** | `cleanup() { local rc=$?; ...; exit "$rc"; }` on `EXIT` | Leaked temp files or lost failure exit codes |
| **Option End Marker** | `rm -f -- "$file"` / `ln -sfn -- "$src" "$dst"` | Filenames starting with `-` interpreted as CLI flags |
| **NUL Streams** | `find ... -print0` + `while IFS= read -r -d '' f` | Splitting paths on spaces, tabs, or embedded newlines |
| **Atomic Writes** | Write to `mktemp` in target dir, verify, `mv -Tf` | Corrupt half-written backups or brief missing symlinks |
| **Dry-Run Gate** | `run() { $DRY_RUN && ...; "$@"; }` | Destructive typos wiping live directories on first run |

## 💡 Tips & Tricks

- **Safety**: Always pass `--` before dynamic path arguments (`rm -f -- "$old"`, `shellcheck -- "${files[@]}"`). Without `--`, a filename named `-rf` or `--help` is parsed as an option flag instead of a file path.
- **Performance**: Use `wait -n` (Project 5) instead of modulo batch barriers (`count % 4 == 0 && wait`). `wait -n` keeps all worker slots saturated even when individual file sizes vary by an order of magnitude.
- **Idiom**: Create temp files *inside the destination directory* (`mktemp "$DST/.tmp.XXXXXX"`) rather than `/tmp`. Because `/tmp` is often a separate `tmpfs` mount, `mv /tmp/foo "$DST/foo"` degrades into a slow non-atomic copy+unlink across filesystems instead of an instant atomic `rename(2)`.
- **Debug**: Prefix byte-heavy sorting pipelines with `LC_ALL=C` (Project 2). Bypassing UTF-8 collation rules accelerates `sort` and `awk` on ASCII access logs by 3–5x.
- **Portability**: Avoid piping potentially empty lists into `xargs cmd` without `-r` (`--no-run-if-empty`), as GNU `xargs` executes `cmd` once with zero arguments by default, whereas BSD/macOS `xargs` skips execution—collecting into a Bash array and checking `(( ${#arr[@]} ))` works identically everywhere.

## ⚠️ Edge Cases & Gotchas

- **Foreground `wait` blocks Bash signal traps**: In Project 4, running `"$@"` in the foreground causes Bash to defer `SIGTERM` and `SIGINT` traps until the child exits on its own—defeating container stop timeouts! Always background the child (`"$@" &`) and `wait "$child_pid"` so signals interrupt `wait` immediately.
- **`ln -sf` dereferences existing directory symlinks**: Without `-n` (`ln -sfn`), pointing a symlink at a directory when the destination is already a valid directory symlink places a new symlink *inside* the old target directory instead of updating the link itself.
- **`set -e` is disabled inside `if` conditions and `||` chains**: Calling a multi-line function inside `if deploy_release; then ...` disables `set -e` for the *entire call tree* inside `deploy_release`! Keep `deploy_release` as a standalone statement if it relies on `set -e`, and reserve `if ! health_check` for functions explicitly designed to return status codes.
- **Masking SSH failures with `|| true`**: Writing `mapfile -t rels < <(ssh "$HOST" "ls ..." || true)` swallows network timeouts and authentication failures, reporting a misleading "no previous release" error when the host was actually unreachable.
- **Background jobs inheriting loop stdin**: Any background job (`cmd &`) spawned inside a `while read` loop inherits stdin unless redirected (`</dev/null`), allowing child tools like `ssh` or `ffmpeg` to silently consume filenames meant for subsequent loop iterations.

## 🔍 Spot the Bug

This deployment helper tries to run `deploy_steps` safely and print a custom failure alert if any step inside `deploy_steps` fails:

::code-wrapper{language="bash"}
```bash
#!/usr/bin/env bash
set -Eeuo pipefail

deploy_steps() {
    npm run test          # Suppose unit tests FAIL (exit 1)!
    rsync -az dist/ prod:/var/www/app/
}

if ! deploy_steps; then
    printf 'ALERT: deploy failed!\n' >&2
    exit 1
fi
```
::

What catastrophic side effect happens when `npm run test` fails with exit code `1`?

<details>
<summary>Answer</summary>

**`rsync` still deploys the broken build to production, and if `rsync` succeeds (exit `0`), `deploy_steps` returns `0` and no alert is printed!**

In POSIX shells and Bash, testing a function inside an `if`, `while`, `!`, `&&`, or `||` condition **completely disables `set -e` (`errexit`) for the entire dynamic extent of that function call**. Because `npm run test` is no longer guarded by `set -e`, execution falls straight through to `rsync`, overwriting production, and the function returns the exit status of its *last* command (`rsync` → `0`).

**Fix**: Guard critical commands inside functions explicitly (`npm run test || return 1`), or run `deploy_steps` at the top level outside `if` and handle alerting in an `ERR` / `EXIT` trap.

</details>
