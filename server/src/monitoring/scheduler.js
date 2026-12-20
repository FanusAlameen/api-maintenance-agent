import { randomUUID } from 'node:crypto';
import { createDatabaseAccessGate } from '../db/access-gate.js';
import { getDatabaseIdentity } from '../db/database.js';
import { claimDueMonitors, listDueMonitors, recoverExpiredReservations, recoverFailedReservation } from '../db/monitoring-schedule.js';
import { invocationExecutionId, availableExecutionSlots, isMonitorInFlight, matchesSettlement, canRecoverExecution, occupiedMonitors } from './ownership.js';
import { createMonitoringRunner } from './runner.js';

const sharedProcessToken = randomUUID();
const claimFields = ['source', 'monitorId', 'monitorRevision', 'checkSequence', 'runId', 'ownerToken', 'processToken'];
const failureStatuses = new Set(['adapter_error', 'invalid_evidence', 'persistence_failure']);
const unacquiredRetryStatuses = new Set(['in_flight', 'persistence_failure']);

export function createMonitoringScheduler(db, {
  wallNow = Date.now,
  setTimer = setTimeout,
  clearTimer = clearTimeout,
  databaseGate = createDatabaseAccessGate(),
  processToken = sharedProcessToken,
  includeExternal = false,
  allowedHosts = includeExternal ? new Set() : undefined,
  runner = createMonitoringRunner(db, { wallNow, allowedHosts }),
  listDue = listDueMonitors,
  claimDue = claimDueMonitors,
  recoverExpired = recoverExpiredReservations,
  recoverFailed = recoverFailedReservation,
  onDiagnostic = () => {},
} = {}) {
  const databaseIdentity = getDatabaseIdentity(db);
  const active = new Map();
  const pending = new Map();
  const failures = new Map();
  let state = 'Created';
  let timer;
  let polling = false;
  let delay = 1000;
  let lifecycle;
  let waitingForDatabase = false;

  function report(code) {
    if (state === 'Forcing' || state === 'Stopped') return;
    try {
      void Promise.resolve(onDiagnostic({ code })).catch(() => {});
    } catch {
      // Operational observers cannot interfere with scheduler state.
    }
  }

  function checkStopped() {
    if (state !== 'Draining' && state !== 'Forcing') return;
    if (polling || (state === 'Draining' && active.size)) return;
    databaseGate.fence();
    if (!databaseGate.isQuiescent) {
      if (!waitingForDatabase) {
        waitingForDatabase = true;
        void databaseGate.whenQuiescent().then(() => {
          waitingForDatabase = false;
          checkStopped();
        });
      }
      return;
    }
    state = 'Stopped';
    lifecycle.resolve();
  }

  function stopPolling() {
    if (timer) {
      clearTimer(timer.handle);
      timer = undefined;
    }
    pending.clear();
    failures.clear();
  }

  function stop() {
    lifecycle ??= Promise.withResolvers();
    if (state === 'Created' || state === 'Running') {
      state = 'Draining';
      stopPolling();
      checkStopped();
    }
    return lifecycle.promise;
  }

  function forceStop() {
    lifecycle ??= Promise.withResolvers();
    if (state !== 'Forcing' && state !== 'Stopped') {
      state = 'Forcing';
      databaseGate.fence();
      stopPolling();
      for (const record of active.values()) record.controller.abort();
      checkStopped();
    }
    return lifecycle.promise;
  }

  function running() {
    return state === 'Running' && !databaseGate.isFenced;
  }

  function finishDispatch(record) {
    if (!record.result || (record.executionId && !record.settlement)) return;
    if (active.get(record.claim.runId) !== record) return;
    active.delete(record.claim.runId);
    if (running()) {
      if (record.settlement && failureStatuses.has(record.result.status)) {
        failures.set(record.claim.runId, { claim: record.claim, receipt: record.settlement.receipt });
      } else if (!record.executionId && unacquiredRetryStatuses.has(record.result.status)) {
        pending.set(record.claim.runId, record.claim);
      }
    }
    checkStopped();
  }

  function dispatch(claim) {
    const record = { claim, controller: new AbortController(), invocation: Object.freeze({}) };
    active.set(claim.runId, record);
    const isCurrent = () => active.get(claim.runId) === record;
    const matches = (event) => event?.databaseIdentity === databaseIdentity
      && typeof event.executionId === 'string' && event.executionId.length > 0
      && claimFields.every((field) => event[field] === claim[field])
      && invocationExecutionId(record.invocation, databaseIdentity, claim) === event.executionId
      && (!record.executionId || record.executionId === event.executionId);

    function onAcquired(event) {
      if (!isCurrent()) return;
      if (!matches(event)) {
        report('INVALID_ACQUISITION');
        return;
      }
      record.executionId = event.executionId;
    }

    function onSettled(event) {
      if (!isCurrent()) return;
      if (!matches(event) || !matchesSettlement(databaseIdentity, claim, event.receipt, event.executionId)) {
        report('INVALID_SETTLEMENT');
        return;
      }
      record.executionId = event.executionId;
      record.settlement ??= event;
      finishDispatch(record);
    }

    function onResult(result) {
      if (!isCurrent()) return;
      record.executionId ??= invocationExecutionId(record.invocation, databaseIdentity, claim);
      record.result = result ?? { status: 'persistence_failure' };
      if (failureStatuses.has(record.result.status)) report('RUNNER_FAILURE');
      finishDispatch(record);
    }

    try {
      const result = runner(claim, {
        signal: record.controller.signal, databaseGate, onAcquired, onSettled, invocation: record.invocation,
      });
      void Promise.resolve(result).then(onResult, () => onResult({ status: 'persistence_failure' }));
    } catch {
      onResult({ status: 'persistence_failure' });
    }
  }

  function capacity() {
    return Math.min(3 - active.size, availableExecutionSlots(databaseIdentity));
  }

  function schedulePoll() {
    if (!running() || timer) return;
    const scheduled = {};
    timer = scheduled;
    scheduled.handle = setTimer(() => {
      if (timer !== scheduled) return;
      timer = undefined;
      poll();
    }, delay);
  }

  function poll() {
    if (polling || state !== 'Running') return;
    if (!running()) {
      forceStop();
      return;
    }
    polling = true;
    try {
      const now = new Date(wallNow()).toISOString();
      if (!running()) return;
      databaseGate.run(() => recoverExpired(db, { now, processToken, limit: 3 }));
      for (const [runId, failure] of [...failures].slice(0, 3)) {
        if (!running()) return;
        if (failure.claim.expiresAt > now || isMonitorInFlight(databaseIdentity, failure.claim)) continue;
        if (canRecoverExecution(databaseIdentity, failure.claim, failure.receipt)) {
          databaseGate.run(() => recoverFailed(db, { ...failure, now, processToken }));
        }
        failures.delete(runId);
      }
      for (const [runId, claim] of [...pending].slice(0, 3)) {
        if (!running() || capacity() <= 0) break;
        if (isMonitorInFlight(databaseIdentity, claim)) continue;
        pending.delete(runId);
        dispatch(claim);
      }
      const limit = capacity();
      if (running() && limit > 0) {
        const exclude = occupiedMonitors(databaseIdentity);
        const options = { now, limit, includeExternal, exclude };
        const due = databaseGate.run(() => listDue(db, options));
        // Recheck ownership before allocating sequences. The claim transaction excludes live adapters.
        if (running() && due.length) {
          const claims = databaseGate.run(() => claimDue(db, { ...options,
            exclude: occupiedMonitors(databaseIdentity), processToken }));
          for (const claim of claims) {
            if (!running()) break;
            if (capacity() > 0) dispatch(claim);
            else pending.set(claim.runId, claim);
          }
        }
      }
      delay = 1000;
    } catch {
      if (running()) {
        delay = Math.min(delay * 2, 5000);
        report('POLL_FAILURE');
      }
    } finally {
      polling = false;
      if (state === 'Running' && databaseGate.isFenced) forceStop();
      checkStopped();
      schedulePoll();
    }
  }

  function start() {
    if (state !== 'Created') return;
    state = 'Running';
    poll();
  }

  return { start, stop, forceStop, get state() { return state; } };
}
