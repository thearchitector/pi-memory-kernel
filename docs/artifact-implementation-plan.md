# Artifact and long-session implementation plan

PMK exposes two tools, two commands and two optional settings. Memory starts automatically within the active project and session. Import requires user confirmation.

| Step | Implementation | Acceptance evidence |
| --- | --- | --- |
| 1. References, not storage | Add `pmk_link` and an opt-in tool-receipt format. Accept bounded opaque identifiers and optional locators, descriptions, versions, byte counts and SHA-256 assertions. No resource resolver, path traversal, domain schemas, probing, or worker write access. | Rejection of hidden, malformed, sensitive, out-of-scope or edited targets; nonexistent/hidden resources work without access. |
| 2. Durability and provenance | Use finalized Pi results as registration events; materialize immutable links with evidence digests and original revision IDs in the existing SQLite store. Corrections are new scoped events. | Real Pi integration, replay, restart, fork, tree, edits, duplicate and correction tests. |
| 3. Retrieval | Extend `pmk_recall` in both directions; use indexed artifact matches to add bounded historical context. Reuse the import pipeline and remap receipts to eligible source IDs. | Exact forward/reverse lookup, pagination, pre-extraction registration, lexical mismatch, imported family isolation and budget tests. |
| 4. Long sessions | Separate bookkeeping from extraction, bound repeated provider failures, report both kinds of coverage, compact exact repeated user references without guessing which requirements to drop. | No additional inference for registration, controlled degraded recovery, complete user-source paging, no unprocessed substantive prefix lost to custom compaction. |
| 5. Imports | Reuse safe work from previous generations and retire obsolete storage without discarding active readers or rollback state. | Changed-source import, crash, cancellation, activation, concurrent reader and cleanup tests. |
| 6. Release | Document contracts and limitations, run static checks, offline tests, packed Pi smoke, quality and stress gates. | No private inputs in packages. Separate opt-in and budget required for any live-provider experiment. |

Non-goals: silently promoting model assertions to verified results, validating domain-specific receipts, mirroring artifact contents, watching the workspace, general semantic search with embeddings, or treating mere archival as semantic coverage. No change to Pi’s global settings.
