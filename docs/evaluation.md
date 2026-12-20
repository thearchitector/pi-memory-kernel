# PMK 0.1.0 evaluation

**Experimental.** The offline gates demonstrate mechanical limits, provenance and recoverability on these cases. They do not establish that a live agent makes better decisions. Early private replay missed its 90% target; later in-sample retrieval is not independent validation. See [the latest offline checks](#agent-enablement-offline).

## Executed gates

Linux, AMD Ryzen 7 4700U, Node 24.22.1, pnpm 12.29.0, TypeScript 6.0.3, Pi SDK 1.10.0. The synthetic gates ran in a clean temporary source copy without private fixtures. Offline frozen-lockfile installation reused 129 packages, downloaded zero. The packed-package smoke used a separate production-only install. Private replay ran separately in the original workspace.

| Command | Outcome |
|---|---|
| `pnpm typecheck`, `pnpm lint`, `pnpm build` | Strict source, tests and benchmarks; Biome format/lint; ESM and declarations |
| `pnpm test` | 79/79 passed in 9.47 seconds, no skips |
| `pnpm smoke` | 1/1 additional packed-package test. Production-only offline install, no automatic Pi peer install. Real Pi resource discovery, local faux provider, read tools, custom compaction and a link/recall round trip. |
| `pnpm replay --worker=fake --allow-local tests/sample.jsonl` | 2 projections, max 623, 1/1 exact hit, no violations or lag |
| `pnpm evaluate` | Both domains, D and E, per-check failures reported below |
| `pnpm stress`, `pnpm stress 5000 --fault` | See long-run table |
| `pnpm exec tsx bench/aggregate.ts --allow-local <three files>` | Private, offline only; [method](replay.md) and results below |

With automatic startup, manifest globs and worker reasoning settings, a separate workspace run passed 91/91 offline tests. Typecheck, lint, build and packing also passed. The packed smoke result above predates automatic startup: the repeat was blocked at offline installation by a sandbox denial on pnpm’s runtime lock directory, before Pi loaded the package. These include importing only Pi history, selecting text by content in mixed directories, importing a curated file list beyond the direct argument limit, matching directories and globs, rejecting changed lists and expanded selections before processing or promotion, adding and refreshing selected files and directories, preserving unrelated semantic revisions and links without worker inference, and resuming a cancelled local copy of a 5,001-event snapshot.

After the context accounting, worker recovery and revision size changes, **100/100 workspace tests** passed. Sample replay, scripted quality (165/168 for E), 100,000-event stress (100 checkpoints, maximum 17,345/20,000) and fault injection (seven failures, zero final lag) passed their structural checks. This was not another clean-install smoke test.

A separate local diagnostic reconstructed 35 pre-response projections from one authorized tool-heavy session. Counting serialized bytes against the model token window exhausted the estimated allowance on 19 projections; Pi usage plus padded visible-message estimates exhausted it on none. At the final request, the old estimate was 517,541 units, the revised estimate 80,450 tokens and recorded provider input including cache 76,588 tokens. Reconstruction cannot recover every transient injection. The last four pending pieces belonged to one repeatedly failed job; the old traces did not capture its failure category. An offline test on a disposable database copy deliberately rejected a four-piece proposal and its repair, then accepted two two-piece outcomes. This verifies bounded recovery under that injected fault, not the reason for the original failure or a live improvement in quality. A subsequent live run reported record-size rejection even for one piece. Two candidate revisions already contained 548 and 578 prose bytes. On a disposable copy, scripted revisions exceeding 600 bytes only after inheritance processed the four pieces in one transaction without repair under the separate proposal and stored-record limits. The actual failed proposals were not retained; this does not establish which operation failed or guarantee provider success. No session excerpts or identifiers are included here.

The CI workflow reproduces the synthetic gates, not the private analysis. Hosted CI and interactive terminal testing were not run. The package was neither published nor installed globally.

### Adaptive ingestion and evolving interpretations (offline)

The workspace passed **112/112 tests**, lint, typecheck, build, sample replay, scripted evaluation and both stress runs. The 100,000-event run had 100 checkpoints, maximum 17,549/20,000 managed units, zero final lag and refresh/cache-hit p95 of 9.34/0.017 ms. The 5,000-event fault run recovered seven failures with zero final lag. The scripted rubric remains 165/168 (research 84/84, coding 81/84); the known coding misses remain. No new packed-install result or live-model quality claim is implied.

The following 55-request result predates the output-pressure correction below. A disposable **synthetic** manifest matched the workload totals of 2,936 documents and 8,030,672 inventory bytes. It used a seeded mix of lengths, repeated explanatory text and three marked statements per document, not the actual project corpus. With a simulated 500,000-token context and 128,000-token model output ceiling, the full discovery, confirmation, staging and SQLite promotion path planned and made **55 scripted requests**, with up to 73 windows per request. It processed 6,758 pieces, produced 2,943 independent jobs and 7,352 selected passages, and left zero lag. All selected texts matched cited evidence. A separate marker audit found all 8,808 planted statements in their own documents' selections, sometimes with several statements per passage. The worker was programmed to select marked passages. This tests serialization and attribution, **not** real extraction completeness, topic accuracy or an optimal batch size.

The requests contained 8,516,179 input and 205,088 response bytes in total. At illustrative $2/$10 per million tokens, the new cold estimate was $6.75 using assumptions in [import maintenance](import-maintenance.md#document-extraction); neither that estimate nor bytes divided by three establish real consumption. Replanning the same synthetic input for context/output limits of 64,000/4,096 and 16,000/4,096 gave 406 and 1,274 calls respectively. No live dispatch, billing observation or actual project import occurred.

A subsequent real import reported three dispatches, one repair, a timeout and an output rejection, with all 2,936 sources indexed but zero processed. The original plan could admit more selections than its own estimated response allowance. The rejected responses and exact first failure were not retained. With the revised full-selection reserve, replanning the same seeded **synthetic** distribution produced 138 cold requests (8,596,124 input bytes). This is **not** a prediction of the real manifest. Offline tests inject timeout → oversized delayed retry → confirmed resume, check shrinking from eight pieces to four to two without a same-size repair, and exercise status during a stalled request. A dense scripted test selects 32 passages per document with 48-character topics. After the correction, **116/116 workspace tests**, typecheck, lint, build, scripted evaluation and the fault stress run passed. Live success, throughput and costs after the change remain unverified.

A second live report showed **12/2,936** processed after five calls, one repair and three reductions. The rejected four-slot, ten-piece request used 14,385 input bytes and returned 4,335 bytes against 9,136 allowed. The `slots` category then included all document schema errors, so the particular error is unknown. An offline reproduction **constructed to match these counters and sizes**, including the 84,735-byte maximum request, used 25 synthetic documents. The first failing source offered 38 numbers despite permitting only 32 selections. A scripted worker selecting them all reproduced the failure. The revised planner resumed that same staged generation with two requests, omitting all 12 committed documents. This demonstrates a sufficient failure mode, not a diagnosis of the discarded live response.

With windows limited to 32 **offered** passages and more specific validation diagnostics, the full seeded 2,936-document replay above planned and made **151 scripted requests**, no repairs, 6,758 pieces, 3,685 independently committed jobs, 6,779 records and zero lag. All selected text was present in its cited pieces and all 8,808 planted statements appeared under their own source. **119/119 workspace tests**, typecheck, lint, build, scripted evaluation, fault injection and 100,000-event stress passed. These results do not measure real provider reliability or the actual project's cost.

A lexical probe with 80 competing interpretations tested 24 simple identifiers and 24 hyphenated identifiers in each of session and project recall, with and without an owned summary. Common prefixes and crowded sessions initially obscured valid connections. Phrase matching and reserving space for direct observations recovered both sides in all 24 cases per group. Three deliberately confusable sets (explicit exclusions, high fan-out, competing cues) returned the direct evidence but no indirect target in each 24-case group. These constructed cases motivated the filters; they are not held-out precision or recall measurements. In particular, ordinary paraphrases can still miss and coincidental identifiers can still mislead.

A separate hot-path diagnostic used 100 supported session records against 2,936 project pieces, each containing the same two high-frequency cues. Ranking every match before dropping saturated cues took about 1.8 s for a projection. Reading phrase probes in index order and stopping after six visible hits reduced this to 25–30 ms in three local runs per reader type. This is a specific stress case, not a general latency guarantee.

`tests/association.test.ts` also covers changed focus, quoted concept names, match-centered Unicode excerpts, edited and sibling lookup isolation, missing support, unrelated snapshot updates, new corrections, revisions and restoration. `tests/import.test.ts` exercises malformed group rejection, cross-boundary receipts, adaptive planning, cancellation, resume and regrouped cache reuse. Private replay remained offline and aggregate-only: 53 sampled projections, zero blocked projections, budget violations or final lag. Explicit unscoped recall remained 35/46 and 37/46 with a follow-up, below target. Automatic association probes and explicit historical search measure different things. A long deployment, inference overhead and actual model attribution quality remain unevaluated.

### Coverage by contract gate

- **H1–H2:** `tests/kernel.test.ts` sweeps budgets with code, JSON, high-density text, CJK, emoji and long evidence; checks anchors, explicit user revision text, pin policy, refusal, malicious worker output and churn. `bench/stress.ts` asserts each projection, cache bound and checkpoint. These are bounds in the documented accounting units, not an exact provider guarantee.
- **H3–H4:** `tests/storage.test.ts`, `kernel.test.ts`, `replay.test.ts`, `lifecycle.test.ts`: SQLite schema validation, digest and citation failures, immutable receipt lookup, generation fencing, rollback, cursor recovery, checkpoint reconciliation, unsupported/malformed files, no future/sibling reads, no custom boundary over pending work. Validation rejects invalid operations; it cannot determine that a valid interpretation is true.
- **H5–H8:** `tests/pi-spike.test.ts`, `pi-pmk.test.ts`, `lifecycle.test.ts`, `kernel.test.ts`: real SDK tool loop, provider-compatible conversion, system/tools and split boundary, manual and threshold scheduling, simulated overflow, native fallback, worker failures, repeated context, resume/fork/tree/edit/model switch, leased retrieval, external-edit negative controls and visible correction with revision history. Database unavailability was exercised with an invalid storage path and concurrent lock, not a physical disk failure. Changes not observed in the transcript cannot invalidate claims. No live false-positive/negative rate measured.
- **H9–H10:** clean offline build and disposable tarball install above; [API findings](compatibility.md). The smoke provider is not a paid model.
- **H11:** `tests/discovery.test.ts`, `import.test.ts`, `lifecycle.test.ts` verify exact public surface, blocking during confirmation, cancellation, scope and cost review, source drift, closed lineage, overlapping copies, edit masks, fork exclusions, historical-only imports, immutable previous generation during failure, interrupted-worker resume, cancellation immediately before activation, same-manifest no-op and unchanged original files. The large import test indexed 5,001 synthetic events and checked the 16,000 worker-input / 20,000 managed limits, concurrency one and zero pending pieces (2.17 seconds). No project import of the private exports or unreviewed active workspace was performed.
- **H12:** strict preference rejection, automatic interactive and headless startup, restart, destination and exclusion changes, rejection of mismatched session headers before indexing or inference, automatic catch-up after worker failure, recovery of a locked store and delegation on detected compaction conflicts. Pi tests verify the requested reasoning level on a separate registry-routed faux worker. Import tests check reasoning-only overrides and separation of cached proposals by policy. These checks do not establish a particular live provider’s effective reasoning level. The developer live-evaluation command was tested with mocked transport only.
- **H13:** `tests/artifacts.test.ts` covers explicit and structured registration, no additional inference for pure bookkeeping, links before extraction, revision-specific targets, bidirectional and automatic recall, pagination, malicious metadata, duplicates, corrections, branch/edit visibility, imports and a real Pi session with local faux responses. The packed smoke exercises registration and reverse lookup.
- **H14:** `tests/resilience.test.ts`, `tests/kernel.test.ts` and `tests/import.test.ts` cover bounded recovery, independent lag reporting, consecutive repeat folding, validated extraction reuse and collection with pinned readers. These are functional checks; no live cost savings or workload-independent speedup is inferred.

## Long-run measurements

Fixed seed 17, streaming synthetic appends to real SQLite and `offline/fake-v1`. Compaction checkpoints are simulated candidate/confirmation cycles, not 100 live model invocations. The stress and fault runs followed the other synthetic checks sequentially. Peak RSS is process high-water including Node and SQLite; DB bytes are measured after close. Times are milliseconds. Refresh and hit percentiles measure `Kernel.project`, not Pi transcript construction, provider latency or worker catch-up.

| Measure | 100,000 entries | 5,000 with faults |
|---|---:|---:|
| Checkpoints / budget violations | 100 / 0 | 5 / 0 |
| Mean / maximum managed units of 20,000 | 15,885 / 17,345 | 10,857 / 13,307 |
| Jobs / injected failures / final lag | 800 / 0 / 0 | 40 / 7 / 0 |
| Peak worker input / output bytes | 12,315 / 960 | 10,868 / 950 |
| Elapsed / peak RSS KiB | 8,607 / 196,700 | 425 / 122,712 |
| DB bytes / semantic records | 57,749,504 / 4,222 | 3,006,464 / 211 |
| Refreshes / hits / peak cache entries | 100 / 500 / 1 | 5 / 25 / 1 |
| Peak serialized cache bytes | 20,868 | 15,974 |
| Refresh p95 / hit p95 | 9.82 / 0.015 | 4.96 / 0.028 |

The projection fills as relevant material accumulates but stays below its ceiling. Database size grows; these data do not establish constant RSS, or an upper latency bound for all queries. Five fault-run refreshes give only a coarse tail estimate.

## Retrieval and continuity

[24 synthetic cases](quality.md) (12 coding, 12 research): after field remediation the full E variant passed **168/168** literal rubric checks, vs 140/168 without automatic recall (D). Both preserved 24/24 exact required anchor quotes and returned the correct raw evidence on 21/24 first pages, 23/24 with one follow-up. Sources deliberately contain scripted conclusions. The earlier domain-independent result was 165/168. Rewarding explicit reopening conditions restored the three missing replacement-decision checks. The obsolete belief remains superseded by a visible tool result. No rubric changes were made. One pre-merge measurement was missed by explicit search; automatic recall did deliver it. This is not blinded judging or a comparison against a live baseline.

The original file-order summary growth and post-input numbers were reproduced exactly ([table and caveats](replay.md)). Historical branch-aware offline replay results **before field remediation**, one sequential aggregate run with other local tasks running:

| Workload | Checkpoints | Managed mean / max | Calls / max worker input | Final DB bytes | Elapsed ms | First page + further hits |
|---|---:|---:|---:|---:|---:|---:|
| pi | 38 | 19,633 / 19,874 | 5,558 / 15,869 | 57,946,112 | 29,850 | 28 + 1 / 37 |
| pi(1) | 5 | 18,533 / 18,871 | 259 / 15,869 | 6,754,304 | 1,856 | 4 + 0 / 4 |
| pi(2) | 10 | 18,604 / 18,871 | 955 / 15,869 | 14,340,096 | 4,468 | 7 + 1 / 9 |

Zero blocked samples, budget violations, failed jobs or final lag. Peak process RSS 348,712 KiB across the combined run. Of **46 unique** exact-evidence references after removing the shared native prefix, 35 were recovered top five and **37/46 (80.4%)** including one more page, up from 28/46 before tuning. Generic cues often match dozens or hundreds of tool outputs. With the *additional* prior-compaction time bound, **43/46 (93.5%)** were recovered. This is a different test, not grounds to claim the unscoped target passed. The annotations are algorithmic lexical probes using only earlier evidence, not an independent set of human decision judgments. Results were tuned in sample. The three exports are correlated and do not support an independent-trials confidence interval. No content or private identifiers are included in the release.

### Field remediation

The repository reports `docs/field-evaluation.md` and `docs/field-remediation.md` distinguish the original failure from follow-up offline checks. The historical search now promotes both ends of the latest matching episode alongside the lexical winner. On the same private workload this retrieved **46/46** unique targets on page one, with **43/46** for the independently ordered time-scoped search including follow-up. This is particularly favorable to the annotation rule, which samples the first eligible tool result in an interval. This is an in-sample diagnostic, **not** acceptance of the general 90% recall target.

### Continuation and attribution

The repository report `docs/field-evaluation-continuation.md` covers 24 new early checkpoints, 95.335% cache reads on post-checkpoint input and 362/362 finalized associations persisted. Yet 18,797 of 19,434 explicit recall calls were pages of open work; 35/269 new artifact identifiers were historical-only at pause. The run required a launch retry and later received additional user guidance. This is operational evidence, not a matched efficacy trial. Its replay estimates and numeric-support diagnostics are not scores for agent reasoning.

The repository plan `docs/agent-enablement-plan.md` separates preservation, accessible evidence, uncoached discovery and task outcomes. The internal offline checks below do not replace a blind transfer study.

### Protected user sources and explicit exclusions (R5)

R3 could abort every request after a checkpoint on ordinary `task-scheduling` or literal `[redacted]`. It interpreted marker text as proof of a missing protected requirement. R5 removes automatic credential detection, records actual omissions independently, and retains incomplete references with an explicit warning. **Visible credentials can be stored and sent to the worker or main provider.** Explicit `exclude` is not a general privacy filter.

Real Pi 1.10.0, disposable sessions and faux providers: all six cases dispatched on both initial input and continuation, then passed another PMK compaction, restart and exact lookup. The two reported failures now retain the exact words. A configured exclusion retained only the flagged reference and exclusion marker. The packed install also exercised the compound and literal after a checkpoint. Typecheck, lint, build, 170/170 tests, public sample replay, smoke and both stress runs passed. 100k events: 100 checkpoints, 18,327 peak, refresh/reuse p95 11.16/0.018 ms, zero lag. All seven injected failures recovered. Scripted evaluation, opportunity, transfer and retention outputs matched R3. Private replay results below predate the policy change; they are **not** R5 measurements.

### Agent enablement (offline)

The following measurements describe the superseded R3 build and its predecessors.

**Mechanically verified on the following cases; behavioral effect unknown.** Same Node/Pi/hardware as above. Disjoint temporary build, package and Pi home; no live model, reindex of user storage or changes to the installed extension. Starting point `2881973` with pending documentation edits. The repository execution log `docs/enablement-execution.md` records the intermediate experiments.

| Check | Before | After |
|---|---:|---:|
| Offline tests (no skips) | 133/133 | 163/163 |
| Packed production installation + Pi, faux provider | 1/1 | 1/1, including historical correction |
| Public fake replay peak, two projections, 1/1 exact | 849 | 809 |
| Unchanged 24-checkpoint D / E rubric | 140 / 168 of 168 | 140 / 168 of 168 |
| 100k events, managed mean / max | 16,675 / 18,276 | 16,636 / 18,327 |
| Refresh / reuse p95 ms, 100 refreshes + 500 hits | 10.48 / 0.015 | 9.60 / 0.018 |
| 5k faults recovered / final lag | 7 / 0 | 7 / 0 |

Typecheck, Biome, build, sample analysis and replay, tests, scripted evaluation, `pnpm opportunities`, both stress runs and packed smoke passed. The new 100k run took 8.48 s; 193,176 KiB peak RSS, 57,733,120 database bytes, 4,222 records, 800 jobs, 13,148/960 peak worker input/output bytes and 22,208 peak cache bytes. All 100 checkpoints fit, no final lag. Timings are single local runs, not evidence of a speedup.

**Available evidence.** `bench/opportunities.ts` (opportunity-v1) has 36 synthetic scenario clusters across conditional rejection, changing interpretation, unfinished work, links, imported knowledge and noise. Each has two answerable variants and one insufficient-information control. Scoring needs both observations, not a matching number, a summary or a link label. The first three scenarios per family are development and the other three are an internal transfer split. Same author and generator, baseline visible during development, **not independently held out**. With the default 20,000 units and fake worker:

| Complete pair, 72 answerable arms | Before | After |
|---|---:|---:|
| On decision request | 35 | 68 |
| Development / internal transfer (36 each) | 15 / 20 | 34 / 34 |
| In five through decision / immediately after action | 35 / 35 | 68 / 68 |
| Project family alone on decision (12 arms) | 4 | 10 |
| Explicit goal top five / one returned-cue follow-up allowed | 46 / 70 | 46 / 70 |
| ID ceiling / output-only diagnostic / exact-goal diagnostic | 72 / 0 / 66 | 72 / 0 / 70 |
| Decision managed units, summed | 56,822 | 64,391 |

Goal wording survives a short continuation more often. One conditional case has a negation that inhibits a bridge and one project goal gives insufficient cues; both variants of each still miss. Identical pre/post totals do not show anticipation of unpredictable actions. The planted facts, including the correction, precede the five-request window. We did not independently test long-term spontaneous transfer, a repeat encounter or a native-suffix-only answer in this score. The latest-output and exact-goal diagnostics supply explicit focus instead of the automatic lease; the latter leaks the target in the ambiguous case and is **not** an unaided score. The 108 scripted searches plus 82 follow-ups cost 108,249 serialized bytes on answerable arms alone. Across all arms, lines with planted unrelated qualifiers used 23,552 → 23,607 bytes, and 8 → 18 association lines pointed at intended pieces with no other bridge IDs. This is not an estimate of general precision. All 12 two-receipt link cases resolved; substituted descriptions, swapped IDs, roles and digests failed the pair grader. None of the 36 missing-source controls met the pair criterion by construction. No human or agent abstention was graded.

Matched on prefix, cluster and arm: 33 gains, zero losses. Descriptive 95% paired bootstrap intervals (20,000 draws of 36 whole clusters with replacement) were +29.2 to +62.5 percentage points on complete pairs and −6.1 to +9.5 bytes per cluster on planted distractor lines. These do not account for tuning on visible cases. Adding source roles to raw project quotes increased the latter total by 143 bytes over the preceding build without changing complete-pair scores. Keep attribution rather than optimize this proxy.

**Interface and cost.** A 463-item inventory with short records took 24 pages, 78,815 → 79,823 bytes. An unchanged view check now takes 180 bytes and no record fetches, including at 10,000 items. A count misses an equal-size swap; a matched view is not evidence that a caller read every page. A changed continuation reports restart. The delayed edited-resume test went from zero successful main dispatches to one. Pi's serialized content and Code Mode tests verify historical routes, not whether a model will find or use them.

**Independent-author synthetic screens.** Two contributors working separately in this session supplied new scenarios, not a blind external evaluation. The same scorer (`bench/transfer.ts`) ran on the starting sources, R2 and final sources twice. Repeats were byte-identical per build and fixture, including pre-decision prefix hashes across builds. Each scenario has a change, a reversal and a missing source. After a short continuation and five unrelated requests, require both decisive fragments beside their own IDs in automatic recall. The table counts answerable arms, except distractor exposure which includes missing arms. No native suffix credit. No model decision scored.

| Metric, original → final | Screen 1 (18 clusters) | Screen 2 (24 clusters) |
|---|---:|---:|
| Decision pairs, 20k drained | 2 → 3 / 36 | 0 → 8 / 48 |
| Gains / losses | 1 / 0 | 8 / 0 |
| 95% paired cluster interval, net pairs | 0 to +3 | +2 to +16 |
| Decoy arms (interval on change) | 3 → 3 / 54 (0 to 0) | 0 → 1 / 72 (0 to +3) |
| Decision pairs, 20k without drain | 0 → 1 | 0 → 8 |
| Pairs after revealing output, drained | 13 → 14 | 24 → 30 |
| Explicit goal top five, both builds | 32 / 36 | 48 / 48 |
| Decision units, drained | 15,666 → 17,960 | 21,342 → 28,808 |
| Explicit result bytes, drained, both builds | 33,319 | 49,568 |

The last-five, role-required and 2,600-budget drained decision totals equal the first row. Small cases did not actually exhaust the smaller budget. Baseline lacked some project role labels but recovered no complete project pair. Extra cursor pages did not improve explicit recall. Exact ID and applicable label controls reached all answerable pairs. Zero complete pairs on missing arms is a scorer check, not evidence of abstention. Screen 1 gained one link pair, missing the +4 minimum. Screen 2 gained four project and four noise pairs, passing the +6 screen but only four clusters changed. No improvements on rejection, temporal or unfinished cases. A relaxed single-word variant gained 11 pairs vs baseline on screen 2 but exposed two decoys and failed a district-confusion control. Reject it. Retain the conservative probe as a limited improvement, not a reliable substitute for search. Replacing the earlier user objective with “Continue.” while retaining the identical last five actions removed the gains (2/36 and 0/48 on both builds). This controls recent input, not the entire Pi transcript. Use new cases for any further tuning.

**Layer checks.** In `bench/retention.ts`, forcing extraction after each small handoff cost 32 calls instead of zero, with the same 32/32 raw hits. Of eight explicit outcomes among 24 synthetic trials, the older obligation was offered, proposed for resolution and admitted in 2 → 8 cases at each step. A recent-three filter alone would offer none. The proposer was scripted to abstain on all 16 controls, not independently tested judgment. No recent-three losses; serialized candidate bytes 12,623 → 17,288. Related decisions appeared in just 5/24 on both. Raw evidence survived all 60 signal trials; 48 scripted records including assistant claims, 12 archive-only, no repairs. The complete qualified observation rendered 4 → 12 of 12 times against a conflicting unit; 12/12 both builds in each other group. These are focused excerpts, not automatic discovery or truth judgments.

**Private fake replay, aggregate results.** The three correlated workloads scored 46/46 unscoped and 43/46 time-scoped with follow-up on both builds. The separate continuation scored 25/25 and 19 → 21/25, but only 23 targets matched by checkpoint and digest: one matched gain and no losses. Normalization changed which early receipts qualified. Across 53 and 26 projections respectively, zero blocked samples, violations or final lag. Peaks 19,814 and 19,346. Scripted calls 3,308 → 3,308 and 1,261 → 1,245; prompt bytes 50,202,870 → 50,853,997 and 19,162,137 → 19,111,133; response bytes 794,751 → 794,751 and 141,471 → 140,627. Mean refresh on the largest original workload about 96 → 120 ms, continuation 53 → 74 ms. In the continuation, 1,727 selected messages had nested metadata. Nonempty normalized bodies fell from 1,085 to 930. This is a cost of conservative admission, not an efficiency win or an estimate of how many secrets appeared.

**Delay sensitivity.** `bench/lag.ts` uses one virtual worker, nondecreasing recorded time, finalized assistant/tool boundaries and checkpoint or leaf barriers. Each barrier measures outstanding work then forces full coverage, even beyond 15 seconds. The number of barriers with lag at 0/6/12 seconds per request was 39/48/48 of 53 and 23/23/25 of 26 separately. Catch-up exceeded 15 seconds at 0/0/24 and 0/0/0 respectively. Even instantaneous extraction can leave below-trigger work. At 12 seconds four and five in-flight leases respectively were fenced by edits. These are reconstructions with fixed actions, not observed user delays, actual dispatch schedules or forecasts of recovery success.

## Not run and next validation

The offline gates used no live provider; the user-run field deployments are separate. A separate authorized synthetic pilot with GPT-6.3 Astra was stopped early; the only completed pair scored 10/10 with native Pi and 10/10 with PMK. This is insufficient for a comparative conclusion. That earlier pilot did not use private history. The dedicated metered evaluation, matched observational-memory trials, real cache billing, provider-token calibration, cost ratio, human blind review and multi-day deployment remain unverified. Historical input counts are not matched PMK provider costs. Exact artifact identity is not general semantic search. There is no basis here to claim lower total spend, the ≤15% worker-overhead target, better main-task success or superiority over observational memory.

Only a separately authorized comparative provider study may use live inference. Isolate the agent directory, use reviewed nonprivate data and set explicit provider, model and spending limits. [Metered synthetic extraction](development.md) tests the worker, not the main agent's discovery of memory. A controlled integration exercise may force compaction, branching and resume in disposable projects. A field evaluation must instead run unattended, with automatic compaction and no corrective prompts. Report the two separately. Match task, model versions, suffix, reserves, time, step and cost ceilings as closely as possible; mark unavailable comparisons as not run. Score held-out outcomes, unnecessary work, stale claims, evidence quality, latency and reported usage including cache and worker costs. Require blinded review of disputed decisions before adoption.
