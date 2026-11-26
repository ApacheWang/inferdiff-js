# inferdiff-js

[![CI](https://github.com/ApacheWang/inferdiff-js/actions/workflows/ci.yml/badge.svg)](https://github.com/ApacheWang/inferdiff-js/actions/workflows/ci.yml)

Check whether a streaming LLM endpoint delivers the contract your application expects. `inferdiff-js` tests OpenAI-compatible Chat Completions and Responses, Anthropic Messages, and Gemini `streamGenerateContent` over SSE. It runs on Node.js 20+ with zero runtime dependencies and ships TypeScript declarations.

检查流式 LLM 接口是否符合应用所依赖的协议约定。`inferdiff-js` 支持通过 SSE 测试 OpenAI 兼容的 Chat Completions 和 Responses、Anthropic Messages，以及 Gemini `streamGenerateContent`。需要 Node.js 20+，无运行时依赖，内置 TypeScript 类型声明。

## CLI / 命令行

Run a probe against your relay. Use the URL before the API route, with its version prefix if it has one.

将网关的基础 URL 传给 `doctor`，可保留 `/v1` 等版本前缀。

```sh
npx inferdiff-js doctor http://localhost:3000/v1 --model gpt-4o-mini --profile full --out-md report.md --out-junit report.xml
npx inferdiff-js doctor http://localhost:3000/v1 --only C2,C8 --strict --json
npx inferdiff-js doctor https://api.anthropic.com --protocol anthropic --only C9 --json
npx inferdiff-js doctor https://generativelanguage.googleapis.com --protocol gemini --only C10 --json
npx inferdiff-js compare --a-url http://localhost:3000/v1 --b-url http://localhost:3001/v1 --json
```

The CLI reads `INFERDIFF_API_KEY`, then the selected provider's `OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, or `GEMINI_API_KEY` (`GOOGLE_API_KEY` also works for Gemini). To use another variable, pass `--api-key '$MY_RELAY_KEY'`. For `compare`, set `INFERDIFF_A_API_KEY` and `INFERDIFF_B_API_KEY` if each relay needs its own key. `compare` uses the OpenAI protocol.

CLI 优先从 `INFERDIFF_API_KEY` 读取密钥，其次读取对应服务商的环境变量。Gemini 也支持 `GOOGLE_API_KEY`。使用其他变量时，可以传入 `--api-key '$MY_RELAY_KEY'`。对比两个 OpenAI 兼容网关时，可以分别设置 `INFERDIFF_A_API_KEY` 和 `INFERDIFF_B_API_KEY`。

Reports redact supplied credentials and recognized key or authorization fields. Gemini requests send credentials via the `x-goog-api-key` header.

报告会对传入的密钥和可识别的凭据字段进行脱敏。Gemini 请求通过 `x-goog-api-key` 请求头传递密钥。

`doctor` defaults to the `quick` profile. For OpenAI-compatible endpoints, `relay` adds `C2` and `C8`. The `full` profile runs the same checks as `relay` with a larger output budget for the timing probe (`C7`). Anthropic and Gemini run their own checks in each profile. The default models are `gpt-4o-mini`, `claude-haiku-4-5`, and `gemini-2.5-flash` for OpenAI, Anthropic, and Gemini. Select other models with `--model`. Use `--only C2,C8` to select checks directly, or `--no-color` for plain terminal output.

`doctor` 默认使用 `quick`。对于 OpenAI 兼容接口，`relay` 会增加 `C2` 和 `C8`，`full` 还会提高时序探测（`C7`）的输出上限。Anthropic 和 Gemini 在各配置下都运行各自的检查项。可以用 `--model` 指定模型，用 `--only C2,C8` 直接选择检查项，或用 `--no-color` 输出无颜色的终端报告。

| Exit | Meaning / 含义 |
| --- | --- |
| `0` | No P0 breach / 无 P0 违约 |
| `1` | Invalid arguments, connection failure, or report write failure / 参数、连接或报告写入错误 |
| `2` | P0 contract breach / P0 协议违约 |
| `3` | P1 warning with `doctor --strict` / 严格模式下的 P1 警告 |

### Offline status badge / 离线状态徽章

```sh
npx inferdiff-js doctor http://localhost:3000/v1 --json > summary.json
npx inferdiff-js badge summary.json --out badge.svg --label 'Relay checks'
cat summary.json | npx inferdiff-js badge -
```

`badge` accepts doctor, audit, and comparison reports, or a JSON object with check counts such as `{"pass":8,"warn":1}`. It writes a self-contained SVG under 3 KiB to stdout or `--out`. The badge shows `PASS`, `WARN`, `P0 BREACH`, or `ERROR`. A rendered badge exits with code `0` regardless of status. Invalid JSON and file errors exit with code `1`.

`badge` 接受诊断、审计和对比报告，也接受 `{"pass":8,"warn":1}` 这样的检查计数。它将小于 3 KiB 的独立 SVG 写入标准输出或 `--out` 指定的文件。成功生成徽章时退出码为 `0`，JSON 无效或读写失败时为 `1`。

Use `renderBadgeSvg(summary, { label: 'Relay checks' })` for the same output in Node. Use a short public label. Labels that resemble credentials or URLs fall back to `inferdiff`.

在 Node 中可用 `renderBadgeSvg(summary, { label: 'Relay checks' })` 生成同样的 SVG。请使用简短的公开标签，疑似凭据或网址的标签会改用默认值 `inferdiff`。

## Live SSE proxy / 实时 SSE 代理

Start the proxy, then point your SDK at `http://127.0.0.1:8787/v1` and keep its usual API key configuration. The proxy forwards the credentials to the configured upstream.

启动代理后，将 SDK 的基础 URL 改为 `http://127.0.0.1:8787/v1`，保留原有的 API 密钥配置。代理会将凭据转发给指定的上游服务。

```sh
npx inferdiff-js proxy --upstream https://api.openai.com --log-jsonl events.jsonl
curl http://127.0.0.1:8787/_inferdiff/status
```

- Set `baseURL` on the OpenAI JS SDK client or use `OPENAI_BASE_URL`. [OpenAI JS SDK configuration](https://github.com/openai/openai-node/blob/main/docs/configuration.md)
- Set `baseURL` in Vercel AI SDK's `createOpenAI({ baseURL })`. [Vercel AI SDK OpenAI provider](https://ai-sdk.dev/providers/ai-sdk-providers/openai)
- Set `configuration.baseURL` in LangChain.js `ChatOpenAI`. [LangChain.js reference](https://reference.langchain.com/javascript/langchain-openai/ChatOpenAI)

The proxy defaults to `127.0.0.1:8787` and accepts `--host` and `--port` overrides. For another provider or relay, change `--upstream` and use the corresponding API path in your SDK. The proxy appends the incoming path to any upstream path prefix. Node apps can also call `startProxyServer({ upstream, port })` and use the returned `url` and `close()`.

代理默认监听 `127.0.0.1:8787`，可用 `--host` 和 `--port` 修改。切换服务商或网关时，修改 `--upstream`，并在 SDK 中使用相应的 API 路径。代理会将请求路径拼接到上游路径前缀。Node 应用也可调用 `startProxyServer({ upstream, port })`，使用返回的 `url` 和 `close()`。

The proxy forwards SSE chunks as they arrive. `/_inferdiff/status` shows aggregate counters and the last 100 request summaries, including the redacted route, HTTP status, dialect, time to first generated delta, total time, frame count, and findings. `--log-jsonl` optionally appends a summary when each request ends. Summaries exclude credentials, query strings, and stream payloads.

代理收到 SSE 数据块后立即转发。`/_inferdiff/status` 提供汇总计数和最近 100 条请求摘要，包含脱敏路由、HTTP 状态、协议类型、首个生成片段延迟、总耗时、帧数和异常项。可用 `--log-jsonl` 在每次请求结束后将摘要追加到文件。摘要中不含凭据、查询字符串或流式响应内容。

The proxy requests uncompressed upstream SSE for inspection and passes through any encoded response unchanged. Inspection caps each frame and the accumulated tool arguments at 512 Ki UTF-16 code units each, with up to 128 tracked tool calls per request.

代理向上游请求未压缩的 SSE 以便检查。若上游仍返回经过编码的响应，代理会原样转发。检查时，单帧和累计工具参数各以 512 Ki 个 UTF-16 代码单元为上限，每个请求最多跟踪 128 次工具调用。

| Finding | What it detects / 检测内容 |
| --- | --- |
| `D1` · P0 | Malformed tool arguments reported as a successful completion / 工具参数损坏却报告正常完成 |
| `D2` · P1 | Unicode replacement character (`U+FFFD`) / Unicode 替换字符（`U+FFFD`） |
| `D3` · P1 | Parallel tool calls sharing an index / 并行工具调用索引冲突 |
| `D4` · P1 | Missing trailing Chat Completions usage when `stream_options.include_usage` is `true` / Chat Completions 请求了流末用量，但上游未返回用量块 |

### Local dashboard / 本地仪表板

Open `/_inferdiff/` or `/_inferdiff` on the proxy to see live request counts, findings, and failovers. Median time to first token (TTFT) uses the measurements in the most recent 100 summaries. The dashboard uses built-in assets and works without a CDN. Switch between English and 中文, turn auto-refresh on or off, or filter for P0 breaches and failovers. Select an event to inspect its D1–D4 findings and copy redacted issue Markdown.

在代理上打开 `/_inferdiff/` 或 `/_inferdiff`，即可查看实时请求数、检测结果和故障切换次数。首个 token 延迟（TTFT）的中位数根据最近 100 条摘要中有记录的数值计算。仪表板使用内置资源，无需 CDN。可切换中英文、开启或关闭自动刷新，并筛选 P0 违约或故障切换事件。选择事件即可查看 D1–D4 检测结果并复制脱敏的 Markdown 问题报告。

Use `GET /_inferdiff/event/<id>` for redacted details and `issue_markdown`, or `POST /_inferdiff/clear` to erase the in-memory history. Clearing keeps aggregate counters and existing JSONL entries. Cross-origin clear requests receive HTTP 403. Pass `--no-ui` or `ui: false` to disable the dashboard and its event endpoints. `/_inferdiff/status` remains available.

通过 `GET /_inferdiff/event/<id>` 获取脱敏详情和 `issue_markdown`，或通过 `POST /_inferdiff/clear` 清空内存中的历史记录。清空操作保留汇总计数和已有的 JSONL 条目。跨源清空请求返回 HTTP 403。传入 `--no-ui` 或 `ui: false` 可关闭仪表板及其事件接口，`/_inferdiff/status` 仍可使用。

### Upstream failover / 上游故障切换

```sh
npx inferdiff-js proxy --upstream https://api.openai.com \
  --fallback-url env:INFERDIFF_FALLBACK_URL --fallback-api-key env:INFERDIFF_FALLBACK_KEY
```

With `--fallback-url` enabled, the proxy retains the request body in memory for one replay. It retries on a connection error, a timeout before response headers, or HTTP 429, 502, 503, or 504, provided it has sent no response bytes to the client. Each upstream attempt has a 120-second pre-response timeout by default. Once a stream starts, all arriving SSE bytes are forwarded immediately. Findings such as D1 are recorded without replaying the request.

启用 `--fallback-url` 后，代理会在内存中保留请求体，以便重放一次。在尚未向客户端发送响应字节的情况下，遇到连接错误、收到响应头前超时，或上游返回 HTTP 429、502、503、504 时，代理会尝试备用上游。每次尝试默认等待响应头最多 120 秒。流开始后，SSE 字节到达即转发。D1 等检测结果仅记录，不触发重放。

Both flags accept a literal value or `env:NAME`. With `--fallback-api-key` set, the fallback request uses that key in its existing credential headers or query parameters, with Bearer auth as the default. Without a fallback key, the proxy forwards the client's credentials as usual. With Node, use `startProxyServer({ upstream, fallbackUrl, fallbackApiKey, timeoutMs })` to supply the URL and raw key and optionally override the timeout.

两个参数都接受字面值或 `env:NAME`。指定 `--fallback-api-key` 后，备用请求会在原有的凭据请求头或查询参数中使用该密钥，默认采用 Bearer 认证。省略该参数时，代理照常转发客户端凭据。Node 应用可调用 `startProxyServer({ upstream, fallbackUrl, fallbackApiKey, timeoutMs })`，传入网址和原始密钥，并按需调整超时时间。

`X-Inferdiff-Upstream` identifies the selected upstream as `primary` or `fallback`. Status reports `failovers_total`, and each event records `failover_used`. The dashboard, event reports, JSONL logs, and proxy diagnostics omit upstream URLs and credentials.

`X-Inferdiff-Upstream` 用 `primary` 或 `fallback` 标明所选上游。状态接口提供 `failovers_total`，每条事件都会记录 `failover_used`。仪表板、事件报告、JSONL 日志和代理诊断信息均不包含上游网址或凭据。

### Prometheus metrics / Prometheus 指标

`GET /_inferdiff/metrics` is available by default, including with `--no-ui`. It serves `text/plain; version=0.0.4; charset=utf-8`. Use `--no-metrics` or `metrics: false` to return HTTP 404. [Prometheus text exposition format](https://prometheus.io/docs/instrumenting/exposition_formats/)

`GET /_inferdiff/metrics` 默认开启，关闭仪表板后仍可访问。传入 `--no-metrics` 或 `metrics: false` 后，此路由返回 HTTP 404。

```sh
npx inferdiff-js proxy --upstream https://api.openai.com --metrics-token env:INFERDIFF_METRICS_TOKEN
curl -H "Authorization: Bearer $INFERDIFF_METRICS_TOKEN" http://127.0.0.1:8787/_inferdiff/metrics
```

Set `--metrics-token` to a literal Bearer token or an `env:NAME` reference. With the SDK, pass the resolved token as `metricsToken` to `startProxyServer`. Missing or invalid authorization receives HTTP 401 with `WWW-Authenticate: Bearer`.

`--metrics-token` 接受 Bearer 令牌或 `env:NAME` 环境变量引用。使用 SDK 时，将令牌传给 `startProxyServer` 的 `metricsToken`。缺少令牌或认证失败时，接口返回 HTTP 401 和 `WWW-Authenticate: Bearer`。

| Metric | Measures / 含义 |
| --- | --- |
| `inferdiff_proxy_requests_total` | Proxied requests received / 收到的代理请求数 |
| `inferdiff_proxy_failovers_total` | Fallback attempts started / 发起的备用上游请求数 |
| `inferdiff_proxy_active_streams` | SSE responses currently open / 当前打开的 SSE 响应数 |
| `inferdiff_proxy_findings_total` | Findings recorded when SSE responses finish or close / SSE 响应结束或关闭时记录的异常数 |
| `inferdiff_proxy_ttft_ms` | Time from request arrival to the first generated delta, in milliseconds / 从请求到达到首个生成片段的毫秒数 |

TTFT buckets are cumulative at 50, 100, 250, 500, 1,000, 2,500, 5,000, and `+Inf` milliseconds. TTFT and findings use fixed dialect names and `primary` or `fallback` upstream labels. Findings add detector ID (`D1`–`D4`) and severity (`P0` or `P1`). Series contain no request credentials, model names, or upstream addresses. Clearing the dashboard history preserves the metrics.

TTFT 采用累积桶，边界单位为毫秒。TTFT 和异常指标仅使用预定义的协议名及 `primary`、`fallback` 标签，异常指标还带有检测项和严重程度。指标不包含请求凭据、模型名或上游地址，清除仪表板历史记录也不会重置指标。

## SDK and CI / SDK 与持续集成

Install with `npm install --save-dev inferdiff-js`. Run your contract test in a server-side Node environment where the relay URL and API key are available.

使用 `npm install --save-dev inferdiff-js` 安装。在能访问网关地址和 API 密钥的服务端 Node 环境中运行测试。

The assertion helpers work with `node:test`, Vitest, and Jest in an ESM test suite. Call `assertSseHonest` directly for a capture and `await assertEndpointHonest` for a live endpoint.

在 ESM 测试中，这两个断言函数可用于 `node:test`、Vitest 和 Jest。对于 SSE 记录，直接调用 `assertSseHonest`；对于在线端点，等待 `assertEndpointHonest` 完成。

**Vitest or Jest / Vitest 或 Jest**

```ts
import { test } from 'vitest'; // In Jest, import test from '@jest/globals'.
import { assertEndpointHonest } from 'inferdiff-js';

test('relay streams correctly', async () => {
  await assertEndpointHonest('http://localhost:3000/v1', {
    apiKey: process.env.OPENAI_API_KEY,
    minGrade: 'A+',
  });
});
```

**`node:test`**

```js
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { assertSseHonest } from 'inferdiff-js';

test('capture includes trailing usage', () => {
  const capture = readFileSync(new URL('./capture.sse', import.meta.url), 'utf8');
  assertSseHonest(capture, { dialect: 'openai-chat', expectUsage: true });
});
```

Both assertions throw `InferdiffAssertionError` for a P0 breach or P1 warning by default. Set `allowWarnings: true` to permit P1 warnings. `assertEndpointHonest` also enforces `minGrade` (default `A`), even when warnings are allowed. You can pass `model`, `profile`, `protocol`, and `timeoutMs` to configure the live probes. The offline helper auto-detects the dialect unless you supply `openai-chat`, `openai-responses`, `anthropic`, or `gemini`.

默认情况下，遇到 P0 违约或 P1 警告时，两个断言都会抛出 `InferdiffAssertionError`。可设置 `allowWarnings: true` 放行 P1 警告。在线断言始终检查 `minGrade`，默认最低等级为 `A`。离线断言默认自动识别 SSE 协议，也可通过 `dialect` 指定。

Successful assertions return the checked report. On failure, `error.findings` contains the failed and warning checks, and `error.report` contains the redacted report when available. Assertion reports omit provider identities and endpoint URLs.

断言成功时返回检查报告。失败时，`error.findings` 包含失败项和警告项，`error.report` 包含可用的脱敏报告。断言报告不包含上游返回的身份信息或端点网址。

Use `auditSseText(rawSse, { protocol, checks })` to verify an SSE capture without calling an endpoint. Set `expectTruncation: true` for a request designed to hit its token limit, or `expectUsage: true` for a Chat Completions request with `stream_options.include_usage`. Use `compareEndpoints(targetA, targetB)` for contract, model, fingerprint, and TTFT comparisons. Both `toMarkdown(report)` and `toJUnitXml(report)` accept doctor, audit, and comparison reports.

用 `auditSseText(rawSse, { protocol, checks })` 离线检查 SSE 记录。若请求设计为触及输出 token 上限，传入 `expectTruncation: true`。若 Chat Completions 请求启用了 `stream_options.include_usage`，传入 `expectUsage: true`。用 `compareEndpoints(targetA, targetB)` 比较协议结果、模型、指纹和首 token 延迟。诊断、离线审计和对比报告均可通过 `toMarkdown(report)` 或 `toJUnitXml(report)` 导出。

## Checks / 检查项

| ID | Contract / 协议约定 |
| --- | --- |
| `C1` | Tool-call token budget in Chat Completions and Responses / Chat Completions 和 Responses 的工具调用截断 |
| `C2` | Reasoning uses the output budget while the visible reply stays empty / 推理消耗输出预算但可见回复为空 |
| `C4` | Trailing usage chunk and token accounting / 尾部用量块与 token 统计 |
| `C5` | Opening assistant role and contiguous parallel tool indices / 开头的 assistant 角色与连续的并行工具索引 |
| `C6` | CJK text and four-byte emoji survive streaming UTF-8 decoding / 流式 UTF-8 解码保留中日韩文字与四字节表情 |
| `C7` | Time to first token and burst delivery / 首 token 延迟与集中发送 |
| `C8` | Model identity and fingerprint drift across identical seeded requests / 相同种子的同一请求之间的模型身份与指纹漂移 |
| `C9` | Anthropic message lifecycle and token-limit stop reason / Anthropic 消息生命周期与截断原因 |
| `C10` | Gemini token-limit finish reason and usage metadata / Gemini 截断原因与用量元数据 |

`C2` treats an empty reply reported as `stop` as a P0 breach and accepts a `length` cutoff supported by reasoning or token usage. `C8` reports a model swap as a P0 breach and fingerprint-only drift as a P1 warning. `C8` requires two live requests and skips on a single offline capture.

`C2` 将空回复却报告 `stop` 视为 P0 违约，并接受有推理内容或 token 用量支持的 `length` 截断。`C8` 将模型切换判为 P0 违约，将仅有指纹的漂移判为 P1 警告。`C8` 需要两次在线请求，审计单个离线记录时会跳过。

## Local tests / 本地测试

Run `node --test` from the checkout. To check the TypeScript declarations, run `npx --yes -p typescript tsc --noEmit`.

在项目目录中运行 `node --test`。运行 `npx --yes -p typescript tsc --noEmit` 检查 TypeScript 类型声明。
