import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, rmdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { openDatabase } from '../src/db/database.js';
import { deleteEndpoint, insertEndpoint, updateEndpoint } from '../src/db/endpoints.js';
import { migrateDatabase } from '../src/db/migrate.js';
import { appendCheckRun } from '../src/db/monitoring.js';
import {
  claimDueMonitors, completeReservation, listDueMonitors, recoverExpiredReservations, releaseReservation,
} from '../src/db/monitoring-schedule.js';

const now = '2200-01-01T00:00:00.000Z';
const expiry = '2200-01-01T00:00:30.000Z';
const deferred = '2200-01-01T00:00:35.000Z';
const demoId = 'e0d42712-99df-4a91-8db7-86c02a253e45';
const configuration = {
  name: 'Example', url: 'https://api.example.test/', method: 'GET', expectedStatus: 200,
  maxResponseTimeMs: 750, jsonExpectations: [], enabled: true,
};

function setup(t, path = ':memory:') {
  const db = openDatabase(path);
  t.after(() => { if (db.isOpen) db.close(); });
  return db;
}

function versionTwo(db) {
  for (const migration of ['001_create_endpoints', '002_create_monitoring_history']) {
    db.exec(readFileSync(new URL('../src/db/migrations/' + migration + '.sql', import.meta.url), 'utf8'));
  }
  db.exec('PRAGMA user_version = 2');
}

function schedule(db, id) {
  return { ...db.prepare(
    'SELECT last_reserved_check_sequence AS reserved, last_applied_check_sequence AS applied, '
    + 'monitor_revision AS revision, next_check_at AS due, monitoring_state AS health, '
    + 'consecutive_successes AS successes, consecutive_failures AS failures FROM endpoints WHERE id = ?',
  ).get(id) };
}

function result(db, id, checkSequence, overrides = {}) {
  return appendCheckRun(db, {
    id: randomUUID(), endpointId: id, source: 'external', monitorRevision: 1, checkSequence,
    endpointName: 'Example', startedAt: now, completedAt: now, elapsedMs: 0, httpStatus: 200,
    outcome: 'pass', diagnostics: [], ...overrides,
  });
}

function finish(db, reservation) {
  const { source, monitorId, monitorRevision, checkSequence } = reservation;
  return completeReservation(db, {
    claim: { ...owner(reservation), source, monitorId, monitorRevision, checkSequence },
    evidence: {
      startedAt: now, completedAt: now, elapsedMs: 0, httpStatus: 200, outcome: 'pass', diagnostics: [],
    },
    finalizedAt: now,
    intervalMs: 60000,
  });
}

function owner(claim) {
  const { runId, ownerToken, processToken } = claim;
  return { runId, ownerToken, processToken };
}

function fileFixture(t) {
  const directory = mkdtempSync(join(tmpdir(), 'scheduler-claims-'));
  const path = join(directory, 'test.sqlite');
  const connections = [];
  t.after(() => {
    for (const db of connections) if (db.isOpen) db.close();
    rmSync(path, { force: true });
    rmdirSync(directory);
  });
  return () => {
    const db = openDatabase(path);
    connections.push(db);
    return db;
  };
}

test('migration 003 backfills the current revision from both applied and retained sequences', (t) => {
  const db = setup(t);
  versionTwo(db);
  const first = insertEndpoint(db, configuration);
  const second = insertEndpoint(db, configuration);
  result(db, first.id, 8);
  result(db, first.id, 12, { outcome: 'superseded' });
  result(db, first.id, 99, { monitorRevision: 2 });
  result(db, second.id, 9);
  db.exec('DELETE FROM check_runs WHERE check_sequence = 9');
  result(db, demoId, 15, { source: 'demo' });
  result(db, demoId, 20, { source: 'demo', monitorRevision: 2 });

  migrateDatabase(db);
  assert.equal(db.prepare('PRAGMA user_version').get().user_version, 4);
  assert.equal(schedule(db, first.id).reserved, 12);
  assert.equal(schedule(db, first.id).applied, 8);
  assert.equal(schedule(db, second.id).reserved, 9);
  const claims = claimDueMonitors(db, { now, processToken: randomUUID(), includeExternal: true });
  assert.equal(claims.find((claim) => claim.monitorId === first.id).checkSequence, 13);
  assert.equal(claims.find((claim) => claim.monitorId === second.id).checkSequence, 10);
  assert.equal(claims.find((claim) => claim.source === 'demo').checkSequence, 16);
});

test('migration 003 rolls back its tables, trigger and schema version on commit failure', (t) => {
  const db = setup(t);
  versionTwo(db);
  const endpoint = insertEndpoint(db, configuration);
  const triggerSql = () => db.prepare(
    "SELECT sql FROM sqlite_schema WHERE name = 'endpoints_refresh_monitor_revision'",
  ).get().sql;
  const originalTrigger = triggerSql();
  const failingConnection = {
    prepare: (sql) => db.prepare(sql),
    get isTransaction() { return db.isTransaction; },
    exec(sql) {
      if (sql === 'COMMIT') {
        assert.equal(db.prepare('PRAGMA user_version').get().user_version, 4);
        assert.equal(schedule(db, endpoint.id).reserved, 0);
        throw new Error('Simulated migration commit failure');
      }
      db.exec(sql);
    },
  };
  assert.throws(() => migrateDatabase(failingConnection), /Simulated migration commit failure/);
  assert.equal(db.isTransaction, false);
  assert.equal(db.prepare('PRAGMA user_version').get().user_version, 2);
  assert.equal(db.prepare("SELECT count(*) AS count FROM sqlite_schema WHERE name IN "
    + "('monitoring_reservations', 'monitoring_demo_schedule', "
    + "'check_runs_sync_external_sequence', 'check_runs_sync_demo_sequence', "
    + "'check_runs_guard_reservation_identity')").get().count, 0);
  assert.equal(db.prepare('PRAGMA table_info(endpoints)').all()
    .some(({ name }) => name === 'last_reserved_check_sequence'), false);
  assert.equal(triggerSql(), originalTrigger);
});

test('two connections contend atomically and share three slots without duplicate claims', (t) => {
  const open = fileFixture(t);
  const first = open();
  const second = open();
  migrateDatabase(first);
  for (let i = 0; i < 4; i++) insertEndpoint(first, configuration);
  insertEndpoint(first, { ...configuration, enabled: false });
  const options = { now, includeExternal: true, processToken: randomUUID() };
  const competing = { ...options, processToken: randomUUID() };
  assert.deepEqual(listDueMonitors(first, { now }).map(({ source }) => source), ['demo']);
  assert.equal(listDueMonitors(first, { now, includeExternal: true, limit: 1 }).length, 1);
  assert.equal(listDueMonitors(first, { now, includeExternal: true }).length, 3);

  const withContention = {
    prepare: (sql) => first.prepare(sql),
    get isTransaction() { return first.isTransaction; },
    exec(sql) {
      if (sql === 'COMMIT') {
        assert.throws(() => claimDueMonitors(second, competing), /database is locked/i);
        assert.equal(second.isTransaction, false);
        assert.equal(second.prepare('SELECT count(*) AS count FROM monitoring_reservations').get().count, 0);
      }
      first.exec(sql);
    },
  };
  const [demo] = claimDueMonitors(withContention, { now, processToken: options.processToken });
  const external = claimDueMonitors(second, competing);
  assert.equal(external.length, 2);
  assert.ok(external.every((claim) => claim.source === 'external'));
  assert.equal(new Set(external.map((claim) => claim.monitorId)).size, 2);
  assert.deepEqual(claimDueMonitors(first, options), []);
  assert.equal(releaseReservation(first, owner(demo)), true);
  const [next] = claimDueMonitors(first, { ...options, limit: 1 });
  assert.ok(!external.some((claim) => claim.monitorId === next.monitorId));
  assert.equal(first.isTransaction, false);
});

test('revision changes reset counters and a claim still blocks the newer revision', (t) => {
  const db = setup(t);
  migrateDatabase(db);
  const endpoint = insertEndpoint(db, configuration);
  const options = { now, includeExternal: true, processToken: randomUUID() };
  const [demo, external] = claimDueMonitors(db, options).sort((a, b) => a.source.localeCompare(b.source));
  assert.equal(external.monitorId, endpoint.id);
  assert.equal(external.checkSequence, 1);
  const renamed = updateEndpoint(db, { ...endpoint, name: 'Renamed' });
  assert.equal(schedule(db, endpoint.id).reserved, 1);
  updateEndpoint(db, { ...renamed, expectedStatus: 204 });
  assert.equal(schedule(db, endpoint.id).revision, 2);
  assert.equal(schedule(db, endpoint.id).reserved, 0);
  assert.deepEqual(claimDueMonitors(db, options), []);
  const stale = finish(db, external);
  assert.equal(stale.status, 'completed');
  assert.equal(stale.run.stateApplied, false);
  assert.equal(schedule(db, endpoint.id).reserved, 0);
  assert.equal(schedule(db, endpoint.id).applied, 0);
  assert.equal(schedule(db, endpoint.id).health, 'unknown');
  assert.equal(releaseReservation(db, owner(external)), false);
  const [replacement] = claimDueMonitors(db, options);
  assert.equal(replacement.monitorRevision, 2);
  assert.equal(replacement.checkSequence, 1);
  assert.equal(releaseReservation(db, owner(external)), false);
  assert.equal(releaseReservation(db, { ...owner(replacement), ownerToken: demo.ownerToken }), false);
  assert.equal(releaseReservation(db, { ...owner(replacement), processToken: randomUUID() }), false);
  assert.equal(releaseReservation(db, owner(replacement)), true);
});

test('recovery respects expiration and process ownership, preserves health, and spends the sequence', (t) => {
  const db = setup(t);
  versionTwo(db);
  const endpoint = insertEndpoint(db, configuration);
  result(db, endpoint.id, 1);
  result(db, endpoint.id, 2);
  migrateDatabase(db);
  const old = randomUUID();
  const current = randomUUID();
  const [demo] = claimDueMonitors(db, { now, processToken: current });
  const [claim] = claimDueMonitors(db, { now, includeExternal: true, processToken: old });
  assert.equal(claim.checkSequence, 3);
  const before = schedule(db, endpoint.id);
  assert.equal(before.health, 'healthy');
  assert.equal(before.successes, 2);
  assert.equal(recoverExpiredReservations(db, { now: '2200-01-01T00:00:29.999Z', processToken: current }), 0);
  assert.equal(recoverExpiredReservations(db, { now: expiry, processToken: current, limit: 1 }), 1);
  assert.deepEqual(schedule(db, endpoint.id), { ...before, due: deferred });
  assert.equal(db.prepare('SELECT count(*) AS count FROM check_runs').get().count, 2);
  assert.deepEqual(claimDueMonitors(db, { now: expiry, includeExternal: true, processToken: current }), []);
  const [replacement] = claimDueMonitors(db, { now: deferred, includeExternal: true, processToken: current });
  assert.equal(replacement.checkSequence, 4);
  assert.equal(releaseReservation(db, owner(claim)), false);
  assert.equal(releaseReservation(db, owner(demo)), true);
});

test('recovery does not defer edited, disabled or deleted monitors', (t) => {
  const db = setup(t);
  migrateDatabase(db);
  const endpoints = Array.from({ length: 3 }, () => insertEndpoint(db, configuration));
  db.prepare('UPDATE monitoring_demo_schedule SET next_check_at = ?').run(deferred);
  const old = randomUUID();
  const claims = claimDueMonitors(db, { now, includeExternal: true, processToken: old });
  assert.equal(claims.length, 3);
  const [edited, disabled, deleted] = claims.map(({ monitorId }) =>
    endpoints.find((endpoint) => endpoint.id === monitorId));
  updateEndpoint(db, { ...edited, expectedStatus: 204 });
  updateEndpoint(db, { ...disabled, enabled: false });
  deleteEndpoint(db, deleted.id);
  const originalEdited = schedule(db, edited.id);
  const originalDisabled = schedule(db, disabled.id);
  assert.equal(recoverExpiredReservations(db, { now: expiry, processToken: randomUUID() }), 3);
  assert.deepEqual(schedule(db, edited.id), originalEdited);
  assert.deepEqual(schedule(db, disabled.id), originalDisabled);
  assert.equal(db.prepare('SELECT id FROM endpoints WHERE id = ?').get(deleted.id), undefined);
  assert.equal(db.prepare('SELECT count(*) AS count FROM check_runs').get().count, 0);
});

test('a failed batch claim rolls back its reservations and allocated counters', (t) => {
  const db = setup(t);
  migrateDatabase(db);
  const endpoint = insertEndpoint(db, configuration);
  db.exec(`CREATE TRIGGER reject_demo_reservation BEFORE INSERT ON monitoring_reservations
    WHEN NEW.source = 'demo' BEGIN SELECT RAISE(ABORT, 'Simulated claim failure'); END`);
  db.prepare('UPDATE endpoints SET next_check_at = ? WHERE id = ?')
    .run('2000-01-01T00:00:00.000Z', endpoint.id);
  const options = { now, processToken: randomUUID(), includeExternal: true };

  assert.throws(() => claimDueMonitors(db, options), /Simulated claim failure/);
  assert.equal(db.isTransaction, false);
  assert.equal(db.prepare('SELECT count(*) AS count FROM monitoring_reservations').get().count, 0);
  assert.equal(schedule(db, endpoint.id).reserved, 0);
  db.exec('DROP TRIGGER reject_demo_reservation');
  assert.deepEqual(claimDueMonitors(db, options).map(({ checkSequence }) => checkSequence), [1, 1]);
});

test('demo identity and allocated sequence survive reopening without scheduling external records', (t) => {
  const open = fileFixture(t);
  const db = open();
  migrateDatabase(db);
  insertEndpoint(db, configuration);
  const old = randomUUID();
  const [claim] = claimDueMonitors(db, { now, processToken: old });
  assert.equal(claim.monitorId, demoId);
  assert.equal(claim.checkSequence, 1);
  assert.equal(Object.hasOwn(claim, 'endpoint'), false);
  db.close();

  const reopened = open();
  migrateDatabase(reopened);
  const current = randomUUID();
  assert.deepEqual(claimDueMonitors(reopened, { now, processToken: current }), []);
  assert.equal(recoverExpiredReservations(reopened, { now: expiry, processToken: current }), 1);
  assert.deepEqual(claimDueMonitors(reopened, { now: expiry, processToken: current }), []);
  const [next] = claimDueMonitors(reopened, { now: deferred, processToken: current });
  assert.equal(next.monitorId, claim.monitorId);
  assert.equal(next.checkSequence, 2);
});

test('standalone external and demo observations advance the next claim after migrating', (t) => {
  const db = setup(t);
  versionTwo(db);
  const endpoint = insertEndpoint(db, configuration);
  migrateDatabase(db);

  result(db, endpoint.id, 4);
  result(db, demoId, 7, { source: 'demo' });
  const claims = claimDueMonitors(db, { now, includeExternal: true, processToken: randomUUID() });
  assert.equal(claims.find(({ source }) => source === 'external').checkSequence, 5);
  assert.equal(claims.find(({ source }) => source === 'demo').checkSequence, 8);
  assert.equal(schedule(db, endpoint.id).applied, 4);
});

test('duplicate, invalid and older standalone observations cannot move the sequence floor incorrectly', (t) => {
  const db = setup(t);
  migrateDatabase(db);
  const endpoint = insertEndpoint(db, configuration);
  const external = result(db, endpoint.id, 5);
  const demo = result(db, demoId, 6, { source: 'demo' });
  assert.throws(() => result(db, endpoint.id, 99, { id: external.id }), /UNIQUE constraint failed/);
  assert.throws(() => result(db, demoId, 99, { id: demo.id, source: 'demo' }), /UNIQUE constraint failed/);
  assert.throws(() => result(db, endpoint.id, 100, { httpStatus: null }), { name: 'ZodError' });

  assert.equal(result(db, endpoint.id, 3).stateApplied, false);
  result(db, demoId, 2, { source: 'demo' });
  assert.equal(schedule(db, endpoint.id).reserved, 5);
  assert.equal(schedule(db, endpoint.id).applied, 5);
  assert.equal(schedule(db, endpoint.id).successes, 1);
  assert.equal(db.prepare('SELECT count(*) AS count FROM check_runs').get().count, 4);

  // The durable counter survives deletion of the observation that advanced it.
  db.prepare('DELETE FROM check_runs WHERE id = ?').run(demo.id);
  const [claim] = claimDueMonitors(db, { now, processToken: randomUUID() });
  assert.equal(claim.checkSequence, 7);
});

test('release spends a claimed sequence even when no observation was written', (t) => {
  const db = setup(t);
  migrateDatabase(db);
  const endpoint = insertEndpoint(db, configuration);
  const options = { now, includeExternal: true, processToken: randomUUID() };
  for (const claim of claimDueMonitors(db, options)) {
    assert.equal(claim.checkSequence, 1);
    assert.equal(releaseReservation(db, owner(claim)), true);
  }
  const next = claimDueMonitors(db, options);
  assert.deepEqual(new Map(next.map(({ monitorId, checkSequence }) => [monitorId, checkSequence])),
    new Map([[endpoint.id, 2], [demoId, 2]]));
  assert.equal(schedule(db, endpoint.id).applied, 0);
  assert.equal(db.prepare('SELECT count(*) AS count FROM check_runs').get().count, 0);
});

for (const source of ['external', 'demo']) {
  test(source + ' reservation rejects conflicting history and accepts its original run identity', (t) => {
    const db = setup(t);
    migrateDatabase(db);
    const endpoint = insertEndpoint(db, configuration);
    const monitorId = source === 'demo' ? demoId : endpoint.id;
    result(db, monitorId, 2, { source });
    const claim = claimDueMonitors(db, {
      now, includeExternal: true, processToken: randomUUID(),
    }).find((candidate) => candidate.source === source);
    assert.equal(claim.checkSequence, 3);

    const currentState = () => source === 'external' ? schedule(db, monitorId) : {
      ...db.prepare('SELECT last_reserved_check_sequence, next_check_at FROM monitoring_demo_schedule').get(),
    };
    const before = currentState();
    assert.throws(() => result(db, monitorId, claim.checkSequence, { source }),
      /conflicts with an active monitoring reservation/);
    assert.throws(() => result(db, monitorId, claim.checkSequence + 1, { source, id: claim.runId }),
      /conflicts with an active monitoring reservation/);
    assert.deepEqual(currentState(), before);
    assert.equal(db.prepare('SELECT count(*) AS count FROM check_runs').get().count, 1);

    assert.equal(result(db, monitorId, 1, { source }).stateApplied, false);
    assert.deepEqual(currentState(), before);
    const completed = finish(db, claim);
    assert.equal(completed.status, 'completed');
    const original = completed.run;
    assert.equal(original.id, claim.runId);
    assert.equal(original.stateApplied, source === 'external');
    assert.equal(db.prepare('SELECT count(*) AS count FROM check_runs').get().count, 3);
    if (source === 'external') {
      assert.equal(schedule(db, monitorId).applied, 3);
      assert.equal(schedule(db, monitorId).successes, 2);
    } else {
      assert.deepEqual(currentState(), { ...before, next_check_at: '2200-01-01T00:01:00.000Z' });
    }
    assert.equal(releaseReservation(db, owner(claim)), false);
  });
}

test('startup refuses a draft version 3 without silently changing schema or records', (t) => {
  const db = setup(t);
  versionTwo(db);
  db.exec(readFileSync(new URL('../src/db/migrations/003_create_monitoring_reservations.sql', import.meta.url), 'utf8'));
  db.exec('PRAGMA user_version = 3');
  const endpoint = insertEndpoint(db, configuration);
  const recorded = result(db, endpoint.id, 7);
  const before = schedule(db, endpoint.id);
  db.exec('DROP TRIGGER check_runs_guard_reservation_identity');
  assert.throws(() => migrateDatabase(db), /Incomplete monitoring migration 003/);
  db.exec('DROP TRIGGER check_runs_sync_external_sequence; DROP TRIGGER check_runs_sync_demo_sequence');
  assert.throws(() => migrateDatabase(db), /Incomplete monitoring migration 003/);
  assert.equal(db.isTransaction, false);
  assert.equal(db.prepare('PRAGMA user_version').get().user_version, 3);
  assert.equal(db.prepare("SELECT name FROM sqlite_schema WHERE name = 'incidents'").get(), undefined);
  assert.equal(db.prepare('SELECT check_sequence FROM check_runs WHERE id = ?')
    .get(recorded.id).check_sequence, 7);
  assert.deepEqual(schedule(db, endpoint.id), before);
  assert.equal(db.prepare("SELECT count(*) AS count FROM sqlite_schema WHERE type = 'trigger' "
    + "AND tbl_name = 'check_runs'").get().count, 0);
});
