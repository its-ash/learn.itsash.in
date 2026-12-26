---
title: "01 — Introduction & Architecture"
description: "Kernel vs userspace, syscall mechanics, FHS, virtual filesystems."
section: "Foundations"
tags: ["introduction", "architecture"]
---

# 01 — Introduction & Architecture

Every program you run on Linux — from a one-line `ls` to a high-traffic database — lives in an unprivileged sandbox called **user space** and cannot touch a single byte of RAM, disk, or network hardware on its own. Whenever software needs real hardware work done, it asks the **Linux kernel** across a strict border called a **system call (syscall)**. A pro pictures Linux as two worlds separated by that syscall boundary, with almost every kernel state exposed as plain files you can read and write.

**Practice goal** · Identify the active running kernel and trace how user commands cross into kernel space.

## Quick prediction

You just ran `sudo apt upgrade` which installed a brand-new Linux kernel package, and you immediately run:

::code-wrapper{language="bash"}
```bash
uname -r
```
::

What version does it print, and why?

<details>
<summary>Check your reasoning</summary>

It prints the **old, currently running** kernel release loaded into RAM at boot — not the newly installed kernel on disk. Installing a kernel updates files in `/boot`, which only take effect after a reboot (or `kexec`). Comparing `uname -r` against installed images in `/boot` is how SREs check whether a server still needs a reboot for a kernel security patch.

</details>

## The Five Layers of a Linux System

A "Linux machine" is really a stack of distinct layers working together from hardware up to your application:

| Layer | Privileges | Examples | Role |
|---|---|---|---|
| **Applications** | User space (Ring 3) | `nginx`, `postgres`, Python scripts | Business workloads |
| **User Utilities** | User space (Ring 3) | `bash`, `ls`, `grep`, `awk`, `systemctl` | Shells, CLI tools, daemons |
| **System Libraries** | User space (Ring 3) | `glibc` or `musl` | Wraps raw kernel syscalls into C functions (`open()`, `malloc()`) |
| **Linux Kernel** | Kernel space (Ring 0) | Process scheduler, VFS, TCP/IP stack, drivers | Full hardware control and memory isolation |
| **Hardware** | Physical / VM | CPU cores, RAM, NVMe disks, NICs | Executes instructions and stores bits |

## Kernel vs Userspace — The Syscall Boundary

When you run `ls /etc`, `ls` does not read the disk directly. It calls `glibc` wrappers that execute CPU `syscall` instructions (`openat`, `getdents64`, `write`, `close`), briefly switching the CPU into privileged kernel mode.

You can watch every syscall any program makes in real time with `strace`:

::code-wrapper{language="bash"}
```bash
strace -c -e trace=openat,getdents64,statx,close ls /etc >/dev/null
```
::

`strace -c` prints a summary table of call counts and time spent inside the kernel:

::code-wrapper{language="shell"}
```shell
% time     seconds  usecs/call     calls    errors syscall
------ ----------- ----------- --------- --------- ----------------
  0.00    0.000000           0        10           openat
  0.00    0.000000           0         7           getdents64
  0.00    0.000000           0        31           close
------ ----------- ----------- --------- --------- ----------------
100.00    0.000000           0        62           total
```
::

### ❌ Naive vs ✅ Pro: Syscall Overhead in Loops

Crossing the user–kernel boundary has a measurable CPU cost. Reading a million-line file one byte or line at a time in pure shell forces millions of syscalls.

❌ **Naive**: Shell `read` loop (re-enters the kernel per line; ~10s for 1M lines):

::code-wrapper{language="bash"}
```bash
while IFS= read -r line; do
  printf '%s\n' "$line"
done < bigfile.txt > /dev/null
```
::

✅ **Pro**: Buffered userspace tools read 64 KB+ chunks per syscall (~0.05s for 1M lines):

::code-wrapper{language="bash"}
```bash
awk '{ print }' bigfile.txt > /dev/null
```
::

## Linux Distributions (Distros)

A **distribution** packages the Linux kernel together with a C library (`glibc` or `musl`), an init system (usually `systemd`), and a package manager:

| Family | Common Distros | Package Manager | Typical Use Case |
|---|---|---|---|
| **Debian** | Debian, Ubuntu LTS | `apt` / `dpkg` | Cloud servers, developer workstations, AI/ML hosts |
| **Red Hat** | RHEL, Rocky, AlmaLinux, Fedora | `dnf` / `rpm` | Enterprise data centers, regulated environments |
| **Arch** | Arch Linux, EndeavourOS | `pacman` | Rolling-release workstations, deep DIY learning |
| **Alpine** | Alpine Linux | `apk` | Ultra-small 5 MB containers (uses `musl` + BusyBox, no `systemd`) |

### Inspecting Any Unknown Host Portably

When you SSH into an unfamiliar server, `/etc/os-release` is guaranteed by standard across modern distros (unlike `lsb_release`, which is often missing):

::code-wrapper{language="bash"}
```bash
. /etc/os-release
printf 'Distro: %s | Kernel: %s | Arch: %s\n' "$PRETTY_NAME" "$(uname -r)" "$(uname -m)"
ps -p $$ -o comm=   # Actual running shell (unlike $SHELL, which only shows login shell)
```
::

On modern "merged-`/usr`" distros, `/bin`, `/sbin`, and `/lib` are symlinks to `/usr/bin`, `/usr/sbin`, and `/usr/lib`. Because minimal distros like Alpine place `bash` in `/usr/bin/bash` (or omit it), write portable script shebangs with `#!/usr/bin/env bash` instead of hardcoding `/bin/bash`.

## Terminal, Shell, Console, and TTY

Newcomers often use these words interchangeably, but in production scripts the distinction matters:
- **Terminal emulator**: The graphical app drawing text (Alacritty, kitty, GNOME Terminal).
- **TTY / PTS**: The kernel character device connecting input/output (`/dev/tty1` for a physical console, `/dev/pts/0` for an SSH or GUI pseudoterminal).
- **Shell**: The command interpreter process (`bash`, `zsh`, `sh`) reading from that TTY.

Scripts check file descriptor `1` (`stdout`) with `[ -t 1 ]` to disable ANSI colors automatically when output is piped or redirected to a log file:

::code-wrapper{language="bash"}
```bash
if [ -t 1 ]; then
  printf 'Interactive TTY: %s\n' "$(tty)"
else
  printf 'Piped or redirected to a file\n'
fi
```
::

## "Everything Is a File" & Virtual Filesystems

In Linux, regular files, directories, hard drives (`/dev/nvme0n1`), null sinks (`/dev/null`), network sockets, and live kernel settings all use the exact same `open`/`read`/`write`/`close` interface. The first character of `ls -l` tells you what kind of object you are looking at:

| `ls -l` Prefix | Object Type | Example |
|---|---|---|
| `-` | Regular file | `/etc/passwd` |
| `d` | Directory | `/var/log` |
| `l` | Symbolic link | `/bin -> usr/bin` |
| `c` | Character device (byte stream) | `/dev/null`, `/dev/pts/0` |
| `b` | Block device (buffered disk) | `/dev/sda`, `/dev/nvme0n1` |
| `p` / `s` | Named pipe (FIFO) / Unix socket | `/run/systemd/private` |

`/proc` and `/sys` are **virtual filesystems**: they take zero bytes on disk. When you read `/proc/cpuinfo`, the kernel generates text in RAM on the fly; when you write to `/proc/sys/...`, you mutate live kernel memory immediately:

::code-wrapper{language="bash"}
```bash
head -n 5 /proc/cpuinfo                        # Generated live from kernel RAM
sudo sysctl -w net.ipv4.ip_forward=1           # Writes to /proc/sys/net/ipv4/ip_forward
printf 'net.ipv4.ip_forward = 1\n' | sudo tee /etc/sysctl.d/99-forward.conf
```
::

## Navigating the Built-In Manual (`man`)

Linux ships its own authoritative documentation split into numbered sections so commands, syscalls, and config files with the same name never collide:

| Section | Topic | Example Lookup |
|---|---|---|
| `1` | User commands | `man 1 passwd` (the password-change CLI) |
| `2` | Kernel system calls | `man 2 open` (the `open()` syscall) |
| `3` | C library functions | `man 3 printf` (`glibc` function) |
| `5` | Config file formats | `man 5 passwd` (`/etc/passwd` file syntax) |
| `8` | Sysadmin / root commands | `man 8 mount` |

Search across every manual summary by keyword when you forget a command name:

::code-wrapper{language="bash"}
```bash
man -k 'socket' | head -n 5    # Equivalent to: apropos socket
man 5 fstab                    # Open section 5 (file format), not section 8
```
::

## 💡 Tips & Tricks

- **Portability**: Read `/etc/os-release` instead of running `lsb_release -a` — `/etc/os-release` exists on virtually every modern Linux distro and container base image.
- **Idiom**: Check whether a tool exists with `command -v jq >/dev/null 2>&1`, never `which jq`. `command -v` is a fast POSIX shell builtin that understands builtins and functions, while `which` is an external binary missing in minimal containers.
- **Operations**: Run `hostnamectl` on `systemd` servers for an instant one-screen summary of OS release, kernel version, CPU architecture, virtualization hypervisor, and chassis type.
- **Performance**: Prefix slow commands with `strace -c` during debugging to see whether time is disappearing into thousands of `statx` or `openat` syscalls.

## ⚠️ Edge Cases & Gotchas

- **Operations**: `/proc`, `/sys`, `/dev`, and `/run` exist purely in kernel RAM — never run backup tools against `/` without excluding them (`--exclude=/proc --exclude=/sys --exclude=/dev --exclude=/run`), or `tar` will archive virtual garbage and stall on device nodes.
- **Portability**: Precompiled Linux binaries built for `glibc` (Ubuntu/RHEL) fail on Alpine Linux with a misleading `No such file or directory` error because the dynamic linker `/lib64/ld-linux-x86-64.so.2` does not exist on `musl` systems. Inspect binary interpreter paths with `file ./mybin` or `ldd ./mybin`.
- **Safety**: `/tmp` is wiped on reboot (and periodically cleaned by `systemd-tmpfiles`), whereas `/var/tmp` persists across reboots. Never store long-lived artifacts in `/tmp`.
- **Debug**: `$SHELL` holds your default *login* shell from `/etc/passwd`, not the shell currently executing your commands. Check the active shell process with `ps -p $$ -o comm=`.
- **Safety**: `/dev/null` is a character device sink — redirecting into it (`> /dev/null`) safely discards stdout, and copying from it (`cp /dev/null app.log` or `: > app.log`) truncates a live log file to 0 bytes in place. Never `rm /dev/null` as root!

## 🧠 Quick Quiz

You want to look up the syntax rules for `/etc/crontab`, so you run `man crontab` — but the manual only shows command-line flags like `-e` and `-l`. Why did that happen, and what exact command opens the file-format manual?

<details>
<summary>Answer</summary>

When a name exists in multiple manual sections, `man` opens the **lowest-numbered section** first. Section `1` covers executable user commands (`crontab(1)`), while section `5` covers configuration file formats (`crontab(5)`).

Pass the section number explicitly before the topic name:

::code-wrapper{language="bash"}
```bash
man 5 crontab
```
::

You can list every section a topic appears in with `whatis crontab` or `man -f crontab`.

</details>
