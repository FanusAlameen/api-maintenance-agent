# Codex activity

Record significant prompts and outcomes. Use a sanitized excerpt or a brief summary. Link to repository changes and verification evidence when available.

## December 20, 2026 · Incident lifecycle and API

- **Request** — Convert confirmed endpoint failures into durable incidents and expose bounded incident summaries and history through the local API.
- **Outcome** — Applied incident transitions atomically with monitoring history and health, preserved linked evidence across deletion and pruning, and added validated list, detail and history routes. No AI calls or external network dependency were introduced.
- **Artifacts** — [Migration 004](../server/src/db/migrations/004_create_incidents.sql), [incident persistence](../server/src/db/incidents.js), [incident routes](../server/src/http/incidents.js) and [incidents tests](../server/test/incidents.test.js).
- **Verification** — The first full-suite run passed 171 of 172 tests. Corrected the draft-version fixture to use the actual earlier migration version. After adding resolution rollback coverage, all 27 focused incident, reservation and migration tests and all 173 backend tests passed.
- **Review follow-up** — Fixed the exported incident evidence association boundary to validate persisted identity, outcome, eligibility and ownership. Passed all 13 incident tests and all 177 backend tests; rejected associations left the database unchanged even when the caller caught the error and committed. Active-reservation revision changes and post-fence incident reads were also verified.
- **Second review follow-up** — Added a dedicated incident savepoint. The caught-error-and-commit regression verified rollback of partial incident writes and preservation of unrelated caller work. Cleanup failures preserve the original error and leave outer transaction control to the caller. All 15 focused incident tests and all 179 backend tests passed.

## December 19, 2026 · Secure external HTTPS monitoring

- **Request** — Implement allowlisted external HTTPS probes, DNS pinning, bounded transport evidence and integration with the established monitoring lifecycle.
- **Outcome** — Added the secure transport and reused existing evaluation, durable completion, execution ownership and shutdown boundaries. Demo monitoring remains network-independent.
- **Artifacts** — [Transport](../server/src/monitoring/external.js), [runner](../server/src/monitoring/runner.js), [tests](../server/test/external-monitoring.test.js), and [security decisions](../docs/DECISIONS.md).
- **Verification** — All 20 focused tests and all 164 backend tests passed. Controlled DNS and loopback TLS fixtures exercised the security and lifecycle boundaries. Live external connectivity remains unverified.

## December 19, 2026 · Application lifecycle integration

- **Outcome** — Connected SQLite, Express and the offline scheduler through one startup and shutdown coordinator. HTTP and monitoring can drain independently before SQLite closes.
- **Verification** — Passed 13 lifecycle tests and all 141 backend tests. A disposable child-process CLI smoke test verified readiness and exit after an injected SIGTERM process event.
- **Review follow-up** — Timer creation failure now triggers forced stopping. Timer cancellation and listener removal failures report fixed diagnostic codes while remaining cleanup continues. All 16 lifecycle tests and all 144 backend tests passed.

## December 19, 2026 · Scheduler engine

- **Outcome** — Implemented the independently testable offline scheduler and shared execution slots. Graceful and forced stopping use one lifecycle completion promise.
- **Verification** — Passed 60 focused tests and all 125 backend tests. A disposable Windows junction and its target shared the three execution slots.

## December 15, 2026 · Offline monitoring runner

- **Outcome** — Added one-shot execution of reserved demo checks and bounded persistence retries. The runner uses local fixtures and the deterministic evaluator without an AI invocation.
- **Verification** — All 13 focused runner tests and all 92 backend tests passed.

## December 15, 2026 · Transaction-aware completion

- **Outcome** — Added ownership-checked completion with atomic history, eligible state and schedule updates, and claim release. The standalone append API retains transaction ownership.
- **Verification** — 41 focused tests and all 71 backend tests passed, including fault-injected rollback and acknowledgement of an already committed run.
- **Review follow-up** — Enforced active reservation ownership at the shared history writer and isolated its writes with a savepoint. All 45 focused tests and all 75 backend tests passed.
- **Second review follow-up** — Made the writer private and verified rollback with duplicate history injected into a disposable database. All 46 focused tests and all 76 backend tests passed.

## December 15, 2026 · Durable monitoring reservation claims

- **Outcome** — Added migration 003, a demo schedule, atomic claims, owner-checked release, and expired previous-process recovery.
- **Verification** — 20 focused SQLite tests and all 50 backend tests passed, covering version-2 upgrades, commit rollback, competing file-backed connections, token checks, and sequence preservation on reopen.

## December 15, 2026 · Monitoring persistence

- **Outcome** — Added transactional migration 002, revision-aware result recording, bounded history queries, and batch pruning.
- **Verification** — `npm.cmd --prefix server test` passed all 40 tests. Coverage includes schema rollback, file reopening, deleted-endpoint history, streak handling, and duplicate-run rollback.
- **Review follow-up** — Verified that older and equal dispatch sequences remain historical, contradictory evidence is rejected before a transaction, and a recognized transport failure can be stored without an HTTP status. The complete suite passed all 42 tests.

## December 15, 2026 · Monitoring evaluator and offline demo

- **Request** — Implement the first isolated monitoring stage with deterministic evaluation, server-owned fixture responses, and focused tests.
- **Outcome** — Added status, latency, and JSON rule evaluation and four offline scenarios. The demo uses the same evaluator and makes no model or network requests.
- **Verification** — `npm.cmd --prefix server test` passed all 31 tests, including 11 new evaluator and demo tests.
- **Review follow-up** — Added strict timing and body input checks and corrected empty-body classification. The complete suite rerun passed all 33 tests.

## December 15, 2026 · Endpoint Registry

- **Request** — Implement approved endpoint CRUD with strict offline destination validation, an atomic ten-record limit, and a versioned SQLite migration.
- **Outcome** — Added configuration schemas, registry routes, prepared SQL, transactional startup migration, and automated coverage. No runtime model or endpoint network requests were used.
- **Artifacts** — [Registry routes](../server/src/http/endpoints.js), [migration](../server/src/db/migrations/001_create_endpoints.sql), [CRUD tests](../server/test/endpoints.test.js), and [migration tests](../server/test/migrations.test.js).
- **Verification** — `npm.cmd --prefix server test` passed all 18 tests. Startup smoke testing with in-memory SQLite returned POST 201, GET 200, and DELETE 204, and the process exited with code 0.

## December 15, 2026 · Endpoint Registry security fixes

- **Outcome** — Added direct Host validation before routing and rejected the `localhost.localdomain` alias in the shared hostname policy.
- **Verification** — The complete suite passed all 20 tests. The new checks cover accepted local authorities, malformed and duplicate Host headers, no registry writes on rejection, and alias rejection during configuration, creation, and URL updates.

## December 15, 2026 · Backend foundation

- **Request** — Implement the approved local backend with separate liveness and SQLite readiness routes, isolated tests, and PowerShell instructions.
- **Outcome** — Created the ES module package and lockfile, validated configuration, SQLite startup, Express app, shutdown handler, and tests.
- **Artifacts** — [Backend package](../server/package.json), [startup](../server/src/index.js), [routes](../server/src/http/app.js), and [test suite](../server/test/health.test.js).
- **Verification** — `npm.cmd --prefix server test` passed all five tests with loopback access after the sandbox denied three HTTP connections. A separate PowerShell smoke check returned HTTP 200 from both routes and confirmed creation of a temporary SQLite file in a new directory.

## December 15, 2026 · Backend review fixes

- **Request** — Bound graceful shutdown, protect the local database directory, and log sanitized readiness transitions.
- **Outcome** — Added a five-second HTTP grace period, a directory ignore rule, and transition-only logging. The client-facing readiness response remains generic.
- **Verification** — `npm.cmd --prefix server test` passed six tests. PowerShell returned HTTP 200 for both routes, and Ctrl+C printed the shutdown confirmation after SQLite closed. A separate local check held a partial HTTP request open and emitted repeated shutdown events in the child process. The connection closed after 5,018 ms and the child exited with code 0.

## December 11, 2026 · Documentation foundation

- **Request** — Create the project documentation, evidence templates, and local configuration foundation from the approved plan.
- **Outcome** — Established the product scope, architecture, decisions, repository instructions, development log, and evidence templates.
- **Artifacts** — [README](../README.md), [architecture](../docs/ARCHITECTURE.md), and [development log](../docs/DEVELOPMENT_LOG.md).
- **Verification scope** — Documentation and repository checks only. Runtime testing is pending.

## Template for each significant activity

| Field | Entry |
|---|---|
| Date and objective | |
| Sanitized prompt or summary | |
| Codex actions and outcome | |
| Human direction or review | |
| Files, commit, or chat reference | |
| Verification command or manual check | |
| Observed result and evidence link | |
| Open issues | |

Save future screenshots under `evidence/screenshots/` and check them for credentials and private data before adding them to Git.
