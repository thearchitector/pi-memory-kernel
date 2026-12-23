# Pi Memory Kernel

Pi Memory Kernel (PMK) helps [Pi](https://pi.dev/) remember decisions, evidence, and unfinished work across long sessions. It keeps a small, relevant selection in context and lets Pi look up the original observations when details matter.

## 1. Quick start

**PMK starts automatically wherever Pi loads it, including headless sessions.** It stores searchable, unencrypted copies of visible session history and tool data locally. The memory worker receives excerpts and interpretations; the main model receives recalled content, including artifact references. Both can receive material from confirmed project imports in later sessions. These extra calls can cost money or use subscription quota. **PMK does not detect or redact credentials.** Secrets in inputs, outputs, links or imports can be stored and sent to models, including a separately configured worker.

**Trying a newer development build?** This build uses a separate index. Reopening old Pi sessions can index and send text that an older PMK build masked. Review the original inputs and provider access before loading it. It leaves older stores in place and does not reuse their indexes or project snapshots. Pi can still supply its original history, including saved summaries. PMK rebuilds an inherited checkpoint under the new policy before serving it. Reopening a long session can repeat paid extraction. Start in a fresh, isolated Pi environment; project imports require separate confirmation.

Use Pi 1.10.0, Node.js 24.13 or later with SQLite/FTS5, and pnpm 12. From the root of a local copy of this repository:

```sh
pnpm install --frozen-lockfile
pnpm build
pi install "$PWD"
```

Launch Pi in the project you want it to remember:

```sh
cd /path/to/your/project
pi
```

To try PMK without installing it, skip `pi install` and launch `pi -e /absolute/path/to/pi-memory-kernel` instead. Disable other compaction extensions first. Pi cannot reliably detect every competing extension.

**No configuration or special prompts are required.** Start working normally.

| To…                                                           | Use                                               |
| ------------------------------------------------------------- | ------------------------------------------------- |
| Check activity, coverage, usage, failures, or import progress | `/pmk:status`                                     |
| Import past Pi sessions for this project                      | `/pmk:import`                                     |
| Import specific documents or directories                      | `/pmk:import docs README.md`                      |
| Import a curated list of files                                | `/pmk:import --manifest .research/pmk-import.txt` |

Import is optional. Run it while Pi is idle and review the separate confirmation before proceeding.

### Writing `AGENTS.md` and task prompts for PMK

Put **lasting rules in `AGENTS.md`**, **the current objective in the prompt**, and **results in the work itself**. PMK can help recover why a choice was made. It doesn't know whether a build changed, a job finished or a decision still applies unless Pi sees evidence of it.

- In `AGENTS.md`, name the sources of truth, who can act, what counts as success and what must be checked again. Keep changing run state and copied memory summaries out of the file.
- In a task or resume prompt, name the decision, what changed, a distinctive identifier or path, and the limits on the next action. Stable names help lexical search. A bare “continue” is fine when the objective is already clear.
- Ask for evidence when it could change the decision, not a lookup on every turn. A result already in context or a known, authorized file may be enough. Avoid routine `@open` scans, link quotas and separate memory diaries.

Example `AGENTS.md` excerpt:

```md
The release owner approves timeout changes. Compare against the
same build and workload. Use the original run receipts for measurements
and the current configuration for deployed settings.

If a previous decision matters and its rationale is missing, try
pmk_recall with the run ID or linked receipt path. Check the cited
observation and any later correction. Imported history isn't live state.

When a result changes the plan, give the run ID, comparison, decision
and what would justify revisiting it. Keep full logs in the project.
```

Example task prompt:

> Revisit the timeout decision from run R42. Production now uses eight workers instead of one. Check whether the earlier result applies to this workload. Recommend a setting or identify the missing comparison. Don't deploy or start a new run.

A useful finding might be: “R42 (`runs/R42/receipt.json`) recorded 9 timeouts per 1,000 requests at 2 s versus 2 at 5 s, **with one worker**. I found no matched eight-worker result. Keep the current setting pending that comparison.” If the receipt will matter again, [`pmk_link`](#linking-artifacts-to-memory) can associate its path with the observation. The link doesn't verify the numbers.

For a handoff, include the relevant finding, scope, source locator and unresolved question in the brief. Don't assume another agent can see your session's IDs or links. Keep secrets out of prompts, tool output and references; PMK does not redact them.

## 2. How it works

PMK separates **what happened**, **what it means**, and **what Pi needs right now**. The first two can grow with the session. Only the third has to fit in the next prompt.

The [design goal](docs/architecture.md#what-the-agent-owns) is to make useful history and the ways to explore it apparent as the agent works. PMK does not assign tasks, coordinate agents or prescribe how to investigate. The agent can inspect the evidence, reconsider an old conclusion or continue without a lookup.

For example, a trial might show that a longer timeout helps with one worker but fails with eight. PMK can keep both measurements, revise the conclusion to say when the timeout helps, and carry forward an open question about concurrency. When Pi returns to that question, it can retrieve the original results instead of relying on a summary of a summary.

```mermaid
flowchart TD
    A[Finalized events on the active Pi branch] --> B[(SQLite evidence archive)]
    B -->|Bounded batches| C[Background memory worker]
    D[(Versioned conclusions and open work)] -->|Related records| C
    C -->|Proposed changes and citations| E{Validation passes?}
    E -->|Yes| D
    E -->|No| F[Keep evidence pending for retry]
    A -->|Recent activity| G[Select relevant memory]
    B -->|Full-text search| G
    D -->|Current revisions and links| G
    G --> H[Apply context budget]
    H --> I[Compaction summary]
    H --> J[Temporary recall for this request]
```

### How memory gets written

1. **Capture evidence.** PMK indexes finalized visible messages, tool calls, and results in local SQLite. Each excerpt has a session entry ID, part number, and content digest. References point to normalized text after any explicit `exclude` rules. PMK does not index hidden reasoning or feed its own summaries back in as evidence.
2. **Interpret new evidence.** A background worker receives a bounded batch of events, relevant existing records, and user references. It has no tools. It can propose a new finding, link related decisions, revise a hypothesis, close a task, or leave routine output in the archive without creating a new claim.
3. **Validate and commit.** PMK checks citations, branch visibility, expected revisions, and size limits. It commits accepted changes and the processing checkpoint together. A failed batch stays pending for retry. These checks establish where a claim came from, not whether the worker interpreted it correctly.

[Pi sessions form a tree](https://docs.pi.dev/latest/session-format). PMK follows the selected entry’s ancestors, not the order of lines in the session file. Switching branches excludes abandoned conclusions; editing a message hides the old text and invalidates work from the first affected batch onward. An edit beyond the processed prefix preserves earlier records and IDs. A fork gets its own live database. PMK does not watch files or inspect Git, so external changes matter only when Pi observes them or you explicitly import them.

### Linking artifacts to memory

PMK remembers **why an artifact matters**. Your project keeps the artifact. Ask Pi to link a receipt, dataset, paper, or build to an observation or decision. For example: “Link the last measurement to `.campaign/trials/042/receipt.json`, field `/chargedBytes`, so we can find the control later.”

```mermaid
flowchart LR
    A[Visible observation] -->|Cited by| B[Versioned conclusion]
    A <-->|Evidence link| C[Artifact reference]
    B <-->|Revision link| C
    C -.->|Identifier only| D[Project-owned artifact]
```

Pi can use two tools:

- **`pmk_link`** records a reference with a relation, target IDs, and optional locator, version, SHA-256, byte count, or short description. It can target evidence before the worker has interpreted it. Registration itself requires **no additional inference**.
- **`pmk_recall`** reads memory in either direction. For example, `{"artifact":".campaign/trials/042/receipt.json"}` finds linked history. `{"recordIds":["r87afe51"],"includeArtifacts":true}` finds the references for a record. Use `@recent` to find evidence IDs or `@artifacts` to list associations. A record link stays with its original revision. If an exact label has only historical associations, the empty first page indicates that `includeHistorical: true` can reveal them.

In Pi 1.10 Code Mode, `await tools.pmk_recall({...})` now returns an **object** with `items`, not a JSON string. Remove any surrounding `JSON.parse` in existing scripts. A direct call still displays JSON text on success. A nested lookup can return `unavailable: true` instead of an ordinary empty page.

In Code Mode, a nested link is **pending** until Pi saves a successful enclosing result with its structured receipt. Check with `pmk_recall` afterward. A script log or success message is not proof of registration.

An identifier can refer to a hidden path, a URL, or an external system. PMK never opens, uploads, or verifies a resource because it was linked. A supplied digest is a claim, not independent proof. Project tools can also [emit references directly](docs/artifacts.md) without a separate agent call.

### How memory gets into context

Before a model request, PMK uses recent messages, tool activity, and open tasks to identify the current focus. It searches evidence and conclusions with [SQLite FTS5 and BM25](https://www.sqlite.org/fts5.html#the_bm25_function), then weighs exact matches, linked records, topic diversity, and the space each item needs. An exact artifact identifier in recent activity can bring back linked evidence even when the wording differs. A short-lived cache lets Pi reuse the selection without another model call. A focus shift, new revision, or branch change can invalidate it.

| Layer                     | What Pi receives                                                        | Default ceiling |
| ------------------------- | ----------------------------------------------------------------------- | --------------: |
| Protected user references | User requests and constraints, quoted or linked to exact evidence       |           2,000 |
| Open work                 | Unresolved tasks, competing hypotheses, and next checks                 |           4,000 |
| Current knowledge         | Selected decisions, findings, conditions, and rationale                 |           6,000 |
| Temporary recall          | Relevant historical excerpts and records, replaced rather than appended |           8,000 |

The first three layers form PMK’s compaction summary. All four share a **20,000-unit ceiling**. PMK counts its own text in UTF-8 bytes plus formatting reserves, not exact provider tokens. It estimates native context separately using Pi’s usage accounting and the visible messages, not the size of serialized session logs. It reserves room for the response. Before PMK owns a summary, only recall uses the managed budget. This bounds PMK’s automatic contribution, not the entire request or the archive.

When repeated user messages would overflow the protected layer, PMK can represent consecutive identical short messages once, with a count. Every occurrence remains addressable through `@anchors`. A literal `[redacted]` or `[excluded]` is ordinary text. Actual exclusions, unavailable images and upstream truncation are flagged on the protected reference, even when there is no room for a quote. PMK cannot recover missing content. Restate a missing requirement without the excluded material.

A later question can reveal something the initial interpretation missed. PMK shows text around the match and can follow a distinctive identifier to another observation. It labels a possible connection rather than assuming it is true. If a conclusion cites imported evidence that disappears on refresh, PMK shows a recheck notice instead of projecting that conclusion as current. A change in closely related evidence can also flag it for review. See [how understanding evolves](docs/architecture.md#how-understanding-evolves).

A return to a file path can bring back the result of an earlier direct Pi read without linking the file. This is a historical observation, **not** a check of the current file. PMK can also show the next part of a long result or a later cited correction alongside a match. An earlier failure is not a rule against trying again. The cause, conditions and any later change matter. Exact quotes already present in native context may be skipped.

When the selection omits a detail, Pi can use the read-only `pmk_recall` tool to inspect evidence, earlier revisions, or open interpretations with `@open`. The session's [open view](docs/development.md#checking-open-work) can signal whether anything changed without listing every item again. Retrieval is lexical. A brief “continue” can retain earlier objective terms for ranking, but a paraphrase can still miss relevant evidence.

### Compaction and recovery

When automatic compaction is enabled, PMK can propose an early checkpoint at the end of a turn, before its own allowance runs out. [Pi’s compaction](https://docs.pi.dev/latest/compaction) still handles ordinary threshold, overflow and manual requests. PMK supplies a summary only if it has processed the active history, can preserve user references and tool-call/result pairs, and has enough context space. If checks fail or PMK detects another compaction owner, it defers to Pi.

PMK confirms a checkpoint only after it matches the summary and boundary Pi actually saved. On restart, it reconciles the active branch with committed work and resumes pending batches. Between compactions, PMK keeps protected references near the start of the prompt. It puts changing decisions, open work and recall together at the end, without rewriting the session log. Under pressure it can serve just the references. If even these cannot fit safely, it still stops rather than silently losing constraints.

**Stored does not mean understood.** `/pmk:status` reports evidence coverage separately from pending interpretation. A rejected proposal gets targeted feedback. If it still fails, PMK can try a smaller batch without skipping evidence. A failed extraction gets one retry after a minute. After a second failure, PMK waits at least 15 minutes and for new activity before probing again. Imports share this cooldown. The status report separates worker retries from context warnings. **Below trigger** means the indexed tail is searchable. Healthy background maintenance schedules a flush when its oldest piece reaches 20 seconds, even without another turn. This can incur a worker call while idle. Pending status shows queue age, bytes, recent rates and the next wake. Larger backlogs can use larger prompts, still one transaction at a time. **Restoring checkpoint** means inherited history is still being processed. An unsafe request can wait up to 15 seconds for work already underway; it still stops if the history cannot be served safely. **Caught up** means no indexed work is pending; sending your next message does not restart recovery. [Recovery and fallback rules](docs/resilience.md) keep ordinary Pi available without an endless paid retry loop.

### Optional project import

**PMK does not search your project for documents.** With no arguments, `/pmk:import` looks only for [eligible historical Pi sessions](docs/discovery.md) from the exact project directory. With paths, it imports only those files and directories, without scanning Pi history.

For example, run these commands separately:

```text
/pmk:import .research/decisions
/pmk:import docs README.md "lab notes/results.csv"
/pmk:import
```

The second import adds to the first. The third adds Pi history without rereading your documents. Rerun `/pmk:import .research/decisions` to refresh just that directory. Review the proposed changes, including any files that disappeared from the selected directory, the worker, and the estimated cost. **The estimate is not a spending limit.**

Use project-relative paths and quote paths containing spaces. Directories include plain text recursively, **including source code**, regardless of extension. PMK skips binary files. Name hidden directories explicitly. Path patterns are supported inside manifests only. There is no shell expansion. See [text and safety checks](docs/discovery.md). Registering a reference with `pmk_link` never selects it for import.

**For large workspaces**, ask your agent to prepare a file list, then review it yourself. For example, save this as `.research/pmk-import.txt`:

```text
.research/roadmap.md
.research/decisions/
.research/experiments/*/conclusion.md
.research/lab notes/**/negative results.txt
```

Run `/pmk:import --manifest .research/pmk-import.txt`. Each line selects a file, a recursive directory, or a glob. Use paths relative to the **project root** and leave spaces unquoted. PMK never runs a shell command or indexes the manifest itself.

For large trees, prefer narrow patterns like `experiments/*/conclusion.md`. Directories and recursive `**` globs have no entry-count cap. Broad selections can take time and memory even before confirmation. Overlapping matches are imported once. Rerunning a shorter list **does not remove** earlier imports. [Manifest rules and limits](docs/discovery.md#file-manifests).

```mermaid
flowchart TD
    A[Select Pi history or named paths and deduplicate] --> B[Estimate volume and cost]
    B --> C{Confirm import?}
    C -->|No| D[Keep the current snapshot]
    C -->|Yes| E[Process a separate staging snapshot]
    E -->|Cancelled or failed| D
    E -->|Complete| F{Validation passed?}
    F -->|No| D
    F -->|Yes| G[Activate the new snapshot atomically]
```

PMK can send several selected documents in one request. The worker selects numbered passages and classifies them. PMK copies the text from each source, keeps citations separate and groups selections by kind rather than asking for a unique label per passage. An unselected passage remains searchable. The confirmation estimates cold requests and cost from the planned groups and assumed token usage, not an invoice or a spending cap. Status distinguishes indexed sources, processed sources, actual calls and reused outcomes.

Import shares the live validation and storage pipeline, but writes to a separate project snapshot. PMK groups overlapping histories so it can exclude the active session’s own family from project recall. Imported material is historical evidence, not a current instruction or a live view of your project.

Import blocks other work. During terminal extraction a progress panel shows counts, elapsed request time, retries and reductions without waiting for a command. `/pmk:status` gives more detail, but the terminal can queue commands during an import. Document groups shrink after output pressure or a timeout. Press **Esc** to cancel, then rerun the command to resume unchanged inputs. PMK reuses matching validated work and [retires older snapshots](docs/import-maintenance.md) while protecting the active, previous, and still-open snapshots. PMK leaves original sessions and documents untouched.

### Design influences and prior work

| Source                                                                         | Connection to PMK                                                                                                                                                                   |
| ------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [MemGPT: Towards LLMs as Operating Systems](https://arxiv.org/abs/2310.08560)  | Treats context as limited working space. PMK brings selected records into the prompt and leaves the rest available for lookup.                                                      |
| [A-MEM: Agentic Memory for LLM Agents](https://arxiv.org/abs/2502.12110)       | Explores how linked memories evolve with new evidence. PMK records revisions and preserves the sources behind earlier conclusions.                                                  |
| [Pi Observational Memory](https://github.com/elpapi42/pi-observational-memory) | Demonstrates incremental observations and reflections in Pi. PMK also processes history between compactions, using cited record updates and a separate selection step.              |
| [Semantic Gravity Fields](https://arxiv.org/abs/2612.17084)                    | Inspired the distinction between bounded resident state and retrievable history. PMK works at the Pi extension layer with text and SQLite; it does not modify the model’s KV cache. |

These are design references, not dependencies or evidence of PMK’s performance. See the [architecture](docs/architecture.md) for implementation details and [evaluation results](docs/evaluation.md) for measured behavior and limitations.

## 3. Configuration

Configure the memory worker independently of the main agent in Pi’s agent directory, normally `~/.pi/agent/pmk.json`. The file and all fields are optional:

```json
{
    "worker": {
        "model": "provider/model-id",
        "reasoning": "medium"
    },
    "exclude": ["DO_NOT_INDEX", "internal-only/"]
}
```

| Key                | Default          | Behavior                                                                                                                                                                            |
| ------------------ | ---------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `worker.model`     | Current Pi model | Replace the example with a `provider/model-id` from Pi’s registry.                                                                                                                  |
| `worker.reasoning` | `off`            | Requested reasoning level for live extraction and imports: `off`, `minimal`, `low`, `medium`, `high`, `xhigh`, or `max`.                                                            |
| `exclude`          | `[]`             | If a source contains a listed case-sensitive substring, PMK replaces the whole source with an exclusion marker. This does not erase existing copies or change what Pi itself sends. |

To keep the current model but request low reasoning effort, use `{"worker":{"reasoning":"low"}}`. This does not change the main agent’s thinking level. Pi and the provider determine which levels the model supports. Higher levels can increase latency and cost.

Restart Pi after editing. `/pmk:status` shows the resolved worker model and requested reasoning level. Memory is partitioned by the exact canonical project directory and exclusions. Reusing a directory path reuses its project identity. Switching models can send recalled content to a different provider. Unless you set `worker.model`, the worker follows the current Pi model.

To stop using PMK, remove it through Pi or omit `-e`. To delete PMK’s indexes and imported snapshots, stop Pi and remove `pmk` under its agent directory. This does not delete Pi’s logs or saved summaries.

## 4. Development

After installing dependencies, run the offline checks from the repository root:

```sh
pnpm typecheck && pnpm lint && pnpm build
pnpm test && pnpm smoke
pnpm evaluate && pnpm opportunities
```

The smoke test installs the packed extension in a disposable Pi environment. The evaluation uses synthetic histories and a scripted worker. **PMK is experimental:** these checks do not establish real-provider costs or improvements in agent decisions.

See the [developer guide](docs/development.md) for replay, stress testing, and opt-in live evaluation. The [architecture](docs/architecture.md) and [evaluation results](docs/evaluation.md) explain the guarantees and known limitations.

## 5. License

Pi Memory Kernel is licensed under the [Clear BSD License](LICENSE) ([`BSD-3-Clause-Clear`](https://spdx.org/licenses/BSD-3-Clause-Clear.html)). It grants no express or implied patent licenses.
