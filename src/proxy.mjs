import { randomUUID } from 'node:crypto';
import { open } from 'node:fs/promises';
import { createServer, request as httpRequest, validateHeaderValue } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { Readable } from 'node:stream';
import { createProxyMetrics } from './proxy-metrics.mjs';
import { createProxyObserver } from './proxy-observer.mjs';
import { dashboardCsp, dashboardHtml } from './proxy-ui.mjs';
import { createRedactor, InferdiffError, isCredentialName } from './redact.mjs';

const UI_PATH = '/_inferdiff';
const STATUS_PATH = `${UI_PATH}/status`;
const METRICS_PATH = `${UI_PATH}/metrics`;
const EVENT_PREFIX = `${UI_PATH}/event/`;
const CLEAR_PATH = `${UI_PATH}/clear`;
const HISTORY_LIMIT = 100;
const RETRYABLE_STATUSES = new Set([429, 502, 503, 504]);
const DEFAULT_TIMEOUT_MS = 120_000;
const FINDING_DESCRIPTIONS = {
  D1: 'Malformed tool arguments reported as a successful completion.',
  D2: 'Unicode replacement character (U+FFFD) in the stream.',
  D3: 'Parallel tool calls shared an index.',
  D4: 'Missing trailing Chat Completions usage when requested.',
};
const ROUTES = [
  ['/chat/completions', 'openai-chat'],
  ['/responses', 'openai-responses'],
  ['/messages', 'anthropic'],
  [':streamGenerateContent', 'gemini'],
];
const HOP_HEADERS = [
  'connection', 'keep-alive', 'proxy-connection', 'proxy-authenticate', 'proxy-authorization',
  'te', 'trailer', 'transfer-encoding', 'upgrade',
];

function parseUrl(value) {
  if (typeof value !== 'string') return null;
  try { return new URL(value); } catch { return null; }
}

function upstreamUrl(value, label) {
  const target = parseUrl(value);
  if (!target || !['http:', 'https:'].includes(target.protocol) || target.username || target.password || target.hash) {
    throw new InferdiffError('USAGE', `${label} must be an absolute HTTP or HTTPS URL without user credentials or a fragment.`);
  }
  return target;
}

function proxyOptions(options) {
  if (!options || typeof options !== 'object' || Array.isArray(options)) {
    throw new InferdiffError('USAGE', 'Proxy options must be an object.');
  }
  const {
    upstream, host = '127.0.0.1', port = 8787, logJsonl, ui = true, metrics = true, metricsToken,
    fallbackUrl, fallbackApiKey, timeoutMs = DEFAULT_TIMEOUT_MS,
  } = options;
  const target = upstreamUrl(upstream, 'Upstream');
  const fallback = fallbackUrl === undefined ? null : upstreamUrl(fallbackUrl, 'Fallback upstream');
  if (fallbackApiKey !== undefined) {
    if (!fallback) throw new InferdiffError('USAGE', 'A fallback API key requires a fallback URL.');
    try {
      if (typeof fallbackApiKey !== 'string' || !fallbackApiKey.trim() || /[\u0000-\u001f\u007f-\u009f]/.test(fallbackApiKey)) {
        throw new Error();
      }
      validateHeaderValue('authorization', fallbackApiKey);
    } catch {
      throw new InferdiffError('USAGE', 'Invalid fallback API key.');
    }
  }
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 2_147_483_647) {
    throw new InferdiffError('USAGE', 'The proxy timeout must be a positive integer in milliseconds (up to 2147483647).');
  }
  if (typeof host !== 'string' || !host.trim() || !Number.isInteger(port) || port < 0 || port > 65535) {
    throw new InferdiffError('USAGE', 'Proxy requires a listen host and a port from 0 to 65535.');
  }
  if (logJsonl !== undefined && (typeof logJsonl !== 'string' || !logJsonl.trim())) {
    throw new InferdiffError('USAGE', 'The JSONL log requires a file name.');
  }
  if (typeof ui !== 'boolean') {
    throw new InferdiffError('USAGE', 'The proxy UI option must be a boolean.');
  }
  if (typeof metrics !== 'boolean') {
    throw new InferdiffError('USAGE', 'The proxy metrics option must be a boolean.');
  }
  if (metricsToken !== undefined && (typeof metricsToken !== 'string' || !/^[A-Za-z0-9._~+\/-]+=*$/.test(metricsToken))) {
    throw new InferdiffError('USAGE', 'Invalid proxy metrics token.');
  }
  return { target, fallback, fallbackApiKey, host, port, logJsonl, ui, timeoutMs, metrics, metricsToken };
}

function forwardHeaders(source) {
  const headers = { ...source };
  const named = (source.connection ?? '').split(',').map(name => name.trim().toLowerCase());
  for (const name of [...HOP_HEADERS, ...named]) delete headers[name];
  return headers;
}

function destination(upstream, incoming) {
  const target = new URL(upstream);
  target.pathname = upstream.pathname.replace(/\/$/, '') + incoming.pathname;
  for (const name of new Set(incoming.searchParams.keys())) target.searchParams.delete(name);
  for (const [name, value] of incoming.searchParams) target.searchParams.append(name, value);
  return target;
}

function replaceAuth(headers, target, key) {
  let replaced = false;
  for (const [name, value] of Object.entries(headers)) {
    if (!isCredentialName(name)) continue;
    const scheme = name === 'authorization' ? value.trim().match(/^(\S+)\s+\S/)?.[1] : undefined;
    headers[name] = scheme ? `${scheme} ${key}` : key;
    replaced = true;
  }
  for (const name of new Set(target.searchParams.keys())) {
    if (!isCredentialName(name)) continue;
    target.searchParams.set(name, key);
    replaced = true;
  }
  if (!replaced) headers.authorization = `Bearer ${key}`;
}

function dialectFor(path) {
  const route = path.replace(/\/$/, '');
  return ROUTES.find(([suffix]) => route.endsWith(suffix))?.[1] ?? null;
}

function querySecrets(url) {
  return [...url.searchParams].filter(([name]) => isCredentialName(name)).map(([, value]) => value);
}

function reportPath(incoming, headers, upstreamSecrets) {
  const secrets = [...upstreamSecrets, ...querySecrets(incoming)];
  for (const [name, values] of Object.entries(headers)) {
    if (!isCredentialName(name)) continue;
    for (const value of values) {
      secrets.push(value);
      if (name.endsWith('authorization')) secrets.push(value.match(/^\S+\s+(.+)$/)?.[1]);
    }
  }
  // Keep standard routes useful while masking arbitrary prefixes and model identifiers.
  const path = incoming.pathname;
  const standard = /^(?:\/v\d{1,3}(?:alpha\d{0,3}|beta\d{0,3})?)?\/(?:chat\/completions|responses|messages|models)\/?$/;
  const gemini = /^(\/v\d{1,3}(?:alpha\d{0,3}|beta\d{0,3})?)?\/models\/[^/]+:streamGenerateContent\/?$/;
  const redact = createRedactor(secrets);
  if (path === '/' || standard.test(path)) return redact(path);
  if (gemini.test(path)) return redact(path.replace(gemini, '$1/models/[REDACTED]:streamGenerateContent'));
  return '/[REDACTED]';
}

// Read only the two property names and the boolean we need from the JSON body.
// JSON structural characters are ASCII, so this stays incremental across UTF-8 chunks.
function usageInspector() {
  let depth = 0;
  let previous = '';
  let quoted = false;
  let escaped = false;
  let name = null;
  let key;
  let inOptions = false;
  let includeUsage = false;
  return {
    write(chunk) {
      for (const character of chunk.toString('latin1')) {
        if (quoted) {
          if (!escaped && character === '"') {
            quoted = false;
            previous = '"';
            if (name !== null) {
              try { key = JSON.parse('"' + name + '"'); } catch { key = undefined; }
            }
          } else {
            if (name !== null) name = name.length < 96 ? name + character : null;
            escaped = character === '\\' && !escaped;
          }
          continue;
        }
        if (' \t\r\n'.includes(character)) continue;
        if (previous === ':') {
          if (depth === 1 && key === 'stream_options') {
            inOptions = character === '{';
            includeUsage = false;
          } else if (depth === 2 && inOptions && key === 'include_usage') {
            // In JSON, the only value starting with t is true.
            includeUsage = character === 't';
          }
          key = undefined;
        }
        if (character === '"') {
          quoted = true;
          name = (previous === '{' || previous === ',') && (depth === 1 || (depth === 2 && inOptions)) ? '' : null;
        } else if (character === '{' || character === '[') {
          depth++;
        } else if (character === '}' || character === ']') {
          if (depth === 2) inOptions = false;
          depth--;
        }
        previous = character;
      }
    },
    get requested() { return includeUsage; },
  };
}

function sendJson(response, status, payload) {
  response.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
  });
  response.end(JSON.stringify(payload));
}

function medianTtft(events) {
  const values = events.map(event => event.ttft_ms).filter(value => value !== null).sort((a, b) => a - b);
  const middle = Math.floor(values.length / 2);
  if (!values.length) return null;
  return values.length % 2 ? values[middle] : (values[middle - 1] + values[middle]) / 2;
}

function issueMarkdown(event) {
  const findings = event.findings.map(({ id, severity }) => `- **${id} (${severity})** ${FINDING_DESCRIPTIONS[id]}`);
  return [
    '## inferdiff-js proxy report', '',
    `- Route: \`${event.path}\``,
    `- HTTP status: ${event.status}`,
    `- SSE dialect: ${event.dialect ?? '—'}`,
    `- Upstream: ${event.failover_used ? 'fallback' : 'primary'}`,
    `- Time to first generated delta: ${event.ttft_ms === null ? '—' : `${event.ttft_ms} ms`}`,
    `- Total time: ${event.total_ms} ms`,
    `- SSE frames inspected: ${event.frame_count}`,
    '', '### Findings', '',
    ...(findings.length ? findings : ['No contract findings.']), '',
  ].join('\n');
}

function clearOriginAllowed(request) {
  const { origin, host } = request.headersDistinct;
  if (origin === undefined) return true;
  if (origin.length !== 1 || host?.length !== 1) return false;
  const local = parseUrl(`http://${host[0]}`);
  return local !== null && local.href === `${local.origin}/` && origin[0] === local.origin;
}

function upstreamRequest(request, response, { target, fallback, fallbackApiKey, timeoutMs }, onFailover, finish, metrics) {
  const headers = forwardHeaders(request.headers);
  delete headers.host;
  headers['accept-encoding'] = 'identity';
  // Preserve request framing on both attempts, including chunked bodies on methods such as DELETE.
  if (fallback && request.headers['transfer-encoding']) headers['transfer-encoding'] = request.headers['transfer-encoding'];
  const primaryDialect = dialectFor(target.pathname);
  const fallbackDialect = fallback ? dialectFor(fallback.pathname) : undefined;
  const requestEncoding = request.headers['content-encoding'] ?? 'identity';
  const inspectUsage = requestEncoding.toLowerCase() === 'identity'
    && [primaryDialect, fallbackDialect].some(dialect => dialect === null || dialect === 'openai-chat')
    ? usageInspector() : null;
  let replayChunks = fallback ? [] : null;
  let active;
  let observer;
  let streaming = false;
  let failoverUsed = false;
  let ttft = null;
  const started = performance.now();

  function observeTtft(arrival) {
    if (ttft !== null || !observer?.hasToken) return;
    ttft = Math.round(arrival - started);
    metrics?.observeTtft(ttft, observer.dialect, failoverUsed);
  }

  function record() {
    finish({
      status: response.headersSent ? response.statusCode : 499,
      dialect: observer?.dialect ?? null,
      streaming,
      failover_used: failoverUsed,
      ttft_ms: ttft,
      total_ms: Math.round(performance.now() - started),
      frame_count: observer?.frameCount ?? 0,
      findings: observer?.findings ?? [],
    });
  }

  function stopAttempt() {
    const attempt = active;
    active = undefined;
    if (!attempt) return;
    clearTimeout(attempt.timer);
    if (attempt.upstream) request.unpipe(attempt.upstream);
    attempt.payload?.destroy();
    attempt.source?.destroy();
    attempt.upstream?.destroy();
  }

  function failClient() {
    replayChunks = null;
    if (response.destroyed || response.writableEnded) return;
    if (response.headersSent) {
      response.destroy();
    } else {
      response.setHeader('x-inferdiff-upstream', failoverUsed ? 'fallback' : 'primary');
      sendJson(response, 502, { error: 'Could not complete the upstream request.' });
    }
  }

  response.once('finish', record);
  response.once('close', () => {
    if (response.writableFinished) return;
    replayChunks = null;
    stopAttempt();
    record();
  });
  response.on('error', stopAttempt);
  request.on('error', () => {
    stopAttempt();
    failClient();
  });
  if (inspectUsage || fallback) request.on('data', chunk => {
    inspectUsage?.write(chunk);
    replayChunks?.push(chunk);
  });

  function sendAttempt(endpoint, isFallback) {
    if (response.destroyed || response.writableEnded || (request.destroyed && !request.complete)) return;
    const attempt = {};
    active = attempt;
    const role = isFallback ? 'fallback' : 'primary';
    const outgoingHeaders = { ...headers };
    if (isFallback) {
      failoverUsed = true;
      onFailover();
      if (fallbackApiKey !== undefined) replaceAuth(outgoingHeaders, endpoint, fallbackApiKey);
    }

    function fail(retryable = true) {
      if (active !== attempt || response.destroyed || response.writableEnded) return;
      stopAttempt();
      if (retryable && fallback && !isFallback && !response.headersSent) {
        if (request.readableEnded) sendAttempt(fallback, true);
        else {
          request.once('end', () => sendAttempt(fallback, true));
          request.resume();
        }
      } else {
        request.resume();
        failClient();
      }
    }

    try {
      const send = endpoint.protocol === 'https:' ? httpsRequest : httpRequest;
      attempt.upstream = send(endpoint, { method: request.method, headers: outgoingHeaders }, (incoming) => {
        incoming.on('error', () => fail());
        if (active !== attempt || response.destroyed || response.writableEnded) {
          incoming.destroy();
          return;
        }
        attempt.source = incoming;
        if (fallback && !isFallback && RETRYABLE_STATUSES.has(incoming.statusCode)) {
          fail();
          return;
        }
        clearTimeout(attempt.timer);
        replayChunks = null;
        const type = incoming.headers['content-type'] ?? '';
        const encoding = incoming.headers['content-encoding'] ?? 'identity';
        streaming = /^text\/event-stream(?:\s*;|\s*$)/i.test(type);
        if (streaming) {
          metrics?.streamStarted();
          if (encoding.toLowerCase() === 'identity') {
            observer = createProxyObserver(isFallback ? fallbackDialect : primaryDialect, false);
          }
        }
        response.writeHead(incoming.statusCode, { ...forwardHeaders(incoming.headers), 'x-inferdiff-upstream': role });
        response.flushHeaders();
        incoming.on('data', (chunk) => {
          if (!response.write(chunk)) {
            incoming.pause();
            response.once('drain', () => incoming.resume());
          }
          if (observer) {
            const arrival = performance.now();
            observer.write(chunk);
            observeTtft(arrival);
          }
        });
        incoming.once('end', () => {
          observer?.end(inspectUsage?.requested ?? false);
          if (ttft === null && observer?.hasToken) observeTtft(performance.now());
          response.end();
        });
      });
      attempt.upstream.on('error', () => fail());
      attempt.upstream.once('upgrade', (_incoming, socket) => {
        socket.destroy();
        fail(false);
      });
      if (fallback) attempt.timer = setTimeout(fail, timeoutMs);
      if (isFallback) {
        attempt.payload = Readable.from(replayChunks, { objectMode: false });
        attempt.upstream.once('close', () => attempt.payload.destroy());
        attempt.payload.pipe(attempt.upstream);
      } else {
        request.pipe(attempt.upstream);
      }
    } catch {
      fail(false);
    }
  }

  sendAttempt(target, false);
}

export async function startProxyServer(options) {
  const { target, fallback, fallbackApiKey, host, port, logJsonl, ui, timeoutMs, metrics: enableMetrics, metricsToken } = proxyOptions(options);
  const metrics = enableMetrics ? createProxyMetrics(metricsToken) : undefined;
  let log;
  if (logJsonl !== undefined) {
    try {
      log = await open(logJsonl, 'a', 0o600);
    } catch {
      throw new InferdiffError('LOG', 'Could not open the proxy JSONL log.');
    }
  }

  const upstreamSecrets = [...querySecrets(target), ...(fallback ? querySecrets(fallback) : []), fallbackApiKey];
  const events = [];
  const counters = { requests_total: 0, streaming_requests: 0, p0_breaches: 0, p1_warnings: 0, failovers_total: 0 };
  let pendingLog = Promise.resolve();
  let reportedLogError = false;
  const server = createServer((request, response) => {
    const incoming = request.url?.startsWith('/') ? parseUrl('http://proxy.invalid' + request.url) : null;
    if (!incoming) {
      sendJson(response, 400, { error: 'Expected an HTTP request path.' });
      return;
    }
    if (request.method === 'GET' && incoming.pathname === STATUS_PATH) {
      sendJson(response, 200, { ...counters, median_ttft_ms: medianTtft(events), events });
      return;
    }
    const pathName = incoming.pathname;
    if (pathName === METRICS_PATH) {
      if (!metrics || request.method !== 'GET') {
        sendJson(response, 404, { error: 'Not found.' });
      } else if (!metrics.authorized(request.headersDistinct.authorization)) {
        response.setHeader('www-authenticate', 'Bearer');
        sendJson(response, 401, { error: 'Unauthorized.' });
      } else {
        response.writeHead(200, {
          'content-type': 'text/plain; version=0.0.4; charset=utf-8',
          'cache-control': 'no-store',
        }).end(metrics.render(counters));
      }
      return;
    }
    const isDashboard = pathName === UI_PATH || pathName === `${UI_PATH}/`;
    const isEvent = pathName.startsWith(EVENT_PREFIX);
    if (isDashboard || isEvent || pathName === CLEAR_PATH || pathName === STATUS_PATH) {
      if (ui && request.method === 'GET' && isDashboard) {
        response.writeHead(200, {
          'content-type': 'text/html; charset=utf-8',
          'content-security-policy': dashboardCsp,
          'cache-control': 'no-store',
        });
        response.end(dashboardHtml);
      } else if (ui && request.method === 'GET' && isEvent) {
        const event = events.find(item => item.id === pathName.slice(EVENT_PREFIX.length));
        if (event) sendJson(response, 200, { ...event, issue_markdown: issueMarkdown(event) });
        else sendJson(response, 404, { error: 'Event not found.' });
      } else if (ui && request.method === 'POST' && pathName === CLEAR_PATH) {
        if (clearOriginAllowed(request)) {
          events.length = 0;
          response.writeHead(204, { 'cache-control': 'no-store' }).end();
        } else {
          sendJson(response, 403, { error: 'Forbidden origin.' });
        }
      } else {
        sendJson(response, 404, { error: 'Not found.' });
      }
      return;
    }
    counters.requests_total++;
    const endpoint = destination(target, incoming);
    const path = reportPath(incoming, request.headersDistinct, upstreamSecrets);
    const destinations = { target: endpoint, fallback: fallback && destination(fallback, incoming), fallbackApiKey, timeoutMs };
    upstreamRequest(request, response, destinations, () => { counters.failovers_total++; }, (summary) => {
      metrics?.recordFinished(summary);
      const event = { id: randomUUID(), path, ...summary };
      events.push(event);
      if (events.length > HISTORY_LIMIT) events.shift();
      if (event.streaming) counters.streaming_requests++;
      for (const { severity } of event.findings) {
        if (severity === 'P0') counters.p0_breaches++;
        else counters.p1_warnings++;
      }
      if (log) {
        const line = JSON.stringify(event) + '\n';
        pendingLog = pendingLog.then(() => log.appendFile(line, 'utf8')).catch(() => {
          if (reportedLogError) return;
          reportedLogError = true;
          process.stderr.write('inferdiff-js: Could not write the proxy JSONL log.\n');
        });
      }
    }, metrics);
  });

  try {
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(port, host, resolve);
    });
  } catch {
    await log?.close().catch(() => {});
    throw new InferdiffError('LISTEN', 'Could not start the proxy listener.');
  }
  server.removeAllListeners('error');
  server.on('error', () => process.stderr.write('inferdiff-js: The proxy listener encountered an error.\n'));
  const address = server.address();
  const urlHost = address.family === 'IPv6' ? `[${address.address}]` : address.address;
  let closing;
  return {
    url: `http://${urlHost}:${address.port}`,
    host: address.address,
    port: address.port,
    close() {
      closing ??= new Promise((resolve, reject) => {
        server.close(async (error) => {
          try {
            await pendingLog;
            await log?.close();
            if (error) throw error;
            resolve();
          } catch {
            reject(new InferdiffError('CLOSE', 'Could not close the proxy cleanly.'));
          }
        });
      });
      return closing;
    },
  };
}
