import assert from 'node:assert/strict';
import { EventEmitter, once } from 'node:events';
import { createServer, request } from 'node:http';
import { test } from 'node:test';
import { openDatabase } from '../src/db/database.js';
import { createApp } from '../src/http/app.js';
import { startApplication } from '../src/lifecycle.js';
import { getDemoObservation } from '../src/monitoring/demo.js';
import { createMonitoringRunner } from '../src/monitoring/runner.js';
import { createMonitoringScheduler } from '../src/monitoring/scheduler.js';

const config = {
  host: '127.0.0.1', port: 0, databasePath: ':memory:',
  endpointAllowedHosts: new Set(['api.example.test']),
};
const flush = () => new Promise(setImmediate);

function fixture(t, options = {}) {
  const signals = new EventEmitter();
  const diagnostics = [];
  let db, deadline, application;
  let closes = 0;
  const dependencies = {
    config, signalSource: signals,
    open(path) {
      db = openDatabase(path);
      const close = db.close.bind(db);
      db.close = () => { closes++; close(); };
      return db;
    },
    setTimer(callback, delay) {
      assert.equal(delay, 5000);
      assert.equal(deadline, undefined);
      deadline = callback;
      return callback;
    },
    clearTimer(handle) {
      assert.equal(handle, deadline);
      deadline = undefined;
    },
    onDiagnostic(event) { diagnostics.push(event); },
    ...options,
  };
  t.after(async () => {
    if (application?.isRunning || deadline) await application?.forceStop();
    if (db?.isOpen) db.close();
  });
  return {
    signals, diagnostics, dependencies,
    async start() { application = await startApplication(dependencies); return application; },
    get db() { return db; },
    get closes() { return closes; },
    get deadline() { return deadline; },
    expire() { assert.ok(deadline); deadline(); },
  };
}

function address(application) {
  return 'http://127.0.0.1:' + application.server.address().port;
}

test('startup migrates before scheduler construction and serves ready HTTP with integrated demo history', async (t) => {
  const first = Promise.withResolvers();
  const f = fixture(t, {
    makeScheduler(db, options) {
      assert.equal(db.prepare('PRAGMA user_version').get().user_version, 4);
      const run = createMonitoringRunner(db);
      return createMonitoringScheduler(db, { ...options, runner: async (...args) => {
        const result = await run(...args);
        first.resolve(result);
        return result;
      } });
    },
  });
  const app = await f.start();
  assert.equal(app.isRunning, true);
  const ready = await fetch(address(app) + '/api/ready');
  assert.deepEqual(await ready.json(), { status: 'ready' });
  assert.equal(ready.status, 200);
  assert.equal((await first.promise).status, 'completed');
  assert.equal(f.db.prepare('SELECT source FROM check_runs').get().source, 'demo');
  const stop = app.stop();
  assert.equal(app.stop(), stop);
  assert.equal(await stop, await app.done);
  assert.equal((await stop).error, undefined);
  assert.equal(f.closes, 1);
  assert.equal(f.deadline, undefined);
  assert.equal(app.server.listening, false);
  assert.equal(f.signals.listenerCount('SIGINT'), 0);
  assert.equal(f.signals.listenerCount('SIGTERM'), 0);
});

test('database open failure preserves the original exception without constructing services', async (t) => {
  const error = new Error('private open failure');
  const f = fixture(t, {
    open() { throw error; },
    makeScheduler() { assert.fail('scheduler started before database'); },
  });
  await assert.rejects(f.start(), (actual) => actual === error);
  assert.equal(f.signals.listenerCount('SIGINT'), 0);
  assert.equal(f.closes, 0);
});

test('migration failure closes SQLite and preserves the original exception', async (t) => {
  const error = new Error('private migration failure');
  const f = fixture(t, {
    migrate() { throw error; },
    makeScheduler() { assert.fail('scheduler constructed before migration'); },
  });
  await assert.rejects(f.start(), (actual) => actual === error);
  assert.equal(f.closes, 1);
  assert.equal(f.db.isOpen, false);
});

test('HTTP binding failure closes the prepared database and scheduler', async (t) => {
  const occupied = createServer();
  occupied.listen(0, config.host);
  await once(occupied, 'listening');
  t.after(() => new Promise((resolve) => occupied.close(resolve)));
  let scheduler;
  const f = fixture(t, {
    config: { ...config, port: occupied.address().port },
    makeScheduler(db, options) { scheduler = createMonitoringScheduler(db, options); return scheduler; },
  });
  await assert.rejects(f.start(), { code: 'EADDRINUSE' });
  assert.equal(scheduler.state, 'Stopped');
  assert.equal(f.closes, 1);
  assert.equal(f.signals.listenerCount('SIGTERM'), 0);
});

test('scheduler startup failure closes the listener and reports the original exception despite close failure', async (t) => {
  const primary = new Error('private scheduler startup failure');
  let server;
  const f = fixture(t, {
    makeServer(app) { server = createServer(app); return server; },
    makeScheduler(db, options) {
      const scheduler = createMonitoringScheduler(db, options);
      const close = db.close.bind(db);
      db.close = () => { close(); throw new Error('private close failure'); };
      return { ...scheduler, start() { scheduler.start(); throw primary; } };
    },
  });
  await assert.rejects(f.start(), (error) => error === primary);
  assert.equal(server.listening, false);
  assert.equal(f.db.isOpen, false);
  assert.equal(f.closes, 1);
  assert.deepEqual(f.diagnostics, [{ code: 'DATABASE_CLOSE_FAILED' }]);
  assert.equal(f.signals.listenerCount('SIGINT'), 0);
});

test('a signal during pending HTTP startup cancels listening and cleans up', async (t) => {
  let server;
  const f = fixture(t, {
    makeServer(app) {
      server = createServer(app);
      const listen = server.listen.bind(server);
      server.listen = (...args) => {
        const result = listen(...args);
        f.signals.emit('SIGINT');
        return result;
      };
      return server;
    },
  });
  const app = await f.start();
  assert.equal(app.isRunning, false);
  assert.equal((await app.done).error, undefined);
  assert.equal(server.listening, false);
  assert.equal(f.closes, 1);
  assert.equal(f.deadline, undefined);
});

test('graceful stop drains an admitted HTTP request even after the scheduler stops', async (t) => {
  const entered = Promise.withResolvers();
  let scheduler;
  const f = fixture(t, {
    makeServer(app) {
      return createServer((req, res) => { entered.resolve(); app(req, res); });
    },
    makeScheduler(db, options) { scheduler = createMonitoringScheduler(db, options); return scheduler; },
  });
  const app = await f.start();
  const body = JSON.stringify({ name: 'Sample', url: 'https://api.example.test/', expectedStatus: 200,
    maxResponseTimeMs: 750, jsonExpectations: [] });
  const response = Promise.withResolvers();
  const client = request(address(app) + '/api/endpoints', {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body),
      Connection: 'close' },
  }, (res) => { res.resume(); res.on('end', () => response.resolve(res.statusCode)); });
  client.on('error', response.reject);
  client.write(body.slice(0, 5));
  await entered.promise;
  const stopped = app.stop();
  await flush();
  assert.equal(scheduler.state, 'Stopped');
  assert.equal(f.db.isOpen, true);
  client.end(body.slice(5));
  assert.equal(await response.promise, 201);
  assert.equal((await stopped).error, undefined);
  assert.equal(f.closes, 1);
});

test('graceful shutdown waits for active monitoring persistence and settlement', async (t) => {
  const entered = Promise.withResolvers();
  const observation = Promise.withResolvers();
  let result;
  let historyAtClose;
  const f = fixture(t, {
    makeScheduler(db, options) {
      const close = db.close.bind(db);
      db.close = () => {
        historyAtClose = db.prepare('SELECT count(*) AS count FROM check_runs').get().count;
        close();
      };
      const run = createMonitoringRunner(db, { adapter() { entered.resolve(); return observation.promise; } });
      return createMonitoringScheduler(db, { ...options, runner: async (...args) => {
        result = await run(...args);
        return result;
      } });
    },
  });
  const app = await f.start();
  await entered.promise;
  f.signals.emit('SIGINT');
  const stopped = app.stop();
  await flush();
  assert.equal(f.db.isOpen, true);
  observation.resolve(getDemoObservation());
  assert.equal((await stopped).error, undefined);
  assert.equal(result.status, 'completed');
  assert.equal(historyAtClose, 1);
  assert.equal(f.closes, 1);
});

test('forced shutdown destroys an inactive request body and fences any late registry work', async (t) => {
  const entered = Promise.withResolvers();
  const rejected = Promise.withResolvers();
  let databaseGate;
  let lateReads = 0;
  const f = fixture(t, {
    makeApp(db, hosts, options) {
      databaseGate = options.databaseGate;
      const prepare = db.prepare.bind(db);
      db.prepare = (sql) => {
        if (!db.isOpen || databaseGate.isFenced) lateReads++;
        return prepare(sql);
      };
      return createApp(db, hosts, options);
    },
    makeServer(app) { return createServer((req, res) => { entered.resolve(); app(req, res); }); },
  });
  const app = await f.start();
  const client = request(address(app) + '/api/endpoints', {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'Content-Length': 100 },
  });
  client.on('error', rejected.resolve);
  client.write('{');
  await entered.promise;
  assert.equal((await app.forceStop()).forced, true);
  assert.ok(await rejected.promise);
  assert.equal(databaseGate.isFenced, true);
  assert.equal(lateReads, 0);
  assert.equal(f.closes, 1);
  assert.equal(app.server.listening, false);
});

for (const trigger of ['signal', 'deadline']) {
  test('forced shutdown fences before abort, drains admitted database work and ignores late adapter (' + trigger + ')',
    async (t) => {
      const entered = Promise.withResolvers();
      const observation = Promise.withResolvers();
      const lateSettlement = Promise.withResolvers();
      let httpGate, schedulerGate, fencedAtAbort;
      let accessesAfterClose = 0;
      const f = fixture(t, {
        makeApp(db, hosts, options) { httpGate = options.databaseGate; return createApp(db, hosts, options); },
        makeScheduler(db, options) {
          schedulerGate = options.databaseGate;
          const prepare = db.prepare.bind(db);
          db.prepare = (sql) => {
            if (!db.isOpen) accessesAfterClose++;
            return prepare(sql);
          };
          const run = createMonitoringRunner(db, {
            adapter(_scenario, { signal }) {
              signal.addEventListener('abort', () => { fencedAtAbort = httpGate.isFenced && schedulerGate.isFenced; });
              entered.resolve();
              return observation.promise;
            },
          });
          return createMonitoringScheduler(db, { ...options, runner(claim, call) {
            return run(claim, { ...call, onSettled(event) { call.onSettled(event); lateSettlement.resolve(); } });
          } });
        },
      });
      const app = await f.start();
      await entered.promise;
      f.signals.emit('SIGINT');
      const stopped = app.stop();
      httpGate.run(() => schedulerGate.run(() => {
        if (trigger === 'signal') f.signals.emit('SIGTERM');
        else f.expire();
        assert.equal(app.forceStop(), stopped);
        assert.equal(fencedAtAbort, true);
        assert.equal(f.db.isOpen, true);
        assert.equal(httpGate.isQuiescent, false);
        assert.equal(schedulerGate.isQuiescent, false);
      }));
      assert.equal((await stopped).forced, true);
      assert.equal(f.closes, 1);
      assert.equal(f.deadline, undefined);
      assert.equal(f.signals.listenerCount('SIGTERM'), 0);
      observation.resolve(getDemoObservation());
      await lateSettlement.promise;
      assert.equal(accessesAfterClose, 0);
    });
}

test('runtime HTTP errors stop the application and preserve the original error', async (t) => {
  const f = fixture(t);
  const app = await f.start();
  const error = new Error('private HTTP failure');
  app.server.emit('error', error);
  const result = await app.done;
  assert.equal(result.error, error);
  assert.equal(result.forced, true);
  assert.equal(app.server.listening, false);
  assert.equal(f.closes, 1);
});

test('HTTP close and scheduler stop failures escalate cleanup without masking the first error', async (t) => {
  const closeError = new Error('private HTTP close failure');
  const f = fixture(t, {
    makeServer(app) {
      const server = createServer(app);
      const close = server.close.bind(server);
      let fail = true;
      server.close = (callback) => {
        if (fail) { fail = false; throw closeError; }
        return close(callback);
      };
      return server;
    },
    makeScheduler(db, options) {
      const scheduler = createMonitoringScheduler(db, options);
      return { ...scheduler, forceStop() {
        scheduler.forceStop();
        throw new Error('private scheduler stop failure');
      } };
    },
  });
  const app = await f.start();
  const result = await app.stop();
  assert.equal(result.error, closeError);
  assert.equal(result.forced, true);
  assert.equal(app.server.listening, false);
  assert.equal(f.closes, 1);
  assert.deepEqual(f.diagnostics, [{ code: 'HTTP_CLOSE_FAILED' }, { code: 'SCHEDULER_STOP_FAILED' }]);
});

test('deadline creation failure immediately fences and forces shutdown without waiting for an unsettled adapter',
  async (t) => {
    const error = new Error('private timer creation failure');
    const entered = Promise.withResolvers();
    const observation = Promise.withResolvers();
    const settled = Promise.withResolvers();
    let httpGate, schedulerGate, fencedAtAbort, fencedAtSocketClose;
    const f = fixture(t, {
      setTimer() { throw error; },
      makeApp(db, hosts, options) {
        httpGate = options.databaseGate;
        return createApp(db, hosts, options);
      },
      makeServer(app) {
        const server = createServer(app);
        const close = server.closeAllConnections.bind(server);
        server.closeAllConnections = () => {
          fencedAtSocketClose = httpGate.isFenced && schedulerGate.isFenced;
          close();
        };
        return server;
      },
      makeScheduler(db, options) {
        schedulerGate = options.databaseGate;
        const run = createMonitoringRunner(db, { adapter(_scenario, { signal }) {
          signal.addEventListener('abort', () => {
            fencedAtAbort = httpGate.isFenced && schedulerGate.isFenced;
          });
          entered.resolve();
          return observation.promise;
        } });
        return createMonitoringScheduler(db, { ...options, runner(claim, call) {
          return run(claim, { ...call, onSettled(event) { call.onSettled(event); settled.resolve(); } });
        } });
      },
    });
    const app = await f.start();
    await entered.promise;
    let stopped;
    try {
      httpGate.run(() => schedulerGate.run(() => {
        stopped = app.stop();
        assert.equal(app.forceStop(), stopped);
        assert.equal(fencedAtAbort, true);
        assert.equal(fencedAtSocketClose, true);
        assert.equal(f.db.isOpen, true);
        assert.equal(httpGate.isQuiescent, false);
        assert.equal(schedulerGate.isQuiescent, false);
      }));
      const result = await stopped;
      assert.equal(result.forced, true);
      assert.equal(result.error, error);
      assert.equal(f.closes, 1);
      assert.equal(f.db.isOpen, false);
      assert.equal(app.server.listening, false);
      assert.equal(f.signals.listenerCount('SIGINT'), 0);
      assert.equal(f.signals.listenerCount('SIGTERM'), 0);
      assert.deepEqual(f.diagnostics, [{ code: 'SHUTDOWN_TIMER_CREATE_FAILED' }]);
    } finally {
      if (stopped) await app.forceStop();
      else {
        void app.forceStop();
        await new Promise((resolve) => app.server.close(resolve));
      }
      observation.resolve(getDemoObservation());
      await settled.promise;
    }
  });

test('deadline cancellation failure preserves the error and completes all finalization steps', async (t) => {
  const error = new Error('private timer cancellation failure');
  let httpGate, schedulerGate;
  let lateDeadline;
  let clears = 0;
  const f = fixture(t, {
    setTimer(callback) { lateDeadline = callback; return 1; },
    clearTimer(handle) {
      assert.equal(handle, 1);
      assert.equal(httpGate.isFenced && schedulerGate.isFenced, true);
      assert.equal(httpGate.isQuiescent && schedulerGate.isQuiescent, true);
      assert.equal(f.db.isOpen, true);
      clears++;
      throw error;
    },
    makeApp(db, hosts, options) {
      httpGate = options.databaseGate;
      return createApp(db, hosts, options);
    },
    makeScheduler(db, options) {
      schedulerGate = options.databaseGate;
      return createMonitoringScheduler(db, options);
    },
  });
  const app = await f.start();
  const closed = once(app.server, 'close');
  const stopped = app.stop();
  let settlement;
  void stopped.then((value) => { settlement = value; });
  await closed;
  await flush();
  assert.ok(settlement);
  const result = await stopped;
  assert.equal(await app.done, result);
  assert.equal(app.stop(), stopped);
  assert.equal(result.error, error);
  assert.equal(result.forced, false);
  assert.equal(clears, 1);
  assert.equal(f.closes, 1);
  assert.equal(f.db.isOpen, false);
  assert.equal(app.server.listening, false);
  assert.equal(f.signals.listenerCount('SIGINT'), 0);
  assert.equal(f.signals.listenerCount('SIGTERM'), 0);
  assert.equal(lateDeadline(), stopped);
  assert.equal(f.closes, 1);
  assert.deepEqual(f.diagnostics, [{ code: 'SHUTDOWN_TIMER_CLEAR_FAILED' }]);
  // Node's test runner also fails the test if finalization produces an unhandled rejection.
  await flush();
});

test('an exception during listener removal does not skip subsequent cleanup', async (t) => {
  const f = fixture(t);
  const error = new Error('private listener removal failure');
  f.signals.on('removeListener', (event) => {
    if (event === 'SIGINT') throw error;
  });
  const app = await f.start();
  const result = await app.stop();
  assert.equal(result.error, error);
  assert.equal(f.db.isOpen, false);
  assert.equal(f.signals.listenerCount('SIGINT'), 0);
  assert.equal(f.signals.listenerCount('SIGTERM'), 0);
  assert.deepEqual(f.diagnostics, [{ code: 'LISTENER_REMOVE_FAILED' }]);
});
