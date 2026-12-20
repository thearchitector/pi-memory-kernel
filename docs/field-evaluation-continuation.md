# Field evaluation: continuation across 24 automatic checkpoints

**Verdict: PMK sustained the investigation and preserved useful, retrievable evidence. It did not establish that the research improved because of PMK.** The strongest results are context survival, cache stability and factual support for many extracted measurements. The weakest are repeated scans of unresolved work, the quality and discoverability of some artifact associations, and recall before a document is needed. The first prompt after a branch change still aborted. This was not a clean end-to-end unattended pass.

This is the continuation of the [first deployment](field-evaluation.md) after [remediation](field-remediation.md), not a matched control. The report contains aggregates only. No private names, project instructions, outputs, paths, queries, examples or identifiers are reproduced.

## What was evaluated

- The supplied Pi export matched **all 12,816 selected branch entries**, in order and in full, including the earlier investigation. The original append-only trace also had five entries on the abandoned branch. SQLite's active path exactly matched the export. Both session and project copies passed SQLite quick checks. Analysis used private disposable copies including the session WAL, the sealed project snapshot, final status, Pi 1.10.0 and local PMK code. No live inference, logged-code execution, original artifact inspection, benchmark execution or edits to the investigation.
- **Scope:** 11,535 selected entries since restart; 5,580 usage-bearing primary assistant responses, 5,579 primary tool results and 32,838 recorded child calls. The database totals include inherited work; the status usage and checkpoint counters are for this runtime. The main model was GPT-6.3 Astra; the worker was GPT-6.2 Sol with low reasoning. The previously imported generation contained 2,936 documents. There were 24 delegated results, 23 completed and one error. Their summaries report 655 tool uses, not individual call histories. We can audit the parent and its recorded children, not certify each delegate's behavior.
- **Observed** below means logged actions, receipts, counters or persisted data. **Replay** used chronological evidence and the actual validated revisions, not synthetic worker answers. All 2,375 applied job keys reproduced. Job completion times were not recorded; estimated availability was start plus six seconds, capped by the next job start and checkpoint, never before its sources. Explicit lookups were also tested at zero and twelve seconds. Projection probes use fresh ranking at generous headroom, not the unknown live cache lease or exact transient prompt. The separate request sample used seven seconds and a 19,936-unit projection allowance before the outer wrapper. None of this proves exactly what the provider saw.

## 1. Endurance, interruptions and the four pending pieces

Elapsed time was **21 h 01 min**, including about 10 h 27 min of reported top-level tool durations. Nested and background durations overlap; don't add them. From the successful continuation to the next user entry, Pi ran **16 h 37 min, 4,995 successful responses and 22 new compactions** without another user entry. Two substantive user messages then preceded the last two checkpoints. A final user request paused the work and the assistant ended normally. The late phase is not an unattended control. Neither was initial launch: one request was aborted before successful continuation. Nine subsequent assistant errors were removed by nine null edits; all three unmatched tool calls belonged to those removed errors. No later abort was logged.

**Why the initial retry was needed.** A completed five-piece job included four pieces on the common branch and one on the abandoned suffix. A second one-piece job was also off-branch. Neither receipt could be reused intact. A replacement four-piece job started 6.3 seconds before the first new prompt; the next job started 3.0 seconds after it. That prompt aborted almost immediately; the retry came 7.5 seconds later. This is consistent with genuine catch-up across a split job, not evidence leaking from a sibling or the old moving-queue bug. Exact completion time is unknown. All other completed jobs remained applied. The three identical continuation messages in the first new checkpoint were all on the selected ancestry; two others were on the excluded sibling. A better launch behavior would briefly wait for this bounded recovery rather than require another user message.

**Why waiting at shutdown didn't help.** All entries were indexed. The 2,375 receipts matched the first 14,515 visible pieces, in order, including digests. The remaining **four pieces** were one assistant action, a tool result and both pieces of the final assistant response. Together they were 2,745 UTF-8 bytes, below 8,000; `signalNeeded` returned false on the copied store. No user piece, cue or 128-piece threshold forced a batch. `agent_end` clears nested state but does not force extraction. `/pmk:status` does not dispatch work. These are archived, searchable observations, not four failed jobs. The final handoff is **not** covered by semantic extraction; the pause instruction itself is covered but has no direct citation in the current heads. There is no reason to keep Pi open merely to wait for zero. No additional inference was dispatched for this evaluation.

## 2. Operational efficiency

| Measure | First deployment | Continuation |
|---|---:|---:|
| Confirmed checkpoints in run | 1 | 24 early; 12 attempts deferred, zero native fallbacks |
| Cache reads / input after first checkpoint in run | 11.40% | **95.335%** |
| Average uncached input per post-checkpoint response | 120,703 | **6,009** |
| Average reported main cost per such response | $0.979 | **$0.104** |
| Worker tokens / main tokens | 3.61% | **1.32%** |
| Repairs / worker calls | 19.6% | **39 / 2,223 = 1.75%** |

All 24 persisted summaries, parents and cut points matched confirmed rows. Each interval after a new checkpoint had **94.70–95.75%** cache reuse, including cold starts. Median pre-checkpoint estimate was about 208k tokens; median first subsequent input about 39k. Paired reductions were 80.6–83.4%. These compare Pi's estimate with the next provider receipt. Two requests entered the pressure path. The final reported managed use was 19,339/20,000. No blockage in 1,068 selected full-budget replay probes; not a live maximum or proof for every prompt.

Primary input was 718,871,603 tokens, of which 685,118,367 cached, plus 911,307 output. The worker used 8,959,702 input and 517,331 output, with five batch reductions. Reported equivalents: main **$580.53**, worker **$23.09**, together **$603.62**. Delegate summaries separately report **$29.77** (about $633.38 combined using unrounded main and delegate receipts and the displayed worker amount). Excludes prior import and reconstruction. These are not subscription invoices. Pi's cache-waste estimator still counted 28.58M re-billed tokens and about **$217.21 within main cost**. Its 1,024-token threshold often flags changing tails; not all misses can be attributed to PMK or eliminated. This is a large relative improvement, not evidence that repeated inference is cheap.

## 3. Reasoning continuity, productivity and stagnation

**Continuity is strongest at the evidence level.** All 100 expected user-reference occurrences across the 24 checkpoints were present with no foreign anchors. All 759 semantic lines matched active record IDs and statuses at their cuts and had resolvable source pointers. Fifteen were marked partial. 633 cited only evidence before the retained tail. In first-request replay, 213/219 saved decision occurrences and 305/317 open-work occurrences returned in the working summary; including late recall, 739/759 saved records returned. This measures delivery potential, not an 85% reasoning score. The live header protects user references; dynamic memory is re-ranked, not a verbatim resend of the checkpoint.

**A behavioral check was weaker.** For each checkpoint we looked for distinct words from saved claims in the next 25 top-level tool results' recorded non-memory action arguments, excluding status polls. Words had to be at least six characters, occur in 1–50 session pieces and not look like IDs. For old claims we excluded cues already in the retained tail. Of 188 eligible old decision occurrences, 11 had a returning cue, versus four using the next checkpoint's action window and one shifting by six windows (circular controls). For 246 old open-work occurrences the corresponding counts were 14, 17 and 11. At 100 actions the advantage for decisions disappeared (24 versus 28 and 18). This is weak evidence for short-range decision relevance and **no convincing advantage for old open work**. Lexical recurrence can miss paraphrases and cannot establish obedience or cause.

**Experience evolved, but unresolved work accumulated.** 5,042 applied versions yielded 2,801 latest records. 979 IDs had multiple revisions; 394 changed across checkpoint intervals, including 69 ending resolved, 14 superseded and one contradicted. Of 311 current decisions, 222 have conditions or reopening guidance. The latest heads include 348 resolutions, 27 supersessions and two contradictions. One still-open task accumulated 102 versions; only eight citations are carried on its latest revision. At the first new checkpoint there were 72 eligible open records; at the last, 447; at pause, **463**. Of those, 439 have no citation in or after the final retained tail, including 46 entirely before this continuation. Age does not prove staleness. A backlog this large makes undifferentiated enumeration ineffective.

**The work did not simply stop or rerun one command.** The trace contains 119 shell calls lasting at least a minute; all command strings were distinct, 116 returned success and 101 results were later linked. There were 520 successful write/edit actions covering 466 recorded path labels, not 466 verified products. Of 269 newly linked identifiers, 211 were later used in successful reads and 185 were read again across a checkpoint. This is longitudinal reuse, not proof that PMK caused the read. Conversely, 7,746 successful reads used just 2,707 distinct argument sets. Ten path labels account for 938 reads. Changes to the underlying objects are unknown. Distinct commands can repeat the same idea; repeated reads can be necessary.

**No demonstrated project-level win yet.** The final response distinguishes narrower measured gains from the still-unverified full objective. Activity persisted late: after the second substantive intervention, 567 successful responses and 18 minute-plus tool waits preceded the pause request. This phase had different guidance and cannot be credited to autonomous adaptation. The evidence supports continued experimentation and revisiting prior work, not a conclusion about the quality of new hypotheses, avoided experiments or a verified improvement over the old best. Evaluate the prior accepted baseline and final candidate under matched, isolated load and the same acceptance criteria, with repeated paired measurements and uncertainty. A positive benchmark would establish project progress, not the counterfactual effect of PMK.

## 4. Did the agents use the two tools correctly and effectively?

**No.** Successful child execution is not synonymous with a useful answer or durable registration.

### `pmk_recall`

There were **19,434 calls** (one direct, 19,433 nested). These are local tool executions, not 19,434 model requests. 309 nested calls were inside failed wrappers. The main pattern was not historical investigation:

| Purpose | Calls |
|---|---:|
| `@open` pages | 18,797 (96.7%) |
| Exact session evidence | 246 |
| Session text | 239 |
| `@recent` | 114 |
| Project | 17 |
| Exact artifact | 17 |
| Anchors / exact record | 2 / 2 |

- **Repeated polling:** 1,212 wrappers paged `@open`; all cursors advanced within each scan and all scans started at the beginning. 979 scans followed the last within a minute. In six-second reconstruction, 1,141 cursor sequences matched full enumerations exactly; 515 scans found no change in the open revision set. A simple code-pattern check found 332 using item lengths without pushing items into a list. The checkpoint wording explicitly says “page all via pmk_recall”; that likely encourages needless work. The pages took just 40.2 seconds of recorded local child execution. The surrounding assistant turns used 167,763 output tokens, **not** all overhead: 1,179 wrappers also called at least one different tool. Do not bill the entire turn to pagination.
- **Exact recall worked but was narrow:** 856/857 requested session source references resolved. Of those requested, 818 pointed to user messages. The original user entry was requested 211 times. 196 calls requested all three continuation messages. Only 15 requested pieces were pre-tail tool observations. No time-scoped, historical-mode or forward-link requests were observed.
- **Useful receipt finding:** chronological replay returned nonempty results for all 239 session text searches. 217 included very recent evidence; 179–181 also included pre-tail evidence. In 127 cases a returned target was linked in the same or next ten entries; 82/114 recent lookups showed the same pattern. This is consistent with using recall to obtain registration targets, not a general relevance score.

### `pmk_link`

- 130 direct attempts: 129 accepted, one refused. 214 nested attempts: 201 pending acknowledgments, 13 refusals. Three pending acknowledgments were inside failed parents and correctly produced **no receipts**. The same three identifiers were linked later. All **144 direct and 218 nested finalized associations** matched durable rows exactly. All 362 evidence digests and all 119 record-version targets checked out. No reconstruction from wrapper prose was needed.
- **Durability is not discoverability.** At pause, paginating actual reverse lookup on a disposable copy exposed 265/362 associations by default and all 362 with historical mode. Only 24/119 record-target associations were current by default versus 241/243 raw targets. Of 269 distinct identifiers, 35 were historical-only. Revision and correction rules intentionally prevent stale associations migrating to successors. Agents tried only 17 reverse lookups (14 distinct identifiers); replay found 12–13 nonempty. None requested historical mode. The default empty response gives little guidance about retired links.
- **A link is not supporting proof.** 39 associations pointed at assistant pieces, eight at delegate messages and 315 at tool results. A numeric test below found substantially weaker support for link descriptions than for semantic results. For new measurement registrations prefer the precise tool-emitted piece(s) over a mutable task record or the code that requested a measurement. Opaque identifiers were never opened or verified.

## 5. Project memory: available, often late

Status counted 5,438 automatic recall deliveries, 4,061 with project items (74.7%). All 17 explicit project lookups hit, in 12 successful wrappers. Finalized hints named 33 distinct imported sources; in two wrappers at least one hinted source appeared in a subsequent semantic citation within ten entries. None of the 12 was followed by an exact-path read of a hinted source. That cannot tell us whether a read was avoided. Of 2,801 current heads, 94 carried project support, 25 from multiple documents; all 125 project references resolved across 89 documents. This is provenance, not external verification.

For 293 successful read calls whose argument labels matched imported paths, we checked whether that same source would appear in automatic projection before and after the action. Repeated calls and calls sharing one decision are not independent. These are retrospective probes, not captured injection logs.

| Exact source in replay | All 293 reads | First observed read of each of 107 sources |
|---|---:|---:|
| On the decision request | 59 (20%) | 20 (19%) |
| Within five requests through the decision | 93 (32%) | 27 (25%) |
| On the next request after the read | 178 (61%) | 70 (65%) |

Explicit full-path lookup placed the intended source first for 107/107. The first deployment's decision-request rate was 5/79, but the read sets differ. The best supported conclusion is that **PMK can find a named document much more reliably than it can anticipate the need for it**. The 17 explicit hits cannot substitute for this test.

## 6. Signal versus noise

**Useful precision in spite of noise, not a clean memory.** All 8,400 local citations on latest records matched visible piece digests. Of 1,892 non-retired results, decisions, lessons and beliefs, 1,836 cite at least one tool result, but 41 cite only assistant evidence. A digest establishes identity, not entailment.

A transparent numeric check took distinct nonzero decimal literals with at least three fractional digits per statement, preserving sign, and searched its cited pieces for a value within half a unit of its last printed decimal place. Controls shifted the evidence cyclically by one and five records in version order within the same population. This tests transcription and citation alignment, not metric identity, direction of comparison, statistical validity or omitted context. Derived values, unit conversions and different precision can fail; coincidentally equal values can pass.

| Population | Values matched | Shift by one / five | All values matched per eligible item |
|---|---:|---:|---:|
| Current proposed results citing continuation evidence (1,090 total) | **877/935 (93.8%)** | 192 / 17 | 327/365 |
| Distinct checkpoint versions (549 total) | **116/128 (90.6%)** | 21 / 1 | 58/66 |
| Link descriptions against attached piece, per association | **36/114 (31.6%)** | 19 / 0 | 13/46 |

Pooling each identical identifier/description pair's receipts, full originating entries and original targeted record citations raised link support to 48/102 values; 16/42 eligible descriptions matched completely. A single association need not justify a whole description, but even this broader test leaves substantial gaps. Do not treat unmatched values as proven fabrications.

- **Contamination test:** 825 latest records cited at least one piece containing a PMK tool name or a missing-file diagnostic. None reproduced those literal markers in its semantic prose. Among 281 current results with such citations, 238/250 tested values matched (38 after a one-record shift). Other results matched 639/685 (133 shifted). Noise and signal often coexist in one source. This supports selective extraction, not blanket deletion of noisy receipts or a claim that noise helps.
- **Repeated diagnostics:** 1,161 of 4,153 nested shell calls reported errors. Of those 1,161, 868 included a cannot-access diagnostic. These can be expected existence probes, not failed experiments. They still consume context when repeated. Prefer a quiet existence check where absence is routine.
- **Quarantine trade-off:** no new tool-result piece contained the checked PMK recall warning or registration acknowledgments. But 438 successful wrappers with a successful non-memory child yielded no separable fresh text. The agent can have seen useful information that semantic extraction never received. The assistant's own wrapper code remains evidence. In an every-50th-response sample (112 replay requests), eight recall blocks contained `@open`, five contained missing-file diagnostics and 15 contained a redaction marker. These overlap.
- **Redaction deserves a targeted test:** 3,804 new pieces contained redaction markers. In 3,134 assistant and 657 tool-result entries with markers, an `sk-` pattern occurred **inside** an alphabetic word. The matching spans plus one preceding letter reduced to just two distinct lowercase forms in assistant arguments and four in visible tool outputs. This is strong evidence of overmatching, not permission to weaken secret handling. All four refused raw-target requests included a redacted target. Avoid silently treating masked evidence as complete.

## Priorities before another run

1. Remove the instruction to enumerate all open work. Support compact change-aware inspection within `pmk_recall`, prioritize relevant unresolved decisions and require evidence for closure. Never auto-resolve by age.
2. Make evidence-first linking easier. Distinguish refused, pending, finalized, corrected and historical-only results. Offer a clear historical retry when appropriate without treating a retired association as current. Check descriptions against the intended receipt before relying on numbers.
3. Handle a short branch-recovery wait and make the idle tail explicit. Distinguish indexed-but-below-threshold from in-flight, failed or blocked work. Consider a bounded final flush, accounting for provider cost and cancellation.
4. Test the redaction boundary with synthetic credentials and ordinary words. Preserve safe separable non-memory observations without admitting wrapper summaries as fresh evidence. Evaluate anticipatory retrieval on held-out actions, not just hit counts.
5. Keep the operational and research verdicts separate. This run passed repeated compaction, cache stability, finalized nested durability and worker overhead targets. It did **not** establish a causal reasoning improvement, universal correct tool use, a clean unattended launch, or verified success on the project's full objective.
