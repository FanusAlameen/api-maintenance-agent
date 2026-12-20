# Development log

## December 20, 2026

- Implemented migration 004 and incident lifecycle processing inside atomic monitoring completion. Confirmed failures open an episode, confirmed recovery resolves it, contract edits supersede it and pause or deletion preserves it. Incident-linked check history is protected from routine pruning.
- Addressed the independent incident evidence ownership review by verifying the persisted check identity, outcome, applied state and existing association before incident mutation. All 13 focused incident tests and all 177 backend tests passed, including cross-endpoint rejection, reassignment protection, active-reservation contract edits and fenced incident reads.
- Addressed the second independent review by giving incident observation processing its own savepoint inside the caller's transaction. Injected association failure rolled back incident creation and links even when the caller caught the error and committed unrelated work. Cleanup failure tests preserved the original error. All 15 focused incident tests and all 179 backend tests passed.
- Added read-only, bounded incident list, detail and history routes using the existing local HTTP and database admission boundaries. Demo observations remain independent of registered endpoint incidents.
- Added nine incident tests. The first full run passed 171 of 172 tests and exposed an earlier draft-version compatibility fixture that assumed version 3 was current. Updated the fixture to construct version 3 explicitly and preserved its refusal assertion. The final focused migration, reservation and incident run passed all 27 tests, and the full backend suite passed all 173 tests. Tests used disposable databases and controlled inputs.

## December 19, 2026

- Integrated external HTTPS monitoring with the existing runner, scheduler and lifecycle. The transport checks every DNS candidate against the public-address policy, connects to a validated IP while verifying the original TLS hostname, refuses redirects, and bounds deadlines and response size.
- Passed all 20 focused external monitoring tests and all 164 backend tests. Tests used controlled DNS and local TLS fixtures with an injected socket destination; public API connectivity was not exercised. No dependencies or schema changes were needed.

- Integrated the offline scheduler into the backend lifecycle. Startup migrates SQLite before admitting HTTP requests. Graceful stopping drains HTTP and monitoring under one five-second deadline, and forced stopping fences both database gates before cancellation.
- All 13 lifecycle tests and all 141 backend tests passed. A disposable child-process CLI smoke test returned HTTP 200 from readiness, handled an injected SIGTERM process event and exited with code 0.
- Guarded shutdown deadline creation, cancellation and listener removal after independent review. All 16 lifecycle tests and all 144 backend tests passed.

- Implemented the isolated scheduler engine, shared execution capacity, exact acquisition and settlement tracking, bounded polling and recovery, and escalation from graceful to fenced forced stopping.
- Phase A passed 34 focused tests and all 113 backend tests. Phase B passed 32 focused tests and all 113 backend tests. Phase C passed 60 focused tests and all 125 backend tests. A disposable Windows junction probe verified shared execution capacity.

## December 15, 2026

- Added the isolated offline monitoring runner. It verifies durable claims, rotates fixed demo scenarios, bounds execution, and retries the same completed observation after transient SQLite errors. The runner remains separate from the server lifecycle.
- Ran 13 focused runner tests and all 92 backend tests successfully. Tests exercised expiry, cancellation, retry exhaustion, lost commit acknowledgement, stale claims, and diagnostic redaction.
- Corrected local runner ownership across connections to the same database file. All 16 focused runner tests and all 95 backend tests passed. A separate Windows junction check verified that the alias and target share one file identity.

- Added transaction-aware reservation completion. Valid claims record history, update eligible state and due times, and release the reservation together. Stale callbacks leave newer claims intact.
- Ran 41 focused tests and all 71 backend tests successfully. Fault injection verified rollback during history insertion, schedule advancement, and reservation release. A retry after a lost commit acknowledgement left the newer claim intact.
- Closed the tokenless reservation write path and protected shared history writes with a savepoint. Ran 45 focused tests and all 75 backend tests successfully, including owner completion after rejection and rollback when an outer caller catches a duplicate and commits.
- Made the transaction writer private so reserved history can only be written through atomic completion. Ran 46 focused tests and all 76 backend tests successfully.

- Added migration 003 and durable monitoring claims, including an offline demo schedule, process- and owner-token checks, a shared three-claim limit, and bounded recovery. No adapter execution or timer is wired in.
- Ran 20 focused SQLite tests and all 50 backend tests successfully. The two-connection test exercised SQLite writer contention before commit and allocation against committed reservations after retry.
- Added a database guard for active reservation identity and fail-closed startup for earlier version-3 drafts. All 26 focused tests and all 56 backend tests passed.

- Added monitoring migration 002, internal endpoint revision and streak fields, and bounded check history operations. Late results remain historical evidence without updating stale, disabled, or deleted endpoints.
- Ran the complete backend suite. All 40 tests passed, including upgrade and rollback of a version-1 database and persistence across reopening.
- Addressed the persistence review with dispatch-sequence ordering and outcome-specific validation. The focused suite passed 12 tests and the full suite passed 42. Stage 2 commit `e6f54af` includes the offline demo adapter at `server/src/monitoring/demo.js`.

- Implemented the isolated monitoring response evaluator and four offline demo scenarios. The evaluator uses the registry's JSON rule format and returns fixed diagnostic codes and rule indexes.
- Ran the complete backend suite. All 31 tests passed, including 11 new evaluator and demo tests. Scheduler, transport, monitoring storage, and integration remain pending.
- Addressed evaluator review findings with a separate internal error outcome for invalid elapsed time or body type and JSON-specific whitespace handling. The complete backend suite passed all 33 tests.

- Implemented the Endpoint Registry with SQLite-backed CRUD, offline hostname validation, and an atomic ten-record limit. Startup now applies a transactional schema migration while preserving existing database contents.
- Ran the complete backend suite. All 18 tests passed, including URL validation, overlapping creates, and migration preservation, idempotency, and rollback. A loopback smoke test against the real startup entry point returned 201 for creation, 200 for retrieval, and 204 for deletion.
- Hardened inbound Host validation and rejected the `localhost.localdomain` destination alias. The full suite passed all 20 tests after correcting the duplicate-header test client.

- Started the backend foundation with Node.js 24, Express 5, Zod 4, and built-in SQLite. Added validated startup settings, automatic database directory creation, loopback binding, and separate liveness and readiness routes.
- Added isolated tests and PowerShell run instructions. The first sandbox run passed two configuration tests and blocked three HTTP tests with loopback `EACCES`. With loopback access, all five tests passed.
- Ran a PowerShell smoke check against a temporary nested database path. Both routes returned HTTP 200 and startup created the SQLite file. Monitoring and investigation remain pending.
- Addressed the backend review by capping HTTP shutdown at five seconds, ignoring the entire local database directory, and logging sanitized readiness transitions. All six tests passed. PowerShell Ctrl+C reached the SQLite close callback. A separate stalled-connection check forced the connection closed after 5,018 ms and exited cleanly after repeated shutdown events.

## December 11, 2026

- Completed initial product planning and the documentation foundation for the approved local MVP. The foundation covers product scope, architecture, technical decisions, repository instructions, and hackathon evidence templates.
- Recorded the approved local MVP, external hostname allowlist, offline demo fixture, configuration-based monitoring, incident-scoped AI tools, and evidence requirements.
- Added the proposed environment configuration. Application implementation, dependency installation, and runtime testing are pending.
- Open work includes choosing the supported Node version and SQLite access approach, verifying the external probe's connection boundary, and gathering evidence for the [provisional lifecycle mapping](../evidence/LIFECYCLE_MAPPING.md).

## Template for future entries

- **Date and objective**
- **Changes and decisions**
- **Verification performed and observed result**
- **Evidence references**
- **Open work**
