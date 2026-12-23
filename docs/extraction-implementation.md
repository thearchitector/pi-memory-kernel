# Live extraction candidate: offline verification

**Next step: an authorized, spend-limited field evaluation, not default enablement.** The [diagnostic baseline](extraction-results.md) found three separate causes of stale memory. The candidate bounds the idle wait, increases throughput under load and uses evidence across a batch to find older open interpretations. Full coverage still does **not** guarantee correct interpretation.

## What changed

- `src/queue.ts`, `src/sqlite.ts`, `src/status.ts`: transaction-based queue accounting and visible age, progress, attempt, wake, recent throughput and conditional estimates. Count only validated commits. Bound admission epochs and rate buckets; reconcile on startup, edits or navigation, marking inherited age unknown. No persistent schema change.
- `src/pi.ts`, `src/index.ts`: one coalesced, rate-limited wake for a quiet tail after 20 seconds. A checkpoint can stop waiting without killing healthy work or charging a worker failure. Resume eligible work after fallback. Keep cancellation, scope, branch, full coverage and worker health checks.
- `src/worker.ts`, `src/projection.ts`, `src/kernel.ts`: sample cues across the admitted prefix, diversify open-record candidates without shortening the evidence prefix, and qualify uncertain open proposals with attributed recheck references. No automatic closure based on word overlap. Default live prompt budget rises from 16,000 to 24,000 or 32,000 serialized bytes when a slow worker faces enough queued input. Back off expansion after output pressure, failures or repairs. Keep one ordered worker and the existing output budget. See [architecture](architecture.md) and [resilience](resilience.md).

## Matched results

Offline Node 24.22.1, Pi 1.10.0. Same synthetic arrivals, scripted worker, real scheduler and SQLite as the [baseline](extraction-results.md). 60 turns, five seconds apart. Times below in seconds. Candidate drain here means **zero pending**, not just below trigger. No ordinary request joined or dispatched extraction in the foreground screens.

| Workload, 10 s service unless noted | p95 oldest age before → after | Post-stop drain, candidate | Calls before → after |
|---|---:|---:|---:|
| 1 KiB | 42 → 28 | 15 | 8 → 16 |
| 4 KiB | 14 → 14 | 25 | 30 → 31 |
| 8 KiB | 81 → 19 | 10 | 41 → 31 |
| 8 KiB, JSON escaping | 145 → 19 | 10 | 60 → 31 |
| 8 KiB, latency proportional to prompt plus fixed cost | 72 → 24 | 13 | 41 → 25 |
| 8 KiB, 15 s service | 150 → 29 | 16 | 40 → 21 |

- At 8 KiB/10 s, 111 → 14 pending at stop and 598,993 → 575,683 cumulative prompt bytes. With an injected 82,076-byte backlog, the queue fell to 24,618 bytes **while arrivals continued**. Both 140-piece tails were covered by one minute, using two calls for the sparse case and five for the dense case. All 29 stream variants drained within the ten-minute observation period.
- The cost tradeoff is real. At 1 KiB/10 s, prompt bytes increased 80,876 → 102,803. The scheduled flush doubles calls in this workload. At 15 s service the light stream still missed the 30 s p95 screen (33 s). One simulated outage also missed it (74 s), then recovered. The timer bounds eligibility, not provider response time. Scripted calls are not dollar estimates.
- Checkpoints: 6/18 admitted as before, zero incomplete admissions, healthy backoffs 10 → 0, zero pending at +120 s across both paths. The 10 s worker with an extra 8/40 KiB now stops waiting after 8 s instead of 15. A slow first job can still use the full 15 s. Native fallback costs remain outside PMK. A separate SDK regression saves a native fallback, completes the shared job and navigates to a sibling.
- Position control: **2/5 → 5/5** at 16,000 bytes, also 5/5 each at 24,000 and 32,000. Three calls in every trial. Exact receipt lookup succeeded throughout. After refocus, **4/8 → 2/8** scripted cases remained open, both with recheck references: one renamed receipt competing with ten other tasks and one deliberate worker refusal. Immediate automatic recall showed a recheck on all four variants exposing the proposal while pending. A pointer is not proof of a relationship. Negation, unrelated receipts and misleading overlap did not cause local auto-closure; these tests cannot establish a real worker's semantic accuracy.
- Foreground p95 at fixed 16/24/32k caps was 5.54/5.30/5.17 ms, repeat 5.50/5.38/5.58 ms. Adaptive 5.19 and 5.48 ms. Peak managed units 7,843. These small synthetic samples met the baseline-relative screen; they are not end-to-end performance guarantees.
- Two 100,000-piece stress runs: 100 confirmed checkpoints and 500 reuse hits each, zero lag and zero outstanding failures. Automatic fault run recovered 134 injected failures in 934 attempts. Automatic/explicit refresh p95 190.18/11.48 ms; cache p95 below 0.08 ms. Stress uses forced drains, unlike the stream screen. Experience delivery stayed 24/24 with 0/36 distractors; transfer stayed 9/36 and 21/48. Research and coding E remained 84/84 each. No claim of improved decisions from these proxies.

## Verification and handoff

`pnpm typecheck`, Biome and build equivalents passed in a disposable copy. `tsx --test tests/*.test.ts bench/experience-sdk.ts`: 218/218. `tsx --test bench/extraction.ts`: 8 groups, 77 cases, all 73 non-timing JSON rows identical on repeat. Offline production package smoke passed and the local tarball's `dist` matched the isolated build. The checkout's installation and `dist` were not replaced. No live inference, private replay or import. A delegated source search accidentally matched a private fixture during development; it was stopped. The isolated test tree did not contain private fixtures.

- `sha256sum src/*.ts | sha256sum`: `9c6db26baa42d6876c1c1d66c5de3a0fd5bbe641e22817129e80eab5ac33dfa5`
- `bench/extraction.ts`: `bcf825b9776994dd61a3750195119421c21a56a2b3ddb27761662ecedfbd51d8`
- Local ignored `pi-memory-kernel-queue.tgz`: `c8994c7570920102f2a0ef5f6be9e40d6b40333825b449408c8233e4b9e3ac11`

Use this package **instead of** the earlier experience candidate for the [isolated field protocol](experience-results.md#next-24-hour-field-screen). Confirm consent, model, hard budget and stop conditions before starting. Capture content-free timing and queue samples, low-volume idle spend, service by prompt size, repairs, warnings, true native fallbacks, operator interruptions and correction availability versus actual use. Real timing calibration and the 24-hour run are outstanding. No retroactive re-extraction of existing archive-only jobs is performed.
