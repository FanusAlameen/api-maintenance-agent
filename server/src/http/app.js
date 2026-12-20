import express from 'express';
import { checkDatabase } from '../db/database.js';
import { createEndpointsRouter } from './endpoints.js';
import { createIncidentsRouter } from './incidents.js';

function requireLocalHost(request, response, next) {
  const { localAddress, localPort } = request.socket;
  const localHost = localAddress === '::1' ? '[::1]' : localAddress;
  const hosts = request.headersDistinct.host ?? [];
  const authority = hosts.length === 1 ? hosts[0].toLowerCase() : '';
  const allowed = (localHost === '127.0.0.1' || localHost === '[::1]')
    && [localHost, 'localhost'].some((host) =>
      authority === host + ':' + localPort || (localPort === 80 && authority === host));

  if (!allowed) {
    return response.status(400).json({
      error: { code: 'INVALID_HOST', message: 'Invalid Host header.' },
    });
  }
  next();
}

export function createApp(db, allowedHosts = new Set(), { databaseGate, isAccepting = () => true } = {}) {
  const app = express();
  app.disable('x-powered-by');
  app.use(requireLocalHost);
  app.use((_request, response, next) => {
    if (!isAccepting()) {
      return response.status(503).json({ error: { code: 'UNAVAILABLE', message: 'Backend is unavailable.' } });
    }
    next();
  });
  // Startup has already verified SQLite before this app begins serving requests.
  let databaseAvailable = true;

  app.get('/api/health', (_request, response) => {
    response.json({ status: 'ok' });
  });

  app.get('/api/ready', (_request, response) => {
    response.set('Cache-Control', 'no-store');
    try {
      if (databaseGate) databaseGate.run(() => checkDatabase(db));
      else checkDatabase(db);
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

  app.use('/api/endpoints', createEndpointsRouter(db, allowedHosts, databaseGate));
  app.use('/api/incidents', createIncidentsRouter(db, databaseGate));
  return app;
}
