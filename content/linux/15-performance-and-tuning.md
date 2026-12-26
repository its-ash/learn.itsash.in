---
title: "15 — Performance & Tuning"
description: "`vmstat`, `iostat`, `perf`, OOM killer, swappiness, cgroups, BBR."
section: "Advanced"
tags: ["performance", "tuning"]
---

# 15 — Performance & Tuning

When a production server crawls, guessing and pasting random `sysctl` snippets from blogs usually makes latency worse. Every slowdown comes down to saturation or contention in one of four physical subsystems: **CPU**, **Memory**, **Disk I/O**, or **Network**. Under the hood, a pro treats the Linux kernel as an accounting engine—reading run queues, page-cache reclaim stats, block-layer wait queues, and TCP socket buffers first so they isolate the exact bottleneck before turning a single tuning knob.

**Practice goal** · Separate reclaimable page cache from real memory exhaustion and distinguish CPU saturation from blocked disk I/O.

## Quick prediction

What happens here, and why?

::code-wrapper{language="bash"}
```bash
free -h
```
::

<details>
<summary>Check your reasoning</summary>

`free` often looks alarmingly near zero on healthy Linux servers because the kernel borrows unused RAM for disk page cache (`buff/cache`). Always read **`available`**, which measures free RAM plus cache pages the kernel can reclaim instantly when applications need memory.

</details>

## The Four Bottlenecks at a Glance

Measure first, tune second. Start every investigation by checking which subsystem is actually saturated:

| Subsystem | Red-Flag Symptom | First Diagnostic Command | Key Metric to Watch |
|---|---|---|---|
| **CPU** | Run queue > core count, sluggish compute | `uptime`, `vmstat 1`, `perf top` | `r` (runnable), `us`, `sy`, `st` |
| **Memory** | Latency spikes, swapping, sudden kills | `free -h`, `vmstat 1`, `dmesg` | `available`, `si`/`so` (swap in/out) |
| **Disk I/O** | High load average with mostly idle CPU | `iostat -xz 1`, `iotop -o` | `%util`, `await`, `vmstat` `b` & `wa` |
| **Network** | Packet drops, retransmits, accept drops | `ss -s`, `ip -s link`, `mtr` | `retrans`, RX/TX `dropped`, RTT |

## CPU & The Linux Load Average Trap

Unlike other Unixes, Linux's **load average** counts both runnable CPU tasks (`R`) **and** tasks stuck in uninterruptible sleep (`D`, usually waiting on disk or NFS).

**❌ Naive**: Seeing `load average: 16.20` on a 4-core machine and immediately scaling up CPU cores without checking `vmstat`.

**✅ Pro**: Compare `nproc` against `vmstat 1`'s runnable (`r`), blocked (`b`), and I/O-wait (`wa`) columns to see whether tasks are fighting for CPU or stalled on storage.

::code-wrapper{language="bash"}
```bash
uptime && nproc
vmstat 1 5   # r = runnable CPU tasks; b = D-state blocked tasks; wa = % I/O wait
```
::

Decode `vmstat` / `mpstat` CPU time percentages immediately:

| Column | Meaning | When High |
|---|---|---|
| `us` | User-space code | Application compute bottleneck — profile with `perf` |
| `sy` | Kernel space (`>20%` is high) | Excessive syscalls, lock contention, or context switches |
| `wa` | Idle while waiting on disk I/O | Storage saturation (CPU is actually waiting, not working!) |
| `st` | Stolen by hypervisor | Noisy neighbor or throttled burstable cloud VM (e.g., `t3`) |

When `us` or `sy` is genuinely pegged, use `perf` to pinpoint the exact hot C/Go/Rust/kernel function, and push background batch jobs out of the way with `nice` + `ionice`:

::code-wrapper{language="bash"}
```bash
sudo perf top                                   # live symbol-level CPU flame list
sudo perf record -F 99 -p 1234 -g -- sleep 10   # sample call graphs at 99 Hz for 10s
nice -n 19 ionice -c 3 tar -czf /tmp/bkp.tgz /var/log
```
::

## Memory, Swappiness & The OOM Killer

Linux optimistically allows processes to request more virtual memory than physical RAM (`vm.overcommit_memory = 0`). If actual resident usage exhausts both RAM and swap, the kernel invokes the **OOM Killer**, scoring processes by memory footprint (`oom_score`) and shooting the largest consumer with `SIGKILL`—which is often PostgreSQL rather than the leaking worker!

Inspect active swap activity (`si`/`so` in `vmstat 1` should stay `0` under normal load) and lower `vm.swappiness` from default `60` so the kernel prefers reclaiming page cache over swapping application heap:

::code-wrapper{language="bash"}
```bash
cat /proc/sys/vm/swappiness
sudo sysctl -w vm.swappiness=10
echo "vm.swappiness = 10" | sudo tee /etc/sysctl.d/99-swappiness.conf
```
::

Protect critical stateful daemons from OOM assassination and check kernel logs whenever a process vanishes without a crash trace:

::code-wrapper{language="bash"}
```bash
cat /proc/1234/oom_score
journalctl -k | grep -iE "out of memory|killed process"
```
::

::code-wrapper{language="ini"}
```ini
# /etc/systemd/system/postgresql.service.d/oom.conf
[Service]
OOMScoreAdjust=-500
```
::

For dedicated database hosts, set `vm.overcommit_memory = 2` so `malloc()` returns a clean allocation error instead of triggering sudden mid-transaction OOM kills.

## Disk I/O Diagnostics (`iostat` & `pidstat`)

Run `iostat -xz 1` (always ignore the first summary line, which averages since boot; read sample 2 onward):

::code-wrapper{language="bash"}
```bash
iostat -xz 1 3        # watch %util (saturation) and await (ms per I/O request)
sudo iotop -oPa       # show only processes actively performing disk I/O
pidstat -d 1 3        # per-PID kB_rd/s and kB_wr/s without needing root curses UI
```
::

- **`await`**: Average end-to-end I/O latency (queue time + device service time) in milliseconds. NVMe SSDs should stay `< 2–5 ms`; sustained `> 15–20 ms` on SSD or `> 50 ms` on HDD signals heavy queueing.
- **`%util`**: Percentage of wall time at least one I/O request was in flight. Note that modern parallel NVMe drives can hit `100%` `%util` at queue depth 1 while still having spare parallel channel throughput—always pair `%util` with `await`!

## Network & TCP BBR Tuning

High-concurrency gateways drop bursts when kernel listen backlogs (`somaxconn`) overflow, and default `cubic` TCP congestion control throttles aggressively on minor packet loss over WAN links. Enable Google's **BBR** congestion control paired with Fair Queueing (`fq`) and raise socket backlogs:

::code-wrapper{language="ini"}
```ini
# /etc/sysctl.d/99-network-tuning.conf
net.core.somaxconn = 65535
net.ipv4.tcp_max_syn_backlog = 65535
net.core.rmem_max = 16777216
net.core.wmem_max = 16777216
net.core.default_qdisc = fq
net.ipv4.tcp_congestion_control = bbr
```
::

::code-wrapper{language="bash"}
```bash
sudo sysctl --system && sysctl net.ipv4.tcp_congestion_control
```
::

## `cgroups` v2 via `systemd`

Instead of letting one noisy service starve the entire host, fence CPU, memory, and PID limits directly in `systemd` (which programs kernel **cgroups v2** under the hood):

::code-wrapper{language="ini"}
```ini
# /etc/systemd/system/worker.service.d/limits.conf
[Service]
CPUQuota=50%
MemoryHigh=450M
MemoryMax=512M
TasksMax=128
```
::

Test ad-hoc cgroup sandboxes on the fly with `systemd-run`:

::code-wrapper{language="bash"}
```bash
sudo systemd-run --scope -p CPUQuota=25% -p MemoryMax=256M ./heavy-import
```
::

## 💡 Tips & Tricks

- **Debug**: Always discard line 1 of `vmstat 1` and `iostat -xz 1` — the first report is the historical average since system boot, whereas line 2+ shows real-time per-second deltas.
- **Performance**: Pair `MemoryHigh=` (soft throttle that triggers aggressive reclaim) just below `MemoryMax=` (hard cgroup OOM kill) in `systemd` units so memory spikes get a chance to GC before dying.
- **Idiom**: Combine `nice -n 19` *and* `ionice -c 3` on backup/compression cron jobs — `nice` only lowers CPU scheduling priority, leaving a `tar` job free to saturate disk I/O unless `ionice` is also set.
- **Operations**: On cloud VMs, check `%st` (steal time) in `top`/`vmstat` first during mysterious latency spikes — if `%st > 5–10%`, your cloud credit bucket is empty or the physical hypervisor is oversubscribed, and no OS tuning will fix it.
- **Debug**: Check `ss -lnt` (`Recv-Q` vs `Send-Q` on listening sockets) — in `LISTEN` state, `Send-Q` shows the socket's max accept backlog and `Recv-Q` shows queued unaccepted connections (`Recv-Q >= Send-Q` means dropped SYNs!).

## ⚠️ Edge Cases & Gotchas

- **Load Average Misdiagnosis**: High load average + 80% idle CPU (`id`) is almost always tasks stuck in `D` state waiting on slow disk or hung NFS mounts, never a CPU shortage.
- **Panic Over Low `free` RAM**: Flushing page cache (`echo 3 > /proc/sys/vm/drop_caches`) in production to "free up RAM" destroys disk read cache and causes an immediate I/O latency storm.
- **Silent Swap Death**: Even `50 MB/s` of active `si`/`so` swapping in `vmstat` can multiply p99 API latency by 100x because disk access is orders of magnitude slower than DRAM.
- **`ionice -c 1` Starvation**: Realtime I/O class (`-c 1`) can completely starve journal commits and SSH logins on shared disks; stick to `-c 2` (best-effort) or `-c 3` (idle).
- **`%util` Illusion on NVMe/RAID**: Because `%util` only measures whether *at least one* request was active, a 32-queue NVMe SSD can show `100%` `%util` at 15% of its true IOPS ceiling; confirm real saturation via rising `await` and queue depth (`aqu-sz`).

## 🔍 Spot the Flaw

An SRE gets paged for slow API responses. They check `uptime` and `top`, then propose upgrading the VM from 4 vCPUs to 16 vCPUs:

::code-wrapper{language="shell"}
```shell
$ uptime
 14:22:01 up 41 days,  load average: 18.40, 17.95, 17.50
$ nproc
4
$ vmstat 1 2
procs -----------memory---------- ---swap-- -----io---- -system-- ------cpu-----
 r  b   swpd   free   buff  cache   si   so    bi    bo   in   cs us sy id wa st
 1  0      0 412000  92000 8400000   0    0    12    40  400  900  8  2 89  1  0
 0 17      0 408000  92000 8404000   0    0   840 19400 1200 3100  6  3 18 73  0
```
::

Why will upgrading from 4 vCPUs to 16 vCPUs waste money and fail to fix latency, and what command pinpoints the real culprit?

<details>
<summary>Answer</summary>

Look at sample 2 of `vmstat`: `r=0` (zero threads waiting for CPU!) while `b=17` (17 threads stuck in uninterruptible `D` sleep) and `wa=73` (73% of CPU capacity sitting idle waiting on disk writes, `bo=19400`). Linux includes `D`-state I/O-blocked threads in the load average, creating a `18.40` load even though `us+sy` CPU usage is only `9%`.

Adding 12 more idle vCPUs will do nothing. Inspect disk latency and the offending writer process instead:

::code-wrapper{language="bash"}
```bash
iostat -xz 1 3   # check await and %util per block device
sudo iotop -oPa  # identify the exact PID saturating disk writes
```
::

</details>
