import { once } from 'node:events';
import { createServer } from 'node:http';
import { readConfig } from './config.js';
import { createDatabaseAccessGate } from './db/access-gate.js';
import { checkDatabase, openDatabase } from './db/database.js';
import { migrateDatabase } from './db/migrate.js';
import { createApp } from './http/app.js';
import { createMonitoringScheduler } from './monitoring/scheduler.js';

export async function startApplication({
  config = readConfig(),
  open = openDatabase,
  check = checkDatabase,
  migrate = migrateDatabase,
  makeApp = createApp,
  makeServer = createServer,
  makeScheduler = createMonitoringScheduler,
  signalSource = process,
  setTimer = setTimeout,
  clearTimer = clearTimeout,
  shutdownGraceMs = 5000,
  onDiagnostic = ({ code }) => console.error(code),
} = {}) {
  const httpGate = createDatabaseAccessGate();
  const schedulerGate = createDatabaseAccessGate();
  const startWait = new AbortController();
  const completion = Promise.withResolvers();
  const sockets = new Set();
  const cleanupFailures = [];
  let db, server, scheduler, deadline;
  let starting = true;
  let accepting = false;
  let stopping = false;
  let forcing = false;
  let httpDone = false;
  let schedulerDone = false;
  let finalizing = false;
  let primaryError;

  function diagnostic(code) {
    try {
      void Promise.resolve(onDiagnostic({ code })).catch(() => {});
    } catch {
      // Diagnostics cannot interrupt lifecycle cleanup.
    }
  }

  function cleanupFailure(code, error) {
    cleanupFailures.push({ code, error });
    diagnostic(code);
  }

  function removeLifecycleListener(emitter, event, listener) {
    try {
      emitter.removeListener(event, listener);
    } catch (error) {
      cleanupFailure('LISTENER_REMOVE_FAILED', error);
    }
  }

  function onConnection(socket) {
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
    if (forcing) socket.destroy();
  }

  function onServerError(error) {
    if (stopping) {
      cleanupFailure('HTTP_SERVER_ERROR_DURING_STOP', error);
      forceStop();
    } else {
      primaryError ??= error;
      if (!starting) forceStop();
    }
  }

  function onSignal() {
    if (stopping) forceStop();
    else stop();
  }

  async function finish() {
    if (!stopping || !httpDone || !schedulerDone || finalizing) return;
    finalizing = true;
    httpGate.fence();
    schedulerGate.fence();
    await Promise.all([httpGate.whenQuiescent(), schedulerGate.whenQuiescent()]);
    if (deadline !== undefined) {
      const handle = deadline;
      deadline = undefined;
      try {
        clearTimer(handle);
      } catch (error) {
        cleanupFailure('SHUTDOWN_TIMER_CLEAR_FAILED', error);
      }
    }
    try {
      db?.close();
    } catch (error) {
      cleanupFailure('DATABASE_CLOSE_FAILED', error);
    }
    removeLifecycleListener(signalSource, 'SIGINT', onSignal);
    removeLifecycleListener(signalSource, 'SIGTERM', onSignal);
    if (!server?.listening) {
      if (server) {
        removeLifecycleListener(server, 'error', onServerError);
        removeLifecycleListener(server, 'connection', onConnection);
      }
    }
    completion.resolve({ error: primaryError ?? cleanupFailures[0]?.error, cleanupFailures, forced: forcing });
  }

  function finishHttp() {
    httpDone = true;
    httpGate.fence();
    void finish();
  }

  function closeHttp(retry = false) {
    if (!server) {
      finishHttp();
      return;
    }
    function closed(error) {
      if (error && error.code !== 'ERR_SERVER_NOT_RUNNING') {
        cleanupFailure('HTTP_CLOSE_FAILED', error);
        forceStop();
        if (!retry && server.listening) {
          closeHttp(true);
          return;
        }
      }
      finishHttp();
    }
    try {
      server.close(closed);
    } catch (error) {
      closed(error);
    }
  }

  function finishScheduler() {
    schedulerDone = true;
    void finish();
  }

  function stopScheduler(force) {
    if (!scheduler) {
      finishScheduler();
      return;
    }
    function failed(error) {
      cleanupFailure('SCHEDULER_STOP_FAILED', error);
      if (!forcing) forceStop();
      else finishScheduler();
    }
    try {
      const stopped = force ? scheduler.forceStop() : scheduler.stop();
      void Promise.resolve(stopped).then(finishScheduler, failed);
    } catch (error) {
      failed(error);
    }
  }

  function destroyConnections() {
    try {
      server?.closeAllConnections();
    } catch (error) {
      cleanupFailure('HTTP_FORCE_CLOSE_FAILED', error);
    }
    for (const socket of sockets) socket.destroy();
  }

  function forceStop() {
    if (!stopping) return beginStop(true);
    if (forcing || finalizing) return completion.promise;
    forcing = true;
    // Fence both admission paths before cancellation or socket destruction can trigger callbacks.
    httpGate.fence();
    schedulerGate.fence();
    stopScheduler(true);
    destroyConnections();
    return completion.promise;
  }

  function beginStop(force) {
    stopping = true;
    accepting = false;
    let timerFailure;
    if (!force) {
      try {
        deadline = setTimer(forceStop, shutdownGraceMs);
      } catch (error) {
        force = true;
        timerFailure = { error };
      }
    }
    if (force) {
      // Stop accepting connections before force-closing them.
      httpGate.fence();
      schedulerGate.fence();
      forcing = true;
    }
    if (timerFailure) cleanupFailure('SHUTDOWN_TIMER_CREATE_FAILED', timerFailure.error);
    startWait.abort();
    closeHttp();
    if (force || !forcing) stopScheduler(forcing);
    if (force) destroyConnections();
    return completion.promise;
  }

  function stop() {
    return stopping ? completion.promise : beginStop(false);
  }

  try {
    db = open(config.databasePath);
    check(db);
    migrate(db);
    scheduler = makeScheduler(db, {
      databaseGate: schedulerGate, includeExternal: true, allowedHosts: config.endpointAllowedHosts,
      onDiagnostic: ({ code }) => diagnostic(code),
    });
    const app = makeApp(db, config.endpointAllowedHosts, { databaseGate: httpGate, isAccepting: () => accepting });
    server = makeServer(app);
    server.on('error', onServerError);
    server.on('connection', onConnection);
    signalSource.on('SIGINT', onSignal);
    signalSource.on('SIGTERM', onSignal);
    const listening = once(server, 'listening', { signal: startWait.signal });
    try {
      server.listen(config.port, config.host);
      await listening;
    } catch (error) {
      startWait.abort();
      await listening.catch(() => {});
      throw error;
    }
    if (primaryError) throw primaryError;
    if (!stopping) {
      scheduler.start();
      if (primaryError) throw primaryError;
      accepting = !stopping;
    }
    starting = false;
  } catch (error) {
    starting = false;
    if (stopping && !primaryError && error.name === 'AbortError') {
      await completion.promise;
    } else {
      primaryError ??= error;
      await forceStop();
      throw primaryError;
    }
  }

  return {
    server,
    stop,
    forceStop,
    done: completion.promise,
    get isRunning() { return accepting; },
  };
}
