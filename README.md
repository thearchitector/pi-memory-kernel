# Pi Memory Kernel

Pi Memory Kernel (PMK) helps [Pi](https://pi.dev/) remember decisions, evidence, and unfinished work across long sessions. It keeps a small, relevant selection in context and lets Pi look up the original observations when details matter.

## 1. Quick start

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

**Review the first-use prompt.** It names the project directory, the memory worker, and the main model. Approval lets PMK store unencrypted, searchable copies of visible session history and tool data locally. It also permits additional inference calls that may cost money or use subscription quota. The worker receives excerpts and interpretations; the main model receives recalled content. Redaction can miss secrets.

Approve to start working normally. **No configuration or special prompts are required.** If you decline, or start a headless session without matching approval, native Pi continues without PMK indexing, inference, recall, or compaction.

| To…                                                                | Use                            |
| ------------------------------------------------------------------ | ------------------------------ |
| Check authorization, coverage, usage, failures, or import progress | `/pmk:status`                  |
| Bring in eligible past sessions and documents                      | `/pmk:import` while Pi is idle |

Both commands take no arguments. Import is optional and requires separate confirmation.

## 2. How it works

PMK separates **what happened**, **what it means**, and **what Pi needs right now**. The first two can grow with the session. Only the third has to fit in the next prompt.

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

1. **Capture evidence.** After authorization, PMK indexes finalized visible messages, tool calls, and results in local SQLite. Each excerpt has a session entry ID, part number, and content digest. References point to normalized text after exclusions and redaction. PMK does not index hidden reasoning or feed its own summaries back in as evidence.
2. **Interpret new evidence.** A background worker receives a bounded batch of events, relevant existing records, and user references. It has no tools. It can propose a new finding, link related decisions, revise a hypothesis, close a task, or leave routine output in the archive without creating a new claim.
3. **Validate and commit.** PMK checks citations, branch visibility, expected revisions, and size limits. It commits accepted changes and the processing checkpoint together. A failed batch stays pending for retry. These checks establish where a claim came from, not whether the worker interpreted it correctly.

[Pi sessions form a tree](https://docs.pi.dev/latest/session-format). PMK follows the selected entry’s ancestors, not the order of lines in the session file. Switching branches excludes abandoned conclusions; editing a message hides the old text from recall and triggers reprocessing. A fork gets its own live database. PMK does not watch files or inspect Git, so external changes matter only when Pi observes them or you explicitly import them.

### How memory gets into context

Before a model request, PMK uses recent messages, tool activity, and open tasks to identify the current focus. It searches evidence and conclusions with [SQLite FTS5 and BM25](https://www.sqlite.org/fts5.html#the_bm25_function), then weighs exact matches, linked records, topic diversity, and the space each item needs. A short-lived cache lets Pi reuse the selection without another model call. A focus shift, new revision, or branch change can invalidate it.

| Layer                     | What Pi receives                                                        | Default ceiling |
| ------------------------- | ----------------------------------------------------------------------- | --------------: |
| Protected user references | User requests and constraints, quoted or linked to exact evidence       |           2,000 |
| Open work                 | Unresolved tasks, competing hypotheses, and next checks                 |           4,000 |
| Current knowledge         | Selected decisions, findings, conditions, and rationale                 |           6,000 |
| Temporary recall          | Relevant historical excerpts and records, replaced rather than appended |           8,000 |

The first three layers form PMK’s compaction summary. All four share a **20,000-unit ceiling**. PMK counts UTF-8 bytes plus formatting reserves, not exact provider tokens. It lowers the available budget to account for the model window, system prompt, tools, recent messages, and response space. This bounds PMK’s automatic contribution, not the entire request or the archive.

When the selection omits a detail, Pi can use the read-only `pmk_recall` tool to page through evidence, inspect earlier revisions, or list open work with `@open`. Retrieval is lexical, so a paraphrase can miss an otherwise relevant record.

### Compaction and recovery

[Pi decides when to compact](https://docs.pi.dev/latest/compaction) and which recent messages to keep. PMK supplies a summary only if it has processed the active history, can preserve user references and tool-call/result pairs, and has enough context space. If checks fail or PMK detects another compaction owner, it defers to Pi.

PMK confirms a checkpoint only after it matches the summary and boundary Pi actually saved. On restart, it reconciles the active branch with committed work and resumes pending batches. Between compactions, it can refresh its own summary for a request without rewriting the session log.

### Optional project import

Run `/pmk:import` to discover [eligible sessions and documents](docs/discovery.md) for the exact project directory. Review the sources, worker, and estimated cost before confirming. **The estimate is not a spending limit.**

```mermaid
flowchart TD
    A[Discover and deduplicate sources] --> B[Estimate volume and cost]
    B --> C{Confirm import?}
    C -->|No| D[Keep the current snapshot]
    C -->|Yes| E[Process a separate staging snapshot]
    E -->|Cancelled or failed| D
    E -->|Complete| F{Validation passed?}
    F -->|No| D
    F -->|Yes| G[Activate the new snapshot atomically]
```

Import uses the same extraction and validation pipeline as live sessions, but writes to a separate project snapshot. PMK groups overlapping histories so it can exclude the active session’s own family from project recall. Imported material is historical evidence, not a current instruction or a live view of your project.

Import blocks other work. Press **Esc** in the terminal to cancel, then rerun the command to resume unchanged inputs. PMK leaves original sessions and documents untouched.

### Design influences and prior work

| Source                                                                         | Connection to PMK                                                                                                                                                                   |
| ------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [MemGPT: Towards LLMs as Operating Systems](https://arxiv.org/abs/2310.08560)  | Treats context as limited working space. PMK brings selected records into the prompt and leaves the rest available for lookup.                                                      |
| [A-MEM: Agentic Memory for LLM Agents](https://arxiv.org/abs/2502.12110)       | Explores how linked memories evolve with new evidence. PMK records revisions and preserves the sources behind earlier conclusions.                                                  |
| [Pi Observational Memory](https://github.com/elpapi42/pi-observational-memory) | Demonstrates incremental observations and reflections in Pi. PMK also processes history between compactions, using cited record updates and a separate selection step.              |
| [Semantic Gravity Fields](https://arxiv.org/abs/2612.17084)                    | Inspired the distinction between bounded resident state and retrievable history. PMK works at the Pi extension layer with text and SQLite; it does not modify the model’s KV cache. |

These are design references, not dependencies or evidence of PMK’s performance. See the [architecture](docs/architecture.md) for implementation details and [evaluation results](docs/evaluation.md) for measured behavior and limitations.

## 3. Configuration

PMK uses your current Pi model for memory extraction by default. To change that or exclude sensitive content, create `pmk.json` in Pi’s agent directory, normally `~/.pi/agent/pmk.json`. These are the only supported keys, and both are optional:

```json
{
    "workerModel": "provider/model-id",
    "exclude": ["DO_NOT_INDEX", "internal-only/"]
}
```

| Key           | Default          | Behavior                                                                                                                                                                            |
| ------------- | ---------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `workerModel` | Current Pi model | Replace the example with a model ID from Pi’s registry. This changes the memory worker, not your main model.                                                                        |
| `exclude`     | `[]`             | If a source contains a listed case-sensitive substring, PMK replaces the whole source with an exclusion marker. This does not erase existing copies or change what Pi itself sends. |

Restart Pi after editing. Approval applies to the exact canonical directory, not its parent or children. Reusing a directory path reuses its project identity. Changes to model destinations or exclusions require matching approval.

To stop using PMK, remove it through Pi or omit `-e`. To revoke all approvals, stop Pi and remove `pmk/permissions` under its agent directory. Removing the entire `pmk` directory also deletes PMK’s indexes and imported snapshots, but not Pi’s logs or saved summaries.

## 4. Development

After installing dependencies, run the offline checks from the repository root:

```sh
pnpm typecheck && pnpm lint && pnpm build
pnpm test && pnpm smoke
pnpm evaluate
```

The smoke test installs the packed extension in a disposable Pi environment. The evaluation uses synthetic histories and a scripted worker. **PMK is experimental:** these checks do not establish real-provider costs or improvements in agent decisions.

See the [developer guide](docs/development.md) for replay, stress testing, and opt-in live evaluation. The [architecture](docs/architecture.md) and [evaluation results](docs/evaluation.md) explain the guarantees and known limitations.

## 5. License

Pi Memory Kernel is licensed under the [Clear BSD License](LICENSE) ([`BSD-3-Clause-Clear`](https://spdx.org/licenses/BSD-3-Clause-Clear.html)). It grants no express or implied patent licenses.
