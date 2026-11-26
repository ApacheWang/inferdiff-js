#!/usr/bin/env node

import { readFile, writeFile } from 'node:fs/promises';
import { text as streamText } from 'node:stream/consumers';
import { parseArgs } from 'node:util';

const USAGE = `Usage
  inferdiff-js doctor <base_url> [--model NAME] [--api-key KEY|$ENV]
    [--profile quick|relay|full] [--protocol openai|anthropic|gemini] [--only C2,C8,...]
    [--json] [--out-md FILE] [--out-junit FILE] [--strict] [--no-color]
  inferdiff-js compare --a-url URL --b-url URL [--a-model NAME] [--b-model NAME]
    [--json] [--out-md FILE]
  inferdiff-js badge <summary.json|-> [--out FILE] [--label TEXT]
  inferdiff-js proxy --upstream URL [--host HOST] [--port PORT] [--log-jsonl FILE]
    [--fallback-url URL|env:NAME] [--fallback-api-key KEY|env:NAME] [--no-ui]
    [--metrics-token TOKEN|env:NAME] [--no-metrics]
  inferdiff-js --version
`;

const text = { type: 'string' };
const flag = { type: 'boolean' };
const sharedOptions = { json: flag, 'out-md': text, 'no-color': flag, help: flag };
const doctorOptions = {
  ...sharedOptions,
  model: text,
  'api-key': text,
  profile: text,
  protocol: text,
  only: text,
  'out-junit': text,
  strict: flag,
};
const compareOptions = {
  ...sharedOptions,
  'a-url': text,
  'b-url': text,
  'a-model': text,
  'b-model': text,
};
const badgeOptions = { out: text, label: text, help: flag };
const proxyOptions = {
  upstream: text, host: text, port: text, 'log-jsonl': text, help: flag,
  'fallback-url': text, 'fallback-api-key': text, 'no-ui': flag,
  'metrics-token': text, 'no-metrics': flag,
};
const commandOptions = new Map([
  ['doctor', doctorOptions],
  ['compare', compareOptions],
  ['badge', badgeOptions],
  ['proxy', proxyOptions],
]);

const providerKeys = new Map([
  ['openai', ['OPENAI_API_KEY']],
  ['anthropic', ['ANTHROPIC_API_KEY']],
  ['gemini', ['GEMINI_API_KEY', 'GOOGLE_API_KEY']],
]);

function environmentKey(protocol) {
  for (const name of ['INFERDIFF_API_KEY', ...(providerKeys.get(protocol) ?? [])]) {
    if (process.env[name]) return process.env[name];
  }
}

function doctorKey(value, protocol) {
  if (value === undefined) return environmentKey(protocol);
  const reference = value.match(/^\$(?:([a-z_]\w*)|\{([a-z_]\w*)\})$/i);
  return reference ? process.env[reference[1] ?? reference[2]] : value;
}

function proxyValue(value) {
  if (value?.startsWith('env:')) {
    const name = value.slice(4);
    value = /^[a-z_]\w*$/i.test(name) ? process.env[name] : undefined;
  }
  return typeof value === 'string' && value.trim() ? value : undefined;
}

function usageError(message) {
  process.stderr.write(`inferdiff-js: ${message}\n${USAGE}`);
  return 1;
}

function terminalReport(markdown, noColor) {
  const text = markdown.replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, '');
  if (noColor || !process.stdout.isTTY || process.env.NO_COLOR !== undefined) return text;
  const colors = { PASS: 32, FAIL: 31, WARN: 33, SKIP: 90 };
  return text.replace(/\b(PASS|FAIL|WARN|SKIP)\b/g, (status) => `\x1b[${colors[status]}m${status}\x1b[0m`);
}

async function runBadge(values, positionals) {
  if (positionals.length !== 1) return usageError('Badge requires one JSON file or - for stdin.');
  const [input] = positionals;
  let summary;
  try {
    const source = input === '-' ? await streamText(process.stdin) : await readFile(input, 'utf8');
    summary = JSON.parse(source.replace(/^\uFEFF/, ''));
  } catch {
    process.stderr.write('inferdiff-js: Could not read a valid badge JSON summary.\n');
    return 1;
  }

  const { renderBadgeSvg } = await import('../src/badge.mjs');
  const svg = `${renderBadgeSvg(summary, { label: values.label })}\n`;
  if (values.out === undefined) {
    process.stdout.write(svg);
  } else {
    try {
      await writeFile(values.out, svg, 'utf8');
    } catch {
      process.stderr.write('inferdiff-js: Could not write the requested badge file.\n');
      return 1;
    }
  }
  return 0;
}

async function runProxy(values) {
  if (!values.upstream) return usageError('Proxy requires --upstream.');
  const port = values.port === undefined ? undefined : Number(values.port);
  if (port !== undefined && (!/^\d+$/.test(values.port) || port > 65535)) {
    return usageError('Proxy port must be a whole number from 0 to 65535.');
  }
  const fallbackUrl = proxyValue(values['fallback-url']);
  const fallbackApiKey = proxyValue(values['fallback-api-key']);
  const metricsToken = proxyValue(values['metrics-token']);
  if (values['fallback-url'] !== undefined && fallbackUrl === undefined) {
    return usageError('The fallback URL is empty or its environment variable is unavailable.');
  }
  if (values['fallback-api-key'] !== undefined && fallbackApiKey === undefined) {
    return usageError('The fallback API key is empty or its environment variable is unavailable.');
  }
  if (fallbackApiKey !== undefined && fallbackUrl === undefined) {
    return usageError('--fallback-api-key requires --fallback-url.');
  }
  if (values['metrics-token'] !== undefined && metricsToken === undefined) {
    return usageError('The metrics token is empty or its environment variable is unavailable.');
  }

  let proxy;
  try {
    const { startProxyServer } = await import('../src/index.mjs');
    proxy = await startProxyServer({
      upstream: values.upstream, host: values.host, port, logJsonl: values['log-jsonl'],
      fallbackUrl, fallbackApiKey, ui: !values['no-ui'], metrics: !values['no-metrics'], metricsToken,
    });
  } catch {
    process.stderr.write('inferdiff-js: Could not start the proxy.\n');
    return 1;
  }

  const shutdown = async () => {
    process.off('SIGINT', shutdown);
    process.off('SIGTERM', shutdown);
    try {
      await proxy.close();
    } catch {
      process.stderr.write('inferdiff-js: Could not shut down the proxy.\n');
      process.exitCode = 1;
    }
  };
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);
  process.stdout.write(`inferdiff-js proxy listening on ${proxy.url}\n`);
  return 0;
}

async function main([command, ...args]) {
  if (command === '--version' && args.length === 0) {
    const manifest = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'));
    process.stdout.write(`${manifest.version}\n`);
    return 0;
  }
  if (command === '--help' && args.length === 0) {
    process.stdout.write(USAGE);
    return 0;
  }

  const options = commandOptions.get(command);
  if (!options) return usageError('Expected doctor, compare, badge, or proxy.');
  const isDoctor = command === 'doctor';

  let values;
  let positionals;
  try {
    ({ values, positionals } = parseArgs({
      args,
      options,
      allowPositionals: isDoctor || command === 'badge',
    }));
  } catch {
    return usageError('Invalid command arguments.');
  }

  if (values.help) {
    process.stdout.write(USAGE);
    return 0;
  }
  if (command === 'proxy') return runProxy(values);
  if (command === 'badge') return runBadge(values, positionals);
  if (isDoctor && positionals.length !== 1) return usageError('Doctor requires one base URL.');
  if (!isDoctor && (!values['a-url'] || !values['b-url'])) {
    return usageError('Compare requires both --a-url and --b-url.');
  }

  const protocol = values.protocol ?? 'openai';
  const key = isDoctor ? doctorKey(values['api-key'], protocol) : environmentKey(protocol);
  if (isDoctor && values['api-key'] !== undefined && !key) {
    return usageError('The specified API key is empty or the environment variable is unset.');
  }
  const keyA = isDoctor ? undefined : (process.env.INFERDIFF_A_API_KEY || key);
  const keyB = isDoctor ? undefined : (process.env.INFERDIFF_B_API_KEY || key);
  const { doctorEndpoint, compareEndpoints, toMarkdown, toJUnitXml } = await import('../src/index.mjs');
  const { createRedactor, InferdiffError } = await import('../src/redact.mjs');
  const redact = createRedactor([key, keyA, keyB].filter(Boolean));

  let report;
  try {
    report = isDoctor
      ? await doctorEndpoint({
        baseUrl: positionals[0],
        model: values.model,
        apiKey: key,
        profile: values.profile,
        protocol,
        checks: values.only?.split(',').map((id) => id.trim()),
      })
      : await compareEndpoints(
        { baseUrl: values['a-url'], model: values['a-model'], apiKey: keyA },
        { baseUrl: values['b-url'], model: values['b-model'], apiKey: keyB },
      );
  } catch (error) {
    const message = error instanceof InferdiffError ? error.message : 'Could not complete the probes.';
    process.stderr.write(`inferdiff-js: ${redact(message)}\n`);
    return 1;
  }

  const markdown = !values.json || values['out-md'] !== undefined ? toMarkdown(report) : undefined;
  try {
    if (values['out-md'] !== undefined) await writeFile(values['out-md'], markdown, 'utf8');
    if (values['out-junit'] !== undefined) await writeFile(values['out-junit'], toJUnitXml(report), 'utf8');
  } catch {
    process.stderr.write('inferdiff-js: Could not write the requested report file.\n');
    return 1;
  }

  process.stdout.write(values.json ? `${JSON.stringify(report, null, 2)}\n` : terminalReport(markdown, values['no-color']));

  if (report.kind === 'compare') return report.verdict === 'BREACH' ? 2 : 0;
  if (report.checks.some(({ status, severity }) => status === 'FAIL' && severity === 'P0')) return 2;
  if (values.strict && report.checks.some(({ status, severity }) => status === 'WARN' && severity === 'P1')) return 3;
  return 0;
}

try {
  process.exitCode = await main(process.argv.slice(2));
} catch {
  process.stderr.write('inferdiff-js: Could not run the command.\n');
  process.exitCode = 1;
}
