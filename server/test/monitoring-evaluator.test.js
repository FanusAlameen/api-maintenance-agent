import assert from 'node:assert/strict';
import { test } from 'node:test';
import { evaluateResponse } from '../src/monitoring/evaluate.js';
import { runDemoCheck } from '../src/monitoring/demo.js';

const configuration = { expectedStatus: 200, maxResponseTimeMs: 500 };
const response = { status: 200, elapsedMs: 500 };
const pass = { outcome: 'pass', diagnostics: [] };

function evaluateJson(bodyText, jsonExpectations) {
  return evaluateResponse({ ...configuration, jsonExpectations }, { ...response, bodyText });
}

function fail(...diagnostics) {
  return { outcome: 'fail', diagnostics };
}

test('status and latency are evaluated independently and the latency threshold is inclusive', () => {
  assert.deepEqual(evaluateResponse(configuration, response), pass);
  assert.deepEqual(evaluateResponse(configuration, { ...response, status: 503 }),
    fail({ code: 'HTTP_STATUS_MISMATCH' }));
  assert.deepEqual(evaluateResponse(configuration, { ...response, elapsedMs: 500.01 }),
    fail({ code: 'LATENCY_LIMIT_EXCEEDED' }));
  assert.deepEqual(evaluateResponse({ ...configuration, expectedStatus: 302 },
    { status: 302, elapsedMs: 0 }), pass);
});

test('invalid elapsed times are evaluation errors even when the HTTP status fails', () => {
  const expected = {
    outcome: 'evaluation_error', diagnostics: [{ code: 'INVALID_ELAPSED_TIME' }],
  };
  assert.deepEqual(evaluateResponse(configuration, { status: 200 }), expected);
  for (const elapsedMs of [NaN, Infinity, -Infinity, -1, '0', '500', '501', null]) {
    assert.deepEqual(evaluateResponse(configuration, { status: 200, elapsedMs }), expected);
  }
  assert.deepEqual(evaluateResponse(configuration, { status: 503, elapsedMs: NaN }), expected);
});

test('only configured JSON rules require a nonempty valid JSON body', () => {
  assert.deepEqual(evaluateJson('plain text', []), pass);
  const rules = [{ path: ['service', 'status'], type: 'string', expectedValue: 'ready' }];
  assert.deepEqual(evaluateJson('{"service":{"status":"ready"}}', rules), pass);
  assert.deepEqual(evaluateJson('{"service":', rules), fail({ code: 'JSON_BODY_INVALID' }));
  assert.deepEqual(evaluateJson('', rules), fail({ code: 'JSON_BODY_EMPTY' }));
  assert.deepEqual(evaluateJson(' \n\t\r', rules), fail({ code: 'JSON_BODY_EMPTY' }));
  assert.deepEqual(evaluateJson('\u00a0', rules), fail({ code: 'JSON_BODY_INVALID' }));
});

test('JSON rules require string body input without coercion or exception details', () => {
  const rules = [{ path: ['value'], type: 'number' }];
  const objectBody = {
    toString() { assert.fail('Body input must not be coerced'); },
  };
  const expected = {
    outcome: 'evaluation_error', diagnostics: [{ code: 'INVALID_BODY_TYPE' }],
  };
  for (const body of [objectBody, null, undefined, 0, false, [], new String('{"value":1}')]) {
    assert.deepEqual(evaluateJson(body, rules), expected);
  }
  assert.deepEqual(evaluateResponse({ ...configuration, jsonExpectations: rules },
    { status: 503, elapsedMs: 800, bodyText: objectBody }), expected);
  assert.deepEqual(evaluateJson(objectBody, []), pass);
});

test('nested paths distinguish own properties, missing properties, and null', () => {
  const rules = [{ path: ['service', 'status'], type: 'null', expectedValue: null }];
  assert.deepEqual(evaluateJson('{"service":{"status":null}}', rules), pass);
  for (const body of ['{"service":{}}', '{"service":null}', 'null', '{"service":[]}']) {
    assert.deepEqual(evaluateJson(body, rules), fail({ code: 'JSON_FIELD_MISSING', ruleIndex: 0 }));
  }
  assert.deepEqual(evaluateJson('{}', [{ path: ['constructor'], type: 'object' }]),
    fail({ code: 'JSON_FIELD_MISSING', ruleIndex: 0 }));
  assert.deepEqual(evaluateJson('{"service.status":"ready"}',
    [{ path: ['service.status'], type: 'string' }]), pass);
});

test('all six JSON types are checked without coercion', () => {
  const values = { string: '', number: 0, boolean: false, object: {}, array: [], null: null };
  for (const [type, value] of Object.entries(values)) {
    const rules = [{ path: ['value'], type }];
    assert.deepEqual(evaluateJson(JSON.stringify({ value }), rules), pass, type);
    const wrong = type === 'object' ? [] : {};
    assert.deepEqual(evaluateJson(JSON.stringify({ value: wrong }), rules),
      fail({ code: 'JSON_TYPE_MISMATCH', ruleIndex: 0 }), type);
  }
  assert.deepEqual(evaluateJson('{"value":1e999}', [{ path: ['value'], type: 'number' }]),
    fail({ code: 'JSON_TYPE_MISMATCH', ruleIndex: 0 }));
});

test('false, zero, empty strings and null are exact expected values', () => {
  for (const [type, expectedValue, differentValue] of [
    ['boolean', false, true], ['number', 0, 1], ['string', '', 'nonempty'],
  ]) {
    const rules = [{ path: ['value'], type, expectedValue }];
    assert.deepEqual(evaluateJson(JSON.stringify({ value: expectedValue }), rules), pass, type);
    assert.deepEqual(evaluateJson(JSON.stringify({ value: differentValue }), rules),
      fail({ code: 'JSON_VALUE_MISMATCH', ruleIndex: 0 }), type);
    assert.deepEqual(evaluateJson(JSON.stringify({ value: String(expectedValue) }), rules),
      type === 'string' ? pass : fail({ code: 'JSON_TYPE_MISMATCH', ruleIndex: 0 }), type);
  }
  assert.deepEqual(evaluateJson('{"value":null}',
    [{ path: ['value'], type: 'null', expectedValue: null }]), pass);
});

test('diagnostics expose fixed codes and rule indexes only', () => {
  const marker = 'private-test-marker';
  const jsonExpectations = Array.from({ length: 10 }, (_, index) => ({
    path: [marker + index], type: 'string', expectedValue: marker,
  }));
  const bodyText = JSON.stringify(Object.fromEntries(
    jsonExpectations.map(({ path: [field] }) => [field, marker + '-observed']),
  ));
  assert.deepEqual(evaluateResponse({ ...configuration, jsonExpectations },
    { status: 500, elapsedMs: 800, bodyText }), fail(
    { code: 'HTTP_STATUS_MISMATCH' },
    { code: 'LATENCY_LIMIT_EXCEEDED' },
    ...jsonExpectations.map((_, ruleIndex) => ({ code: 'JSON_VALUE_MISMATCH', ruleIndex })),
  ));
  assert.deepEqual(evaluateJson('{"' + marker + '":', jsonExpectations),
    fail({ code: 'JSON_BODY_INVALID' }));
});

for (const [scenario, code] of [
  ['healthy', null],
  ['http-500', 'HTTP_STATUS_MISMATCH'],
  ['slow', 'LATENCY_LIMIT_EXCEEDED'],
  ['contract-drift', 'JSON_VALUE_MISMATCH'],
]) {
  test('offline demo evaluates the ' + scenario + ' scenario', () => {
    const diagnostic = scenario === 'contract-drift' ? { code, ruleIndex: 0 } : { code };
    assert.deepEqual(runDemoCheck(scenario), {
      source: 'demo', scenario, ...(code ? fail(diagnostic) : pass),
    });
  });
}

test('demo defaults to healthy and rejects unknown scenario names without echoing them', () => {
  assert.deepEqual(runDemoCheck(), runDemoCheck('healthy'));
  assert.throws(() => runDemoCheck('private-test-marker'), { message: 'Unknown demo scenario.' });
});
