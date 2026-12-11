# Product scope

## Problem and audience

An API can fail outright, slow down, or return a successful status with unusable data. Solo developers and small-team maintainers need a short path from noticing a problem to finding evidence and verifying recovery. The first release serves one local operator monitoring endpoints they own or have permission to monitor.

## User journey

1. Register an approved external HTTPS endpoint and define the expected status, response time, and optional JSON field rules. In demo mode, use the built-in monitor.
2. Run a check or wait for the scheduler. Review current health and recent check outcomes.
3. Inspect the incident opened by repeated failures. Request an optional investigation and review its facts, possible explanations, recommendations, and uncertainty.
4. Decide whether to follow a recommendation and apply any fix outside the platform.
5. Request a verification check or wait for the scheduler. Review the evidence used to mark the incident recovered.

## MVP features

- Register, edit, pause, and resume unauthenticated HTTPS GET monitors using strictly allowlisted external hostnames.
- Run scheduled and on-demand checks and show health, recent results, and incident evidence.
- Check expected status and latency, with an optional list of JSON field expectations covering existence, type, and an optional scalar value.
- Track incidents and verify recovery with consecutive qualifying checks.
- Offer an optional advisory investigation using Gemini or a clearly labelled simulated provider.
- Run a deterministic fixture without external network access from a local release.

## Scope exclusions

Full JSON Schema, private or authenticated endpoint probes, notification integrations, shared accounts, public hosting, cloud deployment, and automated remediation are outside the MVP.

## Expected outcomes

The operator can tell what the probe observed, inspect possible next steps, and see whether the endpoint recovered under the same expectations. The complete detection and verification workflow remains available when AI is disabled.
