---
title: "06 — Processes & Jobs"
description: "fork/exec/wait, signals, D-state, zombies, `nice`/`ionice`."
section: "Intermediate"
tags: ["processes", "jobs"]
---

# 06 — Processes & Jobs

Every running program on Linux is a **process** tracked by the kernel with a unique Process ID (**PID**), its own virtual memory map, open file descriptors, credentials, and a parent PID (**PPID**). Under the hood, Linux creates almost every process by cloning an existing parent (`fork`/`clone`), replacing its memory image with a new binary (`execve`), and requiring the parent to collect its exit status (`wait4`) when it dies. Understanding that four-step lifecycle is what lets an SRE explain why a **zombie (`Z`)** cannot be killed, why an **uninterruptible I/O (`D`)** process ignores `kill -9`, and why deleting a 50 GB log file sometimes frees zero bytes on disk.

**Practice goal** · Inspect process trees, send graceful signals, tame CPU/I/O priority, and reclaim leaked open files.

## Quick prediction

In Bash, what does this command output — do the two numbers match or differ?

::code-wrapper{language="bash"}
```bash
printf '$$=%s | BASHPID=%s\n' "$$" "$(echo $$; echo $BASHPID)"
```
::

<details>
<summary>Check your reasoning</summary>

Inside `$(...)`, `echo $$` prints the **same** PID as the outer shell, while `echo $BASHPID` prints a **new, higher PID**! By POSIX rule, `$$` always expands to the PID of the *original top-level shell* even inside subshells (`(...)` or `$(...)`), whereas `$BASHPID` reports the actual forked subshell process ID.

</details>

## The Process Lifecycle: `clone` → `execve` → `exit` → `wait4`

Every time you run an external command in a shell, four kernel transitions occur:
1. **`clone()` (historically `fork()`)**: The parent duplicates itself into a child process inheriting open file descriptors, `cwd`, and exported environment variables.
2. **`execve()`**: The child replaces its memory with the target program binary (e.g., `/usr/bin/ls`), resetting memory while keeping open file descriptors (which is how shell redirections like `> out.log` survive into `ls`!).
3. **`exit_group()`**: The child finishes and releases all RAM and file descriptors, leaving only a tiny exit-code entry in the kernel process table (**state `Z`, Zombie**).
4. **`wait4()`**: The parent reads that exit code, **reaping** the zombie entry from the process table.

Watch all three syscalls happen live in 1 line:

::code-wrapper{language="bash"}
```bash
strace -f -e trace=clone,execve,wait4 bash -c '/bin/true'
```
::

### Orphans vs Zombies

- **Orphan**: Its parent exited *before* the child finished. The kernel immediately reparents orphans to **PID 1 (`systemd`)** (or a container init), which automatically calls `wait()` when they finish — completely harmless.
- **Zombie (`Z` / `<defunct>`)**: The child **is already dead** and uses zero RAM/CPU, but its **still-running parent** has a bug and hasn't called `wait()`. You cannot `kill -9` a zombie (it's already dead!); to clear stuck zombies, send `SIGCHLD` to — or restart — the **parent (`PPID`)**:

::code-wrapper{language="bash"}
```bash
ps -eo pid,ppid,stat,comm | awk '$3 ~ /^Z/'   # List zombie PIDs alongside their buggy PPID
```
::

## Inspecting Live Processes & Kernel States

Skip noisy `ps aux | grep` pipelines and query specific columns or process trees directly:

::code-wrapper{language="bash"}
```bash
ps -ef --forest | head -n 15                          # ASCII parent → child hierarchy
ps -eo pid,ppid,stat,%cpu,%mem,rss,comm --sort=-rss | head -n 10  # Top 10 RAM consumers (RSS in KB)
pgrep -af nginx                                       # Safe PID + full cmdline lookup (no self-match!)
```
::

Pay close attention to **RSS** (actual physical RAM pages resident right now, in KB) vs **VSZ** (virtual address space reserved, often huge and mostly unallocated), and the **`STAT`** column:

| `STAT` | State Name | Can `kill -9` Stop It? | Production Meaning |
|---|---|---|---|
| `R` | Running / Runnable | Yes | Actively on a CPU core or waiting in the CPU run queue |
| `S` | Interruptible sleep | Yes | Idle waiting for network packet, timer, or user input (normal for 99% of daemons) |
| `D` | **Uninterruptible sleep** | **NO!** | Inside a kernel I/O call (hung NFS share, dying NVMe drive). Signals queue until kernel I/O returns! |
| `T` | Stopped / Traced | Yes (`SIGCONT` / `SIGKILL`) | Paused by `Ctrl+Z` (`SIGTSTP`), `SIGSTOP`, or `strace`/`gdb` |
| `Z` | **Zombie (defunct)** | **NO!** (already dead) | Waiting for `PPID` to call `wait()` |

When processes get stuck in **`D` state**, load average spikes even with 0% CPU utilization. Check what kernel function a `D`-state process is blocked inside by reading `/proc/<pid>/wchan` or `/proc/<pid>/stack`:

::code-wrapper{language="bash"}
```bash
ps -eo pid,stat,wchan:24,comm | awk '$2 ~ /D/'
```
::

## Signals: Graceful Shutdown vs Force Kill

Signals are asynchronous notifications delivered to a process by the kernel:

| Signal | Num | Catchable? | Standard Production Meaning |
|---|---|---|---|
| `SIGHUP` | `1` | Yes | Terminal closed — or for daemons (`nginx`, `sshd`), **reload config gracefully** |
| `SIGINT` | `2` | Yes | Interactive `Ctrl+C` interrupt |
| `SIGKILL` | `9` | **No** | Immediate kernel termination — zero cleanup, zero buffer flush, risks corrupt state |
| `SIGTERM` | `15` | Yes | Default `kill <pid>` — polite shutdown request (drain requests, flush DB WAL, remove locks) |
| `SIGSTOP` / `SIGCONT` | `19` / `18` | No / Yes | Freeze and unfreeze a process in place (`Ctrl+Z` sends catchable `SIGTSTP` `20`) |

### ❌ Naive vs ✅ Pro: Stopping a Misbehaving Service

❌ **Naive**: Reflexively running `kill -9` prevents databases and workers from rolling back in-flight transactions or closing sockets cleanly.

✅ **Pro**: Send `SIGTERM` (`15`), poll liveness with `kill -0` (which sends **no signal** and simply checks whether the PID still exists), and escalate to `SIGKILL` only after a timeout:

::code-wrapper{language="bash"}
```bash
kill -TERM "$pid"
for _ in 1 2 3 4 5; do
  kill -0 "$pid" 2>/dev/null || break
  sleep 1
done
kill -0 "$pid" 2>/dev/null && kill -KILL "$pid"
```
::

## Interactive Job Control & Surviving SSH Disconnects

When your SSH session drops, the kernel sends `SIGHUP` to your shell, which forwards `SIGHUP` to active jobs. For long-running ad-hoc migrations or backups, run inside **`tmux`** so you can detach (`Ctrl+B`, then `D`) and reattach later (`tmux attach`), or detach a background job cleanly:

::code-wrapper{language="bash"}
```bash
tmux new -s migration                         # Best practice: persistent terminal multiplexer
nohup ./backfill.sh > backfill.log 2>&1 &     # Alternative: ignore SIGHUP and detach descriptors
```
::

## CPU & Disk I/O Priority (`nice` and `ionice`)

A heavy `tar` backup or `find` scan can starve production web traffic — not just on CPU, but on disk I/O queues! Lower **both** CPU scheduling priority (`nice -n 19`, range `-20` highest to `19` lowest) and block I/O class (`ionice -c3` = idle disk class):

::code-wrapper{language="bash"}
```bash
nice -n 19 ionice -c 3 tar -czf /backups/var.tgz /var/lib/app
sudo renice -n 10 -p "$running_pid"           # Adjust nice value of an already-running PID
```
::

## `lsof +L1` — The Classic Deleted-Log Disk Full Outage

Remember Chapter 03: a file's disk blocks are only freed when **both** its directory link count **AND** its open file-descriptor count reach `0`! If someone runs `rm /var/log/app/huge.log` while `app` still holds file descriptor `9` open for writing, the filename vanishes from `ls` and `du`, yet `df -h` stays 100% full!

Find every deleted file still held open by a live process:

::code-wrapper{language="bash"}
```bash
sudo lsof +L1    # Lists open files whose hard-link count (NLINK) is < 1 (deleted!)
```
::

Reclaim space immediately either by telling the daemon to reopen logs (`systemctl reload nginx`), restarting it, or — if you cannot restart the process right now — truncating its open `/proc/<pid>/fd/<num>` descriptor in place:

::code-wrapper{language="bash"}
```bash
: | sudo tee "/proc/$pid/fd/$fd_num"          # Truncates the open deleted inode to 0 bytes live!
```
::

## 💡 Tips & Tricks

- **Idiom**: Always preview pattern matches with `pgrep -af <pattern>` before running `pkill`. For exact binary-name matching (up to 15 chars of `/proc/<pid>/comm`), use `-x` (`pgrep -x python3`).
- **Debug**: Inspect everything a mysterious process is doing via `/proc/$pid/`: `readlink -f /proc/$pid/cwd` (working directory), `cat /proc/$pid/limits` (active `ulimit` caps like `Max open files`), and `ls -l /proc/$pid/fd` (open files and sockets).
- **Operations**: When a service crashes with `"Too many open files"`, check its live limit in `/proc/$pid/limits` (`Max open files` defaults to `1024` in many contexts) and raise `LimitNOFILE=65536` in its `systemd` unit file.
- **Performance**: In `ps aux`, `%CPU` is the process's **lifetime average** (`CPU_time / wall_uptime`), which hides a sudden 100% CPU spike on a week-old daemon! Use `htop`, `top`, or `pidstat 1` to measure real-time per-second CPU burn.

## ⚠️ Edge Cases & Gotchas

- **Safety**: `pkill -f python` matches against the **entire command line** of every process you own — which kills `vim deploy_python.md`, `tail -f python-app.log`, and monitoring scripts containing the word `"python"`! Always prefer `systemctl stop <unit>`, exact `pkill -x`, or `pgrep -af` verification first.
- **Operations**: `kill -9` on a **`D`-state** process does nothing immediately — the `SIGKILL` sits pending until the kernel driver finishes or times out its I/O call. Fix the underlying hung NFS mount (`umount -l`) or failing storage controller; otherwise only a reboot clears stuck `D`-state threads.
- **Operations**: Inside a Docker/Kubernetes container, your entrypoint script runs as **PID 1**! If PID 1 is a naive shell/Node/Python script that spawns child workers and doesn't reap orphaned grandchildren, zombies (`Z`) accumulate until the container hits `pids.max` and fails to fork. Always pass `--init` (`tini`) or let a real init reap orphans.
- **Performance**: `nice -n 19` only lowers **CPU** time-slice weight — a `nice -n 19` job doing heavy random disk writes can still saturate NVMe/EBS IOPS unless paired with `ionice -c 3` or cgroup v2 `io.weight` / `io.max` limits.

## 🔍 Spot the Bug

Disk alerts fire at 100% full on `/var/log`. An on-call developer logs in and runs:

::code-wrapper{language="bash"}
```bash
sudo rm -f /var/log/myservice/app.log
sudo touch /var/log/myservice/app.log
```
::

Yet `df -h /var/log` still shows **100% full**, and the new `/var/log/myservice/app.log` stays at **0 bytes** even though `myservice` is actively handling traffic! Explain both symptoms and give the safe zero-downtime fix.

<details>
<summary>Answer</summary>

1. **Why disk stays 100% full**: `myservice` still holds an open file descriptor pointing to the **old inode** of `app.log`. `rm` only removed the directory name entry; the kernel cannot free the 40 GB of data blocks while any process keeps that inode open (`sudo lsof +L1` confirms `app.log (deleted)`).
2. **Why the new `app.log` stays 0 bytes**: `touch` created a **brand-new inode**, while `myservice` continues writing every new log line into its open FD attached to the *deleted* old inode!

**Zero-downtime fix next time** — truncate the existing inode **in place** without deleting it (or send the daemon's log-reopen signal like `USR1`/`HUP`):

::code-wrapper{language="bash"}
```bash
sudo truncate -s 0 /var/log/myservice/app.log
```
::

And since `rm` was already run, check `sudo lsof +L1` to find the PID and FD (e.g., `/proc/4321/fd/7`), truncate `: | sudo tee /proc/4321/fd/7` to free disk space immediately, and reload/restart `myservice` so it opens the new file!

</details>
