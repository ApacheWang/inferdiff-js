import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { inspect } from 'node:util';
import { assertEndpointHonest, assertSseHonest, InferdiffAssertionError } from 'inferdiff-js';

const apiKey = 'assertion-fixture-api-key';
const bearer = 'assertion-fixture-bearer';
const privateUrl = 'https://private-upstream.invalid/tenant/hidden';

function sse(...events) {
  return events.map((data) => `data: ${data === '[DONE]' ? data : JSON.stringify(data)}\n\n`).join('');
}

function chatStream(identity = {}) {
  return sse(
    { ...identity, choices: [{ index: 0, delta: { role: 'assistant', content: '中文 🚀' }, finish_reason: null }] },
    { choices: [{ index: 0, delta: {}, finish_reason: 'length' }] },
    '[DONE]',
  );
}

async function endpoint(t, handle) {
  const server = createServer((request, response) => {
    request.resume();
    handle(request, response);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => {
    server.close(resolve);
    server.closeAllConnections();
  }));
  return `http://127.0.0.1:${server.address().port}/private-fixture?key=${apiKey}`;
}

function verifyPrivacy(error, ...sensitive) {
  const diagnostics = [String(error), error.stack, inspect(error), JSON.stringify(error)].join('\n');
  for (const secret of [apiKey, bearer, privateUrl, ...sensitive]) {
    assert.equal(diagnostics.includes(secret), false, 'assertion diagnostics expose sensitive input');
  }
}

test('SSE assertion returns the report and can allow P1 usage warnings', () => {
  const capture = chatStream({ model: privateUrl, system_fingerprint: `Bearer ${bearer}` });
  assert.equal(assertSseHonest(capture).grade, 'A+');
  assert.throws(() => assertSseHonest(capture, { expectUsage: true }), (error) => {
    assert.ok(error instanceof InferdiffAssertionError);
    assert.match(error.message, /C4 P1 WARN/);
    assert.equal(error.report.grade, 'A');
    assert.deepEqual(error.findings.map(({ id }) => id), ['C4']);
    verifyPrivacy(error);
    return true;
  });
  const report = assertSseHonest(capture, { dialect: 'openai-chat', expectUsage: true, allowWarnings: true });
  assert.equal(report.grade, 'A');
  assert.deepEqual(report.target, { protocol: 'openai' });
  assert.deepEqual(report.observations, {});
});

test('SSE assertion honors an explicit Responses dialect even without a Responses marker', () => {
  const capture = chatStream();
  assert.throws(() => assertSseHonest(capture, { dialect: 'openai-responses', allowWarnings: true }), (error) => {
    assert.ok(error instanceof InferdiffAssertionError);
    assert.match(error.message, /C1 P0 FAIL/);
    assert.equal(error.report.kind, 'audit');
    assert.equal(error.report.grade, 'F');
    return true;
  });
  const responses = sse({ type: 'response.incomplete', response: { status: 'incomplete' } });
  assert.equal(assertSseHonest(responses, { dialect: 'responses' }).grade, 'A+');
});

test('externally constructed assertion errors have a generic diagnostic', () => {
  const error = new InferdiffAssertionError(Symbol(), { privateUrl }, `Bearer ${bearer} ${apiKey}`);
  assert.ok(error instanceof Error);
  assert.equal(error.report, null);
  assert.deepEqual(error.findings, []);
  verifyPrivacy(error);
});

test('endpoint assertion enforces both P1 warning policy and the minimum grade', async (t) => {
  const baseUrl = await endpoint(t, (request, response) => {
    if (new URL(request.url, 'http://localhost').pathname.endsWith('/responses')) {
      response.writeHead(404).end();
      return;
    }
    response.writeHead(200, { 'content-type': 'text/event-stream' }).end(chatStream());
  });
  const isWarning = (error) => {
    assert.ok(error instanceof InferdiffAssertionError);
    assert.equal(error.report.grade, 'A');
    assert.deepEqual(error.findings.map(({ id }) => id), ['C4']);
    return true;
  };
  await assert.rejects(assertEndpointHonest(baseUrl), isWarning);
  const report = await assertEndpointHonest(baseUrl, { allowWarnings: true });
  assert.equal(report.grade, 'A');
  assert.equal(report.kind, 'doctor');
  await assert.rejects(assertEndpointHonest(baseUrl, { allowWarnings: true, minGrade: 'A+' }), (error) => {
    assert.match(error.message, /minimum A\+/);
    return isWarning(error);
  });
});

test('endpoint assertion rejects a P0 even at minimum F and omits reflected credentials and URLs', async (t) => {
  const baseUrl = await endpoint(t, (request, response) => {
    assert.equal(request.headers['x-goog-api-key'], apiKey);
    const capture = sse({
      modelVersion: `${privateUrl} ${apiKey}`,
      system_fingerprint: `Bearer ${bearer}`,
      candidates: [{ finishReason: 'STOP' }],
    });
    response.writeHead(200, { 'content-type': 'text/event-stream' }).end(capture);
  });
  await assert.rejects(assertEndpointHonest(baseUrl, {
    apiKey, protocol: 'gemini', model: privateUrl, minGrade: 'F', allowWarnings: true,
  }), (error) => {
    assert.ok(error instanceof InferdiffAssertionError);
    assert.equal(error.report.grade, 'F');
    assert.deepEqual(error.report.target, { protocol: 'gemini' });
    assert.match(error.message, /C10 P0 FAIL/);
    verifyPrivacy(error, baseUrl, new URL(baseUrl).origin);
    return true;
  });
});

test('failed probes produce an assertion error with a safe diagnostic and no report', async (t) => {
  const baseUrl = await endpoint(t, (request, response) => {
    assert.equal(request.headers.authorization, `Bearer ${apiKey}`);
    response.writeHead(401, { 'content-type': 'text/plain' }).end(`${privateUrl} Bearer ${bearer} ${apiKey}`);
  });
  await assert.rejects(assertEndpointHonest(baseUrl, { apiKey }), (error) => {
    assert.ok(error instanceof InferdiffAssertionError);
    assert.match(error.message, /HTTP 401/);
    assert.equal(error.report, null);
    assert.deepEqual(error.findings, []);
    assert.equal(error.cause, undefined);
    verifyPrivacy(error, baseUrl, new URL(baseUrl).origin);
    return true;
  });
});

test('endpoint assertion applies the grade threshold when every check skips', async (t) => {
  const baseUrl = await endpoint(t, (_, response) => response.writeHead(404).end());
  await assert.rejects(assertEndpointHonest(baseUrl, { protocol: 'anthropic' }), (error) => {
    assert.ok(error instanceof InferdiffAssertionError);
    assert.equal(error.report.grade, 'N/A');
    assert.deepEqual(error.findings, []);
    return true;
  });
  const report = await assertEndpointHonest(baseUrl, { protocol: 'anthropic', minGrade: 'N/A' });
  assert.equal(report.grade, 'N/A');
});
