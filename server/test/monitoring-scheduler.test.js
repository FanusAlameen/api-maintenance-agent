import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync, rmdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, sep } from 'node:path';
import { test } from 'node:test';
import { createDatabaseAccessGate } from '../src/db/access-gate.js';
import { getDatabaseIdentity, openDatabase } from '../src/db/database.js';
import { migrateDatabase } from '../src/db/migrate.js';
import { claimDueMonitors, recoverFailedReservation } from '../src/db/monitoring-schedule.js';
import { getDemoObservation } from '../src/monitoring/demo.js';
import { acquireExecution, availableExecutionSlots } from '../src/monitoring/ownership.js';
import { createMonitoringRunner } from '../src/monitoring/runner.js';
import { createMonitoringScheduler } from '../src/monitoring/scheduler.js';

const initial = Date.parse('2200-01-01T00:00:00.000Z');
const flush = () => new Promise(setImmediate);

function fakeTime() {
  let now = initial;
  let next = 0;
  const timers = new Map();
  return {
    wallNow: () => now,
    setTimer(callback, delay) {
      assert.equal(timers.size, 0, 'one polling timer');
      const id = ++next;
      timers.set(id, { callback, delay });
      return id;
    },
    clearTimer(id) { timers.delete(id); },
    get count() { return timers.size; },
    get delay() { return [...timers.values()][0]?.delay; },
    tick(ms) {
      assert.equal(timers.size, 1);
      const [id, timer] = timers.entries().next().value;
      timers.delete(id);
      now += ms ?? timer.delay;
      timer.callback();
    },
  };
}

function database(t) {
  const db = openDatabase(':memory:');
  migrateDatabase(db);
  t.after(() => db.close());
  return db;
}

function count(db, table) {
  return db.prepare('SELECT count(*) AS count FROM ' + table).get().count;
}

test('immediate start, idempotent timer, and no catch-up burst after downtime', async (t) => {
  const db = database(t);
  const time = fakeTime();
  const scheduler = createMonitoringScheduler(db, time);
  scheduler.start();
  scheduler.start();
  assert.equal(count(db, 'monitoring_reservations'), 1);
  assert.equal(time.count, 1);
  await flush();
  assert.equal(count(db, 'check_runs'), 1);
  time.tick(1000);
  await flush();
  assert.equal(count(db, 'check_runs'), 1);
  time.tick(3600000);
  await flush();
  assert.equal(count(db, 'check_runs'), 2);
  assert.equal(time.count, 1);
  const stop = scheduler.stop();
  assert.equal(scheduler.stop(), stop);
  await stop;
  scheduler.start();
  assert.equal(scheduler.state, 'Stopped');
  assert.equal(time.count, 0);
});

test('poll errors back off to five seconds and recovery resets the interval', async (t) => {
  const db = database(t);
  const time = fakeTime();
  const events = [];
  let attempts = 0;
  const scheduler = createMonitoringScheduler(db, {
    ...time,
    recoverExpired() { if (++attempts < 4) throw new Error('private'); },
    listDue: () => [],
    onDiagnostic: (event) => events.push(event),
  });
  scheduler.start();
  for (const delay of [2000, 4000, 5000, 1000]) {
    assert.equal(time.delay, delay);
    if (delay !== 1000) time.tick();
  }
  assert.deepEqual(events, Array.from({ length: 3 }, () => ({ code: 'POLL_FAILURE' })));
  await scheduler.stop();
});

test('force-stop escalates the same graceful promise, fences before abort, and retains late ownership', async (t) => {
  const db = database(t);
  const time = fakeTime();
  const gate = createDatabaseAccessGate();
  const adapter = Promise.withResolvers();
  const entered = Promise.withResolvers();
  let fencedAtAbort;
  const runner = createMonitoringRunner(db, {
    wallNow: time.wallNow,
    adapter(_scenario, { signal }) {
      signal.addEventListener('abort', () => { fencedAtAbort = gate.isFenced; });
      entered.resolve();
      return adapter.promise;
    },
  });
  const scheduler = createMonitoringScheduler(db, { ...time, databaseGate: gate, runner });
  scheduler.start();
  await entered.promise;
  const graceful = scheduler.stop();
  let completed = false;
  void graceful.then(() => { completed = true; });
  await flush();
  assert.equal(completed, false);
  assert.equal(scheduler.state, 'Draining');
  gate.run(() => {
    assert.equal(scheduler.forceStop(), graceful);
    assert.equal(gate.isQuiescent, false);
    assert.equal(scheduler.state, 'Forcing');
    assert.equal(fencedAtAbort, true);
  });
  await graceful;
  assert.equal(scheduler.forceStop(), graceful);
  assert.equal(scheduler.stop(), graceful);
  assert.equal(availableExecutionSlots(getDatabaseIdentity(db)), 2);
  assert.equal(count(db, 'check_runs'), 0);
  assert.equal(time.count, 0);
  adapter.resolve(getDemoObservation());
  await flush();
  assert.equal(availableExecutionSlots(getDatabaseIdentity(db)), 3);
  assert.equal(count(db, 'check_runs'), 0);
  assert.equal(time.count, 0);
});

test('stop during the claiming transaction prevents dispatch and leaves the claim durable', async (t) => {
  const db = database(t);
  const time = fakeTime();
  let stop;
  const scheduler = createMonitoringScheduler(db, {
    ...time,
    claimDue(connection, options) {
      const claims = claimDueMonitors(connection, options);
      stop = scheduler.stop();
      return claims;
    },
    runner() { assert.fail('must not dispatch after stop'); },
  });
  scheduler.start();
  await stop;
  assert.equal(count(db, 'monitoring_reservations'), 1);
  assert.equal(time.count, 0);
});

for (const settlementFirst of [true, false]) {
  test('exact recovery joins result and settlement, settlementFirst=' + settlementFirst, async (t) => {
    const db = database(t);
    const time = fakeTime();
    const result = Promise.withResolvers();
    let callbacks;
    let release;
    let claim;
    let recovered = 0;
    const scheduler = createMonitoringScheduler(db, {
      ...time,
      runner(reservation, options) {
        claim = reservation;
        callbacks = options;
        release = acquireExecution(getDatabaseIdentity(db), claim, options.onAcquired, options.invocation);
        return result.promise;
      },
      recoverFailed(connection, input) {
        recovered++;
        return recoverFailedReservation(connection, input);
      },
    });
    scheduler.start();
    if (settlementFirst) {
      callbacks.onSettled(release('adapter_error'));
    } else {
      result.resolve({ status: 'adapter_error' });
    }
    await flush();
    time.tick(30000);
    assert.equal(recovered, 0);
    if (settlementFirst) {
      result.resolve({ status: 'adapter_error' });
    } else {
      callbacks.onSettled(release('adapter_error'));
    }
    await flush();
    time.tick();
    assert.equal(recovered, 1);
    assert.equal(count(db, 'monitoring_reservations'), 0);
    assert.equal(count(db, 'check_runs'), 0);
    await scheduler.stop();
  });
}

test('forged or mismatched settlement cannot finish drain or recover', async (t) => {
  const db = database(t);
  const time = fakeTime();
  let callbacks, release, identity;
  const scheduler = createMonitoringScheduler(db, {
    ...time,
    runner(claim, options) {
      callbacks = options;
      release = acquireExecution(getDatabaseIdentity(db), claim, (event) => {
        identity = event;
        options.onAcquired(event);
      }, options.invocation);
      return Promise.resolve({ status: 'adapter_error' });
    },
  });
  scheduler.start();
  await flush();
  callbacks.onSettled({ ...identity, receipt: {} });
  time.tick(30000);
  assert.equal(count(db, 'monitoring_reservations'), 1);
  const genuine = release('adapter_error');
  callbacks.onSettled({ ...genuine, executionId: randomUUID() });
  const stopped = scheduler.stop();
  assert.equal(scheduler.state, 'Draining');
  callbacks.onSettled(genuine);
  callbacks.onSettled(genuine);
  await stopped;
  assert.equal(count(db, 'monitoring_reservations'), 1);
  assert.equal(time.count, 0);
});

test('a missed acquisition notification still waits for the exact live ownership to settle', async (t) => {
  const db = database(t);
  const time = fakeTime();
  let settle;
  const scheduler = createMonitoringScheduler(db, {
    ...time,
    runner(claim, options) {
      const release = acquireExecution(getDatabaseIdentity(db), claim, undefined, options.invocation);
      settle = () => options.onSettled(release('adapter_error'));
      return Promise.resolve({ status: 'adapter_error' });
    },
  });
  scheduler.start();
  await flush();
  const stopped = scheduler.stop();
  assert.equal(scheduler.state, 'Draining');
  settle();
  await stopped;
  assert.equal(scheduler.state, 'Stopped');
});

for (const mode of ['in_flight', 'persistence_failure']) {
  test('a competing standalone execution is never attributed to a scheduler ' + mode, async (t) => {
    const db = database(t);
    const time = fakeTime();
    const identity = getDatabaseIdentity(db);
    const held = Promise.withResolvers();
    const dispatched = Promise.withResolvers();
    let standaloneResult;
    let standaloneSettlement;
    const standalone = createMonitoringRunner(db, { wallNow: time.wallNow, adapter: () => held.promise });
    const run = createMonitoringRunner(db, { wallNow: time.wallNow });
    const scheduler = createMonitoringScheduler(db, {
      ...time,
      claimDue(connection, options) {
        const claims = claimDueMonitors(connection, options);
        standaloneResult = standalone(claims[0], { onSettled: (event) => { standaloneSettlement = event; } });
        return claims;
      },
      runner(claim, options) {
        const prepare = db.prepare;
        if (mode === 'persistence_failure') db.prepare = () => { throw new Error('private'); };
        try {
          const result = run(claim, options);
          void result.then(dispatched.resolve);
          return result;
        } finally {
          db.prepare = prepare;
        }
      },
    });
    scheduler.start();
    assert.equal((await dispatched.promise).status, mode);
    await flush();
    assert.equal(availableExecutionSlots(identity), 2);
    held.resolve(getDemoObservation());
    assert.equal((await standaloneResult).status, 'completed');
    await flush();
    assert.ok(standaloneSettlement);
    assert.equal(availableExecutionSlots(identity), 3);
    assert.equal(count(db, 'check_runs'), 1);
    const stopped = scheduler.stop();
    try {
      assert.equal(scheduler.state, 'Stopped');
      await stopped;
    } finally {
      await scheduler.forceStop();
    }
    assert.equal(time.count, 0);
  });
}

test('an acquisition notification delivered after its own result still joins its exact settlement', async (t) => {
  const db = database(t);
  const time = fakeTime();
  let notifyAcquired, notifySettled;
  const scheduler = createMonitoringScheduler(db, {
    ...time,
    runner(claim, options) {
      const release = acquireExecution(getDatabaseIdentity(db), claim, (event) => {
        notifyAcquired = () => options.onAcquired(event);
      }, options.invocation);
      notifySettled = () => options.onSettled(release('adapter_error'));
      return { status: 'adapter_error' };
    },
  });
  scheduler.start();
  await flush();
  const stopped = scheduler.stop();
  assert.equal(scheduler.state, 'Draining');
  notifyAcquired();
  assert.equal(scheduler.state, 'Draining');
  notifySettled();
  await stopped;
  assert.equal(scheduler.state, 'Stopped');
  assert.equal(availableExecutionSlots(getDatabaseIdentity(db)), 3);
});

test('preflight failure retries the same reservation and recovery errors retain the receipt', async (t) => {
  const db = database(t);
  const time = fakeTime();
  let runId;
  let calls = 0;
  let recoveries = 0;
  let receipt;
  const scheduler = createMonitoringScheduler(db, {
    ...time,
    runner(claim, options) {
      runId ??= claim.runId;
      assert.equal(claim.runId, runId);
      if (++calls === 1) return { status: 'persistence_failure' };
      const release = acquireExecution(getDatabaseIdentity(db), claim, options.onAcquired, options.invocation);
      options.onSettled(release('adapter_error'));
      return { status: 'adapter_error' };
    },
    recoverFailed(connection, input) {
      receipt ??= input.receipt;
      assert.equal(input.receipt, receipt);
      if (++recoveries === 1) throw new Error('private');
      return recoverFailedReservation(connection, input);
    },
  });
  scheduler.start();
  await flush();
  time.tick();
  await flush();
  assert.equal(calls, 2);
  time.tick(28999);
  assert.equal(recoveries, 0);
  time.tick(1);
  assert.equal(recoveries, 1);
  assert.equal(count(db, 'monitoring_reservations'), 1);
  time.tick();
  assert.equal(recoveries, 2);
  assert.equal(count(db, 'monitoring_reservations'), 0);
  await scheduler.stop();
});

test('shared capacity blocks both schedulers until one of three slots is actually released', async (t) => {
  const db = database(t);
  const identity = getDatabaseIdentity(db);
  const held = Array.from({ length: 3 }, () => acquireExecution(identity,
    { source: 'demo', monitorId: randomUUID() }));
  const timeA = fakeTime();
  const timeB = fakeTime();
  const schedulerA = createMonitoringScheduler(db, timeA);
  const schedulerB = createMonitoringScheduler(db, timeB);
  schedulerA.start();
  schedulerB.start();
  assert.equal(count(db, 'monitoring_reservations'), 0);
  held[0]('completed');
  timeB.tick();
  assert.equal(availableExecutionSlots(identity), 0);
  timeA.tick();
  assert.equal(count(db, 'monitoring_reservations'), 1);
  await flush();
  assert.equal(count(db, 'check_runs'), 1);
  assert.equal(availableExecutionSlots(identity), 1);
  await schedulerA.stop();
  await schedulerB.stop();
  held[1]('completed');
  held[2]('completed');
  assert.equal(availableExecutionSlots(identity), 3);
});

test('previous-process expiry is recovered once and defers the overdue demo', async (t) => {
  const db = database(t);
  const time = fakeTime();
  const [old] = claimDueMonitors(db, { now: new Date(initial).toISOString(), processToken: randomUUID() });
  const scheduler = createMonitoringScheduler(db, { ...time, processToken: randomUUID() });
  scheduler.start();
  time.tick(30000);
  assert.equal(count(db, 'monitoring_reservations'), 0);
  assert.equal(count(db, 'check_runs'), 0);
  time.tick(5000);
  await flush();
  const row = db.prepare('SELECT check_sequence FROM check_runs').get();
  assert.equal(row.check_sequence, old.checkSequence + 1);
  await scheduler.stop();
});

test('same-file schedulers respect unsettled timeout ownership across connections', async (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'scheduler-engine-'));
  const path = join(directory, 'test.sqlite');
  const first = openDatabase(path);
  const second = openDatabase(`${directory}${sep}.${sep}test.sqlite`);
  t.after(() => {
    first.close();
    second.close();
    rmSync(path, { force: true });
    rmdirSync(directory);
  });
  migrateDatabase(first);
  const firstTime = fakeTime();
  const secondTime = fakeTime();
  const adapter = Promise.withResolvers();
  const returned = Promise.withResolvers();
  const runFirst = createMonitoringRunner(first, {
    wallNow: firstTime.wallNow, deadlineMs: 5, adapter: () => adapter.promise,
  });
  const schedulerA = createMonitoringScheduler(first, { ...firstTime, runner: async (...args) => {
    const result = await runFirst(...args);
    returned.resolve(result);
    return result;
  } });
  const schedulerB = createMonitoringScheduler(second, secondTime);
  schedulerA.start();
  schedulerB.start();
  assert.equal((await returned.promise).run.diagnostics[0].code, 'TIMEOUT');
  await flush();
  assert.equal(count(second, 'check_runs'), 1);
  secondTime.tick(60000);
  assert.equal(count(second, 'monitoring_reservations'), 0);
  assert.equal(availableExecutionSlots(getDatabaseIdentity(second)), 2);
  await schedulerA.forceStop();
  adapter.resolve(getDemoObservation());
  await flush();
  secondTime.tick();
  await flush();
  assert.equal(count(second, 'check_runs'), 2);
  assert.equal(availableExecutionSlots(getDatabaseIdentity(second)), 3);
  await schedulerB.stop();
});
