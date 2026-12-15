import { z } from 'zod';
import { endpointId } from '../endpoints/validation.js';

const timestamp = z.iso.datetime({ precision: 3 });
const sourceSchema = z.enum(['external', 'demo']);
const evaluatorErrorCode = z.enum(['INVALID_ELAPSED_TIME', 'INVALID_BODY_TYPE']);
const transportErrorCode = z.enum(['DNS_FAILURE', 'TLS_FAILURE', 'CONNECTION_FAILURE', 'TIMEOUT']);
const ruleDiagnostic = z.strictObject({
  code: z.enum(['JSON_FIELD_MISSING', 'JSON_TYPE_MISMATCH', 'JSON_VALUE_MISMATCH']),
  ruleIndex: z.number().int().min(0).max(9),
});
const checkDiagnostic = z.strictObject({
  code: z.enum([
    'HTTP_STATUS_MISMATCH', 'LATENCY_LIMIT_EXCEEDED', 'JSON_BODY_EMPTY', 'JSON_BODY_INVALID',
  ]).or(evaluatorErrorCode).or(transportErrorCode),
});

function hasConsistentEvidence({ elapsedMs, httpStatus, outcome, diagnostics }) {
  const hasHttpMeasurement = elapsedMs !== null && httpStatus !== null;
  const hasEvaluatorError = diagnostics.some(({ code }) => evaluatorErrorCode.safeParse(code).success);
  const hasTransportError = diagnostics.some(({ code }) => transportErrorCode.safeParse(code).success);

  if (outcome === 'pass') return hasHttpMeasurement && diagnostics.length === 0;
  if (outcome === 'evaluation_error') return hasEvaluatorError && diagnostics.length === 1;
  if (outcome === 'fail') {
    if (hasEvaluatorError) return false;
    if (hasTransportError) return diagnostics.length === 1;
    return hasHttpMeasurement && diagnostics.length > 0;
  }
  return !hasEvaluatorError && !hasTransportError;
}

const runInput = z.strictObject({
  id: endpointId,
  endpointId,
  source: sourceSchema,
  monitorRevision: z.number().int().positive(),
  checkSequence: z.number().int().positive(),
  // The runner must snapshot this from the registry or fixed demo configuration.
  endpointName: z.string().trim().min(1).max(100),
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

export function appendCheckRun(db, input) {
  const run = runInput.parse(input);
  db.exec('BEGIN IMMEDIATE');
  try {
    const stateApplied = updateCurrentState(db, run);
    db.prepare(
      'INSERT INTO check_runs (id, endpoint_id, source, monitor_revision, check_sequence, endpoint_name, started_at, '
      + 'completed_at, elapsed_ms, http_status, outcome, diagnostics, state_applied) '
      + 'VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
    ).run(run.id, run.endpointId, run.source, run.monitorRevision, run.checkSequence, run.endpointName, run.startedAt,
      run.completedAt, run.elapsedMs, run.httpStatus, run.outcome, JSON.stringify(run.diagnostics),
      Number(stateApplied));
    db.exec('COMMIT');
    return { ...run, stateApplied };
  } catch (error) {
    if (db.isTransaction) db.exec('ROLLBACK');
    throw error;
  }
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
  return db.prepare(
    'DELETE FROM check_runs WHERE id IN (SELECT id FROM check_runs WHERE completed_at < ? '
    + 'ORDER BY completed_at, id LIMIT ?)',
  ).run(timestamp.parse(cutoff), batchSizeSchema.parse(batchSize)).changes;
}
