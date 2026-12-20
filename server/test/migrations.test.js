import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, rmdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { openDatabase } from '../src/db/database.js';
import { insertEndpoint, listEndpoints } from '../src/db/endpoints.js';
import { migrateDatabase } from '../src/db/migrate.js';
import { appendCheckRun, listEndpointCheckRuns } from '../src/db/monitoring.js';

function migrateToVersionOne(db) {
  db.exec(readFileSync(new URL('../src/db/migrations/001_create_endpoints.sql', import.meta.url), 'utf8'));
  db.exec('PRAGMA user_version = 1');
}

function schemaVersion(db) {
  return db.prepare('PRAGMA user_version').get().user_version;
}

test('migration preserves existing data and is idempotent across reopening the file', (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'endpoint-migration-'));
  const path = join(directory, 'test.sqlite');
  let db;
  t.after(() => {
    if (db?.isOpen) db.close();
    rmSync(path, { force: true });
    rmdirSync(directory);
  });
  db = openDatabase(path);
  db.exec("CREATE TABLE sentinel (value TEXT); INSERT INTO sentinel VALUES ('preserved')");
  assert.equal(schemaVersion(db), 0);
  migrateToVersionOne(db);
  assert.equal(schemaVersion(db), 1);
  const endpoint = insertEndpoint(db, {
    name: 'Test', url: 'https://api.example.test/', method: 'GET', expectedStatus: 200,
    maxResponseTimeMs: 500, jsonExpectations: [], enabled: true,
  });
  const disabled = insertEndpoint(db, { ...endpoint, enabled: false });
  db.close();
  db = openDatabase(path);
  migrateDatabase(db);
  assert.equal(schemaVersion(db), 4);
  assert.equal(db.prepare('SELECT value FROM sentinel').get().value, 'preserved');
  assert.deepEqual(new Map(listEndpoints(db).map((row) => [row.id, row])),
    new Map([[endpoint.id, endpoint], [disabled.id, disabled]]));
  const state = db.prepare(
    'SELECT monitor_revision, next_check_at, monitoring_state, consecutive_failures, '
    + 'consecutive_successes FROM endpoints WHERE id = ?',
  );
  assert.deepEqual({ ...state.get(endpoint.id) }, {
    monitor_revision: 1, next_check_at: endpoint.createdAt, monitoring_state: 'unknown',
    consecutive_failures: 0, consecutive_successes: 0,
  });
  assert.equal(state.get(disabled.id).next_check_at, null);
  const run = appendCheckRun(db, {
    id: randomUUID(), endpointId: endpoint.id, source: 'external', monitorRevision: 1, checkSequence: 1,
    endpointName: endpoint.name, startedAt: endpoint.createdAt, completedAt: endpoint.createdAt,
    elapsedMs: 0, httpStatus: 200, outcome: 'pass', diagnostics: [],
  });
  db.close();
  db = openDatabase(path);
  migrateDatabase(db);
  assert.equal(schemaVersion(db), 4);
  assert.equal(listEndpoints(db).length, 2);
  assert.deepEqual(listEndpointCheckRuns(db, endpoint.id), [run]);
  assert.equal(db.prepare('SELECT last_applied_check_sequence FROM endpoints WHERE id = ?')
    .get(endpoint.id).last_applied_check_sequence, 1);
});

test('migration rolls back both the new table and version on a failure before commit', (t) => {
  const db = openDatabase(':memory:');
  t.after(() => db.close());
  db.exec("CREATE TABLE sentinel (value TEXT); INSERT INTO sentinel VALUES ('preserved')");

  const failingConnection = {
    prepare: (sql) => db.prepare(sql),
    get isTransaction() { return db.isTransaction; },
    exec(sql) {
      if (sql === 'COMMIT') {
        assert.equal(schemaVersion(db), 4);
        assert.ok(db.prepare("SELECT name FROM sqlite_schema WHERE name = 'endpoints'").get());
        throw new Error('Simulated failure before commit');
      }
      db.exec(sql);
    },
  };
  assert.throws(() => migrateDatabase(failingConnection), /Simulated failure before commit/);
  assert.equal(db.isTransaction, false);
  assert.equal(schemaVersion(db), 0);
  assert.equal(db.prepare("SELECT name FROM sqlite_schema WHERE name = 'endpoints'").get(), undefined);
  assert.equal(db.prepare('SELECT value FROM sentinel').get().value, 'preserved');
  migrateDatabase(db);
  assert.equal(schemaVersion(db), 4);
});

test('migration 002 rolls back altered columns, check history and version from an existing version 1', (t) => {
  const db = openDatabase(':memory:');
  t.after(() => db.close());
  migrateToVersionOne(db);
  const endpoint = insertEndpoint(db, {
    name: 'Existing', url: 'https://api.example.test/', method: 'GET', expectedStatus: 200,
    maxResponseTimeMs: 500, jsonExpectations: [], enabled: true,
  });

  const failingConnection = {
    prepare: (sql) => db.prepare(sql),
    get isTransaction() { return db.isTransaction; },
    exec(sql) {
      if (sql.startsWith('ALTER TABLE endpoints ADD COLUMN last_reserved_check_sequence')) {
        assert.equal(schemaVersion(db), 2);
        assert.equal(db.prepare('SELECT monitor_revision FROM endpoints').get().monitor_revision, 1);
        assert.ok(db.prepare("SELECT name FROM sqlite_schema WHERE name = 'check_runs'").get());
        throw new Error('Simulated migration 002 commit failure');
      }
      db.exec(sql);
    },
  };
  assert.throws(() => migrateDatabase(failingConnection), /Simulated migration 002 commit failure/);
  assert.equal(db.isTransaction, false);
  assert.equal(schemaVersion(db), 1);
  assert.equal(db.prepare("SELECT name FROM sqlite_schema WHERE name = 'check_runs'").get(), undefined);
  assert.equal(db.prepare('PRAGMA table_info(endpoints)').all()
    .some(({ name }) => name === 'monitor_revision'), false);
  assert.deepEqual(listEndpoints(db), [endpoint]);
  migrateDatabase(db);
  assert.equal(schemaVersion(db), 4);
  assert.deepEqual(listEndpoints(db), [endpoint]);
});

test('a conflicting preexisting table or newer schema is left intact', (t) => {
  const db = openDatabase(':memory:');
  t.after(() => db.close());
  db.exec("CREATE TABLE endpoints (legacy TEXT); INSERT INTO endpoints VALUES ('preserved')");
  assert.throws(() => migrateDatabase(db), /already exists/);
  assert.equal(schemaVersion(db), 0);
  db.exec('PRAGMA user_version = 99');
  assert.throws(() => migrateDatabase(db), /Unsupported database schema version/);
  assert.equal(schemaVersion(db), 99);
  assert.equal(db.prepare('SELECT legacy FROM endpoints').get().legacy, 'preserved');
  assert.equal(db.isTransaction, false);
});
