import { mkdirSync, statSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const databaseIdentities = new WeakMap();

export function openDatabase(path) {
  if (path === ':memory:') {
    const db = new DatabaseSync(path);
    databaseIdentities.set(db, Symbol('private in-memory database'));
    return db;
  }

  const filename = resolve(path);
  mkdirSync(dirname(filename), { recursive: true });
  const db = new DatabaseSync(filename);
  try {
    // File identity follows aliases without folding case or equating different files.
    const file = statSync(filename, { bigint: true });
    if (file.isFile() && file.ino !== 0n) {
      databaseIdentities.set(db, `${file.dev}:${file.ino}`);
    }
    return db;
  } catch (error) {
    try {
      db.close();
    } catch {
      console.error('SQLite cleanup failed.');
    }
    throw error;
  }
}

export function getDatabaseIdentity(db) {
  const identity = databaseIdentities.get(db);
  if (!identity) throw new Error('Monitoring requires a database opened with a stable file or private memory identity.');
  return identity;
}

export function checkDatabase(db) {
  db.prepare('SELECT name FROM sqlite_schema LIMIT 1').get();
}
