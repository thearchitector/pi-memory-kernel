# Extraction under load: what to fix before the next field run

**Baseline decision: hold the 24-hour screen.** See the [subsequent implementation and verification](extraction-implementation.md) for the updated field recommendation. The [earlier retrieval results](experience-results.md) still stand, but a short queue is neither necessary for exact lookup nor sufficient for current interpretations. Under load, the worker can fall behind. At low volume, it can leave a correction untouched indefinitely. Even after full extraction, which event carried the correction determined whether the worker could reconcile it.

This is a controlled diagnosis of the working tree, not a diagnosis of the reported live warnings. The snapshot showed 140 pending, running, with one repair in seven calls. It did not show arrival rate, payload size, oldest age, warning codes, checkpoint overlap or the loaded source digest. No changes to the runtime, live state or worker configuration.

## Implementation order and acceptance targets

These are proposed gates, not results. Keep one ordered commit stream, evidence-required transitions, branch and exclusion boundaries, the 20,000-unit managed limit and the current worker output bound. No agent housekeeping or new inference on the ordinary request path.

1. **P0 — distinguish waiting from failure.** In `src/pi.ts` / `src/status.ts`, expose oldest pending age, pending payload bytes, recent admitted and committed bytes/s, current attempt age, last progress, retry or wake time and checkpoint outcome. Track arrivals and commits incrementally; do not scan the queue or dispatch at status time. Mark unknown age on inherited work without reliable timestamps. Show a drain estimate only with sufficient samples; distinguish stopped-input drain from net catch-up and say when the queue is growing. Test against the harness timeline within one sample, including repairs (no double credit), edits, restart and branch changes.
2. **P0 — separate checkpoint deadlines from worker health.** In `Runtime.checkpoint` / `attempt`, stop waiting at the caller deadline without treating that as a provider timeout. Avoid starting another transaction on an implausibly short remaining budget. Let already-running valid work finish under its own deadline, with cancellation and branch checks intact. Resume eligible maintenance after deferral or fallback once ownership is known. Across the 18 checkpoint trials: zero incomplete admissions, zero healthy-worker backoffs and zero stranded eligible tails. Retain real failure, shutdown, cancellation and half-open limits. Add SDK tests that actually commit native fallback and switch branches. The existing deadline test explicitly expects a failure today; change that contract deliberately.
3. **P0 — reconcile across the whole batch before enlarging it.** `Kernel.extract` uses the first piece and extra cues from events 1–3. `pack` only admits extras in leftover space. Select bounded, diverse cues across the admitted prefix, reserving candidate room or replacing redundant low-value candidates. Target 5/5 candidate offers and scripted resolutions on the position control, with no extra call. Test same-word decoys, negation and unrelated receipts: zero unsupported closures. Never infer resolution from distance or age. For ambiguous or pending evidence, give an affected interpretation a bounded, attributed qualification or withhold the stale proposal rather than assert a match. Score stale-only displays, missed obligations and distractions separately. Include changed vocabulary and a worker that declines to resolve.
4. **P0 — bound quiet-tail age.** Add one coalesced, cancellable maintenance wake for a nonempty sub-trigger tail; do not add a timer per entry. Start with an oldest-age limit of 20 s and a rate limit, respecting backoff, pause, shutdown, import and branch changes. At 10 s service, the quiet receipt should be processed within 30 s without another turn, and an isolated short tail should cost at most one extra attempt. No polling when empty. Check sustained low-rate cost before shipping: lowering the global trigger was expensive.
5. **P1 — adapt batch size under sustained pressure.** Trial 16,000 → 24,000 → 32,000 **serialized prompt bytes**, based on queue growth, actual packing and observed latency, within model limits. Shrink on output pressure; do not skip evidence. At 8 KiB/5 s and 10 s service require no sustained late growth, p95 age ≤30 s and ≤60 s to sub-trigger after stop, including JSON expansion. Verify spare capacity by draining an injected backlog while arrivals continue. Target no more attempts or total prompt bytes than default at high load. Test dense meaningful observations, repair rates, completion quality and the position control at every cap. Do not infer that larger is always faster. No basis yet for parallel extraction or discarding repetitive results.

Before the field run, repeat on a separately authorized, content-free timing trace with burst sizes, failure codes, checkpoint overlap, reported token costs and output density. Preserve existing stress and retrieval gates. Target no new foreground waits or dispatches, p95 request time within 10% of matched baseline over repeated runs and no uncontrolled idle spend. A real worker cost or benefit claim needs separate evidence.

## Sustained input and idle tails

60 observations at 5 s intervals, plus tool calls and one user goal. Default 16,000-byte prompt cap. Age is the oldest uncommitted piece, including in-flight work, sampled each second during production. Rates are normalized evidence bytes/s in the final 150 s; small differences can be batch phase. Stop is t=300 s. Idle is seconds from stop until covered **or below trigger**. Residual is pieces after 600 s without new activity. Calls include follow-up work.

| KiB/turn | service s | in / committed B/s | p95 age s | pending at stop | idle s | residual | calls |
|---:|---:|---:|---:|---:|---:|---:|---:|
| 1 | 6 | 208 / 221 | 38 | 6 | 0 | 6 | 8 |
| 1 | 10 | 208 / 221 | 42 | 6 | 0 | 6 | 8 |
| 1 | 15 | 208 / 221 | 47 | 6 | 0 | 6 | 8 |
| 4 | 6 | 822 / 822 | 10 | 4 | 0 | 4 | 30 |
| 4 | 10 | 822 / 822 | 14 | 4 | 0 | 4 | 30 |
| 4 | 15 | 822 / 822 | 29 | 12 | 16 | 0 | 21 |
| 8 | 6 | 1,641 / 1,641 | 11 | 14 | 2 | 3 | 50 |
| 8 | 10 | 1,641 / 1,228 | 81 | 111 | 111 | 0 | 41 |
| 8 | 15 | 1,641 / 821 | 150 | 213 | 301 | 3 | 40 |

- **Same 140 pieces, different outcomes.** 5,180 bytes: one call, then 12 pieces (444 bytes) still below trigger after ten minutes. 108,500 bytes: 59 pending at one minute, ultimately zero in nine calls. No reliable ETA from count alone.
- **Threshold.** At 1 KiB/10 s service, lowering the trigger from 8,000 to 6,000 to 4,000 bytes reduced p95 age 42 → 33 → 23 s, but raised calls 8 → 10 → 15 and prompt bytes 80,876 → 83,352 → 97,193. All left quiet tails. `signalNeeded` also considers user input, keywords and 128 pieces, not age.
- **Bursts and faults.** At 4 KiB/10 s, ten arrivals every 50 s instead of evenly spaced raised p95 age from 14 to 54 s, despite zero pending at stop. One malformed response every seven attempts yielded four repairs, 23 s p95, 359,238 vs 318,672 prompt bytes. One failed third attempt caused a warning and 74 s p95 but recovered without manual action. Persistent outages intentionally require later activity after cooldown; the resilience tests verified that distinction.

### Follow-up: does a larger cap help?

At 4 KiB, all three caps gave identical results within each timing model: 30 calls, p95 14 s fixed or 13 s scaled. At 8 KiB the difference was large. Each cell below is **p95 age / seconds to sub-trigger / calls**.

| 8 KiB/turn | 16,000 | 24,000 | 32,000 |
|---|---:|---:|---:|
| 10 s fixed | 81 / 111 / 41 | 19 / 10 / 31 | 19 / 10 / 31 |
| 4 s + 6 s × prompt bytes / 16,000 | 72 / 92 / 41 | 28 / 18 / 26 | 24 / 13 / 25 |
| 10 s fixed, quotes and newlines | 145 / 301 / 60 | 69 / 81 / 38 | 19 / 10 / 31 |

For fixed plain input, cumulative prompt bytes fell from 598,993 to 575,683 at 24,000. The escaped stress case needed 32,000 to keep pace. These streams use short archive-only outputs; they cannot reveal the cost of dense proposals, real tokenization or provider latency. Larger prompts alone do not address low-volume age or missed candidates.

## Checkpoint waits and warnings

Two seconds into a healthy first call with a 1 KiB observation, request a checkpoint with no additional evidence or with 8/40 KiB more. Exercise both `compact` and proactive `pressure` with the `turn_end` maintenance follow-up. Same admission decisions on each path:

| Service | First job only | +8 KiB | +40 KiB |
|---|---|---|---|
| 6 s | admit in 4 s | admit in 10 s | two-job cap in 10 s |
| 10 s | admit in 8 s | deadline at 15 s | deadline at 15 s |
| 18 s | deadline at 15 s | deadline at 15 s | deadline at 15 s |

6/18 admitted, none incomplete. **10/18 hit the checkpoint deadline, were counted as worker timeouts and entered one-minute backoff**, despite all service times being below the 60 s worker timeout. Each produced one warning under pressure, two on the ordinary path including fallback. This is a plausible source of warnings, not attribution to the reported session. At the two-job cap, the ordinary path still had 19 ready pieces 120 s later; the proactive path resumed to three below trigger. Ordinary trials stop at the hook return without delivering a native compaction or a new turn. They expose a scheduling dependency, not proof of a permanent Pi stall.

## Correction visibility is not coverage

Eight synthetic task variants, four probes each: immediately after indexing, 120 s later, on refocus and after subsequent maintenance. Native messages omitted to isolate PMK. **32/32 exact lookups found the receipt.** The worker resolved only when shown the matching candidate, except for one intentional refusal. A quoted receipt is not an interpretation; a historical quote of a resolved task is not a stale proposal.

- Four quiet pieces (71 bytes) stayed below trigger for 120 s. Both the receipt and an open proposal were visible. A new user turn allowed resolution. With unrelated backlog and a renamed receipt, the proposal appeared **without** the receipt until processing caught up.
- After refocus and full coverage, 4/8 tasks were still proposed: three omitted candidates in crowded histories and one deliberate refusal. One of these four lacked the receipt in automatic recall; three had it alongside the stale proposal. No claim that an agent acted on them.
- **Position control:** same ten competing tasks, same observations, three calls in every run. Moving only the matching tool receipt among zero-based event indices **1, 3, 5, 7, 9** gave offers and resolutions **yes, yes, no, no, no**. No pending pieces in any run. This isolates a candidate-selection defect independent of worker speed and worker willingness. Renamed evidence with no reliable link remains a harder problem; the scripted worker knows the synthetic pairing.

## Reproduction and scope

[Pre-run contract](extraction-evaluation.md) · [harness](../bench/extraction.ts). The overload cap sweep, escaping, trigger changes, proactive path, position controls and foreground timings are follow-ups. Node 24.22.1, working-tree `sha256sum src/*.ts | sha256sum` = `100849320cf299e42a92760ba23bb68c55d9738f07cd10fc9b094bcd5a667595`. Harness SHA-256 `f09d3ae9dc3ca3ce35b0ed5b12582818de38285963188c1ecbd390cce58ff997`.

```sh
pnpm exec tsx --test bench/extraction.ts tests/resilience.test.ts
```

Isolated copy, in-memory SQLite, scripted registry and synthetic branch; no private fixtures or provider calls. Actual runtime sync, packing, validation, commit, wake timers, health and checkpoint logic. Virtual Date and timers in 100 ms steps, including abort timeouts; CPU time is not added to simulated service. Streams isolate maintenance from pressure; checkpoint trials supply a synthetic usage estimate and small keep-recent setting. The tests check harness invariants, **not** that every proposed performance gate passed.

63 cases (27 streams, 2 tails, 18 checkpoints, 8 correction variants, 5 positions, 3 foreground). All 60 non-timing rows identical on repeat. Separate foreground trials seeded a task and measured 60 actual `Runtime.request` calls per cap during overload. In cap order, wall p95 was 5.68 / 5.90 / 5.34 ms, repeat 5.75 / 5.87 / 5.33 ms; peak managed 7,776, zero waits or dispatches from those requests. Small in-memory branches, not full Pi latency or a powered non-regression test. Typecheck of the isolated sources and focused tests, Biome on the harness, and 12/12 test groups passed.
