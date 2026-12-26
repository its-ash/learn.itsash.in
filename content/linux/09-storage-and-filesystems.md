---
title: "09 — Storage & Filesystems"
description: "Partitions, LVM, RAID, `fsck`, SMART, `dd`, XFS vs ext4."
section: "Intermediate"
tags: ["storage", "filesystems"]
---

# 09 — Storage & Filesystems

Every database row and log line traverses a layered Linux storage stack: **Physical Drive → Block Device (`/dev/nvme0n1`) → Partition (`nvme0n1p1`) → Optional RAID / LVM Volume → Filesystem (`ext4`/`xfs`) → Mount Point (`/data`)**. Mistakes at the storage layer don't just crash processes — they drop servers into emergency boot shells or destroy data permanently, so pros verify UUIDs, inode ratios, and mount flags before touching any block device.

**Practice goal** · Distinguish byte-space exhaustion from metadata (inode) exhaustion.

## Quick prediction

An application fails with `No space left on device`, yet `df -h .` reports 45 GB free! Why do you always pair these two commands together?

::code-wrapper{language="bash"}
```bash
df -h .; df -i .
```
::

<details>
<summary>Check your reasoning</summary>

`df -h` checks data blocks, while `df -i` checks **inodes** (one required per file or directory). Millions of tiny session, cache, or queue files on `ext4` can hit `100% IUse%` while gigabytes of data blocks remain unused — producing the exact same `ENOSPC` (`No space left on device`) kernel error!

</details>

## Inspecting Block Devices & Partitions

Start every storage investigation with `lsblk -f` — it renders the entire hierarchy (disks, partitions, RAID/LVM layers, filesystem types, UUIDs, and live mount points) in one tree:

::code-wrapper{language="bash"}
```bash
lsblk -f                         # full device tree + FS type + UUID + mountpoints
sudo blkid                       # exact UUIDs and PARTUUIDs for /etc/fstab
```
::

| Device Prefix | Hardware Bus | First Partition Example |
|---|---|---|
| `/dev/sda`, `/dev/sdb` | SATA / SAS / SCSI / USB | `/dev/sda1` |
| `/dev/nvme0n1` | PCIe NVMe (controller 0, namespace 1) | `/dev/nvme0n1p1` (note the `p`!) |
| `/dev/vdX`, `/dev/xvdX` | VirtIO / Cloud hypervisor virtual disk | `/dev/vda1` |
| `/dev/loop0` | File mounted as a block device | `/dev/loop0p1` |

Modern disks always use **GPT** (supports >2 TB disks, up to 128 partitions, redundant backup header at disk end, required for UEFI) rather than legacy **MBR** (2 TB and 4-primary-partition ceiling). Script clean GPT layout creation with `sgdisk` and notify the kernel with `partprobe`:

::code-wrapper{language="bash"}
```bash
sudo sgdisk -Z /dev/nvme1n1                  # wipe old partition headers
sudo sgdisk -n 1:0:0 -t 1:8e00 /dev/nvme1n1  # partition 1, full disk, Linux LVM type
sudo partprobe /dev/nvme1n1                  # re-read partition table without reboot
```
::

## Creating Filesystems: `ext4` vs `XFS`

| Capability | `ext4` (Debian/Ubuntu Default) | `XFS` (RHEL/Rocky Default) |
|---|---|---|
| Online grow (while mounted) | Yes (`resize2fs`) | Yes (`xfs_growfs`) |
| **Shrink** | Yes (offline: unmount + `e2fsck` + `resize2fs`) | **Impossible** (must backup, `mkfs`, restore) |
| Inode allocation | Fixed at `mkfs` time (`df -i` can hit 100%) | Dynamic on demand |
| Multi-threaded large I/O | Great general-purpose | Superior parallel direct I/O for huge DBs |

Tune `ext4` on dedicated data volumes so you don't waste 5% of a multi-terabyte drive on root-reserved blocks (`-m 0`):

::code-wrapper{language="bash"}
```bash
# Data volume: 0% root reserve (-m 0) saves 200 GB on a 4 TB drive! (Keep 5% on /)
sudo mkfs.ext4 -L appdata -m 0 /dev/nvme1n1p1
sudo mkfs.xfs -L pgdata /dev/nvme2n1p1
```
::

## Mounting Safely & `/etc/fstab`

Device letters like `/dev/sda` and `/dev/sdb` **are not stable across reboots** — the kernel assigns them in whatever order storage controllers respond during hardware probing!

### ❌ Naive vs ✅ Pro: `/etc/fstab` Entries That Survive Reboot

Never put `/dev/sdX` in `/etc/fstab`, and never reboot after editing `/etc/fstab` without testing first:

::code-wrapper{language="bash"}
```bash
# ❌ NAIVE: /dev/sdb1 shifts if a disk is attached; missing disk halts boot in emergency mode!
# /dev/sdb1  /data  ext4  defaults  0  2

# ✅ PRO: bind by immutable filesystem UUID, skip atime writes, add nofail for secondary disks
# UUID=6f8a1c2e-9b4d-...  /data  ext4  defaults,noatime,nofail  0  2
```
::

Always validate `/etc/fstab` live before rebooting — if `mount -a` or `findmnt --verify` fails now, your server would have hung at boot:

::code-wrapper{language="bash"}
```bash
sudo findmnt --verify            # syntax + UUID existence check
sudo mount -a                    # mount everything in fstab right now to prove it works
```
::

## Swap Files & `vm.swappiness`

Modern Linux supports zero-overhead contiguous swap files (no fixed swap partition needed), giving the kernel an emergency safety valve for anonymous memory pages:

::code-wrapper{language="bash"}
```bash
sudo dd if=/dev/zero of=/swapfile bs=1M count=4096 status=progress
sudo chmod 600 /swapfile && sudo mkswap /swapfile && sudo swapon /swapfile
```
::

> Note: Use `dd` rather than `fallocate` for swap files — `fallocate` can leave unwritten extents/holes on `XFS` or `btrfs` that `swapon` rejects!

Lower `vm.swappiness` (default `60`) to `10` (or `1` on database hosts) so Linux prefers reclaiming page cache over swapping active app memory.

## LVM — Online Resizing & Snapshots

**Logical Volume Manager (LVM)** decouples filesystems from rigid disk boundaries across three layers: **Physical Volumes (`PV`) → pooled Volume Group (`VG`) → elastic Logical Volumes (`LV`)**.

::code-wrapper{language="bash"}
```bash
sudo pvcreate /dev/nvme1n1p1 /dev/nvme2n1p1
sudo vgcreate vg_data /dev/nvme1n1p1 /dev/nvme2n1p1
sudo lvcreate -L 100G -n lv_pg vg_data
sudo mkfs.ext4 -m 0 /dev/vg_data/lv_pg
```
::

The killer production feature is **zero-downtime online expansion** (`lvextend -r` grows both the LV and the mounted `ext4` or `XFS` filesystem in one atomic command!):

::code-wrapper{language="bash"}
```bash
sudo lvextend -r -L +50G /dev/vg_data/lv_pg
sudo lvs                         # verify LV size and snapshot usage %
```
::

## Software RAID (`mdadm`), `fsck`, SMART & `dd`

| RAID Level | Min Disks | Fault Tolerance | Usable Capacity | Production Role |
|---|---|---|---|---|
| RAID 0 | 2 | **0 disks** (1 fail = total loss) | 100% | Ephemeral scratch/cache only |
| RAID 1 | 2 | 1 disk | 50% | Boot / OS mirrors |
| RAID 6 | 4 | 2 disks | `(N-2)/N` | Large archival arrays (safer rebuild than RAID 5) |
| RAID 10 | 4 | 1 disk per mirror pair | 50% | High-IOPS databases |

Inspect software RAID health, check drive hardware failure counters via SMART, and run `fsck` safely:

::code-wrapper{language="bash"}
```bash
cat /proc/mdstat                 # live mdadm array sync / degraded status
sudo smartctl -H -A /dev/nvme0n1 # hardware health + wear/error counters
```
::

### ❌ Naive vs ✅ Pro: `fsck` and `dd` Destroy Data When Misused

Running `fsck` on a read-write mounted filesystem causes kernel page-cache vs on-disk metadata split-brain, **corrupting the filesystem**:

::code-wrapper{language="bash"}
```bash
# ❌ NAIVE: fsck on a mounted volume corrupts live filesystem metadata!
sudo fsck -y /dev/nvme1n1p1

# ✅ PRO: confirm unmounted first (if busy, find open handles with lsof / fuser)
sudo lsof +f -- /data
sudo umount /data && sudo fsck -f -y /dev/nvme1n1p1
```
::

With `dd` ("disk destroyer"), `if=` (input) and `of=` (output) are one letter apart — always double-check `of=` against `lsblk` before hitting Enter:

::code-wrapper{language="bash"}
```bash
sudo dd if=ubuntu.iso of=/dev/sdb bs=4M status=progress conv=fsync
```
::

## 💡 Tips & Tricks

- **Idiom**: Use `lvextend -r` (`--resizefs`) instead of running `resize2fs` / `xfs_growfs` manually — `-r` detects `ext4` vs `XFS` automatically and eliminates human sizing mismatches.
- **Performance**: Add `noatime` to `/etc/fstab` options on every high-IOPS volume so reading a file doesn't trigger a redundant disk write just to update its last-access timestamp.
- **Safety**: Enable weekly SSD/NVMe TRIM via `sudo systemctl enable --now fstrim.timer` rather than continuous `discard` mount options to keep write latency predictable.
- **Debug**: When `df -h` shows `100%` full but `du -sh /*` adds up to only half the disk, a running process still holds an **open file descriptor to a deleted huge log file**! Find it instantly with `sudo lsof +L1` and reload/restart that daemon (or truncate in place next time with `: > huge.log` instead of `rm`).

## ⚠️ Edge Cases & Gotchas

- **Deleted-but-open files still consume disk blocks**: `rm /var/log/app/50gb.log` unlinks the directory entry, **not** the inode, until the writing process closes the file descriptor. Truncate active logs in place (`sudo truncate -s 0 /var/log/app/50gb.log`) so space frees immediately without restarting the app.
- **XFS cannot shrink — ever**: Over-allocating an entire LVM Volume Group to an `XFS` logical volume leaves zero room for sibling volumes or LVM snapshots later. Leave free extents in the VG and grow `XFS` incrementally as needed.
- **LVM copy-on-write snapshots die permanently at 100% full**: If write churn during a backup exceeds the snapshot's allocated size (`Snap%` hits `100%` in `lvs`), the kernel immediately drops and invalidates the snapshot.
- **RAID is high availability, NOT a backup**: `rm -rf`, a buggy database migration, or ransomware replicates across every RAID mirror in microseconds. Pair RAID with off-host, immutable backups.
- **Missing `mdadm.conf` + `initramfs` update after RAID changes**: After creating or modifying a RAID array, persist layout (`sudo mdadm --detail --scan | sudo tee -a /etc/mdadm/mdadm.conf`) and rebuild `initramfs` so the array assembles reliably on reboot.

## 🔍 Spot the Bug

`/var` hits 100% disk usage during an incident. The on-call engineer spots a 40 GB `/var/log/worker.log`, deletes it, checks `df -h`, and panics because `/var` is **still 100% full**:

::code-wrapper{language="bash"}
```bash
sudo rm /var/log/worker.log
df -h /var                       # Use% is STILL 100%!
```
::

Why wasn't a single byte freed, and how do you reclaim the space cleanly without crashing `worker`?

<details>
<summary>Answer</summary>

`rm` only decrements the file's directory link count (`unlink()`). Because the running `worker` process still holds an open file descriptor to that inode, the kernel cannot free the 40 GB of data blocks until the file descriptor closes (verified via `sudo lsof +L1 /var`).

If the file is already unlinked, reload `worker` so it reopens logs (or truncate via its `/proc/<PID>/fd/<FD>` handle if reload isn't supported). Next time, **truncate in place** instead of `rm` so blocks release immediately while keeping the inode intact:

::code-wrapper{language="bash"}
```bash
sudo truncate -s 0 /var/log/worker.log
```
::

</details>
