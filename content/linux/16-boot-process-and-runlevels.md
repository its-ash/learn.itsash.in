---
title: "16 — Boot Process & Runlevels"
description: "GRUB, initramfs, systemd boot, targets, rescue mode, password reset."
section: "Advanced"
tags: ["boot", "process", "runlevels"]
---

# 16 — Boot Process & Runlevels

Nothing tests your Linux fundamentals like a remote server hanging on a black console after a kernel update or an `/etc/fstab` edit. From the moment power hits the motherboard to the moment `sshd` accepts connections, control hands off across a strict relay chain: **Firmware (UEFI/BIOS) → Bootloader (GRUB) → Kernel → `initramfs` → `systemd` (PID 1)**. Under the hood, a pro pictures exact handoff boundaries—knowing that a missing storage module breaks inside `initramfs`, while a missing mount UUID drops `systemd` into `emergency.target`.

**Practice goal** · Trace every boot handoff stage, tune slow `systemd` boot chains, and recover unbootable hosts from GRUB.

## Quick prediction

What happens here, and why?

::code-wrapper{language="bash"}
```bash
systemctl get-default
```
::

<details>
<summary>Check your reasoning</summary>

Prints the symbolic target symlinked at `/etc/systemd/system/default.target` (typically `multi-user.target` on servers or `graphical.target` on desktops). Switching live targets during a session with `systemctl isolate` does **not** alter this persistent boot default.

</details>

## The 6-Stage Boot Relay

Every Linux boot advances through six distinct stages—when a machine fails to boot, the error message immediately tells you which baton drop failed:

| Stage | Component | Core Job | Classic Failure Symptom |
|---|---|---|---|
| **1. Firmware** | UEFI / Legacy BIOS | POST hardware check; read GPT ESP or MBR | "No bootable device found" |
| **2. Bootloader** | GRUB 2 | Load `vmlinuz` kernel + `initramfs` into RAM | `grub rescue>` prompt |
| **3. Kernel** | `vmlinuz-*` | Init CPU/RAM, unpack `initramfs` as temp `/` | `Kernel panic - not syncing` |
| **4. Early Userspace** | `initramfs` | Load NVMe/RAID/LUKS/ext4 modules, mount real `/` | `(initramfs)` / `dracut:/#` shell |
| **5. Init (PID 1)** | `systemd` | Mount `/etc/fstab`, resolve unit dependency graph | "You are in emergency mode" |
| **6. Target** | `multi-user.target` | Start `sshd`, daemons, and `getty` login prompts | Host pings, but SSH port 22 dead |

Check whether your host booted via modern UEFI (which reads `.efi` binaries from a FAT32 EFI System Partition) or Legacy BIOS:

::code-wrapper{language="bash"}
```bash
[[ -d /sys/firmware/efi ]] && echo "UEFI mode" || echo "Legacy BIOS mode"
efibootmgr   # inspect UEFI NVRAM boot order (when in UEFI mode)
```
::

## Bootloader (GRUB 2) & Kernel Parameters

GRUB passes command-line flags straight to the kernel (`/proc/cmdline`).

**❌ Naive**: Editing `/boot/grub/grub.cfg` directly — the very next `apt upgrade` that installs a kernel overwrites your edits completely.

**✅ Pro**: Edit `GRUB_CMDLINE_LINUX_DEFAULT` in `/etc/default/grub`, then regenerate `grub.cfg` and verify active parameters via `/proc/cmdline`.

::code-wrapper{language="bash"}
```bash
cat /proc/cmdline                              # inspect flags passed to current boot
sudo update-grub                               # Debian/Ubuntu wrapper
sudo grub2-mkconfig -o /boot/grub2/grub.cfg    # RHEL/Rocky/Fedora
```
::

Useful one-time GRUB edits (press `e` at the GRUB menu, append to the `linux` line, press `Ctrl+X`):

| Kernel Argument | Effect |
|---|---|
| `systemd.unit=rescue.target` | Single-user root maintenance mode with local mounts |
| `systemd.unit=emergency.target` | Bare root shell before `/etc/fstab` mounts (`/` is `ro`) |
| `rw init=/bin/bash` | Bypass `systemd` completely; spawn `bash` directly as PID 1 |
| `nomodeset` | Disable kernel GPU modesetting when video drivers hang boot |

## `initramfs` — Solving the Chicken-and-Egg Problem

To mount an `ext4` root volume sitting on LVM over LUKS encryption on an NVMe controller, the kernel needs drivers—but `/lib/modules` lives *inside* that unmounted root filesystem! GRUB solves this by loading an `initramfs` cpio archive into RAM containing just enough drivers and scripts to unlock/mount the real `/` and switch root into `/sbin/init`.

Whenever you change RAID (`mdadm.conf`), LUKS (`crypttab`), or early kernel modules, rebuild `initramfs` and verify the driver is packed inside:

::code-wrapper{language="bash"}
```bash
sudo update-initramfs -u -k all                # Debian/Ubuntu
sudo dracut -f                                 # RHEL/Rocky/Fedora
lsinitramfs /boot/initrd.img-"$(uname -r)" | grep -E "nvme|ext4" | head -5
```
::

## `systemd` Boot Profiling & Targets

`systemd` replaces legacy SysV numbered runlevels (`0`–`6`) with dependency-driven **targets**, starting independent units in parallel.

| `systemd` Target | Legacy Runlevel | Operational Meaning |
|---|---|---|
| `poweroff.target` | `0` | Graceful daemon stop, unmount, power off |
| `rescue.target` | `1` (`single`) | Root maintenance shell with filesystems mounted |
| `multi-user.target` | `3` | Headless production server state (network + daemons) |
| `graphical.target` | `5` | Desktop display manager + `multi-user.target` |
| `reboot.target` | `6` | Graceful stop and system restart |

Inspect or change boot targets, and profile exact boot bottlenecks down to the millisecond:

::code-wrapper{language="bash"}
```bash
sudo systemctl set-default multi-user.target   # persist headless server boot
sudo systemctl isolate rescue.target           # switch live session immediately
systemd-analyze                                # kernel + initrd + userspace totals
systemd-analyze critical-chain                 # dependency path slowing boot most
systemd-analyze blame | head -8                # slowest individual unit startups
```
::

## `/etc/fstab` Traps & Boot Recovery

A single typo or detached secondary disk in `/etc/fstab` causes `systemd` to abort `local-fs.target` and drop the server into **Emergency Mode** (killing `sshd` on remote VMs!).

**❌ Naive**: Listing secondary data or backup volumes with plain `defaults` — if a cloud volume detaches, the machine never boots `sshd`.

::code-wrapper{language="ini"}
```ini
# /etc/fstab (FRAGILE: missing disk bricks remote boot)
UUID=abcd-1234  /mnt/backups  ext4  defaults  0  2
```
::

**✅ Pro**: Add `nofail` (and `_netdev` for NFS/iSCSI) on non-essential mounts, and **always** run `sudo findmnt --verify` + `sudo mount -a` before rebooting!

::code-wrapper{language="ini"}
```ini
# /etc/fstab (RESILIENT: boot continues even if backup disk is absent)
UUID=abcd-1234  /mnt/backups  ext4  defaults,nofail  0  2
```
::

### Emergency Password & `fstab` Recovery via `init=/bin/bash`

If root is locked out or `systemd` itself won't boot, append `rw init=/bin/bash` to the `linux` line in GRUB (`e` → `Ctrl+X`). You land directly in a PID 1 root shell with zero daemons running:

::code-wrapper{language="bash"}
```bash
mount -o remount,rw /       # ensure / is writable if rw wasn't passed
passwd root                 # reset password (or edit /etc/fstab)
touch /.autorelabel         # REQUIRED on SELinux hosts after shadow edit!
sync && exec /sbin/init     # flush writes and hand PID 1 back to systemd
```
::

## 💡 Tips & Tricks

- **Safety**: Run `sudo findmnt --verify --verbose` and `sudo mount -a` every single time you touch `/etc/fstab` — catching a bad UUID while logged in saves a 2 AM cloud serial-console rescue.
- **Performance**: On servers with static IPs, `NetworkManager-wait-online.service` or `systemd-networkd-wait-online.service` often wastes 10–90s at boot; check `systemd-analyze critical-chain` before masking unneeded wait-online units.
- **Debug**: Compare current boot failures against the *previous* boot with `journalctl -b -1 -p err` (requires persistent `/var/log/journal`).
- **Idiom**: Schedule production reboots with a grace window (`sudo shutdown -r +5 "Kernel patching"`) so logged-in engineers get a wall broadcast and a chance to cancel via `sudo shutdown -c`.
- **Safety**: Physical or hypervisor console access equals root (`init=/bin/bash`) unless the root filesystem is encrypted with **LUKS**.

## ⚠️ Edge Cases & Gotchas

- **SELinux Shadow Lockout**: Resetting `/etc/shadow` via `init=/bin/bash` without running `touch /.autorelabel` leaves `/etc/shadow` unlabeled (`unlabeled_t`), causing PAM/SELinux to block **every** login on next boot!
- **Locked Root Account in Emergency Mode**: Ubuntu and cloud images lock root's password by default (`passwd -l root`), causing `emergency.target`'s `sulogin` prompt ("Cannot open access to console, the root account is locked") to refuse entry—use GRUB `init=/bin/bash` or a rescue volume mount instead.
- **Running `reboot` Inside `init=/bin/bash`**: Standard `reboot` tries to talk to `systemd` over D-Bus, which isn't running when `bash` is PID 1! Always `sync`, `mount -o remount,ro /`, and `exec /sbin/init` (or `reboot -f` after remounting `ro`).
- **BIOS vs UEFI `grub-install` Mismatch**: Running `grub-install /dev/sda` on a UEFI GPT disk without `--target=x86_64-efi --efi-directory=/boot/efi` breaks EFI bootloaders; check `/sys/firmware/efi` first.
- **Secure Boot Unsigned Modules**: Custom kernels or third-party DKMS drivers (NVIDIA, ZFS, WireGuard out-of-tree) silently fail `modprobe` with `Operation not permitted` when UEFI Secure Boot is enabled unless signed with a Machine Owner Key (MOK).

## 🔍 Spot the Bug

An admin attaches an external scratch SSD, adds this line to `/etc/fstab`, immediately runs `sudo reboot` without testing, and the cloud VM never comes back on SSH:

::code-wrapper{language="ini"}
```ini
/dev/sdb1   /mnt/scratch   xfs   defaults   0   2
```
::

Two separate production mistakes in that single line can drop the server into Emergency Mode on future reboots. What are they, and how should the line be written?

<details>
<summary>Answer</summary>

1. **Unstable device node (`/dev/sdb1`)**: Kernel block device names (`sda`, `sdb`) are assigned in driver discovery order and can swap across reboots; always mount by `UUID=` (found via `blkid`).
2. **Missing `nofail` (plus `fsck` pass `2` on XFS)**: Without `nofail`, if the scratch SSD is detached or slow to enumerate, `systemd` aborts boot into `emergency.target` before `sshd` starts. Also, XFS uses journal replay at mount time and recommends pass `0` (not `2`).

Fix:

::code-wrapper{language="ini"}
```ini
UUID=9f8e7d6c-1234-4abc-9def-0123456789ab  /mnt/scratch  xfs  defaults,nofail  0  0
```
::

And always verify before rebooting: `sudo findmnt --verify && sudo mount -a`.

</details>
