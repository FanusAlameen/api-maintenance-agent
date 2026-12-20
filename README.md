# API Maintenance Agent

API Maintenance Agent is a solo project for the GeeksforGeeks × OpenAI Build with Codex hackathon. It is designed to monitor approved APIs, show evidence of failures, suggest diagnostic steps, and verify recovery through repeat checks.

**Current status.** The local backend serves liveness and readiness checks, stores endpoint configurations in SQLite, automatically schedules the offline demo and enabled external endpoints, and records and exposes incidents for registered endpoints. The interactive demo workflow is planned.

## Run the backend on Windows

Use PowerShell and Node.js 24.15.0 or later in the 24.x line. Run these commands from the repository root.

```powershell
node --version
npm.cmd --prefix server ci
npm.cmd --prefix server start
```

The default address is `http://127.0.0.1:3000`. Stop the foreground server with Ctrl+C. The backend stops accepting requests and scheduling checks, and gives active HTTP and monitoring work up to five seconds to finish. A second signal or the deadline fences database access, cancels monitoring, and closes remaining connections before SQLite closes.

Use the bound loopback address or `localhost` with the backend's listener port. For IPv6 loopback, use brackets as in `http://[::1]:3000`. The port can be omitted only on port 80.

Settings can come from the optional root `.env` file or the shell environment. Shell values take precedence. `HOST` accepts `127.0.0.1` or `::1`. `PORT` defaults to `3000`. `DATABASE_PATH` defaults to `server/data/agent.sqlite`, with parent directories created on startup. Git ignores the entire `server/data/` directory. Provide an absolute path to store the database elsewhere, or use a path relative to `server/`. Use a `.sqlite` filename for custom paths elsewhere inside the repository to match the Git ignore rules.

### Database compatibility

- **Fresh database.** Startup applies migrations 001 through 004 and installs the reservation, sequence and incident triggers.
- **Complete version 3.** Migration 004 adds incidents and associates future observations without rewriting existing history. Startup preserves all existing records.
- **Version 2.** Startup upgrades the existing database in a transaction. It preserves endpoint records and history and backfills the reserved sequence counters.
- **Earlier draft version 3, disposable data.** Startup refuses an incomplete schema. Stop the backend and point `DATABASE_PATH` to a fresh file, such as `data/agent-stage3.sqlite`. Use this option after confirming the old file contains nothing you need. The old file can remain in place.
- **Earlier draft version 3, data to preserve.** Stop the backend and retain a consistent SQLite backup, including any uncheckpointed WAL data. Keep that database offline until a separately versioned, transactional, tested repair is available. The repair must install the missing triggers, preserve history and active reservations, and set each current counter to at least the maximum of its existing reserved counter, applicable applied counter, active reservation sequence, and matching retained history. This release has no automatic draft repair. Keep `user_version` intact.

## PowerShell smoke test

With the server running, open another PowerShell terminal and run the following. Adjust the address if you changed the host or port.

```powershell
Invoke-RestMethod http://127.0.0.1:3000/api/health
Invoke-RestMethod http://127.0.0.1:3000/api/ready
```

Expect HTTP 200 and `status = ok` from liveness. Expect HTTP 200 and `status = ready` from readiness. If an already running backend cannot read SQLite, readiness returns HTTP 503 with `status = unavailable`. Startup stops before listening if it cannot open and read the database.

Run the automated suite from the repository root with `npm.cmd --prefix server test`. The suite uses in-memory or disposable SQLite databases and temporary loopback ports.

## Endpoint registry

Set `ENDPOINT_ALLOWED_HOSTS` in the root `.env` or in the PowerShell session that starts the backend. Use comma-separated exact hostnames. An empty list blocks registration. Restart the backend to apply configuration changes.

```powershell
$env:ENDPOINT_ALLOWED_HOSTS = 'api.example.test'
$env:DATABASE_PATH = ':memory:'
npm.cmd --prefix server start
```

In a second terminal, try all five routes. Registration works with the example hostname even though it does not resolve. Enabled records are subsequently scheduled for monitoring. Remove the in-memory database override from the startup session to persist records on disk.

```powershell
$registry = 'http://127.0.0.1:3000/api/endpoints'
$body = @{
    name = 'Example API'
    url = 'https://api.example.test/status'
    expectedStatus = 200
    maxResponseTimeMs = 750
    jsonExpectations = @(@{ path = @('service', 'ready'); type = 'boolean'; expectedValue = $true })
} | ConvertTo-Json -Depth 6
$endpoint = Invoke-RestMethod $registry -Method Post -ContentType 'application/json' -Body $body
Invoke-RestMethod $registry
Invoke-RestMethod "$registry/$($endpoint.id)"
Invoke-RestMethod "$registry/$($endpoint.id)" -Method Patch -ContentType 'application/json' -Body '{"enabled":false,"jsonExpectations":[]}'
Invoke-WebRequest "$registry/$($endpoint.id)" -Method Delete | Select-Object StatusCode
```

| Route | Success |
|---|---|
| `POST /api/endpoints` | `201`, the endpoint object and its `Location` header |
| `GET /api/endpoints` | `200`, an array including disabled records |
| `GET /api/endpoints/:id` | `200`, the endpoint object |
| `PATCH /api/endpoints/:id` | `200`, the updated object |
| `DELETE /api/endpoints/:id` | `204`, empty body |

The server assigns a UUID and UTC timestamps. The method defaults to `GET`, and records are enabled by default. Duplicate names and URLs are allowed. The registry holds up to ten records, including disabled ones. Supplying `jsonExpectations` in a PATCH replaces the whole list.

Errors return an `error` object with `code` and `message`, plus `fields` where helpful. Common responses are `400` for invalid input or a denied destination, `404` for a missing record, `409` when the registry is full, `413` for a body over 32 KiB, and `415` for unsupported media or encoding.

The URL policy requires HTTPS on port 443 and an exact normalized hostname. It rejects localhost names, IP literals, embedded credentials, query strings, and fragments. Changing a URL or enabling a record rechecks the allowlist. Records whose host is removed remain readable, disableable, and deletable. Registration performs no DNS lookups or outbound requests.

### External monitoring

Set `ENDPOINT_ALLOWED_HOSTS` to the comma-separated hostnames you operate or are authorized to monitor, then restart the backend and register an enabled endpoint on one of those hosts. The example `api.example.test` remains a registration fixture and will produce a DNS failure if left enabled.

Checks repeat at 60-second intervals and share three active execution slots with the offline demo. Each probe validates DNS answers, connects to one validated public address using HTTPS, and verifies the registered hostname. Redirects are evaluated as responses without following their Location. Connection establishment has a five-second deadline and the total probe has a ten-second deadline. Streaming responses are capped at 1 MiB. No response bodies, headers or resolved addresses are stored.

The transport rejects special-purpose IP ranges and unallocated IPv6 prefixes conservatively. Local DNS configuration, network routing and trust-store management remain operator responsibilities. The backend uses the system resolver and configured trusted certificate authorities. The local TLS tests use an intentionally public, test-only certificate and key with an injected loopback connection.

## Incident API

Two consecutive failing checks open an incident for an enabled registered endpoint, including an endpoint whose initial state was unknown. Subsequent qualifying observations are linked to the incident. Two consecutive successful checks resolve it. Changing the monitored contract supersedes an open incident without recording recovery. Disabling or deleting a record preserves historical incidents; re-enabling starts fresh evidence streaks.

| Route | Success |
|---|---|
| `GET /api/incidents` | `200`, page of incident summaries, newest opening first |
| `GET /api/incidents/:id` | `200`, incident summary including triggering and recovery checks |
| `GET /api/incidents/:id/history` | `200`, page of linked checks, chronological completion order |

List filters include `status=open`, `status=resolved`, `status=superseded` and `endpointId=<UUID>`. List and history accept `limit` (default 25, maximum 100) and `offset` (default zero, maximum 1000000). Pages contain `items`, `limit`, `offset` and `hasMore`. An invalid ID or query returns `400 INVALID_INPUT`; a missing incident returns `404 NOT_FOUND`. Incident summaries have `openedAt`, `closedAt` and `resolvedAt` (UTC or null), `monitorRevision`, endpoint identity/name and the bounded `triggeringCheck` and nullable `recoveryCheck` evidence.

```powershell
$incidents = 'http://127.0.0.1:3000/api/incidents'
$page = Invoke-RestMethod "$incidents`?status=open&limit=25"
if ($page.items.Count -gt 0) {
    $id = $page.items[0].id
    Invoke-RestMethod "$incidents/$id"
    Invoke-RestMethod "$incidents/$id/history"
}
```

Routine pruning excludes incident-linked checks, including opening and recovery evidence. The current offline demo remains a separate monitoring source and does not create incidents for registered endpoints. No AI service is involved in the incident lifecycle.

## Planned demonstration

1. Start demo mode and see the built-in endpoint pass its checks.
2. Select a controlled failure and observe an incident after two consecutive failing checks.
3. Inspect the check evidence. Request an investigation from the visibly labelled simulated provider, or use Gemini if it has been configured.
4. Restore the fixture to healthy and observe recovery after two consecutive passing checks.
5. Repeat failure and recovery with AI disabled to demonstrate that monitoring works independently.

Read the [product scope](docs/PRODUCT.md), [architecture](docs/ARCHITECTURE.md), [decision record](docs/DECISIONS.md), and [development log](docs/DEVELOPMENT_LOG.md). Hackathon records live under [evidence](evidence/).
