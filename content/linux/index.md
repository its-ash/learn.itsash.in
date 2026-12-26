---
name: Linux
category: Tools
icon: "ph:desktop"
order: 10
title: Learn Linux — From First Terminal to Production Kernel & SRE Mastery
description: A clear, hands-on path from your first terminal session to production Linux engineering. 19 chapters covering kernel architecture, the shell, filesystems, permissions, text pipelines, processes, users, packages, storage, networking, systemd, logging, security, performance, containers, and 3 AM incident recovery.
---

# 🐧 Learn Linux — Beginner-to-Pro Engineering Track

Linux powers almost every production server, cloud VM, Kubernetes node, and container on Earth. Learning Linux is not about memorizing hundreds of obscure command flags — it is about understanding a handful of clean, composable primitives that let you inspect, automate, secure, and rescue any machine.

## What Linux Really Is & Who You Become

At its core, **Linux** is an operating system kernel that referees hardware (CPU, RAM, disks, network cards) on behalf of isolated user programs. When you combine the Linux kernel with command-line utilities, a service manager (`systemd`), and a package manager, you get a **Linux distribution** (Ubuntu, Debian, RHEL, Arch, Alpine).

By completing this track, you move from treating Linux like a mysterious black box to thinking like a **Production Linux & SRE Engineer**:
- You can trace any command down to the exact system calls crossing into the kernel.
- You build fast, null-safe shell pipelines that slice gigabytes of logs in seconds.
- You diagnose "disk full" when `df` shows free space, unstick processes, harden services, and recover unbootable hosts calm and methodically.

## How Will I Learn This? (The Beginner-to-Pro Roadmap)

Every chapter teaches through **short, punchy 1–12 line commands**, real-world failure scenarios, and **❌ Naive → ✅ Pro** comparisons — zero giant script walls or textbook fluff.

1. **Phase I — Foundations (Chapters 01–05)**: Build the mental model of kernel vs userspace, shell redirection order, inodes, mounts, directory traversal bits, and streaming text pipelines.
2. **Phase II — System Core (Chapters 06–10)**: Master running systems — process lifecycles (`fork`/`exec`/`wait`), signals, users/SSH/sudo, package managers, disks/LVM, and IP networking.
3. **Phase III — Administration & Tuning (Chapters 11–15)**: Run production workloads — `systemd` units and timers, `journald` and `logrotate`, `sysctl` and kernel modules, firewalls/SELinux/capabilities, and CPU/memory/I/O profiling.
4. **Phase IV — Production & Recovery (Chapters 16–19)**: Understand the boot chain, build containers from namespaces and cgroups, debug live outages with `strace` and `lsof`, and test yourself against 8 hands-on projects.

**How to practice**: Spin up a disposable Linux VM, Docker container, or WSL2 instance. Run the predictions before opening the answers, intentionally trigger the edge cases, and fix what breaks.

## What Separates a Beginner from a Pro in Linux

| Dimension | Beginner Habit | Production Pro Mindset |
|---|---|---|
| **Mental Model** | Memorizes commands as magic spells | Pictures file descriptors, inodes, syscalls, and PIDs |
| **Diagnostics** | Reboots or reinstalls when an app hangs | Checks `strace`, `/proc/<pid>/fd`, `lsof +L1`, and `journalctl` |
| **Process Control** | Runs `kill -9` or `pkill -f` immediately | Previews with `pgrep -af`, sends `SIGTERM` first, understands `D` and `Z` states |
| **Files & Disks** | Checks only `df -h` and uses `chmod -R 777` | Checks `df -i` for inode exhaustion, uses `setgid`/ACLs/capabilities, tests `fstab` with `mount -a` |
| **Pipelines** | Writes fragile loops that break on spaces | Uses `set -o pipefail`, `find -exec {} +`, `sort` before `uniq`, and `LC_ALL=C` |

## Prerequisites

- Access to any Linux terminal: a cloud/local VM, Multipass on macOS, WSL2 on Windows, or bare-metal Linux.
- Zero prior systems administration experience required — we build every concept from the ground up.

## Curriculum

### Part I — Foundations

| # | Topic | Why It Matters |
|---|---|---|
| 01 | [Introduction & Architecture](/linux/01-introduction-and-architecture) | Kernel vs userspace, syscall boundary, `/proc` & `/sys`, and manual sections. |
| 02 | [The Shell & Command Line](/linux/02-shell-and-command-line) | Quoting, left-to-right file descriptor redirection, `pipefail`, exit codes, and `PATH`. |
| 03 | [Filesystem Hierarchy](/linux/03-filesystem-hierarchy) | Single-root tree, inodes vs filenames, hard links vs symlinks, mounts, and `/etc/fstab`. |
| 04 | [Files, Directories & Permissions](/linux/04-files-directories-permissions) | Directory `r` vs `x`, setuid/setgid/sticky bits, `umask`, POSIX ACLs, and file capabilities. |
| 05 | [Text Processing & Pipelines](/linux/05-text-processing) | `grep`, `sed`, `awk`, `sort`, `uniq`, `tr`, and null-safe `xargs -0` pipelines. |

### Part II — System Core

| # | Topic | Why It Matters |
|---|---|---|
| 06 | [Processes & Jobs](/linux/06-processes-and-jobs) | `fork`/`exec`/`wait`, signals, zombie & `D`-state traps, `nice`/`ionice`, and `lsof +L1`. |
| 07 | [Users, Groups & Authentication](/linux/07-users-groups-auth) | UID/GID mechanics, `/etc/shadow`, PAM, `sudoers`, SSH keys, and the `usermod -aG` trap. |
| 08 | [Package Management](/linux/08-package-management) | `apt`, `dnf`, `pacman`, `apk`, repositories, lock files, and avoiding partial upgrades. |
| 09 | [Storage & Filesystems](/linux/09-storage-and-filesystems) | Block devices, GPT partitions, LVM online resizing, RAID levels, `fsck`, and XFS vs ext4. |
| 10 | [Networking Fundamentals](/linux/10-networking-fundamentals) | `ip` addr/route, DNS resolution order, `ss -tulpn`, `curl` timing, SSH tunnels, and `rsync`. |

### Part III — Administration & Tuning

| # | Topic | Why It Matters |
|---|---|---|
| 11 | [systemd & Services](/linux/11-systemd-and-services) | Unit files, drop-in overrides, `daemon-reload`, timers, resource sandboxing, and `journalctl`. |
| 12 | [Logging & Monitoring](/linux/12-logging-and-monitoring) | Persistent `journald`, `logrotate` copytruncate vs signal, `sar`, `atop`, and `dmesg`. |
| 13 | [Kernel & Modules](/linux/13-kernel-and-modules) | Live `sysctl` tuning, `modprobe`, DKMS, `initramfs` rebuilds, and `udev` device rules. |
| 14 | [Security & Hardening](/linux/14-security-and-hardening) | SSH hardening, UFW/nftables, SELinux/AppArmor contexts, `fail2ban`, and `auditd`. |
| 15 | [Performance & Tuning](/linux/15-performance-and-tuning) | USE method, `vmstat`, `iostat`, `perf`, OOM killer scoring, swappiness, cgroups, and TCP BBR. |

### Part IV — Production & Recovery

| # | Topic | Why It Matters |
|---|---|---|
| 16 | [Boot Process & Runlevels](/linux/16-boot-process-and-runlevels) | UEFI → GRUB → initramfs → `systemd` targets, rescue mode, and emergency root recovery. |
| 17 | [Containers & Namespaces](/linux/17-containers-and-namespaces) | How containers really work: Linux namespaces, cgroups v2, OverlayFS, and rootless Podman/Docker. |
| 18 | [Troubleshooting & Recovery](/linux/18-troubleshooting-and-recovery) | Systematic 3 AM playbooks using `strace`, `lsof`, `chroot`, Magic SysRq, and filesystem repair. |
| 19 | [Exercises & Projects](/linux/19-exercises-and-projects) | 8 progressive hands-on builds from a hardened web server to an automated monitoring & backup stack. |

## Lab Setup

Install the core diagnostic toolkit on your test VM so every command in this track works out of the box.

On Debian or Ubuntu:

::code-wrapper{language="bash"}
```bash
sudo apt update && sudo apt install -y \
  htop iotop tmux tree jq strace lsof \
  iproute2 dnsutils curl rsync acl libcap2-bin
```
::

On RHEL, Rocky, AlmaLinux, or Fedora:

::code-wrapper{language="bash"}
```bash
sudo dnf install -y \
  htop iotop tmux tree jq strace lsof \
  iproute bind-utils curl rsync acl libcap
```
::
