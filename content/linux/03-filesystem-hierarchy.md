---
title: "03 — Filesystem Hierarchy"
description: "`/proc`/`/sys`, inodes, mounts, `fstab`, hard links vs symlinks."
section: "Foundations"
tags: ["filesystem", "hierarchy"]
---

# 03 — Filesystem Hierarchy

Unlike Windows with separate `C:` and `D:` drive letters, Linux stitches every local disk, NVMe partition, RAM disk, and network share into **one unified directory tree** rooted at `/`. Beneath those directory names, filesystems don't actually care about filenames — a filename is just a human-friendly pointer inside a directory table mapping to a numbered **inode** holding the file's real metadata and data blocks. Once you picture mounts and inodes separately from paths, mysteries like "No space left on device with 40 GB free" and disappearing files after mounting become crystal clear.

**Practice goal** · Inspect canonical paths, inode link counts, and mount tables safely without breaking boot.

## Quick prediction

On a modern Ubuntu, Debian, or Fedora host, what does this command output, and why does it matter when auditing binaries?

::code-wrapper{language="bash"}
```bash
readlink -f /bin/ls
```
::

<details>
<summary>Check your reasoning</summary>

It prints `/usr/bin/ls`. Modern distributions implement **merged-`/usr`**, making `/bin`, `/sbin`, and `/lib` top-level symlinks into `/usr/bin`, `/usr/sbin`, and `/usr/lib`. `readlink -f` resolves every symlink in a path so you always know the single canonical file on disk.

</details>

## The Unified Root Tree (FHS)

The Filesystem Hierarchy Standard (FHS) assigns a predictable job to each top-level directory under `/`:

| Directory | Lifecycle & Mutability | What Lives Here |
|---|---|---|
| `/usr` (`/bin`, `/sbin`, `/lib`) | Read-only during normal operation | OS packages, binaries, shared libraries, man pages (`/usr/local` for custom installs) |
| `/etc` | Static text configs | System-wide configuration (`fstab`, `ssh/sshd_config`, `systemd/system`) |
| `/var` | Persistent variable data | Logs (`/var/log`), databases/Docker (`/var/lib`), caches, spools |
| `/home` & `/root` | Persistent user data | Regular user homes (`/home/alice`) and root's separate home (`/root`, available even if `/home` fails to mount) |
| `/run` & `/tmp` | Volatile (`tmpfs` / cleared on boot) | Runtime PID files & Unix sockets (`/run`); scratch files (`/tmp`) |
| `/proc`, `/sys`, `/dev` | Kernel virtual filesystems (RAM) | Process/kernel state (`/proc`), hardware topology (`/sys`), device nodes (`/dev`) |
| `/boot`, `/opt`, `/mnt` | Boot & add-on paths | Kernel/initramfs (`/boot`), self-contained vendor apps (`/opt`), temporary manual mounts (`/mnt`) |

## `/proc` — Live Process & Kernel Inspection

Every running process gets a live directory at `/proc/<pid>/` generated on the fly by the kernel. Even on a minimal distroless container without `ps` or `lsof`, you can inspect any PID directly:

::code-wrapper{language="bash"}
```bash
tr '\0' ' ' < /proc/1/cmdline; echo    # Null-delimited argv of PID 1
readlink -f /proc/1/exe                # Exact binary executing right now
ls -l /proc/$$/fd                      # Every open file descriptor of current shell
grep -E '^(Name|State|VmRSS):' /proc/$$/status
```
::

## Inodes — How Files Actually Live on Disk

A file is split into two distinct structures:
1. **Directory entry (dentry)**: A row inside the parent directory mapping `"report.txt" → inode 142891`.
2. **Inode (index node)**: Stored in the filesystem's inode table; holds file type, permissions, owner UID/GID, size, timestamps (`mtime`, `ctime`, `atime`), **hard-link count**, and pointers to the actual data blocks. Notably, **an inode does not store its own filename!**

Inspect any file's inode and your filesystem's total inode pool:

::code-wrapper{language="bash"}
```bash
stat /etc/passwd         # Shows Inode number, Links count, UID/GID, and timestamps
df -h / && df -i /       # Compare free disk blocks (-h) vs free inodes (-i)
```
::

### Diagnosing Inode Exhaustion

Most `ext4` filesystems allocate a fixed number of inodes when formatted (1 inode per 16 KB). Millions of 100-byte cache or session files can consume **100% of inodes** while `df -h` still reports tens of gigabytes free! Locate the directory hoarding file entries without crossing into other mounts (`-xdev`):

::code-wrapper{language="bash"}
```bash
sudo find / -xdev -printf '%h\n' | sort | uniq -c | sort -rn | head -n 10
```
::

### Hard Links vs Symbolic Links

Because filenames just point to inodes, Linux supports two radically different link types:

| Feature | Hard Link (`ln a b`) | Symbolic Link (`ln -s a b`) |
|---|---|---|
| **Under the hood** | Second directory entry pointing to the **exact same inode** | Separate tiny inode storing a **text path string** |
| **If original name is deleted** | Data survives intact until link count hits `0` | Breaks immediately (becomes a **dangling symlink**) |
| **Crosses filesystem mounts?** | No (inode numbers are only unique per filesystem) | Yes |
| **Links directories?** | Forbidden (prevents directory tree loops) | Yes |

See the difference in one experiment:

::code-wrapper{language="bash"}
```bash
printf 'secret\n' > orig.txt
ln orig.txt hard.txt && ln -s orig.txt sym.txt
ls -li orig.txt hard.txt sym.txt    # orig.txt & hard.txt share the same inode number!
rm orig.txt
cat hard.txt                        # Still prints "secret"; cat sym.txt fails!
```
::

Find broken (dangling) symlinks anywhere under a directory with `find /etc -xtype l`.

## Mounts & `/etc/fstab`

**Mounting** grafts a filesystem (from a partition, LVM volume, NFS share, or `tmpfs` RAM disk) onto an existing directory called a **mount point**. Inspect active real mounts cleanly as a tree with `findmnt`:

::code-wrapper{language="bash"}
```bash
lsblk -f                                 # Block devices, filesystem types, and UUIDs
findmnt -t ext4,xfs,btrfs,vfat           # Clean mount tree excluding virtual noise
```
::

### ❌ Naive vs ✅ Pro: Unmounting a "Target Is Busy" Disk

If any process has its working directory (`cwd`) or an open file inside `/mnt/data`, `umount` refuses with `target is busy`.

❌ **Naive**: Blindly forcing `umount -f` or rebooting the server.

✅ **Pro**: Identify the exact offending PIDs with `lsof` or `fuser` so you can stop them cleanly:

::code-wrapper{language="bash"}
```bash
sudo lsof +f -- /mnt/data     # List every PID & open file on the /mnt/data mount
sudo fuser -vm /mnt/data      # Compact summary of users/PIDs holding the mount
```
::

### Persistent Mounts in `/etc/fstab` — Always Verify Before Reboot!

`/etc/fstab` controls what `systemd` mounts automatically at boot. Device names like `/dev/sda1` and `/dev/sdb1` can swap order between reboots as kernel drivers initialize in parallel — always mount by filesystem **`UUID=`** (from `blkid` or `lsblk -f`) and add `nofail` to optional secondary/external disks:

::code-wrapper{language="ini"}
```ini
# <file system>                          <mount>    <type>  <options>           <dump> <pass>
UUID=8f3c12a4-52b0-4d1e-9a11-001122334455 /          ext4    errors=remount-ro   0      1
UUID=2b91e770-c4a1-4f88-b321-66778899aabb /mnt/data  xfs     defaults,noatime,nofail 0  2
tmpfs                                    /tmp       tmpfs   defaults,nosuid,nodev,size=2G 0 0
```
::

A single typo in `/etc/fstab` without `nofail` drops your server into an unbootable emergency root console on next reboot! **Always** validate edits live before closing your session:

::code-wrapper{language="bash"}
```bash
sudo findmnt --verify     # Catches syntax errors, bad options, and missing UUIDs
sudo mount -a             # Attempts to mount all fstab entries right now
```
::

## 💡 Tips & Tricks

- **Idiom**: Prefer `findmnt` and `findmnt -T /some/path` over raw `mount` output. `findmnt -T /var/lib/docker` immediately tells you which exact partition, filesystem type, and mount options back a specific path.
- **Performance**: Add `noatime` to data-heavy SSD/NVMe mounts in `/etc/fstab` if applications don't rely on read-access timestamps — Linux defaults to `relatime`, and `noatime` eliminates metadata writes completely on pure reads.
- **Idiom**: Pass `-x` (`--one-file-system`) to `du -xhd1 /` when hunting what filled up your root partition so `du` doesn't waste 20 minutes summing `/mnt/nas` or `/home` on separate disks.
- **Operations**: On `xfs` filesystems (default on RHEL/Rocky), inodes are allocated dynamically so you rarely run out — unlike `ext4`, whose inode count is fixed at `mkfs.ext4` format time.

## ⚠️ Edge Cases & Gotchas

- **Operations**: Mounting a disk onto a **non-empty** directory (e.g., `/mnt/backup` where a cron job already wrote files while the disk was unmounted!) **hides** the underlying files without deleting them — they still consume space on `/` while invisible until you `umount /mnt/backup`! Prevent cron writes to unmounted directories with `chattr +i /mnt/backup` while unmounted, or check `mountpoint -q /mnt/backup` first.
- **Safety**: Never skip `sudo findmnt --verify && sudo mount -a` after editing `/etc/fstab`. An unreachable network share or unplugged disk without `nofail` (or `_netdev` for network mounts) halts boot for 90 seconds and drops into `emergency.target`.
- **Portability**: `mv big.iso /mnt/usb/` inside the *same* filesystem takes 1 millisecond (just updates directory entries pointing to the same inode). Across *different* mounts, `mv` silently degrades into a full byte-by-byte copy + delete; use `rsync -aP --remove-source-files` for large cross-disk moves so partial failures can resume safely.
- **Operations**: `/boot` is often a small 500 MB–1 GB partition that fills up with old kernel images, breaking `apt`/`dnf` updates. Prune unused kernels cleanly with `sudo apt autoremove --purge` or `sudo dnf remove --oldinstallonly`.

## 🧠 Quick Quiz

Your monitoring alerts that `/` is 98% full (`49G / 50G used`), yet running `sudo du -xhd1 /` only accounts for **18 GB** of files on the root filesystem. You already checked `lsof +L1` and found zero deleted-but-open files. Where could the missing **31 GB** on `/` be hiding?

<details>
<summary>Answer</summary>

The 31 GB is almost certainly **hidden underneath an active mount point**!

Suppose `/mnt/backups` was unmounted last week, a nightly backup job wrote 31 GB directly into the `/mnt/backups` folder on the `/` root partition, and someone later mounted a separate disk onto `/mnt/backups`.
- `df -h /` reads the `/` filesystem superblock and accurately reports 49 GB of blocks allocated.
- `du -x /` walks visible directories and skips `/mnt/backups` because another filesystem is now mounted over top of it!

You can verify what sits underneath mounts without unmounting production traffic by bind-mounting `/` alone to a temporary location:

::code-wrapper{language="bash"}
```bash
sudo mkdir -p /mnt/root-inspect
sudo mount --bind / /mnt/root-inspect          # Bind mount does NOT copy sub-mounts!
sudo du -sh /mnt/root-inspect/mnt/*            # Reveals hidden files under mount points!
sudo umount /mnt/root-inspect
```
::

</details>
