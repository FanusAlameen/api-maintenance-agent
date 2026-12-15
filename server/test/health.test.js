import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempSync, rmSync, statSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { readConfig } from '../src/config.js';
import { openDatabase } from '../src/db/database.js';
import { createApp } from '../src/http/app.js';

async function serve(t, db) {
  const server = createServer(createApp(db));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise((resolve, reject) => {
    server.close((error) => error ? reject(error) : resolve());
  }));
  return `http://127.0.0.1:${server.address().port}`;
}

test('liveness remains available when the database is closed', async (t) => {
  const db = openDatabase(':memory:');
  const url = await serve(t, db);
  db.close();

  const response = await fetch(`${url}/api/health`);
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { status: 'ok' });
});

test('readiness returns 200 with an accessible database file', async (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'api-maintenance-test-'));
  const path = join(directory, 'nested', 'test.sqlite');
  let db;
  t.after(() => {
    db?.close();
    rmSync(path, { force: true });
    rmSync(join(directory, 'nested'), { recursive: true, force: true });
    rmSync(directory, { recursive: true, force: true });
  });
  db = openDatabase(path);
  assert.ok(statSync(path).isFile());
  const url = await serve(t, db);

  const response = await fetch(`${url}/api/ready`);
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { status: 'ready' });
});

test('readiness returns a generic 503 after database access fails', async (t) => {
  const db = openDatabase(':memory:');
  const url = await serve(t, db);
  db.close();

  const response = await fetch(`${url}/api/ready`);
  assert.equal(response.status, 503);
  assert.deepEqual(await response.json(), { status: 'unavailable' });
});

test('configuration applies safe defaults and accepts explicit overrides', () => {
  assert.equal(readConfig({}).host, '127.0.0.1');
  assert.equal(readConfig({}).port, 3000);
  assert.deepEqual(readConfig({ HOST: '::1', PORT: '4100', DATABASE_PATH: ':memory:' }), {
    host: '::1',
    port: 4100,
    databasePath: ':memory:',
    endpointAllowedHosts: new Set(),
  });
});

test('readiness logs each outage and recovery once without exposing the error', async (t) => {
  const db = openDatabase(':memory:');
  t.after(() => db.close());
  let unavailable = false;
  const url = await serve(t, {
    prepare(sql) {
      if (unavailable) throw new Error('private exception details');
      return db.prepare(sql);
    },
  });
  const warn = t.mock.method(console, 'warn', () => {});
  const info = t.mock.method(console, 'info', () => {});

  for (const failed of [false, true, true, false, false, true]) {
    unavailable = failed;
    const response = await fetch(`${url}/api/ready`);
    assert.equal(response.status, failed ? 503 : 200);
    assert.deepEqual(await response.json(), {
      status: failed ? 'unavailable' : 'ready',
    });
  }

  assert.deepEqual(warn.mock.calls.map(({ arguments: args }) => args), [
    ['Readiness check failed: SQLite is unavailable.'],
    ['Readiness check failed: SQLite is unavailable.'],
  ]);
  assert.deepEqual(info.mock.calls.map(({ arguments: args }) => args), [
    ['Readiness recovered: SQLite is available.'],
  ]);
});

test('invalid port, non-loopback host and empty database path are rejected', () => {
  for (const port of ['', '0', '65536', '3.5', 'not-a-port']) {
    assert.throws(() => readConfig({ PORT: port }), /Invalid configuration: PORT/);
  }
  assert.throws(() => readConfig({ HOST: '0.0.0.0' }), /Invalid configuration: HOST/);
  assert.throws(() => readConfig({ DATABASE_PATH: ' ' }), /Invalid configuration: DATABASE_PATH/);
});
