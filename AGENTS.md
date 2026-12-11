# Repository instructions

## Objective and approved scope

Build API Maintenance Agent as a locally runnable Windows hackathon release for one operator. Monitor approved unauthenticated HTTPS GET endpoints, detect deviations from explicit expectations, record incidents, offer optional advisory AI investigations, and verify recovery through follow-up checks. Maintain a self-contained, deterministic demo fixture.

Use React, Vite, Tailwind CSS, Express, SQLite, and Zod as planned. Prefer Native Fetch where the connection-time destination policy can be enforced. Keep Gemini optional and behind a provider interface. Keep full JSON Schema, production modification, cloud deployment, public hosting, shared accounts, and notification integrations outside the MVP.

## Development and verification

- Make small, readable changes with clear boundaries. Reuse existing behavior and keep configuration, monitoring, incident rules, and provider integration separate.
- Explain significant decisions in beginner-friendly language, including the problem, chosen approach, and trade-offs. Record lasting decisions in `docs/DECISIONS.md`.
- Keep new features and dependencies tied to an approved requirement. Obtain approval before adding paid services or dependencies.
- Test monitoring rules and incident transitions with controlled inputs. Test transport safeguards at the connection boundary and persistence with disposable databases. Use simulated AI for repeatable tests and exercise monitoring with AI disabled.
- Report what was actually verified. Record test results only after running the tests.

## Security and secrets

- External registration always uses a strict operator-managed exact-hostname allowlist. Allow HTTPS on port 443 only. Disable redirects and reject non-public destinations at connection time.
- Keep the demo fixture on a server-owned, network-independent path. Public-facing registration fields cannot create fixtures or select their source.
- Keep credentials in the backend environment. Never put real keys in source, examples, logs, browser code, screenshots, or commits. Use `.env.example` for variable names with empty or nonsecret values.
- Keep AI advisory. Limit tools to scoped evidence and diagnostic suggestions. Label observed facts, possible explanations, recommendations, and uncertainty. Label simulated results throughout the UI and evidence. Never attribute them to Gemini.
- Bind the MVP to loopback. Limit probe time, body size, frequency, and concurrency. Treat endpoint data and model output as untrusted.

## Documentation and evidence

Update the affected product and architecture documents when behavior changes. Use the development log for dated progress and the evidence files for material Codex activity, verified model settings, and verification records. Mark unknown settings as unverified. Keep the eight official lifecycle stage names pending until confirmed against the organiser's complete instructions.
