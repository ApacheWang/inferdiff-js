import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer, request as httpRequest } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { buffer, text } from 'node:stream/consumers';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { Script } from 'node:vm';
import * as api from '../src/index.mjs';

const chatPath = '/v1/chat/completions';
const cli = fileURLToPath(new URL('../bin/inferdiff-js.mjs', import.meta.url));

function frame(data, event) {
  const payload = data === '[DONE]' ? data : JSON.stringify(data);
  return `${event ? `event: ${event}\n` : ''}data: ${payload}\n\n`;
}

function chat(delta, finishReason = null, index = 0) {
  return frame({ object: 'chat.completion.chunk', choices: [{ index, delta, finish_reason: finishReason }] });
}

async function upstream(t, handle) {
  const server = createServer(handle).listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise((resolve, reject) => {
    server.close(error => error ? reject(error) : resolve());
    server.closeAllConnections();
  }));
  return `http://127.0.0.1:${server.address().port}`;
}

async function proxyFor(t, upstreamUrl, options) {
  assert.equal(typeof api.startProxyServer, 'function', 'the package must export startProxyServer');
  const proxy = await api.startProxyServer({ upstream: upstreamUrl, port: 0, ...options });
  t.after(() => proxy.close());
  return proxy;
}

function request(proxy, path, { body, ...options } = {}) {
  return new Promise((resolve, reject) => {
    const req = httpRequest(proxy.url + path, { signal: AbortSignal.timeout(5000), ...options }, resolve);
    req.once('error', reject);
    if (Array.isArray(body)) {
      for (const chunk of body) req.write(chunk);
      req.end();
    } else {
      req.end(body);
    }
  });
}

async function status(proxy) {
  const response = await request(proxy, '/_inferdiff/status');
  assert.equal(response.statusCode, 200);
  return JSON.parse(await text(response));
}

test('the proxy forwards SSE bytes before the upstream sends the next chunk', async (t) => {
  const wire = Buffer.from(chat({ content: '初🚀' }) + chat({ content: 'last' }) + chat({}, 'stop') + frame('[DONE]'));
  const split = wire.indexOf(Buffer.from('🚀')) + 2;
  let stream;
  const origin = await upstream(t, (req, res) => {
    req.resume();
    stream = res;
    res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
    res.flushHeaders();
  });
  const proxy = await proxyFor(t, origin);
  const response = await request(proxy, chatPath);
  assert.equal(response.statusCode, 200);
  assert.match(response.headers['content-type'], /^text\/event-stream\b/i);
  const reader = response[Symbol.asyncIterator]();

  stream.write(wire.subarray(0, split));
  const chunks = [];
  let received = 0;
  while (received < split) {
    const { done, value } = await reader.next();
    assert.equal(done, false);
    chunks.push(value);
    received += value.byteLength;
  }
  assert.deepEqual(Buffer.concat(chunks), wire.subarray(0, split));
  stream.end(wire.subarray(split));

  for (let chunk = await reader.next(); !chunk.done; chunk = await reader.next()) {
    chunks.push(chunk.value);
  }
  assert.deepEqual(Buffer.concat(chunks), wire);
  const { requests_total: requests, events } = await status(proxy);
  assert.equal(requests, 1);
  assert.equal(events.length, 1);
  assert.equal(events[0].path, chatPath);
  assert.equal(events[0].status, 200);
  assert.equal(events[0].dialect, 'openai-chat');
  assert.equal(events[0].frame_count, 4);
  assert.ok(Number.isFinite(events[0].ttft_ms) && events[0].ttft_ms >= 0);
  assert.ok(events[0].total_ms >= events[0].ttft_ms);
  assert.deepEqual(events[0].findings, []);
});

function serveSse(t, transcripts) {
  return upstream(t, (req, res) => {
    req.resume();
    const { pathname, searchParams } = new URL(req.url, 'http://upstream.invalid');
    const name = searchParams.get('case') ?? pathname;
    const transcript = transcripts[name];
    if (!Object.hasOwn(transcripts, name)) {
      res.writeHead(404).end();
      return;
    }
    res.writeHead(200, { 'content-type': 'text/event-stream' }).end(transcript);
  });
}

function toolCall(index, id, args) {
  return { index, id, type: 'function', function: { ...(id && { name: 'record' }), arguments: args } };
}

function responseTools(status) {
  const tool = { id: 'fc_1', call_id: 'call_1', type: 'function_call', name: 'record' };
  return frame({ type: 'response.output_item.added', output_index: 0, item: { ...tool, arguments: '' } }, 'response.output_item.added')
    + frame({ type: 'response.function_call_arguments.delta', item_id: tool.id, output_index: 0, delta: '{"value":"unfinished' }, 'response.function_call_arguments.delta')
    + frame({ type: `response.${status}`, response: { status, output: [] } }, `response.${status}`);
}

function anthropicTools(stopReason) {
  return [
    { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'toolu_1', name: 'record', input: {} } },
    { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: '{"value":' } },
    { type: 'content_block_stop', index: 0 },
    { type: 'message_delta', delta: { stop_reason: stopReason } },
    { type: 'message_stop' },
  ].map(event => frame(event, event.type)).join('');
}

async function drain(proxy, path, body) {
  const response = await request(proxy, path, body === undefined ? undefined : {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  assert.equal(response.statusCode, 200);
  await text(response);
}

test('D1 flags tool arguments interrupted by a successful terminal event', async (t) => {
  const partialChat = chat({ tool_calls: [toolCall(0, 'call_1', '{"value":')] });
  const origin = await serveSse(t, {
    chat: partialChat + chat({}, 'stop') + frame('[DONE]'),
    'chat-cutoff': partialChat + chat({}, 'length') + frame('[DONE]'),
    'chat-complete': partialChat + chat({ tool_calls: [toolCall(0, undefined, '42}')] }) + chat({}, 'stop') + frame('[DONE]'),
    responses: responseTools('completed'),
    'responses-cutoff': responseTools('incomplete'),
    anthropic: anthropicTools('end_turn'),
    'anthropic-cutoff': anthropicTools('max_tokens'),
  });
  const proxy = await proxyFor(t, origin);
  for (const name of ['chat', 'chat-cutoff', 'chat-complete']) await drain(proxy, `${chatPath}?case=${name}`);
  for (const name of ['responses', 'responses-cutoff']) await drain(proxy, `/custom?case=${name}`);
  for (const name of ['anthropic', 'anthropic-cutoff']) await drain(proxy, `/v1/messages?case=${name}`);

  const result = await status(proxy);
  assert.equal(result.requests_total, 7);
  assert.equal(result.p0_breaches, 3);
  assert.equal(result.p1_warnings, 0);
  const breach = [{ id: 'D1', severity: 'P0' }];
  assert.deepEqual(result.events.map(({ dialect, findings }) => [dialect, findings]), [
    ['openai-chat', breach],
    ['openai-chat', []],
    ['openai-chat', []],
    ['openai-responses', breach],
    ['openai-responses', []],
    ['anthropic', breach],
    ['anthropic', []],
  ]);
});

test('D2 finds replacement characters in literal and JSON-escaped SSE data', async (t) => {
  const gemini = frame({ candidates: [{ content: { role: 'model', parts: [{ text: 'hello \uFFFD' }] } }] });
  const replacementOffset = gemini.indexOf('\uFFFD');
  const origin = await serveSse(t, {
    literal: gemini,
    escaped: gemini.replace('data: {', 'data: {\ndata: ').replace('\uFFFD', '\\uFFFD').replaceAll('\n', '\r\n'),
    'escaped-literal': gemini.replace('\uFFFD', '\\\\uFFFD'),
    'invalid-utf8': Buffer.concat([
      Buffer.from(gemini.slice(0, replacementOffset)),
      Buffer.from([0xff]),
      Buffer.from(gemini.slice(replacementOffset + 1)),
    ]),
  });
  const proxy = await proxyFor(t, origin);
  for (const name of ['literal', 'escaped', 'escaped-literal', 'invalid-utf8']) {
    await drain(proxy, `/v1beta/models/demo:streamGenerateContent?alt=sse&case=${name}`);
  }
  const result = await status(proxy);
  assert.equal(result.p1_warnings, 3);
  const warning = [{ id: 'D2', severity: 'P1' }];
  assert.deepEqual(result.events.map(({ dialect, findings }) => [dialect, findings]), [
    ['gemini', warning], ['gemini', warning], ['gemini', []], ['gemini', warning],
  ]);
});

test('D3 detects colliding tool indices within a choice and accepts interleaved fragments', async (t) => {
  const first = toolCall(0, 'call_1', '{}');
  const second = toolCall(0, 'call_2', '{}');
  const finish = chat({}, 'tool_calls') + frame('[DONE]');
  const origin = await serveSse(t, {
    parallel: chat({ tool_calls: [first, second] }) + finish,
    repeated: chat({ tool_calls: [first] }) + chat({ tool_calls: [second] }) + finish,
    interleaved: chat({ tool_calls: [toolCall(0, 'call_1', '{'), toolCall(1, 'call_2', '{')] })
      + chat({ tool_calls: [toolCall(1, undefined, '}'), toolCall(0, undefined, '}')] }) + finish,
    choices: chat({ tool_calls: [first] }) + chat({ tool_calls: [second] }, null, 1) + finish,
  });
  const proxy = await proxyFor(t, origin);
  for (const name of ['parallel', 'repeated', 'interleaved', 'choices']) await drain(proxy, `${chatPath}?case=${name}`);
  const result = await status(proxy);
  assert.equal(result.p1_warnings, 2);
  const warning = [{ id: 'D3', severity: 'P1' }];
  assert.deepEqual(result.events.map(({ findings }) => findings), [warning, warning, [], []]);
});

test('D4 checks for a trailing usage chunk when Chat Completions requests it', async (t) => {
  const opening = chat({ content: 'hello' });
  const finish = chat({}, 'stop');
  const usage = frame({ choices: [], usage: { prompt_tokens: 4, completion_tokens: 1, total_tokens: 5 } });
  const done = frame('[DONE]');
  const origin = await serveSse(t, {
    missing: opening + finish + done,
    trailing: opening + finish + usage + done,
    early: opening + usage + finish + done,
  });
  const proxy = await proxyFor(t, origin);
  const expected = { stream: true, stream_options: { include_usage: true } };
  await drain(proxy, `${chatPath}?case=missing`, expected);
  await drain(proxy, `${chatPath}?case=trailing`, expected);
  await drain(proxy, `${chatPath}?case=early`, expected);
  await drain(proxy, `${chatPath}?case=missing`, {
    stream: true,
    stream_options: { include_usage: false, nested: { include_usage: true } },
    nested: { stream_options: { include_usage: true } },
  });
  const streamed = await request(proxy, `${chatPath}?case=missing`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: ['{"strea', 'm_\\u006fptions":{"include_', '\\u0075sage":t', 'rue},"stream":true}'],
  });
  assert.equal(streamed.statusCode, 200);
  await text(streamed);
  const result = await status(proxy);
  assert.equal(result.p1_warnings, 3);
  const warning = [{ id: 'D4', severity: 'P1' }];
  assert.deepEqual(result.events.map(({ findings }) => findings), [warning, [], warning, [], warning]);
});

async function logPathFor(t) {
  const dir = await mkdtemp(join(tmpdir(), 'inferdiff-proxy-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return join(dir, 'events.jsonl');
}

function assertRedacted(output, secrets) {
  for (const secret of secrets) {
    assert.equal(output.includes(secret), false, 'a fixture credential leaked');
    assert.equal(output.includes(encodeURIComponent(secret)), false, 'an encoded fixture credential leaked');
  }
  assert.equal(/authorization|x-(?:goog-)?api-key|[?&]key=/i.test(output), false, 'a credential field leaked');
}

test('status and JSONL redact credentials while the proxy forwards them to the upstream', async (t) => {
  const bearerKey = 'opaque-bearer-fixture';
  const headerKey = 'opaque-header-fixture';
  const googleKey = 'opaque+google+fixture';
  const queryKey = 'opaque+query+fixture';
  const upstreamKey = 'opaque+upstream+fixture';
  const privatePayload = 'private request data';
  const secrets = [bearerKey, headerKey, googleKey, queryKey, upstreamKey, privatePayload];
  const requests = [];
  const transcript = chat({ content: secrets.join(' ') }) + chat({}, 'stop') + frame('[DONE]');
  const origin = await upstream(t, (req, res) => {
    const chunks = [];
    req.on('data', chunk => chunks.push(chunk));
    req.on('end', () => {
      requests.push({ url: new URL(req.url, 'http://upstream.invalid'), headers: req.headers, body: Buffer.concat(chunks).toString('utf8') });
      res.writeHead(200, { 'content-type': 'text/event-stream' }).end(transcript);
    });
  });
  const logJsonl = await logPathFor(t);
  const proxy = await proxyFor(t, `${origin}/relay?key=${encodeURIComponent(upstreamKey)}`, { logJsonl });
  const credentialPath = `/v1/${[bearerKey, headerKey, googleKey, queryKey, upstreamKey].map(encodeURIComponent).join('/')}/chat/completions`;
  const body = JSON.stringify({ stream: true, input: privatePayload });
  const init = {
    method: 'POST',
    headers: {
      authorization: `Bearer ${bearerKey}`,
      'x-api-key': headerKey,
      'x-goog-api-key': googleKey,
      'content-type': 'application/json',
    },
    body,
  };
  const standard = await request(proxy, chatPath, init);
  assert.equal(await text(standard) === transcript, true, 'the caller must receive its unmodified SSE response');
  const sensitive = await request(proxy, `${credentialPath}?key=${encodeURIComponent(queryKey)}&trace=fixture`, init);
  assert.equal(await text(sensitive) === transcript, true, 'the caller must receive its unmodified SSE response');

  assert.equal(requests.length, 2);
  assert.equal(requests[0].url.pathname, '/relay/v1/chat/completions');
  assert.equal(requests[0].url.searchParams.get('key') === upstreamKey, true, 'the upstream query must be forwarded');
  assert.equal(requests[1].url.pathname === `/relay${credentialPath}`, true, 'the client path must be forwarded');
  assert.equal(requests[1].url.searchParams.getAll('key').includes(queryKey), true, 'the client query credential must be forwarded');
  assert.equal(requests[1].url.searchParams.get('trace'), 'fixture');
  for (const observed of requests) {
    assert.equal(observed.body === body, true, 'the request body must be forwarded unchanged');
    for (const name of ['authorization', 'x-api-key', 'x-goog-api-key']) {
      assert.equal(observed.headers[name] === init.headers[name], true, 'the request credential header must be forwarded');
    }
  }

  const result = await status(proxy);
  assert.equal(result.requests_total, 2);
  assertRedacted(JSON.stringify(result), secrets);
  await proxy.close();
  const log = await readFile(logJsonl, 'utf8');
  assertRedacted(log, secrets);
  assert.ok(log.endsWith('\n'));
  assert.deepEqual(log.trimEnd().split('\n').map(line => JSON.parse(line)), result.events);
});

test('status retains the latest 100 summaries and keeps lifetime finding counters', async (t) => {
  let first = true;
  const origin = await upstream(t, (req, res) => {
    req.resume();
    if (first) {
      first = false;
      const broken = chat({ tool_calls: [toolCall(0, 'call_1', '{')] });
      res.writeHead(200, { 'content-type': 'text/event-stream' }).end(broken + chat({}, 'stop') + frame('[DONE]'));
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' }).end('{}');
  });
  const proxy = await proxyFor(t, origin);
  for (let index = 0; index < 103; index++) {
    const path = index === 3 ? '/v1/messages' : index === 102 ? '/v1/responses' : chatPath;
    await drain(proxy, path);
  }
  const result = await status(proxy);
  assert.equal(result.requests_total, 103);
  assert.equal(result.p0_breaches, 1);
  assert.equal(result.p1_warnings, 0);
  assert.equal(result.events.length, 100);
  assert.equal(result.events[0].path, '/v1/messages');
  assert.equal(result.events.at(-1).path, '/v1/responses');
  assert.equal(result.events.every(event => event.findings.length === 0 && event.ttft_ms === null), true);
});

test('the proxy closes a streaming upstream request when the client cancels', async (t) => {
  let stream;
  const origin = await upstream(t, (req, res) => {
    req.resume();
    stream = res;
    res.writeHead(200, { 'content-type': 'text/event-stream' }).write(chat({ content: 'early' }));
  });
  const proxy = await proxyFor(t, origin);
  const response = await request(proxy, chatPath);
  const reader = response[Symbol.asyncIterator]();
  assert.equal((await reader.next()).done, false);
  const closed = once(stream, 'close', { signal: AbortSignal.timeout(5000) });
  await reader.return();
  await closed;
  assert.equal(stream.writableEnded, false);
});

test('the proxy responds safely to an unsolicited upstream protocol upgrade', async (t) => {
  const secret = 'opaque-upgrade-fixture';
  const origin = await upstream(t, (req, res) => {
    req.resume();
    res.writeHead(101, { connection: 'upgrade', upgrade: 'fixture' }).end();
  });
  const proxy = await proxyFor(t, origin);
  const response = await request(proxy, `${chatPath}?key=${secret}`, { signal: AbortSignal.timeout(1500) });
  assert.equal(response.statusCode, 502);
  assertRedacted(await text(response), [secret]);
  const result = await status(proxy);
  assert.equal(result.events.at(-1).status, 502);
  assertRedacted(JSON.stringify(result), [secret]);
});

function runCli(t, args, env = process.env) {
  const child = spawn(process.execPath, [cli, ...args], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  const closed = once(child, 'close');
  let stderr = '';
  child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill();
    await closed;
  });
  return { child, closed, stderr: () => stderr };
}

async function cliAddress({ child, closed }) {
  const lines = createInterface({ input: child.stdout });
  const [ready] = await Promise.race([
    once(lines, 'line', { signal: AbortSignal.timeout(5000) }),
    closed.then(() => ['']),
  ]);
  const url = ready.match(/http:\/\/127\.0\.0\.1:[1-9][0-9]*/)?.[0];
  assert.ok(url, 'the proxy CLI must announce the bound address');
  return { url, ready };
}

async function waitForJsonl(path) {
  for (let attempt = 0; attempt < 100; attempt++) {
    const text = await readFile(path, 'utf8').catch(error => {
      if (error.code !== 'ENOENT') throw error;
      return '';
    });
    if (text.endsWith('\n')) return text;
    await delay(20);
  }
  assert.fail('the proxy did not append a complete JSONL event');
}

test('the proxy CLI starts the listener and writes the configured JSONL log', async (t) => {
  const secret = 'opaque-cli-fixture';
  const transcript = chat({ content: secret }) + chat({}, 'stop') + frame('[DONE]');
  const origin = await serveSse(t, { [chatPath]: transcript });
  const logJsonl = await logPathFor(t);
  const cliProcess = runCli(t, [
    'proxy', '--upstream', `${origin}?key=${secret}`, '--host', '127.0.0.1', '--port', '0', '--log-jsonl', logJsonl,
  ]);
  const { url, ready } = await cliAddress(cliProcess);
  await drain({ url }, chatPath);
  const log = await waitForJsonl(logJsonl);
  assertRedacted(ready + cliProcess.stderr() + log, [secret]);
  assert.equal(JSON.parse(log).path, chatPath);
});

test('proxy CLI startup errors redact upstream URL credentials from stderr', async (t) => {
  const secret = 'opaque-invalid-upstream-fixture';
  const { child, closed, stderr } = runCli(t, [
    'proxy', '--upstream', `ftp://fixture:${secret}@localhost/?key=${secret}`,
  ]);
  child.stdout.resume();
  const [code] = await closed;
  assert.equal(code, 1);
  assert.ok(stderr());
  assertRedacted(stderr(), [secret]);
});

test('the dashboard serves local HTML with a strict CSP and valid inline JavaScript', async (t) => {
  const origin = await upstream(t, (_req, res) => res.writeHead(418).end());
  const proxy = await proxyFor(t, origin);
  for (const path of ['/_inferdiff/', '/_inferdiff']) {
    const response = await request(proxy, path);
    assert.equal(response.statusCode, 200);
    assert.match(response.headers['content-type'], /^text\/html\b/);
    const csp = response.headers['content-security-policy'].split(';').map(directive => directive.trim());
    for (const directive of ["default-src 'none'", "style-src 'unsafe-inline'", "script-src 'unsafe-inline'", "connect-src 'self'"]) {
      assert.ok(csp.includes(directive));
    }
    const html = await text(response);
    assert.match(html, /Copy Redacted Issue Markdown/);
    assert.match(html, /中文/);
    assert.doesNotMatch(html, /\b(?:https?:)?\/\/[a-z0-9.-]+\.[a-z]{2,}/i);
    const scripts = [...html.matchAll(/<script(?:\s[^>]*)?>([\s\S]*?)<\/script>/gi)];
    assert.ok(scripts.length > 0);
    for (const [, script] of scripts) assert.doesNotThrow(() => new Script(script));
  }
  assert.equal((await status(proxy)).requests_total, 0);
});

test('event detail returns redacted metadata and reusable issue Markdown', async (t) => {
  const secret = 'opaque-detail-fixture';
  const transcript = chat({ content: secret, tool_calls: [toolCall(0, secret, '{')] }) + chat({}, 'stop') + frame('[DONE]');
  const origin = await serveSse(t, { detail: transcript });
  const proxy = await proxyFor(t, origin);
  await drain(proxy, `${chatPath}?key=${secret}&case=detail`);
  const { events: [event], streaming_requests, median_ttft_ms } = await status(proxy);
  assert.equal(streaming_requests, 1);
  assert.equal(median_ttft_ms, event.ttft_ms);
  assert.ok(event.id);
  const response = await request(proxy, `/_inferdiff/event/${encodeURIComponent(event.id)}`);
  assert.equal(response.statusCode, 200);
  const raw = await text(response);
  assertRedacted(raw, [secret, origin]);
  const { issue_markdown: markdown, ...detail } = JSON.parse(raw);
  assert.deepEqual(detail, event);
  assert.match(markdown, /D1/);
  assert.match(markdown, /P0/);
  assert.ok(markdown.includes(chatPath));
  const missing = await request(proxy, '/_inferdiff/event/unknown');
  assert.equal(missing.statusCode, 404);
  await text(missing);
});

test('clearing history rejects cross-origin requests and preserves the JSONL log', async (t) => {
  const origin = await serveSse(t, { [chatPath]: chat({ content: 'first' }) + chat({}, 'stop') + frame('[DONE]') });
  const logJsonl = await logPathFor(t);
  const proxy = await proxyFor(t, origin, { logJsonl });
  await drain(proxy, chatPath);
  const previous = await status(proxy);
  const clear = origin => request(proxy, '/_inferdiff/clear', {
    method: 'POST',
    headers: origin === undefined ? {} : { origin },
  });
  for (const foreign of ['http://other.invalid', 'null', proxy.url + '/path']) {
    const denied = await clear(foreign);
    assert.equal(denied.statusCode, 403);
    await text(denied);
  }
  assert.deepEqual(await status(proxy), previous);
  const cleared = await clear(proxy.url);
  assert.equal(cleared.statusCode, 204);
  assert.equal(await text(cleared), '');
  assert.deepEqual(await status(proxy), { ...previous, median_ttft_ms: null, events: [] });
  const eventPath = `/_inferdiff/event/${encodeURIComponent(previous.events[0].id)}`;
  const missing = await request(proxy, eventPath);
  assert.equal(missing.statusCode, 404);
  await text(missing);
  await drain(proxy, chatPath);
  assert.notEqual((await status(proxy)).events[0].id, previous.events[0].id);
  const local = await clear();
  assert.equal(local.statusCode, 204);
  await text(local);
  await proxy.close();
  const lines = (await readFile(logJsonl, 'utf8')).trimEnd().split('\n');
  assert.equal(lines.length, 2);
  assert.deepEqual(JSON.parse(lines[0]), previous.events[0]);
});

test('the proxy CLI --no-ui disables dashboard routes and keeps status available', async (t) => {
  const origin = await upstream(t, (_req, res) => res.writeHead(418).end());
  const proxy = await cliAddress(runCli(t, ['proxy', '--upstream', origin, '--port', '0', '--no-ui']));
  for (const path of ['/_inferdiff/', '/_inferdiff', '/_inferdiff/event/unknown']) {
    const response = await request(proxy, path);
    assert.equal(response.statusCode, 404);
    await text(response);
  }
  const clear = await request(proxy, '/_inferdiff/clear', { method: 'POST' });
  assert.equal(clear.statusCode, 404);
  await text(clear);
  assert.equal((await status(proxy)).requests_total, 0);
});

test('primary 503 replays the exact request once with the fallback credential and redacted reports', async (t) => {
  const primaryKey = 'opaque-primary-auth-fixture';
  const fallbackKey = 'opaque-fallback-auth-fixture';
  const payload = 'opaque-private-payload-fixture';
  const requests = [];
  const transcript = chat({ content: `${primaryKey} ${fallbackKey}` }) + chat({}, 'stop') + frame('[DONE]');
  const capture = (code, type, output) => async (req, res) => {
    requests.push({ url: req.url, method: req.method, headers: req.headers, body: await buffer(req) });
    res.writeHead(code, { 'content-type': type, 'x-inferdiff-upstream': 'untrusted-value' }).end(output);
  };
  const primary = await upstream(t, capture(503, 'text/plain', 'temporarily unavailable'));
  const fallback = await upstream(t, capture(200, 'text/event-stream', transcript));
  const secrets = [primaryKey, fallbackKey, payload, primary, fallback];
  const logJsonl = await logPathFor(t);
  const cliProcess = runCli(t, [
    'proxy', '--upstream', `${primary}/primary`, '--port', '0',
    '--fallback-url', 'env:TEST_FALLBACK_URL', '--fallback-api-key', 'env:TEST_FALLBACK_KEY', '--log-jsonl', logJsonl,
  ], {
    ...process.env,
    TEST_FALLBACK_URL: `${fallback}/backup`,
    TEST_FALLBACK_KEY: fallbackKey,
  });
  const { url, ready } = await cliAddress(cliProcess);
  const proxy = { url };
  const body = Buffer.from(JSON.stringify({ stream: true, input: payload + '初🚀' }));
  const split = body.indexOf(Buffer.from('🚀')) + 2;
  const response = await request(proxy, `${chatPath}?trace=fixture&key=${primaryKey}`, {
    method: 'POST',
    headers: { authorization: `Bearer ${primaryKey}`, 'x-api-key': primaryKey, 'content-type': 'application/json' },
    body: [body.subarray(0, split), body.subarray(split)],
  });
  assert.equal(response.statusCode, 200);
  assert.equal(response.headers['x-inferdiff-upstream'], 'fallback');
  assert.equal(await text(response), transcript);
  assert.equal(requests.length, 2);
  for (const [index, prefix, apiKey] of [[0, '/primary', primaryKey], [1, '/backup', fallbackKey]]) {
    const attempt = requests[index];
    const endpoint = new URL(attempt.url, primary);
    assert.equal(endpoint.pathname, prefix + chatPath);
    assert.equal(endpoint.searchParams.get('trace'), 'fixture');
    assert.equal(endpoint.searchParams.get('key') === apiKey, true, 'request used the wrong query credential');
    assert.equal(attempt.method, 'POST');
    assert.equal(attempt.headers.authorization === `Bearer ${apiKey}`, true, 'request used the wrong bearer credential');
    assert.equal(attempt.headers['x-api-key'] === apiKey, true, 'request used the wrong header credential');
    assert.ok(attempt.body.equals(body), 'request body changed between attempts');
  }
  const observed = await status(proxy);
  assert.equal(observed.requests_total, 1);
  assert.equal(observed.streaming_requests, 1);
  assert.equal(observed.failovers_total, 1);
  assert.equal(observed.events[0].failover_used, true);
  assert.equal(observed.events[0].status, 200);
  const html = await text(await request(proxy, '/_inferdiff/'));
  const detail = await text(await request(proxy, `/_inferdiff/event/${encodeURIComponent(observed.events[0].id)}`));
  const log = await waitForJsonl(logJsonl);
  assertRedacted([ready, cliProcess.stderr(), html, JSON.stringify(observed), detail, log].join('\n'), secrets);
  assert.deepEqual(JSON.parse(log), observed.events[0]);
});

test('a primary response during a chunked upload replays the full body to fallback', async (t) => {
  let stoppedPrimary;
  const primaryStopped = new Promise(resolve => { stoppedPrimary = resolve; });
  const primary = await upstream(t, (req, res) => {
    req.once('data', () => res.writeHead(503).end('upstream busy'));
    req.socket.once('close', () => stoppedPrimary(req.complete));
  });
  const primaryKey = 'opaque-native-primary-fixture';
  const fallbackKey = 'opaque-native-fallback-fixture';
  let fallbackRequest;
  let fallbackAttempts = 0;
  const fallback = await upstream(t, async (req, res) => {
    fallbackAttempts++;
    fallbackRequest = { method: req.method, headers: req.headers, body: await buffer(req) };
    res.end('fallback response');
  });
  const proxy = await proxyFor(t, primary, { fallbackUrl: fallback, fallbackApiKey: fallbackKey });
  const opening = Buffer.from([0, 1, 127, 128]);
  const ending = Buffer.from([129, 254, 255, 0]);
  let upload;
  const result = new Promise((resolve, reject) => {
    upload = httpRequest(proxy.url + '/v1/models', {
      method: 'DELETE',
      headers: { 'transfer-encoding': 'chunked', 'x-goog-api-key': primaryKey },
      signal: AbortSignal.timeout(5000),
    }, resolve);
    upload.once('error', reject);
    upload.write(opening);
  });

  const completedPrimary = await Promise.race([
    primaryStopped,
    result.then(() => assert.fail('the client received a response before its upload ended')),
  ]);
  assert.equal(completedPrimary, false);
  assert.equal(fallbackAttempts, 0);
  upload.end(ending);
  const response = await result;
  assert.equal(response.headers['x-inferdiff-upstream'], 'fallback');
  assert.equal(await text(response), 'fallback response');
  assert.equal(fallbackAttempts, 1);
  assert.equal(fallbackRequest.method, 'DELETE');
  assert.ok(fallbackRequest.body.equals(Buffer.concat([opening, ending])));
  assert.equal(fallbackRequest.headers['x-goog-api-key'] === fallbackKey, true, 'fallback used the wrong provider credential');
  assert.equal(Object.hasOwn(fallbackRequest.headers, 'authorization'), false);
});

test('connection refusal fails over once and keeps request auth if there is no fallback key', async (t) => {
  const primary = createServer().listen(0, '127.0.0.1');
  await once(primary, 'listening');
  const primaryUrl = `http://127.0.0.1:${primary.address().port}`;
  const closed = once(primary, 'close');
  primary.close();
  await closed;

  const key = 'opaque-refused-auth-fixture';
  let attempts = 0;
  let auth;
  const fallback = await upstream(t, (req, res) => {
    attempts++;
    auth = req.headers.authorization;
    req.resume();
    res.end('fallback response');
  });
  const proxy = await proxyFor(t, primaryUrl, { fallbackUrl: fallback });
  const response = await request(proxy, chatPath, { headers: { authorization: `Bearer ${key}` } });
  assert.equal(response.statusCode, 200);
  assert.equal(response.headers['x-inferdiff-upstream'], 'fallback');
  assert.equal(await text(response), 'fallback response');
  assert.equal(attempts, 1);
  assert.equal(auth === `Bearer ${key}`, true);
  const observed = await status(proxy);
  assert.equal(observed.failovers_total, 1);
  assert.equal(observed.events[0].failover_used, true);
  assertRedacted(JSON.stringify(observed), [key, primaryUrl, fallback]);
});

test('only configured retryable statuses fail over and a retryable fallback response is final', async (t) => {
  const primary = await upstream(t, (req, res) => {
    req.resume();
    const code = Number(new URL(req.url, 'http://primary.invalid').searchParams.get('code'));
    res.writeHead(code).end('primary response');
  });
  let attempts = 0;
  const fallback = await upstream(t, (req, res) => {
    req.resume();
    attempts++;
    res.writeHead(503).end('fallback response');
  });
  const proxy = await proxyFor(t, primary, { fallbackUrl: fallback });
  for (const code of [400, 401, 429, 500, 502, 503, 504]) {
    const retryable = [429, 502, 503, 504].includes(code);
    const response = await request(proxy, `${chatPath}?code=${code}`);
    assert.equal(response.statusCode, retryable ? 503 : code);
    assert.equal(response.headers['x-inferdiff-upstream'], retryable ? 'fallback' : 'primary');
    assert.equal(await text(response), retryable ? 'fallback response' : 'primary response');
  }
  const observed = await status(proxy);
  assert.equal(attempts, 4);
  assert.equal(observed.failovers_total, 4);
  assert.deepEqual(observed.events.map(event => event.failover_used), [false, false, true, false, true, true, true]);
});

test('the pre-response timeout fails over when the primary sends no response', async (t) => {
  const primary = await upstream(t, (req) => req.resume());
  const fallback = await upstream(t, (req, res) => {
    req.resume();
    res.end('fallback response');
  });
  const proxy = await proxyFor(t, primary, { fallbackUrl: fallback, timeoutMs: 150 });
  const response = await request(proxy, chatPath, { signal: AbortSignal.timeout(1500) });
  assert.equal(response.headers['x-inferdiff-upstream'], 'fallback');
  assert.equal(await text(response), 'fallback response');
  assert.equal((await status(proxy)).failovers_total, 1);
});

test('a streaming D1 breach after the first SSE bytes never replays to fallback', async (t) => {
  const opening = chat({ tool_calls: [toolCall(0, 'call_1', '{')] });
  const ending = chat({}, 'stop') + frame('[DONE]');
  let primaryStream;
  const primary = await upstream(t, (req, res) => {
    req.resume();
    primaryStream = res;
    res.writeHead(200, { 'content-type': 'text/event-stream' }).write(opening);
  });
  let fallbackAttempts = 0;
  const fallback = await upstream(t, (req, res) => {
    req.resume();
    fallbackAttempts++;
    res.end('unexpected fallback response');
  });
  const proxy = await proxyFor(t, primary, { fallbackUrl: fallback, timeoutMs: 150 });
  const response = await request(proxy, chatPath);
  assert.equal(response.headers['x-inferdiff-upstream'], 'primary');
  const reader = response[Symbol.asyncIterator]();
  const first = await reader.next();
  assert.equal(first.done, false);
  assert.equal(first.value.toString(), opening);
  await delay(200);
  primaryStream.end(ending);
  let remaining = '';
  for (let chunk = await reader.next(); !chunk.done; chunk = await reader.next()) remaining += chunk.value.toString();
  assert.equal(remaining, ending);
  assert.equal(fallbackAttempts, 0);
  const observed = await status(proxy);
  assert.equal(observed.failovers_total, 0);
  assert.equal(observed.p0_breaches, 1);
  assert.equal(observed.events[0].failover_used, false);
  assert.deepEqual(observed.events[0].findings, [{ id: 'D1', severity: 'P0' }]);
});

test('an upstream connection error after SSE bytes ends the stream without retrying', async (t) => {
  const opening = chat({ content: 'primary response' });
  let primaryStream;
  const primary = await upstream(t, (req, res) => {
    req.resume();
    primaryStream = res;
    res.writeHead(200, { 'content-type': 'text/event-stream' }).write(opening);
  });
  let fallbackAttempts = 0;
  const fallback = await upstream(t, (req, res) => {
    req.resume();
    fallbackAttempts++;
    res.end('unexpected fallback response');
  });
  const proxy = await proxyFor(t, primary, { fallbackUrl: fallback });
  const response = await request(proxy, chatPath);
  const reader = response[Symbol.asyncIterator]();
  const first = await reader.next();
  assert.equal(first.value.toString(), opening);
  const ended = assert.rejects(reader.next(), { code: 'ECONNRESET' });
  primaryStream.destroy();
  await ended;
  assert.equal(fallbackAttempts, 0);
  const observed = await status(proxy);
  assert.equal(observed.failovers_total, 0);
  assert.equal(observed.events[0].failover_used, false);
});

test('the fallback inspects requested usage for its own SSE dialect', async (t) => {
  const primary = await upstream(t, (req, res) => {
    req.resume();
    res.writeHead(503).end();
  });
  const fallback = await upstream(t, (req, res) => {
    req.resume();
    res.writeHead(200, { 'content-type': 'text/event-stream' })
      .end(chat({ content: 'hello' }) + chat({}, 'stop') + frame('[DONE]'));
  });
  const proxy = await proxyFor(t, `${primary}/v1/messages`, { fallbackUrl: `${fallback}${chatPath}` });
  await drain(proxy, '/', { stream: true, stream_options: { include_usage: true } });

  const { events } = await status(proxy);
  assert.equal(events[0].dialect, 'openai-chat');
  assert.deepEqual(events[0].findings, [{ id: 'D4', severity: 'P1' }]);
});
