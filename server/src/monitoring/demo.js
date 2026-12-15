import { evaluateResponse } from './evaluate.js';

const expectations = {
  expectedStatus: 200,
  maxResponseTimeMs: 500,
  jsonExpectations: [{ path: ['service', 'status'], type: 'string', expectedValue: 'ready' }],
};

const healthy = { status: 200, elapsedMs: 80, bodyText: '{"service":{"status":"ready"}}' };
const scenarios = new Map([
  ['healthy', healthy],
  ['http-500', { ...healthy, status: 500 }],
  ['slow', { ...healthy, elapsedMs: 1500 }],
  ['contract-drift', { ...healthy, bodyText: '{"service":{"status":"degraded"}}' }],
]);

export function getDemoObservation(scenario = 'healthy') {
  const response = scenarios.get(scenario);
  if (!response) throw new Error('Unknown demo scenario.');

  return { ...response };
}

export function evaluateDemoObservation(observation) {
  return evaluateResponse(expectations, observation);
}

export function runDemoCheck(scenario = 'healthy') {
  return { source: 'demo', scenario, ...evaluateDemoObservation(getDemoObservation(scenario)) };
}
