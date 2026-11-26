import { createRedactor, isCredentialName } from './redact.mjs';

const DEFAULT_LABEL = 'inferdiff';
const COLORS = { PASS: '#047857', WARN: '#b45309', 'P0 BREACH': '#be123c', ERROR: '#be123c' };
const GRADES = { 'A+': 'PASS', A: 'WARN', F: 'P0 BREACH', 'N/A': 'ERROR' };
const COUNT_FIELDS = ['pass', 'fail', 'warn', 'skip'];
const redact = createRedactor();
const HOST_OR_PATH = /[\\/%]|::|\blocalhost\b|\b[\w-]+:\d+\b|(?:[\p{L}\d-]+\.)+[\p{L}\d-]+/iu;
const URI_SCHEME = /\b(?:[a-z][a-z\d+.-]*:(?=\S)|(?:https?|ftps?|sftp|ssh|mailto|file|data|wss?|ldaps?|urn):)/i;
const CREDENTIAL_ANNOTATION = /\b(?:api[-_ ]?key|key|[\w-]*token|[\w-]*secret)["']?\s*[:=]/i;
const CREDENTIAL_FIELD = /(?:api[-_ ]?key|(?:access|refresh|auth|bearer|metrics)[-_ ]?token|secret)$/i;
const CREDENTIAL_LIKE = /\b(?:bearer|authorization)\b|(?:[-_.]|^)(?:secret|token|api[-_]?key)(?:[-_.]|$)|\b(?:sk-|aiza|gh[pousr]_|github_pat_|ya29\.|xox[baprs]-|hf_)|\b(?=[a-z0-9_-]{20,}\b)(?=[a-z0-9_-]*\d)[a-z0-9_-]+/i;

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function countStatus(summary) {
  const fields = COUNT_FIELDS.filter(field => Object.hasOwn(summary, field));
  if (!fields.length) return undefined;
  if (fields.some(field => !Number.isSafeInteger(summary[field]) || summary[field] < 0)) return 'ERROR';
  if (summary.fail > 0) return 'P0 BREACH';
  if (summary.warn > 0) return 'WARN';
  return summary.pass > 0 ? 'PASS' : 'ERROR';
}

function checkStatus(report) {
  if (!isRecord(report)) return 'ERROR';
  const counts = Object.hasOwn(report, 'summary') ? report.summary : report;
  if (!isRecord(counts)) return 'ERROR';
  const byCount = countStatus(counts);
  if (byCount !== undefined) return byCount;
  if (typeof report.grade === 'string' && Object.hasOwn(GRADES, report.grade)) return GRADES[report.grade];
  if (report.status === 'FAIL') return 'P0 BREACH';
  if (typeof report.status === 'string' && Object.hasOwn(COLORS, report.status)) return report.status;
  return 'ERROR';
}

function badgeStatus(report) {
  if (!isRecord(report) || !Object.hasOwn(report, 'verdict')) return checkStatus(report);
  const outcomes = [checkStatus(report.a), checkStatus(report.b)];
  if (report.verdict === 'BREACH' || outcomes.includes('P0 BREACH')) return 'P0 BREACH';
  if (report.verdict === 'DRIFT') return 'WARN';
  if (report.verdict === 'MATCH') return outcomes.includes('WARN') ? 'WARN' : 'PASS';
  return 'ERROR';
}

function includesCredential(label, report) {
  const comparableLabel = label.toLowerCase();
  const visited = new WeakSet();
  const pending = [report];
  while (pending.length) {
    const value = pending.pop();
    if (value === null || typeof value !== 'object' || visited.has(value)) continue;
    visited.add(value);
    for (const [key, field] of Object.entries(value)) {
      if (typeof field === 'string' && (isCredentialName(key) || CREDENTIAL_FIELD.test(key))) {
        const secret = field.normalize('NFKC').trim().replace(/^bearer\s+/i, '').replace(/\s+/gu, ' ').toLowerCase();
        if (secret && comparableLabel.includes(secret)) return true;
      }
      if (field !== null && typeof field === 'object') pending.push(field);
    }
  }
  return false;
}

function publicLabel(value, report) {
  if (typeof value !== 'string' || value.length > 64) return DEFAULT_LABEL;
  const label = value.trim().replace(/\s+/gu, ' ');
  const normalized = label.normalize('NFKC');
  if (!label || redact(normalized) !== normalized || HOST_OR_PATH.test(normalized) || URI_SCHEME.test(normalized)
    || CREDENTIAL_ANNOTATION.test(normalized) || CREDENTIAL_LIKE.test(normalized)
    || includesCredential(normalized, report)) return DEFAULT_LABEL;
  return label;
}

function escapeXml(value) {
  return value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;').replaceAll("'", '&apos;');
}

export function renderBadgeSvg(summary, { label } = {}) {
  const status = badgeStatus(summary);
  const title = publicLabel(label, summary);
  const left = [...title].reduce((width, character) => width + (character.codePointAt(0) < 128 ? 8 : 12), 14);
  const right = status.length * 8 + 14;
  const width = left + right;
  const safeTitle = escapeXml(title);
  return [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="20" viewBox="0 0 ${width} 20" role="img">`,
    `<title>${safeTitle}: ${status}</title>`,
    `<rect width="${width}" height="20" rx="4" fill="${COLORS[status]}"/>`,
    `<path fill="#334155" d="M4 0H${left}V20H4a4 4 0 0 1-4-4V4a4 4 0 0 1 4-4Z"/>`,
    '<g fill="#fff" text-anchor="middle" font-family="Verdana,DejaVu Sans,sans-serif" font-size="11">',
    `<text x="${left / 2}" y="14">${safeTitle}</text>`,
    `<text x="${left + right / 2}" y="14" font-weight="600">${status}</text>`,
    '</g>',
    '</svg>',
  ].join('');
}
