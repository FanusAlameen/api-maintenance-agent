import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { readFileSync, mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { openDatabase } from '../src/db/database.js';
import { migrateDatabase } from '../src/db/migrate.js';
import { insertEndpoint, updateEndpoint, deleteEndpoint } from '../src/db/endpoints.js';
import { appendCheckRun, completeReservation, pruneCheckRuns } from '../src/db/monitoring.js';
import { claimDueMonitors } from '../src/db/monitoring-schedule.js';
import { applyIncidentObservation, findIncident, listIncidents, listIncidentHistory } from '../src/db/incidents.js';
import { createApp } from '../src/http/app.js';
import { createMonitoringRunner } from '../src/monitoring/runner.js';
import { createDatabaseAccessGate } from '../src/db/access-gate.js';

const config = { name: 'Test API', url: 'https://api.example.test/', method: 'GET', expectedStatus: 200,
  maxResponseTimeMs: 500, jsonExpectations: [], enabled: true };
const time = (sequence) => new Date(Date.UTC(2200, 0, 1, 0, sequence)).toISOString();
const diagnostics = { fail: [{ code: 'HTTP_STATUS_MISMATCH' }], policy_denied: [{ code: 'DESTINATION_DENIED' }],
  evaluation_error: [{ code: 'INVALID_RESPONSE' }] };

function evidence(sequence, outcome) {
  return { startedAt: time(sequence), completedAt: time(sequence), elapsedMs: 10,
    httpStatus: outcome === 'pass' ? 200 : outcome === 'fail' ? 500 : null,
    outcome, diagnostics: diagnostics[outcome] ?? [] };
}

function observe(db, endpoint, sequence, outcome = 'pass', overrides = {}) {
  return appendCheckRun(db, { ...evidence(sequence, outcome), id: randomUUID(), endpointId: endpoint.id,
    endpointName: endpoint.name, source: 'external', monitorRevision: 1, checkSequence: sequence, ...overrides });
}

function setup(t) {
  const db = openDatabase(':memory:');
  t.after(() => db.close());
  migrateDatabase(db);
  return { db, endpoint: insertEndpoint(db, config) };
}

function openEpisode(db, endpoint) {
  observe(db, endpoint, 1);
  observe(db, endpoint, 2);
  observe(db, endpoint, 3, 'fail');
  assert.equal(listIncidents(db).items.length, 0);
  const trigger = observe(db, endpoint, 4, 'fail');
  const incident = listIncidents(db).items[0];
  assert.equal(incident.triggeringCheck.id, trigger.id);
  return incident;
}

function databaseSnapshot(db) {
  return ['endpoints', 'incidents', 'check_runs', 'monitoring_reservations'].map((table) =>
    db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all());
}

function rejectAssociation(db, observation) {
  const before = databaseSnapshot(db);
  db.exec('BEGIN IMMEDIATE');
  try {
    assert.throws(() => applyIncidentObservation(db, observation), /Invalid incident observation|already associated/);
    // Commit after catching the error to prove the association did not partially mutate the database.
    db.exec('COMMIT');
  } finally {
    if (db.isTransaction) db.exec('ROLLBACK');
  }
  assert.deepEqual(databaseSnapshot(db), before);
}

test('cross-endpoint observation cannot attach an unrelated unlinked check', (t) => {
  const { db, endpoint } = setup(t);
  const incident = openEpisode(db, endpoint);
  const other = insertEndpoint(db, { ...config, name: 'Other API' });
  const unrelated = observe(db, other, 4, 'fail');
  const history = listIncidentHistory(db, incident.id);
  rejectAssociation(db, { ...incident.triggeringCheck, id: unrelated.id });
  assert.deepEqual(listIncidentHistory(db, incident.id), history);
  assert.equal(listIncidents(db, { endpointId: other.id }).items.length, 0);
  assert.equal(db.prepare('SELECT incident_id FROM check_runs WHERE id = ?').get(unrelated.id).incident_id, null);
});

test('already linked evidence cannot be reassigned to another endpoint incident', (t) => {
  const { db, endpoint } = setup(t);
  const first = openEpisode(db, endpoint);
  const other = insertEndpoint(db, { ...config, name: 'Other API' });
  observe(db, other, 3, 'fail');
  const linked = observe(db, other, 4, 'fail');
  const second = listIncidents(db, { endpointId: other.id }).items[0];
  rejectAssociation(db, { ...first.triggeringCheck, id: linked.id });
  assert.equal(db.prepare('SELECT incident_id FROM check_runs WHERE id = ?').get(linked.id).incident_id, second.id);
  assert.equal(listIncidentHistory(db, first.id).items.length, 2);
  assert.equal(listIncidentHistory(db, second.id).items.length, 2);
});

test('incident association rejects missing, mismatched, non-applied, demo and stale observations', (t) => {
  const { db, endpoint } = setup(t);
  const { triggeringCheck } = openEpisode(db, endpoint);
  const stale = observe(db, endpoint, 3, 'fail');
  const demo = observe(db, endpoint, 4, 'fail', { source: 'demo' });
  for (const observation of [
    { ...triggeringCheck, id: undefined },
    { ...triggeringCheck, id: randomUUID() },
    { ...triggeringCheck, monitorRevision: 2 },
    { ...triggeringCheck, checkSequence: 5 },
    { ...triggeringCheck, outcome: 'pass' },
    { ...triggeringCheck, source: 'demo' },
    { ...stale, checkSequence: 4 }, stale, demo,
    listIncidentHistory(db, listIncidents(db).items[0].id).items[0],
  ]) rejectAssociation(db, observation);
});

test('direct incident writer rolls back its own mutations even when the outer caller catches and commits', (t) => {
  const db = openDatabase(':memory:');
  t.after(() => db.close());
  // Simulate existing applied failures from a version-3 database before incident processing is enabled.
  for (const file of ['001_create_endpoints.sql', '002_create_monitoring_history.sql', '003_create_monitoring_reservations.sql']) {
    db.exec(readFileSync(new URL('../src/db/migrations/' + file, import.meta.url), 'utf8'));
  }
  db.exec('PRAGMA user_version = 3');
  const endpoint = insertEndpoint(db, config);
  const first = observe(db, endpoint, 1, 'fail');
  const trigger = observe(db, endpoint, 2, 'fail');
  migrateDatabase(db);
  const other = insertEndpoint(db, { ...config, name: 'Existing incident' });
  const existing = openEpisode(db, other);
  const before = databaseSnapshot(db);
  const existingHistory = listIncidentHistory(db, existing.id);
  db.exec(`CREATE TRIGGER fail_link BEFORE UPDATE OF incident_id ON check_runs
    WHEN OLD.id = '${trigger.id}' BEGIN SELECT RAISE(ABORT, 'injected association failure'); END`);
  db.exec('CREATE TABLE outer_work (value TEXT) STRICT');
  db.exec("BEGIN IMMEDIATE; SAVEPOINT caller_scope; INSERT INTO outer_work VALUES ('retained')");
  try {
    assert.throws(() => applyIncidentObservation(db, trigger), /injected association failure/);
    assert.equal(db.isTransaction, true);
    assert.deepEqual(databaseSnapshot(db), before);
    db.exec('RELEASE SAVEPOINT caller_scope; COMMIT');
  } finally {
    if (db.isTransaction) db.exec('ROLLBACK');
  }
  assert.deepEqual(databaseSnapshot(db), before);
  assert.equal(db.prepare('SELECT value FROM outer_work').get().value, 'retained');
  assert.deepEqual(listIncidentHistory(db, existing.id), existingHistory);
  assert.equal(listIncidents(db, { endpointId: endpoint.id }).items.length, 0);

  db.exec('DROP TRIGGER fail_link; BEGIN IMMEDIATE');
  try {
    applyIncidentObservation(db, trigger);
    assert.equal(db.isTransaction, true);
    db.exec('COMMIT');
  } finally {
    if (db.isTransaction) db.exec('ROLLBACK');
  }
  const [incident] = listIncidents(db, { endpointId: endpoint.id }).items;
  assert.equal(incident.triggeringCheck.id, trigger.id);
  assert.deepEqual(listIncidentHistory(db, incident.id).items.map(({ id }) => id), [first.id, trigger.id]);
  assert.deepEqual(listIncidentHistory(db, existing.id), existingHistory);
});

test('incident savepoint cleanup errors preserve the original error and caller transaction', (t) => {
  const { db, endpoint } = setup(t);
  const check = observe(db, endpoint, 1, 'fail');
  const original = new Error('injected original failure');
  const before = databaseSnapshot(db);
  for (const failingStatement of ['ROLLBACK TO SAVEPOINT', 'RELEASE SAVEPOINT']) {
    db.exec('BEGIN IMMEDIATE');
    const connection = {
      get isTransaction() { return db.isTransaction; },
      prepare() { throw original; },
      exec(sql) {
        if (sql.startsWith(failingStatement)) throw new Error('injected cleanup failure');
        db.exec(sql);
      },
    };
    try {
      assert.throws(() => applyIncidentObservation(connection, check), (error) => error === original);
      assert.equal(db.isTransaction, true);
    } finally {
      // A caller must roll back its transaction if savepoint cleanup itself fails.
      db.exec('ROLLBACK');
    }
    assert.deepEqual(databaseSnapshot(db), before);
  }
});

test('two failures open one episode and two passes resolve it, preserving the original evidence', (t) => {
  const { db, endpoint } = setup(t);
  const incident = openEpisode(db, endpoint);
  assert.equal(incident.openedAt, time(4));
  observe(db, endpoint, 5, 'fail');
  observe(db, endpoint, 6);
  assert.equal(listIncidents(db).items.length, 1);
  assert.equal(findIncident(db, incident.id).status, 'open');
  const recovery = observe(db, endpoint, 7);
  const resolved = findIncident(db, incident.id);
  assert.equal(resolved.status, 'resolved');
  assert.equal(resolved.resolvedAt, time(7));
  assert.equal(resolved.recoveryCheck.id, recovery.id);
  assert.deepEqual(resolved.triggeringCheck, incident.triggeringCheck);
  assert.deepEqual(listIncidentHistory(db, incident.id).items.map(({ checkSequence }) => checkSequence), [3, 4, 5, 6, 7]);
  observe(db, endpoint, 8, 'fail');
  observe(db, endpoint, 9, 'fail');
  assert.equal(listIncidents(db).items.length, 2);
  assert.equal(listIncidents(db, { status: 'open' }).items.length, 1);
});

test('initially unknown endpoints open after confirmed failures; evidence gaps and demo cannot recover them', (t) => {
  const { db, endpoint } = setup(t);
  observe(db, endpoint, 1, 'fail');
  assert.equal(listIncidents(db).items.length, 0);
  observe(db, endpoint, 2, 'fail');
  const { id } = listIncidents(db).items[0];
  let sequence = 3;
  for (const gap of ['policy_denied', 'cancelled', 'evaluation_error', 'scheduler_error']) {
    observe(db, endpoint, sequence++);
    observe(db, endpoint, sequence++, gap);
    assert.equal(findIncident(db, id).status, 'open');
  }
  observe(db, endpoint, sequence++, 'pass', { source: 'demo' });
  observe(db, endpoint, sequence++, 'pass', { source: 'demo' });
  assert.equal(findIncident(db, id).status, 'open');
  observe(db, endpoint, sequence++);
  assert.equal(findIncident(db, id).status, 'open');
  observe(db, endpoint, sequence);
  assert.equal(findIncident(db, id).status, 'resolved');
  assert.ok(listIncidentHistory(db, id).items.every(({ source }) => source === 'external'));
});

test('revision change supersedes without recovery and stale sequences cannot affect a newer episode', (t) => {
  const { db, endpoint } = setup(t);
  const old = openEpisode(db, endpoint);
  const revised = updateEndpoint(db, { ...endpoint, expectedStatus: 204 });
  assert.equal(findIncident(db, old.id).status, 'superseded');
  assert.equal(findIncident(db, old.id).resolvedAt, null);
  observe(db, endpoint, 99);
  observe(db, revised, 1, 'fail', { monitorRevision: 2 });
  observe(db, revised, 2, 'fail', { monitorRevision: 2 });
  const active = listIncidents(db, { status: 'open' }).items[0];
  assert.equal(active.monitorRevision, 2);
  assert.equal(observe(db, revised, 1, 'pass', { monitorRevision: 2 }).stateApplied, false);
  assert.equal(observe(db, endpoint, 100).stateApplied, false);
  assert.equal(findIncident(db, active.id).status, 'open');
  assert.deepEqual(listIncidentHistory(db, active.id).items.map(({ checkSequence }) => checkSequence), [1, 2]);
});

test('configuration change during active reservation supersedes incident and late completion stays unlinked', async (t) => {
  const { db, endpoint } = setup(t);
  const incident = openEpisode(db, endpoint);
  const claim = claimDueMonitors(db, { now: time(5), processToken: randomUUID(), includeExternal: true })
    .find(({ source }) => source === 'external');
  const entered = Promise.withResolvers();
  const pending = Promise.withResolvers();
  const runner = createMonitoringRunner(db, { wallNow: () => Date.parse(time(5)),
    externalAdapter: () => { entered.resolve(); return pending.promise; } });
  const execution = runner(claim);
  await entered.promise;
  updateEndpoint(db, { ...endpoint, expectedStatus: 204 });
  pending.resolve({ kind: 'response', status: 200, bodyText: '' });
  const result = await execution;
  assert.equal(result.status, 'completed');
  assert.equal(result.run.stateApplied, false);
  assert.equal(findIncident(db, incident.id).status, 'superseded');
  assert.equal(findIncident(db, incident.id).recoveryCheck, null);
  assert.equal(listIncidentHistory(db, incident.id).items.length, 2);
  assert.equal(db.prepare('SELECT incident_id FROM check_runs WHERE id = ?').get(claim.runId).incident_id, null);
  assert.equal(db.prepare('SELECT monitoring_state FROM endpoints WHERE id = ?').get(endpoint.id).monitoring_state, 'unknown');
});

test('disable, re-enable, delete and pruning preserve incident evidence', (t) => {
  const { db, endpoint } = setup(t);
  const incident = openEpisode(db, endpoint);
  const disabled = updateEndpoint(db, { ...endpoint, enabled: false });
  assert.equal(observe(db, endpoint, 5).stateApplied, false);
  assert.equal(findIncident(db, incident.id).status, 'open');
  const enabled = updateEndpoint(db, { ...disabled, enabled: true });
  observe(db, enabled, 1, 'pass', { monitorRevision: 3 });
  assert.equal(findIncident(db, incident.id).status, 'open');
  observe(db, enabled, 2, 'pass', { monitorRevision: 3 });
  assert.equal(findIncident(db, incident.id).status, 'resolved');
  observe(db, enabled, 3, 'fail', { monitorRevision: 3 });
  observe(db, enabled, 4, 'fail', { monitorRevision: 3 });
  const active = listIncidents(db, { status: 'open' }).items[0];
  deleteEndpoint(db, endpoint.id);
  assert.equal(observe(db, enabled, 5, 'pass', { monitorRevision: 3 }).stateApplied, false);
  pruneCheckRuns(db, time(100), 100);
  assert.equal(findIncident(db, active.id).status, 'open');
  assert.equal(listIncidentHistory(db, active.id).items.length, 2);
  assert.equal(findIncident(db, incident.id).status, 'resolved');
  assert.equal(listIncidentHistory(db, incident.id).items.length, 4);
});

test('reservation completion rolls back incident, history and health on error and retries once', (t) => {
  const { db, endpoint } = setup(t);
  observe(db, endpoint, 1, 'fail');
  const claim = claimDueMonitors(db, { now: time(2), processToken: randomUUID(), includeExternal: true })
    .find(({ source }) => source === 'external');
  const { source, monitorId, monitorRevision, checkSequence, runId, ownerToken, processToken } = claim;
  const request = { claim: { source, monitorId, monitorRevision, checkSequence, runId, ownerToken, processToken },
    evidence: evidence(2, 'fail'), finalizedAt: time(2), intervalMs: 60000 };
  db.exec("CREATE TRIGGER fail_incident BEFORE INSERT ON incidents BEGIN SELECT RAISE(ABORT, 'injected failure'); END");
  assert.throws(() => completeReservation(db, request), /injected failure/);
  assert.equal(db.prepare('SELECT count(*) AS n FROM check_runs').get().n, 1);
  assert.equal(db.prepare('SELECT consecutive_failures FROM endpoints').get().consecutive_failures, 1);
  assert.equal(db.prepare('SELECT count(*) AS n FROM monitoring_reservations WHERE run_id = ?').get(runId).n, 1);
  assert.equal(listIncidents(db).items.length, 0);
  db.exec('DROP TRIGGER fail_incident');
  assert.equal(completeReservation(db, request).status, 'completed');
  assert.equal(completeReservation(db, request).status, 'already_completed');
  assert.equal(listIncidents(db).items.length, 1);
  assert.equal(listIncidents(db).items[0].triggeringCheck.id, runId);
});

test('runner incident transitions use external evaluator evidence and leave the offline demo isolated', async (t) => {
  const { db, endpoint } = setup(t);
  const processToken = randomUUID();
  let clock = Date.parse(time(1));
  let status = 500;
  const runner = createMonitoringRunner(db, { wallNow: () => clock,
    externalAdapter: async () => ({ kind: 'response', status, bodyText: '' }) });
  for (let sequence = 1; sequence <= 4; sequence++) {
    if (sequence === 3) status = 200;
    const claims = claimDueMonitors(db, { now: new Date(clock).toISOString(), processToken, includeExternal: true });
    assert.equal(claims.length, 2);
    const results = await Promise.all(claims.map((claim) => runner(claim)));
    assert.ok(results.every(({ status }) => status === 'completed'));
    clock += 60000;
  }
  const incident = listIncidents(db).items[0];
  assert.equal(incident.endpointId, endpoint.id);
  assert.equal(incident.status, 'resolved');
  assert.equal(incident.triggeringCheck.outcome, 'fail');
  assert.equal(incident.recoveryCheck.outcome, 'pass');
  assert.equal(listIncidentHistory(db, incident.id).items.length, 4);
  assert.equal(db.prepare("SELECT count(*) AS n FROM check_runs WHERE source = 'demo' AND incident_id IS NOT NULL").get().n, 0);
});

test('resolution and linked history roll back if reservation release fails', (t) => {
  const { db, endpoint } = setup(t);
  const incident = openEpisode(db, endpoint);
  observe(db, endpoint, 5);
  const before = listIncidentHistory(db, incident.id);
  const claim = claimDueMonitors(db, { now: time(6), processToken: randomUUID(), includeExternal: true })
    .find(({ source }) => source === 'external');
  const { source, monitorId, monitorRevision, checkSequence, runId, ownerToken, processToken } = claim;
  const request = { claim: { source, monitorId, monitorRevision, checkSequence, runId, ownerToken, processToken },
    evidence: evidence(6, 'pass'), finalizedAt: time(6), intervalMs: 60000 };
  db.exec("CREATE TRIGGER fail_release BEFORE DELETE ON monitoring_reservations WHEN OLD.source = 'external' BEGIN SELECT RAISE(ABORT, 'injected release failure'); END");
  assert.throws(() => completeReservation(db, request), /injected release failure/);
  assert.equal(findIncident(db, incident.id).status, 'open');
  assert.deepEqual(listIncidentHistory(db, incident.id), before);
  assert.equal(db.prepare('SELECT consecutive_successes FROM endpoints').get().consecutive_successes, 1);
  assert.ok(db.prepare('SELECT run_id FROM monitoring_reservations WHERE run_id = ?').get(runId));
  db.exec('DROP TRIGGER fail_release');
  assert.equal(completeReservation(db, request).status, 'completed');
  assert.equal(findIncident(db, incident.id).recoveryCheck.id, runId);
});

test('version 3 upgrade preserves checks, rolls back failure and retains incidents on reopen', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'incidents-'));
  const path = join(dir, 'test.sqlite');
  let db = openDatabase(path);
  t.after(() => { if (db.isOpen) db.close(); rmSync(dir, { recursive: true, force: true }); });
  for (const file of ['001_create_endpoints.sql', '002_create_monitoring_history.sql', '003_create_monitoring_reservations.sql']) {
    db.exec(readFileSync(new URL('../src/db/migrations/' + file, import.meta.url), 'utf8'));
  }
  db.exec('PRAGMA user_version = 3');
  const endpoint = insertEndpoint(db, config);
  observe(db, endpoint, 1, 'fail');
  const failure = { prepare: (sql) => db.prepare(sql), get isTransaction() { return db.isTransaction; },
    exec(sql) { if (sql === 'COMMIT') throw new Error('injected commit failure'); db.exec(sql); } };
  assert.throws(() => migrateDatabase(failure), /injected commit failure/);
  assert.equal(db.prepare('PRAGMA user_version').get().user_version, 3);
  assert.equal(db.prepare("SELECT name FROM sqlite_schema WHERE name = 'incidents'").get(), undefined);
  migrateDatabase(db);
  observe(db, endpoint, 2, 'fail');
  const incident = listIncidents(db).items[0];
  db.close();
  db = openDatabase(path);
  migrateDatabase(db);
  assert.deepEqual(findIncident(db, incident.id), incident);
  assert.equal(listIncidentHistory(db, incident.id).items.length, 2);
  assert.equal(db.prepare('PRAGMA user_version').get().user_version, 4);
});

test('incident HTTP API validates filters and IDs, paginates history and preserves safe evidence', async (t) => {
  const { db, endpoint } = setup(t);
  const incident = openEpisode(db, endpoint);
  const gate = createDatabaseAccessGate();
  let admitted = 0;
  const databaseGate = { run: (operation) => gate.run(() => { admitted++; return operation(); }) };
  const server = createServer(createApp(db, new Set(), { databaseGate }));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const base = `http://127.0.0.1:${server.address().port}/api/incidents`;
  const request = async (suffix, status = 200) => {
    const response = await fetch(base + suffix);
    assert.equal(response.status, status);
    return response.json();
  };
  assert.deepEqual((await request('?status=open&endpointId=' + endpoint.id)).items, [incident]);
  assert.deepEqual((await request('?status=resolved')).items, []);
  assert.deepEqual((await request('?offset=1&limit=1')).items, []);
  assert.deepEqual(await request('/' + incident.id), incident);
  const first = await request('/' + incident.id + '/history?limit=1');
  assert.equal(first.hasMore, true);
  assert.equal(first.items[0].checkSequence, 3);
  const last = await request('/' + incident.id + '/history?limit=1&offset=1');
  assert.equal(last.hasMore, false);
  assert.equal(last.items[0].checkSequence, 4);
  assert.deepEqual(last.items[0].diagnostics, [{ code: 'HTTP_STATUS_MISMATCH' }]);
  for (const path of ['?limit=0', '?limit=101', '?offset=-1', '?status=no', '?endpointId=bad', '?limit=1&limit=2', '?unknown=x', '/bad', '/' + incident.id + '?extra=1']) {
    assert.equal((await request(path, 400)).error.code, 'INVALID_INPUT');
  }
  assert.equal((await request('/' + randomUUID(), 404)).error.code, 'NOT_FOUND');
  assert.equal((await request('/' + randomUUID() + '/history', 404)).error.code, 'NOT_FOUND');
  const beforeFence = admitted;
  gate.fence();
  for (const path of ['', '/' + incident.id, '/' + incident.id + '/history']) {
    assert.equal((await request(path, 500)).error.code, 'INTERNAL_ERROR');
  }
  assert.equal(admitted, beforeFence);
});
