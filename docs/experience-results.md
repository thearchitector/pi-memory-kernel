# Experience retrieval: offline decision and next field run

**Update: use the [verified queue candidate](extraction-implementation.md) for the next authorized field evaluation.** The [extraction-under-load evaluation](extraction-results.md) found freshness and scheduling failures not tested here.

**Retrieval-only decision: ready for an isolated 24-hour field evaluation, not default enablement.** The candidate delivered more complete history before action, including qualifications and reversals, without a new model call. It still missed 54 of 84 answerable transfer cases. Neither autonomous use nor improved work per dollar has been established.

## What was compared

[Evaluation contract](experience-evaluation.md) written before the retrieval changes. Baseline `6a0ae1b` (R5), candidate `sha256sum src/*.ts | sha256sum` = `100849320cf299e42a92760ba23bb68c55d9738f07cd10fc9b094bcd5a667595` from the checkout root. Node 24.22.1, pnpm 12.29.0, Pi 1.10.0, AMD Ryzen 7 4700U. Local public or synthetic inputs, disposable Pi homes, scripted primary responses and fake workers. No private transcript replay, live model evaluation, automatic uploads or model grading. An overbroad repository search during development incidentally returned private fixture excerpts to the coding session. The temporary output was removed. Neither comparison tree contained those fixtures; no excerpts are included here. This was not a blinded development process.

Use the [development commands](development.md) in separate copies, each with its own dependencies. Copy `bench/experience.ts`, `bench/experience-sdk.ts` and `bench/stress.ts` unchanged into the R5 copy. The mechanism scorer SHA-256 is `b621e34290df538060d08b5000f2597dc6004c55ce749f873616997d67f5342a`; the default prefix digest matched across builds (`006f5ecca0d652871b021fb32cda15094877df82f65a6fbcd354ce931cccc0d1`). The SDK script implements the contract after development began. Its success exit alone does not assert candidate superiority: compare `complete`, `copies`, `jobs`, `requests` and `bytes` in the logged rows.

## Delivery before any lookup

| Screen | Native control | R5 | Candidate |
| --- | ---: | ---: | ---: |
| Required facts together, six families × four topics | 0/24 retained suffix | 4/24 | 24/24 |
| Already-visible repeats in optional memory | — | 4/4 | 0/4 |
| Distractor exposures over all nine families | — | 20/36 | 0/36 |
| Exact source lookup, including split parts | — | 36/36 | 36/36 |
| Ordinary first page finds original part zero | — | 20/36 | 24/36 |
| Pi SDK, history missing from native summary | 0/3 | 0/3 | 3/3 |
| Pi SDK, history retained in native summary | 3/3 | 3/3 | 3/3 |

The +20 complete cases exceed the +12 gate, without losing a complete case. R5 already passed competition; the gains were continuation, split evidence, reversals, working focus and direct reads. No original evidence surfaced after the subject switch or with unrelated vocabulary. The latter is abstention, **not** successful synonym retrieval. Ordinary first-page lookup still missed competition, working-focus and no-cue cases. Total managed units across the 36 projections increased from 21,624 to 22,393; the peak fell from 1,175 to 1,122. Results repeated at 4,096 units and with a 1,500-entry gap instead of 36. The smaller ceiling did not bind. The scorer supplies worker operations directly, so its zero dispatches are not an extraction result.

The SDK matrix used a real Pi read, supplied native checkpoint, retained turn, new session and reopen. It crossed a path, split qualification and six short continuations with two summary variants. Each arm used 36 scripted primary responses across six sessions; both extensions dispatched 30 fake worker calls, native zero. The retained split observation appeared twice with R5, once with the candidate. The six final serialized request-message arrays totaled about 17.6 kB native, 35.2 kB R5 and 34.7 kB candidate. These include SDK metadata and vary slightly; they are not provider tokens or charges. Both actual packed extensions reproduced the source-build delivery and dispatch counts in separate offline installs.

## Existing screens and limits

| Automatic complete pairs | R5 → candidate | Lost pairs | Distractor arms | Managed units on answerable arms |
| --- | ---: | ---: | ---: | ---: |
| Opportunities | 68 → 68 / 72 | no net loss | 23,607 → 11,808 distractor bytes | 64,391 → 56,425 |
| Transfer 1 | 3 → 9 / 36 | 0 | 3 → 3 | 17,960 → 19,838 |
| Transfer 2 | 8 → 21 / 48 | 0 | 1 → 1 | 28,808 → 32,979 |

Transfer prefix hashes matched. All gains preserved roles, with no changed decoy arms. At 2,600 units the pair counts held. With no extraction drain they were 1 → 7 and 8 → 21. After a revealing action the default counts were 14 → 17 and 30 → 32, not credited as timely. Explicit transfer first page stayed 32/36 and 48/48; serialized lookup bytes stayed 33,319 and 49,568. Opportunity first page and one follow-up stayed 46 and 70; all 18 labeled bridges were correct on this screen. Earlier experimental selectors lost post-action hits or added decoys; those versions were not retained. These author-visible scenarios were used during development and are not independent holdouts.

D/E structural scores unchanged: research 68/84 and 84/84, coding 72/84 and 84/84; 38 worker calls each. E mean units increased 1,331.8 → 1,395.2 and 1,272.7 → 1,297.5. Retention output was identical: 32/32 idle observations searchable without forcing 32 jobs, eight closures and no incorrect closure. A 10,000-head inventory took 500 pages and 1,744,213 bytes; its unchanged-view check took 180 bytes and zero record reads. Public sample replay finished at zero lag, blocks or violations. Simulated worker delays of 0, 6 and 12 seconds required 0, 16 and 34 seconds of total catch-up over two checkpoints; one checkpoint exceeded 15 seconds at the longest delay. No extra idle flush was added.

## Reliability and cost

- TypeScript, Biome, build, packed offline production install and Pi discovery passed. All 181 tests passed in parallel and serial runs. A development run missed an existing mocked timeout under load; five focused repeats and the full reruns passed, without changing that test. Final boundary assertions also passed. Tests cover edits and sibling branches, exact and paged receipts, exclusions, mixed Code Mode results, corrections including condition-only revisions, failure/reopening text, native suppression, and the read-route admission boundary. These are exercised cases, not a guarantee against every stale interpretation.
- Seed 17, 100k pieces, 100 checkpoint cycles, 500 cache hits, 800 worker calls, 57,880,576 database bytes, zero final lag in both builds. Candidate → R5 → candidate, sequential, same host. Explicit-topic refresh p95 **11.40 / 7.91 / 11.21 ms**; automatic focus with a five-piece simulated native suffix **186.62 / 187.28 / 187.09 ms**. All hit p95s below 0.023 ms. Both modes met the 250/50 ms refresh/hit limits. Automatic refresh is substantially more expensive than the explicit-topic proxy. The range is not a confidence interval. This measures kernel projection, not the entire Pi hook or model traffic.
- Peak managed units 18,327 explicit and 15,690 automatic, below 20,000. Fault injection recovered 7 failures over 5k entries and 134 over 100k automatic entries (934 attempts, 800 applied jobs, zero final lag and failed jobs). No change to normalization, schema, model prompt, extraction policy or storage format.
- No embeddings or new provider. The remaining missed returns need blinded classification into absent cues, ranking, clipping and ignored evidence before adding semantic candidates. Read routing is session-only, exact and bounded. It does not verify current files. Structured Code Mode recall now returns an object; scripts parsing the old string must remove `JSON.parse`. Exact lookups remain available when previews do not fit.

## Next: 24-hour field screen

Two local, ignored tarballs were built, checked for package contents and loaded separately. Both declare the same package version, so identify them by SHA-256, not version. Do not load both in a single home. The existing checkout `dist` and active Pi extension were not replaced.

| Local package | SHA-256 |
| --- | --- |
| `pi-memory-kernel-experience.tgz` | `61cdf523d5c65327a3b485ec86de84b2d3858d1b7bdf70311333e24c68131016` |
| `pi-memory-kernel-r5.tgz` | `408f6400f235b43f9e836b0aecaf81878ef97887677eca866e78a7afc9fe9490` |

1. Obtain approval for the task and data, model/worker providers, isolated homes and hard spend/token limits. Confirm the stop conditions in the [field gate](experience-evaluation.md). Freeze task variants and opportunity IDs before the first request. No private history imports. Record package hashes, Pi build, tool set, context settings, effort, initial file hashes and start time. Use an isolated workload checkout, not the implementation repository or its reports.
2. Use a normal task prompt with no memory instructions. Allow natural compaction and a real interruption. Preserve a local, access-controlled record of what reached the provider at each cutoff; never infer delivery solely from SQLite. Include missing and misleading cues, changed premises, negative outcomes, legitimate rechecks and no-history-needed controls. Do not prompt the agent to poll or register artifacts.
3. For each predeclared opportunity record arm, cutoff, active-context availability, discoverability, automatic delivery before action, completeness including qualifications and attribution, explicit calls, first action, legitimate recheck vs avoidable repeat, later correction, verified outcome and unknowns. Report denominators, failed and censored cases, cache/tokens, storage, wall time, worker and main cost, and time to first useful action. Do not score retrieval as usage.
4. Stop at 24 hours or the first authorized stopping condition. One candidate run can reveal failures, not prove comparative benefit. To evaluate causality, run the randomized native/R5/candidate comparison under matched limits with independent scoring; do not use a prior private session as the native arm.
