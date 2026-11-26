import { open } from 'node:fs/promises';
import { createServer, request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { createProxyObserver } from './proxy-observer.mjs';
import { createRedactor, InferdiffError, isCredentialName } from './redact.mjs';

const STATUS_PATH = '/_inferdiff/status';
const HISTORY_LIMIT = 100;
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

function proxyOptions(options) {
  if (!options || typeof options !== 'object' || Array.isArray(options)) {
    throw new InferdiffError('USAGE', 'Proxy options must be an object.');
  }
  const { upstream, host = '127.0.0.1', port = 8787, logJsonl } = options;
  const target = parseUrl(upstream);
  if (!target || !['http:', 'https:'].includes(target.protocol) || target.username || target.password || target.hash) {
    throw new InferdiffError('USAGE', 'Upstream must be an absolute HTTP or HTTPS URL without user credentials or a fragment.');
  }
  if (typeof host !== 'string' || !host.trim() || !Number.isInteger(port) || port < 0 || port > 65535) {
    throw new InferdiffError('USAGE', 'Proxy requires a listen host and a port from 0 to 65535.');
  }
  if (logJsonl !== undefined && (typeof logJsonl !== 'string' || !logJsonl.trim())) {
    throw new InferdiffError('USAGE', 'The JSONL log requires a file name.');
  }
  return { target, host, port, logJsonl };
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

function upstreamRequest(request, response, target, initialDialect, finish) {
  const headers = forwardHeaders(request.headers);
  delete headers.host;
  headers['accept-encoding'] = 'identity';
  const requestEncoding = request.headers['content-encoding'] ?? 'identity';
  const inspectUsage = (initialDialect === null || initialDialect === 'openai-chat')
    && requestEncoding.toLowerCase() === 'identity'
    ? usageInspector() : null;
  const send = target.protocol === 'https:' ? httpsRequest : httpRequest;
  let upstream;
  let source;
  let observer;
  let ttft = null;
  const started = performance.now();

  function record() {
    finish({
      status: response.headersSent ? response.statusCode : 499,
      dialect: observer?.dialect ?? null,
      ttft_ms: ttft,
      total_ms: Math.round(performance.now() - started),
      frame_count: observer?.frameCount ?? 0,
      findings: observer?.findings ?? [],
    });
  }

  function fail() {
    if (response.destroyed || response.writableEnded) return;
    if (response.headersSent) response.destroy();
    else sendJson(response, 502, { error: 'Could not complete the upstream request.' });
  }

  response.once('finish', record);
  response.once('close', () => {
    if (response.writableFinished) return;
    source?.destroy();
    upstream?.destroy();
    record();
  });
  response.on('error', () => upstream?.destroy());
  request.on('error', () => {
    upstream?.destroy();
    fail();
  });

  try {
    upstream = send(target, { method: request.method, headers }, (incoming) => {
      source = incoming;
      if (response.destroyed || response.writableEnded) {
        incoming.destroy();
        return;
      }
      const type = incoming.headers['content-type'] ?? '';
      const encoding = incoming.headers['content-encoding'] ?? 'identity';
      if (/^text\/event-stream(?:\s*;|\s*$)/i.test(type) && encoding.toLowerCase() === 'identity') {
        observer = createProxyObserver(initialDialect, false);
      }
      incoming.on('error', fail);
      response.writeHead(incoming.statusCode, forwardHeaders(incoming.headers));
      response.flushHeaders();
      incoming.on('data', (chunk) => {
        if (!response.write(chunk)) {
          incoming.pause();
          response.once('drain', () => incoming.resume());
        }
        if (observer) {
          const arrival = performance.now();
          observer.write(chunk);
          if (ttft === null && observer.hasToken) ttft = Math.round(arrival - started);
        }
      });
      incoming.once('end', () => {
        observer?.end(inspectUsage?.requested ?? false);
        if (ttft === null && observer?.hasToken) ttft = Math.round(performance.now() - started);
        response.end();
      });
    });
    upstream.on('error', fail);
    upstream.once('upgrade', (_incoming, socket) => {
      socket.destroy();
      fail();
    });
    if (inspectUsage) request.on('data', chunk => inspectUsage.write(chunk));
    request.pipe(upstream);
  } catch {
    upstream?.destroy();
    request.resume();
    fail();
  }
}

export async function startProxyServer(options) {
  const { target, host, port, logJsonl } = proxyOptions(options);
  let log;
  if (logJsonl !== undefined) {
    try {
      log = await open(logJsonl, 'a', 0o600);
    } catch {
      throw new InferdiffError('LOG', 'Could not open the proxy JSONL log.');
    }
  }

  const upstreamSecrets = querySecrets(target);
  const events = [];
  const counters = { requests_total: 0, p0_breaches: 0, p1_warnings: 0 };
  let pendingLog = Promise.resolve();
  let reportedLogError = false;
  const server = createServer((request, response) => {
    const incoming = request.url?.startsWith('/') ? parseUrl('http://proxy.invalid' + request.url) : null;
    if (!incoming) {
      sendJson(response, 400, { error: 'Expected an HTTP request path.' });
      return;
    }
    if (request.method === 'GET' && incoming.pathname === STATUS_PATH) {
      sendJson(response, 200, { ...counters, events });
      return;
    }
    counters.requests_total++;
    const endpoint = destination(target, incoming);
    const path = reportPath(incoming, request.headersDistinct, upstreamSecrets);
    upstreamRequest(request, response, endpoint, dialectFor(endpoint.pathname), (summary) => {
      const event = { path, ...summary };
      events.push(event);
      if (events.length > HISTORY_LIMIT) events.shift();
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
    });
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
