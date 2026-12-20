import { z } from 'zod';
import { endpointId } from '../endpoints/validation.js';
import { applyIncidentObservation } from './incidents.js';

const timestamp = z.iso.datetime({ precision: 3 });
const sourceSchema = z.enum(['external', 'demo']);
const evaluatorErrorCode = z.enum(['INVALID_ELAPSED_TIME', 'INVALID_BODY_TYPE', 'INVALID_HTTP_STATUS',
  'INVALID_RESPONSE', 'RESPONSE_TOO_LARGE']);
const transportErrorCode = z.enum(['DNS_FAILURE', 'TLS_FAILURE', 'CONNECTION_FAILURE', 'TIMEOUT']);
const policyCode = z.literal('DESTINATION_DENIED');
const ruleDiagnostic = z.strictObject({
  code: z.enum(['JSON_FIELD_MISSING', 'JSON_TYPE_MISMATCH', 'JSON_VALUE_MISMATCH']),
  ruleIndex: z.number().int().min(0).max(9),
});
const checkDiagnostic = z.strictObject({
  code: z.enum([
    'HTTP_STATUS_MISMATCH', 'LATENCY_LIMIT_EXCEEDED', 'JSON_BODY_EMPTY', 'JSON_BODY_INVALID',
  ]).or(evaluatorErrorCode).or(transportErrorCode).or(policyCode),
});

function hasConsistentEvidence({ elapsedMs, httpStatus, outcome, diagnostics }) {
  const hasHttpMeasurement = elapsedMs !== null && httpStatus !== null;
  const hasEvaluatorError = diagnostics.some(({ code }) => evaluatorErrorCode.safeParse(code).success);
  const hasTransportError = diagnostics.some(({ code }) => transportErrorCode.safeParse(code).success);
  const hasPolicyError = diagnostics.some(({ code }) => code === 'DESTINATION_DENIED');

  if (hasPolicyError) return outcome === 'policy_denied' && diagnostics.length === 1 && httpStatus === null;
  if (outcome === 'pass') return hasHttpMeasurement && diagnostics.length === 0;
  if (outcome === 'evaluation_error') return hasEvaluatorError && diagnostics.length === 1;
  if (outcome === 'fail') {
    if (hasEvaluatorError) return false;
    if (hasTransportError) return diagnostics.length === 1;
    return hasHttpMeasurement && diagnostics.length > 0;
  }
  return !hasEvaluatorError && !hasTransportError;
}

const checkRunEvidence = z.strictObject({
  startedAt: timestamp,
  completedAt: timestamp,
  elapsedMs: z.number().min(0).nullable(),
  httpStatus: z.number().int().min(100).max(599).nullable(),
  outcome: z.enum([
    'pass', 'fail', 'evaluation_error', 'policy_denied', 'scheduler_error', 'cancelled', 'superseded',
  ]),
  diagnostics: z.array(z.union([ruleDiagnostic, checkDiagnostic])).max(12),
}).refine(({ startedAt, completedAt }) => completedAt >= startedAt, {
  path: ['completedAt'], message: 'Completion must not precede the start.',
}).refine(hasConsistentEvidence, {
  path: ['outcome'], message: 'Check evidence does not match its outcome.',
});

const runInput = checkRunEvidence.safeExtend({
  id: endpointId,
  endpointId,
  source: sourceSchema,
  monitorRevision: z.number().int().positive(),
  checkSequence: z.number().int().positive(),
  // The runner must snapshot this from the registry or fixed demo configuration.
  endpointName: z.string().trim().min(1).max(100),
});

const ownership = z.strictObject({ runId: endpointId, ownerToken: endpointId, processToken: endpointId });
export const reservationClaimSchema = ownership.extend({
  source: sourceSchema,
  monitorId: endpointId,
  monitorRevision: z.number().int().positive(),
  checkSequence: z.number().int().positive(),
});
const completionOptions = z.strictObject({
  claim: reservationClaimSchema,
  evidence: checkRunEvidence.refine(({ outcome }) => outcome !== 'scheduler_error', {
    path: ['outcome'], message: 'Scheduler faults cannot be completed as observations.',
  }),
  finalizedAt: timestamp,
  intervalMs: z.number().int().positive(),
}).refine(({ finalizedAt, evidence }) => finalizedAt >= evidence.completedAt, {
  path: ['finalizedAt'], message: 'Finalization must not precede completion.',
});

const queryOptions = z.strictObject({
  limit: z.number().int().min(1).max(100).default(25),
  source: sourceSchema.optional(),
});
const batchSizeSchema = z.number().int().min(1).max(1000);

function toCheckRun(row) {
  return {
    id: row.id,
    endpointId: row.endpoint_id,
    source: row.source,
    monitorRevision: row.monitor_revision,
    checkSequence: row.check_sequence,
    endpointName: row.endpoint_name,
    startedAt: row.started_at,
    completedAt: row.completed_at,
    elapsedMs: row.elapsed_ms,
    httpStatus: row.http_status,
    outcome: row.outcome,
    diagnostics: JSON.parse(row.diagnostics),
    stateApplied: Boolean(row.state_applied),
  };
}

function updateCurrentState(db, run) {
  if (run.source !== 'external' || run.outcome === 'superseded') return false;

  const current = db.prepare(
    'SELECT monitoring_state, consecutive_successes, consecutive_failures FROM endpoints '
    + 'WHERE id = ? AND enabled = 1 AND monitor_revision = ? AND last_applied_check_sequence < ?',
  ).get(run.endpointId, run.monitorRevision, run.checkSequence);
  if (!current) return false;

  const successes = run.outcome === 'pass' ? current.consecutive_successes + 1 : 0;
  const failures = run.outcome === 'fail' ? current.consecutive_failures + 1 : 0;
  let state = current.monitoring_state;
  if (successes >= 2) state = 'healthy';
  if (failures >= 2) state = 'failing';

  return db.prepare(
    'UPDATE endpoints SET monitoring_state = ?, consecutive_successes = ?, consecutive_failures = ?, '
    + 'last_applied_check_sequence = ? '
    + 'WHERE id = ? AND enabled = 1 AND monitor_revision = ? AND last_applied_check_sequence < ?',
  ).run(state, successes, failures, run.checkSequence, run.endpointId, run.monitorRevision,
    run.checkSequence).changes === 1;
}

function rejectReservedObservation(db, run) {
  // Migration 002 databases can contain history before the reservation table exists.
  if (db.prepare('PRAGMA user_version').get().user_version < 3) return;
  const conflict = db.prepare(
    'SELECT 1 FROM monitoring_reservations WHERE run_id = ? OR '
    + '(source = ? AND monitor_id = ? AND monitor_revision = ? AND check_sequence = ?)',
  ).get(run.id, run.source, run.endpointId, run.monitorRevision, run.checkSequence);
  if (conflict) throw new Error('Check run conflicts with an active monitoring reservation.');
}

// Keep the observation and its state changes atomic even if the outer caller catches an error.
function insertCheckRunInTransaction(db, input) {
  if (!db.isTransaction) throw new Error('Check history insertion requires a transaction.');
  const run = runInput.parse(input);
  db.exec('SAVEPOINT monitoring_check_write');
  try {
    const stateApplied = updateCurrentState(db, run);
    db.prepare(
      'INSERT INTO check_runs (id, endpoint_id, source, monitor_revision, check_sequence, endpoint_name, started_at, '
      + 'completed_at, elapsed_ms, http_status, outcome, diagnostics, state_applied) '
      + 'VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
    ).run(run.id, run.endpointId, run.source, run.monitorRevision, run.checkSequence, run.endpointName, run.startedAt,
      run.completedAt, run.elapsedMs, run.httpStatus, run.outcome, JSON.stringify(run.diagnostics),
      Number(stateApplied));
    if (stateApplied && db.prepare('PRAGMA user_version').get().user_version >= 4) {
      applyIncidentObservation(db, run);
    }
    db.exec('RELEASE SAVEPOINT monitoring_check_write');
    return { ...run, stateApplied };
  } catch (error) {
    if (db.isTransaction) {
      db.exec('ROLLBACK TO SAVEPOINT monitoring_check_write');
      db.exec('RELEASE SAVEPOINT monitoring_check_write');
    }
    throw error;
  }
}

function writeTransaction(db, operation) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = operation();
    db.exec('COMMIT');
    return result;
  } catch (error) {
    if (db.isTransaction) db.exec('ROLLBACK');
    throw error;
  }
}

export function appendCheckRun(db, input) {
  const run = runInput.parse(input);
  return writeTransaction(db, () => {
    rejectReservedObservation(db, run);
    return insertCheckRunInTransaction(db, run);
  });
}

export function releaseReservation(db, input) {
  const { runId, ownerToken, processToken } = ownership.parse(input);
  return db.prepare(
    'DELETE FROM monitoring_reservations WHERE run_id = ? AND owner_token = ? AND process_token = ?',
  ).run(runId, ownerToken, processToken).changes === 1;
}

function findReservation(db, claim) {
  const { runId, source, monitorId, monitorRevision, checkSequence, ownerToken, processToken } = claim;
  return db.prepare(
    'SELECT * FROM monitoring_reservations WHERE run_id = ? AND source = ? AND monitor_id = ? '
    + 'AND monitor_revision = ? AND check_sequence = ? AND owner_token = ? AND process_token = ?',
  ).get(runId, source, monitorId, monitorRevision, checkSequence, ownerToken, processToken);
}

function missingReservationStatus(db, claim) {
  const { runId, source, monitorId, monitorRevision, checkSequence } = claim;
  if (db.prepare('SELECT 1 FROM monitoring_reservations WHERE run_id = ?').get(runId)) return 'stale_claim';
  const existing = db.prepare(
    'SELECT 1 FROM check_runs WHERE id = ? AND source = ? AND endpoint_id = ? '
    + 'AND monitor_revision = ? AND check_sequence = ?',
  ).get(runId, source, monitorId, monitorRevision, checkSequence);
  return existing ? 'already_completed' : 'stale_claim';
}

// Execution preflight only. Completion repeats the ownership check inside its write transaction.
export function inspectReservation(db, input, { includeEndpoint = false } = {}) {
  const claim = reservationClaimSchema.parse(input);
  const row = findReservation(db, claim);
  if (!row) return { status: missingReservationStatus(db, claim) };
  const result = {
    status: 'active',
    claim: {
      runId: row.run_id, source: row.source, monitorId: row.monitor_id, monitorRevision: row.monitor_revision,
      checkSequence: row.check_sequence, ownerToken: row.owner_token, processToken: row.process_token,
    },
  };
  if (includeEndpoint && row.source === 'external') {
    const endpoint = db.prepare(
      'SELECT url, method, expected_status, max_response_time_ms, json_expectations FROM endpoints '
      + 'WHERE id = ? AND monitor_revision = ? AND enabled = 1',
    ).get(row.monitor_id, row.monitor_revision);
    result.endpoint = endpoint ? {
      url: endpoint.url, method: endpoint.method, expectedStatus: endpoint.expected_status,
      maxResponseTimeMs: endpoint.max_response_time_ms, jsonExpectations: JSON.parse(endpoint.json_expectations),
    } : null;
  }
  return result;
}

export function completeReservation(db, input) {
  const { claim, evidence, finalizedAt, intervalMs } = completionOptions.parse(input);
  const nextCheckAt = timestamp.parse(new Date(Date.parse(finalizedAt) + intervalMs).toISOString());
  const { runId, ownerToken, processToken } = claim;

  return writeTransaction(db, () => {
    const reservation = findReservation(db, claim);
    if (!reservation) return { status: missingReservationStatus(db, claim) };

    const run = insertCheckRunInTransaction(db, {
      ...evidence,
      id: reservation.run_id,
      source: reservation.source,
      endpointId: reservation.monitor_id,
      monitorRevision: reservation.monitor_revision,
      checkSequence: reservation.check_sequence,
      endpointName: reservation.endpoint_name,
    });
    if (run.source === 'demo' && run.outcome !== 'superseded') {
      db.prepare('UPDATE monitoring_demo_schedule SET next_check_at = ? '
        + 'WHERE monitor_id = ? AND monitor_revision = ?')
        .run(nextCheckAt, run.endpointId, run.monitorRevision);
    } else if (run.stateApplied) {
      db.prepare('UPDATE endpoints SET next_check_at = ? '
        + 'WHERE id = ? AND enabled = 1 AND monitor_revision = ? AND last_applied_check_sequence = ?')
        .run(nextCheckAt, run.endpointId, run.monitorRevision, run.checkSequence);
    }

    if (!releaseReservation(db, { runId, ownerToken, processToken })) {
      throw new Error('Monitoring reservation release failed.');
    }
    return { status: 'completed', run };
  });
}

export function listEndpointCheckRuns(db, id, options = {}) {
  const parsedId = endpointId.parse(id);
  const { limit, source } = queryOptions.parse(options);
  const filter = source === undefined ? '' : ' AND source = ?';
  const parameters = source === undefined ? [parsedId, limit] : [parsedId, source, limit];
  return db.prepare('SELECT * FROM check_runs WHERE endpoint_id = ?' + filter
    + ' ORDER BY completed_at DESC, id DESC LIMIT ?').all(...parameters).map(toCheckRun);
}

export function listRecentCheckRuns(db, options = {}) {
  const { limit, source } = queryOptions.parse(options);
  const filter = source === undefined ? '' : ' WHERE source = ?';
  const parameters = source === undefined ? [limit] : [source, limit];
  return db.prepare('SELECT * FROM check_runs' + filter
    + ' ORDER BY completed_at DESC, id DESC LIMIT ?').all(...parameters).map(toCheckRun);
}

export function pruneCheckRuns(db, cutoff, batchSize = 100) {
  const unlinked = db.prepare('PRAGMA user_version').get().user_version >= 4 ? ' AND incident_id IS NULL' : '';
  return db.prepare(
    'DELETE FROM check_runs WHERE id IN (SELECT id FROM check_runs WHERE completed_at < ? '
    + unlinked + ' ORDER BY completed_at, id LIMIT ?)',
  ).run(timestamp.parse(cutoff), batchSizeSchema.parse(batchSize)).changes;
}
