import { lookup } from 'node:dns/promises';
import { Agent, request } from 'node:https';
import { BlockList, isIP } from 'node:net';
import { checkServerIdentity } from 'node:tls';
import { parseEndpointUrl } from '../endpoints/validation.js';

const maxBodyBytes = 1024 * 1024;
const deniedV4 = new BlockList();
const deniedV6 = new BlockList();
const globalV6 = new BlockList();

// Conservatively deny special-purpose ranges, including globally reachable special assignments.
// https://www.iana.org/assignments/iana-ipv4-special-registry
// https://www.iana.org/assignments/iana-ipv6-special-registry
for (const [address, prefix] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8],
  ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24],
  ['192.31.196.0', 24], ['192.52.193.0', 24], ['192.88.99.0', 24], ['192.168.0.0', 16],
  ['192.175.48.0', 24], ['198.18.0.0', 15], ['198.51.100.0', 24], ['203.0.113.0', 24],
  ['224.0.0.0', 4], ['240.0.0.0', 4],
]) deniedV4.addSubnet(address, prefix, 'ipv4');
// Only currently allocated global unicast prefixes. Unallocated parts of 2000::/3 are reserved.
// https://www.iana.org/assignments/ipv6-unicast-address-assignments
for (const [address, prefix] of [
  ['2001:200::', 23], ['2001:400::', 23], ['2001:600::', 23], ['2001:800::', 22],
  ['2001:c00::', 23], ['2001:e00::', 23], ['2001:1200::', 23], ['2001:1400::', 22],
  ['2001:1800::', 23], ['2001:1a00::', 23], ['2001:1c00::', 22], ['2001:2000::', 19],
  ['2001:4000::', 23], ['2001:4200::', 23], ['2001:4400::', 23], ['2001:4600::', 23],
  ['2001:4800::', 23], ['2001:4a00::', 23], ['2001:4c00::', 23], ['2001:5000::', 20],
  ['2001:8000::', 19], ['2001:a000::', 20], ['2001:b000::', 20], ['2003::', 18],
  ['2400::', 12], ['2410::', 12], ['2600::', 12], ['2610::', 23], ['2620::', 23],
  ['2630::', 12], ['2800::', 12], ['2a00::', 12], ['2a10::', 12], ['2c00::', 12],
]) globalV6.addSubnet(address, prefix, 'ipv6');
for (const [address, prefix] of [
  ['2001::', 23], ['2001:db8::', 32], ['2002::', 16], ['2620:4f:8000::', 48], ['3fff::', 20],
]) deniedV6.addSubnet(address, prefix, 'ipv6');

export function isPublicAddress(address, family) {
  if (typeof address !== 'string' || address.includes('%') || isIP(address) !== family) return false;
  if (family === 4) return !deniedV4.check(address, 'ipv4');
  return family === 6 && globalV6.check(address, 'ipv6') && !deniedV6.check(address, 'ipv6');
}

const failure = (code) => ({ kind: 'failure', outcome: 'fail', diagnostics: [{ code }] });
const gap = (code) => ({ kind: 'failure', outcome: 'evaluation_error', diagnostics: [{ code }] });
const denied = () => ({ kind: 'failure', outcome: 'policy_denied', diagnostics: [{ code: 'DESTINATION_DENIED' }] });
const cancelled = () => ({ kind: 'failure', outcome: 'cancelled', diagnostics: [] });

function classifyError(error) {
  const code = typeof error?.code === 'string' ? error.code : '';
  if (code.startsWith('HPE_')) return gap('INVALID_RESPONSE');
  if (/^(ERR_(TLS|SSL)|CERT_|UNABLE_TO_|SELF_SIGNED_|DEPTH_ZERO_)/.test(code)) return failure('TLS_FAILURE');
  if (code === 'ETIMEDOUT') return failure('TIMEOUT');
  if (['ECONNREFUSED', 'ECONNRESET', 'ECONNABORTED', 'EHOSTUNREACH', 'ENETUNREACH',
    'ENETDOWN', 'EHOSTDOWN', 'EPIPE'].includes(code)) return failure('CONNECTION_FAILURE');
  return { kind: 'internal_error' };
}

function requestPinned(url, candidate, needsBody, signal, connectTimeoutMs, requestHttps) {
  return new Promise((resolve) => {
    const agent = new Agent({ keepAlive: false, maxSockets: 1, proxyEnv: {} });
    let req, response, connectTimer;
    let finished = false;
    const onAbort = () => finish(cancelled());
    function finish(result) {
      if (finished) return;
      finished = true;
      clearTimeout(connectTimer);
      signal.removeEventListener('abort', onAbort);
      if (result.kind !== 'response') {
        response?.destroy();
        req?.destroy();
      }
      agent.destroy();
      resolve(result);
    }
    if (signal.aborted) {
      finish(cancelled());
      return;
    }
    signal.addEventListener('abort', onAbort, { once: true });
    connectTimer = setTimeout(() => finish(failure('TIMEOUT')), connectTimeoutMs);

    try {
      req = requestHttps({
        hostname: candidate.address, family: candidate.family, port: 443, method: 'GET',
        path: url.pathname, servername: url.hostname, rejectUnauthorized: true, minVersion: 'TLSv1.2',
        checkServerIdentity: (_name, cert) => checkServerIdentity(url.hostname, cert),
        autoSelectFamily: false, agent, maxHeaderSize: 16 * 1024,
        headers: { Host: url.hostname, 'Accept-Encoding': 'identity', Connection: 'close' },
      }, (incoming) => {
        response = incoming;
        incoming.on('error', () => finish(gap('INVALID_RESPONSE')));
        if (finished) { incoming.destroy(); return; }
        clearTimeout(connectTimer);
        const status = incoming.statusCode;
        let bytes = 0;
        const body = needsBody ? Buffer.alloc(maxBodyBytes) : null;
        incoming.on('aborted', () => finish(gap('INVALID_RESPONSE')));
        incoming.on('close', () => finish(gap('INVALID_RESPONSE')));
        if (!Number.isInteger(status) || status < 200 || status > 599
          || (incoming.headers['content-encoding'] && incoming.headers['content-encoding'] !== 'identity')) {
          finish(gap('INVALID_RESPONSE'));
          return;
        }
        incoming.on('data', (chunk) => {
          if (finished) return;
          if (!Buffer.isBuffer(chunk)) { finish(gap('INVALID_RESPONSE')); return; }
          bytes += chunk.length;
          if (bytes > maxBodyBytes) {
            finish(gap('RESPONSE_TOO_LARGE'));
            return;
          }
          if (body) chunk.copy(body, bytes - chunk.length);
        });
        incoming.on('end', () => {
          if (finished) return;
          if (!incoming.complete) { finish(gap('INVALID_RESPONSE')); return; }
          try {
            const bodyText = body ? new TextDecoder('utf-8', { fatal: true }).decode(body.subarray(0, bytes)) : '';
            finish({ kind: 'response', status, bodyText });
          } catch {
            finish(gap('INVALID_RESPONSE'));
          }
        });
      });
      req.on('socket', (socket) => socket.once('secureConnect', () => clearTimeout(connectTimer)));
      req.on('error', (error) => finish(classifyError(error)));
      req.on('upgrade', (_response, socket) => {
        socket.on('error', () => {});
        socket.destroy();
        finish(gap('INVALID_RESPONSE'));
      });
      req.end();
    } catch (error) {
      finish(classifyError(error));
    }
  });
}

export function createExternalTransport({
  allowedHosts = new Set(),
  resolveAddresses = (hostname) => lookup(hostname, { all: true, order: 'verbatim' }),
  requestHttps = request,
  totalTimeoutMs = 10000,
  connectTimeoutMs = 5000,
  monotonicNow = () => performance.now(),
} = {}) {
  if (!Number.isInteger(totalTimeoutMs) || totalTimeoutMs < 1 || totalTimeoutMs > 10000
    || !Number.isInteger(connectTimeoutMs) || connectTimeoutMs < 1 || connectTimeoutMs > 10000) {
    throw new Error('Invalid external monitoring timeout.');
  }
  return async function probe(endpoint, { signal } = {}) {
    if (signal?.aborted) return cancelled();
    const url = typeof endpoint?.url === 'string' && parseEndpointUrl(endpoint.url);
    if (!url || endpoint.method !== 'GET' || !allowedHosts.has(url.hostname)) return denied();
    const start = monotonicNow();
    const controller = new AbortController();
    let timedOut = false;
    const abort = () => controller.abort();
    const totalTimer = setTimeout(() => { timedOut = true; abort(); }, totalTimeoutMs);
    signal?.addEventListener('abort', abort, { once: true });
    let onDnsAbort;
    try {
      const stopped = new Promise((resolve) => {
        onDnsAbort = () => resolve(null);
        controller.signal.addEventListener('abort', onDnsAbort, { once: true });
      });
      let candidates;
      try {
        candidates = await Promise.race([stopped, resolveAddresses(url.hostname)]);
      } catch (error) {
        if (controller.signal.aborted) return timedOut ? failure('TIMEOUT') : cancelled();
        if (typeof error?.code === 'string' && /^(ENOTFOUND|ENODATA|EAI_)/.test(error.code)) {
          return failure('DNS_FAILURE');
        }
        throw new Error('External DNS operation failed internally.');
      }
      if (controller.signal.aborted) return timedOut ? failure('TIMEOUT') : cancelled();
      if (monotonicNow() - start >= totalTimeoutMs) return failure('TIMEOUT');
      if (!Array.isArray(candidates) || !candidates.length) return failure('DNS_FAILURE');
      if (candidates.length > 64) return denied();
      const answers = candidates.map((candidate) => ({ address: candidate?.address, family: candidate?.family }));
      if (!answers.every(({ address, family }) => isPublicAddress(address, family))
        || !allowedHosts.has(url.hostname)) {
        return denied();
      }
      const result = await requestPinned(url, answers[0], endpoint.jsonExpectations?.length > 0,
        controller.signal, connectTimeoutMs, requestHttps);
      if (controller.signal.aborted) return timedOut ? failure('TIMEOUT') : cancelled();
      if (result.kind === 'internal_error') throw new Error('External HTTPS operation failed internally.');
      const elapsedMs = monotonicNow() - start;
      if (elapsedMs >= totalTimeoutMs) return failure('TIMEOUT');
      return result.kind === 'response' ? { ...result, elapsedMs } : result;
    } finally {
      clearTimeout(totalTimer);
      controller.signal.removeEventListener('abort', onDnsAbort);
      signal?.removeEventListener('abort', abort);
    }
  };
}
