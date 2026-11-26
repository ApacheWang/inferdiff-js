import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { createInterface } from 'node:readline';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { startProxyServer } from '../src/proxy.mjs';

const metricsPath = '/_inferdiff/metrics';
const chatPath = '/v1/chat/completions';

async function upstream(t, handler) {
  const server = createServer(handler).listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => {
    server.close(resolve);
    server.closeAllConnections();
  }));
  return `http://127.0.0.1:${server.address().port}`;
}

async function proxyFor(t, options) {
  const proxy = await startProxyServer({ port: 0, ...options });
  t.after(() => proxy.close());
  return proxy.url;
}

function request(baseUrl, path, options) {
  return fetch(baseUrl + path, { signal: AbortSignal.timeout(5000), ...options });
}

async function scrape(proxy, authorization) {
  const response = await request(proxy, metricsPath, {
    headers: authorization === undefined ? undefined : { authorization },
  });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('content-type'), 'text/plain; version=0.0.4; charset=utf-8');
  const payload = await response.text();
  assert.ok(payload.endsWith('\n'));
  return payload;
}

function sample(payload, metric, labels = '') {
  const prefix = `inferdiff_proxy_${metric}${labels} `;
  const line = payload.split('\n').find(line => line.startsWith(prefix));
  assert.ok(line, `Missing sample ${prefix.trim()}`);
  return Number(line.slice(prefix.length));
}

function chat(delta, finishReason = null) {
  const data = { object: 'chat.completion.chunk', choices: [{ index: 0, delta, finish_reason: finishReason }] };
  return `data: ${JSON.stringify(data)}\n\n`;
}

test('metrics show live SSE streams, cumulative TTFT buckets and findings without private input', async (t) => {
  const clientKey = 'client-private-metrics-key';
  const fallbackKey = 'fallback-private-metrics-key';
  const metricsToken = 'scrape-private-metrics-token';
  const model = 'private-model-identifier';
  const privatePrefix = '/private-upstream-prefix';
  let stream;
  let upstreamClosed;
  let forwardedRequests = 0;
  const primary = await upstream(t, (req, res) => {
    forwardedRequests++;
    req.resume();
    res.writeHead(503).end();
  });
  const fallback = await upstream(t, (req, res) => {
    req.resume();
    stream = res;
    upstreamClosed = once(stream, 'close');
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.flushHeaders();
  });
  const proxy = await proxyFor(t, {
    upstream: primary + privatePrefix, fallbackUrl: fallback + privatePrefix, fallbackApiKey: fallbackKey, metricsToken,
  });
  const auth = `Bearer ${metricsToken}`;
  const initial = await scrape(proxy, auth);
  assert.equal(sample(initial, 'requests_total'), 0);
  assert.equal(sample(initial, 'failovers_total'), 0);
  assert.equal(sample(initial, 'active_streams'), 0);

  const response = await request(proxy, chatPath + '?api_key=' + clientKey, {
    method: 'POST', headers: { authorization: `Bearer ${clientKey}` }, body: JSON.stringify({ model }),
  });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('x-inferdiff-upstream'), 'fallback');
  const reader = response.body.getReader();
  const content = chat({ content: `${model} ${clientKey} ${fallbackKey} ${fallback}${privatePrefix}\uFFFD` });
  stream.write(content);
  assert.match(new TextDecoder().decode((await reader.read()).value), /private-model-identifier/);

  const during = await scrape(proxy, auth);
  assert.equal(sample(during, 'requests_total'), 1);
  assert.equal(sample(during, 'failovers_total'), 1);
  assert.equal(sample(during, 'active_streams'), 1);
  const labelText = 'dialect="openai-chat",upstream="fallback"';
  assert.equal(sample(during, 'ttft_ms_count', `{${labelText}}`), 1);
  const buckets = [50, 100, 250, 500, 1000, 2500, 5000, '+Inf'];
  const observations = buckets.map(le => sample(during, 'ttft_ms_bucket', `{${labelText},le="${le}"}`));
  assert.deepEqual(observations, observations.toSorted((a, b) => a - b));
  assert.equal(observations.at(-1), 1);
  assert.ok(sample(during, 'ttft_ms_sum', `{${labelText}}`) >= 0);

  stream.end(chat({ tool_calls: [{ index: 0, id: 'call', function: { arguments: '{"unfinished":' } }] })
    + chat({}, 'stop') + 'data: [DONE]\n\n');
  while (!(await reader.read()).done) { /* Drain the stream. */ }
  const after = await scrape(proxy, auth);
  assert.equal(sample(after, 'active_streams'), 0);
  assert.equal(sample(after, 'requests_total'), 1);
  assert.equal(sample(after, 'ttft_ms_count', `{${labelText}}`), 1);
  assert.equal(sample(after, 'findings_total', `{${labelText},detector="D1",severity="P0"}`), 1);
  assert.equal(sample(after, 'findings_total', `{${labelText},detector="D2",severity="P1"}`), 1);

  const cancelled = await request(proxy, chatPath);
  const cancel = upstreamClosed;
  assert.equal(sample(await scrape(proxy, auth), 'active_streams'), 1);
  await cancelled.body.cancel();
  await cancel;
  const cleared = await request(proxy, '/_inferdiff/clear', { method: 'POST' });
  assert.equal(cleared.status, 204);
  const final = await scrape(proxy, auth);
  assert.equal(sample(final, 'active_streams'), 0);
  assert.equal(sample(final, 'requests_total'), 2);
  assert.equal(sample(final, 'failovers_total'), 2);
  assert.equal(sample(final, 'ttft_ms_count', `{${labelText}}`), 1);
  assert.equal(sample(final, 'findings_total', `{${labelText},detector="D1",severity="P0"}`), 1);
  assert.equal(forwardedRequests, 2);
  for (const payload of [initial, during, after, final]) {
    for (const secret of [clientKey, fallbackKey, metricsToken, model, privatePrefix, primary, fallback]) {
      assert.equal(payload.includes(secret), false);
    }
  }
});

test('metrics require the configured Bearer token and remain available with the UI disabled', async (t) => {
  let forwarded = 0;
  const origin = await upstream(t, (req, res) => {
    forwarded++;
    res.writeHead(418).end();
  });
  const token = 'configured-scrape-token';
  const proxy = await proxyFor(t, { upstream: origin, metricsToken: token, ui: false });
  for (const authorization of [undefined, 'Basic ' + token, 'Bearer different-scrape-token', 'Bearer x']) {
    const response = await request(proxy, metricsPath + '?token=' + token, {
      headers: authorization === undefined ? undefined : { authorization },
    });
    assert.equal(response.status, 401);
    assert.equal(response.headers.get('www-authenticate'), 'Bearer');
    assert.equal((await response.text()).includes(token), false);
  }
  assert.equal(sample(await scrape(proxy, `bearer ${token}`), 'requests_total'), 0);
  assert.equal(forwarded, 0);
  await assert.rejects(() => startProxyServer({ upstream: origin, metricsToken: 'invalid\r\nprivate-value' }),
    error => /metrics token/i.test(error.message) && !error.message.includes('private-value'));
});

test('a disabled metrics endpoint is reserved and returns 404', async (t) => {
  let forwarded = 0;
  const origin = await upstream(t, (req, res) => {
    forwarded++;
    res.writeHead(418).end();
  });
  const open = await proxyFor(t, { upstream: origin });
  assert.equal(sample(await scrape(open), 'requests_total'), 0);
  const disabled = await proxyFor(t, { upstream: origin, metrics: false, metricsToken: 'scrape-token' });
  for (const method of ['GET', 'POST']) {
    const response = await request(disabled, metricsPath, { method });
    assert.equal(response.status, 404);
    assert.equal(response.headers.get('www-authenticate'), null);
    await response.text();
  }
  const response = await request(open, metricsPath, { method: 'POST' });
  assert.equal(response.status, 404);
  await response.text();
  assert.equal(forwarded, 0);
});

async function cliProxy(t, upstreamUrl, flags, env = process.env) {
  const bin = fileURLToPath(new URL('../bin/inferdiff-js.mjs', import.meta.url));
  const child = spawn(process.execPath, [bin, 'proxy', '--upstream', upstreamUrl, '--port', '0', ...flags], {
    env, stdio: ['ignore', 'pipe', 'pipe'],
  });
  const closed = once(child, 'close');
  child.stderr.resume();
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill();
    await closed;
  });
  const lines = createInterface({ input: child.stdout });
  const [ready] = await Promise.race([
    once(lines, 'line', { signal: AbortSignal.timeout(5000) }),
    closed.then(() => ['']),
  ]);
  const url = /^inferdiff-js proxy listening on (http:\/\/127\.0\.0\.1:\d+)$/.exec(ready)?.[1];
  assert.ok(url, 'the proxy CLI must announce its address');
  return url;
}

test('proxy CLI supports --metrics-token env:NAME and --no-metrics', async (t) => {
  let forwarded = 0;
  const origin = await upstream(t, (req, res) => {
    forwarded++;
    res.writeHead(418).end();
  });
  const token = 'environment-scrape-token';
  const secured = await cliProxy(t, origin, ['--metrics-token', 'env:INFERDIFF_TEST_SCRAPE_TOKEN'], {
    ...process.env, INFERDIFF_TEST_SCRAPE_TOKEN: token,
  });
  const authError = await request(secured, metricsPath);
  assert.equal(authError.status, 401);
  assert.equal(authError.headers.get('www-authenticate'), 'Bearer');
  await authError.text();
  assert.equal(sample(await scrape(secured, 'Bearer ' + token), 'requests_total'), 0);

  const disabled = await cliProxy(t, origin, ['--no-metrics']);
  const response = await request(disabled, metricsPath);
  assert.equal(response.status, 404);
  await response.text();
  const status = await request(disabled, '/_inferdiff/status');
  assert.equal((await status.json()).requests_total, 0);
  assert.equal(forwarded, 0);
});
