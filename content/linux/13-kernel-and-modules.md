---
title: "13 — Kernel & Modules"
description: "`sysctl`, `modprobe`, DKMS, `initramfs`, udev, `/proc`/`/sys`."
section: "Advanced"
tags: ["kernel", "modules"]
---

# 13 — Kernel & Modules

The Linux kernel is a monolithic core in `/boot/vmlinuz-*` made flexible at runtime through three mechanisms: **Loadable Kernel Modules (`.ko` drivers in `/lib/modules/$(uname -r)`)**, **runtime tunables (`sysctl` mapped onto `/proc/sys/`)**, and **early-boot RAM images (`initramfs`)** that bootstrap storage drivers before `/` is even mounted. Understanding how these three pieces lock to an exact kernel version string prevents unbootable upgrades, disappearing network/GPU drivers, and tuning settings that silently vanish after a reboot.

**Practice goal** · Verify that on-disk module directories match the currently running kernel in RAM.

## Quick prediction

An automated cleanup script purged old kernel packages without rebooting, and suddenly `docker` or `mount -t nfs` fails with `modprobe: FATAL: Module overlay not found in directory /lib/modules/6.8.0-31-generic`. What does this pair of commands reveal?

::code-wrapper{language="bash"}
```bash
uname -r; ls /lib/modules
```
::

<details>
<summary>Check your reasoning</summary>

`uname -r` prints the kernel currently **executing in RAM** (e.g., `6.8.0-31-generic`), while `/lib/modules/` now only holds `6.8.0-45-generic` on disk! Already-loaded drivers keep working in RAM, so the server appears healthy until something triggers `modprobe` for an unloaded module — which strictly looks up `/lib/modules/$(uname -r)` and fails until you reboot into `6.8.0-45-generic` (or reinstall `linux-modules-6.8.0-31-generic`).

</details>

## Inspecting Kernel Version & `/proc` Virtual State

`/proc` and `/sys` occupy **zero bytes on disk** — every `cat` invokes a kernel C handler generating live kernel data structures on the fly:

::code-wrapper{language="bash"}
```bash
uname -r                         # exact release string (e.g., 6.8.0-45-generic)
cat /proc/cmdline                # exact boot arguments passed by GRUB to the kernel
grep -E 'Mem(Total|Free|Available):' /proc/meminfo
```
::

> **Pro Mental Model (`MemFree` vs `MemAvailable`)**: Linux aggressively uses idle RAM as disk page cache, so `MemFree` is *supposed* to look tiny on a busy server! Always judge free headroom by **`MemAvailable`** (free RAM + cache pages reclaimable instantly without swapping).

## Loadable Kernel Modules (`modprobe` vs `insmod`)

Device drivers, filesystems (`nfs`, `xfs`, `overlay`), and networking hooks (`nf_conntrack`, `wireguard`) compile as `.ko` (or `.ko.zst`) modules loaded on demand.

### ❌ Naive vs ✅ Pro: Dependency Resolution & True Blacklisting

Never use `insmod` for standard modules (it takes a raw file path and fails if prerequisite modules aren't loaded yet); use `modprobe`, which reads `/lib/modules/$(uname -r)/modules.dep`:

::code-wrapper{language="bash"}
```bash
lsmod | head -10                 # loaded modules, size, and reference count ("Used by")
modinfo overlay                  # module path, parameters, dependencies, and vermagic!
sudo modprobe br_netfilter       # load module + all prerequisite dependencies
sudo modprobe -r br_netfilter    # unload cleanly (fails safely if reference count > 0)
```
::

To load a module automatically on every boot, drop its name in `/etc/modules-load.d/`:

::code-wrapper{language="bash"}
```bash
echo "br_netfilter" | sudo tee /etc/modules-load.d/k8s.conf
```
::

When blocking a risky or conflicting module (e.g., `nouveau` GPU driver or unused `dccp`/`cramfs` modules), remember that **`blacklist` alone only disables hardware-alias auto-loading** — another module depending on it can still pull it in!

::code-wrapper{language="bash"}
```bash
# ❌ NAIVE: blacklist stops udev alias auto-load, NOT dependency or manual modprobe!
# blacklist nouveau

# ✅ PRO: blacklist + install /bin/false blocks ALL load paths (/etc/modprobe.d/no-nouveau.conf)
printf "blacklist nouveau\ninstall nouveau /bin/false\n" | sudo tee /etc/modprobe.d/no-nouveau.conf
```
::

## Runtime Kernel Tuning (`sysctl`)

Every `sysctl` key maps 1-to-1 onto `/proc/sys/` by swapping `.` for `/` (`net.ipv4.ip_forward` ↔ `/proc/sys/net/ipv4/ip_forward`).

### ❌ Naive vs ✅ Pro: Ephemeral `sysctl -w` vs Persistent `/etc/sysctl.d/`

`sudo sysctl -w` mutates `/proc/sys/` in RAM only — six months later, a routine reboot reverts the host to factory defaults and drops production traffic!

::code-wrapper{language="bash"}
```bash
# ❌ NAIVE: works right now, silently vanishes on next reboot!
sudo sysctl -w net.core.somaxconn=4096

# ✅ PRO: write to /etc/sysctl.d/99-*.conf first, then apply from disk via --system
sudo tee /etc/sysctl.d/99-web-tuning.conf >/dev/null <<'EOF'
net.core.somaxconn = 4096
vm.swappiness = 10
fs.inotify.max_user_watches = 524288
EOF
sudo sysctl --system             # reloads all sysctl.d files in lexical order & verifies!
```
::

| Essential `sysctl` Key | Production Role |
|---|---|
| `net.ipv4.ip_forward = 1` | Required for routers, VPN gateways (WireGuard), Kubernetes, and Docker |
| `net.core.somaxconn = 4096` | Raises TCP `listen()` accept-queue ceiling for high-concurrency servers |
| `vm.swappiness = 10` | Prefers reclaiming file page cache over swapping app heap memory (`1` for DBs) |
| `vm.overcommit_memory = 1` | Prevents Redis/forking background snapshot `ENOMEM` failures when RAM > 50% full |
| `fs.inotify.max_user_watches` | Stops file watchers (IDEs, Vite, Promtail) failing with `ENOSPC`! |

## `udev`, `initramfs` & DKMS Across Kernel Upgrades

Three subsystems keep hardware and drivers working across reboots and kernel upgrades:
1. **`udev` (`/etc/udev/rules.d/*.rules`)**: Listens to kernel hardware hotplug events and assigns stable device symlinks/permissions (debug live with `udevadm monitor` and reload via `sudo udevadm control --reload-rules && sudo udevadm trigger`).
2. **DKMS (`dkms status`)**: Automatically recompiles out-of-tree kernel modules (`zfs`, `nvidia`, `wireguard` on older kernels) against new kernel headers whenever a kernel package upgrades.
3. **`initramfs` (`/boot/initrd.img-*` or `/boot/initramfs-*`)**: A compressed CPIO RAM disk loaded by GRUB containing the minimal NVMe/RAID/LVM/LUKS/filesystem `.ko` modules needed to mount `/` before `/lib/modules` is accessible!

Regenerate `initramfs` whenever you change `/etc/mdadm/mdadm.conf`, `/etc/crypttab`, or early-boot module blacklists (`nouveau`), and clean `/boot` safely without touching the running kernel:

::code-wrapper{language="bash"}
```bash
sudo update-initramfs -u -k all  # Debian/Ubuntu (on RHEL/Rocky: sudo dracut -f --regenerate-all)
dkms status                      # verify third-party modules built for the NEW kernel before reboot!
df -h /boot                      # ensure /boot isn't 100% full before apt/dnf upgrades
```
::

## 💡 Tips & Tricks

- **Safety**: Before rebooting after a kernel upgrade on servers using ZFS or NVIDIA GPUs, run `dkms status` and confirm `installed` appears next to the **new** target kernel version (if `linux-headers-*` was missing, DKMS silently skipped building the driver!).
- **Idiom**: Keep at least one known-good previous kernel installed in `/boot` (handled automatically by `sudo apt autoremove --purge` or `dnf`'s `installonly_limit=3`) so GRUB always offers an instant rollback boot entry.
- **Debug**: Inspect what is actually inside an `initramfs` image before rebooting with `lsinitramfs /boot/initrd.img-$(uname -r) | grep -E 'nvme|mdadm|ext4'` (Debian/Ubuntu) or `sudo lsinitrd` (RHEL).
- **Debug**: If a box hits `No space left on device` (`ENOSPC`) while watching files in Node/Go/Tail/Promtail even though `df -h` and `df -i` have plenty of free space, you exhausted `fs.inotify.max_user_watches` or `fs.inotify.max_user_instances`!

## ⚠️ Edge Cases & Gotchas

- **Module-specific `sysctl` keys fail at boot if the module loads later**: Putting `net.bridge.bridge-nf-call-iptables = 1` in `/etc/sysctl.d/` fails during early boot if `br_netfilter` hasn't loaded yet! Always pair `/etc/modules-load.d/k8s.conf` (`br_netfilter`) with `/etc/sysctl.d/99-k8s.conf`.
- **Blacklisting a module baked into `initramfs` requires rebuilding `initramfs`**: Editing `/etc/modprobe.d/blacklist-nouveau.conf` alone does nothing if `nouveau.ko` is already loaded inside `initramfs` before `/` mounts! Run `sudo update-initramfs -u` (or `sudo dracut -f`) afterward.
- **100% full `/boot` breaks `apt`/`dnf` mid-upgrade**: Small legacy 256–512 MB `/boot` partitions fill up after 3–4 kernel updates, causing `initramfs` generation to fail halfway and leaving an unbootable half-written image! Check `df -h /boot` and run `apt autoremove --purge` proactively.
- **`vermagic` strictness**: A `.ko` module compiled for `6.8.0-44-generic` is strictly rejected by `6.8.0-45-generic` to prevent kernel memory corruption. Never copy `.ko` files across kernel releases manually.
- **Never back up or run `du`/`chown -R` across `/proc` or `/sys`**: `/proc/kcore` is a virtual sparse window representing all physical RAM (often showing as `128 TiB` in `ls -lh`!), and writing to `/sys` triggers live hardware/driver state transitions! Always pass `--one-file-system` (`-x`) to `tar`, `rsync`, and `du`.

## 🔍 Spot the Bug

A Kubernetes node bootstrap script writes bridge netfilter `sysctl` settings and reloads them. Right now everything works because Docker had already loaded `br_netfilter`, **but after a reboot those `sysctl` settings vanish back to `0`**:

::code-wrapper{language="bash"}
```bash
echo "net.bridge.bridge-nf-call-iptables = 1" | sudo tee /etc/sysctl.d/99-k8s.conf
sudo sysctl --system
```
::

Why did `/etc/sysctl.d/99-k8s.conf` fail to apply during boot even though it worked before rebooting?

<details>
<summary>Answer</summary>

`/proc/sys/net/bridge/*` does **not exist** in the kernel until the `br_netfilter` kernel module is loaded! During boot, `systemd-sysctl.service` runs *before* Docker/containerd starts, sees no `/proc/sys/net/bridge/` path, ignores the unknown key, and when `br_netfilter` loads minutes later it initializes with default values.

Explicitly load `br_netfilter` at early boot via `/etc/modules-load.d/` so the `/proc/sys/net/bridge/` tree exists before `systemd-sysctl` applies `99-k8s.conf`:

::code-wrapper{language="bash"}
```bash
echo "br_netfilter" | sudo tee /etc/modules-load.d/k8s.conf
sudo systemctl restart systemd-modules-load systemd-sysctl
```
::

</details>
