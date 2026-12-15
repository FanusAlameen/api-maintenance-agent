import { randomUUID } from 'node:crypto';
import { endpointOutput } from '../endpoints/validation.js';

function toEndpoint(row) {
  return endpointOutput.parse({
    id: row.id,
    name: row.name,
    url: row.url,
    method: row.method,
    expectedStatus: row.expected_status,
    maxResponseTimeMs: row.max_response_time_ms,
    jsonExpectations: JSON.parse(row.json_expectations),
    enabled: Boolean(row.enabled),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  });
}

function bindFields(endpoint) {
  return [
    endpoint.name, endpoint.url, endpoint.method, endpoint.expectedStatus,
    endpoint.maxResponseTimeMs, JSON.stringify(endpoint.jsonExpectations),
    Number(endpoint.enabled),
  ];
}

export function insertEndpoint(db, fields) {
  const id = randomUUID();
  const now = new Date().toISOString();
  // The count and insert share one SQLite write statement.
  const row = db.prepare(
    'INSERT INTO endpoints (name, url, method, expected_status, max_response_time_ms, '
    + 'json_expectations, enabled, id, created_at, updated_at) '
    + 'SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ? WHERE (SELECT COUNT(*) FROM endpoints) < 10 '
    + 'RETURNING *',
  ).get(...bindFields(fields), id, now, now);
  return row ? toEndpoint(row) : null;
}

export function listEndpoints(db) {
  return db.prepare('SELECT * FROM endpoints ORDER BY created_at, id').all().map(toEndpoint);
}

export function findEndpoint(db, id) {
  const row = db.prepare('SELECT * FROM endpoints WHERE id = ?').get(id);
  return row ? toEndpoint(row) : null;
}

export function updateEndpoint(db, endpoint) {
  const row = db.prepare(
    'UPDATE endpoints SET name = ?, url = ?, method = ?, expected_status = ?, '
    + 'max_response_time_ms = ?, json_expectations = ?, enabled = ?, updated_at = ? '
    + 'WHERE id = ? RETURNING *',
  ).get(...bindFields(endpoint), new Date().toISOString(), endpoint.id);
  return row ? toEndpoint(row) : null;
}

export function deleteEndpoint(db, id) {
  return db.prepare('DELETE FROM endpoints WHERE id = ?').run(id).changes > 0;
}
