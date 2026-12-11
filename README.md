# API Maintenance Agent

API Maintenance Agent is a solo project for the GeeksforGeeks × OpenAI Build with Codex hackathon. It is designed to monitor approved APIs, show evidence of failures, suggest diagnostic steps, and verify recovery through repeat checks.

**Current status.** The technical plan is approved and the documentation foundation is in place. Application code, dependencies, and runtime tests are pending.

## Proposed local setup

The target environment is Windows with PowerShell, Node.js, npm, and Git. The release will run locally and the demo will work without an external endpoint or AI key. Gemini will be optional and configured through the backend environment.

The commands below are **pending implementation**. The supported Node version, scripts, and environment loading will be verified before release.

```powershell
npm install
Copy-Item .env.example .env
npm run demo
```

## Planned demonstration

1. Start demo mode and see the built-in endpoint pass its checks.
2. Select a controlled failure and observe an incident after two consecutive failing checks.
3. Inspect the check evidence. Request an investigation from the visibly labelled simulated provider, or use Gemini if it has been configured.
4. Restore the fixture to healthy and observe recovery after two consecutive passing checks.
5. Repeat failure and recovery with AI disabled to demonstrate that monitoring works independently.

Read the [product scope](docs/PRODUCT.md), [architecture](docs/ARCHITECTURE.md), [decision record](docs/DECISIONS.md), and [development log](docs/DEVELOPMENT_LOG.md). Hackathon records live under [evidence](evidence/).
