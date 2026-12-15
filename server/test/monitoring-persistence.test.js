import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { openDatabase } from '../src/db/database.js';
import { deleteEndpoint, findEndpoint, insertEndpoint, updateEndpoint } from '../src/db/endpoints.js';
import { migrateDatabase } from '../src/db/migrate.js';
import {
  appendCheckRun, listEndpointCheckRuns, listRecentCheckRuns, pruneCheckRuns,
} from '../src/db/monitoring.js';

const configuration = {
  name: 'Example', url: 'https://api.example.test/', method: 'GET', expectedStatus: 200,
  maxResponseTimeMs: 750, jsonExpectations: [], enabled: true,
};

function setup(t) {
  const db = openDatabase(':memory:');
  t.after(() => db.close());
  migrateDatabase(db);
  return db;
}

function state(db, id) {
  const row = db.prepare(
    'SELECT monitor_revision AS revision, next_check_at AS due, monitoring_state AS health, '
    + 'consecutive_failures AS failures, consecutive_successes AS successes FROM endpoints WHERE id = ?',
  ).get(id);
  return row && { ...row };
}

function check(endpoint, overrides = {}) {
  return {
    id: randomUUID(),
    endpointId: endpoint.id,
    source: 'external',
    monitorRevision: 1,
    checkSequence: 1,
    endpointName: endpoint.name,
    startedAt: '2026-12-15T10:00:00.000Z',
    completedAt: '2026-12-15T10:00:01.000Z',
    elapsedMs: 200.25,
    httpStatus: 200,
    outcome: 'pass',
    diagnostics: [],
    ...overrides,
  };
}

test('new monitoring fields stay internal and registry edits reset only the relevant revision', (t) => {
  const db = setup(t);
  const endpoint = insertEndpoint(db, configuration);
  const disabled = insertEndpoint(db, { ...configuration, enabled: false });
  const initial = { revision: 1, due: endpoint.createdAt, health: 'unknown', failures: 0, successes: 0 };
  assert.deepEqual(state(db, endpoint.id), initial);
  assert.deepEqual(state(db, disabled.id), { ...initial, due: null });
  appendCheckRun(db, check(endpoint));

  const renamed = updateEndpoint(db, { ...endpoint, name: 'Renamed' });
  assert.deepEqual(state(db, endpoint.id), { ...initial, successes: 1 });
  assert.deepEqual(Object.keys(renamed).sort(), Object.keys(endpoint).sort());
  const moved = updateEndpoint(db, { ...renamed, url: 'https://api.example.test/new' });
  assert.deepEqual(state(db, endpoint.id), { ...initial, revision: 2, due: moved.updatedAt });
  const revised = updateEndpoint(db, {
    ...moved, jsonExpectations: [{ path: ['ready'], type: 'boolean', expectedValue: false }],
  });
  assert.deepEqual(state(db, endpoint.id), { ...initial, revision: 3, due: revised.updatedAt });
  updateEndpoint(db, revised);
  assert.equal(state(db, endpoint.id).revision, 3);
  const statusChanged = updateEndpoint(db, { ...revised, expectedStatus: 204, maxResponseTimeMs: 900 });
  assert.equal(state(db, endpoint.id).revision, 4);
  const paused = updateEndpoint(db, { ...statusChanged, enabled: false });
  assert.deepEqual(state(db, endpoint.id), { ...initial, revision: 5, due: null });
  const resumed = updateEndpoint(db, { ...paused, enabled: true });
  assert.deepEqual(state(db, endpoint.id), { ...initial, revision: 6, due: resumed.updatedAt });
});

test('history queries preserve snapshots, distinguish sources and return bounded recent runs', (t) => {
  const db = setup(t);
  const endpoint = insertEndpoint(db, configuration);
  const demo = appendCheckRun(db, check(endpoint, {
    source: 'demo', completedAt: '2026-12-15T10:00:02.000Z', httpStatus: null, elapsedMs: null,
    outcome: 'evaluation_error', diagnostics: [{ code: 'INVALID_ELAPSED_TIME' }],
  }));
  const external = appendCheckRun(db, check(endpoint, {
    outcome: 'fail', diagnostics: [{ code: 'JSON_TYPE_MISMATCH', ruleIndex: 0 }],
  }));
  updateEndpoint(db, { ...endpoint, name: 'New display name' });
  assert.equal(demo.stateApplied, false);
  assert.equal(external.stateApplied, true);
  assert.deepEqual(listEndpointCheckRuns(db, endpoint.id), [demo, external]);
  assert.deepEqual(listEndpointCheckRuns(db, endpoint.id, { limit: 1 }), [demo]);
  assert.deepEqual(listEndpointCheckRuns(db, endpoint.id, { source: 'external' }), [external]);
  assert.deepEqual(listEndpointCheckRuns(db, randomUUID()), []);
  assert.deepEqual(listRecentCheckRuns(db, { source: 'demo' }), [demo]);
  assert.deepEqual(listRecentCheckRuns(db, { limit: 1 }), [demo]);
  const anotherEndpoint = insertEndpoint(db, { ...configuration, name: 'Second endpoint' });
  const anotherRun = appendCheckRun(db, check(anotherEndpoint, {
    completedAt: '2026-12-15T10:00:03.000Z',
  }));
  assert.deepEqual(listRecentCheckRuns(db, { source: 'external' }), [anotherRun, external]);
  assert.deepEqual(listEndpointCheckRuns(db, anotherEndpoint.id), [anotherRun]);
  for (const limit of [0, -1, 101, '5', 2.5, Infinity]) {
    assert.throws(() => listRecentCheckRuns(db, { limit }));
    assert.throws(() => listEndpointCheckRuns(db, endpoint.id, { limit }));
  }
  assert.throws(() => listEndpointCheckRuns(db, 'invalid'));
  assert.throws(() => listRecentCheckRuns(db, { source: 'other' }));
  for (let index = 0; index < 25; index++) {
    appendCheckRun(db, check(endpoint, { source: 'demo' }));
  }
  assert.equal(listRecentCheckRuns(db).length, 25);
  assert.equal(listEndpointCheckRuns(db, endpoint.id).length, 25);
});

test('two consecutive outcomes set health and internal errors break both streaks', (t) => {
  const db = setup(t);
  const endpoint = insertEndpoint(db, configuration);
  const failure = { outcome: 'fail', httpStatus: 500, diagnostics: [{ code: 'HTTP_STATUS_MISMATCH' }] };
  const gap = {
    outcome: 'evaluation_error', elapsedMs: null, diagnostics: [{ code: 'INVALID_ELAPSED_TIME' }],
  };
  let checkSequence = 0;
  const append = (fields) => appendCheckRun(db, check(endpoint, { checkSequence: ++checkSequence, ...fields }));

  append(failure);
  append(gap);
  assert.equal(state(db, endpoint.id).failures, 0);
  append(failure);
  assert.equal(state(db, endpoint.id).health, 'unknown');
  append(failure);
  assert.equal(state(db, endpoint.id).health, 'failing');
  append();
  append(gap);
  assert.deepEqual(state(db, endpoint.id), {
    revision: 1, due: endpoint.createdAt, health: 'failing', failures: 0, successes: 0,
  });
  append();
  assert.equal(state(db, endpoint.id).health, 'failing');
  append();
  assert.equal(state(db, endpoint.id).health, 'healthy');
  for (const outcome of ['policy_denied', 'scheduler_error', 'cancelled']) {
    append(failure);
    append({ outcome, httpStatus: null });
    assert.equal(state(db, endpoint.id).health, 'healthy');
    assert.equal(state(db, endpoint.id).failures, 0);
  }
});

test('stale, disabled, superseded and deleted checks cannot affect current state', (t) => {
  const db = setup(t);
  const endpoint = insertEndpoint(db, configuration);
  const changed = updateEndpoint(db, { ...endpoint, url: 'https://api.example.test/new' });
  const afterChange = state(db, endpoint.id);
  const oldResult = appendCheckRun(db, check(endpoint, {
    checkSequence: 99, outcome: 'fail', httpStatus: 500, diagnostics: [{ code: 'HTTP_STATUS_MISMATCH' }],
  }));
  assert.equal(oldResult.stateApplied, false);
  assert.deepEqual(state(db, endpoint.id), afterChange);

  const current = appendCheckRun(db, check(changed, { monitorRevision: 2 }));
  assert.equal(current.stateApplied, true);
  const beforeSuperseded = state(db, endpoint.id);
  const obsolete = appendCheckRun(db, check(changed, { monitorRevision: 2, outcome: 'superseded' }));
  assert.equal(obsolete.stateApplied, false);
  assert.deepEqual(state(db, endpoint.id), beforeSuperseded);
  const demo = appendCheckRun(db, check(changed, { monitorRevision: 2, source: 'demo' }));
  assert.equal(demo.stateApplied, false);
  assert.deepEqual(state(db, endpoint.id), beforeSuperseded);

  updateEndpoint(db, { ...changed, enabled: false });
  const beforeDisabled = state(db, endpoint.id);
  const disabled = appendCheckRun(db, check(changed, { monitorRevision: 3 }));
  assert.equal(disabled.stateApplied, false);
  assert.deepEqual(state(db, endpoint.id), beforeDisabled);

  assert.equal(deleteEndpoint(db, endpoint.id), true);
  const deleted = appendCheckRun(db, check(changed, { monitorRevision: 3 }));
  assert.equal(deleted.stateApplied, false);
  assert.equal(findEndpoint(db, endpoint.id), null);
  assert.deepEqual(new Set(listEndpointCheckRuns(db, endpoint.id).map(({ id }) => id)),
    new Set([oldResult, current, obsolete, demo, disabled, deleted].map(({ id }) => id)));
});

test('pruning removes only results strictly older than the cutoff, in bounded batches', (t) => {
  const db = setup(t);
  const endpoint = insertEndpoint(db, configuration);
  const at = (day) => '2026-12-' + day + 'T00:00:00.000Z';
  for (const day of ['10', '11', '12', '13']) {
    appendCheckRun(db, check(endpoint, { checkSequence: Number(day), startedAt: at(day), completedAt: at(day) }));
  }
  assert.throws(() => pruneCheckRuns(db, 'invalid timestamp', 1));
  assert.throws(() => pruneCheckRuns(db, at('12'), 0));
  assert.throws(() => pruneCheckRuns(db, at('12'), 1001));
  assert.equal(pruneCheckRuns(db, at('12'), 1), 1);
  assert.deepEqual(listRecentCheckRuns(db).map(({ completedAt }) => completedAt),
    [at('13'), at('12'), at('11')]);
  assert.equal(pruneCheckRuns(db, at('12'), 10), 1);
  assert.equal(pruneCheckRuns(db, at('12'), 10), 0);
  assert.deepEqual(listRecentCheckRuns(db).map(({ completedAt }) => completedAt), [at('13'), at('12')]);
  assert.equal(state(db, endpoint.id).successes, 4);
});

test('invalid or duplicate runs cannot write history or advance streaks', (t) => {
  const db = setup(t);
  const endpoint = insertEndpoint(db, configuration);
  const valid = check(endpoint);
  for (const fields of [
    { diagnostics: [{ code: 'secret text' }] },
    { diagnostics: [{ code: 'JSON_FIELD_MISSING', ruleIndex: 10 }] },
    { diagnostics: [{ code: 'JSON_FIELD_MISSING', ruleIndex: 0, observed: 'secret text' }] },
    { diagnostics: Array.from({ length: 13 }, () => ({ code: 'HTTP_STATUS_MISMATCH' })) },
    { elapsedMs: Infinity }, { monitorRevision: 0 }, { bodyText: 'secret text' },
    { checkSequence: 0 }, { checkSequence: '1' },
    { completedAt: '2026-12-14T10:00:00.000Z' }, { httpStatus: 999 },
  ]) {
    assert.throws(() => appendCheckRun(db, { ...valid, ...fields }));
  }
  assert.deepEqual(listRecentCheckRuns(db), []);
  assert.equal(state(db, endpoint.id).successes, 0);
  appendCheckRun(db, valid);
  assert.throws(() => appendCheckRun(db, { ...valid, checkSequence: 2 }), /UNIQUE constraint failed/);
  assert.equal(listRecentCheckRuns(db).length, 1);
  assert.equal(state(db, endpoint.id).successes, 1);
  assert.equal(db.prepare('SELECT last_applied_check_sequence AS sequence FROM endpoints WHERE id = ?')
    .get(endpoint.id).sequence, 1);
  assert.equal(db.isTransaction, false);
});

test('dispatch sequence protects current state across out-of-order finishes, ties and revisions', (t) => {
  const db = setup(t);
  const endpoint = insertEndpoint(db, configuration);
  const failure = { outcome: 'fail', httpStatus: 500, diagnostics: [{ code: 'HTTP_STATUS_MISMATCH' }] };
  const append = (checkSequence, fields) => appendCheckRun(db, check(endpoint, { checkSequence, ...fields }));

  assert.equal(append(2, { completedAt: '2026-12-15T10:00:02.000Z' }).stateApplied, true);
  const beforeLate = state(db, endpoint.id);
  const late = append(1, { ...failure, completedAt: '2026-12-15T10:00:03.000Z' });
  const tied = append(2, { ...failure, completedAt: '2026-12-15T10:00:04.000Z' });
  assert.equal(late.stateApplied, false);
  assert.equal(tied.stateApplied, false);
  assert.deepEqual(state(db, endpoint.id), beforeLate);
  assert.deepEqual(listEndpointCheckRuns(db, endpoint.id, { limit: 2 }), [tied, late]);
  assert.equal(append(3).stateApplied, true);
  assert.equal(state(db, endpoint.id).health, 'healthy');

  updateEndpoint(db, { ...endpoint, url: 'https://api.example.test/revised' });
  assert.equal(append(99, failure).stateApplied, false);
  assert.equal(append(1, { monitorRevision: 2 }).stateApplied, true);
  assert.equal(state(db, endpoint.id).successes, 1);
});

test('outcome-specific evidence is validated before opening a write transaction', (t) => {
  const db = setup(t);
  const endpoint = insertEndpoint(db, configuration);
  const original = state(db, endpoint.id);
  const validationOnly = {
    exec() { assert.fail('Invalid evidence must not open a transaction'); },
  };
  for (const fields of [
    { elapsedMs: null }, { elapsedMs: -1 }, { httpStatus: undefined }, { httpStatus: null },
    { httpStatus: 999 }, { diagnostics: [{ code: 'HTTP_STATUS_MISMATCH' }] },
    { outcome: 'fail', diagnostics: [{ code: 'INVALID_ELAPSED_TIME' }] },
    { outcome: 'fail', diagnostics: [{ code: 'INVALID_BODY_TYPE' }] },
    { outcome: 'fail', httpStatus: null, diagnostics: [] },
    { outcome: 'fail', httpStatus: null, diagnostics: [{ code: 'HTTP_STATUS_MISMATCH' }] },
    { outcome: 'evaluation_error', diagnostics: [] },
  ]) {
    const run = check(endpoint, fields);
    assert.throws(() => appendCheckRun(validationOnly, run), { name: 'ZodError' });
    assert.throws(() => appendCheckRun(db, run), { name: 'ZodError' });
  }
  assert.deepEqual(listRecentCheckRuns(db), []);
  assert.deepEqual(state(db, endpoint.id), original);
  assert.equal(db.isTransaction, false);

  const transport = appendCheckRun(db, check(endpoint, {
    outcome: 'fail', httpStatus: null, diagnostics: [{ code: 'CONNECTION_FAILURE' }],
  }));
  assert.equal(transport.stateApplied, true);
  assert.deepEqual(listEndpointCheckRuns(db, endpoint.id), [transport]);
  assert.equal(state(db, endpoint.id).failures, 1);
});
