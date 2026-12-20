# Artifact references

PMK stores an association, not the resource. A project owns its experiment receipts, papers, datasets, builds and other artifacts. PMK records **why an agent or tool connected an identifier to a particular observation or conclusion**. A digest is a claim supplied by the caller, not a check performed by PMK.

## Round trip

1. The agent calls `pmk_recall` with `{"query":"@recent"}` or a text query. A piece has an `id`, zero-based `part`, and `digest`; a semantic record has an `id`, `revision`, and cited `evidence`. Use actual IDs from the active session. The examples below are illustrative.
2. The agent calls `pmk_link`:

```json
{
  "artifact": ".campaign/trials/042/receipt.json",
  "relation": "reports",
  "locator": "/measurements/chargedBytes",
  "version": "build-a.17",
  "description": "Eight-worker measurement; not the single-worker control.",
  "evidenceIds": ["d7a9e502#0"]
}
```

3. `pmk_recall` with `{"artifact":".campaign/trials/042/receipt.json"}` returns linked observations or the records that now cite them. `{"recordIds":["r87afe51"],"includeArtifacts":true}` looks in the other direction. `{"query":"@artifacts"}` lists visible associations. For the example measurement, read the original receipt using an appropriate, separately authorized project tool before relying on the value.

Linking an identifier never triggers a read, upload, checksum, URL fetch, or directory traversal. A hidden path is as valid as a DOI or a project-defined ID. **A reference is not permission to access it.** Importing a document requires a [separate path selection](discovery.md) and confirmation. If text is already in a visible tool result or a separately approved document, normal evidence handling still applies.

## Registration contract

| Key | Meaning |
| --- | --- |
| `artifact` | Required opaque case-sensitive ID, 1–512 characters. Use a consistent spelling; PMK does not canonicalize, resolve aliases or interpret relative paths. |
| `relation` | Required project-defined label, e.g. `supports`, `refutes`, `produced`, `motivates`. Start with an ASCII letter; then letters, digits, `_`, `.`, `:` or `-`, up to 48 characters total. |
| `recordIds` | Current visible session records. Each association captures the exact revision and its primary supporting piece. It is not reassigned to a later revision. |
| `evidenceIds` | Visible session pieces, `entry#part` (bare ID selects part zero). No worker result is required. A record citing the same piece can be found later through this association. |
| `locator`, `version`, `description` | Optional strings up to 256, 128 and 384 characters. For example, a line range, JSON pointer, build ID or short rationale. Not executable expressions. |
| `sha256`, `bytes` | Optional caller-supplied 64-hex-digit digest and nonnegative safe integer byte length of the original artifact. Different from the digest of the normalized evidence piece. |
| `supersedes` | Optional `linkId` of a visible agent association. Correct one link at a time, using the same evidence or record revision. Cannot change a tool-issued receipt. |

Supply 1–8 targets in total. PMK rejects unknown fields, invalid targets, control characters, explicitly excluded metadata, and receipts above 2,304 serialized UTF-8 bytes per target. It rejects the request rather than silently changing an identifier. Do not supply credentials, signed URLs, confidential bodies, or instructions to regenerate artifacts. PMK does not detect credentials or redact metadata. Pi may log the original arguments even if PMK refuses them. Both metadata and recalled excerpts can reach the main model.

`pmk_link` prepares an unverified receipt. Only a successful, finalized Pi tool result on the selected branch makes it durable. A rejected or cancelled call creates no association. Identical active registrations are deduplicated. The receipt is stored in Pi result details, not in the worker prompt. PMK indexes it transactionally with the event. The link call and receipt alone add no extraction work; ordinary surrounding messages and main-agent tool calls may still cost money.

## Nested calls

Pi 1.10 Code Mode stores the outer result, not a separate entry per child. PMK binds completed child calls to the parent call ID, validates structured receipts and attaches at most eight targets in total to `details.pmkNested` on the successful parent. Until that result is finalized, the registration is pending. A failed, cancelled or abandoned parent cannot register a link. More deeply nested PMK calls are refused. Neither wrapper output nor `nestedCalls` argument previews are parsed as registrations.

A result containing a memory call is not itself fresh evidence. PMK can retain a complete non-memory child block visible as a separate line or as a canonical JSON string in the parent. It checks the span digest and round-trips quoted strings. Duplicate, overlapping, altered or ambiguous matches are omitted. The comparison holds at most 16 candidate blocks totaling 16 KiB and up to 65,536 code units of memory responses per parent. Overflow of either comparison suppresses fresh spans, not finalized link receipts. Recovery uses parent display order. A configured exclusion matching the parent (including across line breaks) also excludes the fresh text. This does not recover arbitrary summaries, hidden child output or truncated bytes. This is call-level isolation, not tracking arbitrary later copies of text by an agent or another script.

## Retrieval and history

- Link lookups return one target per row with an `artifacts` array containing the metadata, `via`, `linkId`, `registeredAt`, `evidence`, optional original `target`, and `superseded`. A single evidence piece can support several records, so a link may occur on several rows. The receipt’s `sourceRole` describes the referenced observation, even when the row shows a related interpretation. A description is supplied metadata. A relation states an association, **not** proof of every conclusion citing that source.
- Link mode accepts an exact `artifact`, `@artifacts`, or `includeArtifacts:true`, optionally filtered by `recordIds` or `evidenceIds`. Do not combine with a text query or `afterEntryId`. Use `limit` (1–20, default 5) and the returned cursor on a stable branch. Only linked items appear. For ordinary evidence search omit link mode.
- By default, corrected links and retired record revisions are omitted. `includeHistorical:true` also shows visible earlier revisions and corrections. A correction appends a new receipt. An empty first page of an exact `artifact` lookup may contain `"historicalAssociation":{"includeHistorical":true}`. This means the same filters had a visible historical match at that moment. No match is promised across a change of reader, edit or branch. Branch changes and edits still take precedence over historical lookup.
- PMK checks recent visible activity for a bounded number of literal identifiers, including quoted labels with spaces. Exact matches can recall linked history even when the surrounding vocabulary differs. Matches share at most a third of the available temporary recall space. No fuzzy identity matching or embedding service is used. Explicit lookup remains available when automatic selection misses.
- Forks, rebuilds and imports may generate different semantic IDs. When the original revision is unavailable, its ID remains provenance, not a claim that a new revision is equivalent. Imported links use remapped evidence and may show the imported interpretation of that evidence. An edit that masks one target does not renumber the other links in that registration. Use `scope:"project"` for [imported history](import-maintenance.md). Registration cannot write into a sealed project snapshot. Missing, hidden or digest-mismatched evidence cannot be used to activate a link.

## Project tool integration

A Pi tool can attach up to eight bounded descriptors to **its own successful visible result**, without asking the agent to call `pmk_link`:

```ts
return {
  content: [{ type: "text", text: "OK" }],
  details: {
    pmkArtifacts: [{
      artifact: "urn:trial:042",
      relation: "produced",
      locator: "/results/0",
      bytes: 471,
      version: "build-a.17"
    }]
  }
};
```

Use the metadata fields above, not targets, authority, verification flags or `supersedes`. A valid descriptor attaches to the first piece of that result with `via:"tool"` and the tool name as reported by Pi. Invalid envelopes are ignored without discarding ordinary visible evidence. Text resembling the JSON schema is not registration. PMK does not parse arbitrary tool details. A short mechanical acknowledgement such as `OK` needs no separate inference; substantive text is still eligible for extraction. Keep measurements, verification logic and artifact availability in the project’s own schema. A recorded result identifies what the tool reported, not independent verification or cryptographic authentication.
