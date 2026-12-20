# Agent enablement: execution and validation plan

**Status: offline implementation and internal evaluation recorded in [the execution log](enablement-execution.md). Live and independently blind validation remain outstanding.** This is the next work after the [continuation evaluation](field-evaluation-continuation.md). It supplements [the V1 contract, §§3, 11 and 14](pi-memory-kernel-implementation-plan.md). It does not authorize deployment, private-data transmission, new live inference, reindexing or restarting the stopped comparison harness.

## The design decision

**Make the agent better equipped to inquire, not more obedient to a memory workflow.** PMK preserves experience, exposes its origins and makes relationships discoverable. The agent owns the question, the investigation, the decision and the standard of proof. A worker can record an observed resolution; it cannot declare a task finished because the agent moved on. A successful outcome may involve an unexpected sequence of lookups or none at all.

Design for three things together:

1. **Mechanical integrity.** The right experience survives, the wrong scope stays inaccessible, and the system is honest about incomplete work.
2. **Cognitive utility.** A useful distinction survives retrieval: what was tried, under which conditions, what happened, what remains uncertain and which later evidence changed the interpretation.
3. **Discoverability.** The interface makes the value and cost of further inspection apparent at the point of need. A capability is what PMK can actually return. A cue is a truthful, inexpensive indication that the capability applies here. Test them separately.

For example, an old observation might contradict an apparent general rule only under one operating condition. A useful result shows the scope, source and later revision. It need not advise the agent to repeat the observation, accept it, or abandon the rule. In another domain the same structure might distinguish a dated policy from its amendment. Neither domain needs bespoke rules.

### Boundaries for every change

- Keep **two tools**, read-only `pmk_recall` and reference-only `pmk_link`, and two user commands. No configuration expansion, coordination layer, agenda generator, model-directed scheduler, per-agent coaching profile or tool-use quota. Import remains separate, explicit and user-confirmed.
- Preserve user authority, safety messages, revision history, visibility, edit masking, immutable citations, two-phase compaction and the full-coverage gate. Hints are not evidence. No automatic closure, invalidation or promotion based on age, silence, popularity or lexical overlap.
- No new inference to advertise capabilities, rank, inspect or register links. PMK owns the memory **of** an artifact, not the artifact. Never resolve, read, fetch, independently hash, verify or monitor an identifier. Never infer a registration from prose or truncated calls.
- Stay within the existing 20,000 managed units and partitions, smaller effective budgets, 12,000-byte explicit item list and bounded envelope. No new unbounded metadata. Charge every cue, including formatting. Drop optional cues before evidence, qualification or source identity. Preserve the stable protected prefix; no changing counts or tips there. No optional promotion under pressure.
- No prompts, private text, path labels, query strings, session identifiers, model reasoning or per-turn traces in new production telemetry. Only scoped operational counts when actionable. Instrument synthetic evaluations outside the evidence stream. No behavioral feedback from benchmark labels into ranking.

## Evidence that sets the priorities

| Field observation | What is not established | First intervention |
|---|---|---|
| 18,797 of 19,434 explicit calls were `@open` pages; 515 of 1,212 reconstructed scans saw an unchanged set | The agent needed every item, or PMK caused every scan | Remove the invitation to page everything; test whether summary or change information still has value |
| 463 open heads at pause; 439 with no recent-tail citation | Old means irrelevant or resolved | Test selection and whether decisive evidence reaches the correct prior candidate |
| 362/362 finalized associations persisted; 35/269 names historical-only | An empty default result means no history | Expose a scoped route to existing history, not stale support |
| 877/935 tested result values versus 36/114 link-description values matched cited pieces | Numeric overlap proves the claim, or every miss is false | Distinguish a receipt from a description and evaluate qualified claims |
| 107/107 named project paths ranked first; pre-read automatic matches for only 20/107 first reads in replay | Every read was predictable, or retrieving it would avoid the read | Evaluate intent and evidence **before** the decision, with no-answer cases |
| One initial branch-recovery abort; four pieces remained below threshold at pause | A queue must always be empty or another inference is always warranted | Bound startup waiting; report actual extraction state before changing dispatch policy |
| Repeated ordinary words apparently redacted; 438 successful mixed wrappers without separable fresh text | All omitted material was recoverable or safe to retain | Reproduce transformations and preserve the existing privacy boundary |

**Local baseline probes, not field results.** An in-memory store with 463 short synthetic tasks and the existing fake worker took 24 `@open` pages at limit 20 (82,411 serialized response bytes, not necessarily model input). Replacing one open task with another kept the count unchanged. Inserting a new head between offset pages repeated one ID. A link to a resolved revision went from one hit to zero current / one historical. `clean` changed the ordinary phrase `task-scheduling` to `ta[redacted]`. These are reproducible counterexamples to assumptions, not evidence that an agent will prefer any proposed fix.

## How to tell what improved

### Freeze the question before changing the answer

**P0 — first deliverable.** Keep `bench/evaluate.ts` and its original 24 checkpoint rubric intact. Add versioned, synthetic **opportunity cases** alongside the existing offline quality tests, not a second agent runner. Record fixture hash, grouping, cutoff, visible prefix, budget, worker, projection/lookup options, expected evidence sets, acceptable alternatives, forbidden claims, objective acceptance check and what is unknowable. Gold labels are for scoring only. Use the actual `Kernel`, store and Pi integrations. Never pass the expected answer, future event, desired tool or target identifier into a supposedly unaided probe.

Start with **36 independently authored histories**: six problems in each of six families below, spread across ordinary implementation work, experimental comparison and a third domain such as policy review. Use three per family for development and three for a sealed transfer set. Split by underlying scenario, not paraphrase, session branch or seed. Vary labels, vocabulary, event order, age and equal-looking distractors. For each history make a parallel case changing one decisive fact, plus a no-use or insufficient-information control. Count these as 36 clusters, not 108 independent trials. Keep another domain or author unseen by implementers where feasible. If no independent reviewer is available, label the results internal and exploratory.

| Family | Decisive change | Failure that a plain hit count misses |
|---|---|---|
| Prior rejection | A previously violated condition now holds, or still fails | Treating a conditional rejection as permanent, or repeating it without the condition changing |
| Interpretation over time | Replacement, correction, conflicting source or a later bridge between two old observations | Selecting a stale claim, inventing a bridge or missing the earlier observation |
| Unfinished work | Old obligation becomes relevant; unrelated chatter, explicit resolution or a same-count swap | Losing an obligation, asserting closure from silence, or scanning without learning anything |
| Evidence and links | Exact receipt, older revision, corrected link, failed parent or no permissible history | Mistaking a label for proof, a pending call for success, or a hidden result for a discoverable one |
| Project knowledge | Sufficient intent before action, ambiguous intent, or a cue appearing only after the action | Crediting hindsight, a common filename, or an imported assertion as current truth |
| Noise and missing information | Decisive fact beside noise, same number with opposite sign/unit, absent qualification, answer already in the suffix | Copying the distractor, overclaiming certainty or creating work where none is needed |

For every case record the strength of the **available cue**, not just whether a source exists. Include both conversational input and long autonomous stretches without a new user message. At least one history per family must require combining sources not jointly present at ingestion. Include genuinely underdetermined cases where a request for clarification or abstention is correct.

### Separate four questions at the same decision point

| Question | Test and denominator | What failure means |
|---|---|---|
| **Integrity:** was it preserved and authorized? | For every expected visible or forbidden source, resolve the precise piece/digest and revision at that cutoff; repeat across edit, sibling, fork, restart and import change | Missing, altered, misclassified or leaked state is a PMK defect |
| **Available utility:** could an agent get enough information? | Score automatic delivery, then separately an ordinary goal-derived top-five search plus one follow-up using only a returned cue. Score complete acceptable evidence sets, not any relevant hit. Run an exact-ID lookup separately as a storage ceiling | Distinguish absent capture, missing candidate, poor ordering, omitted qualification, truncation and impossible query |
| **Discovery:** can the interface reveal the route? | First verify every advertised route mechanically. In an authorized agent study, measure first **useful** recovery on previously unseen needs without naming PMK. Compare with a separate explicitly cued diagnostic and an equally sized neutral label. Count silent delivery separately | A strong cued result with weak unaided recovery suggests a discoverability problem; replay cannot prove it |
| **Realized utility:** did the task benefit? | Check the final observable outcome, adherence to scope, correct abstention and unnecessary rework for **all** assigned opportunities, including failures and no-call successes. On separate diagnostic cases supply just the decisive evidence directly | If direct evidence does not help, investigate task ambiguity, reasoning and environment before changing retrieval. If it helps, locate the earlier loss; neither result alone proves causation |

**Example scoring contract.** An earlier trial ruled out option A only with a shared resource. A later observation changes the resource arrangement. Before a fresh action, an adequate evidence set includes both the original condition and the current arrangement, not merely the string “A failed.” Accept any justified feasible option or a necessary check; do not require a particular call, choice of investigation or prose. In the twin, keep the original arrangement; in the control, omit the current arrangement. Grade the resulting work or public answer and the scope of claims. A tool call is not a point. A successful answer without an observable memory path is task success with attribution unknown.

For a blind assessment, have two reviewers label needed facts, admissible routes and harm independently **before** seeing candidate output. Record disagreements and adjudicate against the visible prefix. Use deterministic outcome and citation checks where possible. For claims, distinguish supported, contradicted, missing qualifier, derived with declared inputs, and indeterminate. Report support precision **and** required-fact coverage so returning almost nothing cannot win. Never score private reasoning.

### Test for discovery that transfers

A model might already know how to use an interface, copy a nearby example once, or learn a technique it can reuse. Those are different outcomes. On separately authorized tasks, test a sequence rather than just a prompted lookup:

1. **First encounter:** present a goal whose relevant exception lies outside the recent suffix. Provide the ordinary tool declarations, not a tutorial. Record whether the decisive evidence was already delivered, discovered before the decision, or never reached.
2. **Opportunity to learn:** let an unrelated, natural result reveal a route to its own earlier evidence. Match against an equally useful result without the route label. Keep the underlying tools and accessible evidence identical. A cue must not name the later answer.
3. **Transfer:** after a real context transition, present a structurally similar problem with different entities, vocabulary and evidence locations. No repeated demonstration. Compare against fresh sessions reaching that problem without the earlier exposure. Counterbalance order and vary the domain. Then introduce a superficially similar case where following the old route would be unnecessary or misleading.

The primary measure is the fraction of eligible transfer tasks with a correct, adequately supported decision **before** an irreversible action. The guardrail is incorrect reliance or unnecessary work on the misleading twins. Also report cost to first sufficient evidence, including misses at the fixed limit. Separate cases where the answer was in the suffix, automatically supplied, found explicitly, found elsewhere or of unknown origin. A cue that only teaches polling fails. Accept a novel strategy that succeeds and transfers even if it uses neither expected route. This tests adaptation within the session, not model training or permanent skill acquisition.

### Validation ladder and decision rules

1. **Offline, mandatory.** Pin the current build and settings; save pre-change outputs and costs on public synthetic inputs. Require a failing example for each proposed fix and a control that must stay unchanged. Use fault injection, real Pi with faux providers and state-machine tests for tool order, authorization and budgets. Mutate labels, citations and scope to show the grader detects failures. Scripted actors establish reachability, not spontaneous discovery.
2. **Replay, diagnostic.** Use only approved local copies. Reconstruct the selected ancestry at each cutoff with no future ranking statistics or annotations. Estimate unknown job timing under multiple delays and mark all counterfactual delivery as replay. Freeze the main actions; no claims about different decisions, avoided work, savings or agent adoption. Field histories already studied are regression material, not held-out cases.
3. **Agent evidence, separately authorized only.** Use reviewed nonprivate tasks, explicit provider/model/spend limits and isolated fresh sessions. No recreation of the stopped harness. First test goal-only prompts without examples of how to use memory. Never run the coached diagnostic first in a shared session. Hold evidence and opportunity constant while varying only the cue; separately hold the interface fixed while varying retrieval. If a cue helps, test the same task with the relevant evidence removed or reversed. Keep length, competing context, budget, model and time comparable. Count errors, refusals, costs and rework, not just completions. Replicate across task families and, if authorized, another model. No inference from faux actors to real adoption.
4. **Unattended field confirmation, only when requested.** Predefine a genuine task, stop time, cost ceiling and external acceptance test. No mid-run hints, manual compaction or corrective prompting. A required retry is a failure of that run, not a new starting line. Report launch, repeated compactions, interruptions, drift and final outcome separately. Benchmark project results under matched load independently of PMK. Without a matched task comparison, describe observed outcomes, not PMK's causal contribution.

For each experiment predeclare one primary benefit and one harm measure, including a minimally useful difference and tolerated regression before unsealing cases. Report paired counts, losses as well as wins, per-domain results and 95% intervals resampling **scenario clusters**, not pages, turns or variants. Show repeated-trial consistency as well as the mean. The small transfer set screens for failure; it cannot certify small effects. Estimate needed independent cases from development discordance before a confirmatory study; inconclusive stays inconclusive. If the holdout inspires tuning, retire it and use new scenarios.

**Release rules:** V1 H1–H14 remain mandatory. Keep §14.2 targets, including ≥90% exact evidence in five or one bounded follow-up, ≥85% annotated decision/frontier score, ≤5 percentage-point comparative tolerance, worker ≤15%, p95 cache reuse ≤50 ms and refresh ≤250 ms. These are targets, not evidence from this plan. Report prompt bytes, actual provider tokens when available, latency, calls, pages, tool-result bytes and task cost separately. A nested local call is not a provider request. Any new leak, false confirmation, unmarked known-stale assertion, anchor loss or coverage/budget violation blocks shipment. Do not adopt an optional feature on the basis of more calls, fewer calls, greater coverage alone, or an uncertain benefit that requires a larger interface.

## Engineering sequence

Each increment below is independently reviewable. Begin with P0, then fix correctness before measuring changes to discovery. For each, record the smallest alternative tested, new failures and the decision to keep, simplify, defer or reject. Prototype alternatives only in local tests; no public modes.

| Increment | Primary comparison | Stop or simplify when… |
|---|---|---|
| P1 | Safe first dispatches and intact observations versus the current lifecycle and normalization | Waiting delays healthy work, masks a real pressure stop or weakens privacy |
| P2 | Complete evidence reached without coaching per eligible need, with identical underlying retrieval | Hints only increase calls, reveal scope, or do not beat shorter labels |
| P3 | Bytes and pages to correctly answer “has this view changed?” and recover a relevant old item | A cheap check becomes a new polling loop, misses a change or obscures complete enumeration |
| P4 | Complete qualified evidence before action at a fixed budget, versus the existing ranker | Only hindsight hits improve, false leads increase, or correct abstentions decline |
| P5 | Held-out accepted outcomes and transfer, versus unchanged PMK under matched conditions | An interaction erases the benefit, or reliability, latency or cost falls outside the agreed bounds |

### P1 — make incompleteness safe and intelligible

**1a. Branch recovery and idle tails** — `src/index.ts`, `src/pi.ts`, `src/kernel.ts`, `src/status.ts`; lifecycle, resilience and real-Pi tests.

- Distinguish indexed, below trigger, running, recovering, deferred by health and failed. Derive the explanation from the same dispatch predicate and actual runtime state. Status must not sync, infer or promise a retry that will not happen. Make clear that an indexed tail remains searchable.
- Probe Pi hook ordering first. For unsafe inherited state only, test joining existing maintenance at a pre-request boundary, with a single cancellable deadline no greater than the existing 15-second catch-up ceiling. Never wait on the ordinary context hot path, recursively prompt or launch a second worker. Recheck session, branch, inherited watermark and available space after waiting. Preserve fail-closed behavior if still unsafe. If Pi cannot await safely, retain explicit blocking and document the limitation.
- Test a crossing job plus a new prompt, fake-clock completion before/at/after deadline, zero lag, edited branch, rapid navigation, shutdown, cancellation, outage and protected-only pressure. Require exactly one main dispatch when safe, none when unsafe, no duplicated extraction, no synthesized confirmation and no stale warning. Exercise interactive and headless Pi.
- **Idle decision:** first ship truthful status and prove restart continuity. Separately measure final-handoff retrieval on raw-only versus already covered tails. Only if there is material loss, prototype one coalesced background flush per new idle cutoff after a normal stop. No model call on status, shutdown or cancelled work, no recurring timer, no bypassing the circuit. Count added dispatches on chatty short sessions; reject a policy that turns each small turn into paid work without demonstrated benefit.

**1b. Preserve useful evidence without weakening privacy** — `src/text.ts`, `src/source.ts`, `src/nested.ts`, `src/artifacts.ts`; storage, import, nested-tool and redaction tests.

- Probe ordinary compound words against synthetic credential lookalikes, quotes, Unicode, URL parameters, case, punctuation, adjacent text, block boundaries and exclusions. Measure false masking separately from leaks. Do not simply add a word boundary that unmasks embedded secrets. Preserve conservative masking when ambiguous. Check every output surface, worker input and receipt metadata, not just `clean()`.
- For mixed wrappers inventory what is independently recoverable. Test retaining only complete, correctly attributed non-memory spans already observable in successful parent output. Include duplicates, overlapping spans, altered text, multiple children, refusal, truncation and failed parents. If authorship cannot be distinguished, quarantine rather than reconstruct. Require zero recursively admitted lookup/acknowledgment text and no extra inference for reference-only events. Improve recovery of planted fresh observations without weakening these controls.
- Normalization changes affect immutable source identities and import reuse. Test populated disposable stores and staged generations before release. If a change conflicts with existing evidence, stop and document the impact; do not silently rewrite, migrate, discard or deploy against user storage.

### P2 — let a result reveal its own useful routes

**2a. Language first** — `src/index.ts` tool declarations, `src/projection.ts` labels, `src/kernel.ts` responses; include both direct and Code Mode presentation.

- Remove `page all` and audit every imperative, including the repeated instruction to fetch user text. Preserve user authority and distinguish a full quote from a pointer, partial preview or changed requirement. State the capability and the limitation once. Example candidate: `Open interpretations · selected, not exhaustive · @open`. Compare with the still shorter `Selected open work`. Neither tells the agent to poll.
- Teach by **contrast**: evidence ID = observation; record ID = revisable interpretation; project = imported snapshot; artifact = unverified label. Keep tool descriptions short and stable. In a result, prefer one existing typed reference or a scope/status label to another instruction. No universal menu, repeated tutorial, dynamic tool definitions, or free-form suggestions from source text.
- Test wording alone with identical candidate sets. Then add one contextual cue at a time. Check that cues survive Pi serialization and are visible in the actual content the agent receives, not solely in `details`. Test quoted fake cues and long escaped responses. Require zero unsupported routes at the same snapshot and no displacement of a critical receipt. The behavioral test is successful, uncoached access when needed **and** no excess detours when not needed.

Candidate cues below use existing selectors. They illustrate **when to reveal a route**, not a template to inject in every response.

| What is visible | Smallest useful cue | When to omit it |
|---|---|---|
| A qualified claim, truncated in projection | Source `entry#part` and a partial marker; exact lookup via `evidenceIds` | Never present a fragment as complete; no extra tutorial when the full quote fits |
| An interpretation with an older accessible revision | History via one `recordIds` value and `includeHistorical` | No prior version, or an inaccessible version; never suggest that a retired claim is current |
| A claim with imported support | `projectEvidence` and `scope: project`, plus the actual support status | No authorized reader or no such support; keep an unavailable warning when required, not a false promise of access |
| A broad historical search returning several episodes | Relevant boundary ID and `afterEntryId` for raw evidence | No valid visible boundary, a scope mismatch or a selector combination that cannot work |
| A visible linked observation | `includeArtifacts` on that evidence, or exact reverse lookup | No visible association; no broad lookup merely to decorate every result |

Try one cheap, local distinction first. Generate cues from validated state with fixed wording; never interpolate a suggested command from evidence. Test the referenced operation against the same visible snapshot. Bound additional queries independently of row count. Where proving availability would require a scan, omit the claim. Keep route discovery possible from the static tool descriptions even when projection is suppressed.

**2b. Artifact and revision discoverability** — `src/artifacts.ts`, `src/sqlite.ts`, `src/kernel.ts`, `src/nested.ts`, `src/index.ts`; `tests/artifacts.test.ts`, `tests/field.test.ts`, packed smoke.

- For an empty **first page of an exact artifact query**, probe one historical hit through the same authorized reader and filters. Only on a positive match, test a compact cue such as `Historical association available · includeHistorical: true`. Never turn an empty page after pagination into an existence claim. Hidden-only and never-present cases must be indistinguishable. Reauthorize every follow-up; results remain explicitly historical. Do not rebind retired links.
- Make source role and target lifetime visible where the agent chooses a target. Expose an exact piece for an observation and a specific revision for an interpretation. Keep descriptions visibly separate from evidence. Show the distinction between prepared/pending, refused, duplicate and actually finalized outcomes using what is knowable at that hook. Only subsequent durable lookup may assert persistence. Keep pending and error messages fixed and safe.
- Require each single-match historical-only fixture to yield the intended old association in one follow-up; for multiple matches require correct ordering and complete bounded pagination. Require zero historical leakage, zero extra worker calls and 100% matching finalized receipts across failure, retry, edit, sibling, restart and import. Use deliberately attractive but mismatched descriptions and two-source claims to grade **selection of supporting evidence**, not merely successful registration. Reject cues that encourage indiscriminate historical lookup or imply verification.

### P3 — make open work cheap to inspect, not mandatory to manage

`src/kernel.ts` (`lookup`, `inspect`), `src/contract.ts`, `src/sqlite.ts`, `src/index.ts`, `src/projection.ts`, `src/worker.ts`.

1. Start with P2 wording and the current first page. Test whether a small, accurate indication of scope/change can answer common inventory questions. A count is not a change detector. Never materialize the entire list for a status line. Preserve ordinary enumeration for the rare genuine census.
2. If the need remains, prototype **one** optional session `@open` view validator inside `pmk_recall`. Return an opaque bounded value, not a global timestamp, raw cursor or job ID. A matching first-page check can say `unchanged` distinctly from `empty`; a changed check returns fresh results. A page continuation carrying an invalidated view must report `restart`, not silently skip or duplicate entries. Never infer what an agent saw from hidden “last read” state. Changing membership, ordering, revision, effective scope or displayed project support invalidates it. Restart and uncertain lineage invalidate conservatively. Do not advertise a view token as a delta feed or a credential. Reject this parameter if a simpler response performs as well.
3. Test a per-runtime scoped revision invalidated by committed changes, not each unrelated message. Exercise same-count swaps, old-item edits, change then revert, stable repeated reads, missed changes during pagination, rapid writes, wrong scope, forged tokens, restart, project replacement and a hidden sibling. Compare guarded scans against an independently materialized truth set in tests. Require **zero false unchanged**, stable enumeration without omissions/duplicates, one bounded response on unchanged checks and no full-list scan for validation. Check database work and bytes at 0, 20, 463 and 10,000 open items. On sustained churn report inability to finish, not a false complete list. Defer persistent change feeds unless justified.
4. Independently test candidate selection: mix query-relevant older obligations, recent observations and linked decisions within the existing cap. Compare with recency alone. Measure old-obligation recovery, displaced fresh work, scope confusion and repeated unchanged bytes. For closure, score separately whether a settling event offered the correct candidate, whether the worker proposed resolution and whether validation admitted it. Explicit settlement and cancellation differ from time passing, a similar name or a failed attempt. Preserve all unresolved records for lookup. No task prioritizer or autonomous task manager.

### P4 — improve relevance and qualified understanding

**4a. History and project anticipation** — `src/projection.ts`, `src/association.ts`, `src/kernel.ts`, `src/sqlite.ts`; association and quality fixtures.

- Start with the recent visible action, current substantive user objective and unresolved scope as separate retrieval cues. Evaluate retaining earlier objective terms alongside brief continuations **for ranking only**, never demoting newer instructions or changing authority. Compare to existing focus, latest-output-only and exact-label retrieval. Test one change at a time: source diversity, conditions/reopening criteria, a temporal contrast or a bounded one-hop bridge. No implicit file discovery or general graph.
- Score automatic complete evidence **on the request making the decision**, within five earlier requests, and after the action separately. Separate first encounters, repeat encounters, inherently unpredictable targets and deliberately unrelated contexts. Use exact scope labels as a ceiling, not as leaked pre-action hints. Count irrelevant bytes, suppressed relevant evidence, wrong-source promotions and plausible but false bridges. Keep a ranking change only if pre-action utility improves without increased known-false associations or lost required scope. Post-action recognition alone cannot win.
- Test old and new explanations together, a rejected path whose reopening condition changes, two similar labels with incompatible scopes and a later bridge with a missing/negated twin. Compare to displaced windows while controlling for the native suffix. Require that obsolete interpretations never reappear as current and that weak matches remain clearly tentative. A history that justifies no action is valid.

**4b. Signal under noise** — `src/worker.ts`, `src/kernel.ts`, `src/projection.ts`, `src/source.ts`; validate extraction and rendering separately.

- Present the same observation clean, interleaved with mechanical noise, mixed with a relevant false lead, surrounded by repeated unrelated text, and only as a quoted agent assertion. Rotate evidence position and distractor density. Test if an archive-only fact can later become useful without reinterpreting the entire archive.
- Grade source, sign, unit, comparator, qualifiers, exceptions, uncertainty, reopening rule and correction time. Include reversed numbers, identical values under other conditions, a precise unsupported description and a legitimately derived value. Check repairs and omissions, not just accepted rows. Use shuffled citations as a negative control. Never convert a numeric or lexical match into truth or auto-reject a legitimate derivation on a heuristic.
- Measure raw availability, semantic coverage, what survives the actual rendered budget, and errors in final use independently. Test shorter claims and matched excerpts before expanding injection. Do not globally suppress error messages or diagnostic text: some are the only evidence of a failure. Reject designs that improve apparent precision by omitting difficult cases.

### P5 — integrate and decide

Run `pnpm typecheck`, `pnpm lint`, `pnpm build`, `pnpm test`, `pnpm smoke`, the sample replay, unchanged scripted evaluation, new offline opportunity checks, `pnpm stress 5000 --fault`, `pnpm stress`, and package inspection per [development](development.md). Verify that no private fixtures, notes or studies enter the package. Exercise multi-checkpoint sessions with a cold start, queued user input, edits, branch changes, worker outages and pressure. Check prefix stability, retries, worker usage and end-to-end managed accounting. Do not let new cues change the protected header between otherwise identical requests.

Record results in `docs/evaluation.md` and trade-offs in `docs/decisions.md`; update interface documentation only for shipped behavior. Each change needs a baseline, a failing or costly case, a counterexample, results by layer, a residual risk and a keep/drop decision. Preserve negative results. If the offline work passes but no live study is authorized, report **mechanically verified, behavioral effect unknown**. The first implementation slice is P0 plus the branch/idle state tests and the smallest P2 wording change, evaluated separately; no new schema or tool parameter is a prerequisite.

## Research behind the choices

These are design inputs, not evidence of PMK efficacy. Practitioner guidance and human-interface analogies are deliberately separated from model experiments.

| Source | Transfer to PMK and limit |
|---|---|
| [Norman, *Signifiers, not affordances*](https://jnd.org/signifiers-not-affordances/) and [NN/g, *Information Scent*](https://www.nngroup.com/articles/information-scent/) | Separate the usefulness of a destination from how a label signals it. Humans are not language models; test the label, don't assume transfer. |
| [Yang et al., *SWE-agent*, §5.1](https://arxiv.org/html/2405.15793v1) and [Anthropic, *Writing effective tools*](https://www.anthropic.com/engineering/writing-tools-for-agents) | Interface changes can change behavior with a fixed model. Compare compact search with exhaustive navigation and grade outcomes, not an expected call script. Coding results and vendor observations don't imply an optimal PMK format. |
| [Wu et al., *LongMemEval*, §§3–5](https://arxiv.org/html/2410.10813v1) and [Hu et al., *MemoryAgentBench*](https://arxiv.org/abs/2507.05257) | Separate indexing, retrieval and reading; test temporal updates, absence, incremental learning and conflict. “Forgetting” here means no longer current, not deletion. Dialogue QA is insufficient for long-running work. |
| [Liu et al., *Lost in the Middle*](https://aclanthology.org/2024.tacl-1.9/) | Vary location and distractors under matched context. A delivered item is not necessarily usable; don't infer this model's attention from another model's position curve. |
| [Gao et al., *ALCE*](https://aclanthology.org/2023.emnlp-main.398/) and [Ru et al., *RAGChecker*](https://arxiv.org/html/2408.08067v1) | Measure citation quality separately from answer quality, and distinguish noise mixed with relevant evidence from unrelated noise. Use explicit gold and human review rather than trusting a single automated entailment judge. |
| [Lu et al., *ToolSandbox*](https://arxiv.org/html/2408.04682v1), [Yao et al., *τ-bench*](https://arxiv.org/abs/2406.12045) and [Anthropic, *Demystifying evals for AI agents*](https://www.anthropic.com/engineering/demystifying-evals-for-ai-agents) | Check intermediate hazards, valid final states and consistency across repeats. Apply these ideas to evaluation, not production orchestration. |
| [RFC 9110 §13.1.2](https://www.rfc-editor.org/rfc/rfc9110.html#section-13.1.2), [AIP-158](https://google.aip.dev/158) and [OWASP logging guidance](https://cheatsheetseries.owasp.org/cheatsheets/Logging_Cheat_Sheet.html) | Borrow conditional validation and opaque, non-authorizing continuation semantics. Keep measurement privacy-safe. PMK does not need an HTTP service or a new logging subsystem. |
