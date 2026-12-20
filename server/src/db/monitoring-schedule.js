import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { endpointId } from '../endpoints/validation.js';
import { canRecoverExecution } from '../monitoring/ownership.js';
import { getDatabaseIdentity } from './database.js';
import { releaseReservation, reservationClaimSchema } from './monitoring.js';

export { completeReservation, releaseReservation } from './monitoring.js';

const concurrencyCap = 3;
const leaseMs = 30000;
const recoveryDelayMs = 5000;
const timestamp = z.iso.datetime({ precision: 3 });
const dueOptions = z.strictObject({
  now: timestamp,
  limit: z.number().int().min(1).max(concurrencyCap).default(concurrencyCap),
  includeExternal: z.boolean().default(false),
  exclude: z.array(z.strictObject({ source: z.enum(['demo', 'external']), monitorId: endpointId })).max(3).default([]),
});
const claimOptions = dueOptions.extend({ processToken: endpointId });
const recoveryOptions = z.strictObject({
  now: timestamp,
  processToken: endpointId,
  limit: z.number().int().min(1).max(concurrencyCap).default(concurrencyCap),
});
const failedRecoveryOptions = z.strictObject({
  claim: reservationClaimSchema.strip(),
  now: timestamp,
  processToken: endpointId,
  receipt: z.unknown(),
});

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

function futureTime(now, delayMs) {
  return timestamp.parse(new Date(Date.parse(now) + delayMs).toISOString());
}

function selectDue(db, { now, includeExternal, limit, exclude }) {
  return db.prepare(`
    WITH candidates AS (
      SELECT 'demo' AS source, monitor_id, monitor_revision, next_check_at, 'Offline demo' AS endpoint_name,
        NULL AS url, NULL AS method, NULL AS expected_status, NULL AS max_response_time_ms,
        NULL AS json_expectations
      FROM monitoring_demo_schedule WHERE next_check_at <= ?
      UNION ALL
      SELECT 'external', id, monitor_revision, next_check_at, name,
        url, method, expected_status, max_response_time_ms, json_expectations
      FROM endpoints WHERE ? = 1 AND enabled = 1 AND next_check_at <= ?
    )
    SELECT candidates.* FROM candidates
    WHERE NOT EXISTS (
      SELECT 1 FROM monitoring_reservations AS active
      WHERE active.source = candidates.source AND active.monitor_id = candidates.monitor_id
    )
    AND NOT EXISTS (
      SELECT 1 FROM json_each(?) AS excluded
      WHERE json_extract(excluded.value, '$.source') = candidates.source
        AND json_extract(excluded.value, '$.monitorId') = candidates.monitor_id
    )
    ORDER BY next_check_at, source, monitor_id
    LIMIT ?
  `).all(now, Number(includeExternal), now, JSON.stringify(exclude), limit);
}

function snapshot(row) {
  return {
    source: row.source,
    monitorId: row.monitor_id,
    monitorRevision: row.monitor_revision,
    nextCheckAt: row.next_check_at,
    endpointName: row.endpoint_name,
    ...(row.source === 'external' && {
      endpoint: {
        url: row.url,
        method: row.method,
        expectedStatus: row.expected_status,
        maxResponseTimeMs: row.max_response_time_ms,
        jsonExpectations: JSON.parse(row.json_expectations),
      },
    }),
  };
}

export function listDueMonitors(db, options) {
  return selectDue(db, dueOptions.parse(options)).map(snapshot);
}

function allocateSequence(db, monitor) {
  const sql = monitor.source === 'demo'
    ? 'UPDATE monitoring_demo_schedule SET last_reserved_check_sequence = last_reserved_check_sequence + 1 '
      + 'WHERE monitor_id = ? AND monitor_revision = ? AND last_reserved_check_sequence < ? '
      + 'RETURNING last_reserved_check_sequence'
    : 'UPDATE endpoints SET last_reserved_check_sequence = last_reserved_check_sequence + 1 '
      + 'WHERE id = ? AND monitor_revision = ? AND last_reserved_check_sequence < ? '
      + 'RETURNING last_reserved_check_sequence';
  const row = db.prepare(sql).get(monitor.monitor_id, monitor.monitor_revision, Number.MAX_SAFE_INTEGER);
  if (!row) throw new Error('Unable to allocate a monitoring dispatch sequence.');
  return row.last_reserved_check_sequence;
}

export function claimDueMonitors(db, input) {
  const options = claimOptions.parse(input);
  const expiresAt = futureTime(options.now, leaseMs);
  return writeTransaction(db, () => {
    const { occupied } = db.prepare('SELECT COUNT(*) AS occupied FROM monitoring_reservations').get();
    const limit = Math.min(options.limit, concurrencyCap - occupied);
    if (limit <= 0) return [];

    const insert = db.prepare(`
      INSERT INTO monitoring_reservations
        (source, monitor_id, monitor_revision, check_sequence, run_id, owner_token, process_token,
         reserved_at, expires_at, endpoint_name)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    return selectDue(db, { ...options, limit }).map((monitor) => {
      const checkSequence = allocateSequence(db, monitor);
      const runId = randomUUID();
      const ownerToken = randomUUID();
      insert.run(monitor.source, monitor.monitor_id, monitor.monitor_revision, checkSequence,
        runId, ownerToken, options.processToken, options.now, expiresAt, monitor.endpoint_name);
      return { ...snapshot(monitor), checkSequence, runId, ownerToken, processToken: options.processToken,
        reservedAt: options.now, expiresAt };
    });
  });
}

function deferRecoveredMonitor(db, reservation, nextCheckAt) {
  const sql = reservation.source === 'demo'
    ? 'UPDATE monitoring_demo_schedule SET next_check_at = max(next_check_at, ?) '
      + 'WHERE monitor_id = ? AND monitor_revision = ?'
    : 'UPDATE endpoints SET next_check_at = max(coalesce(next_check_at, ?), ?) '
      + 'WHERE id = ? AND monitor_revision = ? AND enabled = 1';
  const { monitor_id: id, monitor_revision: revision } = reservation;
  const params = reservation.source === 'demo'
    ? [nextCheckAt, id, revision]
    : [nextCheckAt, nextCheckAt, id, revision];
  db.prepare(sql).run(...params);
}

export function recoverFailedReservation(db, input) {
  const { claim, now, processToken, receipt } = failedRecoveryOptions.parse(input);
  if (claim.processToken !== processToken || !canRecoverExecution(getDatabaseIdentity(db), claim, receipt)) {
    return false;
  }

  const nextCheckAt = futureTime(now, recoveryDelayMs);
  return writeTransaction(db, () => {
    const reservation = db.prepare(`
      DELETE FROM monitoring_reservations
      WHERE source = ? AND monitor_id = ? AND monitor_revision = ? AND check_sequence = ?
        AND run_id = ? AND owner_token = ? AND process_token = ? AND expires_at <= ?
      RETURNING source, monitor_id, monitor_revision
    `).get(claim.source, claim.monitorId, claim.monitorRevision, claim.checkSequence,
      claim.runId, claim.ownerToken, processToken, now);
    if (!reservation) return false;
    deferRecoveredMonitor(db, reservation, nextCheckAt);
    return true;
  });
}

export function recoverExpiredReservations(db, input) {
  const { now, processToken, limit } = recoveryOptions.parse(input);
  const nextCheckAt = futureTime(now, recoveryDelayMs);
  return writeTransaction(db, () => {
    const expired = db.prepare(`
      SELECT source, monitor_id, monitor_revision, run_id, owner_token, process_token
      FROM monitoring_reservations
      WHERE expires_at <= ? AND process_token <> ?
      ORDER BY expires_at, source, monitor_id LIMIT ?
    `).all(now, processToken, limit);
    for (const reservation of expired) {
      releaseReservation(db, {
        runId: reservation.run_id, ownerToken: reservation.owner_token,
        processToken: reservation.process_token,
      });
      deferRecoveredMonitor(db, reservation, nextCheckAt);
    }
    return expired.length;
  });
}
