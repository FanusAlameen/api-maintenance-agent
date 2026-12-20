import { readFileSync } from 'node:fs';

const migrations = [
  new URL('./migrations/001_create_endpoints.sql', import.meta.url),
  new URL('./migrations/002_create_monitoring_history.sql', import.meta.url),
  new URL('./migrations/003_create_monitoring_reservations.sql', import.meta.url),
  new URL('./migrations/004_create_incidents.sql', import.meta.url),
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
    const { count } = db.prepare(`
      SELECT count(*) AS count FROM sqlite_schema WHERE type = 'trigger' AND tbl_name = 'check_runs'
        AND name IN ('check_runs_sync_external_sequence', 'check_runs_sync_demo_sequence',
          'check_runs_guard_reservation_identity')
    `).get();
    if (count !== 3) {
      throw new Error('Incomplete monitoring migration 003. See the database compatibility policy in the README.');
    }
    db.exec('COMMIT');
  } catch (error) {
    if (db.isTransaction) db.exec('ROLLBACK');
    throw error;
  }
}
