import { randomUUID } from 'node:crypto';

const activeByDatabase = new Map();
const releasedExecutions = new WeakMap();
const acquiredInvocations = new WeakMap();
const recoverableStatuses = new Set(['adapter_error', 'invalid_evidence', 'persistence_failure']);
const claimFields = ['source', 'monitorId', 'monitorRevision', 'checkSequence', 'runId', 'ownerToken', 'processToken'];

function monitorKey({ source, monitorId }) {
  return `${source}:${monitorId}`;
}

export function isMonitorInFlight(databaseIdentity, claim) {
  return activeByDatabase.get(databaseIdentity)?.has(monitorKey(claim)) ?? false;
}

export function availableExecutionSlots(databaseIdentity) {
  return 3 - (activeByDatabase.get(databaseIdentity)?.size ?? 0);
}

export function occupiedMonitors(databaseIdentity) {
  return [...(activeByDatabase.get(databaseIdentity)?.values() ?? [])]
    .map(({ source, monitorId }) => ({ source, monitorId }));
}

export function invocationExecutionId(invocation, databaseIdentity, claim) {
  const identity = acquiredInvocations.get(invocation);
  if (identity && identity.databaseIdentity === databaseIdentity
    && claimFields.every((field) => identity[field] === claim[field])) return identity.executionId;
  return undefined;
}

export function acquireExecution(databaseIdentity, claim, onAcquired, invocation) {
  if (invocation !== undefined && (typeof invocation !== 'object' || invocation === null
    || acquiredInvocations.has(invocation))) return null;
  const key = monitorKey(claim);
  let active = activeByDatabase.get(databaseIdentity);
  if (!active) {
    active = new Map();
    activeByDatabase.set(databaseIdentity, active);
  }
  if (active.has(key) || active.size >= 3) return null;

  const executionId = randomUUID();
  const identity = Object.freeze({ databaseIdentity, ...claim, executionId });
  if (invocation !== undefined) acquiredInvocations.set(invocation, identity);
  active.set(key, identity);
  try {
    void Promise.resolve(onAcquired?.(identity)).catch(() => {});
  } catch {
    // Notification failures cannot interrupt the acquired execution.
  }

  return (status) => {
    if (active.get(key)?.executionId !== executionId) return null;
    active.delete(key);
    if (active.size === 0) activeByDatabase.delete(databaseIdentity);

    const receipt = Object.freeze(Object.create(null));
    releasedExecutions.set(receipt, { identity, status });
    return { ...identity, receipt };
  };
}

export function matchesSettlement(databaseIdentity, claim, receipt, executionId) {
  const released = releasedExecutions.get(receipt);
  return Boolean(released && released.identity.databaseIdentity === databaseIdentity
    && released.identity.executionId === executionId
    && claimFields.every((field) => released.identity[field] === claim[field]));
}

export function canRecoverExecution(databaseIdentity, claim, receipt) {
  const released = releasedExecutions.get(receipt);
  return Boolean(released
    && recoverableStatuses.has(released.status)
    && released.identity.databaseIdentity === databaseIdentity
    && claimFields.every((field) => released.identity[field] === claim[field])
    && !isMonitorInFlight(databaseIdentity, claim));
}
