import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { EventEmitter, once } from 'node:events';
import { readFileSync } from 'node:fs';
import { createServer, request } from 'node:https';
import { test } from 'node:test';
import { createDatabaseAccessGate } from '../src/db/access-gate.js';
import { openDatabase } from '../src/db/database.js';
import { insertEndpoint, updateEndpoint, deleteEndpoint } from '../src/db/endpoints.js';
import { migrateDatabase } from '../src/db/migrate.js';
import { claimDueMonitors } from '../src/db/monitoring-schedule.js';
import { evaluateResponse } from '../src/monitoring/evaluate.js';
import { getDemoObservation } from '../src/monitoring/demo.js';
import { createExternalTransport, isPublicAddress } from '../src/monitoring/external.js';
import { createMonitoringRunner } from '../src/monitoring/runner.js';
import { createMonitoringScheduler } from '../src/monitoring/scheduler.js';

const allowedHosts = new Set(['api.example.test']);
const fixture = {
  name: 'External test', url: 'https://api.example.test/status', method: 'GET',
  expectedStatus: 200, maxResponseTimeMs: 750,
  jsonExpectations: [{ path: ['ready'], type: 'boolean', expectedValue: true }], enabled: true,
};
const publicAnswer = [{ address: '8.8.8.8', family: 4 }];
const now = '2200-01-01T00:00:00.000Z';
const wallNow = () => Date.parse(now);
const cert = readFileSync(new URL('./fixtures/localhost-test-cert.pem', import.meta.url));
const key = readFileSync(new URL('./fixtures/localhost-test-key.pem', import.meta.url));
const flush = () => new Promise(setImmediate);

async function httpsFixture(t) {
  const paths = [];
  const stallEntered = Promise.withResolvers();
  const stallClosed = Promise.withResolvers();
  const server = createServer({ key, cert }, (req, res) => {
    paths.push(req.url);
    assert.equal(req.method, 'GET');
    assert.equal(req.headers.host, 'api.example.test');
    assert.equal(req.socket.servername, 'api.example.test');
    if (req.url === '/redirect') {
      res.writeHead(302, { Location: 'https://127.0.0.1/forbidden' }).end();
    } else if (req.url === '/oversize') {
      res.write(Buffer.alloc(1024 * 1024));
      res.end('x');
    } else if (req.url === '/limit') {
      res.end(Buffer.alloc(1024 * 1024));
    } else if (req.url === '/encoded') {
      res.writeHead(200, { 'Content-Encoding': 'gzip' }).end('unusable');
    } else if (req.url === '/invalid-utf8') {
      res.end(Buffer.from([0xff]));
    } else if (req.url === '/empty') {
      res.end();
    } else if (req.url === '/bad') {
      res.end('{');
    } else if (req.url === '/stall') {
      res.once('close', stallClosed.resolve);
      res.write('{"ready":');
      stallEntered.resolve();
    } else {
      res.statusCode = req.url === '/error' ? 503 : 200;
      res.end('{"ready":true,"private":"fixture payload"}');
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise((resolve) => {
    server.close(resolve);
    server.closeAllConnections();
  }));
  function connect(options, callback, trust = true, expectedAddress = '8.8.8.8') {
    assert.equal(options.hostname, expectedAddress);
    assert.equal(options.port, 443);
    assert.equal(options.rejectUnauthorized, true);
    assert.equal(options.servername, options.headers.Host);
    assert.equal(options.method, 'GET');
    // Test-only connection substitution. The production transport never receives a local DNS answer.
    return request({ ...options, hostname: '127.0.0.1', port: server.address().port,
      ca: trust ? cert : undefined }, callback);
  }
  return { paths, connect, stallEntered: stallEntered.promise, stallClosed: stallClosed.promise };
}

function dbFixture(t) {
  const db = openDatabase(':memory:');
  migrateDatabase(db);
  t.after(() => { if (db.isOpen) db.close(); });
  return db;
}

function claimExternal(db) {
  return claimDueMonitors(db, { now, processToken: randomUUID(), includeExternal: true })
    .find(({ source }) => source === 'external');
}

test('public address classification excludes special IPv4, IPv6, mapped and transition ranges', () => {
  for (const address of ['0.0.0.0', '10.0.0.1', '100.64.0.1', '127.0.0.1', '169.254.169.254',
    '172.31.255.255', '192.0.0.9', '192.168.0.1', '198.18.0.1', '198.51.100.1',
    '203.0.113.1', '224.0.0.1', '255.255.255.255']) assert.equal(isPublicAddress(address, 4), false, address);
  for (const address of ['::', '::1', '::ffff:8.8.8.8', '64:ff9b::a00:1', 'fc00::1',
    'fe80::1', 'ff02::1', '2001::1', '2001:db8::1', '2002::1', '3000::1', '3fff::1', 'fe80::1%eth0']) {
    assert.equal(isPublicAddress(address, 6), false, address);
  }
  assert.equal(isPublicAddress('8.8.8.8', 4), true);
  assert.equal(isPublicAddress('2606:4700::1111', 6), true);
  assert.equal(isPublicAddress('8.8.8.8', 6), false);
});

test('unsafe URL, method and disallowed host never resolve DNS', async () => {
  const probe = createExternalTransport({
    allowedHosts,
    resolveAddresses() { assert.fail('DNS must not run'); },
    requestHttps() { assert.fail('connection must not run'); },
  });
  for (const url of ['http://api.example.test/', 'https://api.example.test:444/',
    'https://user:pass@api.example.test/', 'https://api.example.test/?secret',
    'https://127.0.0.1/', 'https://localhost/', 'https://api.example.test.other/']) {
    assert.equal((await probe({ ...fixture, url })).outcome, 'policy_denied');
  }
  assert.equal((await probe({ ...fixture, method: 'POST' })).outcome, 'policy_denied');
});

test('DNS answers containing any unsafe address prevent connection', async () => {
  for (const answers of [
    [{ address: '127.0.0.1', family: 4 }],
    [{ address: '192.168.0.1', family: 4 }],
    [{ address: 'fc00::1', family: 6 }],
    [...publicAnswer, { address: '::1', family: 6 }],
    [{ address: '8.8.8.8', family: 6 }],
  ]) {
    const probe = createExternalTransport({
      allowedHosts, resolveAddresses: () => answers,
      requestHttps() { assert.fail('unsafe DNS response must not connect'); },
    });
    assert.deepEqual(await probe(fixture), {
      kind: 'failure', outcome: 'policy_denied', diagnostics: [{ code: 'DESTINATION_DENIED' }],
    });
  }
});

test('real fixture verifies HTTPS, pinned address, original TLS and HTTP hostname, and redirect refusal', async (t) => {
  const local = await httpsFixture(t);
  let dnsCalls = 0;
  const probe = createExternalTransport({
    allowedHosts, resolveAddresses() {
      dnsCalls++;
      return dnsCalls === 1 ? publicAnswer : [{ address: '127.0.0.1', family: 4 }];
    },
    requestHttps: local.connect,
  });
  const result = await probe(fixture);
  assert.equal(result.kind, 'response');
  assert.equal(result.status, 200);
  assert.equal(evaluateResponse(fixture, result).outcome, 'pass');
  assert.equal(dnsCalls, 1);
  assert.deepEqual(local.paths, ['/status']);
  // A fresh probe must resolve again and now refuse the changed answer.
  assert.equal((await probe(fixture)).outcome, 'policy_denied');
  assert.deepEqual(local.paths, ['/status']);

  const redirectProbe = createExternalTransport({ allowedHosts, resolveAddresses: () => publicAnswer,
    requestHttps: local.connect });
  const redirect = await redirectProbe({ ...fixture, url: 'https://api.example.test/redirect' });
  assert.equal(redirect.status, 302);
  assert.deepEqual(local.paths, ['/status', '/redirect']);
  assert.equal(evaluateResponse(fixture, redirect).outcome, 'fail');
});

test('real fixture rejects an untrusted certificate and a trusted certificate for another hostname', async (t) => {
  const local = await httpsFixture(t);
  const untrusted = createExternalTransport({
    allowedHosts, resolveAddresses: () => publicAnswer,
    requestHttps: (options, callback) => local.connect(options, callback, false),
  });
  assert.deepEqual((await untrusted(fixture)).diagnostics, [{ code: 'TLS_FAILURE' }]);
  const wrongName = createExternalTransport({
    allowedHosts: new Set(['wrong.example.test']), resolveAddresses: () => publicAnswer,
    requestHttps: local.connect,
  });
  assert.deepEqual((await wrongName({ ...fixture, url: 'https://wrong.example.test/' })).diagnostics,
    [{ code: 'TLS_FAILURE' }]);
  assert.deepEqual(local.paths, []);
});

test('IPv6 DNS selection pins the literal address and retains the original hostname', async (t) => {
  const local = await httpsFixture(t);
  const address = '2606:4700::1111';
  const probe = createExternalTransport({ allowedHosts, resolveAddresses: () => [{ address, family: 6 }],
    requestHttps(options, callback) {
      assert.equal(options.family, 6);
      return local.connect(options, callback, true, address);
    },
  });
  assert.equal(evaluateResponse(fixture, await probe(fixture)).outcome, 'pass');
});

test('cancelled real HTTPS response closes the socket while streaming', async (t) => {
  const local = await httpsFixture(t);
  const controller = new AbortController();
  const probe = createExternalTransport({ allowedHosts, resolveAddresses: () => publicAnswer,
    requestHttps: local.connect });
  const pending = probe({ ...fixture, url: 'https://api.example.test/stall' }, { signal: controller.signal });
  await local.stallEntered;
  controller.abort();
  assert.equal((await pending).outcome, 'cancelled');
  await local.stallClosed;
});

test('real fixture evaluates HTTP status, slow response, empty and malformed JSON and body limit', async (t) => {
  const local = await httpsFixture(t);
  const probe = createExternalTransport({ allowedHosts, resolveAddresses: () => publicAnswer,
    requestHttps: local.connect });
  for (const [path, code] of [['error', 'HTTP_STATUS_MISMATCH'], ['empty', 'JSON_BODY_EMPTY'],
    ['bad', 'JSON_BODY_INVALID']]) {
    const result = await probe({ ...fixture, url: 'https://api.example.test/' + path });
    assert.equal(evaluateResponse(fixture, result).diagnostics[0].code, code);
  }
  const times = [0, 0, 1500];
  const slow = await createExternalTransport({ allowedHosts, resolveAddresses: () => publicAnswer,
    requestHttps: local.connect, monotonicNow: () => times.shift() })(fixture);
  assert.equal(evaluateResponse(fixture, slow).diagnostics[0].code, 'LATENCY_LIMIT_EXCEEDED');
  const tooLarge = await probe({ ...fixture, url: 'https://api.example.test/oversize' });
  assert.deepEqual(tooLarge, {
    kind: 'failure', outcome: 'evaluation_error', diagnostics: [{ code: 'RESPONSE_TOO_LARGE' }],
  });
  const exactLimit = await probe({ ...fixture, url: 'https://api.example.test/limit', jsonExpectations: [] });
  assert.equal(exactLimit.status, 200);
  assert.equal(exactLimit.bodyText, '');
  for (const path of ['encoded', 'invalid-utf8']) {
    assert.deepEqual((await probe({ ...fixture, url: 'https://api.example.test/' + path })).diagnostics,
      [{ code: 'INVALID_RESPONSE' }]);
  }
});

function fakeRequest(action) {
  let destroyed = 0;
  let callback;
  const requestHttps = (options, respond) => {
    callback = respond;
    const req = new EventEmitter();
    req.destroy = () => { destroyed++; };
    req.end = () => action(req, options);
    return req;
  };
  return { requestHttps, get destroyed() { return destroyed; }, respond: (response) => callback(response) };
}

test('DNS failure, connection error, connection deadline and total deadline produce bounded outcomes', async () => {
  const dnsFailure = createExternalTransport({ allowedHosts,
    resolveAddresses() { throw Object.assign(new Error('private'), { code: 'ENOTFOUND' }); } });
  assert.deepEqual((await dnsFailure(fixture)).diagnostics, [{ code: 'DNS_FAILURE' }]);
  const connection = fakeRequest((req) => queueMicrotask(() => req.emit('error', { code: 'ECONNREFUSED' })));
  const failed = createExternalTransport({ allowedHosts, resolveAddresses: () => publicAnswer,
    requestHttps: connection.requestHttps });
  assert.deepEqual((await failed(fixture)).diagnostics, [{ code: 'CONNECTION_FAILURE' }]);
  assert.equal(connection.destroyed, 1);
  for (const connected of [false, true]) {
    const stalled = fakeRequest((req) => {
      if (connected) {
        const socket = new EventEmitter();
        req.emit('socket', socket);
        socket.emit('secureConnect');
      }
    });
    const probe = createExternalTransport({ allowedHosts, resolveAddresses: () => publicAnswer,
      requestHttps: stalled.requestHttps, connectTimeoutMs: connected ? 100 : 5, totalTimeoutMs: connected ? 5 : 100 });
    assert.deepEqual((await probe(fixture)).diagnostics, [{ code: 'TIMEOUT' }]);
    assert.equal(stalled.destroyed, 1);
  }
  const pendingDns = Promise.withResolvers();
  const timedDns = createExternalTransport({ allowedHosts, resolveAddresses: () => pendingDns.promise,
    totalTimeoutMs: 5, requestHttps() { assert.fail('late DNS must not connect'); } });
  assert.deepEqual((await timedDns(fixture)).diagnostics, [{ code: 'TIMEOUT' }]);
  pendingDns.resolve(publicAnswer);
  await flush();
});

test('cancellation destroys request, ignores a late response, and never connects after cancelled DNS', async () => {
  const entered = Promise.withResolvers();
  const stalled = fakeRequest(() => entered.resolve());
  const controller = new AbortController();
  const probe = createExternalTransport({ allowedHosts, resolveAddresses: () => publicAnswer,
    requestHttps: stalled.requestHttps });
  const result = probe(fixture, { signal: controller.signal });
  await entered.promise;
  controller.abort();
  assert.deepEqual(await result, { kind: 'failure', outcome: 'cancelled', diagnostics: [] });
  assert.equal(stalled.destroyed, 1);
  let destroyed = false;
  const late = new EventEmitter();
  late.destroy = () => { destroyed = true; };
  stalled.respond(late);
  assert.equal(destroyed, true);

  const dns = Promise.withResolvers();
  const abortDns = new AbortController();
  const waiting = createExternalTransport({ allowedHosts, resolveAddresses: () => dns.promise,
    requestHttps() { assert.fail('cancelled DNS must not connect'); } });
  const pending = waiting(fixture, { signal: abortDns.signal });
  abortDns.abort();
  assert.equal((await pending).outcome, 'cancelled');
  dns.resolve(publicAnswer);
  await flush();
});

test('registered endpoint flows through secure transport, scheduler, evaluator and durable completion', async (t) => {
  const local = await httpsFixture(t);
  const db = dbFixture(t);
  const endpoint = insertEndpoint(db, fixture);
  const externalAdapter = createExternalTransport({ allowedHosts, resolveAddresses: () => publicAnswer,
    requestHttps: local.connect });
  const runner = createMonitoringRunner(db, { wallNow, externalAdapter });
  const finished = Promise.withResolvers();
  const runs = [];
  const scheduler = createMonitoringScheduler(db, {
    wallNow, includeExternal: true, setTimer: () => 1, clearTimer: () => {},
    runner: async (...args) => {
      const result = await runner(...args);
      runs.push(result);
      if (runs.length === 2) finished.resolve();
      return result;
    },
  });
  scheduler.start();
  await finished.promise;
  await scheduler.stop();
  assert.deepEqual(runs.map(({ run }) => run.source).sort(), ['demo', 'external']);
  const state = db.prepare('SELECT consecutive_successes FROM endpoints WHERE id = ?').get(endpoint.id);
  assert.equal(state.consecutive_successes, 1);
  assert.equal(db.prepare('SELECT count(*) AS count FROM check_runs').get().count, 2);
  assert.doesNotMatch(JSON.stringify(db.prepare('SELECT * FROM check_runs').all()), /fixture payload|8\.8\.8\.8|bodyText/);
});

test('policy and response-size gaps preserve established health and reset evidence streaks', async (t) => {
  const local = await httpsFixture(t);
  for (const [url, hosts, expected] of [
    [fixture.url, new Set(), 'policy_denied'],
    ['https://api.example.test/oversize', allowedHosts, 'evaluation_error'],
  ]) {
    const db = dbFixture(t);
    const endpoint = insertEndpoint(db, { ...fixture, url });
    db.prepare("UPDATE endpoints SET monitoring_state = 'healthy', consecutive_successes = 2 WHERE id = ?")
      .run(endpoint.id);
    const run = createMonitoringRunner(db, { wallNow, externalAdapter: createExternalTransport({
      allowedHosts: hosts, resolveAddresses: () => publicAnswer, requestHttps: local.connect,
    }) });
    const result = await run(claimExternal(db));
    assert.equal(result.run.outcome, expected);
    const state = db.prepare('SELECT monitoring_state, consecutive_successes, consecutive_failures FROM endpoints WHERE id = ?')
      .get(endpoint.id);
    assert.equal(state.monitoring_state, 'healthy');
    assert.equal(state.consecutive_successes, 0);
    assert.equal(state.consecutive_failures, 0);
  }
});

test('unexpected internal transport failures create no endpoint observation', async (t) => {
  const db = dbFixture(t);
  const endpoint = insertEndpoint(db, fixture);
  const run = createMonitoringRunner(db, { wallNow, externalAdapter: createExternalTransport({
    allowedHosts, resolveAddresses: () => publicAnswer,
    requestHttps() { throw new Error('private internal failure'); },
  }) });
  assert.deepEqual(await run(claimExternal(db)), { status: 'adapter_error' });
  assert.equal(db.prepare('SELECT count(*) AS count FROM check_runs').get().count, 0);
  assert.equal(db.prepare('SELECT consecutive_failures FROM endpoints WHERE id = ?').get(endpoint.id).consecutive_failures, 0);
});

for (const change of ['revision', 'disabled', 'deleted', 'fenced']) {
  test('late external result respects ' + change, async (t) => {
    const db = dbFixture(t);
    const endpoint = insertEndpoint(db, fixture);
    const claim = claimExternal(db);
    const entered = Promise.withResolvers();
    const response = Promise.withResolvers();
    const gate = createDatabaseAccessGate();
    const runner = createMonitoringRunner(db, { wallNow, externalAdapter(stored) {
      assert.equal(stored.url, fixture.url);
      entered.resolve();
      return response.promise;
    } });
    // Caller-supplied snapshot cannot change the stored destination.
    const pending = runner({ ...claim, endpoint: { url: 'https://private.invalid/' } }, { databaseGate: gate });
    await entered.promise;
    if (change === 'deleted') deleteEndpoint(db, endpoint.id);
    else if (change === 'fenced') gate.fence();
    else updateEndpoint(db, { ...endpoint, ...(change === 'disabled' ? { enabled: false } : { expectedStatus: 201 }) });
    response.resolve({ kind: 'response', status: 200, bodyText: '{"ready":true}' });
    const result = await pending;
    if (change === 'fenced') {
      assert.equal(result.status, 'persistence_failure');
      assert.equal(db.prepare('SELECT count(*) AS count FROM check_runs').get().count, 0);
    } else {
      assert.equal(result.status, 'completed');
      assert.equal(result.run.stateApplied, false);
      const row = db.prepare('SELECT consecutive_successes FROM endpoints WHERE id = ?').get(endpoint.id);
      if (change === 'deleted') assert.equal(row, undefined);
      else assert.equal(row.consecutive_successes, 0);
    }
  });
}

test('an endpoint superseded before execution is never probed', async (t) => {
  const db = dbFixture(t);
  const endpoint = insertEndpoint(db, fixture);
  const claim = claimExternal(db);
  updateEndpoint(db, { ...endpoint, enabled: false });
  let calls = 0;
  const runner = createMonitoringRunner(db, { wallNow, externalAdapter() { calls++; } });
  const result = await runner(claim);
  assert.equal(result.run.outcome, 'superseded');
  assert.equal(result.run.stateApplied, false);
  assert.equal(calls, 0);
});

test('an unsettled demo does not block other due external monitors or consume another demo sequence', async (t) => {
  const db = dbFixture(t);
  insertEndpoint(db, fixture);
  let time = Date.parse(now);
  let timer;
  const heldDemo = Promise.withResolvers();
  const initialDone = Promise.withResolvers();
  const nextDone = Promise.withResolvers();
  const results = [];
  const runner = createMonitoringRunner(db, {
    wallNow: () => time, deadlineMs: 5,
    adapter: () => heldDemo.promise,
    externalAdapter: () => ({ kind: 'response', status: 200, bodyText: '{"ready":true}' }),
  });
  const scheduler = createMonitoringScheduler(db, {
    wallNow: () => time, includeExternal: true,
    setTimer(callback) { timer = callback; return callback; },
    clearTimer() { timer = undefined; },
    runner: async (...args) => {
      const result = await runner(...args);
      results.push(result);
      if (results.length === 2) initialDone.resolve();
      if (results.length === 4) nextDone.resolve();
      return result;
    },
  });
  scheduler.start();
  await initialDone.promise;
  await flush();
  insertEndpoint(db, { ...fixture, name: 'Second external' });
  time += 60000;
  timer();
  await nextDone.promise;
  assert.equal(results.filter(({ run }) => run.source === 'external').length, 3);
  assert.equal(results.filter(({ run }) => run.source === 'demo').length, 1);
  assert.equal(db.prepare('SELECT last_reserved_check_sequence FROM monitoring_demo_schedule').get().last_reserved_check_sequence, 1);
  await scheduler.forceStop();
  heldDemo.resolve(getDemoObservation());
  await flush();
});

test('forced scheduler stop cancels an active external TLS response without a late history write', async (t) => {
  const local = await httpsFixture(t);
  const db = dbFixture(t);
  insertEndpoint(db, { ...fixture, url: 'https://api.example.test/stall' });
  const gate = createDatabaseAccessGate();
  const settled = Promise.withResolvers();
  const externalAdapter = createExternalTransport({ allowedHosts, resolveAddresses: () => publicAnswer,
    requestHttps: local.connect });
  const runner = createMonitoringRunner(db, { wallNow, externalAdapter });
  const scheduler = createMonitoringScheduler(db, { wallNow, databaseGate: gate, includeExternal: true,
    setTimer: () => 1, clearTimer: () => {},
    runner(claim, options) {
      return runner(claim, { ...options, onSettled(event) {
        options.onSettled(event);
        if (event.source === 'external') settled.resolve();
      } });
    },
  });
  scheduler.start();
  await local.stallEntered;
  await scheduler.forceStop();
  assert.equal(gate.isFenced, true);
  await local.stallClosed;
  await settled.promise;
  assert.equal(db.prepare("SELECT count(*) AS count FROM check_runs WHERE source = 'external'").get().count, 0);
});
