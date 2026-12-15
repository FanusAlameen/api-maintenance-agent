import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, sep } from 'node:path';
import { test } from 'node:test';
import { z } from 'zod';
import { openDatabase } from '../src/db/database.js';
import { insertEndpoint } from '../src/db/endpoints.js';
import { migrateDatabase } from '../src/db/migrate.js';
import { completeReservation, listRecentCheckRuns } from '../src/db/monitoring.js';
import { claimDueMonitors, recoverExpiredReservations } from '../src/db/monitoring-schedule.js';
import { getDemoObservation } from '../src/monitoring/demo.js';
import { createMonitoringRunner } from '../src/monitoring/runner.js';

const now = '2200-01-01T00:00:00.000Z';
const later = '2200-01-01T00:01:00.000Z';
const fixedClock = { wallNow: () => Date.parse(now) };
const privateText = 'private adapter payload';
const busy = () => Object.assign(new Error(privateText), { code: 'ERR_SQLITE_ERROR', errcode: 261 });

function setup(t, includeExternal = false) {
  const db = openDatabase(':memory:');
  t.after(() => db.close());
  migrateDatabase(db);
  if (includeExternal) insertEndpoint(db, {
    name: 'Example', url: 'https://api.example.test/', method: 'GET', expectedStatus: 200,
    maxResponseTimeMs: 750, jsonExpectations: [], enabled: true,
  });
  const processToken = randomUUID();
  const claims = claimDueMonitors(db, { now, processToken, includeExternal });
  return { db, processToken, claim: claims.find(({ source }) => source === 'demo'), claims };
}

function fileConnections(t) {
  const directory = mkdtempSync(join(tmpdir(), 'runner-ownership-'));
  const databases = [];
  const filenames = new Set();
  t.after(() => {
    for (const db of databases) db.close();
    for (const name of filenames) rmSync(join(directory, name), { force: true });
    rmdirSync(directory);
  });
  return (name, useAlias = false) => {
    const path = useAlias ? `${directory}${sep}.${sep}${name}` : join(directory, name);
    const db = openDatabase(path);
    databases.push(db);
    filenames.add(name);
    migrateDatabase(db);
    return db;
  };
}

test('the runner rotates stored demo sequences and persists only bounded, trusted evidence', async (t) => {
  const { db, processToken, claim } = setup(t);
  let milliseconds = Date.parse(now);
  let monotonic = 0;
  let calls = 0;
  const run = createMonitoringRunner(db, {
    wallNow: () => milliseconds,
    monotonicNow: () => monotonic++,
    adapter(scenario) {
      calls++;
      const response = getDemoObservation(scenario);
      return { ...response, bodyText: response.bodyText.replace(/}$/, ',"private":"' + privateText + '"}'),
        endpointName: privateText };
    },
  });
  let current = claim;
  for (const [sequence, code] of [null, 'HTTP_STATUS_MISMATCH', 'LATENCY_LIMIT_EXCEEDED',
    'JSON_VALUE_MISMATCH', null].entries()) {
    const result = await run({ ...current, endpointName: privateText, endpoint: { url: privateText } });
    assert.equal(result.status, 'completed');
    assert.equal(result.run.checkSequence, sequence + 1);
    assert.equal(result.run.source, 'demo');
    assert.equal(result.run.endpointName, 'Offline demo');
    assert.equal(result.run.elapsedMs, 1);
    assert.equal(result.run.outcome, code ? 'fail' : 'pass');
    assert.equal(result.run.diagnostics[0]?.code ?? null, code);
    assert.equal(result.run.stateApplied, false);
    milliseconds += 60000;
    [current] = claimDueMonitors(db, { now: new Date(milliseconds).toISOString(), processToken });
  }
  assert.equal(calls, 5);
  assert.equal(listRecentCheckRuns(db).length, 5);
  assert.doesNotMatch(JSON.stringify(listRecentCheckRuns(db)), /private adapter payload|bodyText|ownerToken|processToken/);
});

test('invalid observations record evaluation errors without storing their data', async (t) => {
  const { db, claim } = setup(t);
  const run = createMonitoringRunner(db, {
    ...fixedClock,
    adapter: () => ({ ...getDemoObservation(), status: privateText }),
  });
  const result = await run(claim);
  assert.equal(result.status, 'completed');
  assert.equal(result.run.outcome, 'evaluation_error');
  assert.equal(result.run.httpStatus, null);
  assert.deepEqual(result.run.diagnostics, [{ code: 'INVALID_HTTP_STATUS' }]);
  assert.doesNotMatch(JSON.stringify(result), /private adapter payload/);
});

test('a rejected adapter yields a sanitized internal failure and leaves the claim recoverable', async (t) => {
  const { db, claim } = setup(t);
  let calls = 0;
  const run = createMonitoringRunner(db, { ...fixedClock, async adapter() {
    calls++;
    throw new Error(privateText);
  } });
  assert.deepEqual(await run(claim), { status: 'adapter_error' });
  assert.equal(calls, 1);
  assert.deepEqual(listRecentCheckRuns(db), []);
  assert.equal(db.prepare('SELECT run_id FROM monitoring_reservations').get().run_id, claim.runId);
  assert.equal((await createMonitoringRunner(db, fixedClock)(claim)).status, 'completed');
});

test('deadline persists once and keeps the local slot until a late adapter settles', async (t) => {
  const { db, claim, processToken } = setup(t);
  const pending = Promise.withResolvers();
  let calls = 0;
  let completions = 0;
  let signal;
  const run = createMonitoringRunner(db, {
    ...fixedClock, deadlineMs: 5,
    adapter(_scenario, options) {
      calls++;
      if (calls > 1) return getDemoObservation();
      signal = options.signal;
      return pending.promise;
    },
    persist(database, request) {
      completions++;
      return completeReservation(database, request);
    },
  });
  const result = await run(claim);
  assert.equal(result.status, 'completed');
  assert.deepEqual(result.run.diagnostics, [{ code: 'TIMEOUT' }]);
  assert.equal(signal.aborted, true);
  const [next] = claimDueMonitors(db, { now: later, processToken });
  assert.deepEqual(await run(next), { status: 'in_flight' });
  pending.resolve(getDemoObservation());
  await new Promise(setImmediate);
  assert.equal(completions, 1);
  assert.equal(listRecentCheckRuns(db).length, 1);
  assert.equal((await run(next)).status, 'completed');
  assert.equal(calls, 2);
});

test('a timed-out adapter blocks another connection through a path alias until it settles', async (t) => {
  const open = fileConnections(t);
  const first = open('shared.sqlite');
  const second = open('shared.sqlite', true);
  const endpoint = insertEndpoint(first, {
    name: 'Example', url: 'https://api.example.test/', method: 'GET', expectedStatus: 200,
    maxResponseTimeMs: 750, jsonExpectations: [], enabled: true,
  });
  const health = () => second.prepare('SELECT * FROM endpoints WHERE id = ?').get(endpoint.id);
  const before = health();
  const processToken = randomUUID();
  const [initial] = claimDueMonitors(first, { now, processToken });
  const pending = Promise.withResolvers();
  let adapterSignal;
  const runFirst = createMonitoringRunner(first, {
    ...fixedClock, deadlineMs: 5,
    adapter(_scenario, { signal }) { adapterSignal = signal; return pending.promise; },
  });
  const timeout = await runFirst(initial);
  assert.deepEqual(timeout.run.diagnostics, [{ code: 'TIMEOUT' }]);
  assert.equal(adapterSignal.aborted, true);
  let secondCalls = 0;
  const runSecond = createMonitoringRunner(second, {
    wallNow: () => Date.parse(later),
    adapter(scenario) { secondCalls++; return getDemoObservation(scenario); },
  });
  const [next] = claimDueMonitors(second, { now: later, processToken });
  assert.equal(next.checkSequence, initial.checkSequence + 1);
  assert.deepEqual(await runSecond(next), { status: 'in_flight' });
  assert.equal(secondCalls, 0);
  pending.resolve(getDemoObservation());
  await new Promise(setImmediate);
  assert.deepEqual(listRecentCheckRuns(second), [timeout.run]);
  assert.deepEqual(health(), before);
  assert.equal((await runSecond(next)).status, 'completed');
  assert.equal(secondCalls, 1);
  assert.equal(listRecentCheckRuns(second).length, 2);
  assert.deepEqual(health(), before);
});

test('separate runners sharing a connection retain ownership after cancellation until adapter rejection', async (t) => {
  const { db, claim, processToken } = setup(t);
  const controller = new AbortController();
  const entered = Promise.withResolvers();
  const pending = Promise.withResolvers();
  const runFirst = createMonitoringRunner(db, {
    ...fixedClock,
    adapter() { entered.resolve(); return pending.promise; },
  });
  let secondCalls = 0;
  const runSecond = createMonitoringRunner(db, {
    wallNow: () => Date.parse(later),
    adapter(scenario) { secondCalls++; return getDemoObservation(scenario); },
  });
  const firstRun = runFirst(claim, { signal: controller.signal });
  await entered.promise;
  assert.deepEqual(await runSecond(claim), { status: 'in_flight' });
  controller.abort();
  const cancelled = await firstRun;
  assert.equal(cancelled.run.outcome, 'cancelled');
  const [next] = claimDueMonitors(db, { now: later, processToken });
  assert.deepEqual(await runSecond(next), { status: 'in_flight' });
  assert.equal(secondCalls, 0);
  pending.reject(new Error(privateText));
  await new Promise(setImmediate);
  assert.deepEqual(listRecentCheckRuns(db), [cancelled.run]);
  assert.equal((await runSecond(next)).status, 'completed');
  assert.equal(secondCalls, 1);
});

test('separate database files can execute their demo monitors independently', async (t) => {
  const open = fileConnections(t);
  const first = open('first.sqlite');
  const second = open('second.sqlite');
  const processToken = randomUUID();
  const [firstClaim] = claimDueMonitors(first, { now, processToken });
  const [secondClaim] = claimDueMonitors(second, { now, processToken });
  assert.equal(firstClaim.monitorId, secondClaim.monitorId);
  const entered = Promise.withResolvers();
  const pending = Promise.withResolvers();
  const runFirst = createMonitoringRunner(first, { ...fixedClock, adapter() {
    entered.resolve();
    return pending.promise;
  } });
  const firstRun = runFirst(firstClaim);
  await entered.promise;
  try {
    assert.equal((await createMonitoringRunner(second, fixedClock)(secondClaim)).status, 'completed');
    assert.deepEqual(listRecentCheckRuns(first), []);
    assert.equal(listRecentCheckRuns(second).length, 1);
  } finally {
    pending.resolve(getDemoObservation());
    assert.equal((await firstRun).status, 'completed');
  }
});

test('abort signals the adapter and persists a single cancellation even if the adapter rejects', async (t) => {
  const { db, claim } = setup(t);
  const controller = new AbortController();
  const entered = Promise.withResolvers();
  let calls = 0;
  const run = createMonitoringRunner(db, {
    ...fixedClock,
    adapter(_scenario, { signal }) {
      calls++;
      entered.resolve();
      return new Promise((_resolve, reject) => {
        signal.addEventListener('abort', () => reject(new Error(privateText)), { once: true });
      });
    },
  });
  const pending = run(claim, { signal: controller.signal });
  await entered.promise;
  controller.abort(new Error(privateText));
  const result = await pending;
  assert.equal(calls, 1);
  assert.equal(result.run.outcome, 'cancelled');
  assert.deepEqual(result.run.diagnostics, []);
  assert.doesNotMatch(JSON.stringify(listRecentCheckRuns(db)), /private adapter payload/);
  assert.equal(listRecentCheckRuns(db).length, 1);
});

test('a pre-aborted claim records cancellation without entering the adapter', async (t) => {
  const { db, claim } = setup(t);
  const run = createMonitoringRunner(db, {
    ...fixedClock,
    adapter() { assert.fail('Pre-aborted claims must skip the adapter'); },
  });
  const result = await run(claim, { signal: AbortSignal.abort() });
  assert.equal(result.run.outcome, 'cancelled');
  assert.equal(result.run.elapsedMs, null);
});

test('monotonic deadline also catches an adapter result returned before the timer can run', async (t) => {
  const { db, claim } = setup(t);
  const measurements = [10, 15];
  const wall = [Date.parse(now), Date.parse(now) - 1000];
  const run = createMonitoringRunner(db, {
    deadlineMs: 5,
    monotonicNow: () => measurements.shift(),
    wallNow: () => wall.shift(),
  });
  const { run: result } = await run(claim);
  assert.deepEqual(result.diagnostics, [{ code: 'TIMEOUT' }]);
  assert.equal(result.elapsedMs, 5);
  assert.equal(result.startedAt, now);
  assert.equal(result.completedAt, now);
});

for (const mode of ['retry', 'exhausted', 'ambiguous_commit', 'validation']) {
  test('persistence ' + mode + ' preserves invocation identity and never reruns the adapter', async (t) => {
    const { db, claim } = setup(t);
    let calls = 0;
    const requests = [];
    const delays = [];
    const run = createMonitoringRunner(db, {
      ...fixedClock,
      adapter(scenario) { calls++; return getDemoObservation(scenario); },
      async sleep(delay) {
        delays.push(delay);
        assert.deepEqual(await run(claim), { status: mode === 'ambiguous_commit' ? 'already_completed' : 'in_flight' });
      },
      persist(database, request) {
        requests.push(request);
        if (mode === 'validation') z.never().parse(request);
        if (mode === 'exhausted') throw busy();
        if (requests.length === 1) {
          if (mode === 'ambiguous_commit') completeReservation(database, request);
          throw busy();
        }
        return completeReservation(database, request);
      },
    });
    const result = await run(claim);
    assert.equal(calls, 1);
    assert.equal(requests.length, { retry: 2, exhausted: 3, ambiguous_commit: 2, validation: 1 }[mode]);
    assert.ok(requests.every((request) => request === requests[0] && request.claim.runId === claim.runId));
    assert.deepEqual(delays, { retry: [50], exhausted: [50, 100], ambiguous_commit: [50], validation: [] }[mode]);
    assert.equal(result.status, {
      retry: 'completed', exhausted: 'persistence_failure', ambiguous_commit: 'already_completed',
      validation: 'invalid_evidence',
    }[mode]);
    assert.doesNotMatch(JSON.stringify(result), /private adapter payload/);
    const retained = mode === 'exhausted' || mode === 'validation';
    assert.equal(listRecentCheckRuns(db).length, retained ? 0 : 1);
    assert.equal(db.prepare('SELECT count(*) AS count FROM monitoring_reservations').get().count, retained ? 1 : 0);
  });
}

test('preflight rejects external, mismatched and recovered claims without running an adapter', async (t) => {
  const { db, claim, claims } = setup(t, true);
  let calls = 0;
  const run = createMonitoringRunner(db, { adapter() { calls++; return getDemoObservation(); } });
  assert.deepEqual(await run(claims.find(({ source }) => source === 'external')), { status: 'unsupported_source' });
  for (const altered of [{ source: 'external' }, { checkSequence: 2 }, { ownerToken: randomUUID() },
    { processToken: randomUUID() }, { runId: randomUUID() }]) {
    assert.deepEqual(await run({ ...claim, ...altered }), { status: 'stale_claim' });
  }
  recoverExpiredReservations(db, { now: later, processToken: randomUUID() });
  assert.deepEqual(await run(claim), { status: 'stale_claim' });
  assert.equal(calls, 0);
  assert.deepEqual(listRecentCheckRuns(db), []);
});

test('recovery during execution fences persistence without a retry', async (t) => {
  const { db, claim } = setup(t);
  let attempts = 0;
  const run = createMonitoringRunner(db, {
    ...fixedClock,
    adapter(scenario) {
      recoverExpiredReservations(db, { now: later, processToken: randomUUID() });
      return getDemoObservation(scenario);
    },
    persist(database, request) {
      attempts++;
      return completeReservation(database, request);
    },
  });
  assert.deepEqual(await run(claim), { status: 'stale_claim' });
  assert.equal(attempts, 1);
  assert.deepEqual(listRecentCheckRuns(db), []);
});
