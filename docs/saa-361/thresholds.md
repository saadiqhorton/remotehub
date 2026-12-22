# SAA-361: pass and problem thresholds

Committed before any measurement was taken. The results are judged against these.

## What "latency" means here

Time from the browser receiving a `keydown` to the matching pixel change being readable on the
RemoteHub desktop canvas in an animation frame. It excludes the physical keyboard, the LAN and
the monitor. Those add time for a real user, so the limits below are not generous ones.

## Sources for the latency limits

- Tolia, Andersen, Satyanarayanan, "Quantifying Interactive User Experience on Thin Clients",
  IEEE Computer 39(3), 2006 (<https://www.pdl.cmu.edu/ftp/associated/tolia06-ieee.pdf>). Its table,
  reproduced in an ITU publication
  (<https://www.itu.int/en/publications/Documents/tsb/2020-Cloud-computing-From-paradigm-to-operation/files/basic-html/page577.html>):
  under 150 ms "crisp"; 150 ms to 1 s "noticeable to annoying"; 1 to 2 s "annoying"; 2 to 5 s
  "unacceptable"; over 5 s "unusable". The CMU PDF did not load from this host; the ITU copy was read.
- Nielsen, "Response Times: The 3 Important Limits"
  (<https://www.nngroup.com/articles/response-times-3-important-limits/>): 0.1 s feels instantaneous,
  1 s keeps the flow of thought.

## Thresholds

| Id | Measure | Pass | Problem | Why |
|----|---------|------|---------|-----|
| L1 | Typing, one session | p50 <= 100 ms and p95 <= 150 ms | otherwise | Nielsen "instantaneous" for the typical key, Tolia "crisp" for the slow tail |
| L2 | Typing while video plays, or with 3-4 sessions | p95 <= 150 ms | p95 > 150 ms ("degraded"); p95 > 1 s or any key lost for 3 s ("fail") | Same Tolia bands |
| V1 | Video, one session: distinct frames per second reaching the canvas, 30 fps source | >= 15 | < 15 | Judgement, not from the literature: half the source rate. Video is not RemoteHub's main job |
| C1 | guacd CPU per idle session | <= 5% of one core | above | An idle tab left open should cost almost nothing on a shared 2-core host |
| C2 | guacd CPU per typing session | <= 25% of one core | above | Four such sessions then use at most half the host |
| C3 | guacd CPU total, any workload up to 4 sessions | <= 100% (one of two cores) | above | The host also runs other services |
| M1 | guacd memory (cgroup anonymous) at 4 sessions | <= 1 GiB | above | About a quarter of the memory free on this host before the test (3.9 GiB) |

## When a breach counts against guacd

A breach only argues for a native stream if it is guacd's. The targets and the headless browser
share the same two cores here, which a real deployment does not. So a breach is attributed to
guacd only if guacd's own CPU, memory or the time spent in it explains it; a breach that comes
with a saturated host in which guacd is a small share is reported as not attributable. "guacd
settings can fix it" means a setting brings the measure inside the limit on a repeat. A native
stream spike is justified only by a breach that is attributable to guacd and that no tried
setting fixes.

## Sampling

At least 3 independent runs per case, at least 150 keypresses per run, random 200-500 ms gaps.
Percentiles are nearest-rank. A key with no pixel change within 3 s is counted as lost.

## Amendment, still before any measurement

The run was then restricted to CPU core 1 (every container, the builds and the driver script),
so that the host's live services keep the other core. The limits above are unchanged. Effects:

- "The targets and the headless browser share the same two cores" is now one core, shared with
  guacd and the server too.
- C3 (guacd total at most one core) cannot be breached under this restriction. It can only be
  reported as how much of that one core guacd used.
- The test stack is stopped if the host's 1-minute load average passes 4. A case stopped that way
  is reported with the keys collected before the stop and does not count as a full run.
