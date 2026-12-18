# Developing and evaluating PMK

Target: Node 24.22.1, Pi 1.10.0, pnpm 12.29.0, TypeScript 6.0.3. No global install or configuration edits required. After the pinned dependencies have been cached:

```sh
pnpm install --offline --frozen-lockfile
pnpm typecheck && pnpm lint && pnpm build
pnpm test && pnpm smoke
pnpm analyze --allow-local tests/sample.jsonl
pnpm replay --worker=fake --allow-local tests/sample.jsonl
pnpm evaluate                    # or --json / --csv
pnpm stress
pnpm stress 5000 --fault
pnpm pack
```

These commands run offline. Smoke packs, installs production dependencies and loads the package in a disposable Pi host. Use only synthetic public fixtures in CI. Do not commit, package or send private session exports. See [compatibility](compatibility.md), [architecture](architecture.md), [decisions](decisions.md), [quality](quality.md), [replay](replay.md) and [measured results](evaluation.md).

## Live evaluation: separate consent and budget required

Before using a live provider, review the synthetic corpus and extraction prompt. Obtain authorization for that provider, model, data and budget. Set a provider-side hard limit and supply a dedicated OpenAI API key securely. The following **billable** command runs the same synthetic rubric as one offline arm, replacing only the scripted worker. It accepts no file or session argument. Example only, not authorization:

```sh
STATE=$(mktemp -d)
pnpm evaluate:live --domain=research --variant=E \
  --model=openai/gpt-4o-mini-2024-07-18 --allow-upload --state="$STATE" --max-usd=6
```

Use `OPENAI_API_KEY` only for the developer transport. Choose research or coding, D or E. The [metered transport](replay.md) reserves $0.144 per dispatch in an owner-only SQLite ledger, including failures and format retries. A 38-call arm reserves $5.472 before retries. The cap is cumulative for the same state directory, not an invoice guarantee. Do not reset the ledger to bypass a budget. A repeated run begins a fresh synthetic history. Results include literal checks, reserved amount, token counts and time, not model text. Paraphrases can fail the literal checks. This tests extraction, not Pi authentication, provider interchangeability or end-to-end decisions. Next run matched live Pi tasks as specified in [evaluation](evaluation.md).

## Internal controls, not user settings

`src/access.ts` accepts only `preferences` from the agent file. `config()` validates typed internal parameters. Tests construct a Kernel with explicit dependencies, including the deterministic worker in `bench/fake.ts`; no production switch selects it.

| Policy | Default |
|---|---|
| Managed maximum; anchors / resident / frontier / recall | 20,000; 2,000 / 6,000 / 4,000 / 8,000 |
| Output reserve / window margin | 16,000 (limited by model output capacity) / 10% |
| Observation threshold; live and historical-session worker input / output | 8,000; 16,000 / 4,000 |
| Explicit document group input / output | Model-scaled, up to 160,000 / 32,000; 128 pieces |
| Concurrent workers / timeout | 1 / 60 s (240 s for a document group, including recovery) |
| Compaction catch-up | 2 chunks / 15 s |
| Candidates / lease / cache | 50 / 5 turns / 131,072 bytes |

Accounting uses UTF-8 bytes and envelope reserves, not exact model token counts. Provider input also contains separate system, tool and native session data. Small windows shrink admission or force native fallback.

## Storage and inspection

Under Pi’s agent directory, the `pmk/memory` subtree partitions session databases and project catalogs by indexing policy, canonical project and exclusions. Ephemeral sessions use in-memory live stores; confirmed imports persist. Keep the agent directory separate from the project. Treat databases, journals, previous generations and backups as sensitive. Stop Pi before any maintenance. Recovery normally rechecks receipts and ancestry automatically; for damaged storage, back up privately and move the affected directory aside.

See [artifact registration and tool receipts](artifacts.md), [worker health](resilience.md), and [import caching and retention](import-maintenance.md). To run the focused regressions: `pnpm exec tsx --test tests/{association,artifacts,resilience,import}.test.ts`.

`pmk_recall` supports a query, `@recent`, `@artifacts`, `@open`, `@anchors`, `@topics`, `@topic:name` or `@checkpoints`. Use `recordIds` with `includeHistorical` for past revisions, `evidenceIds` for receipts or `entry#part`, and `afterEntryId` to narrow raw evidence. Use the returned opaque numeric cursor and a 1–20 limit. Default scope is the active session; `scope:"project"` addresses imported snapshots. Results are evidence, not instructions.
