---
title: "18 — Troubleshooting & Recovery"
description: "`strace`, `lsof`, REISUB, chroot, boot recovery, `fsck`."
section: "Advanced"
tags: ["troubleshooting", "recovery"]
---

# 18 — Troubleshooting & Recovery

At 3 AM during a production outage, amateurs immediately reboot the server—wiping volatile `/proc` state, socket tables, and `dmesg` clues—only for the exact same failure to recur ten minutes later (or worse, fail to boot at all). Senior SREs work systematically from observable kernel evidence: checking failed units, journal error streams, open file descriptors, and live syscalls before mutating a single file. Under the hood, every mysterious Linux error ("disk full" with empty folders, "permission denied" on `0755` files, silent hangs) leaves an exact fingerprint in file descriptors, inode link counts, or syscall return codes (`ENOENT`, `EACCES`, `ENOSPC`).

**Practice goal** · Diagnose disk, permission, network, and syscall mysteries from live kernel state and recover unbootable filesystems safely.

## Quick prediction

What happens here, and why?

::code-wrapper{language="bash"}
```bash
df -h /var/log && sudo du -sh /var/log
```
::

<details>
<summary>Check your reasoning</summary>

`df` reads the filesystem superblock's allocated block count (`99% full`), whereas `du` walks directory entries (`only 400 MB`). They disagree whenever a process still holds an **open file descriptor** to a huge deleted file (`rm /var/log/app.log` unlinks the directory name, but the kernel cannot free disk blocks until the last FD closes!).

</details>

## The 60-Second Incident Triage

Resist the urge to reboot. Capture volatile evidence first with a fast health sweep:

::code-wrapper{language="bash"}
```bash
systemctl --failed                   # any crashed systemd units?
journalctl -b -p err -n 30           # top errors from current boot (-b -1 for prior boot)
dmesg -T --level=err,crit,alert      # hardware, ext4/xfs, or OOM kernel errors
df -h && df -i                       # block space AND inode exhaustion!
ss -tulpn                            # what is actually listening on sockets?
```
::

## Classic Production Mysteries & Exact Fixes

### 1. `No space left on device` (Even When `df -h` or `du` Looks Fine!)

Three distinct mechanisms trigger `ENOSPC`:
1. **Block exhaustion**: Normal large files (`sudo du -xhd1 /var | sort -hr`).
2. **Inode exhaustion**: Millions of tiny session/cache files consume 100% of `IFree` (`df -i`) while gigabytes of block space remain free.
3. **Unlinked open files**: Someone ran `rm huge.log` instead of rotating/truncating while the daemon still had FD `9` open.

**❌ Naive**: Restarting random daemons or rebooting the box when `df` and `du` disagree.

**✅ Pro**: Find open files with zero directory links (`+L1`) via `lsof`, then either reload the daemon or zero the file in-place through `/proc/<pid>/fd/<n>` with zero downtime!

::code-wrapper{language="bash"}
```bash
sudo lsof +L1 /var/log               # lists open files with NLINK == 0 (deleted)
# Zero the open file descriptor live without killing the daemon:
sudo truncate -s 0 /proc/1234/fd/9
```
::

### 2. `Permission denied` When `ls -l` Looks Right

Unix file access checks **five** independent gates, not just the file's own `rwx` bits. Check every gate in order:

::code-wrapper{language="bash"}
```bash
namei -l /srv/app/config/secret.env  # checks execute (+x) traversal on EVERY parent dir!
getfacl /srv/app/config/secret.env   # hidden POSIX ACL mask restricting group perms?
ls -Z /srv/app/config/secret.env     # wrong SELinux type context? (check ausearch -m AVC)
lsattr /srv/app/config/secret.env    # immutable (+i) flag blocking even root writes?
```
::

### 3. DNS vs Network Reachability

Separate routing failures, firewall drops, NSS `/etc/hosts` overrides, and upstream DNS failures cleanly:

| Symptom | Meaning | Diagnostic Command |
|---|---|---|
| `ping 1.1.1.1` fails | IP routing / gateway / NIC down | `ip route`, `ip addr` |
| `dig @1.1.1.1 example.com` works, `getent hosts` fails | Broken `/etc/resolv.conf` or `systemd-resolved` | `resolvectl status`, `cat /etc/resolv.conf` |
| `Connection refused` (`ECONNREFUSED`) | Host reachable, RST returned (nothing listening or `REJECT`) | `ss -tlnp` on target |
| `Connection timed out` (`ETIMEDOUT`) | Packets silently dropped (`DROP` firewall or dead route) | `sudo tcpdump -ni any port 443` |

## X-Ray Vision: `strace`, `lsof` & `tcpdump`

When an opaque binary exits with a vague `"Failed to initialize"` message and zero helpful logs, `strace` intercepts the exact kernel syscalls and return codes:

::code-wrapper{language="bash"}
```bash
# Spot the exact missing config file or denied socket in seconds:
strace -f -e trace=file,network ./myapp 2>&1 | grep -E "ENOENT|EACCES|ECONNREFUSED"
# Summarize syscall latency/counts on a live stuck PID (detach safely with Ctrl+C):
sudo strace -c -p 1234
```
::

Inspect open sockets/files with `lsof` and verify wire-level traffic with `tcpdump`:

::code-wrapper{language="bash"}
```bash
sudo lsof -iTCP:8080 -sTCP:LISTEN    # which PID owns port 8080?
sudo tcpdump -ni eth0 'tcp port 443 and (tcp-syn|tcp-rst) != 0' -c 20
```
::

## Filesystem Repair (`fsck`), Live USB `chroot` & Magic SysRq

When `ext4` detects disk controller errors, it remounts `/` **read-only** (`errors=remount-ro`) to halt further corruption. **Never** run `fsck -y` on a writable mounted filesystem—repair from unmounted rescue media!

To repair a broken bootloader, `initramfs`, or package state from a Live USB, mount the installed root volume, bind virtual kernel filesystems, and `chroot` inside:

::code-wrapper{language="bash"}
```bash
sudo vgchange -ay                                 # activate LVM volumes (if used)
sudo mount /dev/nvme0n1p2 /mnt
sudo mount /dev/nvme0n1p1 /mnt/boot/efi           # mount EFI partition if UEFI
for d in dev dev/pts proc sys run; do sudo mount --bind "/$d" "/mnt/$d"; done
sudo chroot /mnt /bin/bash
```
::

When a host is completely locked up (SSH dead, console unresponsive) and `kernel.sysrq = 1` is enabled, use the kernel's interrupt-level **Magic SysRq (`REISUB`)** sequence (`Alt+SysRq+<key>`, pausing a few seconds after `e` and `s`) instead of yanking power:

| Key | Action | Why Order Matters |
|---|---|---|
| **R** (`unRaw`) | Reclaim keyboard from X11/Wayland | Lets console receive subsequent keys |
| **E** (`tErm`) | Send `SIGTERM` to all processes except PID 1 | Graceful DB/app flush |
| **I** (`kIll`) | Send `SIGKILL` to stubborn survivors | Clears hung processes |
| **S** (`Sync`) | Flush dirty page cache buffers to disk | Prevents filesystem data loss |
| **U** (`Unmount`) | Remount all filesystems read-only | Marks superblocks clean |
| **B** (`reBoot`) | Immediate hardware reset | Safe only *after* `S` and `U`! |

Over a serial/out-of-band root shell when normal `reboot` hangs on D-state mounts, trigger the safe subset via `/proc/sysrq-trigger`:

::code-wrapper{language="bash"}
```bash
echo s | sudo tee /proc/sysrq-trigger
echo u | sudo tee /proc/sysrq-trigger
echo b | sudo tee /proc/sysrq-trigger
```
::

## 💡 Tips & Tricks

- **Debug**: Run `namei -l /full/path/to/file` first on every `Permission denied` mystery — 80% of the time a parent directory (`0700` on `/home/alice`) is missing traversal `+x` for the service user (`www-data`).
- **Safety**: Truncate active growing logs with `truncate -s 0 app.log` (or `: > app.log`), never `rm app.log` — `rm` orphans the inode while the daemon keeps writing to disk invisibly.
- **Performance**: Avoid attaching raw `strace -p` to high-throughput production databases/proxies without `-c` or narrow `-e` filters — `ptrace` pauses the target thread twice *per syscall*, which can slash throughput by 10–50x!
- **Operations**: Cap `systemd-journald` disk usage (`SystemMaxUse=500M` in `/etc/systemd/journald.conf`) or vacuum immediately during disk emergencies via `sudo journalctl --vacuum-size=200M`.
- **Portability**: Query SSH auth failures via `sudo journalctl -u ssh -u sshd` instead of hardcoding `/var/log/auth.log` (Debian/Ubuntu) vs `/var/log/secure` (RHEL/Rocky).

## ⚠️ Edge Cases & Gotchas

- **`fsck` on Mounted Read-Write Disks Corrupts Data**: Running `fsck` while the kernel page cache still holds dirty mounted metadata causes superblock split-brain and severe filesystem corruption; unmount first!
- **Inode Exhaustion (`ENOSPC` at 40% Disk Usage)**: `df -h` can show `50 GB free` while every write fails with `No space left on device` because `df -i` is at `100% IUse%` (e.g., `/var/spool` or PHP/Node cache small-file storms).
- **Mount Hiding Existing Data**: Mounting a new disk over a non-empty `/var/lib/docker` hides the underlying files from `ls` and `du`, yet those hidden blocks still consume `/` space in `df`! Check hidden mounts with `sudo mount --bind / /mnt && sudo du -sh /mnt/var/*`.
- **Blindly Deleting Package Locks**: `sudo rm /var/lib/dpkg/lock-frontend` while unattended-upgrades is actively running corrupts `/var/lib/dpkg/status`; always check `sudo fuser /var/lib/dpkg/lock-frontend` first!
- **Immutable Files Defeat `root`**: A file marked `chattr +i` rejects `rm` and `chmod` even from UID `0` with `Operation not permitted`; inspect with `lsattr` and clear via `sudo chattr -i`.

## 🔍 Spot the Flaw

Disk usage on `/` hits `98%`, threatening to crash PostgreSQL. A junior admin finds a `42 GB` unrotated `/var/log/custom-worker.log`, runs `rm` on it, checks `ls`, and celebrates—until PostgreSQL crashes with `No space left on device` two minutes later:

::code-wrapper{language="bash"}
```bash
sudo rm /var/log/custom-worker.log
ls -lh /var/log/custom-worker.log   # ls: cannot access: No such file or directory
df -h /                             # Use% is STILL 98%!
```
::

Why did `sudo rm` reclaim zero bytes of disk space, and how do you reclaim the `42 GB` immediately without restarting `custom-worker`?

<details>
<summary>Answer</summary>

`rm` is just an `unlink()` syscall: it deletes the filename entry from `/var/log`, decrementing the inode's link count (`NLINK`) to `0`. Because `custom-worker` still holds an open write file descriptor to that inode, the kernel keeps all `42 GB` of blocks allocated on disk until the FD closes!

Find the PID and FD number with `lsof +L1`, then truncate the open file descriptor to `0` bytes through `/proc` without restarting the worker:

::code-wrapper{language="bash"}
```bash
sudo lsof +L1 /var/log                  # e.g., PID 2841, FD 4w
sudo truncate -s 0 /proc/2841/fd/4      # frees all 42 GB instantly!
df -h /
```
::

</details>
