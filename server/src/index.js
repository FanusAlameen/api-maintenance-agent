import { startApplication } from './lifecycle.js';

try {
  const application = await startApplication();
  if (application.isRunning) {
    const { address, port } = application.server.address();
    const host = address === '::1' ? '[::1]' : address;
    console.log(`API Maintenance Agent listening at http://${host}:${port}`);
  }
  const { error, forced } = await application.done;
  if (error) {
    console.error('Backend stopped after a lifecycle failure.');
    process.exitCode = 1;
  } else {
    console.log('Backend stopped.');
  }
  if (forced || error) process.exit(process.exitCode ?? 0);
} catch {
  console.error('Backend startup failed.');
  // Startup failure is reported only after the lifecycle has attempted cleanup.
  process.exit(1);
}
