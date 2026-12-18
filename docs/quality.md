# Synthetic checkpoint evaluation v1

```sh
pnpm exec tsx --test tests/quality.test.ts
pnpm evaluate                       # human report, including misses
pnpm evaluate --json > quality.json # complete projections, settings and diagnostics
pnpm evaluate --csv > quality.csv   # one row per checkpoint and variant
```

This measures **recoverability in rendered Kernel memory**, not agent answers, task completion, or model quality. No session export, provider, credentials or network required. The only corpus is `corpus` in `bench/evaluate.ts`. Each run uses a fresh in-memory SQLite store and only the visible event stream. `queue.ts` is a name in the synthetic text; no coding adapter, file fixture or repository check is involved. The SHA-256 covers the ordered JSON of the fixtures, including the annotations. The JSON report includes the worker instructions, protocol, version, per-run configuration, usage and per-row leaf cutoff. There is no sampling or wall-clock cutoff.

## Design and scoring

Each domain has one linear history, four questions at each of three stages. A question is evaluated before later evidence is appended. Each checkpoint adds a neutral tool result and the question's topic (before the colon) as an assistant focus cue, not another user request. The full question is used only for explicit search. The annotation key is separate from the worker input. Fixtures and literal expectations were authored together by hand; tests check that every reference and expected fragment exists in the visible prefix and that mutations can fail each check. No independent human adjudication or blinded review was performed.

`Kernel.drain()` processes each source through the real packer, validator and store. `quality-script-v1` uses the built-in fake on visible text, proposing a merge or frontier revision when a same-kind result or task with the same primary topic appears among supplied candidates. The conclusions and topics are scripted in the sources; the worker does not infer them. Untagged receipts, obsolete states and distractors remain searchable as raw history. A `toolResult` decision supersedes a supplied belief on the same primary topic. In coding, `c7` produces both an `INSERT` for the new handler decision and a `SUPERSEDE` citing `c7` against the candidate ID and revision for `c1`. The JSON report includes the resulting record history. The trace and commit labels are synthetic, not executed tests or actual Git commits.

D and E both use `advance()` and `project()` with a 2,200-unit cap, 500 for anchors and 300 for frontier. D assigns the other 1,400 to residents with automatic recall disabled. E assigns 600 to residents and 800 to recall. Both use the same semantic updates. This matches the ceiling, **not actual utilization**. Units are the kernel's conservative byte-based accounting plus envelope reserves, not provider tokens. Each projection is freshly requested, not a simulation of Pi compaction, a frozen historical summary or a live recent suffix.

One point per check per checkpoint, no partial credit:

1. Answer fragment appears in the summary or automatic recall.
2. That answer shares a line with the expected source ID and part.
3. The cited answer line also contains the required scope.
4. The summary contains the cited current constraint/conclusion and excludes the designated conflicting phrase. Historical recall is not treated as a current assertion.
5. The cited rationale is present.
6. The current open task in the summary retains the specified uncertainty or competing hypotheses.
7. That task retains the specified next action.

Checks 4, 6 and 7 are shared within each stage; checks are correlated. Literal checks miss paraphrases and cannot prove semantic correctness. `exact` separately requires the raw source ID, part and answer in `inspect`'s first five mixed hits. On a miss, `recovered` allows one lookup of the first semantic hit's first citation, **not** the expected ID. Explicit search never feeds the projection score. Anchor checks require the full original user quote. Focus matches compare the kernel's last projected focus hash to the current descriptor.

## Measured run

Node 24.22.1, package 0.1.0, fixture SHA-256 `137056dd59e4aed9ae604de52f3f0e68029f3687c05537cd729bac17f69fa412`.

| Domain | Variant | Checks | Exact@5 | Including follow-up | Mean / max managed |
|---|---|---:|---:|---:|---:|
| Research | D | 68/84 | 10/12 | 11/12 | 1093.3 / 1307 |
| Research | E | 84/84 | 10/12 | 11/12 | 1371.8 / 1666 |
| Coding | D | 72/84 | 11/12 | 12/12 | 1094.0 / 1338 |
| Coding | E | 84/84 | 11/12 | 12/12 | 1312.7 / 1777 |

Per variant: 24/24 anchor and focus matches, one coding supersession, no over-cap projection. Each domain used 38 fake calls, zero retries; research input/output 113,474/3,271 UTF-8 bytes and coding 113,482/3,330. No model token, cost or latency comparison.

D missed answer, attribution, scope and rationale on research 2, 6, 9, 10 and coding 2, 7, 9: raw receipts or the pre-merge weak-regime measurement were not resident. Before field remediation E missed the contradiction check on coding 9, 11 and 12: the late summary omitted the current `c7` decision, though it never restored the obsolete `c1` belief. Prioritizing decisions with reopening conditions restored those checks without reinstating domain-specific ranking or changing the rubric. Both variants missed exact@5 on research 5 and 10 and coding 10. Following the newest citation helped except on research 10: the merged conclusion cited strong transfer `r6` first rather than the original weak experiment `r1`. E's automatic recall nevertheless included `r1`. The two variants share queries and prefixes, not independent samples. These 24 synthetic questions cannot establish empirical adoption targets. A/B/C, real-session annotations, real-model extraction, live tasks, branch/resume behavior and Pi integration were not evaluated here.
