import { isIP } from 'node:net';
import { domainToASCII } from 'node:url';
import { z } from 'zod';

export function normalizeHostname(value) {
  const input = value.trim();
  if (!input || /[\s%/\\:@?#\[\]]/.test(input)) return null;

  const hostname = domainToASCII(input).toLowerCase().replace(/\.$/, '');
  if (hostname.length > 253 || isIP(hostname)) return null;
  const labels = hostname.split('.');
  if (labels.length < 2 || labels.at(-1) === 'localhost' || hostname === 'localhost.localdomain') {
    return null;
  }
  if (labels.some((label) => !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label))) {
    return null;
  }
  return hostname;
}

export function parseEndpointUrl(value) {
  const authority = /^https:\/\/([^/]+)/i.exec(value)?.[1];
  if (!authority || authority.includes('@') || /[\\?#\s\u0000-\u001f\u007f]/.test(value)) {
    return null;
  }

  const url = URL.parse(value);
  if (!url || url.protocol !== 'https:' || url.port) return null;
  const hostname = normalizeHostname(url.hostname);
  if (!hostname) return null;
  url.hostname = hostname;
  return url.href.length <= 2048 ? url : null;
}

const jsonRule = z.strictObject({
  path: z.array(z.string().min(1).max(100)).min(1).max(8),
  type: z.enum(['string', 'number', 'boolean', 'object', 'array', 'null']),
  expectedValue: z.union([z.string().max(1024), z.number(), z.boolean(), z.null()]).optional(),
}).refine(({ type, expectedValue }) => {
  if (expectedValue === undefined) return true;
  return type === (expectedValue === null ? 'null' : typeof expectedValue);
}, { path: ['expectedValue'], message: 'Expected value must be a scalar matching the declared type.' });

const jsonExpectations = z.array(jsonRule).max(10).refine(
  (rules) => new Set(rules.map(({ path }) => JSON.stringify(path))).size === rules.length,
  'Field paths must be unique.',
);

const writableEndpoint = z.strictObject({
  name: z.string().trim().min(1).max(100),
  url: z.string().max(2048).refine((value) => parseEndpointUrl(value) !== null,
    'Use an HTTPS hostname on port 443 without credentials, a query string, or a fragment.'),
  method: z.literal('GET'),
  expectedStatus: z.number().int().min(200).max(599),
  maxResponseTimeMs: z.number().int().min(1).max(60000),
  jsonExpectations,
  enabled: z.boolean(),
});

export const createEndpointInput = writableEndpoint.extend({
  method: writableEndpoint.shape.method.default('GET'),
  jsonExpectations: jsonExpectations.default(() => []),
  enabled: z.boolean().default(true),
});

export const patchEndpointInput = writableEndpoint.partial()
  .refine((fields) => Object.keys(fields).length > 0, 'Provide at least one writable field.');

export const endpointId = z.uuid({ version: 'v4' });
export const endpointOutput = writableEndpoint.extend({
  id: endpointId,
  createdAt: z.iso.datetime(),
  updatedAt: z.iso.datetime(),
});
