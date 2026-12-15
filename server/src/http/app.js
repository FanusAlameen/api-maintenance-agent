import express from 'express';
import { checkDatabase } from '../db/database.js';

export function createApp(db) {
  const app = express();
  app.disable('x-powered-by');
  // Startup has already verified SQLite before this app begins serving requests.
  let databaseAvailable = true;

  app.get('/api/health', (_request, response) => {
    response.json({ status: 'ok' });
  });

  app.get('/api/ready', (_request, response) => {
    response.set('Cache-Control', 'no-store');
    try {
      checkDatabase(db);
    } catch {
      if (databaseAvailable) {
        console.warn('Readiness check failed: SQLite is unavailable.');
        databaseAvailable = false;
      }
      response.status(503).json({ status: 'unavailable' });
      return;
    }

    if (!databaseAvailable) {
      console.info('Readiness recovered: SQLite is available.');
      databaseAvailable = true;
    }
    response.json({ status: 'ready' });
  });

  return app;
}
