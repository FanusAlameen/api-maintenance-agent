# Decision record

These are approved design decisions. The backend foundation, endpoint registry, monitoring and incident lifecycle are implemented. Investigation decisions describe planned work.

| Decision | Reason and trade-off |
|---|---|
| Deliver a locally runnable Windows release | Reduces infrastructure work for a solo project. Monitoring pauses when the backend stops. |
| Use one Express process and SQLite | A file database and in-process scheduler simplify startup. The design assumes one process owns scheduling. |
| Coordinate HTTP and scheduler database admission through one lifecycle | Independent gates allow either component to finish draining first. Forced shutdown fences both gates before cancellation and closes SQLite after admitted database work returns. |
| Use Node.js 24.15 or later in the 24.x line and built-in `node:sqlite` | Windows setup needs no separate SQLite driver. The release-candidate API may change, and synchronous queries should stay short so Express can continue handling requests. |
| Separate process liveness from database readiness | A running HTTP process can respond while its database is unavailable. Independent routes make that distinction visible. |
| Use strict external host allowlisting and a separate in-process fixture | Limits outbound destinations and makes failure and recovery repeatable offline. Separate transport tests must cover real HTTP behavior. |
| Configure exact external hostnames through `ENDPOINT_ALLOWED_HOSTS` | The operator manages the allowlist outside CRUD payloads. Registration validates configuration offline, and the transport checks the allowlist again before connecting. |
| Check incoming HTTP Host against the local listener | Restricts browser access through names that could resolve to loopback. The check uses the actual port so custom local ports work. |
| Store at most ten endpoint records and allow hard deletion in the registry milestone | A conditional insert applies the cap atomically. Hard deletion is simple while no checks or incidents reference an endpoint. |
| Version additive SQLite migrations with `PRAGMA user_version` | A transaction keeps schema changes and the version in sync and preserves existing data on failure. |
| Retain check history after endpoint deletion and condition state updates on revision | A historical endpoint ID preserves completed evidence. Revision checks keep old results from changing current health or streaks. |
| Order state updates by dispatch sequence within each endpoint revision | A persisted marker prevents late completions from overwriting newer evidence. Equal and older sequences remain available in history without affecting streaks. The scheduler must reserve sequences and preserve them across retries. |
| Persist active monitoring claims separately from completed observations | A claim survives restart, consumes one of three shared slots, and keeps its sequence when abandoned. Recovering a claim preserves health and streaks because it supplies no endpoint observation. |
| Complete a claimed observation in one SQLite transaction | History, eligible state, the next due time, and claim release commit together. An exact history match can acknowledge a retry after the original reservation is gone. |
| Retry the completed observation without rerunning the adapter | Reusing the original evidence and run ID keeps retries from creating a second observation. A timed-out adapter retains its local slot until it settles. |
| Share three execution slots per database across scheduler instances | A timeout can release a durable reservation while its adapter still runs. A shared ownership limit counts actual executions until settlement. |
| Use Node HTTPS with a pinned IP literal and original TLS hostname | The socket uses the selected validated address without a second DNS lookup. A direct dedicated agent avoids connection reuse and proxy settings. Native Fetch is unnecessary for this implementation. |
| Start with explicit check rules and bounded JSON field expectations | Rules are easy to explain and test. Rich schema validation and adaptive baselines can wait. |
| Use two consecutive failures to open and two consecutive passes to recover | Reduces reactions to isolated failures. Confirmation takes more than one observation. |
| Version check expectations and update check and incident state together | Keeps policy changes from appearing as recovery and prevents a recorded check from disagreeing with incident state after a partial write. |
| Supersede an incident on contract changes and retain it on pause or deletion | An edited contract changes what counts as success. Supersession records closure without recovery. Pausing resets evidence streaks; deleting preserves the episode for investigation. |
| Retain incident-linked monitoring history and bound API pages | Preserves the opening, recovery and intermediate observations despite routine history pruning. Incident-linked storage grows with the number and duration of episodes. |
| Keep AI optional, advisory, and incident-scoped | Real monitoring remains available with no key. Limited evidence and human review keep the AI's conclusions and authority clear. |
| Label simulated AI and separate findings into four sections | The operator can identify how an investigation was produced and distinguish verified observations from hypotheses, advice, and uncertainty. |

## Details to confirm before implementation or release

- Routine history retention policy. The implemented defaults are a 60-second interval, a ten-second total probe deadline, a five-second connection deadline and a 1 MiB response limit.
- Gemini model selection, free-tier availability, and data handling before sending real incident metadata.
- Official lifecycle stage names and evidence instructions from the organiser.
