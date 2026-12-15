import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readConfig } from '../src/config.js';
import { createEndpointInput, parseEndpointUrl, patchEndpointInput }
  from '../src/endpoints/validation.js';

test('hostname allowlist is exact, normalized and empty by default', () => {
  assert.equal(readConfig({}).endpointAllowedHosts.size, 0);
  assert.deepEqual(readConfig({
    ENDPOINT_ALLOWED_HOSTS: ' API.Example.COM., bücher.example, api.example.com ',
  }).endpointAllowedHosts, new Set(['api.example.com', 'xn--bcher-kva.example']));

  for (const value of ['*.example.com', 'https://example.com', 'example.com:443',
    'localhost', 'test.localhost.', 'localhost.localdomain', 'LOCALHOST.LocalDomain.',
    '127.0.0.1', '0x7f000001', '[::1]',
    'example.com,', 'exam%70le.com', 'api..example.com']) {
    assert.throws(() => readConfig({ ENDPOINT_ALLOWED_HOSTS: value }),
      /^Error: Invalid configuration: ENDPOINT_ALLOWED_HOSTS$/, value);
  }
});

test('URL parsing canonicalizes approved URL shapes without network access', () => {
  assert.equal(parseEndpointUrl('HTTPS://API.Example.com.:443/status').href,
    'https://api.example.com/status');
  assert.equal(parseEndpointUrl('https://bücher.example').href, 'https://xn--bcher-kva.example/');
  assert.equal(parseEndpointUrl('https://api.example.com/a%3Fb%23c').href,
    'https://api.example.com/a%3Fb%23c');
});

test('malformed and unsafe URL shapes are rejected', () => {
  for (const url of [
    'api.example.com', 'https://', 'https:///api.example.com', 'https://api..example.com',
    'http://api.example.com', 'file:///example', 'https://api.example.com:444',
    'https://api.example.com:invalid', 'https://user:pass@api.example.com',
    'https://@api.example.com', 'https://api.example.com?', 'https://api.example.com#',
    'https://api.example.com/?q=1', 'https://api.example.com/#status',
    'https://localhost', 'https://one.localhost.', 'https://localhost.localdomain',
    'https://LOCALHOST.LocalDomain.', 'https://127.0.0.1',
    'https://192.168.1.1', 'https://203.0.113.1', 'https://0x7f000001',
    'https://[::1]', 'https://[::ffff:127.0.0.1]', 'https://api.example.com\\path',
    'https://api.examp\tle.com', 'https://api.example.com/%0a' + 'a'.repeat(2048),
  ]) {
    assert.equal(parseEndpointUrl(url), null, url);
  }
});

test('endpoint schemas enforce scalar expectations and reject unknown or invalid input', () => {
  const valid = {
    name: 'Example', url: 'https://api.example.com', expectedStatus: 200, maxResponseTimeMs: 500,
  };
  const rules = [
    { path: ['service.status'], type: 'boolean', expectedValue: false },
    { path: ['service', 'status'], type: 'number', expectedValue: 0 },
    { path: ['optional'], type: 'null', expectedValue: null },
    { path: ['items'], type: 'array' },
  ];
  assert.deepEqual(createEndpointInput.parse({ ...valid, jsonExpectations: rules }), {
    ...valid, jsonExpectations: rules, method: 'GET', enabled: true,
  });
  for (const fields of [
    { name: ' ' }, { expectedStatus: 199 }, { maxResponseTimeMs: 60001 }, { method: 'POST' },
    { enabled: 'false' }, { id: 'client-id' }, { source: 'demo' }, { health: 'ok' },
    { jsonExpectations: [rules[0], rules[0]] },
    { jsonExpectations: [{ path: [], type: 'object' }] },
    { jsonExpectations: [{ path: ['items'], type: 'array', expectedValue: [] }] },
    { jsonExpectations: [{ path: ['flag'], type: 'boolean', expectedValue: 'false' }] },
    { jsonExpectations: Array.from({ length: 11 }, (_, i) => ({ path: [String(i)], type: 'null' })) },
  ]) {
    assert.equal(createEndpointInput.safeParse({ ...valid, ...fields }).success, false);
  }
  assert.equal(patchEndpointInput.safeParse({}).success, false);
  assert.deepEqual(patchEndpointInput.parse({ jsonExpectations: [], enabled: false }),
    { jsonExpectations: [], enabled: false });
});
