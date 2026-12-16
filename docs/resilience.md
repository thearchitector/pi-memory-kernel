# Worker outages and recovery

PMK archives visible evidence before it asks a worker to interpret it. An outage does not stop authorized ingestion, explicit evidence lookup or registration of valid artifact receipts. It suppresses optional automatic recall, not the user's native history. PMK never switches to a different worker to get around a failure.

## Reading `/pmk:status`

- `evidenceCoverage` counts entries indexed on the selected branch through `leaf`, including entries with no text. `evidenceLag` counts Pi entries still to append. A branch change, missing parent or suffix longer than 256 entries reports `null` (unknown) until reconciliation. Status itself doesn't sync or dispatch inference.
- `semanticCoverage` is the committed source-position cursor, **not** a count of facts or entries. `cutoff` identifies its last source. `semanticLag` counts indexed, active text pieces still awaiting an outcome. A validated archive-only outcome counts as processed, not as an inferred fact. Edits and branch changes can move this cursor backwards. Don't subtract the two coverage fields: they have different units.
- `workerHealth` reports the live session circuit `state`, `consecutiveFailures` and `retryAt` (earliest eligible Unix time in milliseconds; `null` when healthy). `metrics.calls` counts live extraction requests, including format repairs. `worker` contains usage returned by the provider, not a billing guarantee. `fallbacks` counts delegations, not successful native compactions.

## Retry policy

1. **closed:** Normal extraction permits one format repair. A failed transaction, including a timeout, leaves the cursor behind. The circuit enters **backoff** and schedules one retry after a minute. Activity before then cannot bypass the delay. The retry needs pending work and an active, authorized runtime.
2. **open:** A second consecutive failure stops autonomous retries. Waiting alone, reading status and looking up evidence will not probe. After 15 minutes the next maintenance request from session activity or eligible compaction can attempt recovery. The store's independent per-job retry fence still applies.
3. **half-open:** One transaction probes the worker. A concurrent compaction and maintenance pass share the same result. Neither this probe nor the one-minute retry gets a format repair. Failure reopens the circuit for another 15 minutes. Only a committed transaction that actually used the worker clears the failure streak. Normal bounded work can then resume.

User cancellation, tree-switch aborts and shutdown are not worker outages. Cancellation cannot undo costs already incurred or refund a half-open probe slot. The circuit belongs to a live runtime; restarting or changing models recreates it, not the persisted evidence or validated receipts. Explicitly confirmed project import is a separate blocking operation, not an automatic session retry.

## Compaction while degraded

A pure link call and its registration receipt add no text pieces. They need no inference, even at compaction. A short mechanical tool acknowledgment can get an explicit local archive-only outcome. Neither action proves worker recovery. Mixed messages with substantive text still need processing.

PMK requires **all** active text pieces to have outcomes, including the kept suffix. It does not skip a failed prefix to reach newer entries. If bounded catch-up can't establish coverage, PMK delegates to native Pi rather than replacing unresolved reasoning with a searchable archive or a stale frontier. Native compaction has its own costs and is outside PMK's managed budget. With complete coverage, normal ownership, boundary and budget checks still apply.
