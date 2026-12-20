import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { endpointId } from '../endpoints/validation.js';

const status = z.enum(['open', 'resolved', 'superseded']);
const page = z.object({ limit: z.number().int().min(1).max(100).default(25),
  offset: z.number().int().min(0).max(1000000).default(0) }).strict();
const filters = page.extend({ status: status.optional(), endpointId: endpointId.optional() });

// Called only after an eligible check and its health update have been written in the same transaction.
export function applyIncidentObservation(db, run) {
  if (!db.isTransaction) throw new Error('Incident updates require a transaction.');
  const savepoint = 'incident_observation_' + randomUUID().replaceAll('-', '');
  db.exec('SAVEPOINT ' + savepoint);
  try {
    writeIncidentObservation(db, run);
    db.exec('RELEASE SAVEPOINT ' + savepoint);
  } catch (error) {
    try {
      if (db.isTransaction) {
        db.exec('ROLLBACK TO SAVEPOINT ' + savepoint);
        db.exec('RELEASE SAVEPOINT ' + savepoint);
      }
    } catch {
      // Preserve the original failure. If rollback fails, leave the savepoint intact.
      console.error('Incident savepoint cleanup failed.');
    }
    throw error;
  }
}

function writeIncidentObservation(db, run) {
  if (!endpointId.safeParse(run?.id).success) throw new Error('Invalid incident observation.');
  const check = db.prepare('SELECT * FROM check_runs WHERE id = ?').get(run.id);
  if (!check || check.endpoint_id !== run.endpointId || check.monitor_revision !== run.monitorRevision
    || check.check_sequence !== run.checkSequence || check.source !== run.source || check.outcome !== run.outcome
    || check.source !== 'external' || check.state_applied !== 1 || check.outcome === 'superseded') {
    throw new Error('Invalid incident observation.');
  }
  const current = db.prepare('SELECT monitoring_state FROM endpoints WHERE id = ? AND enabled = 1 '
    + 'AND monitor_revision = ? AND last_applied_check_sequence = ?')
    .get(check.endpoint_id, check.monitor_revision, check.check_sequence);
  if (!current) throw new Error('Invalid incident observation.');

  let incident = db.prepare("SELECT id FROM incidents WHERE endpoint_id = ? AND status = 'open'")
    .get(check.endpoint_id);
  if (check.incident_id !== null) {
    if (incident?.id === check.incident_id) return;
    throw new Error('Incident observation is already associated.');
  }
  if (!incident && current.monitoring_state === 'failing' && check.outcome === 'fail') {
    incident = { id: randomUUID() };
    db.prepare("INSERT INTO incidents (id, endpoint_id, endpoint_name, monitor_revision, status, opened_at, triggering_check_id) "
      + "VALUES (?, ?, ?, ?, 'open', ?, ?)")
      .run(incident.id, check.endpoint_id, check.endpoint_name, check.monitor_revision, check.completed_at, check.id);
    // Retain the immediately preceding qualifying failure if it is still available.
    db.prepare(`UPDATE check_runs SET incident_id = ? WHERE id = (
      SELECT id FROM check_runs WHERE endpoint_id = ? AND source = 'external' AND monitor_revision = ?
        AND state_applied = 1 AND check_sequence < ? ORDER BY check_sequence DESC LIMIT 1
    ) AND outcome = 'fail' AND incident_id IS NULL`)
      .run(incident.id, check.endpoint_id, check.monitor_revision, check.check_sequence);
  }
  if (!incident) return;
  db.prepare('UPDATE check_runs SET incident_id = ? WHERE id = ? AND incident_id IS NULL').run(incident.id, check.id);
  if (check.outcome === 'pass' && current.monitoring_state === 'healthy') {
    db.prepare("UPDATE incidents SET status = 'resolved', closed_at = max(opened_at, ?), recovery_check_id = ? WHERE id = ?")
      .run(check.completed_at, check.id, incident.id);
  }
}

function evidence(row) {
  return { id: row.id, endpointId: row.endpoint_id, source: row.source, monitorRevision: row.monitor_revision,
    checkSequence: row.check_sequence, startedAt: row.started_at, completedAt: row.completed_at,
    elapsedMs: row.elapsed_ms, httpStatus: row.http_status, outcome: row.outcome,
    diagnostics: JSON.parse(row.diagnostics), stateApplied: Boolean(row.state_applied) };
}

function summary(db, row) {
  const check = db.prepare('SELECT * FROM check_runs WHERE id = ?');
  return { id: row.id, status: row.status, endpointId: row.endpoint_id, endpointName: row.endpoint_name,
    monitorRevision: row.monitor_revision, openedAt: row.opened_at, closedAt: row.closed_at,
    resolvedAt: row.status === 'resolved' ? row.closed_at : null,
    triggeringCheck: evidence(check.get(row.triggering_check_id)),
    recoveryCheck: row.recovery_check_id ? evidence(check.get(row.recovery_check_id)) : null };
}

function paginated(rows, { limit, offset }, map) {
  return { items: rows.slice(0, limit).map(map), limit, offset, hasMore: rows.length > limit };
}

export function listIncidents(db, options = {}) {
  const parsed = filters.parse(options);
  const rows = db.prepare('SELECT * FROM incidents WHERE (? IS NULL OR status = ?) '
    + 'AND (? IS NULL OR endpoint_id = ?) ORDER BY opened_at DESC, id DESC LIMIT ? OFFSET ?')
    .all(parsed.status ?? null, parsed.status ?? null, parsed.endpointId ?? null, parsed.endpointId ?? null,
      parsed.limit + 1, parsed.offset);
  return paginated(rows, parsed, (row) => summary(db, row));
}

export function findIncident(db, id) {
  const row = db.prepare('SELECT * FROM incidents WHERE id = ?').get(endpointId.parse(id));
  return row ? summary(db, row) : null;
}

export function listIncidentHistory(db, id, options = {}) {
  const parsed = page.parse(options);
  const rows = db.prepare('SELECT * FROM check_runs WHERE incident_id = ? ORDER BY completed_at, id LIMIT ? OFFSET ?')
    .all(endpointId.parse(id), parsed.limit + 1, parsed.offset);
  return paginated(rows, parsed, evidence);
}
