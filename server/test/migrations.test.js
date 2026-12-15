import assert from 'node:assert/strict';
import { mkdtempSync, rmdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { openDatabase } from '../src/db/database.js';
import { insertEndpoint, listEndpoints } from '../src/db/endpoints.js';
import { migrateDatabase } from '../src/db/migrate.js';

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
  migrateDatabase(db);
  assert.equal(schemaVersion(db), 1);
  const endpoint = insertEndpoint(db, {
    name: 'Test', url: 'https://api.example.test/', method: 'GET', expectedStatus: 200,
    maxResponseTimeMs: 500, jsonExpectations: [], enabled: true,
  });
  db.close();
  db = openDatabase(path);
  migrateDatabase(db);
  assert.equal(schemaVersion(db), 1);
  assert.equal(db.prepare('SELECT value FROM sentinel').get().value, 'preserved');
  assert.deepEqual(listEndpoints(db), [endpoint]);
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
        assert.equal(schemaVersion(db), 1);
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
  assert.equal(schemaVersion(db), 1);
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
