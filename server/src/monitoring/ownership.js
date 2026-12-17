import { randomUUID } from 'node:crypto';

const activeByDatabase = new Map();
const releasedExecutions = new WeakMap();
const recoverableStatuses = new Set(['adapter_error', 'invalid_evidence', 'persistence_failure']);
const claimFields = ['source', 'monitorId', 'monitorRevision', 'checkSequence', 'runId', 'ownerToken', 'processToken'];

function monitorKey({ source, monitorId }) {
  return `${source}:${monitorId}`;
}

export function isMonitorInFlight(databaseIdentity, claim) {
  return activeByDatabase.get(databaseIdentity)?.has(monitorKey(claim)) ?? false;
}

export function acquireExecution(databaseIdentity, claim) {
  const key = monitorKey(claim);
  let active = activeByDatabase.get(databaseIdentity);
  if (!active) {
    active = new Map();
    activeByDatabase.set(databaseIdentity, active);
  }
  if (active.has(key)) return null;

  const executionId = randomUUID();
  const identity = Object.freeze({ databaseIdentity, ...claim, executionId });
  active.set(key, executionId);

  return (status) => {
    if (active.get(key) !== executionId) return null;
    active.delete(key);
    if (active.size === 0) activeByDatabase.delete(databaseIdentity);

    const receipt = Object.freeze(Object.create(null));
    releasedExecutions.set(receipt, { identity, status });
    return { ...identity, receipt };
  };
}

export function canRecoverExecution(databaseIdentity, claim, receipt) {
  const released = releasedExecutions.get(receipt);
  return Boolean(released
    && recoverableStatuses.has(released.status)
    && released.identity.databaseIdentity === databaseIdentity
    && claimFields.every((field) => released.identity[field] === claim[field])
    && !isMonitorInFlight(databaseIdentity, claim));
}
