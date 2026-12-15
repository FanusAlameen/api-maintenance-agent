# Development log

## December 15, 2026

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
