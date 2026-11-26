import { auditSseText, doctorEndpoint } from './index.mjs';
import { createRedactor, InferdiffError } from './redact.mjs';

const ASSERTION_FAILURE = Symbol();
const DIALECTS = new Map([
  ['openai', { protocol: 'openai' }],
  ['chat', { protocol: 'openai', dialect: 'chat' }],
  ['openai-chat', { protocol: 'openai', dialect: 'chat' }],
  ['responses', { protocol: 'openai', dialect: 'responses' }],
  ['openai-responses', { protocol: 'openai', dialect: 'responses' }],
  ['anthropic', { protocol: 'anthropic' }],
  ['gemini', { protocol: 'gemini' }],
]);
const GRADE = { 'N/A': 0, F: 1, A: 2, 'A+': 3 };

function findingsOf(report) {
  return report?.checks.filter(({ status }) => status === 'FAIL' || status === 'WARN') ?? [];
}

export class InferdiffAssertionError extends Error {
  constructor(token, report, message) {
    const internal = token === ASSERTION_FAILURE;
    super(internal ? message : 'Inferdiff honesty assertion failed.');
    this.name = 'InferdiffAssertionError';
    this.report = internal ? report : null;
    this.findings = findingsOf(this.report);
  }
}

function assertOptions(options) {
  if (options === null || typeof options !== 'object' || Array.isArray(options)
    || (options.allowWarnings !== undefined && typeof options.allowWarnings !== 'boolean')) {
    throw new InferdiffAssertionError(ASSERTION_FAILURE, null, 'Invalid honesty assertion options.');
  }
}

function assertionReport(report, redact) {
  const { kind, profile, grade, summary, target: { protocol }, observations: { ttftMs } } = report;
  // The auditor owns check IDs, descriptions, and metrics. Identity fields may contain arbitrary provider data.
  const checks = report.checks.map(({ id, name, severity, status, message, metrics }) => ({
    id, name, severity, status, message: redact(message), ...(metrics && { metrics }),
  }));
  return {
    kind, target: { protocol }, profile, checks, grade, summary,
    observations: ttftMs === undefined ? {} : { ttftMs },
  };
}

function verifyReport(report, { allowWarnings, minGrade, redact }) {
  const label = report.kind === 'audit' ? 'SSE' : 'Endpoint';
  const findings = findingsOf(report);
  const belowMinimum = minGrade !== undefined && GRADE[report.grade] < GRADE[minGrade];
  const breach = findings.some(({ severity, status }) => severity === 'P0' && status === 'FAIL');
  const warning = findings.some(({ severity, status }) => severity === 'P1' && status === 'WARN');
  if (breach || belowMinimum || (warning && !allowWarnings)) {
    const minimum = belowMinimum ? `, minimum ${minGrade}` : '';
    const list = findings.map(({ id, severity, status }) => `${id} ${severity} ${status}`).join(', ');
    const detail = list ? `: ${list}` : '';
    const message = `${label} honesty assertion failed (grade ${report.grade}${minimum})${detail}.`;
    throw new InferdiffAssertionError(ASSERTION_FAILURE, report, redact(message));
  }
  return report;
}

export function assertSseHonest(sseText, options = {}) {
  assertOptions(options);
  const { dialect, expectUsage, allowWarnings } = options;
  if (dialect !== undefined && !DIALECTS.has(dialect)) {
    throw new InferdiffAssertionError(ASSERTION_FAILURE, null, 'Unsupported SSE assertion dialect.');
  }

  let report;
  try {
    report = auditSseText(sseText, { ...DIALECTS.get(dialect), expectUsage });
  } catch {
    throw new InferdiffAssertionError(ASSERTION_FAILURE, null, 'Could not audit the SSE capture.');
  }
  const redact = createRedactor();
  return verifyReport(assertionReport(report, redact), { allowWarnings, redact });
}

function probeFailure(error) {
  if (error instanceof InferdiffError) {
    if (error.code === 'USAGE') return 'Invalid endpoint probe options.';
    if (error.code === 'TIMEOUT') return 'Endpoint probe timed out.';
    if (error.code === 'HTTP' && /^Endpoint returned HTTP \d{3}\.$/.test(error.message)) return error.message;
  }
  return 'Could not complete the endpoint probes.';
}

export async function assertEndpointHonest(baseUrl, options = {}) {
  assertOptions(options);
  const { model, apiKey, profile, protocol, timeoutMs, minGrade = 'A', allowWarnings } = options;
  if (typeof minGrade !== 'string' || !Object.hasOwn(GRADE, minGrade)) {
    throw new InferdiffAssertionError(ASSERTION_FAILURE, null, 'Invalid minimum endpoint grade.');
  }

  const redact = createRedactor([apiKey]);
  let report;
  try {
    report = await doctorEndpoint({ baseUrl, model, apiKey, profile, protocol, timeoutMs });
  } catch (error) {
    throw new InferdiffAssertionError(ASSERTION_FAILURE, null, redact(probeFailure(error)));
  }
  return verifyReport(assertionReport(report, redact), { allowWarnings, minGrade, redact });
}
