---
title: "YouTube and video transcoding"
description: "Build a pipeline that can publish useful output early."
section: "Case studies"
tags: ["case studies", "upload", "durable source", "encoding jobs", "playback manifest"]
---

# YouTube and video transcoding

## Published engineering account

YouTube describes specialized video coding hardware developed to handle transcoding at scale. A single source can require multiple output formats and resolutions.

[Read the engineering source](https://blog.youtube/inside-youtube/new-era-video-infrastructure/)

## Independent design exercise

When creators upload **500+ hours of raw video every single minute**—ranging from shaky 15-second phone clips to 120 GB 8K 60fps ProRes documentaries—a naive "upload file $\rightarrow$ run one FFmpeg worker from start to finish $\rightarrow$ publish video" pipeline collapses immediately. Transcoding a 2-hour 4K video sequentially into seven resolutions (`144p` through `4K`) across three codecs (`H.264`, `VP9`, `AV1`) on a single CPU node takes **over 18 hours**. Creators staring at a `"Processing: 4%"` spinner for half a day abandon your platform, and a single worker crash at minute 115 loses two hours of burned compute.

A Principal Architect transforms video transcoding from a monolithic batch job into a **chunked, priority-tiered Directed Acyclic Graph (DAG)** powered by custom silicon ASICs (like YouTube's Argos VCUs) and spot CPU fleets:
1. **Intra-Video Parallelism (GOP Chunking)**: Split a 2-hour source file along exact Group-of-Pictures (GOP) keyframe boundaries into **1,800 independent 4-second chunks** so 500 parallel workers can encode the entire 2-hour movie in **under 45 seconds of wall-clock time**!
2. **Progressive Time-to-Publish**: Schedule a fast `360p / 720p H.264` preview rendition at **Urgent Priority** first so the creator gets a shareable, playable link within seconds, while computationally expensive `4K AV1` two-pass encodes run asynchronously in the background hours later *only* if the video actually attracts viewers!

The following flow and figures are illustrative.

::request-flow{notes="Accept the original video and return a stable upload ID.|Keep the source available until all required outputs are verified.|Split work by compatible segment and target quality.|List only the aligned renditions ready for playback." actions="Store,Encode,Publish,Preview,Publish" fork="2" branch="Preview encode" reason="Publish an early rendition" steps="Upload/Durable source/Encoding jobs/Playback manifest"}
::

::scale-bars{title="Transcode economics - upload triage vs wall clock" bars="AV1 bandwidth saving,30,~30% egress cut vs H264|Uploads under 100 views,70,60-80% barely watched|P0 ladder coverage,29,2 rungs live in seconds|Chunking wall-clock win,99,2h movie encoded in 45s"}
::

Quick thought experiment: Should your transcoding pipeline immediately encode every single newly uploaded video into **AV1** (which cuts streaming bandwidth by ~30% compared to H.264, at the cost of $8\times$–$15\times$ more compute cycles per minute of video)?

<details>
<summary>Check your reasoning</summary>

**Never unconditionally on upload.** On large user-generated video platforms, roughly **60–80% of uploaded videos receive fewer than 100 lifetime views**. Spending $12\times$ extra compute upfront to generate an AV1 ladder for a private home video viewed twice wastes massive data-center power and delays queue turnaround for active creators—you never recoup the encoding compute cost in CDN egress savings! Instead, encode **universal fast H.264 / hardware-VP9** on upload, track real-time view velocity (`views/hour`), and trigger expensive multi-pass **AV1** background jobs *only* once a video's projected egress bandwidth savings exceed its encoding compute cost.

</details>

## Production Topology & Component Wiring

A resilient, planetary-scale media ingestion and transcoding pipeline separates **resumable byte ingestion, sandboxed media probing/splitting, multi-priority DAG execution, and atomic manifest publication**:

1. **Resumable Upload Gateway & Durable Source Vault**:
   - **Wiring**: Creator Browser / Mobile App → Anycast Edge → **Stateless Resumable Upload Gateway (`HTTP PATCH Content-Range` / `tus` protocol)** → streaming `8–32 MB` chunks directly into **Multi-AZ Object Storage (`Durable Source Vault`)** while checkpointing committed byte offsets in **Spanner / PostgreSQL + Redis**.
   - **Guarantee**: If a creator's mobile 5G drops at `94%` of an `18 GB` 4K video, reconnect queries `HEAD` for the durable offset and resumes from the exact megabyte. Once upload completes, the source object is sealed immutable with a verified SHA-256 digest until all mandatory derivatives pass validation.
2. **Sandboxed Container Prober, Audio Demuxer & Scene/GOP Splitter**:
   - Commit emits a `video.uploaded` event onto **Apache Kafka**. Ephemeral **gVisor / Firecracker Prober Workers** inspect container headers without network or IAM privileges (neutralizing malformed `moov` bombs and `libavformat` CVEs).
   - The prober extracts the **continuous audio stream** into its own fast parallel branch (preventing chunk-boundary audio clicks/drift!), scans frame complexity and natural scene cuts, and outputs a **Deterministic Chunk Split Map** dividing the timeline into exact `2.0–4.0s` keyframe-aligned intervals.
3. **Priority-Tiered DAG Scheduler & Heterogeneous Compute Fleet**:
   - **DAG State Coordinator** fans out independent `(video_id, chunk_idx, codec, resolution)` tasks across isolated **Weighted Fair Queues** with per-creator concurrency caps (`max_inflight_chunks_per_creator = 64`):
     - **`P0` Urgent Preview Queue**: Encodes `360p + 720p H.264` on **Custom VCU ASICs / Dedicated Hardware Encoders** (`>= 4x real-time`) so creators get a live playable link in seconds—even before slow resolutions start!
     - **`P1` Standard HD Ladder Queue**: Encodes `1080p` / `1440p` `VP9` + `H.264` plus storyboard seek sprites and automatic speech-to-text captions.
     - **`P2` View-Velocity Backfill Queue**: Triggered asynchronously when **Kafka / Flink** view counters cross a popularity threshold (e.g., `> 500 views/hour`), running compute-heavy two-pass **per-shot convex-hull `AV1` and `4K HDR`** encodes across cheap **Preemptible / Spot CPU & AV1 ASIC pools**.
4. **Perceptual Verification Gate & Atomic Manifest Publisher**:
   - Every completed `.m4s` segment passes a **Segment Validator** checking container readability, exact presentation-timestamp (`PTS`) start/duration alignment across rungs, non-zero luma/chroma sanity (`SSIM/VMAF` sample check), and closed-GOP self-containment.
   - **Manifest Service** writes immutable versioned DASH (`.mpd`) and HLS (`.m3u8`) manifests to **Spanner / PostgreSQL + Edge CDN**: transitioning the video to `PLAYABLE` the instant `P0` (`360p/720p`) hits `100%` chunk completion, and atomically splicing `1080p` and `4K AV1` representation sets into the manifest as each higher rung reaches `100%` verified completion.

### Why Parallel Audio & Video Split-Muxing Is Non-Negotiable

Beginners frequently slice an uploaded `.mp4` into 4-second `.mp4` sub-clips containing *both* audio and video, run FFmpeg on each sub-clip independently, and stitch them back together. In production, that shortcut introduces audible glitches on every fourth second:

- **Frame-Boundary Mismatch**: Video at `30 fps` has frames every `33.333 ms` (`120 frames = 4.0000s`), whereas `48 kHz` AAC audio encodes `1,024-sample` MDCT windows (`21.333 ms` each: `187 frames = 3.9893s`, `188 frames = 4.0106s`), plus encoder priming delay (`1,024–2,112` leading silent padding samples!).
- **The Clean Production Architecture**: Demux audio **once** across the full file (transcoding stereo AAC + Opus tracks in `<1.5 seconds` total for a 30-minute video!), split *only* silent video frames along exact scene/GOP keyframe timestamps across `N` parallel video workers, and reference the separate continuous audio adaptation set and video adaptation sets cleanly via synchronized `PTS` timelines inside the DASH/HLS CMAF manifest.

## Technology Choices & Critical Parameters

Media pipelines live or die by GOP alignment, queue isolation, container atom handling, and hardware-vs-software codec trade-offs:

| Pipeline Stage | Technology / Mechanism | Exact Operational Parameters | Failure Consequence When Misconfigured |
| :--- | :--- | :--- | :--- |
| **Resumable Ingestion** | HTTP Resumable Upload + S3/GCS Multipart | Chunk size `8–32 MB`; session offset TTL `7 days`; `moov` atom fast-start relocation or index seek. | MP4 files from cameras often place the `moov` index atom at the **very end** of a `20 GB` file, blocking streaming demux until the final byte lands unless handled! |
| **Segment & GOP Alignment** | Closed-GOP Scene-Aligned Splitting | Closed GOP (`no B-frame references across chunk boundaries`); `keyint = 2s` or `4s` exact integer frame multiple across *all* resolution rungs (`120 frames @ 60fps`, `60 frames @ 30fps`). | Open GOPs or misaligned keyframe timestamps across `720p` and `1080p` cause decoder macroblock corruption, audio drift, or hard playback stalls during ABR quality switches! |
| **Priority Queue Scheduling** | Multi-Topic Kafka / Weighted Fair Queueing | `P0` reserved `>= 30%` guaranteed ASIC/CPU slots; per-tenant concurrency quota (`max_chunks_inflight_per_user = 64`); task lease timeout `60s`. | One studio batch-uploading 500 archival 4K movies floods a single FIFO queue with 1.2 million chunk tasks, delaying every normal creator's 30-second clip by 4 hours (head-of-line starvation). |
| **Codec & Tier Selection** | Hardware ASIC (VCU/NVENC) vs. Software (`SVT-AV1`) | `P0` upload: H.264/VP9 hardware encode (`>= 4x real-time`); `P2` viral threshold (`> 1,000 views/hr`): 2-pass `CRF` / convex-hull AV1 encode. | Running slow software AV1 (`0.15x real-time`) synchronously on `P0` requires `26x` larger server fleets and blows creator time-to-publish SLAs. |

Why do hyperscale video platforms build **custom Video Coding Unit (VCU) ASICs** instead of just renting more general-purpose x86/ARM CPUs?

1. **Silicon Area & Energy Efficiency (`20–33x` Advantage)**:
   - Motion estimation, discrete cosine/wavelet transforms, and CABAC entropy coding are fixed-function integer matrix operations. Dedicated silicon pipelines execute `VP9 / H.264 / AV1` block searches using `<5%` of the watts and rack space of software SIMD instructions on Xeon/EPYC cores.
2. **Idempotent Chunk State Machine (`deterministic_chunk_key`)**:
   - Every DAG worker writes outputs to a deterministic content path (`s3://renditions/{video_id}/{codec}_{height}p/seg_{00042}.m4s`) and performs an idempotent `UPSERT` on `(video_id, rendition_id, chunk_idx)` in the DAG state store.
   - If a slow straggler worker hangs at `45 seconds`, the DAG scheduler fires a **speculative backup execution (hedged retry)** on an idle worker without locking; whichever finishes first commits cleanly, preventing a single noisy VM from holding up an entire 2-hour movie's manifest!
3. **Fragmented CMAF (`fMP4`) Single-Copy Packaging**:
   - Modern pipelines encode video chunks into **Common Media Application Format (`CMAF` `.m4s`)** byte segments once, serving *both* Apple **HLS (`.m3u8`)** and MPEG-**DASH (`.mpd`)** manifests pointing to the **exact same `.m4s` files**—instantly cutting storage footprint by `50%` and doubling CDN edge cache hit density compared to legacy dual `.ts` + `.m4s` packaging!
4. **Two-Pass Chunk Rate Control via Probe Complexity Metadata**:
   - Because the initial fast prober already scanned spatial/temporal complexity across all 300 chunks of a upload, parallel `P1/P2` workers receive their target `CRF / VMAF` bitrate budget immediately without waiting for a serial whole-file Pass-1 scan!

## Capacity & Sizing Math

Let us size a **Global Creator Video Pipeline** handling **500 hours of new source video uploaded every minute** (`30,000 video-seconds arriving every wall-clock second`):

| Pipeline Metric | Unconditional Full-Ladder CPU Design | Popularity-Tiered ASIC + Spot DAG Design | Engineering Impact |
| :--- | :--- | :--- | :--- |
| **Raw Upload Ingress** | `840 Gb/s` (`9.07 PB/day` @ `28 Mb/s` avg master) | `840 Gb/s` (`9.07 PB/day` chunked direct to Object Vault) | Resumable byte-range sessions eliminate retry waste |
| **Stage-1 Baseline (`100%` of uploads)** | Encodes H.264 + VP9 + slow AV1 upfront | Fast `360p/720p/1080p` on **Hardware VCU ASICs** (`1,000` cards) | `40 video-s/s` per ASIC card (`750` min + `33%` peak margin) |
| **Stage-2 Viral AV1 + 4K (`Top 8%` uploads)** | Runs needlessly on `92%` unviewed long-tail | Triggered at view-velocity threshold on **`33,600` Spot vCPUs** | Covers **`>94%` of global watch-hours** at `8%` of AV1 compute! |
| **Equivalent Compute Footprint** | `620,000` continuous CPU cores | `1,000` VCU cards (`<15` racks) + `33.6k` elastic Spot cores | **`>90%` power and fleet cost reduction** |
| **Time-to-Playable (`20-min` 1080p vlog)** | `45–180 minutes` (serial file-level worker) | **`~8 seconds`** (`300` $\times$ `4s` GOP chunks across `60` `P0` slots) | Instant creator publish feedback loop |

Here is the step-by-step arithmetic behind the pipeline design:

1. **Ingestion Bandwidth & Daily Durable Source Storage**:
   - Average raw creator upload bitrate (mix of 1080p phone H.264 at `18 Mb/s` and 4K high-bitrate masters at `85 Mb/s`): **`28 Mb/s`** (`3.5 MB` per second of video duration).
   - `500 hours/minute` = `1,800,000 video-seconds/minute` = **`30,000 video-seconds uploaded every wall-clock second`**.
   - Sustained ingress bandwidth: `30,000 * 28 Mb/s` = **`840 Gb/s`** (`105 GB/s` = **`9.07 PB/day`** of raw uploaded masters).
2. **Transcoding Compute Slot Sizing (Naive Full-Ladder vs. Popularity-Tiered)**:
   - **Naive Approach** (encode all `30,000 video-s/s` immediately on CPUs into 6 H.264/VP9 rungs costing `1.5 vCPU-s` + 5 software AV1 rungs costing `14 vCPU-s` per video-second):
     - Minimum cores just to keep up (`1.0x`): `30,000 * 15.5` = **`465,000 continuous vCPUs`** (`620,000 vCPUs` with `1.33x` diurnal peak headroom).
   - **Principal Popularity-Tiered Architecture**:
     - **Stage 1 (`100%` of uploads on `P0/P1`)**: Encode `360p + 720p + 1080p` baseline on Hardware VCU ASICs (where 1 ASIC card processes **20 concurrent 1080p streams at `2x` real-time** = `40 video-s/s` capacity per card). Required ASIC cards: `30,000 / 40` = **`750 ASIC cards`** (**`1,000 cards`** with `1.33x` peak + maintenance headroom).
     - **Stage 2 (`Top 8%` of uploads crossing view-velocity threshold on `P2`)**: Run multi-pass AV1 + 4K HDR ladder on `2,400 video-s/s` using Spot CPUs / AV1 ASICs: `2,400 * 14` = **`33,600 preemptible vCPUs`**.
3. **Chunk Wall-Clock Turnaround Latency**:
   - A creator uploads a **20-minute (`1,200s`) 1080p vlog**. Split into **300 four-second closed-GOP chunks**, dispatched across `60` parallel `P0` worker slots running at `4x real-time` (`1.0s` wall-clock per `4s` chunk):
   - Total `720p` playable publish latency = `2s probe/split` + `(300 / 60) * 1.0s` encode + `1s manifest commit` = **`8 seconds` from upload completion to live global playback**!

## Failure Modes: What Happens When You Skip This

1. **Malformed Input / Media Parser Exploit & Memory Bomb → Fleet-Wide Worker Crash**
   - **Trigger**: An attacker (or corrupted camera SD card) uploads a `15 MB` MKV/MP4 file crafted with circular atom pointers, declares a `65536x65536` pixel frame dimension in the header, or triggers a heap buffer overflow in `libavformat` / `libvpx`.
   - **Exact Cascade**: Unsandboxed workers allocate `64 GB` frame buffers and OOM-crash—or suffer remote code execution with IAM credentials—and because the queue broker never receives an `ACK`, the unacknowledged poison job redelivers infinitely across every healthy worker in the cluster ("poison-pill fleet assassination").
   - **Architectural Fix**: Run every media probe and encode inside an ephemeral, zero-network, zero-IAM **gVisor / Firecracker microVM** with hard `cgroup memory.max` and wall-clock limits, feeding bytes via host pipes, and route any task exceeding **`max_delivery_attempts = 3`** straight to a **Dead-Letter Queue (DLQ)**.

2. **Audio/Video Drift & Frame-Rate Rounding Bugs Across Chunks**
   - **Trigger**: A creator uploads variable-frame-rate (`VFR`, e.g., phone screen recording fluctuating between `24fps` and `59.94fps`) video with `48 kHz` AAC audio (`1,024 samples = 21.333... ms` per audio frame, which never divides evenly into `4.000s` video GOP boundaries!). Naive workers transcode audio and video together inside each independent 4-second chunk and concatenate them.
   - **Exact Cascade**: Tiny `8–15 ms` audio padding gaps accumulate at every 4-second boundary; by minute 30 of an interview, audio lags lip movement by **4.5 seconds**, accompanied by audible clicks every 4 seconds!
   - **Architectural Fix**: **Never chunk-encode compressed audio alongside video chunks.** Demux and transcode the continuous audio stream as one seamless timeline independently, normalize VFR video timestamps onto a strict constant timebase, and align audio and video segments via exact presentation timestamps (`PTS`) in the DASH/HLS manifest.

3. **Partial Rendition Exposure in Live Manifest → 404 Playback Stalls**
   - **Trigger**: Workers write `1080p_chunk_001.m4s` through `1080p_chunk_150.m4s` to object storage while `chunk_042.m4s` is still retrying on a preempted Spot node, and the manifest generator prematurely lists the `1080p` rendition in `master.m3u8`.
   - **Exact Cascade**: Early viewers auto-upgrade to `1080p`, play smoothly for 2 minutes, and suddenly hit `HTTP 404 Not Found` at `02:48` (`chunk_042`), stalling the player permanently.
   - **Architectural Fix**: Maintain an atomic chunk-completion bitmap in the DAG state store (`completed_chunks == total_chunks` and all SHA-256 + PTS probes passed) and append each resolution rung into the immutable versioned playback manifest **atomically** only after 100% of its segments are verified durable.

4. **Premature Deletion of Raw Master Before Future Codec Re-Encodes**
   - **Trigger**: To save storage costs, an engineering team deletes the creator's uploaded `40 Mb/s` original master right after generating `H.264` derivatives. Three years later, they roll out `AV1` or `HDR` across their classic catalog.
   - **Exact Cascade**: Re-encoding an already lossily compressed `4 Mb/s H.264` derivative into `AV1` compounds compression artifacts ("generation loss" macroblocking), degrading visual quality while burning compute.
   - **Architectural Fix**: Retain verified creator source masters (or visually lossless mezzanine archives) in compacted cold/instant-archive tiers so future codec generations always transcode cleanly from first-generation pixels.

## 💡 Tips & Tricks

- **Performance**: Start **probing and chunk-transcoding *while* the creator is still uploading**! Once the first `32 MB` of a progressive/streamable upload lands (when container headers sit at the front), `P0` workers can finish encoding the first 3 minutes of `360p/720p` video *before* the user's upload progress bar even hits 100%, achieving near-zero perceived processing delay.
- **Cost**: Use **Per-Title / Per-Shot Convex-Hull Encoding**. Measure a lightweight complexity score (spatial/temporal motion entropy) on each 4-second scene chunk during the fast probe pass: encode static slide-deck lectures at `600 Kb/s` for 1080p and high-motion gaming clips at `6 Mb/s`, cutting both downstream storage and global CDN egress by `35–45%`.
- **Sizing**: Enforce **per-user / per-channel weighted fair-share scheduling** (`DRR` / Weighted Fair Queueing) across worker slots. Without per-tenant inflight chunk caps, an enterprise partner batch-importing `2,000` back-catalog episodes will monopolize `100%` of `P0/P1` workers while 10,000 individual creators wait behind one tenant!
- **Operations**: Track **`P99 Time-to-Playable` bucketed by video duration** (`<1 min Shorts`, `1–20 min Standard`, `>60 min Longform`) rather than raw queue depth. A backlog of 2 million `P2` AV1 backfill chunks is completely healthy as long as `P0` Time-to-Playable for a 1-minute Short stays `<6 seconds`.
- **Safety**: Checksum every decoded and re-encoded chunk boundary with **SSIM / VMAF perceptual quality sampling** (e.g., scoring 1 random frame per chunk). Hardware encoder firmware bugs occasionally emit all-green or zero-luma corrupted frames that still produce valid HTTP `200` MP4 files without crashing FFmpeg!
- **Latency**: Generate **low-bitrate audio + `240p/360p` video in a fused fast-start worker** for clips under `90 seconds` (Shorts/Reels) so zero-queue in-memory piping skips intermediate object-storage round-trips and publishes playable mobile clips in `< 2.5 seconds`.

## ⚠️ Edge Cases & Gotchas

- **End-of-File `moov` Atom Stall on Camera MP4s**: Standard DSLRs and mobile recorders write raw media (`mdat`) first and append the seek/frame index (`moov` atom) at the very end when recording stops. If your upload gateway streams straight into a pipe decoder without range-seeking the tail bytes once upload finishes (or rewriting `faststart` client-side), workers must buffer a `50 GB` file linearly on local disk before finding frame 1!
- **HDR-to-SDR Tone-Mapping Washout**: Phones increasingly shoot **10-bit Dolby Vision / HLG (`BT.2020`)** video by default. Feeding a 10-bit HDR master into a naive 8-bit `BT.709` SDR encoder pipeline without an explicit color-space tone-mapping filter produces washed-out, milky gray faces across every browser that lacks HDR support.
- **Anamorphic Pixel & Rotation Metadata (`90°` Vertical Video Trap)**: Smartphones often record portrait `1080x1920` video physically as landscape `1920x1080` sensors with a `rotation = 90` container display matrix tag. Stripping container metadata during chunk splitting without baking orientation transforms first flips every creator's vertical Short sideways!
- **Spot Instance Preemption Thunderstorms**: Cloud providers don't reclaim Spot instances one by one—they often reclaim **40% of a Spot pool in an AZ within 120 seconds**. Keep chunk durations short (`2–4s` so work-in-flight loss is negligible), listen to the cloud `SIGTERM` / instance-metadata 2-minute preemption notice to stop pulling new tasks, and maintain reserved baseline capacity on dedicated hardware/on-demand nodes for `P0` preview queues.
- **Thumbnail & Chapter Seek Sprite IOPS Burst**: Generating one preview thumbnail every 2 seconds on a 3-hour movie creates `5,400 tiny JPEGs`; storing and serving them individually creates massive object-store request overhead. Pack seek-bar thumbnails into tiled **Storyboard Sprite Sheets** (`10x10` grid per JPEG + WebVTT coordinate map) so scrubbing the timeline performs 1 single cached HTTP fetch!
- **Color-Subsampling (`4:2:2` / `4:4:4` Pro Masters) Decoder Incompatibility**: Professional cameras frequently upload `10-bit 4:2:2` H.264/HEVC files that hardware mobile and browser decoders reject outright (`MediaError` black screen). Always normalize output consumer playback ladders strictly to **`4:2:0` chroma subsampling** (`yuv420p` / `yuv420p10le`) with explicit profile/level tags in the manifest `CODECS` attribute!

## 🧠 Spot the Architecture Flaw

A video-course startup receives **60 new lecture uploads per minute** during university semester starts, averaging **30 minutes (`1,800s`) of 1080p video** per upload. Their pipeline pushes one job per uploaded file onto a **single FIFO RabbitMQ queue** consumed by **150 `8-vCPU` on-demand worker VMs**. Each worker downloads the entire 30-minute source file, runs a single FFmpeg command producing **five renditions simultaneously (`360p H.264`, `720p H.264`, `1080p H.264`, `720p AV1`, `1080p AV1`)** at an aggregate speed of **`0.25x real-time`** (taking **120 minutes** per 30-minute lecture), uploads all finished HLS segments at the very end, and marks the lecture playable.

Calculate why professors wait over 16 hours by afternoon, and show how chunking + priority tiering transforms the exact same compute budget.

<details>
<summary>Check your reasoning</summary>

**The Queue Backlog & Latency Collapse Math**:

1. **Arrival Rate Exceeds Service Rate ($48\times$ Underprovisioned)**:
   - Every single minute, **60 uploads** arrive, each requiring **120 worker-minutes** of compute = **`7,200 worker-minutes` of new work arriving every minute**!
   - Your 150 worker VMs only supply **`150 worker-minutes` of compute per minute** ($7,200 \div 150 = \mathbf{48\times}$ overload!).
   - After just 60 minutes of peak uploads (`3,600 lectures`), the FIFO queue holds `432,000 worker-minutes` (`7,200 worker-hours`) of work—meaning lecture #3,600 waits **$432,000 \div 150 = 2,880 \text{ minutes}$ (`48 hours`!)** before even starting, and even lecture #1 takes a minimum of **2 full hours** to publish because there is no intra-video chunk parallelism!
2. **All-or-Nothing Crash Penalty**: If a VM crashes at minute 118, all 5 renditions restart from minute 0.

**The Principal Fix**:
1. **Decouple Fast `P0` H.264 (`360p + 720p + 1080p`) from `P2` AV1**: Hardware-accelerated or fast H.264 (`2.5x real-time` across 3 rungs on GPU/VCU instances, or `1.5x real-time` on `8-vCPU` nodes) takes **20 worker-minutes** per 30-minute lecture instead of 120 (`6x` faster), and AV1 moves to an async off-peak Spot queue triggered only for courses with `>50 enrolled students`.
2. **GOP-Chunk into 450 four-second tasks**: Splitting each 30-minute lecture into 450 independent 4-second chunks across an autoscaled Spot + GPU/ASIC `P0` pool (`~1,200 fast slots` during the semester burst, scaling back down at night) publishes a playable `720p/1080p` lecture in **under 30 seconds** after upload instead of 48 hours!

</details>

**Related lessons** · [Memory and streaming](/architecture/49-memory-and-streaming) · [Synchronous vs asynchronous work](/architecture/35-synchronous-vs-asynchronous-work)

Keep this golden rule of media systems in mind: **decouple upload durability from playback latency, and decouple baseline playability from bandwidth-optimizing codecs.**
