import { setTimeout as sleepFor } from 'node:timers/promises';
import { z } from 'zod';
import { getDatabaseIdentity } from '../db/database.js';
import { completeReservation, inspectReservation } from '../db/monitoring.js';
import { evaluateDemoObservation, getDemoObservation } from './demo.js';
import { acquireExecution } from './ownership.js';
import { evaluateResponse } from './evaluate.js';
import { createExternalTransport } from './external.js';

const scenarios = ['healthy', 'http-500', 'slow', 'contract-drift'];
const runnerPolicy = z.strictObject({
  deadlineMs: z.number().int().min(1).max(10000),
  intervalMs: z.number().int().min(1).max(86400000),
  persistenceAttempts: z.number().int().min(1).max(5),
  backoffMs: z.number().int().min(0).max(250),
});

function isRetryable(error) {
  // Node SQLite exposes extended result codes. The low byte is the primary code.
  return error?.code === 'ERR_SQLITE_ERROR' && Number.isInteger(error.errcode)
    && [5, 6, 10].includes(error.errcode & 255); // BUSY, LOCKED, IOERR
}

async function executeAdapter(adapter, scenario, signal, deadlineMs, monotonicNow, onTask) {
  if (signal?.aborted) return { kind: 'cancelled', elapsedMs: null };
  const controller = new AbortController();
  let timer;
  let settleStop;
  const stopped = new Promise((resolve) => { settleStop = resolve; });
  const stop = (kind) => {
    settleStop({ kind });
    controller.abort();
  };
  const onAbort = () => stop('cancelled');
  const start = monotonicNow();
  signal?.addEventListener('abort', onAbort, { once: true });
  timer = setTimeout(() => stop('timeout'), deadlineMs);

  try {
    const task = Promise.resolve().then(async () => {
      if (controller.signal.aborted) return { kind: 'cancelled' };
      return { kind: 'observation', observation: await adapter(scenario, { signal: controller.signal }) };
    }).catch(
      () => ({ kind: 'adapter_error' }),
    );
    // Ownership only needs settlement, so the retained task does not retain the response payload.
    onTask(task.then(() => undefined));
    const result = await Promise.race([stopped, task]);
    const elapsed = monotonicNow() - start;
    const elapsedMs = Number.isFinite(elapsed) && elapsed >= 0 ? elapsed : null;
    if (signal?.aborted) return { kind: 'cancelled', elapsedMs };
    if (result.kind === 'timeout' || (elapsedMs !== null && elapsedMs >= deadlineMs)) {
      controller.abort();
      return { kind: 'timeout', elapsedMs };
    }
    return { ...result, elapsedMs };
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', onAbort);
  }
}

function evaluateExecution({ kind, observation, elapsedMs }, external, endpoint) {
  if (kind === 'timeout') {
    return { elapsedMs, httpStatus: null, outcome: 'fail', diagnostics: [{ code: 'TIMEOUT' }] };
  }
  if (kind === 'cancelled') {
    return { elapsedMs, httpStatus: null, outcome: 'cancelled', diagnostics: [] };
  }
  if (external && observation?.kind === 'failure') {
    return { elapsedMs, httpStatus: null, outcome: observation.outcome, diagnostics: observation.diagnostics };
  }
  const status = observation?.status;
  const httpStatus = Number.isInteger(status) && status >= 100 && status <= 599 ? status : null;
  const evaluation = elapsedMs === null
    ? { outcome: 'evaluation_error', diagnostics: [{ code: 'INVALID_ELAPSED_TIME' }] }
    : external
      ? evaluateResponse(endpoint, { ...observation, elapsedMs })
      : evaluateDemoObservation(observation ?? undefined);
  return { elapsedMs, httpStatus, ...evaluation };
}

export function createMonitoringRunner(db, {
  adapter = getDemoObservation,
  allowedHosts,
  externalAdapter = allowedHosts === undefined ? undefined : createExternalTransport({ allowedHosts }),
  monotonicNow = () => performance.now(),
  wallNow = Date.now,
  persist = completeReservation,
  sleep = sleepFor,
  deadlineMs = 10000,
  intervalMs = 60000,
  persistenceAttempts = 3,
  backoffMs = 50,
} = {}) {
  runnerPolicy.parse({ deadlineMs, intervalMs, persistenceAttempts, backoffMs });
  const databaseIdentity = getDatabaseIdentity(db);

  return async function runClaim(reservation, { signal, onAcquired, onSettled, databaseGate, invocation } = {}) {
    const access = (operation) => databaseGate ? databaseGate.run(operation) : operation();
    let inspected;
    try {
      const { runId, source, monitorId, monitorRevision, checkSequence, ownerToken, processToken } = reservation ?? {};
      inspected = access(() => inspectReservation(db, {
        runId, source, monitorId, monitorRevision, checkSequence, ownerToken, processToken,
      }, { includeEndpoint: Boolean(externalAdapter) }));
    } catch (error) {
      return { status: error instanceof z.ZodError ? 'invalid_claim' : 'persistence_failure' };
    }
    if (inspected.status !== 'active') return inspected;
    const { claim } = inspected;
    const external = claim.source === 'external';
    if (external && !externalAdapter) return { status: 'unsupported_source' };

    const release = acquireExecution(databaseIdentity, claim, onAcquired, invocation);
    if (!release) return { status: 'in_flight' };
    let adapterTask;

    async function executeClaim() {
      let request;
      try {
        const started = wallNow();
        const scenario = scenarios[(claim.checkSequence - 1) % scenarios.length];
        const execution = external && !inspected.endpoint
          ? { kind: 'observation', observation: { kind: 'failure', outcome: 'superseded', diagnostics: [] }, elapsedMs: null }
          : await executeAdapter(external ? externalAdapter : adapter, external ? inspected.endpoint : scenario,
            signal, deadlineMs, monotonicNow, (task) => { adapterTask = task; });
        if (execution.kind === 'adapter_error') return { status: 'adapter_error' };

        // Clamp wall-clock rollback independently of the monotonic elapsed measurement.
        const completed = Math.max(started, wallNow());
        const evidence = {
          startedAt: new Date(started).toISOString(),
          completedAt: new Date(completed).toISOString(),
          ...evaluateExecution(execution, external, inspected.endpoint),
        };
        request = { claim, evidence, finalizedAt: evidence.completedAt, intervalMs };
      } catch {
        return { status: 'adapter_error' };
      }

      try {
        for (let attempt = 1; attempt <= persistenceAttempts; attempt++) {
          try {
            // Gated work must finish synchronously within admission.
            if (databaseGate) return databaseGate.run(() => completeReservation(db, request));
            return await persist(db, request);
          } catch (error) {
            if (databaseGate?.isFenced) return { status: 'persistence_failure' };
            if (error instanceof z.ZodError) return { status: 'invalid_evidence' };
            if (!isRetryable(error) || attempt === persistenceAttempts) {
              // A non-retryable or exhausted call can still have committed before throwing.
              const history = access(() => inspectReservation(db, claim));
              return { status: history.status === 'already_completed' ? history.status : 'persistence_failure' };
            }
            await sleep(backoffMs * attempt);
          }
        }
      } catch {
        return { status: 'persistence_failure' };
      }
    }

    let result;
    try {
      result = await executeClaim();
      return result;
    } finally {
      const notify = () => {
        const settlement = release(result?.status);
        if (!settlement || !onSettled) return;
        try {
          // Observer failures do not alter the observation or escape from late settlement.
          void Promise.resolve(onSettled(settlement)).catch(() => {});
        } catch {
          // A synchronous observer may throw as well.
        }
      };
      if (adapterTask) void adapterTask.then(notify);
      else notify();
    }
  };
}
