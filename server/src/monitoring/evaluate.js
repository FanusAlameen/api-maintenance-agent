function matchesType(value, type) {
  if (value === null) return type === 'null';
  if (Array.isArray(value)) return type === 'array';
  if (type === 'number') return Number.isFinite(value);
  return typeof value === type;
}

function evaluateRule(body, { path, type, expectedValue }) {
  let value = body;
  for (const property of path) {
    // Paths traverse own properties of JSON objects only.
    if (value === null || typeof value !== 'object' || Array.isArray(value)
      || !Object.hasOwn(value, property)) {
      return 'JSON_FIELD_MISSING';
    }
    value = value[property];
  }

  if (!matchesType(value, type)) return 'JSON_TYPE_MISMATCH';
  if (expectedValue !== undefined && value !== expectedValue) return 'JSON_VALUE_MISMATCH';
  return null;
}

function evaluateJson(bodyText, expectations, diagnostics) {
  if (!/[^ \t\n\r]/.test(bodyText)) {
    diagnostics.push({ code: 'JSON_BODY_EMPTY' });
    return;
  }

  let body;
  try {
    body = JSON.parse(bodyText);
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    diagnostics.push({ code: 'JSON_BODY_INVALID' });
    return;
  }

  // The registry bounds expectations to ten rules. Emit at most one code per rule.
  for (const [ruleIndex, rule] of expectations.entries()) {
    const code = evaluateRule(body, rule);
    if (code) diagnostics.push({ code, ruleIndex });
  }
}

// Takes validated endpoint expectations and a completed probe with finite, nonnegative elapsedMs.
// When JSON rules are configured, the adapter must supply bounded body text as a string.
// An empty body is represented by ''. With no rules, bodyText is ignored.
// An evaluation_error breaks consecutive evidence and never counts as a pass or failure.
export function evaluateResponse(
  { expectedStatus, maxResponseTimeMs, jsonExpectations = [] },
  { status, elapsedMs, bodyText } = {},
) {
  if (!Number.isFinite(elapsedMs) || elapsedMs < 0) {
    return { outcome: 'evaluation_error', diagnostics: [{ code: 'INVALID_ELAPSED_TIME' }] };
  }
  if (jsonExpectations.length > 0 && typeof bodyText !== 'string') {
    return { outcome: 'evaluation_error', diagnostics: [{ code: 'INVALID_BODY_TYPE' }] };
  }
  if (!Number.isInteger(status) || status < 100 || status > 599) {
    return { outcome: 'evaluation_error', diagnostics: [{ code: 'INVALID_HTTP_STATUS' }] };
  }

  const diagnostics = [];
  if (status !== expectedStatus) diagnostics.push({ code: 'HTTP_STATUS_MISMATCH' });
  if (elapsedMs > maxResponseTimeMs) diagnostics.push({ code: 'LATENCY_LIMIT_EXCEEDED' });
  if (jsonExpectations.length > 0) evaluateJson(bodyText, jsonExpectations, diagnostics);

  return { outcome: diagnostics.length === 0 ? 'pass' : 'fail', diagnostics };
}
