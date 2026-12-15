import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { openDatabase } from '../src/db/database.js';
import { deleteEndpoint, insertEndpoint, updateEndpoint } from '../src/db/endpoints.js';
import { migrateDatabase } from '../src/db/migrate.js';
import * as monitoring from '../src/db/monitoring.js';
import * as monitoringSchedule from '../src/db/monitoring-schedule.js';
import {
  claimDueMonitors, completeReservation, recoverExpiredReservations,
} from '../src/db/monitoring-schedule.js';

const { appendCheckRun, listEndpointCheckRuns } = monitoring;
const now = '2200-01-01T00:00:00.000Z';
const completedAt = '2200-01-01T00:00:01.000Z';
const finalizedAt = '2200-01-01T00:00:05.000Z';
const nextCheckAt = '2200-01-01T00:01:05.000Z';
const expiredAt = '2200-01-01T00:00:30.000Z';
const configuration = {
  name: 'Original name', url: 'https://api.example.test/', method: 'GET', expectedStatus: 200,
  maxResponseTimeMs: 750, jsonExpectations: [], enabled: true,
};
const pass = { startedAt: now, completedAt, elapsedMs: 200, httpStatus: 200, outcome: 'pass', diagnostics: [] };
const failure = {
  ...pass, outcome: 'fail', httpStatus: 500, diagnostics: [{ code: 'HTTP_STATUS_MISMATCH' }],
};

function setup(t) {
  const db = openDatabase(':memory:');
  t.after(() => db.close());
  migrateDatabase(db);
  const endpoint = insertEndpoint(db, configuration);
  const processToken = randomUUID();
  const claims = claimDueMonitors(db, { now, processToken, includeExternal: true });
  return { db, endpoint, processToken, external: claims.find(({ source }) => source === 'external'),
    demo: claims.find(({ source }) => source === 'demo') };
}

function input(reservation, evidence = pass) {
  const { runId, ownerToken, processToken, source, monitorId, monitorRevision, checkSequence } = reservation;
  return {
    claim: { runId, ownerToken, processToken, source, monitorId, monitorRevision, checkSequence },
    evidence, finalizedAt, intervalMs: 60000,
  };
}

function tables(db) {
  return [
    db.prepare('SELECT * FROM endpoints ORDER BY id').all(),
    db.prepare('SELECT * FROM monitoring_demo_schedule').all(),
    db.prepare('SELECT * FROM monitoring_reservations ORDER BY source, monitor_id').all(),
    db.prepare('SELECT * FROM check_runs ORDER BY id').all(),
  ];
}

function endpointState(db, endpoint) {
  return db.prepare('SELECT * FROM endpoints WHERE id = ?').get(endpoint.id);
}

function observation(claim, fields = {}) {
  return {
    ...pass, id: claim.runId, source: claim.source, endpointId: claim.monitorId,
    monitorRevision: claim.monitorRevision, checkSequence: claim.checkSequence,
    endpointName: claim.endpointName, ...fields,
  };
}

function seedDuplicateHistory(db, claim) {
  // Inject pre-existing history directly so the public API cannot create this inconsistent state.
  const run = observation(claim);
  db.prepare(
    'INSERT INTO check_runs (id, endpoint_id, source, monitor_revision, check_sequence, endpoint_name, '
    + 'started_at, completed_at, elapsed_ms, http_status, outcome, diagnostics, state_applied) '
    + "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pass', '[]', 0)",
  ).run(run.id, run.endpointId, run.source, run.monitorRevision, run.checkSequence, run.endpointName,
    run.startedAt, run.completedAt, run.elapsedMs, run.httpStatus);
}

test('the transaction writer is private to the monitoring persistence module', () => {
  assert.equal(Object.hasOwn(monitoring, 'insertCheckRunInTransaction'), false);
  assert.equal(Object.hasOwn(monitoringSchedule, 'insertCheckRunInTransaction'), false);
});

test('completion saves the reserved identity and advances the external schedule exactly once', (t) => {
  const { db, endpoint, external, demo } = setup(t);
  updateEndpoint(db, { ...endpoint, name: 'Renamed during execution' });
  const result = completeReservation(db, input(external));
  assert.deepEqual(result, { status: 'completed', run: { ...observation(external), stateApplied: true } });
  const state = endpointState(db, endpoint);
  assert.equal(state.next_check_at, nextCheckAt);
  assert.equal(state.consecutive_successes, 1);
  assert.equal(state.last_applied_check_sequence, external.checkSequence);
  assert.deepEqual(db.prepare('SELECT run_id FROM monitoring_reservations').all().map(({ run_id }) => run_id),
    [demo.runId]);

  const beforeRetry = tables(db);
  assert.deepEqual(completeReservation(db, { ...input(external), finalizedAt: nextCheckAt }),
    { status: 'already_completed' });
  assert.deepEqual(tables(db), beforeRetry);
  const mismatched = input(external);
  mismatched.claim.checkSequence++;
  assert.deepEqual(completeReservation(db, mismatched), { status: 'stale_claim' });
  assert.deepEqual(tables(db), beforeRetry);
});

test('wrong claim identity or ownership leaves all tables unchanged', (t) => {
  const { db, external, demo } = setup(t);
  const before = tables(db);
  for (const changes of [
    { ownerToken: randomUUID() }, { processToken: randomUUID() }, { runId: randomUUID() },
    { monitorId: randomUUID() }, { monitorRevision: 2 }, { checkSequence: 2 }, { source: 'demo' },
    { runId: demo.runId },
  ]) {
    const request = input(external);
    Object.assign(request.claim, changes);
    assert.deepEqual(completeReservation(db, request), { status: 'stale_claim' }, JSON.stringify(changes));
    assert.deepEqual(tables(db), before);
  }
});

test('invalid evidence, identity and finalization values are rejected before starting a transaction', (t) => {
  const { db, external } = setup(t);
  const before = tables(db);
  const noTransaction = { exec() { assert.fail('Validation must precede the transaction'); } };
  for (const changes of [
    { elapsedMs: NaN }, { elapsedMs: -1 }, { httpStatus: null }, { startedAt: 'not-a-date' },
    { startedAt: finalizedAt }, { completedAt: 'invalid' }, { diagnostics: [{ code: 'INVALID_BODY_TYPE' }] },
    { diagnostics: [{ code: 'HTTP_STATUS_MISMATCH', data: 'private' }] },
    { endpointName: 'Caller supplied' }, { endpointId: randomUUID() }, { outcome: 'scheduler_error' },
  ]) {
    assert.throws(() => completeReservation(noTransaction, input(external, { ...pass, ...changes })),
      { name: 'ZodError' });
  }
  for (const changes of [
    { finalizedAt: 'invalid' }, { intervalMs: 0 },
    { claim: { ...input(external).claim, processToken: 'invalid' } },
  ]) {
    assert.throws(() => completeReservation(noTransaction, { ...input(external), ...changes }),
      { name: 'ZodError' });
  }
  assert.deepEqual(tables(db), before);
});

test('early finalization is rejected before starting a transaction and leaves every table unchanged', (t) => {
  const { db, external } = setup(t);
  const before = tables(db);
  const request = { ...input(external), finalizedAt: now };
  const isFinalizationError = (error) => error.name === 'ZodError'
    && error.issues.some(({ path }) => path.length === 1 && path[0] === 'finalizedAt');
  const noTransaction = { exec() { assert.fail('Validation must precede the transaction'); } };
  assert.throws(() => completeReservation(noTransaction, request), isFinalizationError);
  assert.throws(() => completeReservation(db, request), isFinalizationError);
  assert.deepEqual(tables(db), before);
});

for (const [timing, finalization, due] of [
  ['at', completedAt, '2200-01-01T00:01:01.000Z'],
  ['after', finalizedAt, nextCheckAt],
]) {
  test('finalization ' + timing + ' observation completion is accepted', (t) => {
    const { db, endpoint, external } = setup(t);
    assert.equal(completeReservation(db, { ...input(external), finalizedAt: finalization }).status, 'completed');
    assert.equal(endpointState(db, endpoint).next_check_at, due);
  });
}

for (const [name, changeEndpoint] of [
  ['revised', (db, endpoint) => updateEndpoint(db, { ...endpoint, expectedStatus: 204 })],
  ['disabled', (db, endpoint) => updateEndpoint(db, { ...endpoint, enabled: false })],
  ['deleted', (db, endpoint) => deleteEndpoint(db, endpoint.id)],
]) {
  test(name + ' endpoint completion preserves history without changing current scheduling or health', (t) => {
    const { db, endpoint, external } = setup(t);
    changeEndpoint(db, endpoint);
    const before = endpointState(db, endpoint);
    const result = completeReservation(db, input(external));
    assert.deepEqual(result, { status: 'completed', run: { ...observation(external), stateApplied: false } });
    assert.deepEqual(listEndpointCheckRuns(db, endpoint.id), [result.run]);
    assert.deepEqual(endpointState(db, endpoint), before);
    assert.equal(db.prepare('SELECT 1 FROM monitoring_reservations WHERE run_id = ?').get(external.runId),
      undefined);
  });
}

test('an older sequence remains history and cannot advance the next due time', (t) => {
  const { db, endpoint, external } = setup(t);
  appendCheckRun(db, observation(external, { id: randomUUID(), checkSequence: external.checkSequence + 1 }));
  const before = endpointState(db, endpoint);
  assert.equal(completeReservation(db, input(external, failure)).run.stateApplied, false);
  assert.deepEqual(endpointState(db, endpoint), before);
  assert.equal(listEndpointCheckRuns(db, endpoint.id).length, 2);
});

test('a recovered callback cannot create history or release a replacement claim', (t) => {
  const { db, external } = setup(t);
  const processToken = randomUUID();
  assert.equal(recoverExpiredReservations(db, { now: expiredAt, processToken }), 2);
  const afterRecovery = tables(db);
  assert.deepEqual(completeReservation(db, input(external)), { status: 'stale_claim' });
  assert.deepEqual(tables(db), afterRecovery);

  const at = '2200-01-01T00:00:35.000Z';
  const replacement = claimDueMonitors(db, { now: at, processToken, includeExternal: true })
    .find(({ source }) => source === 'external');
  assert.ok(replacement.checkSequence > external.checkSequence);
  const before = tables(db);
  assert.deepEqual(completeReservation(db, input(external)), { status: 'stale_claim' });
  assert.deepEqual(tables(db), before);
});

test('duplicate history while a reservation is active fails atomically and is not an acknowledgement', (t) => {
  const { db, external } = setup(t);
  seedDuplicateHistory(db, external);
  const before = tables(db);
  const wrongOwner = input(external);
  wrongOwner.claim.ownerToken = randomUUID();
  assert.deepEqual(completeReservation(db, wrongOwner), { status: 'stale_claim' });
  assert.throws(() => completeReservation(db, input(external)), /UNIQUE constraint failed/);
  assert.equal(db.isTransaction, false);
  assert.deepEqual(tables(db), before);
});

for (const source of ['external', 'demo']) {
  test(source + ' reservation rejects tokenless writes by run ID or tuple and remains completable', (t) => {
    const fixture = setup(t);
    const { db } = fixture;
    const claim = fixture[source];
    const before = tables(db);
    const spoofed = observation(claim, { endpointName: 'Alternate snapshot' });
    for (const run of [
      spoofed,
      { ...spoofed, id: randomUUID() },
      { ...spoofed, checkSequence: claim.checkSequence + 1 },
    ]) {
      assert.throws(() => appendCheckRun(db, run), /conflicts with an active monitoring reservation/);
      assert.deepEqual(tables(db), before);
    }
    const { ownerToken, processToken } = claim;
    assert.throws(() => appendCheckRun(db, spoofed, { ownerToken, processToken }),
      /conflicts with an active monitoring reservation/);
    assert.throws(() => appendCheckRun(db, { ...spoofed, ownerToken, processToken }), { name: 'ZodError' });
    assert.deepEqual(tables(db), before);
    assert.deepEqual(completeReservation(db, input(claim)), {
      status: 'completed', run: { ...observation(claim), stateApplied: source === 'external' },
    });
  });
}

test('recovery cannot acknowledge rejected standalone writes for either source', (t) => {
  const { db, external, demo } = setup(t);
  for (const claim of [external, demo]) {
    assert.throws(() => appendCheckRun(db, observation(claim)), /conflicts with an active monitoring reservation/);
  }
  assert.equal(recoverExpiredReservations(db, { now: expiredAt, processToken: randomUUID() }), 2);
  const afterRecovery = tables(db);
  for (const claim of [external, demo]) {
    assert.deepEqual(completeReservation(db, input(claim)), { status: 'stale_claim' });
    assert.deepEqual(listEndpointCheckRuns(db, claim.monitorId), []);
  }
  assert.deepEqual(tables(db), afterRecovery);
});

test('a caught duplicate history error cannot persist partial state in the outer transaction', (t) => {
  const { db, external } = setup(t);
  seedDuplicateHistory(db, external);
  db.exec('CREATE TABLE outer_work (value TEXT)');
  const before = tables(db);
  // Withhold only the transaction owner's rollback so the test isolates the private savepoint.
  const retainOuterTransaction = {
    prepare: (sql) => db.prepare(sql),
    get isTransaction() { return db.isTransaction; },
    exec(sql) {
      if (sql === 'ROLLBACK') return;
      db.exec(sql);
      if (sql === 'BEGIN IMMEDIATE') {
        db.exec("SAVEPOINT monitoring_check_write; INSERT INTO outer_work VALUES ('retained')");
      }
    },
  };
  assert.throws(() => completeReservation(retainOuterTransaction, input(external)), /UNIQUE constraint failed/);
  assert.equal(db.isTransaction, true);
  db.exec('RELEASE SAVEPOINT monitoring_check_write; COMMIT');
  assert.deepEqual(tables(db), before);
  assert.equal(db.prepare('SELECT value FROM outer_work').get().value, 'retained');
});

test('a lost commit acknowledgement can be retried without disturbing a newer claim', (t) => {
  const { db, endpoint, external } = setup(t);
  const lostAcknowledgement = {
    prepare: (sql) => db.prepare(sql),
    get isTransaction() { return db.isTransaction; },
    exec(sql) {
      db.exec(sql);
      if (sql === 'COMMIT') throw new Error('Injected lost commit acknowledgement');
    },
  };
  assert.throws(() => completeReservation(lostAcknowledgement, input(external)),
    /Injected lost commit acknowledgement/);
  assert.equal(db.isTransaction, false);
  assert.equal(endpointState(db, endpoint).next_check_at, nextCheckAt);
  assert.equal(listEndpointCheckRuns(db, endpoint.id).length, 1);

  const replacement = claimDueMonitors(db, {
    now: nextCheckAt, processToken: external.processToken, includeExternal: true,
  }).find(({ source }) => source === 'external');
  assert.ok(replacement.checkSequence > external.checkSequence);
  const before = tables(db);
  assert.deepEqual(completeReservation(db, input(external)), { status: 'already_completed' });
  assert.deepEqual(tables(db), before);
});

test('demo completion advances only the demo schedule and retains the demo history label', (t) => {
  const { db, demo, external } = setup(t);
  const [endpoints] = tables(db);
  const result = completeReservation(db, input(demo));
  assert.deepEqual(result, { status: 'completed', run: { ...observation(demo), stateApplied: false } });
  const [newEndpoints, [demoSchedule], reservations] = tables(db);
  assert.deepEqual(newEndpoints, endpoints);
  assert.equal(demoSchedule.next_check_at, nextCheckAt);
  assert.deepEqual(reservations.map(({ run_id }) => run_id), [external.runId]);
  assert.deepEqual(listEndpointCheckRuns(db, demo.monitorId), [result.run]);
});

for (const [description, triggerSql] of [
  ['persistence', `CREATE TRIGGER fail_completion BEFORE INSERT ON check_runs
    BEGIN SELECT RAISE(ABORT, 'Injected persistence failure'); END`],
  ['schedule update after history insertion', `CREATE TRIGGER fail_completion BEFORE UPDATE OF next_check_at ON endpoints
    WHEN EXISTS (SELECT 1 FROM check_runs)
    BEGIN SELECT RAISE(ABORT, 'Injected schedule failure'); END`],
  ['reservation release after the schedule advances', `CREATE TRIGGER fail_completion BEFORE DELETE ON monitoring_reservations
    WHEN EXISTS (SELECT 1 FROM endpoints WHERE next_check_at = '${nextCheckAt}')
    BEGIN SELECT RAISE(ABORT, 'Injected release failure'); END`],
]) {
  test('failure during ' + description + ' rolls back all changes and permits retry', (t) => {
    const { db, external } = setup(t);
    db.exec(triggerSql);
    const before = tables(db);
    assert.throws(() => completeReservation(db, input(external)), /Injected .* failure/);
    assert.deepEqual(tables(db), before);
    assert.equal(db.isTransaction, false);
    db.exec('DROP TRIGGER fail_completion');
    assert.equal(completeReservation(db, input(external)).status, 'completed');
  });
}

test('evaluation errors preserve established health while breaking either nonzero streak', (t) => {
  for (const preceding of ['successes', 'failures']) {
    const { db, endpoint, external } = setup(t);
    let claim = external;
    let request;
    for (const [index, evidence] of [pass, pass, preceding === 'successes' ? pass : failure].entries()) {
      request = input(claim, evidence);
      request.finalizedAt = new Date(Date.parse(finalizedAt) + index * 60000).toISOString();
      completeReservation(db, request);
      claim = claimDueMonitors(db, {
        now: new Date(Date.parse(request.finalizedAt) + 60000).toISOString(),
        processToken: claim.processToken, includeExternal: true,
      }).find(({ source }) => source === 'external');
    }
    assert.ok(endpointState(db, endpoint)['consecutive_' + preceding] > 0);
    const gap = input(claim, {
      ...pass, elapsedMs: null, outcome: 'evaluation_error', diagnostics: [{ code: 'INVALID_ELAPSED_TIME' }],
    });
    gap.finalizedAt = claim.reservedAt;
    assert.equal(completeReservation(db, gap).run.stateApplied, true);
    const state = endpointState(db, endpoint);
    assert.equal(state.monitoring_state, 'healthy');
    assert.equal(state.consecutive_successes, 0);
    assert.equal(state.consecutive_failures, 0);
  }
});
