import { redactReport } from './redact.mjs';

function stripXmlControls(value) {
  return String(value).replace(/[^\u0009\u000A\u000D\u0020-\uD7FF\uE000-\uFFFD\u{10000}-\u{10FFFF}]/gu, '');
}

function markdown(value) {
  return stripXmlControls(value ?? '—')
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/[\\`*{}\[\]()<>|~]/g, '\\$&');
}

function attributes(value) {
  return stripXmlControls(value)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&apos;');
}

function ms(value) {
  return value === undefined ? '—' : `${value.toFixed(1)} ms`;
}

function mismatch(value) {
  return value === null ? 'Unavailable' : value ? 'Different' : 'Same';
}

function markdownReport(report, heading) {
  const { target, profile, grade, checks, observations } = report;
  const lines = [
    heading,
    '',
    `**Grade** ${markdown(grade)} · **Protocol** ${markdown(target.protocol)} · **Profile** ${markdown(profile)}`,
  ];
  if (target.baseUrl) lines.push(`- Endpoint: ${markdown(target.baseUrl)}`);
  if (target.model) lines.push(`- Requested model: ${markdown(target.model)}`);
  if (observations.model) lines.push(`- Observed model: ${markdown(observations.model)}`);
  if (observations.fingerprint) lines.push(`- Fingerprint: ${markdown(observations.fingerprint)}`);
  if (observations.ttftMs !== undefined) lines.push(`- TTFT: ${markdown(ms(observations.ttftMs))}`);
  lines.push('', '| Check | Severity | Status | Finding |', '| --- | --- | --- | --- |');
  for (const check of checks) {
    lines.push(`| ${markdown(check.id)} ${markdown(check.name)} | ${markdown(check.severity)} | ${markdown(check.status)} | ${markdown(check.message)} |`);
  }
  return lines.join('\n');
}

export function toMarkdown(report) {
  const clean = redactReport(report);
  if (clean.kind !== 'compare') {
    return `${markdownReport(clean, clean.kind === 'audit' ? '# inferdiff-js SSE audit' : '# inferdiff-js doctor')}\n`;
  }
  const { a, b, diff, verdict } = clean;
  const ratio = diff.ttftRatio === null ? 'Unavailable' : `${diff.ttftRatio.toFixed(2)}×`;
  const lines = [
    '# inferdiff-js comparison',
    '',
    `**Verdict** ${markdown(verdict)}`,
    '',
    `- Observed models across probes: ${mismatch(diff.modelMismatch)}`,
    `- Fingerprints across probes: ${mismatch(diff.fingerprintMismatch)}`,
    `- TTFT ratio (B/A): ${markdown(ratio)}`,
    '',
    '| Check | A | B | Changed |',
    '| --- | --- | --- | --- |',
    ...diff.checks.map(check => `| ${markdown(check.id)} | ${markdown(check.a)} | ${markdown(check.b)} | ${check.changed ? 'Yes' : 'No'} |`),
    '',
    markdownReport(a, '## Endpoint A'),
    '',
    markdownReport(b, '## Endpoint B'),
  ];
  return `${lines.join('\n')}\n`;
}

function xmlSuite(report, name, indent) {
  const { checks, summary, target, observations, grade } = report;
  const prefix = ' '.repeat(indent);
  const lines = [
    `${prefix}<testsuite name="${attributes(name)}" tests="${checks.length}" failures="${summary.fail}" skipped="${summary.skip}" errors="0">`,
    `${prefix}  <properties>`,
  ];
  const properties = [
    ['grade', grade],
    ['protocol', target.protocol],
    ['endpoint', target.baseUrl],
    ['requestedModel', target.model],
    ['observedModel', observations.model],
    ['fingerprint', observations.fingerprint],
    ['ttftMs', observations.ttftMs],
  ];
  for (const [field, value] of properties) {
    if (value !== undefined) lines.push(`${prefix}    <property name="${field}" value="${attributes(value)}"/>`);
  }
  lines.push(`${prefix}  </properties>`);
  for (const check of checks) {
    const testCase = `${prefix}  <testcase classname="${attributes(name)}" name="${attributes(`${check.id} ${check.name}`)}"`;
    const finding = attributes(check.message);
    if (check.status === 'PASS') {
      lines.push(`${testCase}/>`);
      continue;
    }
    lines.push(`${testCase}>`);
    if (check.status === 'FAIL') {
      lines.push(`${prefix}    <failure type="${attributes(check.severity)}" message="${finding}">${finding}</failure>`);
    } else if (check.status === 'SKIP') {
      lines.push(`${prefix}    <skipped message="${finding}"/>`);
    } else {
      lines.push(`${prefix}    <system-out>${finding}</system-out>`);
    }
    lines.push(`${prefix}  </testcase>`);
  }
  lines.push(`${prefix}</testsuite>`);
  return lines.join('\n');
}

export function toJUnitXml(report) {
  const clean = redactReport(report);
  const declaration = '<?xml version="1.0" encoding="UTF-8"?>';
  if (clean.kind !== 'compare') {
    return `${declaration}\n${xmlSuite(clean, `inferdiff-js ${clean.kind}`, 0)}\n`;
  }
  const { a, b, verdict } = clean;
  const root = `<testsuites name="inferdiff-js comparison ${attributes(verdict)}" tests="${a.checks.length + b.checks.length}" failures="${a.summary.fail + b.summary.fail}" skipped="${a.summary.skip + b.summary.skip}" errors="0">`;
  return [declaration, root, xmlSuite(a, 'inferdiff-js A', 2), xmlSuite(b, 'inferdiff-js B', 2), '</testsuites>', ''].join('\n');
}
