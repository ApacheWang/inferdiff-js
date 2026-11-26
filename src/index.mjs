import {
  CHECKS, buildProbe, checkTargets, detectRoute, evaluateCheck, observations, parseSse, readProbe,
} from './probes.mjs';
import { createRedactor, InferdiffError, isCredentialName } from './redact.mjs';

export { toMarkdown, toJUnitXml } from './exporters.mjs';
export { startProxyServer } from './proxy.mjs';
export { assertEndpointHonest, assertSseHonest, InferdiffAssertionError } from './testing.mjs';
export { renderBadgeSvg } from './badge.mjs';

const DEFAULT_MODELS = {
  openai: 'gpt-4o-mini',
  anthropic: 'claude-haiku-4-5',
  gemini: 'gemini-2.5-flash',
};
const ROUTE_PROTOCOL = { chat: 'openai', responses: 'openai', anthropic: 'anthropic', gemini: 'gemini' };
const ROUTE_NAME = { chat: 'Chat Completions', responses: 'Responses' };
const UNSUPPORTED_HTTP = { chat: [], responses: [404, 405, 501], anthropic: [404, 405], gemini: [404, 405, 501] };
const DEFAULT_TIMEOUT_MS = 30_000;

function usage(message) {
  return new InferdiffError('USAGE', message);
}

function checkOptions(options) {
  if (options === null || typeof options !== 'object' || Array.isArray(options)) {
    throw usage('Options must be an object.');
  }
  const { protocol, profile = 'quick', checks } = options;
  if (protocol !== undefined && (typeof protocol !== 'string' || !Object.hasOwn(DEFAULT_MODELS, protocol))) {
    throw usage('Protocol must be openai, anthropic, or gemini.');
  }
  if (profile !== 'quick' && profile !== 'relay' && profile !== 'full') {
    throw usage('Profile must be quick, relay, or full.');
  }
  if (checks !== undefined && (!Array.isArray(checks) || checks.length === 0
    || [...checks].some(id => typeof id !== 'string' || !Object.hasOwn(CHECKS, id)))) {
    throw usage('Checks must be a nonempty array of supported check IDs.');
  }
  if (options.apiKey !== undefined && typeof options.apiKey !== 'string') {
    throw usage('The API key must be a string.');
  }
  return { protocol, profile, checks: checks === undefined ? undefined : [...new Set(checks)] };
}

function normalizeTarget(options) {
  const { protocol = 'openai', profile, checks } = checkOptions(options);
  const { baseUrl, model = DEFAULT_MODELS[protocol], apiKey, timeoutMs = DEFAULT_TIMEOUT_MS } = options;
  if (typeof model !== 'string' || !model.trim()) throw usage('Model must be a nonempty string.');
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 2_147_483_647) {
    throw usage('Timeout must be a whole number from 1 to 2147483647 milliseconds.');
  }
  let url;
  try {
    url = typeof baseUrl === 'string' ? new URL(baseUrl) : null;
  } catch {
    throw usage('Base URL must be an absolute HTTP or HTTPS URL.');
  }
  if (!url || !['http:', 'https:'].includes(url.protocol) || url.username || url.password) {
    throw usage('Base URL must be an absolute HTTP or HTTPS URL without user credentials.');
  }

  const secrets = [apiKey];
  for (const [name, value] of [...url.searchParams]) {
    if (!isCredentialName(name)) continue;
    secrets.push(value);
    url.searchParams.delete(name);
  }
  url.hash = '';
  const reportUrl = new URL(url);
  reportUrl.search = '';
  return { baseUrl: url.href, reportUrl: reportUrl.href, model, apiKey, timeoutMs, protocol, profile, checks, secrets };
}

function defaultChecks(protocol, profile) {
  return Object.keys(CHECKS).filter(id => (profile !== 'quick' || (id !== 'C2' && id !== 'C8'))
    && checkTargets(id).some(route => ROUTE_PROTOCOL[route] === protocol));
}

function checked(id, decision) {
  return { id, ...CHECKS[id], ...decision };
}

function skip(message) {
  return { status: 'SKIP', message };
}

function combinedCheck(parts) {
  if (parts.length === 1) return parts[0].decision;
  const statuses = parts.map(part => part.decision.status);
  const status = ['FAIL', 'WARN', 'PASS', 'SKIP'].find(value => statuses.includes(value));
  const message = parts.map(({ route, decision }) => `${ROUTE_NAME[route]} — ${decision.message}`).join(' ');
  const metrics = Object.fromEntries(parts.map(({ route, decision }) => [`${route}Status`, decision.status]));
  return { status, message, metrics };
}

function checkReport(kind, target, profile, checks, observed) {
  const summary = { pass: 0, fail: 0, warn: 0, skip: 0 };
  for (const { status } of checks) summary[status.toLowerCase()]++;
  const grade = summary.fail ? 'F' : summary.warn ? 'A' : summary.pass ? 'A+' : 'N/A';
  return { kind, target, profile, checks, grade, summary, observations: observed };
}

function safeObservations(stream, redact) {
  const found = observations(stream);
  const safe = {};
  for (const field of ['model', 'fingerprint']) {
    if (typeof found[field] === 'string' && found[field]) safe[field] = redact(found[field]);
  }
  if (Number.isFinite(found.ttftMs) && found.ttftMs >= 0) safe.ttftMs = found.ttftMs;
  return safe;
}

function safeError(error, timeoutMs) {
  if (error?.code === 'HTTP' && Number.isInteger(error.httpStatus)) {
    return new InferdiffError('HTTP', `Endpoint returned HTTP ${error.httpStatus}.`);
  }
  if (error?.code === 'TIMEOUT') {
    return new InferdiffError('TIMEOUT', `Streaming request timed out after ${timeoutMs} ms.`);
  }
  return new InferdiffError('NETWORK', 'Could not complete the streaming request.');
}

async function runDoctor(config, redact, samples) {
  const checks = [];
  const observed = {};
  for (const id of config.checks ?? defaultChecks(config.protocol, config.profile)) {
    const routes = checkTargets(id).filter(route => ROUTE_PROTOCOL[route] === config.protocol);
    if (routes.length === 0) {
      checks.push(checked(id, skip('Check does not apply to this protocol.')));
      continue;
    }
    const parts = [];
    for (const route of routes) {
      let stream;
      let repeat;
      try {
        const request = buildProbe(id, route, config);
        stream = await readProbe(request, config.timeoutMs, UNSUPPORTED_HTTP[route]);
        if (id === 'C8') repeat = await readProbe(request, config.timeoutMs, UNSUPPORTED_HTTP[route]);
      } catch (error) {
        throw safeError(error, config.timeoutMs);
      }
      if (UNSUPPORTED_HTTP[route].includes(stream.httpStatus)) {
        parts.push({ route, decision: skip(`Endpoint returned HTTP ${stream.httpStatus}.`) });
        continue;
      }
      const current = safeObservations(stream, redact);
      samples?.set(`${id}:${route}`, current);
      observed.model ??= current.model;
      observed.fingerprint ??= current.fingerprint;
      if (current.ttftMs !== undefined && (id === 'C7' || observed.ttftMs === undefined)) {
        observed.ttftMs = current.ttftMs;
      }
      parts.push({ route, decision: evaluateCheck(id, route, stream, { repeat }) });
    }
    checks.push(checked(id, combinedCheck(parts)));
  }
  for (const field of Object.keys(observed)) {
    if (observed[field] === undefined) delete observed[field];
  }
  const target = { baseUrl: redact(config.reportUrl), model: redact(config.model), protocol: config.protocol };
  return checkReport('doctor', target, config.profile, checks, observed);
}

export async function doctorEndpoint(options) {
  const config = normalizeTarget(options);
  return runDoctor(config, createRedactor(config.secrets));
}

export function auditSseText(rawSse, options = {}) {
  if (typeof rawSse !== 'string') throw usage('SSE capture must be a string.');
  const { protocol, profile, checks } = checkOptions(options);
  if (options.expectTruncation !== undefined && typeof options.expectTruncation !== 'boolean') {
    throw usage('expectTruncation must be a boolean.');
  }
  if (options.expectUsage !== undefined && typeof options.expectUsage !== 'boolean') {
    throw usage('expectUsage must be a boolean.');
  }
  const { dialect } = options;
  if (dialect !== undefined && ((dialect !== 'chat' && dialect !== 'responses')
    || (protocol !== undefined && protocol !== 'openai'))) {
    throw usage('The Chat Completions and Responses dialects require the OpenAI protocol.');
  }
  const stream = parseSse(rawSse);
  const detected = dialect ?? detectRoute(stream);
  const family = protocol ?? ROUTE_PROTOCOL[detected] ?? 'openai';
  const route = family === 'openai' ? (detected === 'responses' ? 'responses' : 'chat') : family;
  const expectedChecks = checks ?? defaultChecks(family, profile).filter(id => checkTargets(id).includes(route));
  const results = expectedChecks.map(id => checked(id, checkTargets(id).includes(route)
    ? evaluateCheck(id, route, stream, {
      offline: true,
      expectTruncation: options.expectTruncation,
      expectUsage: options.expectUsage,
    })
    : skip('Check does not apply to this capture.')));
  const observed = safeObservations(stream, createRedactor([options.apiKey]));
  return checkReport('audit', { protocol: family }, profile, results, observed);
}

function identityMismatch(a, b) {
  if (!a || !b || a.includes('[REDACTED]') || b.includes('[REDACTED]')) return null;
  return a !== b;
}

function sampledMismatch(a, b, field) {
  let compared = false;
  for (const [probe, observed] of a) {
    const different = identityMismatch(observed[field], b.get(probe)?.[field]);
    if (different) return true;
    if (different === false) compared = true;
  }
  return compared ? false : null;
}

function compareChecks(a, b) {
  const indexA = new Map(a.map(check => [check.id, check]));
  const indexB = new Map(b.map(check => [check.id, check]));
  return [...new Set([...indexA.keys(), ...indexB.keys()])].map(id => {
    const left = indexA.get(id);
    const right = indexB.get(id);
    const aStatus = left?.status ?? null;
    const bStatus = right?.status ?? null;
    const coverageChanged = ['chatStatus', 'responsesStatus']
      .some(field => left?.metrics?.[field] !== right?.metrics?.[field]);
    return { id, a: aStatus, b: bStatus, changed: aStatus !== bStatus || coverageChanged };
  });
}

export async function compareEndpoints(targetA, targetB, options = {}) {
  checkOptions(options);
  checkOptions(targetA);
  checkOptions(targetB);
  const configA = normalizeTarget({ ...options, ...targetA });
  const configB = normalizeTarget({ ...options, ...targetB });
  const redact = createRedactor([...configA.secrets, ...configB.secrets]);
  const samplesA = new Map();
  const samplesB = new Map();
  const [a, b] = await Promise.all([runDoctor(configA, redact, samplesA), runDoctor(configB, redact, samplesB)]);
  const checks = compareChecks(a.checks, b.checks);
  const modelMismatch = sampledMismatch(samplesA, samplesB, 'model')
    ?? identityMismatch(a.observations.model, b.observations.model);
  const fingerprintMismatch = sampledMismatch(samplesA, samplesB, 'fingerprint')
    ?? identityMismatch(a.observations.fingerprint, b.observations.fingerprint);
  const ttftA = a.observations.ttftMs;
  const ttftB = b.observations.ttftMs;
  const ratio = ttftA > 0 && ttftB !== undefined ? ttftB / ttftA : null;
  const ttftRatio = Number.isFinite(ratio) ? ratio : null;
  const diff = { checks, modelMismatch, fingerprintMismatch, ttftRatio };
  const breach = a.summary.fail > 0 || b.summary.fail > 0;
  const hasEvidence = a.grade !== 'N/A' || b.grade !== 'N/A';
  const drift = checks.some(check => check.changed) || modelMismatch || fingerprintMismatch;
  const verdict = breach ? 'BREACH' : !hasEvidence ? 'INCONCLUSIVE' : drift ? 'DRIFT' : 'MATCH';
  return { kind: 'compare', a, b, diff, verdict };
}
