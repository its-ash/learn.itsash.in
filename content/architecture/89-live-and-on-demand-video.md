---
title: "Live and on-demand video"
description: "Choose segment size under a playback delay budget."
section: "Design challenges"
tags: ["design challenges", "encoder", "packager", "cdn", "adaptive player"]
---

# Live and on-demand video

Imagine streaming a sold-out stadium concert live to **1.5 million concurrent fans** across fiber smart TVs, congested 4G commuter trains, and rural Wi-Fi—with an instant full-quality replay available the minute the encore ends. Naive setups push one high-bitrate 1080p stream directly from an origin server or chop segments without aligning keyframes across quality levels. Within 30 seconds, 40% of mobile viewers freeze in endless spinner rebuffering because they cannot sustain `6–8 Mbps`, players switching down to `480p` display green macroblock corruption because keyframes don't line up, 1.5 million simultaneous playlist refreshes bypass the CDN and vaporize your origin S3/packager tier, and a 5-second stadium fiber cut leaves a permanent black hole in the paid on-demand replay!

Cutting the glass-to-glass delay to a useful bound: naive full-segment HLS pays ≈ 8 seconds end to end; the keyframe-aligned design spends six stages that sum to ≈ 2.9 seconds — without sacrificing `2.0s` keyframe compression efficiency.

A Principal Architect designs live and VOD streaming as a **keyframe-aligned, Origin-Shielded HTTP Adaptive Bitrate (ABR) pipeline** paired with **local venue store-and-forward recording**. Every live second passes through an explicit latency vs request-rate trade-off: **closed GOP (Group of Pictures) alignment** lets players switch bitrates mid-song invisibly, **atomic segment-before-manifest publishing** eliminates cached `404` edge holes, **Tiered Origin Shielding + request collapsing** turns 1.5 million viewer requests into **1 single origin pull per segment**, and dual venue uplinks + local RAID NVMe capture heal the permanent VOD master cleanly even when live connectivity hiccups.

### Design Challenge Brief

Design a global live concert & immediate VOD replay architecture supporting **1.5 million peak concurrent viewers** (`120,000` per regional edge cluster) under a **3–6 second glass-to-glass latency budget** with `<0.3%` rebuffer ratio:

- **Adaptive Bitrate (ABR) Ladder**: Serve viewers ranging from `128 Kbps` audio-only / `800 Kbps` congested cellular up to `12 Mbps` 4K smart TVs without startup delay or visual glitches on quality switches.
- **Venue Uplink Resilience & Clean Replay**: A 5-second stadium uplink drop must not crash active video players (insert live slate + discontinuity cleanly) and must be healed automatically for the permanent VOD replay archive.
- **Origin Protection**: 1.5 million players polling live manifests and media segments every `1–2 seconds` must never leak a cache-miss stampede back to the live packager.
- **Dependency Removal Exercise**: Sketch contribution, transcoding, packaging, CDN shielding, and VOD healing; define write ownership of manifests vs immutable segments; calculate peak edge egress bandwidth and HTTP RPS; and remove one dependency (such as Primary Venue Fiber Uplink A or one Regional Cloud Transcoder) to prove hitless failover and verified recovery.

### Quick Thought Experiment

Before reading the reference walkthrough, ask yourself: **If you cut your HLS/DASH video segment duration from `6 seconds` down to `1 second`, does that alone guarantee 1-second glass-to-glass live latency?**

<details>
<summary>Check your reasoning</summary>

No! Segment duration is only one slice of a **six-stage serial latency budget**: camera/encoder lookahead (`150–400 ms`), SRT contribution ARQ buffer (`250 ms`), cloud transcoder GOP buffering (`1,000 ms`), manifest publish + CDN TTL/poll interval (`500–1,000 ms`), and the **client player's jitter buffer** (standard HLS players buffer **3 full segments** = `3.0 seconds` before starting playback to absorb network jitter!). Worse, chopping full segments to `0.5–1.0s` forces frequent IDR keyframes that inflate bitrate by `25–35%` and multiply CDN RPS `6×`. Achieving sub-3s latency cleanly requires **LL-HLS / LL-DASH (`2.0s` segments sliced into `0.5s` CMAF addressable chunks + blocking playlist reload)** so keyframes stay `2.0s` apart while players buffer just `1.5–2.5s` of chunks!

</details>

<details>
<summary>Compare your design</summary>

::request-flow{notes="Generate quality variants sharing keyframe boundaries.|Publish each completed segment before advertising it.|Share segment bytes across viewers close to demand.|Adapt quality using measured delivery speed and buffer depth." actions="Encode,Publish,Stream,Record" fork="2" branch="Replay archive" reason="Keep segments for later" steps="Encoder/Packager/CDN/Adaptive player"}
::

::scale-bars{title="LL-HLS glass-to-glass latency share" bars="Venue encode,5,0.15 seconds|SRT ARQ buffer,9,0.25 seconds|Cloud GOP encode,12,0.35 seconds|CMAF part emit,18,0.50 seconds|Edge push,3,0.08 seconds|Player part buffer,53,1.5 seconds"}
::

For LL-HLS with `2.0s` segments sliced into `0.5s` CMAF parts, these shares sum to the ≈ 2.9 seconds budget; naive full-segment HLS pays ≈ 8 seconds because the player buffers three full segments instead of three 0.5-second parts.

### Reference Architecture Walkthrough

1. **Dual-Path Contribution & Local Master Capture**: At the stadium, hardware encoders simultaneously write a pristine `50 Mbps` Mezzanine master onto local RAID NVMe disks **and** transmit two SMPTE-timecode-locked **SRT (Secure Reliable Transport)** streams (`250 ms` ARQ packet-recovery buffer) over physically diverse paths (Stadium Fiber ISP A + Cellular/Satellite Backup B) into Active-Active Cloud Ingest points (`Pipeline A` and `Pipeline B`).
2. **Keyframe-Aligned ABR Transcoding**: Cloud GPU/ASIC transcoders decode once and emit a **6-rung ABR ladder** (`4K@12Mbps`, `1080p60@6Mbps`, `720p60@3.5Mbps`, `480p@1.5Mbps`, `360p@800Kbps`, `Audio@128Kbps`) with **locked closed GOPs** (`exact 2.000s` IDR keyframe interval, `sc_threshold = 0` to forbid unaligned scene-cut keyframes, identical PTS timestamps across every rung).
3. **Atomic Unified CMAF Packaging**: The Packager writes unified **CMAF (`fMP4`)** `2.0s` segments (`0.5s` CMAF parts for LL-HLS/LL-DASH) encrypted once with CBCS so Apple HLS and MPEG-DASH share **100% identical cached segment files**. Each `.m4s` segment flushes completely to Origin RAM/S3 **before** the referencing `.m3u8` / `.mpd` manifest updates atomically.
4. **Dependency Removal & Recovery (Cutting Primary Venue Fiber or Losing Pipeline A)**:
   - **Failure Detection**: SMPTE 2022-7 / SRT receiver detects missing sequence packets on Fiber A within `50 ms` (or CDN Origin Shield detects `Pipeline A` manifest staleness `>1.5s`).
   - **Blast Radius Control**: Contribution fails over hitlessly to Backup Uplink B using timecode-aligned frames. If *both* venue uplinks black out for `6 seconds`, the Cloud Transcoder automatically emits pre-encoded `"Stand By"` slate segments with `#EXT-X-DISCONTINUITY` so all 1.5 million player clocks stay alive without crashing! If `Pipeline A` dies, CDN Origin Shield steers mid-stream to timecode-synchronized `Pipeline B`.
   - **Verified Recovery**: Post-concert (or in background as uplink recovers), the venue's local NVMe capture agent uploads the exact missing mezzanine time-range `[t1..t2]`, transcodes matching GOP segments, splices out the temporary discontinuity slate, and publishes the verified glitch-free VOD master (`#EXT-X-ENDLIST`).

</details>

## Production Topology & Component Wiring

### 1. Venue Edge & Dual-Path Contribution (Hardware Encoder → SRT/RIST Ingest)
- Replaces legacy TCP-based RTMP over WAN (where `1%` packet loss across a `60 ms` path triggers TCP congestion collapse and multi-second encoder buffer stalls) with **UDP-based SRT (`latency = 250ms`, AES-256)** across two diverse physical carriers plus local dual-SSD mezzanine recording.

### 2. Timecode-Locked Active-Active Transcoder & CMAF Packager Fleet
- `Pipeline East` and `Pipeline West` lock segment numbering and PTS timestamps directly to embedded **SMPTE epoch timecodes** (`seg_id = floor(pts_seconds / 2.0)`), ensuring `seg_01042.m4s` from `Pipeline West` is a drop-in segment-boundary replacement if `Pipeline East` fails mid-chorus!
- Demuxes audio (`English Stereo`, `Spanish`, `Dolby Atmos`) from video rungs so adding 4 audio tracks doesn't duplicate heavy `12 Mbps` 4K video segments `4×`.

### 3. Tiered Origin Storage (NGINX `tmpfs` RAM-Disk + S3 Durable DVR/VOD)
- The live working set (`last 120 seconds` across all 6 video rungs + audio = only `~360 MB`!) serves directly from **NGINX `tmpfs` RAM-disk** in `<0.5 ms`, while an async archiver streams every closed segment to **Amazon S3 / R2** for 2-hour live DVR rewind and permanent VOD storage.

### 4. Multi-CDN Edge Fleet + Regional Origin Shields
- **300+ Global CDN Edge PoPs** across **2+ CDNs** (for example, Cloudflare + Fastly/CloudFront steered dynamically via real-time client QoE telemetry) cache immutable `.m4s` media segments (`max-age=31536000, immutable`) and short-lived manifests (`max-age=1, stale-while-revalidate=2`).
- Every Edge PoP funnels cache misses through **2 Regional Origin Shields** configured with **Request Collapsing (`proxy_cache_lock on`)**—collapsing `1.5 million` viewer pulls down to **`4` upstream HTTP fetches**!

### 5. Client ABR Controller & Real-Time QoE Telemetry Plane
- Players use a **BOLA + Throughput hybrid ABR algorithm** (weighing both harmonic-mean chunk download speed and current forward buffer seconds) and emit `10-second` lightweight QoE beacons (`TTFF`, `rebuffer_ms`, `current_rung`, `cdn_pop`, `http_status`) to **Kafka → ClickHouse** for automated Multi-CDN traffic steering.

### Write Ownership Summary

| Artifact | Single Authoritative Writer | Storage & Cache TTL | Mutability & Failover Rule |
| :--- | :--- | :--- | :--- |
| **Venue Mezzanine Master** | Stadium Hardware Recorder | Local RAID NVMe → Post-Show S3 | Immutable ground truth for VOD healing |
| **Live CMAF Segment (`.m4s`)** | Active Regional Packager | Origin RAM-Disk + S3 (`1 year immutable`) | Written & flushed **before** manifest update |
| **Live Manifest (`.m3u8`/`.mpd`)** | Active Regional Packager | Origin RAM (`max-age=1, swr=2`) | Atomic POSIX rename after `.m4s` flush |
| **Final Healed VOD Manifest** | Post-Event VOD Stitcher | S3 + CDN (`max-age=3600`) | Replaces live slate ranges + appends `#EXT-X-ENDLIST` |

## Technology Choices & Critical Parameters

| Component | Production Choice | Critical Operational Parameters | What Happens at the Limit |
| :--- | :--- | :--- | :--- |
| **Contribution Link** | SRT (UDP + ARQ) / RIST | `latency = 250ms`, `maxbw` headroom `+25%`, SMPTE 2022-7 dual-link hitless merge | TCP RTMP stalls `1–4 seconds` on `0.8%` WAN packet loss, draining cloud transcoder buffers into live rebuffering. |
| **ABR Transcoder** | FFmpeg / NVENC / AWS MediaLive | Closed GOP (`+cgop`), `sc_threshold = 0` (no scene-cut keyframes!), exact `2.000s` IDR alignment across all 6 rungs | Scene-cut extra keyframes misalign rung timestamps, causing frozen/garbled frames on every mobile ABR down-switch! |
| **Low-Latency Packaging** | Unified CMAF (`fMP4`) + LL-HLS / LL-DASH | `2.0s` segments + `0.5s` CMAF parts (`#EXT-X-PART`), blocking playlist reload, single CBCS encryption | Using `0.5s` full IDR segments instead of CMAF parts bloats video bitrate `+30%` (`+2.2 Tbps` CDN cost!) and quadruples RPS. |
| **Origin Shield** | CDN Origin Shield + NGINX `tmpfs` | `proxy_cache_lock on`, `proxy_cache_lock_timeout 3s`, **`404 / 5xx` negative cache TTL = `0s`**, cookie auth (no URL token keys!) | Default `60s` CDN negative caching of one premature `404` locks out all 1.5M viewers for a full minute! |
| **Pre-Show DRM Licensing** | Widevine / FairPlay License Pool | Pre-fetch session DRM license during `30-min` lobby countdown (`max 2,000 RPS` steady vs `500,000 RPS` spike) | Waiting until `20:00:00` first song frame to fetch uncacheable DRM licenses DDOSes the license tier into `98%` playback failure. |

## Capacity & Sizing Math

Let us compute exact production numbers for **1.5 million concurrent viewers** (`120,000` in one regional cluster) streaming our 6-rung `2.0-second` CMAF ladder:

| Sizing Dimension | Formula & Multiplier Breakdown | Concrete Production Target |
| :--- | :--- | :--- |
| **Weighted Average Bitrate** | `10%@12M + 45%@6M + 25%@3.5M + 12%@1.5M + 6%@0.8M + 2%@0.13M` (+ framing) | **`~5.0 Mbps` (`625 KB/s`) average per viewer** |
| **Peak Global CDN Egress** | `1,500,000 concurrent viewers × 5.0 Mbps` | **`7.5 Tbps` (`937.5 GB/s`) across Multi-CDN PoPs!** |
| **Total Concert Data Transfer** | `937.5 GB/s × 9,000s` (`2.5-hour` concert) | **`8.44 Petabytes` delivered from edge caches** |
| **Regional Cluster RPS (`120k`)** | `120k viewers ÷ 2.0s` = `60k video seg/s` + `60k audio seg/s` + `60k manifest/s` | **`180,000 HTTP RPS` regional (`2.25M RPS` global)** |
| **Segment Halving Cost (`1s` / `0.5s`)** | Cutting `2.0s → 0.5s` full segments quadruples RPS & adds `~30%` IDR bitrate tax | **`9.0M RPS` & `+2.25 Tbps` wasted bandwidth (Use CMAF parts!)** |
| **Origin Packager Write Rate** | `6 video + 2 audio segments + 7 manifests` every `2.0s` (`~24 Mbps` total ladder) | **`7.5 files/s` & `3.0 MB/s` (`24 Mbps`) origin write!** |
| **Shielded Origin Egress** | `2 CDNs × 2 Regional Shields × 24 Mbps` ladder (`proxy_cache_lock` collapsing) | **`96 Mbps` origin egress (`99.9987%` CDN offload!)** |
| **2-Hour DVR & VOD Archive** | `3.0 MB/s × 7,200s` (`2h` full 6-rung ladder fits 100% in 1 `64 GB` RAM-disk!) | **`21.6 GB` total for the entire 4K multi-rung concert** |

### Worked Venue Fiber Cut & Seamless VOD Healing Timeline

Trace how the dual-path live pipeline and local stadium recorder turn a catastrophic 8-second stadium carrier outage into an invisible viewer experience and a flawless permanent VOD replay:

| Concert Timestamp | Stadium & Cloud Ingest Event | What `1.5 Million` Live Viewers Experience | What Happens to Permanent S3 Replay Archive |
| :--- | :--- | :--- | :--- |
| **`21:14:00.000`** | Normal show (`seg_2220.m4s`, SMPTE `01:14:00:00`); local RAID NVMe recording `50 Mbps` master | Crystal-clear ABR playback (`2.8s` behind stage) | `seg_2220.m4s` archived cleanly across all 6 rungs |
| **`21:14:02.100`** | Backhoe severs Stadium Fiber A **and** local cellular tower overloads (`8s` total uplink blackout!) | Players finish buffered `2.5s` of CMAF chunks smoothly | Venue NVMe recorder keeps capturing `01:14:02..01:14:10` locally |
| **`21:14:03.600`** | Cloud Transcoder detects `1.5s` input starvation → auto-emits `#EXT-X-DISCONTINUITY` + live concert slate (`seg_2221..2224`) | Brief `"Live Signal Recovering"` slate with unbroken timeline clock (`0` player crashes!) | `seg_2221..2224` flagged `SOURCE=SLATE_GAP` in Stitch Metadata DB |
| **`21:14:10.200`** | Backup Starlink/5G Bonded Uplink B locks; Cloud Transcoder emits `#EXT-X-DISCONTINUITY` + live stage audio/video (`seg_2225`) | Live concert resumes automatically without page refresh! | Background agent begins trickling missing `8s` mezzanine clip from venue NVMe |
| **`22:32:00.000`** | Show ends; VOD Healer transcodes uploaded `8s` mezzanine clip with exact closed GOP boundaries, swaps `seg_2221..2224`, writes `#EXT-X-ENDLIST` | On-demand replay viewers watch the entire guitar solo with **zero slate and zero glitch!** | Checksummed permanent VOD master locked on S3 + Multi-CDN |

### Glass-to-Glass Latency Budget Breakdown (`Standard HLS` vs `LL-HLS CMAF`)
- **Standard `2.0s` HLS (`~7.5s` delay)**: Venue Encode (`0.15s`) + SRT ARQ (`0.25s`) + Cloud GOP Encode (`1.0s`) + Full `2.0s` Segment Close (`2.0s`) + CDN Poll (`0.5s`) + Player 3-Segment Buffer (`3 × 1.2s..2.0s ≈ 4.0s`) = **`~7.9 seconds`**.
- **LL-HLS `2.0s` Segments / `0.5s` CMAF Parts (`~2.8s` delay)**: Venue Encode (`0.15s`) + SRT ARQ (`0.25s`) + Chunked GOP Encode (`0.35s`) + `0.5s` CMAF Part Emit via Blocking Playlist Reload (`0.50s`) + Edge Push (`0.08s`) + Player 3-Part Buffer (`3 × 0.5s = 1.50s`) = **`~2.83 seconds`**—without sacrificing `2.0s` keyframe compression efficiency!

### End-to-End Viewer Segment Pull Latency Budget (`Edge Hit` vs `Shield Collapse`)

- **Edge PoP Cache Hit (`99.8%` of Viewer Pulls)**: TLS 1.3 Resumed Socket + Edge NVMe/RAM Slice Send (`750 KB` 720p segment @ `20 Mbps` viewer link) = **`~1.2 ms` TTFB / `~300 ms` full segment transfer** (`6.6×` faster than the `2,000 ms` real-time playback budget).
- **Edge PoP Cold Miss (`0.2%` First-Millisecond Arrival)**: Edge PoP (`0.5 ms`) → Regional Origin Shield `proxy_cache_lock` Coalesce (`8.0 ms` backbone RTT) → NGINX `tmpfs` RAM-Disk Origin (`0.4 ms`) = **`~17.5 ms` TTFB** with **zero S3 disk I/O latency** on the hot live edge!

## Failure Modes: What Happens When You Skip This

### 1. Manifest-Before-Segment Publish Race + `404` Negative Caching
- **Trigger**: Packager writes `seg_00950.m4s` asynchronously to S3 while immediately updating `1080p.m3u8` (`15 ms` before S3 makes `seg_00950.m4s` readable).
- **Exact Cascade**: Edge PoPs immediately pull `seg_00950.m4s`, get `HTTP 404`, and cache that `404` for the CDN's default `60-second` negative TTL. Every viewer on `1080p` (`675,000` fans!) fails segment load simultaneously, triggering a massive down-switch stampede onto `720p` and freezing playback globally!
- **Architectural Fix**: Always flush and verify complete segment availability **before** atomic manifest rename (`mv playlist.tmp playlist.m3u8`), and explicitly set CDN/Shield `404` and `5xx` negative cache TTLs to **`0 seconds`**.

### 2. Uncollapsed Live Manifest Poll Stampede
- **Trigger**: Live `.m3u8` playlists expire every `1 second` (`max-age=1`). At `t = 100.000s`, cache entries expire across 300 global PoPs without `proxy_cache_lock` or `stale-while-revalidate`.
- **Exact Cascade**: During the `35 ms` Origin takes to respond, `75,000` concurrent player manifest requests punch straight through expired edge caches to Origin, saturating Origin TLS/CPU, raising Origin response time to `2,000 ms`, and widening the cache-miss window into complete collapse.
- **Architectural Fix**: Enable **Request Collapsing (`proxy_cache_lock on`)** + **`Cache-Control: public, max-age=1, stale-while-revalidate=2`** at both Edge PoPs and Regional Origin Shields so stale manifests serve in `0.2 ms` while **1 background socket** refreshes Origin.

### 3. Per-Viewer Query-String Auth Destroying CDN Cache (`0% Hit Ratio`)
- **Trigger**: Backend signs segment URLs with user-specific query tokens (`seg_412.m4s?uid=8812&sig=99a1...`) while leaving default CDN query-string cache keys enabled.
- **Exact Cascade**: Every single viewer gets a distinct cache key! CDN byte hit ratio plunges from `99.998%` to **`0.0%`**, forwarding **`7.5 Tbps` (`937.5 GB/s`)** directly onto your cloud VPC and S3 buckets—vaporizing your origin in `<1 second`.
- **Architectural Fix**: Authenticate playback using **path-scoped Signed Cookies** (`/live/concert-2026/*`) or validate and **strip** auth query parameters inside a CDN Edge Worker *before* cache-key lookup.

### 4. Unaligned Scene-Cut Keyframes Freezing ABR Down-Switches
- **Trigger**: Stage strobe lights trigger FFmpeg's default scene-cut detector (`sc_threshold = 40`) on the `1080p` rung at `t = 82.4s`, while `480p` emits its scheduled keyframe at `t = 84.0s`.
- **Exact Cascade**: When a train rider's bandwidth drops and the player switches from `1080p` (`seg 41` ended at `82.4s`) to `480p` (`seg 42` starts at `84.0s`), `1.6 seconds` of timeline vanishes—causing decoder stutter, A/V desync, or fatal MSE (`MediaSource Extensions`) buffer exceptions.
- **Architectural Fix**: Disable adaptive scene-cut keyframes (`-sc_threshold 0 -flags +cgop`) and slave all encoder rungs to exact frame-locked keyframe intervals from the single decoded mezzanine input.

## 💡 Tips & Tricks

- **Audio-Only Survival Rung**: Always include a `128 Kbps` AAC/Opus audio-only variant at the bottom of your master manifest. Viewers walking through weak cellular zones keep hearing uninterrupted live music with a concert artwork slate instead of dead silence and a spinning loader.
- **Fast First-Frame Startup (TTFF `<600 ms`)**: Order the `720p (3.5 Mbps)` or `480p (1.5 Mbps)` variant **first** in the master `.m3u8` playlist. Players always probe the top-listed variant on cold start—starting at `3.5 Mbps` paints video in `<500 ms` and steps up to `4K` on segment 2, whereas listing `4K (12 Mbps)` first adds `2.5+ seconds` of black-screen buffering on mobile!
- **Pre-Warm DRM Licenses in the Waiting Room**: Stream a low-bitrate animated countdown loop in the virtual lobby `30 minutes` before showtime encrypted under the **exact same session DRM Key ID (`KID`)** as the main concert. All `1.5 million` devices acquire their Widevine/FairPlay licenses peacefully over 30 minutes instead of DDOSing the DRM cluster at `20:00:00`!
- **Multi-CDN Mid-Stream Steering**: Never hardcode a single CDN domain (`cdn1.concert.com`) inside segment URLs. Use relative segment paths (`../1080p/seg_412.m4s`) inside manifests so switching the player's manifest base URL from `cdn-a.concert.com` to `cdn-b.concert.com` seamlessly moves all subsequent segment fetches away from a degraded ISP peering route!
- **Visual Canary Monitoring**: HTTP `200 OK` checks miss black frames and muted audio! Run automated headless players decoding live edge streams every `5 seconds` to alert on frozen video luma checksums or `-60 dBFS` silent audio tracks.

- **Broadcast Telemetry Health**: Track segment delivery time ratio (`Segment_Duration / Download_Time`, which must stay `>= 1.8×` on p95 clients to hold buffer safety), CDN Origin Shield collapse efficiency (`Edge_Requests / Origin_Pulls`), and audio-to-video PTS delta (`must stay within ±25 ms`) on a single live war-room dashboard.

## ⚠️ Edge Cases & Gotchas

- **AAC Audio Sample Frame Drift (`21.333 ms` Trap)**: Video at `60 fps` divides `2.000s` cleanly (`120` frames), whereas `48 kHz` AAC audio frames contain `1,024` samples (`21.3333... ms` → `93.75` frames per 2 seconds!). Never round audio `#EXTINF` segment tags to integer `"2"`—always emit exact floating-point `#EXTINF:2.005333` durations and accurate `fMP4 tfdt` media decode timestamps so a 3-hour concert never drifts `500 ms` out of lip-sync!
- **Halftime / Encore SSAI Ad-Stitch Storm**: Personalized Server-Side Ad Insertion (SSAI) makes per-viewer manifests uncacheable at `t = intermission`, firing `1.5 million` simultaneous requests to your Manifest Stitcher and Ad Decision Server (`VAST`). Pre-transcode all ad creatives to match your exact concert CMAF codec/timescale ahead of time, enforce a strict `120 ms` ad-auction timeout with instant house-ad fallback, and keep underlying ad `.m4s` segments 100% CDN-cached.
- **DVR Rewind Cutoff at Concert End**: When the live show finishes at `22:30`, tens of thousands of time-shifted viewers are still watching `15–45 minutes` behind live edge! Keep the rolling live DVR segments and manifests intact on S3/CDN for at least `6 hours` post-event while publishing the permanent healed VOD replay URL separately.
- **LL-HLS Blocking Reload Connection Limits**: In Low-Latency HLS, clients issue HTTP/2 `GET playlist.m3u8?_HLS_msn=951&_HLS_part=2` *before* part 2 exists, blocking up to `500 ms` until release. Verify your CDN natively coalesces identical `_HLS_msn/_HLS_part` blocking waits at the Edge PoP—forwarding `1.5M` held long-polls directly to NGINX origin will exhaust origin sockets instantly.
- **Browser Tab Background Throttling**: Desktop users who background a concert tab to check chat still stream `12 Mbps` 4K video nobody is looking at! Detect Page Visibility API (`document.hidden` for `>30s`) in the web player to temporarily cap max ABR selection at `480p / Audio` until the tab returns to foreground, saving `20–30%` peak CDN egress bills.

## 🧠 Spot the Architecture Flaw

A media company prepares for a **500,000-viewer** live championship broadcast (`average bitrate 5 Mbps` → `2.5 Tbps` edge traffic, `2-second` HLS segments). They configure CloudFront CDN in front of an AWS S3 + NGINX packager origin, and to prevent piracy they append a unique per-viewer JWT to every segment URL inside personalized playlists (`https://cdn.stream.tv/live/1080p/seg_104.m4s?jwt=eyJhbGci...`) **without** configuring the CDN cache policy to strip the `jwt` query parameter from the cache key after edge validation. Additionally, their DRM license endpoint runs on **4 pods capable of 500 license signings/sec each (`2,000 RPS` total)**, triggered only when live encrypted frames begin at `20:00:00`.

Calculate **both** production explosions that occur at `20:00:00` and state the exact architectural fixes.

<details>
<summary>Check your reasoning</summary>

1. **0.0% CDN Cache Hit Ratio (`2.5 Tbps` Direct Origin Hammer!)**: Including each viewer's unique `?jwt=...` in the CDN Cache Key makes `seg_104.m4s?jwt=Alice` and `seg_104.m4s?jwt=Bob` look like **500,000 distinct uncached objects**! Cache hit ratio collapses to **0%**, sending all `500,000 / 2s = 250,000 segment requests/second` and **`2.5 Tbps` (`312.5 GB/s`)** straight past the CDN into S3/NGINX origin—exceeding cloud VPC/S3 egress ceilings by `25–100×` and blacking out the stream in `<2 seconds`!
2. **DRM License Cluster Meltdown (`250×` Overload at Kickoff)**: At `20:00:00`, all `500,000` waiting players detect the `#EXT-X-KEY` DRM transition simultaneously and fire `~500,000` uncacheable `POST /drm-license` requests against a `2,000 RPS` backend—causing `99%+` license timeouts and black screens for over 4 minutes.
- **The Fix**: (1) Switch segment authorization to **path-scoped Signed Cookies** (or validate `?jwt` inside a CDN Edge Function and **strip all auth query strings from the Cache Key**) behind an **Origin Shield (`proxy_cache_lock on`)**, restoring `99.999%` cache offload (`<100 Mbps` origin egress). (2) Encrypt the pre-show waiting-room stream (`19:30–20:00`) using the **same session DRM Key ID** so all `500,000` players pre-fetch and cache their DRM licenses smoothly across 30 minutes before kickoff!

</details>

**Related lesson** · [Stateless sessions](/architecture/18-stateless-sessions)
