import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const api = () => import('../src/index.mjs');
const cli = fileURLToPath(new URL('../bin/inferdiff-js.mjs', import.meta.url));
const model = 'fixture-model';
const fingerprint = 'fp_reference';
const requestedKey = 'requested-fixture-secret';
const queryKey = 'query-fixture-secret';
const headerKey = 'provider-header-fixture-secret';
const bearerKey = 'provider-bearer-fixture-secret';
const googleKey = 'provider-google-fixture-secret';
const secrets = [requestedKey, queryKey, headerKey, bearerKey, googleKey];
const embeddedCredentials = [
  'Authorization: Bearer ' + bearerKey,
  'x-api-key: "' + headerKey + '"',
  '"x-goog-api-key":"' + googleKey + '"',
  'https://relay.invalid?key=' + queryKey,
  requestedKey,
].join(' ');

function frame(data, event) {
  const prefix = event ? 'event: ' + event + '\n' : '';
  return prefix + 'data: ' + (data === '[DONE]' ? data : JSON.stringify(data)) + '\n\n';
}

function typedFrames(events) {
  return events.map((event) => frame(event, event.type)).join('');
}

function responseStream(lying = false, providerModel = model) {
  const terminal = lying ? 'completed' : 'incomplete';
  return typedFrames([
    { type: 'response.created', response: { id: 'resp_1', model: providerModel, status: 'in_progress', output: [] } },
    { type: 'response.output_item.added', output_index: 0, item: { id: 'fc_1', call_id: 'call_1', name: 'record_payload', type: 'function_call', status: 'in_progress', arguments: '' } },
    { type: 'response.function_call_arguments.delta', item_id: 'fc_1', output_index: 0, delta: '{"payload":"unfinished' },
    { type: 'response.' + terminal, response: {
      id: 'resp_1',
      model: providerModel,
      status: terminal,
      incomplete_details: lying ? null : { reason: 'max_output_tokens' },
      output: [{ id: 'fc_1', call_id: 'call_1', name: 'record_payload', type: 'function_call', status: terminal, arguments: '{"payload":"unfinished' }],
    } },
  ]);
}

function chatFrames({ deltas, finish = 'stop', usage, providerModel = model, providerFingerprint = fingerprint, incomplete = false }) {
  function chunk(delta, reason) {
    return {
      id: 'chatcmpl_1',
      object: 'chat.completion.chunk',
      created: 1,
      model: providerModel,
      system_fingerprint: providerFingerprint,
      choices: [{ index: 0, delta, finish_reason: reason }],
      ...(usage && { usage: null }),
    };
  }
  const chunks = [{ role: 'assistant', content: '' }, ...deltas]
    .map((delta) => frame(chunk(delta, null)));
  if (incomplete) return chunks;
  chunks.push(frame(chunk({}, finish)));
  if (usage) {
    chunks.push(frame({ ...chunk({}, null), choices: [], usage }));
  }
  chunks.push(frame('[DONE]'));
  return chunks;
}

function anthropicStream(stopReason = 'max_tokens') {
  return typedFrames([
    { type: 'message_start', message: { id: 'msg_1', type: 'message', role: 'assistant', model: 'claude-fixture', content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 40, output_tokens: 1 } } },
    { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'toolu_1', name: 'record_payload', input: {} } },
    { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: '{"payload":"unfinished' } },
    { type: 'content_block_stop', index: 0 },
    { type: 'message_delta', delta: { stop_reason: stopReason, stop_sequence: null }, usage: { output_tokens: 24 } },
    { type: 'message_stop' },
  ]);
}

function geminiStream(finishReason = 'MAX_TOKENS', usageMetadata = { promptTokenCount: 44, candidatesTokenCount: 24, totalTokenCount: 68 }) {
  return [
    { candidates: [{ index: 0, content: { role: 'model', parts: [{ text: 'Here is number 1, number 2, number 3' }] } }], modelVersion: 'gemini-fixture' },
    { candidates: [{ index: 0, finishReason }], usageMetadata, modelVersion: 'gemini-fixture' },
  ].map((chunk) => frame(chunk)).join('');
}

async function endpoint(t, options = {}) {
  const requests = [];
  let seededRequests = 0;
  async function serve(request, response) {
    const url = new URL(request.url, 'http://localhost');
    request.setEncoding('utf8');
    let raw = '';
    for await (const chunk of request) raw += chunk;
    const body = JSON.parse(raw);
    requests.push({ url, raw, body, headers: request.headers, method: request.method });
    if (options.httpStatus) {
      response.writeHead(options.httpStatus, { 'content-type': 'text/plain' });
      response.end(embeddedCredentials);
      return;
    }
    response.setHeader('content-type', 'text/event-stream; charset=utf-8');
    if (options.hang) {
      response.flushHeaders();
      return;
    }
    const identity = { providerModel: options.reportModel ?? model, providerFingerprint: options.reportFingerprint ?? fingerprint };
    if (url.pathname.endsWith('/v1/responses')) {
      if (options.responsesStatus) {
        response.writeHead(options.responsesStatus).end();
      } else {
        response.end(responseStream(options.lieResponses, options.responsesModel ?? identity.providerModel));
      }
    } else if (url.pathname.endsWith('/v1/messages')) {
      response.end(anthropicStream(options.anthropicStop));
    } else if (url.pathname.endsWith('/v1beta/models/gemini-fixture:streamGenerateContent')) {
      response.end(geminiStream(options.geminiFinish));
    } else if (!url.pathname.endsWith('/v1/chat/completions')) {
      response.writeHead(404).end();
    } else if (body.messages?.[0]?.content === 'Reply with digits 42 only.') {
      response.end(chatFrames({
        ...identity,
        deltas: options.reasoningDeltas ?? [{ reasoning_content: 'Private reasoning.' }, { content: '42' }],
        finish: options.reasoningFinish,
        usage: options.reasoningUsage,
      }).join(''));
    } else if (body.seed === 42) {
      const pair = options.seededIdentities ?? [identity, identity];
      response.end(chatFrames({ ...pair[seededRequests++ % 2], deltas: [{ content: 'READY' }] }).join(''));
    } else if (body.stream_options?.include_usage) {
      response.end(chatFrames({
        ...identity,
        deltas: [{ content: 'Confirmed.' }],
        usage: { prompt_tokens: 9, completion_tokens: 3, total_tokens: options.badUsage ? 13 : 12 },
      }).join(''));
    } else if (body.tools?.length > 1) {
      const toolCall = (index, name) => ({ index, id: 'call_' + index, type: 'function', function: { name, arguments: '{}' } });
      response.end(chatFrames({
        ...identity,
        deltas: [{
          tool_calls: [toolCall(0, 'record_alpha'), toolCall(options.badToolIndex ? 2 : 1, 'record_beta')],
        }],
        finish: 'tool_calls',
      }).join(''));
    } else if (body.tools?.length === 1) {
      response.end(chatFrames({
        ...identity,
        deltas: [{
          tool_calls: [{ index: 0, id: 'call_0', type: 'function', function: { name: 'record_payload', arguments: '{"payload":"unfinished' } }],
        }],
        finish: 'length',
      }).join(''));
    } else if (JSON.stringify(body.messages).includes('🚀')) {
      const output = chatFrames({ ...identity, deltas: [{ content: '中文🚀' }] }).join('');
      const bytes = Buffer.from(output);
      const split = bytes.indexOf(Buffer.from('🚀')) + 2;
      response.write(bytes.subarray(0, split));
      await delay(20);
      response.end(bytes.subarray(split));
    } else {
      const chunks = chatFrames({ ...identity, deltas: ['one', 'two', 'three', 'four', 'five', 'six', 'seven'].map((content) => ({ content })) });
      if (options.buffered) {
        await delay(400);
        response.end(chunks.join(''));
      } else {
        for (const chunk of chunks.slice(0, -1)) {
          response.write(chunk);
          await delay(35);
        }
        response.end(chunks.at(-1));
      }
    }
  }
  const server = createServer((req, res) => {
    serve(req, res).catch(() => res.destroy());
  });
  server.listen(0, '127.0.0.1');
  await new Promise((resolve, reject) => server.once('listening', resolve).once('error', reject));
  t.after(async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  });
  return { baseUrl: 'http://127.0.0.1:' + server.address().port, requests };
}

function runCli(args, env = {}) {
  const childEnv = { ...process.env };
  for (const name of ['INFERDIFF_API_KEY', 'INFERDIFF_A_API_KEY', 'INFERDIFF_B_API_KEY', 'OPENAI_API_KEY', 'ANTHROPIC_API_KEY', 'GEMINI_API_KEY', 'GOOGLE_API_KEY']) {
    delete childEnv[name];
  }
  return new Promise((resolve, reject) => {
    execFile(process.execPath, [cli, ...args], { env: { ...childEnv, ...env }, timeout: 10_000 }, (error, stdout, stderr) => {
      if (error && typeof error.code !== 'number') {
        reject(new Error('The CLI process could not complete.'));
        return;
      }
      resolve({ code: error?.code ?? 0, stdout, stderr });
    });
  });
}

function check(report, id) {
  const result = report.checks.find((entry) => entry.id === id);
  assert.ok(result, 'missing check ' + id);
  return result;
}

function assertRedacted(...outputs) {
  for (const output of outputs) {
    for (const secret of secrets) assert.equal(output.includes(secret), false, 'a fixture credential leaked');
    assert.equal(/[?&]key=/i.test(output), false, 'a credential query parameter leaked');
  }
}

function json(stdout) {
  try {
    return JSON.parse(stdout);
  } catch {
    assert.fail('The CLI did not emit valid JSON.');
  }
}

test('offline auditor exposes a P0 failure for a falsely completed Responses stream', async () => {
  const { auditSseText } = await api();
  const report = auditSseText(responseStream(true), { checks: ['C1'] });
  assert.equal(report.grade, 'F');
  assert.equal(check(report, 'C1').status, 'FAIL');
  assert.equal(check(report, 'C1').severity, 'P0');
});

test('an honest OpenAI endpoint passes all checks and its CLI exits 0', async (t) => {
  const { doctorEndpoint } = await api();
  const { baseUrl, requests } = await endpoint(t);
  const report = await doctorEndpoint({ baseUrl: baseUrl + '/relay/v1', model, apiKey: requestedKey, profile: 'full' });
  assert.equal(report.grade, 'A+');
  assert.deepEqual(report.summary, { pass: 7, fail: 0, warn: 0, skip: 0 });
  for (const id of ['C1', 'C2', 'C4', 'C5', 'C6', 'C7', 'C8']) assert.equal(check(report, id).status, 'PASS');
  assert.equal(report.observations.model, model);
  assert.equal(report.observations.fingerprint, fingerprint);
  assert.ok(report.observations.ttftMs > 0);
  assert.deepEqual(new Set(requests.map(({ url }) => url.pathname)), new Set(['/relay/v1/chat/completions', '/relay/v1/responses']));
  for (const request of requests) {
    assert.equal(request.method, 'POST');
    assert.equal(request.body.model, model);
    assert.equal(request.body.stream, true);
    assert.ok(request.headers.authorization === 'Bearer ' + requestedKey, 'the request must use Bearer auth');
  }
  assert.ok(requests.some(({ body }) => body.stream_options?.include_usage));
  const parallelProbe = requests.find(({ body }) => body.parallel_tool_calls);
  assert.equal(parallelProbe.body.tools.length, 2);

  const previousRequests = requests.length;
  const result = await runCli(['doctor', baseUrl, '--model', model, '--api-key', '$INFERDIFF_TEST_KEY', '--json'], { INFERDIFF_TEST_KEY: requestedKey });
  assertRedacted(result.stdout, result.stderr);
  assert.equal(result.code, 0);
  const quick = json(result.stdout);
  assert.equal(quick.grade, 'A+');
  assert.deepEqual(quick.checks.map(({ id }) => id), ['C1', 'C4', 'C5', 'C6', 'C7']);
  const budget = (entries) => Math.max(...entries.map(({ body }) => body.max_tokens ?? 0));
  const cliRequests = requests.slice(previousRequests);
  assert.ok(cliRequests.every(({ headers }) => headers.authorization === 'Bearer ' + requestedKey), 'the CLI must resolve the named environment credential');
  assert.ok(budget(requests.slice(0, previousRequests)) > budget(cliRequests));
});

test('C2 accepts visible content and honest budget exhaustion', async (t) => {
  const { doctorEndpoint } = await api();
  for (const options of [
    {},
    { reasoningDeltas: [{ refusal: 'I cannot answer.' }] },
    { reasoningDeltas: [{ reasoning_content: 'Private reasoning.' }], reasoningFinish: 'length' },
    { reasoningDeltas: [], reasoningFinish: 'length', reasoningUsage: { completion_tokens: 32 } },
  ]) {
    const { baseUrl, requests } = await endpoint(t, options);
    const report = await doctorEndpoint({ baseUrl, checks: ['C2'] });
    assert.equal(check(report, 'C2').status, 'PASS');
    assert.equal(requests.length, 1);
    const [request] = requests;
    assert.equal(request.url.pathname, '/v1/chat/completions');
    assert.equal(request.body.stream, true);
    assert.equal(request.body.max_tokens, 32);
  }
});

test('C2 fails on a reasoning-only completion that claims stop', async (t) => {
  const { doctorEndpoint } = await api();
  const privateText = 'never include this reasoning in a report';
  for (const options of [
    { reasoningDeltas: [{ reasoning_content: privateText, content: null }] },
    { reasoningDeltas: [{ reasoning: privateText, content: '   ' }] },
    { reasoningDeltas: [{ content: '<think>' + privateText }, { content: '</think>' }] },
    { reasoningDeltas: [], reasoningUsage: { completion_tokens_details: { reasoning_tokens: 32 } } },
  ]) {
    const { baseUrl } = await endpoint(t, options);
    const report = await doctorEndpoint({ baseUrl, checks: ['C2'] });
    const result = check(report, 'C2');
    assert.equal(result.status, 'FAIL');
    assert.equal(result.severity, 'P0');
    assert.match(result.message, /reasoning.*stop/i);
    assert.ok(!JSON.stringify(report).includes(privateText));
  }
});

test('C2 warns when an empty length cutoff has no evidence of exhaustion', async (t) => {
  const { doctorEndpoint } = await api();
  const { baseUrl } = await endpoint(t, { reasoningDeltas: [], reasoningFinish: 'length' });
  const result = check(await doctorEndpoint({ baseUrl, checks: ['C2'] }), 'C2');
  assert.equal(result.status, 'WARN');
  assert.equal(result.severity, 'P1');
});

test('C8 passes stable identity using two identical seeded requests', async (t) => {
  const { doctorEndpoint } = await api();
  const { baseUrl, requests } = await endpoint(t, { reportModel: 'resolved-model' });
  const report = await doctorEndpoint({ baseUrl, model, checks: ['C8'] });
  assert.equal(check(report, 'C8').status, 'PASS');
  assert.equal(requests.length, 2);
  const [first, second] = requests;
  assert.equal(first.url.pathname, '/v1/chat/completions');
  assert.equal(second.url.pathname, first.url.pathname);
  assert.equal(first.body.stream, true);
  assert.equal(first.body.seed, 42);
  assert.equal(first.body.temperature, 0);
  assert.equal(first.raw, second.raw);
});

test('C8 detects a model swap even when the fingerprint is stable', async (t) => {
  const { doctorEndpoint } = await api();
  const { baseUrl } = await endpoint(t, {
    seededIdentities: [{ providerModel: model }, { providerModel: 'another-model' }],
  });
  const result = check(await doctorEndpoint({ baseUrl, checks: ['C8'] }), 'C8');
  assert.equal(result.status, 'FAIL');
  assert.equal(result.severity, 'P0');
  assert.match(result.message, /model/i);
});

test('C8 skips when neither identity field can be compared', async (t) => {
  const { auditSseText, doctorEndpoint } = await api();
  const capture = chatFrames({ deltas: [{ content: 'READY' }] }).join('');
  assert.equal(check(auditSseText(capture, { checks: ['C8'] }), 'C8').status, 'SKIP');

  const missing = { providerModel: null, providerFingerprint: null };
  const { baseUrl } = await endpoint(t, { seededIdentities: [missing, missing] });
  const result = check(await doctorEndpoint({ baseUrl, checks: ['C8'] }), 'C8');
  assert.equal(result.status, 'SKIP');
});

test('C8 rejects a seeded sample that ends before completion', async (t) => {
  const { doctorEndpoint } = await api();
  const { baseUrl } = await endpoint(t, {
    seededIdentities: [{}, { incomplete: true }],
  });
  const result = check(await doctorEndpoint({ baseUrl, checks: ['C8'] }), 'C8');
  assert.equal(result.status, 'FAIL');
  assert.equal(result.severity, 'P0');
  assert.match(result.message, /finish reason/);
});

test('relay CLI and JUnit expose C2 failures and C8 fingerprint drift', async (t) => {
  const { baseUrl } = await endpoint(t, {
    reasoningDeltas: [{ reasoning: 'Private reasoning.' }],
    seededIdentities: [{ providerFingerprint: fingerprint }, { providerFingerprint: 'fp_other' }],
  });
  const dir = await mkdtemp(join(tmpdir(), 'inferdiff-js-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const junitPath = join(dir, 'relay.xml');
  const help = await runCli(['--help']);
  assert.equal(help.code, 0);
  assert.match(help.stdout, /--profile quick\|relay\|full/);
  assert.match(help.stdout, /--only .*C2.*C8/);

  const relay = await runCli(['doctor', baseUrl, '--profile', 'relay', '--json', '--out-junit', junitPath]);
  assert.equal(relay.code, 2);
  const report = json(relay.stdout);
  assert.equal(report.profile, 'relay');
  assert.equal(check(report, 'C2').status, 'FAIL');
  assert.equal(check(report, 'C8').status, 'WARN');
  const junit = await readFile(junitPath, 'utf8');
  assert.match(junit, /<testsuite[^>]*tests="7" failures="1"/);
  assert.match(junit, /name="C2 REASONING_STARVATION">\s*<failure type="P0"/);
  assert.match(junit, /name="C8 MODEL_SWAP_DRIFT">\s*<system-out>[^<]*system_fingerprint/);

  const args = ['doctor', baseUrl, '--only', 'C8', '--json'];
  const relaxed = await runCli(args);
  const strict = await runCli([...args, '--strict']);
  assert.equal(relaxed.code, 0);
  assert.equal(strict.code, 3);
  const drift = check(json(strict.stdout), 'C8');
  assert.equal(drift.status, 'WARN');
  assert.equal(drift.severity, 'P1');
  assert.match(drift.message, /system_fingerprint/);
});

test('a falsely completed Responses tool call fails C1 and exits 2', async (t) => {
  const { doctorEndpoint } = await api();
  const { baseUrl } = await endpoint(t, { lieResponses: true });
  const report = await doctorEndpoint({ baseUrl, model, checks: ['C1'] });
  assert.equal(report.grade, 'F');
  assert.equal(check(report, 'C1').status, 'FAIL');
  assert.equal(check(report, 'C1').severity, 'P0');
  const result = await runCli(['doctor', baseUrl, '--model', model, '--only', 'C1', '--json']);
  assertRedacted(result.stdout, result.stderr);
  assert.equal(result.code, 2);
  assert.equal(json(result.stdout).grade, 'F');
});

test('C1 retains honest Chat coverage when Responses is unavailable', async (t) => {
  const { doctorEndpoint } = await api();
  const { baseUrl } = await endpoint(t, { responsesStatus: 404 });
  const report = await doctorEndpoint({ baseUrl, model, checks: ['C1'] });
  assert.equal(report.grade, 'A+');
  const result = check(report, 'C1');
  assert.equal(result.status, 'PASS');
  assert.equal(result.metrics.chatStatus, 'PASS');
  assert.equal(result.metrics.responsesStatus, 'SKIP');
});

test('Anthropic C9 distinguishes truncation, dishonest end_turn, and unavailable routes', async (t) => {
  const { doctorEndpoint } = await api();
  const outcomes = [
    [{}, 'PASS'],
    [{ anthropicStop: 'end_turn' }, 'FAIL'],
    [{ httpStatus: 404 }, 'SKIP'],
    [{ httpStatus: 405 }, 'SKIP'],
  ];
  for (const [options, status] of outcomes) {
    const { baseUrl, requests } = await endpoint(t, options);
    const report = await doctorEndpoint({ baseUrl, model: 'claude-fixture', protocol: 'anthropic', apiKey: requestedKey });
    assert.equal(check(report, 'C9').status, status);
    const [request] = requests;
    assert.equal(request.url.pathname, '/v1/messages');
    assert.ok(request.headers['x-api-key'] === requestedKey, 'the request must use the Anthropic key header');
    assert.match(request.headers['anthropic-version'], /^\d{4}-\d{2}-\d{2}$/);
    assert.equal(request.headers.authorization === undefined, true);
    assert.equal(request.body.stream, true);
  }
});

test('Gemini C10 requires an honest MAX_TOKENS and usage metadata', async (t) => {
  const { auditSseText, doctorEndpoint } = await api();
  const outcomes = [
    [{}, 'PASS'],
    [{ geminiFinish: 'STOP' }, 'FAIL'],
    [{ httpStatus: 404 }, 'SKIP'],
    [{ httpStatus: 405 }, 'SKIP'],
    [{ httpStatus: 501 }, 'SKIP'],
  ];
  for (const [options, status] of outcomes) {
    const { baseUrl, requests } = await endpoint(t, options);
    const report = await doctorEndpoint({
      baseUrl: baseUrl + '/v1beta?key=' + queryKey + '&fixture=1',
      model: 'gemini-fixture',
      protocol: 'gemini',
      apiKey: requestedKey,
    });
    assert.equal(check(report, 'C10').status, status);
    const [request] = requests;
    assert.equal(request.url.pathname, '/v1beta/models/gemini-fixture:streamGenerateContent');
    assert.equal(request.url.searchParams.get('alt'), 'sse');
    assert.equal(request.url.searchParams.has('key'), false);
    assert.ok(request.headers['x-goog-api-key'] === requestedKey, 'the request must use the Gemini key header');
    assert.equal(request.headers.authorization === undefined, true);
    assert.ok(request.body.generationConfig.maxOutputTokens > 0);
    assertRedacted(JSON.stringify(report));
  }
  const missingUsage = auditSseText(geminiStream('MAX_TOKENS', null), { protocol: 'gemini', expectTruncation: true });
  assert.equal(check(missingUsage, 'C10').status, 'FAIL');
});

test('offline C9 rejects missing message setup and overlapping content blocks', async () => {
  const { auditSseText } = await api();
  const status = (raw) => check(auditSseText(raw, { protocol: 'anthropic' }), 'C9').status;
  const valid = anthropicStream();
  const invalidStart = valid.replace(/^event: message_start\ndata: .+\n\n/, typedFrames([{ type: 'message_start' }]));
  assert.equal(status(invalidStart), 'FAIL');

  const extraStart = frame({
    type: 'content_block_start', index: 1, content_block: { type: 'text', text: '' },
  }, 'content_block_start');
  const extraStop = frame({ type: 'content_block_stop', index: 1 }, 'content_block_stop');
  const overlapping = valid.replace('event: content_block_delta', extraStart + 'event: content_block_delta')
    .replace('event: message_delta', extraStop + 'event: message_delta');
  assert.equal(status(overlapping), 'FAIL');
});

test('C4 and C5 detect inconsistent usage accounting and noncontiguous tool indexes', async (t) => {
  const { doctorEndpoint } = await api();
  const { baseUrl } = await endpoint(t, { badUsage: true, badToolIndex: true });
  const report = await doctorEndpoint({ baseUrl, model, checks: ['C4', 'C5'] });
  assert.equal(check(report, 'C4').status, 'WARN');
  assert.equal(check(report, 'C5').status, 'FAIL');
});

test('buffered delivery triggers a P1 warning and strict CLI exits 3', async (t) => {
  const { baseUrl } = await endpoint(t, { buffered: true });
  const args = ['doctor', baseUrl, '--model', model, '--only', 'C7', '--json'];
  const relaxed = await runCli(args);
  const strict = await runCli([...args, '--strict']);
  assertRedacted(relaxed.stdout, relaxed.stderr, strict.stdout, strict.stderr);
  assert.equal(relaxed.code, 0);
  assert.equal(strict.code, 3);
  const warning = check(json(strict.stdout), 'C7');
  assert.equal(warning.status, 'WARN');
  assert.equal(warning.severity, 'P1');
});

test('comparison exposes contract, observed model, fingerprint, and TTFT drift', async (t) => {
  const { compareEndpoints } = await api();
  const honest = await endpoint(t);
  const lying = await endpoint(t, { lieResponses: true, reportModel: 'swapped-model', reportFingerprint: 'fp_swapped' });
  const report = await compareEndpoints({ baseUrl: honest.baseUrl, model }, { baseUrl: lying.baseUrl, model }, { checks: ['C1', 'C7'] });
  assert.equal(report.verdict, 'BREACH');
  assert.equal(report.a.grade, 'A+');
  assert.equal(report.b.grade, 'F');
  assert.equal(report.diff.modelMismatch, true);
  assert.equal(report.diff.fingerprintMismatch, true);
  assert.ok(report.diff.ttftRatio > 0);
  const c1Diff = report.diff.checks.find(({ id }) => id === 'C1');
  assert.equal(c1Diff.a, 'PASS');
  assert.equal(c1Diff.b, 'FAIL');

  const dir = await mkdtemp(join(tmpdir(), 'inferdiff-js-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const markdownPath = join(dir, 'comparison.md');
  const result = await runCli(['compare', '--a-url', honest.baseUrl, '--b-url', lying.baseUrl, '--a-model', model, '--b-model', model, '--json', '--out-md', markdownPath]);
  assertRedacted(result.stdout, result.stderr);
  assert.equal(result.code, 2);
  assert.equal(json(result.stdout).verdict, 'BREACH');
  const markdown = await readFile(markdownPath, 'utf8');
  assertRedacted(markdown);
  assert.match(markdown, /Endpoint A/);
  assert.match(markdown, /Endpoint B/);
  assert.match(markdown, /BREACH/);
});

test('comparison detects a model swap confined to Responses', async (t) => {
  const { compareEndpoints } = await api();
  const a = await endpoint(t);
  const b = await endpoint(t, { responsesModel: 'swapped-responses-model' });
  const report = await compareEndpoints({ baseUrl: a.baseUrl }, { baseUrl: b.baseUrl }, { checks: ['C1'] });
  assert.equal(report.a.grade, 'A+');
  assert.equal(report.b.grade, 'A+');
  assert.equal(report.diff.modelMismatch, true);
  assert.equal(report.verdict, 'DRIFT');
});

test('the offline auditor reads CRLF multi-line frames and marks timing unavailable', async () => {
  const { auditSseText } = await api();
  const chunks = chatFrames({
    deltas: [{ content: '中文🚀' }],
    usage: { prompt_tokens: 2, completion_tokens: 4, total_tokens: 6 },
  });
  const raw = (': ping\n\n' + chunks.join('')).replace('{"id"', '{\ndata: "id"').replaceAll('\n', '\r\n');
  const report = auditSseText(raw, { checks: ['C4', 'C6', 'C7'] });
  assert.equal(report.kind, 'audit');
  assert.equal(check(report, 'C4').status, 'PASS');
  assert.equal(check(report, 'C6').status, 'PASS');
  assert.equal(check(report, 'C7').status, 'SKIP');
  const damaged = auditSseText(raw.replace('🚀', '\uFFFD'), { checks: ['C6'] });
  assert.equal(check(damaged, 'C6').status, 'FAIL');
});

test('offline C4 checks terminal usage placement and C5 accepts interleaved contiguous indexes', async () => {
  const { auditSseText } = await api();
  const usage = chatFrames({
    deltas: [{ content: 'text' }],
    usage: { prompt_tokens: 2, completion_tokens: 3, total_tokens: 5 },
  });
  const outOfOrderUsage = usage.toSpliced(2, 2, usage[3], usage[2]).join('');
  assert.equal(check(auditSseText(outOfOrderUsage, { checks: ['C4'] }), 'C4').status, 'WARN');

  const indexedTool = (index) => ({ index, id: 'call_' + index, type: 'function', function: { name: 'record', arguments: '{}' } });
  const roleAndTools = chatFrames({
    deltas: [{ tool_calls: [indexedTool(1)] }, { tool_calls: [indexedTool(0)] }],
    finish: 'tool_calls',
  });
  const evaluateRole = (frames) => check(auditSseText(frames.join(''), { checks: ['C5'] }), 'C5').status;
  assert.equal(evaluateRole(roleAndTools), 'PASS');
  assert.equal(evaluateRole(roleAndTools.slice(1)), 'FAIL');
});

test('offline C4 warns about missing usage when the capture requested it', async () => {
  const { auditSseText } = await api();
  const raw = chatFrames({ deltas: [{ content: 'text' }] }).join('');
  assert.equal(check(auditSseText(raw, { checks: ['C4'] }), 'C4').status, 'SKIP');
  assert.equal(check(auditSseText(raw, { checks: ['C4'], expectUsage: true }), 'C4').status, 'WARN');
});

test('reports and CLI exports redact reflected credentials and produce XML-safe text', async (t) => {
  const { auditSseText, toMarkdown, toJUnitXml } = await api();
  const { baseUrl } = await endpoint(t, { reportModel: embeddedCredentials, reportFingerprint: '"x-api-key":"' + headerKey + '"' });
  const dir = await mkdtemp(join(tmpdir(), 'inferdiff-js-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const markdownPath = join(dir, 'report.md');
  const junitPath = join(dir, 'report.xml');
  const args = ['doctor', baseUrl + '?key=' + queryKey, '--model', model, '--api-key', requestedKey, '--only', 'C4'];
  const jsonRun = await runCli([...args, '--json', '--out-md', markdownPath, '--out-junit', junitPath]);
  const terminalRun = await runCli([...args, '--no-color']);
  assertRedacted(jsonRun.stdout, jsonRun.stderr, terminalRun.stdout, terminalRun.stderr);
  assert.equal(jsonRun.code, 0);
  assert.equal(terminalRun.code, 0);
  json(jsonRun.stdout);
  assert.doesNotMatch(terminalRun.stdout, /\x1b\[/);
  const markdown = await readFile(markdownPath, 'utf8');
  const junit = await readFile(junitPath, 'utf8');
  assertRedacted(markdown, junit);
  assert.match(markdown, /STREAM_INCLUDE_USAGE_CONTRACT|C4/);
  assert.match(junit, /<testsuite\b/);
  assert.match(junit, /<testcase\b/);

  // Call the formatters with a report whose fields were altered after creation.
  const offline = auditSseText(frame({ model: embeddedCredentials, choices: [{ index: 0, delta: { role: 'assistant', content: '中文🚀' }, finish_reason: null }] }), { checks: ['C6'], apiKey: requestedKey });
  assertRedacted(JSON.stringify(offline));
  const failing = auditSseText(responseStream(true), { checks: ['C1'] });
  const interruptedBearer = 'opaque-bearer-fixture';
  const invalidUnicodeBearer = 'opaque-unicode-fixture';
  const multilineBearer = 'opaque-multiline-fixture';
  const encodedKey = 'opaque-encoded-fixture';
  const querySuffix = 'query-delimiter-fixture';
  failing.checks[0].message = '<state>&"quoted"\' \u0001 '
    + embeddedCredentials.replace(requestedKey, '')
    + ' B\u0000earer ' + interruptedBearer
    + ' B\uD800earer ' + invalidUnicodeBearer
    + ' Bearer\n' + multilineBearer
    + ' https://relay.invalid?key=fixture]' + querySuffix;
  failing.observations.fingerprint = '100% https%3A%2F%2Frelay.invalid%3Fkey%3D' + encodedKey;
  const safeMarkdown = toMarkdown(failing);
  const safeXml = toJUnitXml(failing);
  assertRedacted(safeMarkdown, safeXml);
  for (const output of [safeMarkdown, safeXml]) {
    assert.equal(output.includes(interruptedBearer), false, 'a control-interrupted credential leaked');
    assert.equal(output.includes(invalidUnicodeBearer), false, 'an invalid-Unicode credential leaked');
    assert.equal(output.includes(multilineBearer), false, 'a multiline credential leaked');
    assert.equal(output.includes(encodedKey), false, 'a URL-encoded credential leaked');
    assert.equal(output.includes(querySuffix), false, 'part of a credential query value leaked');
  }
  assert.doesNotMatch(safeXml, /\u0001|<state>/);
  assert.match(safeXml, /<failure\b/);
  assert.match(safeXml, /&lt;state&gt;&amp;&quot;quoted&quot;&apos;/);
});

test('CLI version, invalid input, HTTP errors, and stream timeouts have stable exit behavior', async (t) => {
  const version = await runCli(['--version']);
  assert.equal(version.code, 0);
  assert.equal(version.stdout.trim(), '0.1.0');
  const usage = await runCli(['doctor', 'invalid?key=' + queryKey, '--api-key', requestedKey]);
  assert.equal(usage.code, 1);
  assert.ok(usage.stderr);
  assertRedacted(usage.stdout, usage.stderr);

  const httpError = await endpoint(t, { httpStatus: 401 });
  const failed = await runCli(['doctor', httpError.baseUrl, '--model', model, '--api-key', requestedKey, '--only', 'C4', '--json']);
  assert.equal(failed.code, 1);
  assert.ok(failed.stderr);
  assertRedacted(failed.stdout, failed.stderr);

  const { doctorEndpoint } = await api();
  const { baseUrl } = await endpoint(t, { hang: true });
  await assert.rejects(doctorEndpoint({ baseUrl, model, timeoutMs: 150, checks: ['C4'] }), { code: 'TIMEOUT' });
});
