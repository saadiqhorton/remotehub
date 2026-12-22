# SAA-361: guacd resource use and latency on the homelab

Measured 2026-12-22. Limits were committed first, in [thresholds.md](thresholds.md). Raw data is in
[results.jsonl](results.jsonl).

## Verdict

**Do not start a native-stream spike.** No breach that could be attributed to guacd survived the
settings tried. The case with 3-4 desktops all playing video is still open: it breached, could not
be attributed, and no setting was tried on it.

| Threshold | Result |
|---|---|
| L1 typing, one session | **Pass.** p95 43 ms VNC, 38 ms RDP (limit 150) |
| L2 typing with 4 sessions, no video | **Pass.** p95 45 ms VNC, 42 ms RDP |
| L2 typing while one video plays | VNC **breach at RemoteHub's defaults** (p95 197 ms), **fixed by guacd settings** (123 ms). RDP **borderline pass** (pooled p95 149.6 ms; one of three runs 191 ms) |
| L2 with 3-4 video sessions | **Breach, unresolved.** p95 590-970 ms (VNC, few keys); the runs hit the load limit |
| V1 video frame rate, one session | **Pass.** 21 fps VNC, 23 fps RDP (limit 15) |
| C1 idle guacd CPU | **Pass.** 0% |
| C2 typing guacd CPU | **Pass.** 1-2% for one session, about 5% for four |
| C3 guacd total CPU | Cannot be breached on one core. Video used 51-74% of it |
| M1 guacd memory, 4 sessions | **Pass.** 49 MiB VNC, 280 MiB RDP (limit 1 GiB) |

**What would fix the VNC breach.** `encodings` = `tight copyrect hextile raw`, `quality-level` = `3`,
`color-depth` = `24`: p95 111, 128 and 140 ms over three runs, 27 fps, and typing unchanged (p95
42 ms). This is not shipped here. RemoteHub cannot set `encodings` today, so it needs a small code
change. It was tested with TigerVNC only, at lower picture quality than the default.

**Why the defaults behave this way.** guacd's default VNC encodings at the pinned commit are
`zrle ultra copyrect hextile zlib corre rre raw` (`src/protocols/vnc/settings.c`), with no `tight`.
The manual says `quality-level` applies to `tight`, and `compress-level` to `tight` or `zlib`.
RemoteHub sends `compress-level=3`; changing it to 0, or adding `quality-level=3`, made no
measurable difference.

**What is still open.** Three or four desktops all playing video at once. One video session costs
guacd 55-60% of this core, so three or four would want roughly 1.7-2.4 cores if guacd did not slow
its frame rate to match. That is an estimate, not a measurement. It was not attributable here
(the targets and browser shared the same saturated core), no setting was tried on it, and no native
stream has been measured, so there is no evidence one would do better. If that workload matters,
measure it next with the targets and browser on another machine before deciding anything.

## Method

- **Path:** headless Chromium 141 (Playwright 1.56.1) → RemoteHub (commit `f077c2d`) → guacd
  (`remotehub/guacd:1.6.1-ecca029b`, the build pinned in `compose.yaml`) → disposable Debian trixie
  targets (TigerVNC 1.15.0; xrdp 0.10.1 with xorgxrdp 0.10.2).
- **Latency:** time from the page's `keydown` to the matching pixel change being readable on the
  RemoteHub canvas, checked once per animation frame. Random 200-500 ms gaps, nearest-rank
  percentiles, a key with no change in 3 s counts as lost.
- **Workload** (`latapp.c`): each key flips a 64x64 marker and draws a character. "Video" is 30 fps,
  640x360, photo-like frames with grain. Desktop size 1088x768. Frame rate is counted from markers
  under the video as seen on the canvas.
- **Cases:** `idle` 60 s; `typing1` one session; `typing4` four sessions all typing; `video1`,
  `video3`, `video4` video in every session, typing in the first. No-session baseline included.
- **Samples:** three runs each. Idle and typing used 150 keys per run. Video used 50 keys per run
  (150 pooled), a change from the plan so runs could finish under the load limit. `video3` and
  `video4` were tried once per protocol and not repeated, because they stopped on load.
- **CPU and memory:** cgroup v2 `cpu.stat` and `memory.stat` anonymous memory per container.
- **guacd parameters** under test are merged in by a test-only copy of `server/desktop-bridge.js`
  that `run.py` generates and mounts. No product code changed.

## Confinement, and how it biases the numbers

The host has 2 cores (i7-9700T under KVM) and about 5.8 GiB, and runs live services. Every test
container, the image builds and the driver script were pinned to **core 1**.

- guacd saw one processor and used one encoding worker thread (from its log).
- guacd and the server had the default CPU shares; targets and browser had half.
- Targets and browser competed with guacd for that core. In a real deployment neither runs on the
  host. In `video1` at defaults the VNC target used 22% of the core (RDP 8%) and the browser 20%.
  This makes latency worse and capacity look smaller, so 3-4 sessions here is a **lower bound**.
- Part of the gain from `tight` is that the VNC target itself got cheaper (22% to 5%), which helps
  only because it shares the core. `raw`, equally cheap for the target, reached p95 152 ms.
- Headless Chromium renders in software, and each session was its own tab that kept rendering.
- Targets are on the same Docker bridge: no LAN delay or bandwidth limit, so bandwidth-saving
  settings get no credit and `raw` looks better than it would over a network.
- Container engine processes and the live services were not pinned.

The host with the test stack stopped was about 5% busy. The harness stops the stack when the
1-minute load passes 4; the reading then overshot to at most 5.24 while containers stopped. The
first image build had no such guard, and the 5-minute load read 4.25 just after it.

## Other limits

- The latency excludes the keyboard, LAN and monitor. Hume's light-sensor tests found an app's own
  figure about 20 ms below what the sensor saw
  (<https://thume.ca/2022/05/15/latency-testing-streaming/>). Animation-frame sampling adds up to
  one frame of quantisation.
- No Windows target. Linux xrdp is not evidence for Windows RDP behaviour.
- One synthetic video size and content. Audio was not measured.
- `rdp video3` lost one key at the moment the stack was stopped; it is not counted as a
  guacd loss.
- "key-to-first-image" is meaningless while video streams, so it is left blank there.

## Settings tried (`video1`)

| Set | Parameters | p95 ms | fps |
|---|---|---|---|
| VNC default | `color-depth=16 compress-level=3` | 197 | 21 |
| vnc-depth8 | `color-depth=8` | 203 | 23 |
| vnc-compress0 | `compress-level=0` | 194 | 21 |
| vnc-quality3 | `quality-level=3` | 213 | 21 |
| vnc-lossless | `force-lossless=true` | 586 | 4 |
| vnc-raw | `encodings=copyrect raw` | 152 | 23 |
| vnc-tight | `encodings=tight ...` | 171 | 21 |
| vnc-tight-q3-depth8 | `tight`, `quality-level=3`, `color-depth=8` | 152 | 25 |
| **vnc-tight-q3** | `tight`, `quality-level=3`, `color-depth=24` | **123** | **27** |
| RDP default | graphics pipeline on | 150 | 23 |
| rdp-noaudio | `disable-audio=true` | 141 (within run spread) | 23 |
| rdp-nogfx16 | `disable-gfx=true color-depth=16` | 298 | 14 |
| rdp-lossless | `force-lossless=true` | 846 (stopped on load twice) | 4 |

Keep RDP as it is.

## Sources

- Apache Guacamole manual, VNC and RDP connection parameters:
  <https://guacamole.apache.org/doc/gug/configuring-guacamole.html>
- guacamole-server at `ecca029b13c36fc9dba0f7f6b897eaf952239c22`:
  `src/libguac/display.c` (one worker thread per available processor),
  `display-render-thread.c` (10-100 ms frames, waits for a lagging client),
  `display-worker.c` (PNG/JPEG/WebP choice, lossy quality falls from 90 to 30 as lag grows),
  `src/protocols/vnc/settings.c`, `src/protocols/rdp/settings.c`
- Latency bands: see [thresholds.md](thresholds.md)

## Repeat it

Needs Docker, Python 3, cgroup v2 and the guacd image from `docker compose build guacd`. It uses
project `rh-saa361`, its own volume and image tags, and publishes no ports.

```sh
python3 test/scripts/saa361/run.py up
python3 test/scripts/saa361/run.py run --runs 3 --video-keys 50 \
  --cases idle1,typing1,video1,idle4,typing4
python3 test/scripts/saa361/run.py run --runs 1 --video-keys 50 --cases video3,video4 --no-baseline
python3 test/scripts/saa361/run.py run --runs 3 --video-keys 50 --cases video1 --protocols vnc \
  --no-baseline --label vnc-tight-q3 \
  --params '{"vnc":{"encodings":"tight copyrect hextile raw","quality-level":"3","color-depth":"24"}}'
python3 test/scripts/saa361/run.py report
python3 test/scripts/saa361/run.py down
```

`SAA361_CORE` picks the core (default 1).

## Full tables

### Latency (ms) and video frame rate

Pooled over runs; "p95 by run" shows the spread between runs.

| set | protocol | case | runs | keys | p50 | p95 | p95 by run | max | lost | key-to-first-image p50 | fps per session, mean (min-max) |
|---|---|---|---|---|---|---|---|---|---|---|---|
| default | vnc | idle1 | 3 | 0 | - | - | - | - | 0 | - | - |
| default | vnc | typing1 | 3 | 450 | 32.8 | 42.9 | 42.2, 40.9, 43.6 | 64.8 | 0 | 24.5 | - |
| default | vnc | video1 | 3 | 150 | 132.5 | 196.6 | 218.8, 194.8, 192.8 | 241.1 | 0 | - | 20.8 (20.7-21.0) |
| default | vnc | idle4 | 3 | 0 | - | - | - | - | 0 | - | - |
| default | vnc | typing4 | 3 | 1800 | 34.1 | 44.7 | 44.4, 43.4, 46.4 | 76.8 | 0 | 25 | - |
| default | vnc | video3 | 0 (+1 failed) | 0 | - | - | - | - | 0 | - | - |
| default | vnc | video4 | 0 (+1 failed) | 0 | - | - | - | - | 0 | - | - |
| default | rdp | idle1 | 3 | 0 | - | - | - | - | 0 | - | - |
| default | rdp | typing1 | 3 | 450 | 30 | 38.1 | 37.7, 37.2, 39.4 | 67.3 | 0 | 20.6 | - |
| default | rdp | video1 | 3 | 150 | 98.2 | 149.6 | 143.1, 190.6, 129.7 | 291 | 0 | - | 23.2 (23.1-23.4) |
| default | rdp | idle4 | 3 | 0 | - | - | - | - | 0 | - | - |
| default | rdp | typing4 | 3 | 1800 | 31.1 | 41.8 | 41.8, 40.4, 43.9 | 109.8 | 0 | 21.1 | - |
| default | rdp | video3 | 0 (+1 failed) | 0 | - | - | - | - | 0 | - | - |
| default | rdp | video4 | 0 (+1 failed) | 0 | - | - | - | - | 0 | - | - |
| vnc-depth8 | vnc | video1 | 3 | 150 | 108.7 | 202.8 | 209.5, 181.9, 203.8 | 282.9 | 0 | - | 23.3 (23.0-23.9) |
| vnc-compress0 | vnc | video1 | 3 | 150 | 138.1 | 194.4 | 194.2, 220.2, 188.7 | 274.6 | 0 | - | 20.6 (20.5-20.6) |
| vnc-quality3 | vnc | video1 | 3 | 150 | 131.4 | 213.4 | 202.3, 200.8, 252.6 | 303.2 | 0 | - | 20.7 (20.6-20.8) |
| vnc-lossless | vnc | video1 | 3 | 150 | 444.1 | 585.8 | 557.7, 614.3, 582.8 | 631.2 | 0 | - | 3.9 (3.9-4.0) |
| rdp-nogfx16 | rdp | video1 | 3 | 150 | 199.2 | 297.8 | 336.9, 260, 302.8 | 411.1 | 0 | - | 13.6 (13.6-13.7) |
| rdp-lossless | rdp | video1 | 1 (+2 failed) | 50 | 566.8 | 845.5 | 845.5 | 1022.9 | 0 | - | 3.6 |
| rdp-noaudio | rdp | video1 | 3 | 150 | 99.3 | 140.8 | 135.5, 147.2, 155.7 | 295.6 | 0 | - | 23.3 (23.2-23.4) |
| vnc-tight | vnc | video1 | 3 | 150 | 108.5 | 171 | 192.6, 162.7, 171 | 373.5 | 0 | - | 20.5 (19.9-21.1) |
| vnc-tight-q3-depth8 | vnc | video1 | 3 | 150 | 88.6 | 152.4 | 145.9, 164.1, 152.4 | 257.7 | 0 | - | 24.9 (24.4-25.4) |
| vnc-tight-q3 | vnc | video1 | 3 | 150 | 73 | 122.5 | 110.7, 128.4, 140.1 | 195.8 | 0 | - | 27.3 (26.5-27.8) |
| vnc-raw | vnc | video1 | 3 | 150 | 94.3 | 151.7 | 151.9, 135.6, 158 | 225.6 | 0 | - | 23.3 (23.1-23.7) |
| vnc-tight-q3 | vnc | typing1 | 3 | 450 | 33.3 | 42.3 | 40.5, 42.7, 42.9 | 48.1 | 0 | 25.4 | - |

### CPU (% of one core) and memory (MiB anonymous, peak)

Mean over runs (min-max). "host" is % of both cores together; "thr" is the time a CPU cap held the container back.

| set | protocol | case | guacd CPU | guacd MiB | server CPU | server MiB | target CPU | target thr | target MiB | browser CPU | browser thr | host busy % | core busy % | peak load1 |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| default | - | nosession | 0 | 12 | 0 | 28 | 0 | 0 | 177 | 0 | 0 | 5 | 5 | 1 |
| default | vnc | idle1 | 0 (0-0) | 21 (21-22) | 0 (0-0) | 32 (29-34) | 0 (0-0) | 0 (0-0) | 181 (177-188) | 4 (4-4) | 0 (0-0) | 8 (7-8) | 9 (8-9) | 1 (1-1) |
| default | vnc | typing1 | 1 (1-2) | 21 (21-23) | 1 (1-1) | 33 (31-35) | 0 (0-0) | 0 (0-0) | 181 (178-188) | 6 (6-6) | 0 (0-0) | 10 (9-10) | 12 (12-13) | 1 (0-1) |
| default | vnc | video1 | 55 (55-55) | 23 (22-23) | 2 (2-2) | 36 (29-44) | 22 (21-22) | 0 (0-0) | 181 (178-188) | 20 (20-21) | 0 (0-0) | 55 (55-56) | 100 (99-100) | 3 (3-3) |
| default | vnc | idle4 | 0 (0-0) | 48 (48-48) | 1 (1-1) | 38 (35-40) | 0 (0-0) | 0 (0-0) | 188 (187-189) | 10 (10-10) | 0 (0-0) | 11 (11-11) | 14 (14-15) | 1 (1-2) |
| default | vnc | typing4 | 5 (4-5) | 49 (48-50) | 1 (1-1) | 38 (38-40) | 0 (0-0) | 0 (0-0) | 189 (188-189) | 19 (19-19) | 0 (0-0) | 19 (18-19) | 28 (28-29) | 1 (1-2) |
| default | rdp | idle1 | 0 (0-0) | 79 (79-79) | 0 (0-0) | 39 (37-40) | 0 (0-0) | 0 (0-0) | 107 (60-199) | 4 (4-4) | 0 (0-0) | 7 (7-7) | 8 (8-8) | 1 (1-1) |
| default | rdp | typing1 | 2 (1-2) | 79 (79-79) | 1 (0-1) | 37 (32-40) | 0 (0-0) | 0 (0-0) | 107 (60-199) | 6 (6-7) | 0 (0-0) | 9 (9-10) | 12 (12-13) | 1 (0-1) |
| default | rdp | video1 | 58 (58-59) | 82 (82-82) | 2 (2-3) | 42 (41-43) | 8 (8-8) | 0 (0-0) | 107 (60-199) | 20 (20-21) | 0 (0-0) | 51 (51-51) | 90 (90-90) | 2 (1-3) |
| default | rdp | idle4 | 0 (0-0) | 280 (279-280) | 1 (1-1) | 43 (41-46) | 0 (0-0) | 0 (0-0) | 236 (236-236) | 10 (10-10) | 0 (0-0) | 11 (11-12) | 14 (14-15) | 2 (2-2) |
| default | rdp | typing4 | 5 (5-6) | 280 (280-281) | 1 (1-1) | 44 (41-49) | 1 (1-1) | 0 (0-0) | 236 (236-236) | 20 (19-20) | 0 (0-0) | 20 (19-20) | 30 (29-31) | 1 (1-1) |
| vnc-depth8 | vnc | video1 | 58 (57-58) | 21 (21-22) | 3 (3-3) | 43 (43-43) | 12 (12-12) | 0 (0-0) | 189 (189-189) | 21 (21-22) | 0 (0-0) | 53 (52-53) | 95 (95-95) | 2 (2-3) |
| vnc-compress0 | vnc | video1 | 55 (55-55) | 22 (21-23) | 2 (1-2) | 45 (43-49) | 22 (22-22) | 0 (0-0) | 190 (190-190) | 21 (21-21) | 0 (0-0) | 55 (55-55) | 100 (99-100) | 3 (2-3) |
| vnc-quality3 | vnc | video1 | 55 (55-55) | 23 (22-23) | 2 (2-2) | 43 (43-44) | 22 (21-22) | 0 (0-0) | 190 (190-190) | 20 (20-21) | 0 (0-0) | 56 (55-56) | 100 (99-100) | 3 (3-3) |
| vnc-lossless | vnc | video1 | 72 (72-72) | 26 (26-27) | 1 (1-1) | 48 (43-56) | 15 (15-15) | 0 (0-0) | 190 (190-190) | 11 (11-12) | 0 (0-0) | 55 (55-55) | 100 (100-100) | 3 (2-4) |
| rdp-nogfx16 | rdp | video1 | 51 (51-51) | 42 (42-43) | 2 (2-2) | 47 (44-52) | 23 (23-23) | 0 (0-0) | 197 (197-197) | 21 (21-22) | 0 (0-0) | 55 (54-55) | 98 (98-99) | 3 (3-4) |
| rdp-lossless | rdp | video1 | 74 | 89 | 2 | 50 | 8 | 0 | 60 | 14 | 0 | 55 | 99 | 4 |
| rdp-noaudio | rdp | video1 | 58 (58-59) | 82 (81-82) | 2 (2-3) | 35 (34-37) | 8 (8-8) | 0 (0-0) | 60 (60-60) | 21 (20-21) | 0 (0-0) | 51 (51-51) | 90 (90-91) | 3 (2-3) |
| vnc-tight | vnc | video1 | 63 (62-63) | 23 (23-23) | 2 (2-2) | 39 (38-40) | 6 (6-6) | 0 (0-0) | 178 (177-178) | 23 (22-23) | 0 (0-0) | 53 (53-54) | 95 (94-96) | 3 (2-3) |
| vnc-tight-q3-depth8 | vnc | video1 | 59 (58-59) | 22 (21-23) | 3 (3-3) | 44 (41-49) | 11 (11-11) | 0 (0-0) | 178 (178-178) | 22 (22-22) | 0 (0-0) | 53 (52-53) | 95 (95-95) | 3 (2-4) |
| vnc-tight-q3 | vnc | video1 | 60 (60-60) | 20 (20-20) | 2 (2-2) | 45 (41-53) | 5 (5-5) | 0 (0-0) | 178 (178-178) | 23 (22-24) | 0 (0-0) | 51 (49-54) | 91 (90-92) | 3 (2-3) |
| vnc-raw | vnc | video1 | 63 (63-63) | 22 (22-23) | 2 (2-2) | 43 (42-44) | 5 (5-5) | 0 (0-0) | 180 (180-181) | 24 (24-24) | 0 (0-0) | 53 (52-53) | 95 (94-95) | 3 (3-3) |
| vnc-tight-q3 | vnc | typing1 | 2 (2-2) | 19 (19-20) | 1 (1-1) | 43 (42-44) | 0 (0-0) | 0 (0-0) | 181 (181-181) | 7 (7-7) | 0 (0-0) | 10 (9-10) | 13 (13-13) | 1 (1-1) |

### Runs stopped by the load limit

| set | protocol | case | run | peak load1 | keys before stop | p50 | p95 | lost | guacd CPU | core busy % |
|---|---|---|---|---|---|---|---|---|---|---|
| default | vnc | video3 | 1 | 4.19 | 19 | 353.5 | 590.3 | 0 | 51 | 100 |
| default | vnc | video4 | 1 | 5.14 | 14 | 565.5 | 969.8 | 0 | 51 | 100 |
| default | rdp | video3 | 1 | 5.24 | 1 | 498.3 | 498.3 | 1 | 69 | 100 |
| default | rdp | video4 | 1 | 4.69 | 0 | - | - | 0 | 69 | 100 |
| rdp-lossless | rdp | video1 | 1 | 4.27 | 41 | 556.2 | 768.8 | 0 | 75 | 100 |
| rdp-lossless | rdp | video1 | 3 | 4.16 | 34 | 576.1 | 1031.3 | 0 | 73 | 98 |
