import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { text } from 'node:stream/consumers';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { renderBadgeSvg } from 'inferdiff-js';

const exec = promisify(execFile);
const cli = fileURLToPath(new URL('../bin/inferdiff-js.mjs', import.meta.url));
const privateUrl = 'https://internal-relay.invalid/private';
const apiKey = 'sk-badge-fixture-credential';
const bearer = 'badge-fixture-token';

function checkBadge(svg, expected) {
  assert.match(svg, /^<svg\b/);
  assert.match(svg, new RegExp(`>${expected}</text>`));
  assert.ok(Buffer.byteLength(svg, 'utf8') < 3072);
}

test('renders compact badges for doctor, audit, comparison, and summary results', () => {
  const counts = { pass: 2, fail: 0, warn: 0, skip: 1 };
  const cases = [
    [{ kind: 'doctor', grade: 'A+', summary: counts }, 'PASS', '#047857'],
    [{ kind: 'audit', grade: 'A', summary: { ...counts, warn: 2 } }, 'WARN', '#b45309'],
    [{ ...counts, fail: 1, warn: 2 }, 'P0 BREACH', '#be123c'],
    [{ verdict: 'BREACH' }, 'P0 BREACH', '#be123c'],
    [{ verdict: 'DRIFT' }, 'WARN', '#b45309'],
    [{ verdict: 'MATCH' }, 'PASS', '#047857'],
    [{ verdict: 'MATCH', a: { summary: { warn: 1 } }, b: { summary: counts } }, 'WARN', '#b45309'],
    [{ verdict: 'INCONCLUSIVE' }, 'ERROR', '#be123c'],
    [{ grade: 'A+' }, 'PASS', '#047857'],
    [{ status: 'WARN' }, 'WARN', '#b45309'],
    [{ pass: 1, fail: '1' }, 'ERROR', '#be123c'],
    [{ grade: 'A+', summary: [] }, 'ERROR', '#be123c'],
    [{ skip: 2 }, 'ERROR', '#be123c'],
    [{}, 'ERROR', '#be123c'],
  ];
  for (const [summary, status, color] of cases) {
    const svg = renderBadgeSvg(summary);
    checkBadge(svg, status);
    assert.ok(svg.includes(color));
  }
});

test('escapes XML text and omits credentials, arbitrary report text, and URLs', () => {
  const report = {
    summary: { pass: 1 },
    target: { baseUrl: privateUrl, model: apiKey },
    metadata: { apiKey: 'opaqueValue', fallbackApiKey: 'FallbackOpaque', metricsToken: 'ScrapeOpaque' },
    checks: [{ message: `Authorization: Bearer ${bearer}` }],
  };
  const svg = renderBadgeSvg(report, { label: 'QA <dev> & "nightly" \'run\'' });
  assert.ok(svg.includes('QA &lt;dev&gt; &amp; &quot;nightly&quot; &apos;run&apos;'));
  assert.doesNotMatch(svg, /<dev>/);
  const sensitiveLabels = [
    privateUrl, 'internal-relay.invalid', 'https:private', 'ssh:relay', 'mailto:private@example.invalid',
    apiKey, bearer, `Bearer ${bearer}`, 'token=arbitraryValue', 'key: arbitraryValue',
    'opaqueVALUE', 'FallbackOpaque', 'ＳｃｒａｐｅＯｐａｑｕｅ',
  ];
  for (const sensitiveLabel of sensitiveLabels) {
    const redacted = renderBadgeSvg(report, { label: sensitiveLabel });
    checkBadge(redacted, 'PASS');
    assert.match(redacted, />inferdiff<\/text>/);
    for (const secret of [privateUrl, 'internal-relay.invalid', 'https:private', apiKey, bearer, 'opaqueValue']) {
      assert.ok(!redacted.includes(secret));
    }
  }
  checkBadge(renderBadgeSvg(report, { label: '&'.repeat(20_000) }), 'PASS');
});

async function runStdin(input, args = []) {
  const child = spawn(process.execPath, [cli, 'badge', '-', ...args]);
  child.stdin.on('error', () => {});
  const exited = once(child, 'close');
  const stdout = text(child.stdout);
  const stderr = text(child.stderr);
  child.stdin.end(input);
  const [[code], out, err] = await Promise.all([exited, stdout, stderr]);
  return { code, out, err };
}

test('badge CLI reads stdin and writes SVG without exposing report data', async () => {
  const { code, out, err } = await runStdin(JSON.stringify({
    summary: { fail: 1 },
    target: { baseUrl: privateUrl, model: apiKey },
  }), ['--label', 'Build & Test']);
  assert.equal(code, 0);
  assert.equal(err, '');
  checkBadge(out, 'P0 BREACH');
  assert.match(out, />Build &amp; Test<\/text>/);
  assert.ok(!out.includes(privateUrl));
  assert.ok(!out.includes(apiKey));
});

test('badge CLI reads a JSON file and writes the requested SVG file', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'inferdiff-badge-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const input = join(directory, 'summary.json');
  const output = join(directory, 'badge.svg');
  await writeFile(input, JSON.stringify({ pass: 2, warn: 1 }), 'utf8');
  const { stdout, stderr } = await exec(process.execPath, [cli, 'badge', input, '--out', output]);
  assert.equal(stdout, '');
  assert.equal(stderr, '');
  checkBadge(await readFile(output, 'utf8'), 'WARN');
});

test('badge CLI keeps malformed JSON and its credentials out of diagnostics', async () => {
  const { code, out, err } = await runStdin(`{ "${apiKey}": "${privateUrl}"`);
  assert.equal(code, 1);
  assert.equal(out, '');
  assert.match(err, /inferdiff-js: .*JSON/i);
  assert.ok(!err.includes(apiKey));
  assert.ok(!err.includes(privateUrl));
});
