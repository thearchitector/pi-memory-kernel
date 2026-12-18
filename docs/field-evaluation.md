# Field evaluation: first sustained project-memory run

**Verdict: useful evidence retrieval, not ready for unattended use.** The kernel preserved the underlying experience and successfully compacted once. It did not reliably carry working state through the next cycle. It stopped the agent before the host would compact, changed the expensive prompt prefix almost every turn after compaction, discarded valid semantic progress twice, and lost nested artifact registrations. The system should not be judged successful on the basis of import completion or bounded bytes alone.

This is an aggregate-only analysis of one real run, not a controlled comparison. It is separate from the package's published file list. No private examples, paths, queries, hashes, artifact names or work products are included.

## Evidence and limits

- Pi 1.10.0; main GPT-6.3 Astra, 272,000-token window; worker GPT-6.2 Sol, low reasoning. One confirmed snapshot of 2,936 explicitly selected documents. The import and the subsequent live session had separate usage counters.
- Reconciled the final status with the active branch, Pi usage receipts, tool calls (including calls inside Code Mode), checkpoint and job history, active SQLite materializations and project generation. Used owner-only disposable copies, including the live WAL, with SQLite quick checks. No model calls, re-execution of logged code, original artifact inspection, or changes to source storage or settings.
- From first user input to the abort: 15 h 52 min elapsed, including an 8 h 57 min gap between an earlier provider error and the second user input. About 6 h 55 min outside that gap, including tool waits. Not 24 hours of uninterrupted inference. Two user messages, 628 usage-bearing assistant responses, three earlier assistant errors and one final aborted response. The earlier connection/timeout errors and the final PMK abort are different incidents.
- **Observed** means persisted usage, events, receipts or counters. **Replay** uses the installed Pi projection/usage logic and PMK's actual code. Exact transient prompts, job completion times and provider cache keys were not recorded. To estimate changing projections, replayed the visible branch using its recorded jobs, capped availability at the next job start and varied assumed completion delay from 0 to 10 seconds. The full replay used 8 seconds; sensitivity checks covered the post-compaction interval. This approximates scheduling, not exact live projections. There was no matched native run, blinded answer grading, or independent project acceptance test.

## 1. Why the run stopped — confirmed

`src/context.ts:contextEstimate`, `src/projection.ts:headroom` and `src/pi.ts:Runtime.context` reproduce the warning and the actual `ctx.abort()` call on the last pre-request branch. The preceding successful request had 227,165 input tokens. The final aborted assistant entry recorded zero usage.

| Last request preparation | Tokens or budget units |
|---|---:|
| Model window | 272,000 |
| Safety reserve (10%) | 27,200 |
| Output reserve | 16,000 |
| PMK admission threshold before its own contribution | 228,800 |
| Pi usage estimate | 228,688 |
| PMK unmanaged estimate including 1,024 padding | 229,712 |
| Remaining PMK allowance | −912, clamped to **0** |
| Pi threshold with the configured 32,768 reserve | **239,232** |

Pi's `shouldCompact` returned false: its estimate was still 10,544 tokens below the threshold. PMK's managed contribution uses conservative UTF-8 byte budgets, distinct from native tokens. Pi usage may already include an earlier injection; PMK does not assume it can subtract that. This was **not an observed provider overflow**, a failed import or an exhausted worker circuit. The eight pending semantic pieces do not enter the failed admission calculation.

Before PMK owns a checkpoint, a zero allowance just omits optional recall. Replay found 25 such successful requests before compaction. After PMK owns the summary, it must keep protected references; a zero allowance blocks that projection and aborts. Replaying without ownership took the non-aborting path. Even the last successful request had only 461 managed units available. Repeating the turn or switching off optional recall alone does not solve this.

**A second obstacle:** Pi's offline `prepareCompaction` reproduced the first cut exactly. At the end it offered a 49-entry retained suffix before the abort, but `validBoundary` rejected it. The two failed assistant entries had unmatched tool calls and were subsequently removed by Pi with null context edits. PMK checks raw entries, including these invisible calls. Of 30 late boundary probes (29 pre-request points with less than full allowance and the final branch), 0 passed the raw check and 30 passed when just the two applicable tombstones were respected. These were offline probes, not 30 actual compactions. A second native trigger would have taken PMK's fallback path at this check; live fallback count was zero. Validating the boundary does not guarantee catch-up or promotion would succeed.

## 2. Largest economic failure — prompt prefix churn

| Provider receipts | Before checkpoint | After checkpoint |
|---|---:|---:|
| Successful responses | 386 | 242 |
| Input including cached tokens | 53,436,839 | 32,969,319 |
| Average input per response | 138,437 | 136,237 |
| Cache-read tokens / input | 97.50% | 11.40% |
| Average uncached input per response | 3,466 | 120,703 |
| Main reported USD equivalent | $34.37 | $236.90 |
| Pi estimated cache re-billing within that cost | $8.33 | $220.24 |

The one confirmed checkpoint reduced 239,581 tokens before compaction to 40,536 on the next request (−83.1%, an observational reset, not a baseline comparison). Yet mean main cost per successful response rose **11.0×** at almost the same average input length. Across the whole run, Pi's own cache accounting reproduced 597 misses, 30,074,526 re-billed tokens and **$228.57 of $271.27**. This is an estimate *within* main cost, not another charge or guaranteed recoverable savings.

`Runtime.context` replaces the summary near the front of retained history with a newly ranked projection. `Kernel.advance`, record commits and changing budgets frequently invalidate its lease. Before the checkpoint only a tail recall message changes. Afterward 227/242 requests read exactly 11,648 cached tokens. This collapse began immediately, before either context edit. The served model was unchanged. In replay the summary changed on 231–236 of 241 adjacent successful post-checkpoint requests; in the 8-second replay all 227 fixed-prefix reads coincided with a change. This is strong evidence of prefix invalidation, not proof that every miss was caused by PMK. Pi's estimator also counts changing tail content and cannot isolate expiry or provider behavior.

**Implication:** keep the committed prefix byte-stable between checkpoints where safe. Put changing working state in a bounded late block, without duplicating the budget or leaving obsolete instructions in a frozen prefix. Invalidate or replace a checkpoint when edits or corrections require it. Simply freezing the existing summary would preserve stale state and broken record pointers.

## 3. Two edits erased hours of interpretive progress

`src/sqlite.ts:append` clears all applied jobs and heads on every context edit. In both cases the removed failed assistant entry was **beyond** the committed cursor. No earlier accepted job needed that entry. PMK nevertheless started over at the beginning, including from before the checkpoint.

| Semantic epoch | Successful jobs | Piece visits | Furthest source position |
|---|---:|---:|---:|
| Original | 194 | 1,175 | 1,032 |
| After first removal (target 1,038) | 141 | 927 | 843 |
| After second removal (target 1,238) | 240 | 1,493 | 1,276 |

- 575 successful jobs existed, not just the 240 on the active chain. **335 jobs and 2,102 of 3,595 piece visits** belonged to displaced chains. These are work counts, not an exact allocation of provider cost. Three failed job rows also remained; `failures: 0` means no outstanding failure at the current cursor.
- During the 98 successful requests between edits, replay estimated median lag of 645–651 pieces. The active semantic frontier was being rebuilt from much older evidence while the agent kept working. The second rebuild largely ran during the long input gap. Final lag of eight hides these excursions.
- All 61 saved checkpoint record IDs initially existed. **None** were current after the rebuilds, although all 62 checkpoint source references including the user reference still resolved. At the same pre-checkpoint cutoff, the original interpretation cited 393 distinct pieces; the final rebuild cited 301 of those and retained the same kind for 226. This measures interpretation drift, not 167 proven mistakes. The immutable source and the meaning assigned to it are different guarantees.
- The checkpoint allocated 43/61 record lines to pointers only, including 31/35 open-work lines. The final 330 heads included 125 open records, 56 with no citation in the retained tail or later. Age is not proof of staleness. Still, numerous pointer-only lines and invalidated IDs are a poor handoff. Late replay shrank to no inline record prose before abort.

## 4. What the agent actually used

**Evidence integrity was strong.** All 1,281 branch entries were indexed. Two removals explain the difference between 1,503 stored and 1,501 visible pieces. 1,493 were covered; the last eight remained pending. All 1,010 local citations on current heads matched visible IDs, parts and digests. The first user message was quoted in the saved checkpoint. The second arrived later. This does not prove that either instruction was obeyed.

**Recall was used, disproportionately for address lookup.** There were 35 direct and 45 nested `pmk_recall` calls. All 35 direct calls returned items. Of 29 direct text searches, 26 returned the immediately preceding entry; 27 were followed within ten entries by a link targeting returned evidence. Of 22 nested exact lookups beyond the retained boundary, 20 addressed the same original user entry and returned its text. All 22 addressed real evidence, but only three distinct entries were involved. This demonstrates long-range access, not 80 independent successes or a 90% historical-recall score. Repeated checking can reflect useful reorientation or poor continuity.

**Nested registrations were unreliable.** 41 direct `pmk_link` calls yielded 38 accepted results and 42 durable associations across 38 identifiers. Three were refused. Of 15 nested calls, 14 reported acceptance and one was refused. **All 14 accepted nested identifiers were absent from the artifact index** and none of their wrapper entries had a receipt. `src/source.ts:toSource` recognizes finalized top-level results, not a nested tool's transient metadata. The outer Code Mode log had truncated argument strings, not complete validated receipts. Do not reconstruct links from prose or truncated arguments.

**Some recalled content came back as new evidence.** The wrapper is stored as a generic tool result. 21 stored entries contained PMK's recall warning; 14 contained registration acknowledgements. Five current heads cited pieces with the recall warning. Mixed results may also contain real new observations, so this does not prove five false beliefs. It does demonstrate that the no-recursive-ingestion guarantee fails across this boundary.

## 5. Did the project import help?

- The 2,936-document snapshot contained 6,619 pieces and 54,505 selected passages. All 54,505 statements matched their own cited normalized text, all 57,365 citations matched digests, and every document contributed a selection. Statement bytes were 87.7% of normalized piece bytes. This is dense indexing, not strong semantic compression. Of 51,680 distinct topic labels, 50,415 occurred once. Topic generation was expensive and offered little label reuse; the exact share of repairs caused by labels is unknown.
- **No explicit recall call selected project scope.** Automatic retrieval and worker support are separate. 23/330 live heads carried project support (29/29 valid references, 26 distinct documents, five heads citing multiple documents). This proves cross-source bookkeeping, not that the main agent read, correctly interpreted or benefited from each source.
- **Offline known-item check:** 79 recorded read calls named 59 distinct imported paths. Querying PMK's project store by the full path returned the correct document first for 59/59. Filename-only searches returned it first for 54/59 and within five for 55/59. These are unusually strong cues to known documents, not a held-out reasoning or fact-recall benchmark. No referenced file was opened for this check.
- **Automatic relevance proxy:** in the 8-second replay, project candidates appeared on 587/628 successful request projections, covering 585 documents. For the 79 reads above the exact document appeared on the request that chose the read in 5 cases, in the latest five projections including that request in 9, and immediately *after* the read in 32. Counted displayed document IDs, not correctness or whether the read was necessary. Some reads were grouped; one call is not one independent trial. The pattern suggests reactive lexical matching more than anticipation. Other relevant documents may also be useful. We lack live injection logs to establish actual exposures.
- Across 277 direct and nested read calls there were 202 distinct normalized paths and 242 distinct argument sets. This flags opportunities to investigate repeated work; a repeated path may be a verification or a different range. No defensible count of avoided experiments, forgotten decisions or better conclusions is available from this run alone.

## 6. Adoption gates and priorities

- **Bounded managed size:** live maximum 18,571/20,000; replay mean 11,097 across successful requests. No observed overrun. **Continued operation failed** despite the cap. Total native context grew again, and only one checkpoint completed.
- **Worker:** 3,122,775 tokens / 86,519,773 main tokens = 3.61%, below the preliminary 15% target. Live worker $8.38 equivalent versus main $271.27. 719 requests included 141 repairs (19.6%). The 6,587-second worker timing counter includes background work and can overlap nested recovery; it is not blocked main time. The separate successful import run reported $15.52, 268 dispatches, 71 repairs and 11 reductions; not a total for earlier failed attempts.
- **Hot path:** live 561 refreshes, 47 local cache hits (7.7%), 92.96 seconds aggregate refresh time (~166 ms/refresh). Replay projection p95 about 135 ms on refresh and below 1 ms on reuse. Not a live p95 or total hook measurement. Local cache hits and provider prefix reuse are different metrics. The import-time status command was also reported blocked despite the simulated TUI test; no terminal event trace establishes why.
- **Not established:** general reasoning benefit, 90% exact fact recall, 85% decision continuity, stale-state precision, complete constraint adherence, task success against a matched baseline, or actual billing. No final normal answer was recorded. One interrupted field run supplies neither a control nor enough annotated outcomes to claim these targets.

Recommended order before another unattended deployment:

1. **Preserve liveness and cache locality together.** Initiate a safe checkpoint at a supported turn boundary before managed capacity collapses. Use the same edit-aware view as Pi for tool boundaries; keep truly unmatched calls protected. Handle sudden tool growth, slow extraction and native fallback without silently dropping anchors. Keep changing content out of the early prefix. Test two consecutive cycles, including a late oversized tool result and null edits, with no abort loop or stale prefix.
2. **Preserve valid receipts across edits.** Fence in-flight work, retain the provably unaffected prefix and its IDs, invalidate from the first affected dependency, and retain branch isolation. Test an unprocessed tail deletion with zero prefix inference, and a real earlier correction that must invalidate downstream state.
3. **Enforce finalization across tool wrappers.** Require a structured receipt end-to-end or refuse nested registration before claiming acceptance. Keep recalled payloads out of fresh evidence while retaining separable new observations. Test nested lookup, cancellation, idempotence and restart through the real wrapper.
4. **Improve useful recall, not merely recall volume.** Prefer concise self-contained current decisions and active constraints over pointer lists, bound stale frontier competition, and distinguish imported retrieval from recent-address lookup. Measure source-level exposure and later use with bounded privacy-safe counters. Investigate topic overhead and import visibility after the correctness issues. No bigger model or larger batch is indicated by this evidence.
