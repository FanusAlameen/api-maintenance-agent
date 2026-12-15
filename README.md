# API Maintenance Agent

API Maintenance Agent is a solo project for the GeeksforGeeks × OpenAI Build with Codex hackathon. It is designed to monitor approved APIs, show evidence of failures, suggest diagnostic steps, and verify recovery through repeat checks.

**Current status.** The local backend starts an Express server, opens SQLite, and serves liveness and readiness checks. The monitoring and demo workflows are planned.

## Run the backend on Windows

Use PowerShell and Node.js 24.15.0 or later in the 24.x line. Run these commands from the repository root.

```powershell
node --version
npm.cmd --prefix server ci
npm.cmd --prefix server start
```

The default address is `http://127.0.0.1:3000`. Stop the foreground server with Ctrl+C. The backend stops accepting new connections and gives active requests up to five seconds to finish. It then closes any remaining HTTP connections before closing SQLite.

Settings can come from the optional root `.env` file or the shell environment. Shell values take precedence. `HOST` accepts `127.0.0.1` or `::1`. `PORT` defaults to `3000`. `DATABASE_PATH` defaults to `server/data/agent.sqlite`, with parent directories created on startup. Git ignores the entire `server/data/` directory. Provide an absolute path to store the database elsewhere, or use a path relative to `server/`. Use a `.sqlite` filename for custom paths elsewhere inside the repository to match the Git ignore rules.

## PowerShell smoke test

With the server running, open another PowerShell terminal and run the following. Adjust the address if you changed the host or port.

```powershell
Invoke-RestMethod http://127.0.0.1:3000/api/health
Invoke-RestMethod http://127.0.0.1:3000/api/ready
```

Expect HTTP 200 and `status = ok` from liveness. Expect HTTP 200 and `status = ready` from readiness. If an already running backend cannot read SQLite, readiness returns HTTP 503 with `status = unavailable`. Startup stops before listening if it cannot open and read the database.

Run the automated suite from the repository root with `npm.cmd --prefix server test`. The suite uses in-memory or disposable SQLite databases and temporary loopback ports.

## Planned demonstration

1. Start demo mode and see the built-in endpoint pass its checks.
2. Select a controlled failure and observe an incident after two consecutive failing checks.
3. Inspect the check evidence. Request an investigation from the visibly labelled simulated provider, or use Gemini if it has been configured.
4. Restore the fixture to healthy and observe recovery after two consecutive passing checks.
5. Repeat failure and recovery with AI disabled to demonstrate that monitoring works independently.

Read the [product scope](docs/PRODUCT.md), [architecture](docs/ARCHITECTURE.md), [decision record](docs/DECISIONS.md), and [development log](docs/DEVELOPMENT_LOG.md). Hackathon records live under [evidence](evidence/).
