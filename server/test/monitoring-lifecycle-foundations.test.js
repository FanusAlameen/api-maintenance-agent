import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { createDatabaseAccessGate } from '../src/db/access-gate.js';
import { getDatabaseIdentity, openDatabase } from '../src/db/database.js';
import { insertEndpoint, updateEndpoint } from '../src/db/endpoints.js';
import { migrateDatabase } from '../src/db/migrate.js';
import { completeReservation } from '../src/db/monitoring.js';
import { claimDueMonitors, recoverFailedReservation, releaseReservation } from '../src/db/monitoring-schedule.js';
import { getDemoObservation } from '../src/monitoring/demo.js';
import { acquireExecution, availableExecutionSlots, isMonitorInFlight, matchesSettlement } from '../src/monitoring/ownership.js';
import { createMonitoringRunner } from '../src/monitoring/runner.js';

const now = '2200-01-01T00:00:00.000Z';
const expired = '2200-01-01T00:00:30.000Z';
const deferred = '2200-01-01T00:00:35.000Z';
const later = '2200-01-01T00:01:00.000Z';
const clock = { wallNow: () => Date.parse(now) };
const fixture = {
  name: 'Example', url: 'https://api.example.test/', method: 'GET', expectedStatus: 200,
  maxResponseTimeMs: 750, jsonExpectations: [], enabled: true,
};

test('shared ownership caps three distinct executions and guards slot release', () => {
  const identity = Symbol('database');
  const claims = Array.from({ length: 4 }, () => ({ source: 'demo', monitorId: randomUUID() }));
  const releases = claims.slice(0, 3).map((claim) => acquireExecution(identity, claim));
  assert.equal(availableExecutionSlots(identity), 0);
  assert.equal(acquireExecution(identity, claims[3]), null);
  assert.equal(availableExecutionSlots(Symbol('other database')), 3);
  const old = releases[0]('completed');
  assert.equal(matchesSettlement(identity, claims[0], old.receipt, old.executionId), true);
  const replacement = acquireExecution(identity, claims[3]);
  assert.ok(replacement);
  assert.equal(releases[0]('completed'), null);
  assert.equal(availableExecutionSlots(identity), 0);
  for (const release of [...releases.slice(1), replacement]) release('completed');
  assert.equal(availableExecutionSlots(identity), 3);
});

test('acquisition notification errors cannot prevent execution or settlement', async (t) => {
  for (const reject of [false, true]) {
    const { db, claim, identity } = setup(t);
    let acquired;
    let settled;
    const run = createMonitoringRunner(db, clock);
    const result = await run(claim, {
      onAcquired(event) {
        acquired = event;
        assert.equal(Object.isFrozen(event), true);
        if (reject) return Promise.reject(new Error('private'));
        throw new Error('private');
      },
      onSettled(event) { settled = event; },
    });
    assert.equal(result.status, 'completed');
    assert.equal(acquired.executionId, settled.executionId);
    assert.equal(matchesSettlement(identity, claim, settled.receipt, acquired.executionId), true);
    assert.equal(availableExecutionSlots(identity), 3);
  }
});

function setup(t, source = 'demo') {
  const db = openDatabase(':memory:');
  t.after(() => { if (db.isOpen) db.close(); });
  migrateDatabase(db);
  if (source === 'external') insertEndpoint(db, fixture);
  const processToken = randomUUID();
  const claim = claimDueMonitors(db, { now, processToken, includeExternal: source === 'external' })
    .find((row) => row.source === source);
  return { db, claim, processToken, identity: getDatabaseIdentity(db) };
}

function snapshot(db) {
  return ['monitoring_reservations', 'monitoring_demo_schedule', 'endpoints', 'check_runs']
    .map((table) => db.prepare('SELECT * FROM ' + table).all().map((row) => ({ ...row })));
}

async function failedReceipt(db, claim) {
  let receipt;
  const runner = createMonitoringRunner(db, { ...clock, adapter() { throw new Error('private'); } });
  assert.deepEqual(await runner(claim, { onSettled: (event) => { receipt = event.receipt; } }),
    { status: 'adapter_error' });
  assert.ok(receipt);
  return receipt;
}

test('synchronous gate fences reentrant admission and drains admitted work', () => {
  const gate = createDatabaseAccessGate();
  assert.equal(gate.isQuiescent, true);
  assert.equal(gate.run(() => {
    assert.equal(gate.isQuiescent, false);
    gate.fence();
    gate.fence();
    assert.equal(gate.isFenced, true);
    assert.throws(() => gate.run(() => assert.fail('private SQLite input')), {
      message: 'Database access is fenced.',
    });
    assert.equal(gate.isQuiescent, false);
    return 42;
  }), 42);
  assert.equal(gate.isQuiescent, true);
  assert.throws(() => gate.run(() => assert.fail('Must not run')), /fenced/);
  const throwingGate = createDatabaseAccessGate();
  assert.throws(() => throwingGate.run(() => { throw new Error('operation failed'); }), /operation failed/);
  assert.equal(throwingGate.isQuiescent, true);
});

test('a timeout completes before exact settlement and failed acquisitions emit nothing', async (t) => {
  const { db, claim, identity, processToken } = setup(t);
  const pending = Promise.withResolvers();
  const events = [];
  const run = createMonitoringRunner(db, { ...clock, deadlineMs: 5, adapter: () => pending.promise });
  assert.equal((await run(claim, { onSettled: (event) => events.push(event) })).status, 'completed');
  assert.equal(events.length, 0);
  const [next] = claimDueMonitors(db, { now: later, processToken });
  const unexpected = () => events.push('unexpected');
  assert.equal((await run(next, { onSettled: unexpected })).status, 'in_flight');
  assert.equal((await run({ ...next, runId: randomUUID() }, { onSettled: unexpected })).status, 'stale_claim');
  pending.resolve(getDemoObservation());
  await new Promise(setImmediate);
  assert.equal(events.length, 1);
  const { receipt, executionId, ...event } = events[0];
  assert.deepEqual(event, {
    databaseIdentity: identity, source: claim.source, monitorId: claim.monitorId,
    monitorRevision: claim.monitorRevision, checkSequence: claim.checkSequence,
    runId: claim.runId, ownerToken: claim.ownerToken, processToken,
  });
  assert.ok(executionId);
  assert.equal(Object.keys(receipt).length, 0);
  assert.equal(isMonitorInFlight(identity, claim), false);
  assert.equal((await createMonitoringRunner(db, clock)(next, { onSettled: (value) => events.push(value) })).status,
    'completed');
  assert.equal(events.length, 2);
  assert.notEqual(events[1].executionId, executionId);
});

test('pre-abort emits only after cancellation persists and releases ownership before notification', async (t) => {
  const { db, claim, identity } = setup(t);
  const events = [];
  let lockedInCallback;
  let outcomeInCallback;
  const run = createMonitoringRunner(db, { ...clock, adapter: () => assert.fail('adapter must not run') });
  const result = await run(claim, {
    signal: AbortSignal.abort(),
    onSettled(event) {
      events.push(event);
      lockedInCallback = isMonitorInFlight(identity, claim);
      outcomeInCallback = db.prepare('SELECT outcome FROM check_runs').get().outcome;
      throw new Error('observer failure must not affect the result');
    },
  });
  assert.equal(result.run.outcome, 'cancelled');
  assert.equal(events.length, 1);
  assert.equal(lockedInCallback, false);
  assert.equal(outcomeInCallback, 'cancelled');
});

test('a stale cleanup cannot release a newer acquisition', (t) => {
  const { claim, identity } = setup(t);
  const first = acquireExecution(identity, claim);
  const firstEvent = first('adapter_error');
  const second = acquireExecution(identity, claim);
  assert.equal(first('adapter_error'), null);
  assert.equal(isMonitorInFlight(identity, claim), true);
  const secondEvent = second('adapter_error');
  assert.notEqual(firstEvent.executionId, secondEvent.executionId);
  assert.equal(isMonitorInFlight(identity, claim), false);
});

test('fencing during retry backoff prevents all further database operations', async (t) => {
  const { db, claim } = setup(t);
  const gate = createDatabaseAccessGate();
  const sleeping = Promise.withResolvers();
  const wake = Promise.withResolvers();
  let writes = 0;
  let settled = 0;
  const exec = db.exec.bind(db);
  db.exec = (sql) => {
    if (sql !== 'BEGIN IMMEDIATE') return exec(sql);
    writes++;
    throw Object.assign(new Error('private'), { code: 'ERR_SQLITE_ERROR', errcode: 5 });
  };
  const run = createMonitoringRunner(db, {
    ...clock,
    sleep() { sleeping.resolve(); return wake.promise; },
  });
  const pending = run(claim, { databaseGate: gate, onSettled: () => settled++ });
  await sleeping.promise;
  assert.equal(settled, 0);
  gate.fence();
  assert.equal(gate.isQuiescent, true);
  wake.resolve();
  assert.deepEqual(await pending, { status: 'persistence_failure' });
  assert.equal(writes, 1);
  assert.equal(settled, 1);
  assert.equal(db.prepare('SELECT count(*) AS count FROM monitoring_reservations').get().count, 1);
  assert.deepEqual(await run(claim, { databaseGate: gate, onSettled: () => settled++ }),
    { status: 'persistence_failure' });
  assert.equal(settled, 1);
});

test('fencing inside an admitted completion prevents the ambiguous-commit lookup', async (t) => {
  const { db, claim } = setup(t);
  const gate = createDatabaseAccessGate();
  let admissions = 0;
  const databaseGate = {
    run(operation) { admissions++; return gate.run(operation); },
    get isFenced() { return gate.isFenced; },
  };
  const exec = db.exec.bind(db);
  db.exec = (sql) => {
    if (sql === 'BEGIN IMMEDIATE') {
      gate.fence();
      assert.equal(gate.isQuiescent, false);
      throw new Error('private');
    }
    return exec(sql);
  };
  const run = createMonitoringRunner(db, clock);
  assert.deepEqual(await run(claim, { databaseGate }), { status: 'persistence_failure' });
  assert.equal(admissions, 2);
  assert.equal(gate.isQuiescent, true);
});

test('a paused standalone persistence hook cannot run on the gated path', async (t) => {
  const standalone = setup(t);
  const gated = setup(t);
  const paused = Promise.withResolvers();
  const resume = Promise.withResolvers();
  const adapterEntered = Promise.withResolvers();
  const adapterResume = Promise.withResolvers();
  const gate = createDatabaseAccessGate();
  let hookCalls = 0;
  async function persist(db, request) {
    hookCalls++;
    paused.resolve();
    await resume.promise;
    return completeReservation(db, request);
  }

  let standaloneSettlements = 0;
  const runStandalone = createMonitoringRunner(standalone.db, { ...clock, persist });
  const standaloneResult = runStandalone(standalone.claim, { onSettled: () => standaloneSettlements++ });
  await paused.promise;
  assert.equal(standaloneSettlements, 0);
  assert.equal(snapshot(standalone.db)[3].length, 0);
  resume.resolve();
  assert.equal((await standaloneResult).status, 'completed');
  assert.equal(standaloneSettlements, 1);

  const runGated = createMonitoringRunner(gated.db, { ...clock, persist, async adapter() {
    adapterEntered.resolve();
    await adapterResume.promise;
    return getDemoObservation();
  } });
  const gatedResult = runGated(gated.claim, { databaseGate: gate });
  await adapterEntered.promise;
  const before = snapshot(gated.db);
  gate.run(() => {
    gate.fence();
    assert.equal(gate.isQuiescent, false);
  });
  assert.equal(gate.isQuiescent, true);
  const exec = gated.db.exec.bind(gated.db);
  let transactions = 0;
  gated.db.exec = (sql) => {
    if (sql === 'BEGIN IMMEDIATE') transactions++;
    return exec(sql);
  };
  adapterResume.resolve();
  assert.deepEqual(await gatedResult, { status: 'persistence_failure' });
  assert.equal(hookCalls, 1);
  assert.equal(transactions, 0);
  assert.deepEqual(snapshot(gated.db), before);

  assert.equal((await runGated(gated.claim, { databaseGate: createDatabaseAccessGate() })).status, 'completed');
  assert.equal(hookCalls, 1);
  assert.equal(transactions, 1);
});

for (const ambiguous of [false, true]) {
  test(ambiguous ? 'gated completion acknowledges a lost commit' : 'gated completion retries a synchronous failure',
    async (t) => {
      const { db, claim } = setup(t);
      const gate = createDatabaseAccessGate();
      const exec = db.exec.bind(db);
      let transactions = 0;
      let hookCalls = 0;
      let settled = 0;
      db.exec = (sql) => {
        if (sql === 'BEGIN IMMEDIATE') transactions++;
        if (transactions === 1 && sql === (ambiguous ? 'COMMIT' : 'BEGIN IMMEDIATE')) {
          assert.equal(gate.isQuiescent, false);
          if (ambiguous) exec(sql);
          throw Object.assign(new Error('private'), { code: 'ERR_SQLITE_ERROR', errcode: 5 });
        }
        return exec(sql);
      };
      const run = createMonitoringRunner(db, {
        ...clock,
        async persist() { hookCalls++; },
        async sleep() { assert.equal(settled, 0); },
      });
      const result = await run(claim, { databaseGate: gate, onSettled: () => settled++ });
      assert.equal(result.status, ambiguous ? 'already_completed' : 'completed');
      assert.equal(transactions, 2);
      assert.equal(hookCalls, 0);
      assert.equal(settled, 1);
      assert.equal(snapshot(db)[3].length, 1);
    });
}

test('adapter settlement after fencing cannot persist or access a closed connection', async (t) => {
  const { db, claim } = setup(t);
  const gate = createDatabaseAccessGate();
  const entered = Promise.withResolvers();
  const adapter = Promise.withResolvers();
  let writes = 0;
  let settled = 0;
  const run = createMonitoringRunner(db, {
    ...clock,
    adapter() { entered.resolve(); return adapter.promise; },
    persist() { writes++; },
  });
  const pending = run(claim, { databaseGate: gate, onSettled: () => settled++ });
  await entered.promise;
  gate.fence();
  assert.equal(gate.isQuiescent, true);
  db.close();
  adapter.resolve(getDemoObservation());
  assert.deepEqual(await pending, { status: 'persistence_failure' });
  assert.equal(writes, 0);
  assert.equal(settled, 1);
});

test('failed recovery requires the exact receipt, all identity fields, expiry, and an idle monitor', async (t) => {
  const { db, claim, identity, processToken } = setup(t);
  const receipt = await failedReceipt(db, claim);
  const input = { claim, now: expired, processToken, receipt };
  const before = snapshot(db);
  for (const changes of [
    { source: 'external' }, { monitorId: randomUUID() }, { monitorRevision: claim.monitorRevision + 1 },
    { checkSequence: claim.checkSequence + 1 }, { runId: randomUUID() }, { ownerToken: randomUUID() },
    { processToken: randomUUID() },
  ]) {
    assert.equal(recoverFailedReservation(db, { ...input, claim: { ...claim, ...changes } }), false);
  }
  assert.equal(recoverFailedReservation(db, { ...input, processToken: randomUUID() }), false);
  assert.equal(recoverFailedReservation(db, { ...input, receipt: {} }), false);
  const other = setup(t);
  assert.equal(recoverFailedReservation(other.db, input), false);
  assert.equal(recoverFailedReservation(db, { ...input, now: '2200-01-01T00:00:29.999Z' }), false);
  const active = acquireExecution(identity, claim);
  assert.equal(recoverFailedReservation(db, input), false);
  assert.deepEqual(snapshot(db), before);
  active('adapter_error');

  assert.equal(recoverFailedReservation(db, input), true);
  const [claims, schedule, endpoints, history] = snapshot(db);
  assert.deepEqual(claims, []);
  assert.deepEqual(schedule, [{ ...before[1][0], next_check_at: deferred }]);
  assert.deepEqual(endpoints, before[2]);
  assert.deepEqual(history, before[3]);
  const [replacement] = claimDueMonitors(db, { now: deferred, processToken });
  const replaced = snapshot(db);
  assert.notEqual(replacement.runId, claim.runId);
  assert.equal(recoverFailedReservation(db, { ...input, now: later }), false);
  assert.deepEqual(snapshot(db), replaced);
});

test('a replacement lease and an already later due time remain protected', async (t) => {
  const { db, claim, processToken } = setup(t);
  const receipt = await failedReceipt(db, claim);
  assert.equal(releaseReservation(db, {
    runId: claim.runId, ownerToken: claim.ownerToken, processToken,
  }), true);
  const [replacement] = claimDueMonitors(db, { now, processToken });
  const before = snapshot(db);
  assert.equal(recoverFailedReservation(db, { claim, receipt, now: expired, processToken }), false);
  assert.deepEqual(snapshot(db), before);
  const replacementReceipt = await failedReceipt(db, replacement);
  db.prepare('UPDATE monitoring_demo_schedule SET next_check_at = ?').run(later);
  const beforeRecovery = snapshot(db);
  assert.equal(recoverFailedReservation(db, {
    claim: replacement, receipt: replacementReceipt, now: expired, processToken,
  }), true);
  assert.deepEqual(snapshot(db), [[], ...beforeRecovery.slice(1)]);
});

test('recovery rechecks every durable identity field even with a valid receipt', async (t) => {
  const { db, claim, processToken } = setup(t);
  const receipt = await failedReceipt(db, claim);
  const input = { claim, receipt, now: expired, processToken };
  for (const [column, original, changed] of [
    ['source', claim.source, 'external'],
    ['monitor_id', claim.monitorId, randomUUID()],
    ['monitor_revision', claim.monitorRevision, claim.monitorRevision + 1],
    ['check_sequence', claim.checkSequence, claim.checkSequence + 1],
    ['run_id', claim.runId, randomUUID()],
    ['owner_token', claim.ownerToken, randomUUID()],
    ['process_token', claim.processToken, randomUUID()],
  ]) {
    const change = db.prepare('UPDATE monitoring_reservations SET ' + column + ' = ?');
    change.run(changed);
    const before = snapshot(db);
    assert.equal(recoverFailedReservation(db, input), false, column);
    assert.deepEqual(snapshot(db), before);
    change.run(original);
  }
  assert.equal(recoverFailedReservation(db, input), true);
});

for (const change of [{ enabled: false }, { expectedStatus: 201 }]) {
  test('failed external recovery preserves a changed endpoint ' + JSON.stringify(change), (t) => {
    const { db, claim, identity, processToken } = setup(t, 'external');
    // Exercise recovery for a stored external reservation without introducing an external adapter.
    const { receipt } = acquireExecution(identity, claim)('adapter_error');
    const { monitorId } = claim;
    const endpoint = db.prepare('SELECT created_at FROM endpoints WHERE id = ?').get(monitorId);
    updateEndpoint(db, { id: monitorId, createdAt: endpoint.created_at, ...fixture, ...change });
    const before = snapshot(db);
    assert.equal(recoverFailedReservation(db, { claim, receipt, now: expired, processToken }), true);
    assert.deepEqual(snapshot(db), [before[0].filter((row) => row.run_id !== claim.runId), ...before.slice(1)]);
  });
}

test('deferral failure rolls back deletion and the same receipt can retry', async (t) => {
  const { db, claim, processToken } = setup(t);
  const receipt = await failedReceipt(db, claim);
  const input = { claim, receipt, now: expired, processToken };
  db.exec(`CREATE TEMP TRIGGER reject_deferral BEFORE UPDATE ON monitoring_demo_schedule
           BEGIN SELECT RAISE(ABORT, 'injected deferral failure'); END`);
  const before = snapshot(db);
  assert.throws(() => recoverFailedReservation(db, input), /injected deferral failure/);
  assert.deepEqual(snapshot(db), before);
  db.exec('DROP TRIGGER reject_deferral');
  assert.equal(recoverFailedReservation(db, input), true);
});
