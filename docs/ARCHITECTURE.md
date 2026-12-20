# Architecture

## Backend foundation

The startup module validates settings, opens a configurable SQLite file, and binds the Express app to loopback. App creation is separate, so tests can supply a disposable SQLite connection and choose a temporary port. `GET /api/health` confirms that Express can answer without querying the database. `GET /api/ready` reads the SQLite schema and returns a generic HTTP 503 if the read fails. Startup stops if the database cannot be opened and queried.

Readiness logs one sanitized local message when SQLite becomes unavailable and another after a successful check confirms recovery. The application lifecycle owns SQLite, the loopback listener and the scheduler. It migrates before listening, prepares the scheduler before accepting requests, and starts monitoring before enabling HTTP admission. Startup failures clean up resources already constructed.

HTTP handlers and the scheduler have separate synchronous database admission gates under one lifecycle owner. Graceful stopping closes the listener and stops scheduler polling immediately, while admitted requests and monitoring executions can finish. The scheduler may finish before HTTP drains, so each gate fences independently. The lifecycle closes SQLite once both paths are finished and both gates are quiescent.

The first SIGINT or SIGTERM starts one graceful shutdown with a five-second deadline. The next signal or the deadline escalates the same completion promise, fences both gates before cancelling monitoring and destroying remaining HTTP connections, and waits for admitted database operations to return. An adapter that ignores cancellation may remain unsettled, but its late result cannot touch SQLite. The command-line entry point exits after forced cleanup. Synchronous operations must return before the event loop can service the deadline. Lifecycle failures preserve the primary error internally and report cleanup failures using fixed diagnostic codes.

## Endpoint registry

Startup applies ordered SQL migrations before listening. Migration 001 creates the strict `endpoints` table. SQLite commits its DDL and `PRAGMA user_version` update together. Version 1 needs no schema changes on restart. A conflict rolls back and prevents startup.

The Express registry router validates write bodies with Zod and checks destinations against the operator's `ENDPOINT_ALLOWED_HOSTS`. The SQL module maps rows to validated API objects. IDs are UUIDs, timestamps are UTC text, and JSON field rules are stored as JSON arrays. An atomic conditional insert enforces the ten-record limit even for overlapping create requests. Registry fields describe configuration only.

## Response evaluation and offline fixtures

The response evaluator compares a completed response with validated endpoint expectations. It checks HTTP status, elapsed time, and JSON rules. JSON is parsed only when rules are present. Paths traverse own properties of JSON objects, and expected scalar values use exact equality. Diagnostics contain fixed codes and zero-based rule indexes. With the registry's ten-rule limit, one evaluation emits at most twelve diagnostics.

Elapsed time must be a finite, nonnegative number. With JSON rules configured, the adapter must supply body text as a string and represent an empty body with an empty string. Invalid adapter input produces `evaluation_error`. Future monitoring state handling must treat it as a gap in evidence, break any consecutive streak, and leave the last established endpoint health state in place.

The offline demo adapter supplies four fixed responses to the same evaluator and labels the result `source: demo`. The slow scenario supplies a simulated elapsed time. The adapter has no HTTP routes, network access, or model invocation. The external transport enforces the approved 1 MiB streaming cap before supplying body text to the evaluator.

## Monitoring persistence

Migration 002 adds an internal revision, due time, health state, and consecutive success and failure counts to registry rows. Existing enabled endpoints are due immediately when monitoring starts. Disabled endpoints have no due time. URL, check expectation, and enabled-state changes advance the revision and reset the state and streaks. Renames preserve them. Registry request and response shapes are unchanged.

The `check_runs` table stores completed results and display-name snapshots. History keeps endpoint IDs after registry deletion. One transaction saves each run and applies it only to a matching, enabled external revision. Superseded results and demo rows never change registry health. An `evaluation_error` breaks both streaks and preserves the last established state. Query limits default to 25 results and allow up to 100. Pruning accepts a cutoff and a bounded batch size. The scheduler will own due-time advancement and routine retention.

The runner must reserve a unique, increasing `checkSequence` per endpoint revision **at dispatch**, retain that sequence for retries of the same check, and resume above previously reserved sequences after a restart. The endpoint stores the highest applied sequence and resets it when the revision changes. Only strictly higher sequences can affect state. Older or equal sequences with distinct run IDs remain in history without affecting state. A duplicate run ID rolls back the append. Sequence order is independent of wall-clock time and completion time. This policy keeps late evidence for inspection and does not replay it into current streaks. Sequence reservation and restart handling belong to the future scheduler.

Persistence validates evidence before opening a write transaction. A pass requires HTTP status, a finite nonnegative elapsed time, and no failure diagnostics. A transport failure can omit HTTP status when it supplies one recognized transport diagnostic. Internal evaluator codes belong to `evaluation_error`.

The runner must snapshot the display name only from the trusted registry record or fixed demo configuration. Response bodies, headers, URLs, exception messages, and AI output must never supply this field.

## Durable monitoring claims

Migration 003 adds the last reserved sequence alongside the last applied sequence, plus a persistent demo schedule and active reservations. The demo uses a fixed server-owned ID and has no registry row. Its claim identity includes the demo source. Registered endpoints are considered for claims only when the internal caller explicitly opts in.

The claim store locks writes with `BEGIN IMMEDIATE` before checking capacity, selecting due monitors, and allocating sequences. It commits at most three active claims across both sources. Each reservation holds its monitor across revisions. A release requires the original run ID, owner token, and process token. Recovery releases only expired claims from other process tokens. It can defer a matching enabled monitor by five seconds without advancing history, health, or streaks. A committed sequence remains spent after release or recovery.

Inserting history can also consume a sequence. For a matching enabled endpoint or the current demo fixture, a history insert raises the reserved counter only if its sequence is higher. SQLite applies that change in the same transaction as the insert and any eligible health update. Older revisions and rejected inserts cannot advance the counter. The applied sequence remains the separate marker for observations that affected health.

A history insert must match an active reservation's run ID when source, monitor ID, revision, and sequence match that reservation. A reserved run ID also cannot be used for a different tuple. SQLite rejects either conflict before inserting history. Startup requires the reservation identity guard and both synchronization triggers. The [database compatibility policy](../README.md#database-compatibility) covers earlier drafts of migration 003.

Completion validates evidence before opening a write transaction. Inside the transaction it verifies the reservation, including owner and process tokens, and builds the history identity and name from the stored claim. It commits history, any eligible health and streak update, the next due time, and the claim release together. The next due time uses the supplied finalization time plus the check interval. Superseded, disabled, deleted, and older external results remain historical and leave the current schedule untouched. Demo completion updates only the matching demo schedule.

Standalone appends reject a match on either the active run ID or the reserved source, monitor, revision, and sequence. Only `completeReservation()` can write a reserved observation through the application database API. The shared writer is private to the persistence module, and its savepoint rolls back history and health changes together if the write fails.

Once the original claim is gone, an exact matching history identity can acknowledge a completed write without changing state or releasing another claim. History keeps no ownership tokens, so this acknowledgement reports only that the observation exists. A stale callback with no matching history receives a stale-claim result.

The lease is 30 seconds and assumes one scheduler process per database.

## Monitoring runner

`createMonitoringRunner(db, options)` returns a function that accepts a reserved claim and an optional abort signal. It checks the stored ownership before executing and uses `completeReservation()` to verify it again when writing. External execution loads the matching enabled registry revision from SQLite. Caller-supplied endpoint snapshots cannot choose the destination. A superseded claim records historical evidence without probing. The stored demo dispatch sequence rotates through healthy, HTTP 500, slow, and contract drift. History records measured monotonic duration and UTC timestamps. The demo evaluator uses simulated latency and the external evaluator uses measured latency.

The adapter deadline defaults to 10 seconds. A timeout requests abort and records bounded `TIMEOUT` evidence. An abort records cancellation. A rejected adapter yields a sanitized internal failure and leaves the reservation for recovery. An adapter that ignores cancellation retains its local slot until it settles, and any late result is discarded. JavaScript timers cannot interrupt synchronous work.

The local ownership registry uses the database file's device and file ID plus the monitor source and ID. Connections opened through `openDatabase()` share the registry across aliases to the same file. Each private `:memory:` database has its own identity. The runner supports ordinary database paths with a stable file ID and private in-memory databases. Keep the database file in place while its connections are open. The registry removes a database's entry when its last adapter and persistence operation settle.

The runner retries transient SQLite busy, locked, and I/O failures using the same completed observation and claim. It defaults to three attempts with 50 ms and 100 ms delays. A lost acknowledgement can resolve against retained history. Exhaustion leaves an uncommitted claim available for recovery.

The runner result reports the observation outcome. The optional internal settlement callback fires once after database work finishes and the adapter settles. The runner releases the exact execution before notifying, and supplies an opaque receipt bound to the verified database, reservation and execution. A timeout can persist while the adapter still owns its execution slot.

A lifecycle caller can supply a synchronous database access gate to cover inspection, completion retries and history lookups. Fencing prevents further admission, including after a retry wait. The gate reports when admitted database operations have returned, independently of adapter settlement. Exact failed-claim recovery uses the settlement receipt and the expired lease to release the matching reservation and defer its monitor in one transaction. Recovery preserves monitoring evidence and health state.

Gated runs invoke the synchronous completion transaction directly within admission. Injectable persistence, including asynchronous hooks, is available to standalone runner calls.

### Scheduler engine

`createMonitoringScheduler(db, options)` runs independently of server startup. Standalone schedulers default to demo-only operation. The application lifecycle enables external claims with its configured allowlist. It polls immediately, uses one recursive timer with a one-second normal delay and bounded five-second error backoff. Missed intervals coalesce into one overdue check. Scheduler instances share a process token by default, and the ownership registry enforces three active executions per database across connections and scheduler instances. The claim query excludes active local monitor identities so an unsettled adapter cannot consume another sequence or block unrelated due monitors.

The engine joins the runner result with the exact acquisition and verified settlement receipt. Timeout and cancellation keep the execution slot until the adapter and database work finish. Current-process failure recovery waits for a matching eligible receipt and expired lease. A preflight failure without acquisition can retry the original reservation on a later poll.

The scheduler moves from Created to Running, then Draining or Forcing, and finally Stopped. Graceful stopping cancels polling and waits for results, actual settlements, and database quiescence. Forced stopping escalates the same lifecycle promise, fences the gate before signalling cancellation, and waits for the active poll and admitted SQLite operations. Outstanding adapters retain ownership until their eventual settlement. The application lifecycle starts and stops the scheduler and owns SQLite closure.

## Planned components and data flow

The React dashboard uses Vite for development and builds, with Tailwind for styling. It calls an Express API in a single local Node.js process. Express validates incoming configuration with Zod. A scheduler hands due monitors to the same runner used for manual and verification checks. The runner selects the server-assigned probe source, evaluates the result, and persists the check and incident update together in SQLite. The browser reads health and history from Express. The scheduler continues while the backend is running.

```mermaid
flowchart LR
    UI["Dashboard"] --> API["Express API"]
    API --> RUN["Scheduler and runner"]
    RUN --> EXT["External HTTPS transport"]
    RUN --> FIX["Built-in fixture"]
    EXT --> RULES["Contract and incident rules"]
    FIX --> RULES
    RULES --> DB[("SQLite")]
    API --> DB
    API --> INV["Investigation service"]
    INV --> TOOLS["Restricted evidence tools"]
    TOOLS --> DB
    INV --> AI["Optional provider"]
```

## Probe sources and checks

- **External.** Registration stores configuration offline. At execution, HTTPS GET on port 443 requires the same exact normalized hostname allowlist and safe URL parser. All returned IPv4 and IPv6 addresses are validated. A denied answer rejects the entire lookup. The HTTPS client connects to a selected validated IP literal with a dedicated direct agent, preserving the original hostname for SNI, certificate verification and the HTTP Host header. The request does not follow redirects.
- **Demo.** The server-owned fixture has no URL. Its fixed healthy, HTTP error, slow, and invalid-contract scenarios run in-process without network requests. External registration and edit inputs cannot select fixture mode.
- **Evaluation.** Bound duration, response size, concurrency, and manual reruns. Evaluate expected HTTP status and latency. For configured JSON rules, parse a bounded response and require each field path to exist and match its type. Use property segments for nested object fields. Supported types are string, number, boolean, object, array, and null. Optionally compare exact scalar values without coercion, including false, zero, and null. Record precise failure categories without storing raw bodies.
- **Scheduling.** Allow one in-flight run per monitor. Resume from persisted schedules after restarting and skip missed intervals. Keep health and last check time visible so the operator can identify stale observations.

### External transport boundaries

The IP policy excludes special-purpose IPv4 and IPv6 ranges and accepts currently allocated IPv6 global unicast prefixes. The conservative lists follow the [IPv4 special-purpose registry](https://www.iana.org/assignments/iana-ipv4-special-registry), [IPv6 special-purpose registry](https://www.iana.org/assignments/iana-ipv6-special-registry) and [IPv6 allocation registry](https://www.iana.org/assignments/ipv6-unicast-address-assignments). Address classification cannot establish how every operator network routes public ranges.

Connection establishment, including TLS, has a five-second deadline. The total deadline is ten seconds, including DNS and response streaming. The transport requests identity encoding and rejects unexpected encodings and invalid UTF-8 when JSON is required. It counts streamed bytes, caps them at 1 MiB and retains bounded body text only for JSON checks. Requests have no shared connection pool, and cancellation destroys the active request and its dedicated agent. The system DNS resolver may finish after cancellation, but its late result cannot create a socket.

HTTP status, latency and JSON use the deterministic evaluator. Connection, DNS, TLS and timeout failures describe observed reachability failures. Policy denial, oversized or unusable responses are evidence gaps and preserve established health. Unexpected internal execution failures leave the reservation for recovery. No response body, raw exception, header or resolved IP is persisted. Local HTTPS integration tests inject a loopback connection after asserting the selected public IP and TLS hostname; they do not grant the production transport a local-network exception.

## Storage and incident lifecycle

| Record | What it stores |
|---|---|
| Endpoint | Source, URL or server-owned fixture ID, expectations, configuration version, schedule, and pause state |
| Check run | Endpoint, configuration version, trigger, time, duration, status when available, outcome, and sanitized reason |
| Incident | Endpoint, configuration version, lifecycle state, timestamps, and durable opening and recovery evidence |
| Investigation | Incident, provider, attempt status, evidence references, and validated findings and suggestions |

An endpoint has many check runs and incidents. Each incident can have many future investigation attempts. Migration 004 adds a STRICT `incidents` table, a unique partial index enforcing one open incident per endpoint, and a nullable `check_runs.incident_id` reference. Endpoint identity and name are historical snapshots. There is no cascading endpoint foreign key. The triggering and recovery check IDs reference persisted evidence, and routine pruning excludes linked checks. The linked history can grow during long incidents; API access is paginated. Existing version-3 history remains intact and incidents are not reconstructed retrospectively. An already failing endpoint can open an incident on its next eligible failing observation.

The existing monitoring update determines health and streaks. Only state-applied external observations enter incident processing, within the same savepoint and outer completion transaction as history, due-time advancement and reservation release. A qualifying failure when health is failing creates the episode if none exists, retaining the immediately preceding applied failure if available. Subsequent eligible checks attach to the same incident. The confirming successful check resolves it when the existing health rules establish healthy state. Duplicate completion acknowledges the retained observation without reopening or resolving again. Demo, stale and superseded observations cannot change incidents.

| Check outcome | Interpretation and effect |
|---|---|
| Pass | The endpoint met all configured expectations. Two consecutive passes under the current resumed or unchanged configuration recover an open incident. |
| Endpoint failure | An allowed probe observed a failed expectation, timeout, DNS failure, or connection error. Two consecutive qualifying failures open an incident. |
| Monitoring policy denial | A security rule blocked the probe. Show the policy issue, break the streak, and leave an open incident open. |
| Evaluation error or cancellation | An unusable or cancelled observation breaks the streak and preserves the open incident. |
| Scheduler failure | Dispatch, execution or persistence failures without observations leave health and incident state unchanged. |

A pass resets a failure streak and a failure resets a recovery streak. Pausing and resuming reset streaks and increment the monitor revision, but leave existing incidents open. Changing the monitored URL, method or expectations atomically supersedes an open incident through a SQLite trigger and restarts evaluation under the new configuration. Supersession records a closure time with no recovery check. Renaming alone has no lifecycle effect. Deleting an endpoint preserves its episode and linked history, including an open incident that can no longer recover automatically. Recovery records observed behavior; its cause remains a separate question.

The local HTTP API exposes incident summaries at `GET /api/incidents` and `GET /api/incidents/:id`, and chronological linked observations at `GET /api/incidents/:id/history`. Reads use the existing HTTP database gate and Host protection. List filters are status and endpoint ID, and list/history use bounded offset pagination (25 default, 100 maximum). Responses contain sanitized check metadata and bounded diagnostics. No incident mutation routes or provider calls are introduced.

## AI investigation

The investigation service is bound to a specific incident and its endpoint. A backend dispatcher validates each call and applies a small call and output budget.

| Tool | Input | Output and responsibility |
|---|---|---|
| `get_incident_details` | Incident ID matching the current investigation | State, expectations, timestamps, and sanitized opening and recovery evidence with check IDs. Establish the scope and observed symptoms. |
| `get_endpoint_history` | Optional result limit, default 10 and capped at 25. The server supplies the endpoint from the incident. | Recent outcome summaries, configuration versions, durations, statuses, reason codes, and check IDs. Show patterns in recorded observations. |
| `generate_diagnostic_tests` | Supported symptom category and evidence check IDs available in the current investigation | A bounded list of suggested manual checks from a backend catalog, with their purpose, expected observation, and evidence references. Test execution stays with the operator. |

Render investigations in four distinct sections **Observed facts**, **Possible explanations**, **Recommendations**, and **Uncertainty**. Facts cite recorded check IDs. Explanations remain hypotheses. Recommendations are actions for human review. Uncertainty describes missing evidence and the limits of the investigation. Validate responses with Zod and ensure cited IDs belong to the supplied evidence.

Give the model no database connection, shell, arbitrary fetch tool, or production write capability. Use only sanitized metadata in provider requests. Display simulated output with a persistent `Simulated AI` label and record its provider as simulated. Record a Gemini invocation only when an actual Gemini request was made. Missing keys, quota limits, and invalid AI output do not affect scheduling, incident creation, or recovery.

## Local boundary

Bind the MVP to loopback. Load Gemini credentials on the server from its environment. Exclude secrets and raw bodies from logs and evidence. Use the locally runnable release as the delivery target.

The API checks the direct HTTP Host header before routing. It accepts one header naming the actual loopback address or `localhost` at the listener's port. Port omission is allowed only on port 80. Forwarded host headers have no effect. The separate endpoint destination policy rejects `localhost.localdomain` and its trailing-dot form after normalization.
