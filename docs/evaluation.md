# PMK 0.1.0 evaluation

**Experimental.** The offline gates demonstrate mechanical limits, provenance and recoverability on these cases. They do not establish that a live agent makes better decisions. In particular, unconstrained exact retrieval on the private workload missed its 90% adoption target.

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

[24 synthetic cases](quality.md) (12 coding, 12 research): the full E variant passed **165/168** literal rubric checks (84/84 research, 81/84 coding), vs 140/168 without automatic recall (D). Both preserved 24/24 exact required anchor quotes and returned the correct raw evidence on 21/24 first pages, 23/24 with one follow-up. Sources deliberately contain scripted conclusions. Relative to the prior 168/168 result with file-specific ranking, three late coding summaries now omit the replacement decision. The obsolete belief remains superseded by a visible tool result. No rubric changes were made to forgive these misses. One pre-merge measurement was missed by explicit search; automatic recall did deliver it. This is not blinded judging or a comparison against a live baseline.

The original file-order summary growth and post-input numbers were reproduced exactly ([table and caveats](replay.md)). Final branch-aware offline replay results after tuning, one sequential aggregate run with other local tasks running:

| Workload | Checkpoints | Managed mean / max | Calls / max worker input | Final DB bytes | Elapsed ms | First page + further hits |
|---|---:|---:|---:|---:|---:|---:|
| pi | 38 | 19,633 / 19,874 | 5,558 / 15,869 | 57,946,112 | 29,850 | 28 + 1 / 37 |
| pi(1) | 5 | 18,533 / 18,871 | 259 / 15,869 | 6,754,304 | 1,856 | 4 + 0 / 4 |
| pi(2) | 10 | 18,604 / 18,871 | 955 / 15,869 | 14,340,096 | 4,468 | 7 + 1 / 9 |

Zero blocked samples, budget violations, failed jobs or final lag. Peak process RSS 348,712 KiB across the combined run. Of **46 unique** exact-evidence references after removing the shared native prefix, 35 were recovered top five and **37/46 (80.4%)** including one more page, up from 28/46 before tuning. Generic cues often match dozens or hundreds of tool outputs. With the *additional* prior-compaction time bound, **43/46 (93.5%)** were recovered. This is a different test, not grounds to claim the unscoped target passed. The annotations are algorithmic lexical probes using only earlier evidence, not an independent set of human decision judgments. Results were tuned in sample. The three exports are correlated and do not support an independent-trials confidence interval. No content or private identifiers are included in the release.

## Not run and next validation

The gates above used no live provider. A separate authorized synthetic pilot with GPT-6.3 Astra was stopped early; the only completed pair scored 10/10 with native Pi and 10/10 with PMK. This is insufficient for a comparative conclusion. No private history was transmitted. The dedicated metered evaluation, matched observational-memory trials, real cache billing, provider-token calibration, cost ratio, human blind review and multi-day deployment remain unverified. Historical input counts are not matched PMK provider costs. Exact artifact identity is not general semantic search. There is no basis here to claim lower total spend, the ≤15% worker-overhead target, better main-task success or superiority over observational memory.

For the next run, provision an isolated `PI_CODING_AGENT_DIR`, credentials and a hard provider-side budget. Use only reviewed nonprivate data. First run [metered synthetic extraction](development.md), then launch `pi -e /absolute/package/path` with the selected session model. Confirm project scope and costs on a disposable project. Run (1) weak/strong transfer with a negative control and (2) a cross-worker queue fix with a concurrency regression test in separate fresh directories. Force `/compact`, branch and resume each. Repeat identical seeds, prompts, suffix, model versions, output reserve, step/time and cost ceilings under native Pi alone, documented and capped observational memory alone, and development harness D/E (internal recall ablation vs default; match the total ceiling). Score held-out acceptance tests, duplicate experiments, stale claims, evidence, latency and reported input including cache reads/writes, output and worker costs. Require blinded review of disputed decisions before adoption.
