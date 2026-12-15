import { readFileSync } from 'node:fs';

const migrations = [
  new URL('./migrations/001_create_endpoints.sql', import.meta.url),
  new URL('./migrations/002_create_monitoring_history.sql', import.meta.url),
];

export function migrateDatabase(db) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const { user_version: current } = db.prepare('PRAGMA user_version').get();
    if (current < 0 || current > migrations.length) {
      throw new Error('Unsupported database schema version.');
    }

    for (let index = current; index < migrations.length; index++) {
      db.exec(readFileSync(migrations[index], 'utf8'));
      db.exec('PRAGMA user_version = ' + (index + 1));
    }
    db.exec('COMMIT');
  } catch (error) {
    if (db.isTransaction) db.exec('ROLLBACK');
    throw error;
  }
}
