import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer, request as httpRequest } from 'node:http';
import { test } from 'node:test';
import { readConfig } from '../src/config.js';
import { openDatabase } from '../src/db/database.js';
import { migrateDatabase } from '../src/db/migrate.js';
import { createApp } from '../src/http/app.js';

const configuration = {
  name: 'Test API',
  url: 'HTTPS://API.Example.test.:443/status',
  expectedStatus: 200,
  maxResponseTimeMs: 500,
};

async function serve(t, allowlist = 'api.example.test,other.example.test') {
  const db = openDatabase(':memory:');
  const { endpointAllowedHosts } = readConfig({ ENDPOINT_ALLOWED_HOSTS: allowlist });
  const server = createServer(createApp(db, endpointAllowedHosts));
  t.after(async () => {
    try {
      if (server.listening) await new Promise((resolve) => server.close(resolve));
    } finally {
      if (db.isOpen) db.close();
    }
  });
  migrateDatabase(db);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');

  const base = 'http://127.0.0.1:' + server.address().port + '/api/endpoints';
  const request = (path = '', method = 'GET', data, headers = {}) => fetch(base + path, {
    method,
    headers: data === undefined ? headers : { 'Content-Type': 'application/json', ...headers },
    body: typeof data === 'string' ? data : JSON.stringify(data),
  });
  return { db, endpointAllowedHosts, request, port: server.address().port };
}

function postWithHost(port, host) {
  const body = JSON.stringify(configuration);
  return new Promise((resolve, reject) => {
    const request = httpRequest({
      hostname: '127.0.0.1',
      port,
      path: '/api/endpoints',
      method: 'POST',
      headers: [
        ...(Array.isArray(host) ? host : [host]).flatMap((value) => ['Host', value]),
        'X-Forwarded-Host', '127.0.0.1:' + port,
        'Content-Type', 'application/json',
        'Content-Length', String(Buffer.byteLength(body)),
      ],
    }, (response) => {
      response.setEncoding('utf8');
      let data = '';
      response.on('data', (chunk) => { data += chunk; });
      response.on('error', reject);
      response.on('end', () => resolve({ status: response.statusCode, body: data }));
    });
    request.on('error', reject);
    request.end(body);
  });
}

test('only the expected local authorities on the listener port reach the registry', async (t) => {
  const { port, request } = await serve(t);
  for (const host of [
    'unknown.example.test:' + port, 'localhost:' + (port === 3000 ? 3001 : 3000),
    'localhost', 'localhost:' + port + '/extra', 'localhost:' + port + ', 127.0.0.1:' + port,
    ['localhost:' + port, 'localhost:' + port],
  ]) {
    const response = await postWithHost(port, host);
    assert.equal(response.status, 400);
    assert.deepEqual(JSON.parse(response.body), {
      error: { code: 'INVALID_HOST', message: 'Invalid Host header.' },
    });
  }
  assert.deepEqual(await (await request()).json(), []);
  assert.equal((await postWithHost(port, 'LOCALHOST:' + port)).status, 201);
  assert.equal((await postWithHost(port, '127.0.0.1:' + port)).status, 201);
});

test('the localhost.localdomain alias is rejected on create and URL update', async (t) => {
  const { request } = await serve(t);
  const endpoint = await (await request('', 'POST', configuration)).json();
  const path = '/' + endpoint.id;
  for (const url of ['https://localhost.localdomain/', 'https://LOCALHOST.LocalDomain./']) {
    const create = await request('', 'POST', { ...configuration, url });
    const patch = await request(path, 'PATCH', { url });
    for (const response of [create, patch]) {
      assert.equal(response.status, 400);
      assert.deepEqual((await response.json()).error.fields, ['url']);
    }
  }
  assert.deepEqual(await (await request()).json(), [endpoint]);
});

test('registry creates, lists, reads, updates and deletes endpoint configurations', async (t) => {
  const { request } = await serve(t);
  assert.deepEqual(await (await request()).json(), []);
  const rules = [{ path: ['ready'], type: 'boolean', expectedValue: false }];
  const created = await request('', 'POST', { ...configuration, jsonExpectations: rules });
  assert.equal(created.status, 201);
  const endpoint = await created.json();
  const path = '/' + endpoint.id;
  assert.equal(created.headers.get('location'), '/api/endpoints' + path);
  assert.equal(endpoint.url, 'https://api.example.test/status');
  assert.equal(endpoint.method, 'GET');
  assert.equal(endpoint.enabled, true);
  assert.equal(endpoint.createdAt, endpoint.updatedAt);
  assert.deepEqual(endpoint.jsonExpectations, rules);
  assert.deepEqual(Object.keys(endpoint).sort(), [
    'id', 'name', 'url', 'method', 'expectedStatus', 'maxResponseTimeMs',
    'jsonExpectations', 'enabled', 'createdAt', 'updatedAt',
  ].sort());
  assert.deepEqual(await (await request(path)).json(), endpoint);
  assert.deepEqual(await (await request()).json(), [endpoint]);

  const patch = await request(path, 'PATCH', { name: 'Renamed', jsonExpectations: [], enabled: false });
  assert.equal(patch.status, 200);
  const updated = await patch.json();
  assert.deepEqual(updated, {
    ...endpoint, name: 'Renamed', jsonExpectations: [], enabled: false, updatedAt: updated.updatedAt,
  });
  assert.ok(updated.updatedAt >= endpoint.updatedAt);
  assert.deepEqual(await (await request()).json(), [updated]);
  const deletion = await request(path, 'DELETE');
  assert.equal(deletion.status, 204);
  assert.equal(await deletion.text(), '');
  assert.equal((await request(path)).status, 404);
  assert.equal((await request(path, 'DELETE')).status, 404);
  assert.deepEqual(await (await request()).json(), []);
});

test('allowlist changes preserve read, disable and delete but prevent re-enabling or writing denied URLs', async (t) => {
  const { request, endpointAllowedHosts } = await serve(t);
  const original = await (await request('', 'POST', configuration)).json();
  const path = '/' + original.id;
  endpointAllowedHosts.delete('api.example.test');

  for (const changes of [{ enabled: true }, { url: original.url },
    { url: 'https://extra.other.example.test' }, { url: 'https://other.example.test.evil.test' }]) {
    const denied = await request(path, 'PATCH', changes);
    assert.equal(denied.status, 400);
    assert.equal((await denied.json()).error.code, 'DESTINATION_DENIED');
  }
  assert.equal((await request(path)).status, 200);
  assert.equal((await request(path, 'PATCH', { enabled: false })).status, 200);
  const reenable = await request(path, 'PATCH', { enabled: true });
  assert.equal(reenable.status, 400);
  assert.equal((await request(path, 'PATCH', {
    enabled: true, url: 'https://OTHER.example.test./new',
  })).status, 200);
  endpointAllowedHosts.clear();
  assert.equal((await request(path, 'DELETE')).status, 204);
  const denied = await request('', 'POST', { ...configuration, enabled: false });
  assert.equal(denied.status, 400);
  assert.equal((await denied.json()).error.code, 'DESTINATION_DENIED');
});

test('concurrent creates allow duplicates and store at most ten endpoints', async (t) => {
  const { request } = await serve(t);
  const results = await Promise.all(Array.from({ length: 14 }, () => request('', 'POST', configuration)));
  const bodies = await Promise.all(results.map((response) => response.json()));
  assert.equal(results.filter((response) => response.status === 201).length, 10);
  assert.equal(results.filter((response) => response.status === 409).length, 4);
  assert.equal(bodies.filter((body) => body.error?.code === 'REGISTRY_FULL').length, 4);
  const endpoints = await (await request()).json();
  assert.equal(endpoints.length, 10);
  assert.equal(new Set(endpoints.map(({ id }) => id)).size, 10);
  assert.deepEqual(endpoints, [...endpoints].sort((a, b) =>
    a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id)));
  assert.equal((await request('/' + endpoints[0].id, 'DELETE')).status, 204);
  assert.equal((await request('', 'POST', configuration)).status, 201);
});

test('registry reports bad inputs, missing IDs and body errors without reflecting input', async (t) => {
  const { request } = await serve(t);
  const unknown = '/' + randomUUID();
  const cases = [
    [request('/not-an-id'), 400, 'INVALID_INPUT'],
    [request('/%FF'), 400, 'INVALID_INPUT'],
    [request(unknown), 404, 'NOT_FOUND'],
    [request(unknown, 'PATCH', { name: 'Valid' }), 404, 'NOT_FOUND'],
    [request('', 'POST', '{"sensitive":'), 400, 'INVALID_INPUT'],
    [request('', 'POST', { ...configuration, url: 'https://user:sensitive@api.example.test' }),
      400, 'INVALID_INPUT'],
    [request('', 'POST', configuration, { 'Content-Type': 'text/plain' }),
      415, 'UNSUPPORTED_MEDIA_TYPE'],
    [request('', 'POST', configuration, { 'Content-Type': 'application/json; charset=iso-8859-1' }),
      415, 'UNSUPPORTED_MEDIA_TYPE'],
    [request('', 'POST', { name: 'x'.repeat(32 * 1024) }), 413, 'BODY_TOO_LARGE'],
  ];
  for (const [pending, status, code] of cases) {
    const response = await pending;
    assert.equal(response.status, status);
    const body = await response.json();
    assert.equal(body.error.code, code);
    assert.doesNotMatch(JSON.stringify(body), /sensitive/);
  }
});

test('unexpected storage failures return a safe JSON 500', async (t) => {
  const { db, request } = await serve(t);
  t.mock.method(console, 'error', () => {});
  db.close();
  const response = await request();
  assert.equal(response.status, 500);
  assert.deepEqual(await response.json(), {
    error: { code: 'INTERNAL_ERROR', message: 'Endpoint registry operation failed.' },
  });
});
