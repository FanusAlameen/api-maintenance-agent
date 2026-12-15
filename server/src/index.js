import { once } from 'node:events';
import { createServer } from 'node:http';
import { readConfig } from './config.js';
import { checkDatabase, openDatabase } from './db/database.js';
import { migrateDatabase } from './db/migrate.js';
import { createApp } from './http/app.js';

const shutdownGraceMs = 5000;

async function start() {
  const { host, port, databasePath, endpointAllowedHosts } = readConfig();
  const db = openDatabase(databasePath);
  let server;

  try {
    checkDatabase(db);
    migrateDatabase(db);
    server = createServer(createApp(db, endpointAllowedHosts));
    server.listen(port, host);
    await once(server, 'listening');
  } catch (error) {
    db.close();
    throw error;
  }

  const urlHost = host === '::1' ? '[::1]' : host;
  console.log(`API Maintenance Agent listening at http://${urlHost}:${port}`);

  let shuttingDown = false;
  function shutdown() {
    if (shuttingDown) return;
    shuttingDown = true;

    const deadline = setTimeout(() => server.closeAllConnections(), shutdownGraceMs);
    deadline.unref();
    server.close(() => {
      clearTimeout(deadline);
      // The current routes access SQLite synchronously, so no query outlives its connection.
      db.close();
      console.log('Backend stopped.');
    });
  }

  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

start().catch((error) => {
  console.error(`Backend startup failed: ${error.message}`);
  process.exitCode = 1;
});
