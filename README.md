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

## SDK and CI / SDK 与持续集成

Install with `npm install --save-dev inferdiff-js`. Run your contract test in a server-side Node environment where the relay URL and API key are available.

使用 `npm install --save-dev inferdiff-js` 安装。在能访问网关地址和 API 密钥的服务端 Node 环境中运行测试。

**Vitest**

```ts
import { expect, test } from 'vitest';
import { doctorEndpoint } from 'inferdiff-js';
test('relay streams correctly', async () => {
  expect((await doctorEndpoint({ baseUrl: 'http://localhost:3000/v1', apiKey: process.env.OPENAI_API_KEY })).grade).toBe('A+');
});
```

**`node:test`**

```js
import test from 'node:test';
import { strictEqual } from 'node:assert';
import { doctorEndpoint } from 'inferdiff-js';
test('relay streams correctly', async () =>
  strictEqual((await doctorEndpoint({ baseUrl: 'http://localhost:3000/v1', apiKey: process.env.OPENAI_API_KEY })).grade, 'A+'));
```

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
