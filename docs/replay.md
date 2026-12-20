# Private session analysis and replay

Run from the source checkout with the pinned development dependencies. No directory discovery: pass one **authorized** local Pi v3 JSONL file explicitly. Neither offline command needs credentials or contacts a provider. Keep files and output private, outside Git (including CI logs). Use `pnpm --silent` to avoid the package manager echoing the path.

```sh
pnpm --silent analyze --allow-local "$FILE"
pnpm --silent replay --allow-local --worker=fake "$FILE"
# Optional: stop at a specific entry and sample more often
pnpm --silent replay --allow-local --worker=fake --leaf="$ENTRY_ID" --every=100 "$FILE"
pnpm exec tsx --test tests/replay.test.ts
```

Each successful command prints one JSON object; failures exit nonzero without printing exception text. Even hashes can link runs. Fake replay uses a temporary SQLite archive under the OS temporary directory, removed on normal exit and handled failures. Use private local storage and check for leftover `pmk-replay-*` directories after a hard kill. Deletion is not secure erasure.

## Method

- `analyze` counts nonblank records including the header, in **file order**. Summary size is Unicode code points, growth last/first rounded to two decimals. Post-input is the first subsequent assistant invocation ending in `stop`, `length` or `toolUse`: `usage.input + cacheRead + cacheWrite` (absent cache fields zero). Missing usage or invocation gives null, not a later substitution. Consecutive compactions can share an invocation. This measures the entire historical input, not memory alone. `hook` counts `fromHook` compactions, not a verified extension identity.
- The first pass streams lines, hashes the file, checks the v3 header, entry envelope, key fields, unique IDs and parent-before-child order, and indexes parent links and line digests, not message bodies. Unknown types count as metadata. This is not full validation of every provider payload. A second pass checks selected line hashes and ingests only the chosen ancestry, in order. Default leaf: last entry; `--leaf` may also be an internal node. Memory includes O(entries) metadata, a batch of up to 64 normalized entries and per-checkpoint metrics; individual lines must fit memory. Use stable input files.
- Replay uses PMK's `toSource`, SQLite, extraction/validation, focus, projection and explicit recall. Edits affect visibility; finalized [artifact references](artifacts.md) replay on the selected lineage without opening resources; custom messages follow the source adapter; compactions and custom state are not recursively mined as evidence. No present-day worktree is applied to historical data. At each recorded compaction, terminal entry and optional `--every=N` ancestry interval, drain through that entry, advance focus, project and repeat to measure cache reuse. This is offline checkpoint sampling, not a simulation of Pi's scheduler, live suffix or provider headroom. The 20,000 managed cap uses the core byte estimate including wrappers, not provider tokens. Replay entry counts exclude the session header.

### Exact-evidence annotations, rule v1

For each interval ending at a recorded compaction, ask: *Which exact earlier tool-result piece supplied these three lexical cues?* Select the first normalized `toolResult` whose part zero contains at least three distinct matches of `[a-z0-9]{7,40}` after lowercasing. Use the first three distinct matches in order, not an ID, as the local query. Discard the target if edited before the checkpoint; continue looking forward within that interval. No eligible piece means no annotation. Additional `--every` samples don't change this rule.

Before scoring, verify the expected piece is visible and digest-valid. Compare its source ID, part number, digest and recomputed text SHA-256 against `Kernel.inspect` results with historical search, limit five, plus at most one bounded cursor page. The JSON `annotations` array records compaction ordinal, `reference = SHA256(JSON.stringify([id, 0, SHA256(piece)]))` using UTF-8 and lowercase hex, and first-page / follow-up hits. No queries, IDs, excerpts or per-checkpoint references are published here. Regenerate locally with the fake command. This tests exact lexical recovery, **not** natural-language question answering, correct decisions, semantic quality or automatic delivery. Repeated wording and common cues can match many pieces; an equivalent passage elsewhere does not earn credit.

## Initial local measurements (before retrieval tuning)

Baseline measurements (see [evaluation](evaluation.md) for current results). Node 24.22.1, Linux, PMK 0.1.0, `offline/fake-v1`, protocol `pmk/1`, default budgets, no interval override, terminal leaf. JSON reports corpus, prompt and leaf hashes locally. Three linear v3 exports, no unknown entry types or missing post-input. Analysis reproduced plan §1.1:

| Export | Entries | Compactions (hook) | Summary characters first → last | Growth | Whole post-input first → last |
|---|---:|---:|---:|---:|---:|
| pi | 19,130 | 37 (35) | 25,267 → 207,957 | 8.23× | 36,821 → 78,175 |
| pi(1) | 3,238 | 4 (0) | 21,618 → 75,838 | 3.51× | 37,435 → 56,304 |
| pi(2) | 6,842 | 9 (0) | 21,618 → 155,946 | 7.21× | 37,435 → 83,958 |

| Export | Checkpoints | Managed mean / max | Pieces / records | Fake calls / final jobs | Worker input / output max bytes | Exact first + additional / annotated |
|---|---:|---:|---:|---:|---:|---:|
| pi | 38 | 19,631 / 19,860 | 23,005 / 2,309 | 5,472 / 2,229 | 15,869 / 1,404 | 21 + 0 / 37 |
| pi(1) | 5 | 18,529 / 18,867 | 3,556 / 260 | 256 / 256 | 15,869 / 1,345 | 3 + 0 / 4 |
| pi(2) | 10 | 18,610 / 18,867 | 7,272 / 507 | 947 / 508 | 15,869 / 1,349 | 5 + 2 / 9 |

| Export | Replay ms | Peak RSS KiB | Closed DB bytes | Cache max bytes | Refresh / reuse total ms |
|---|---:|---:|---:|---:|---:|
| pi | 27,616 | 333,856 | 57,663,488 | 22,991 | 1,220.66 / 0.65 |
| pi(1) | 2,240 | 270,872 | 6,737,920 | 21,819 | 64.44 / 0.22 |
| pi(2) | 5,280 | 299,356 | 14,278,656 | 21,819 | 130.95 / 0.31 |

One measured run each, concurrent processes. Elapsed excludes analysis; RSS is process high-water including analysis. Each checkpoint had one refresh and one hit. Zero blocked projections, cap violations, retries, failed jobs or final lag. Edits (6/0/1) can require reprocessing, hence more calls than final active jobs. No remote calls or model charges. These are structural results, not controlled comparisons to historical whole prompts.

The four shorter native-export annotations repeat the longer native prefix. Counting each expected reference once gives **26/46 first page, 28/46 (60.9%) including follow-up**, below the preliminary 90% goal. All targets were visible; 18 missed bounded retrieval. These correlated checkpoints are not independent trials; no claim of generalization or superiority. No live or model evaluation of private data.

## Remeasurement after tuning

Use `pnpm exec tsx bench/aggregate.ts --allow-local "$ONE" "$TWO" "$THREE"` for local-only aggregate remeasurement, in the same order as the files you supply. The first occurrence of each expected reference counts once. Per-file `inputBytes` and `outputBytes` sum the UTF-8 lengths of scripted worker prompts and responses, not provider tokens or billing. Keep the local output private; it can contain linkable hashes. The three-cue rule and reference tests are unchanged. Retrieval now prefers complete cues early in a piece before BM25 ties, gives historical searches four evidence slots per interpretation, and accepts a full five-piece page more often. These changes were tuned on this workload. The field follow-up also promotes the first and last complete match in the latest matching episode. Because the annotation procedure deliberately samples near episode starts, this probe is particularly sensitive to that policy. It does not measure retrieval of arbitrary middle events.

A **separate** post-hoc variant, `timeScoped`, additionally supplies the previous compaction ID via `afterEntryId`, if it exists. This gives a known search interval and asks for raw receipts only. Its first page and one follow-up still use five results each. This extra information is not always available in practice. It is not the original unscoped test. See [evaluation](evaluation.md) for both results.

## Local timing sensitivity

`pnpm exec tsx bench/lag.ts --allow-local tests/sample.jsonl` runs the selected ancestry at 0, 6 and 12 simulated seconds per scripted worker call. Each file is independent. It advances on export timestamps, counts missing timestamps and prevents time from moving backwards. An edit fences a running lease. At each compaction and the leaf, it samples pending pieces, then drains to coverage (including waits over 15 seconds) and checks projection admission. It neither creates a real Pi checkpoint nor reproduces Pi's scheduling, provider or failure process. Only aggregate counters are printed; apply the same local-only restrictions as for replay.

## Optional model replay — authorized nonprivate fixtures only

Not run against the exports. Only use a separately authorized, reviewed file. This mode **transmits** worker inputs including source material to OpenAI, may incur charges and retains a sensitive local database. PMK does not detect or redact credentials. Review the original inputs before authorizing transmission. Supply `OPENAI_API_KEY` securely. Use a dedicated trusted owner-only directory outside the checkout. No fallback model, redirects, tools or SDK retries.

```sh
STATE=$(mktemp -d)
pnpm --silent replay --allow-local --worker=model --allow-upload \
  --model=openai/gpt-4o-mini-2024-07-18 --max-usd=0.288 --state="$STATE" "$AUTHORIZED_FIXTURE"
```

Temperature zero, JSON mode, 4,000 output limit. Before **each** request including validation retry, reserve 144,000 micro-USD atomically in the state directory: 128k context at $1/M plus 4k output at $4/M. No refunds even on errors. The example allows at most two requests. This is a hard reservation ceiling under those rate assumptions, **not** a provider billing guarantee. Verify pricing and availability first and set provider-side controls. `usage` reports invocation totals where returned, not billed dollars. Exhaustion or worker failure exits nonzero.

Replay state is scoped to normalization policy as well as corpus and settings. A different policy will not resume old jobs. Repeat with the same input, state, settings and selection to resume at the last durable append, increasing the cumulative cap only if explicitly authorized. Completed jobs are retained; metrics and annotations cover the resumed segment, not skipped checkpoints. The reservation ledger spans all runs sharing that directory; changing or deleting it resets that protection. Treat the directory as private and remove it when no longer needed.
