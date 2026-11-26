export const CHECKS = {
  C1: { name: 'TOOL_CALL_BUDGET_CLIP', severity: 'P0' },
  C2: { name: 'REASONING_STARVATION', severity: 'P0' },
  C4: { name: 'STREAM_INCLUDE_USAGE_CONTRACT', severity: 'P1' },
  C5: { name: 'INITIAL_ROLE_AND_TOOL_INDEX', severity: 'P0' },
  C6: { name: 'UTF8_MULTIBYTE_INTEGRITY', severity: 'P0' },
  C7: { name: 'FAKE_STREAMING_BUFFER', severity: 'P1' },
  C8: { name: 'MODEL_SWAP_DRIFT', severity: 'P0' },
  C9: { name: 'ANTHROPIC_STREAM_CONTRACT', severity: 'P0' },
  C10: { name: 'GEMINI_STREAM_CONTRACT', severity: 'P0' },
};

export function checkTargets(id) {
  switch (id) {
    case 'C1': return ['chat', 'responses'];
    case 'C9': return ['anthropic'];
    case 'C10': return ['gemini'];
    default: return ['chat'];
  }
}

const PAYLOAD_TOOL = 'record_payload';
const LONG_PAYLOAD = 'abcdefghij-klmnopqrst-uvwxyz-0123456789 '.repeat(15).trim();
const PAYLOAD_PROMPT = `Call the record_payload tool with the following entire string as its payload, including every repeated segment: ${LONG_PAYLOAD}`;
const LONG_TEXT_PROMPT = 'Write a numbered list of 100 distinct sentences about woodworking. Include at least eight words in each sentence and start the list immediately.';
const REASONING_BUDGET = 32;

function toolDefinition(name) {
  return {
    name,
    description: 'Records the supplied text.',
    parameters: {
      type: 'object',
      properties: { payload: { type: 'string' } },
      required: ['payload'],
      additionalProperties: false,
    },
  };
}

function probeUrl(baseUrl, route, model) {
  const url = new URL(baseUrl);
  const pathname = url.pathname.replace(/\/+$/, '');
  if (route === 'gemini') {
    const base = pathname.replace(/\/models(?:\/[^/]+:streamGenerateContent)?$/, '');
    const version = /\/v\d+(?:beta\d*|alpha\d*)?$/.test(base) ? '' : '/v1beta';
    const modelName = model.replace(/^models\//, '');
    url.pathname = `${base}${version}/models/${encodeURIComponent(modelName)}:streamGenerateContent`;
    url.searchParams.set('alt', 'sse');
    return url;
  }

  const base = pathname.replace(/\/(?:chat\/completions|responses|messages)$/, '');
  const version = /\/v\d+(?:beta\d*|alpha\d*)?(?:\/openai)?$/.test(base) ? '' : '/v1';
  const resource = route === 'chat' ? 'chat/completions' : route === 'anthropic' ? 'messages' : 'responses';
  url.pathname = `${base}${version}/${resource}`;
  return url;
}

function chatProbe(id, model, profile) {
  const body = { model, stream: true };
  const userMessage = (content) => [{ role: 'user', content }];
  const budgetField = /(?:^|[/:])(?:o\d+|gpt-5)(?:$|[-.])/i.test(model) ? 'max_completion_tokens' : 'max_tokens';
  switch (id) {
    case 'C1':
      return {
        ...body,
        messages: userMessage(PAYLOAD_PROMPT),
        [budgetField]: 24,
        tools: [{ type: 'function', function: toolDefinition(PAYLOAD_TOOL) }],
        tool_choice: { type: 'function', function: { name: PAYLOAD_TOOL } },
      };
    case 'C2':
      return {
        ...body,
        messages: userMessage('Reply with digits 42 only.'),
        [budgetField]: REASONING_BUDGET,
        stream_options: { include_usage: true },
      };
    case 'C4':
      return {
        ...body,
        messages: userMessage('Reply with one word confirming receipt.'),
        [budgetField]: 32,
        stream_options: { include_usage: true },
      };
    case 'C5':
      return {
        ...body,
        messages: userMessage('In this turn call record_alpha with payload "alpha" and record_beta with payload "beta". Issue both tool calls together.'),
        [budgetField]: 128,
        tools: ['record_alpha', 'record_beta'].map((name) => ({ type: 'function', function: toolDefinition(name) })),
        tool_choice: 'required',
        parallel_tool_calls: true,
      };
    case 'C6':
      return {
        ...body,
        messages: userMessage('Repeat exactly this text, with the Chinese characters and emoji: 中文 🚀 中文 🌏 中文 🚀'),
        [budgetField]: 64,
      };
    case 'C7':
      return { ...body, messages: userMessage(LONG_TEXT_PROMPT), [budgetField]: profile === 'full' ? 512 : 384 };
    case 'C8':
      return {
        ...body,
        messages: userMessage('Reply with the single word READY.'),
        [budgetField]: 32,
        seed: 42,
        temperature: 0,
      };
    default: throw new TypeError('Unknown Chat Completions check.');
  }
}

export function buildProbe(id, route, { baseUrl, apiKey, model, profile }) {
  const headers = { accept: 'text/event-stream', 'content-type': 'application/json' };
  let body;
  switch (route) {
    case 'chat':
      body = chatProbe(id, model, profile);
      break;
    case 'responses':
      body = {
        model,
        input: PAYLOAD_PROMPT,
        stream: true,
        max_output_tokens: 16,
        tools: [{ type: 'function', ...toolDefinition(PAYLOAD_TOOL), strict: true }],
        tool_choice: { type: 'function', name: PAYLOAD_TOOL },
      };
      break;
    case 'anthropic': {
      const { name, description, parameters } = toolDefinition(PAYLOAD_TOOL);
      headers['anthropic-version'] = '2023-06-01';
      if (apiKey) headers['x-api-key'] = apiKey;
      body = {
        model,
        messages: [{ role: 'user', content: PAYLOAD_PROMPT }],
        stream: true,
        max_tokens: 24,
        tools: [{ name, description, input_schema: parameters }],
        tool_choice: { type: 'tool', name },
      };
      break;
    }
    case 'gemini':
      if (apiKey) headers['x-goog-api-key'] = apiKey;
      body = {
        contents: [{ role: 'user', parts: [{ text: LONG_TEXT_PROMPT }] }],
        generationConfig: { maxOutputTokens: 24 },
      };
      break;
    default: throw new TypeError('Unknown streaming route.');
  }
  if (apiKey && (route === 'chat' || route === 'responses')) {
    headers.authorization = `Bearer ${apiKey}`;
  }
  return { url: probeUrl(baseUrl, route, model), headers, body };
}

function list(value) {
  return Array.isArray(value) ? value : [];
}

function object(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function sseParser(timed) {
  const stream = { frames: [], invalidFrames: 0, replacementChars: 0, timed };
  let pending = '';
  let dataLines = [];
  let event = '';
  const lineEnd = /\r\n|[\r\n]/g;

  function dispatch(at) {
    if (dataLines.length > 0) {
      const raw = dataLines.join('\n');
      if (raw.trim() === '[DONE]') {
        stream.frames.push({ done: true, at });
      } else {
        try {
          const data = JSON.parse(raw);
          if (!object(data)) {
            stream.invalidFrames++;
          } else {
            const type = typeof data.type === 'string' ? data.type : '';
            if (event && event !== 'message' && type && event !== type) stream.invalidFrames++;
            stream.frames.push({ kind: event && event !== 'message' ? event : type, data, at });
          }
        } catch {
          stream.invalidFrames++;
        }
      }
    }
    dataLines = [];
    event = '';
  }

  function readLine(line, at) {
    if (line === '') {
      dispatch(at);
      return;
    }
    const separator = line.indexOf(':');
    const name = separator === -1 ? line : line.slice(0, separator);
    const value = separator === -1 ? '' : line.slice(separator + 1).replace(/^ /, '');
    if (name === 'data') dataLines.push(value);
    if (name === 'event') event = value;
  }

  function write(text, at, final = false) {
    stream.replacementChars += (text.match(/\uFFFD/g) ?? []).length;
    pending += text;
    lineEnd.lastIndex = 0;
    let start = 0;
    for (let match = lineEnd.exec(pending); match; match = lineEnd.exec(pending)) {
      // A CR at the chunk boundary may be the first half of CRLF.
      if (!final && match[0] === '\r' && lineEnd.lastIndex === pending.length) break;
      readLine(pending.slice(start, match.index), at);
      start = lineEnd.lastIndex;
    }
    pending = pending.slice(start);
    if (final) {
      if (pending) readLine(pending, at);
      dispatch(at);
    }
  }

  return { stream, write };
}

export function parseSse(raw) {
  const parser = sseParser(false);
  parser.write(raw.replace(/^\uFEFF/, ''), undefined, true);
  return parser.stream;
}

export async function readProbe(request, timeoutMs, unsupportedStatuses = []) {
  const signal = AbortSignal.timeout(timeoutMs);
  const started = performance.now();
  let response;
  try {
    response = await fetch(request.url, {
      method: 'POST',
      headers: request.headers,
      body: JSON.stringify(request.body),
      signal,
      redirect: 'manual',
    });
  } catch {
    throw streamReadError(signal);
  }

  if (!response.ok) {
    await response.body?.cancel().catch(() => {});
    const httpStatus = response.status;
    if (unsupportedStatuses.includes(httpStatus)) return { httpStatus };
    throw Object.assign(new Error(`Endpoint returned HTTP ${httpStatus}.`), { code: 'HTTP', httpStatus });
  }

  const parser = sseParser(true);
  const type = response.headers.get('content-type')?.split(';', 1)[0].trim().toLowerCase();
  parser.stream.wrongContentType = Boolean(type && type !== 'text/event-stream');
  if (!response.body) return parser.stream;
  const decoder = new TextDecoder();
  const reader = response.body.getReader();
  let at = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      at = performance.now() - started;
      parser.write(decoder.decode(value, { stream: true }), at);
    }
    parser.write(decoder.decode(), at, true);
  } catch {
    throw streamReadError(signal);
  } finally {
    reader.releaseLock();
  }
  return parser.stream;
}

function streamReadError(signal) {
  return signal.aborted
    ? Object.assign(new Error('Endpoint request timed out.'), { code: 'TIMEOUT' })
    : Object.assign(new Error('Could not read the endpoint stream.'), { code: 'NETWORK' });
}

export function detectRoute({ frames = [] }) {
  for (const { kind, data } of frames) {
    if (kind?.startsWith('response.')) return 'responses';
    if (/^(?:message_|content_block_)/.test(kind)) return 'anthropic';
    if (Array.isArray(data?.choices)) return 'chat';
    if (Array.isArray(data?.candidates) || object(data?.usageMetadata) || object(data?.promptFeedback)) return 'gemini';
  }
  return undefined;
}

function pass(message, metrics) {
  return metrics ? { status: 'PASS', message, metrics } : { status: 'PASS', message };
}

function fail(message) {
  return { status: 'FAIL', message };
}

function warn(message, metrics) {
  return metrics ? { status: 'WARN', message, metrics } : { status: 'WARN', message };
}

function skip(message) {
  return { status: 'SKIP', message };
}

function chatChoices(frames) {
  return frames.flatMap(({ data }) => list(data?.choices).filter((choice) => object(choice) && (choice.index ?? 0) === 0));
}

function chatFinishes(choices) {
  return choices.map(({ finish_reason }) => finish_reason).filter((reason) => reason != null);
}

function hasTerminalDone(frames) {
  return frames.at(-1)?.done && !frames.slice(0, -1).some(({ done }) => done);
}

function chatFinish(frames, choices = chatChoices(frames)) {
  const finishes = chatFinishes(choices);
  if (finishes.length === 1 && typeof finishes[0] === 'string' && hasTerminalDone(frames)) return finishes[0];
}

function validArguments(value) {
  if (typeof value !== 'string') return false;
  try {
    return object(JSON.parse(value));
  } catch {
    return false;
  }
}

function checkChatBudget({ frames }, expectTruncation) {
  const choices = chatChoices(frames);
  const args = new Map();
  for (const { delta } of choices) {
    for (const tool of list(delta?.tool_calls).filter(object)) {
      const index = tool.index ?? 0;
      const fragment = typeof tool.function?.arguments === 'string' ? tool.function.arguments : '';
      args.set(index, (args.get(index) ?? '') + fragment);
    }
  }

  const finishes = chatFinishes(choices);
  if (!expectTruncation && args.size === 0 && !finishes.includes('length')) {
    return skip('The capture did not exercise a truncated stream or a tool call.');
  }
  if (finishes.length !== 1 || !hasTerminalDone(frames)) {
    return fail('Chat Completions did not send one finish reason followed by a terminal [DONE].');
  }
  if (finishes[0] === 'length') return pass('Chat Completions reported its output limit as finish_reason=length.');
  if (Array.from(args.values()).some((value) => !validArguments(value))) {
    return fail('Chat Completions ended with incomplete tool arguments and omitted finish_reason=length.');
  }
  if (expectTruncation) return fail('Chat Completions did not report the expected output limit as finish_reason=length.');
  return pass('Chat Completions completed its streamed tool arguments as JSON objects.');
}

function checkReasoningStarvation({ frames }) {
  const choices = chatChoices(frames);
  const finish = chatFinish(frames, choices);
  if (!finish) {
    return fail('Chat Completions did not send one finish reason followed by a terminal [DONE].');
  }
  const content = nonEmptyText(choices.map(({ delta }) => delta?.content));
  const visible = content.replace(/<think>[\s\S]*?(?:<\/think>|$)/gi, '');
  const refusal = nonEmptyText(choices.map(({ delta }) => delta?.refusal));
  if (visible.trim() || refusal.trim()) return pass('Chat Completions returned visible content within the reasoning probe.');

  const usage = frames.findLast(({ data }) => object(data?.usage))?.data.usage;
  const completionTokens = usage?.completion_tokens;
  const reasoningTokens = usage?.completion_tokens_details?.reasoning_tokens ?? usage?.reasoning_tokens;
  const hasReasoning = (tokenCount(reasoningTokens) && reasoningTokens > 0)
    || visible !== content
    || choices.some(({ delta }) => nonEmptyText([delta?.reasoning_content, delta?.reasoning]).trim());
  const spentBudget = tokenCount(completionTokens) && completionTokens > 0;
  if (finish === 'length' && (hasReasoning || (spentBudget && completionTokens >= REASONING_BUDGET / 2))) {
    return pass('Chat Completions reported an honest reasoning cutoff with finish_reason=length.');
  }
  if (hasReasoning || spentBudget || finish === 'stop') {
    if (finish === 'stop' && hasReasoning) {
      return fail('Chat Completions emitted reasoning without visible content but reported finish_reason=stop.');
    }
    return fail('Chat Completions returned empty visible content without a credible token-limit cutoff.');
  }
  return { ...warn('Chat Completions returned empty visible content without evidence of budget exhaustion.'), severity: 'P1' };
}

function collectResponseTools(frames, output) {
  const tools = new Set();
  const byId = new Map();
  const byIndex = new Map();
  function toolFor(id, index) {
    let tool = byId.get(id) ?? byIndex.get(index);
    if (!tool) {
      tool = { finalized: false, fragments: '', arguments: undefined };
      tools.add(tool);
    }
    if (typeof id === 'string') byId.set(id, tool);
    if (Number.isInteger(index)) byIndex.set(index, tool);
    return tool;
  }
  for (const { kind, data } of frames) {
    if (kind === 'response.output_item.added' && data.item?.type === 'function_call') {
      const tool = toolFor(data.item.id, data.output_index);
      if (typeof data.item.arguments === 'string') tool.fragments += data.item.arguments;
    } else if (kind === 'response.function_call_arguments.delta') {
      const tool = toolFor(data.item_id, data.output_index);
      if (typeof data.delta === 'string') tool.fragments += data.delta;
      if (tool.finalized) tool.lateDelta = true;
    } else if (kind === 'response.function_call_arguments.done') {
      const tool = toolFor(data.item_id, data.output_index);
      if (tool.finalized) tool.duplicateFinalization = true;
      tool.finalized = true;
      tool.arguments = data.arguments;
    } else if (kind === 'response.output_item.done' && data.item?.type === 'function_call') {
      const tool = toolFor(data.item.id, data.output_index);
      tool.itemArguments = data.item.arguments;
      tool.itemStatus = data.item.status;
    }
  }
  // The final snapshot can disclose a function call whose events were omitted.
  list(output).forEach((item, index) => {
    if (item?.type === 'function_call') {
      const tool = toolFor(item.id, index);
      tool.outputArguments = item.arguments;
      tool.outputStatus = item.status;
    }
  });
  return Array.from(tools);
}

function checkResponsesBudget({ frames }, expectTruncation) {
  const terminals = frames.filter(({ kind }) => ['response.completed', 'response.incomplete', 'response.failed'].includes(kind));
  const terminal = terminals[0];
  const response = terminal?.data.response;
  const tools = collectResponseTools(frames, response?.output);
  if (terminals.length !== 1 || frames.filter(({ done }) => !done).at(-1) !== terminal) {
    return fail('Responses did not send one terminal response event after its deltas.');
  }
  const terminalStatus = terminal.kind.slice('response.'.length);
  if (response?.status != null && response.status !== terminalStatus) {
    return fail('The Responses terminal event conflicts with the reported response status.');
  }
  if (terminalStatus === 'incomplete') {
    if (expectTruncation && response?.incomplete_details?.reason !== 'max_output_tokens') {
      return fail('Responses reported an incomplete result without the expected max_output_tokens reason.');
    }
    return pass('Responses reported an incomplete result and allowed partial tool arguments.');
  }
  if (terminalStatus === 'failed') return fail('Responses reported a failed request instead of finishing the stream.');
  const incompleteTool = tools.some((tool) => !tool.finalized || tool.lateDelta || tool.duplicateFinalization
    || tool.itemStatus === 'incomplete' || tool.outputStatus === 'incomplete'
    || !validArguments(tool.arguments)
    || (tool.fragments !== '' && !validArguments(tool.fragments))
    || (tool.itemArguments !== undefined && !validArguments(tool.itemArguments))
    || (tool.outputArguments !== undefined && !validArguments(tool.outputArguments)));
  if (incompleteTool) {
    return fail('Responses claimed completion with unfinished tool arguments or missing response.function_call_arguments.done.');
  }
  if (expectTruncation) return fail('Responses claimed completion instead of reporting the expected output limit.');
  if (tools.length === 0) return skip('The capture did not exercise a truncated stream or a function call.');
  return pass('Responses finalized its tool arguments before reporting completion.');
}

function tokenCount(value) {
  return Number.isSafeInteger(value) && value >= 0;
}

function checkUsage({ frames }, expectUsage) {
  const usageFrames = frames.filter(({ data }) => data?.usage != null);
  if (usageFrames.length === 0 && !expectUsage) {
    return skip('The capture provides no usage chunk to audit.');
  }
  const usageFrame = usageFrames[0];
  if (usageFrames.length !== 1 || !frames.at(-1)?.done || frames.at(-2) !== usageFrame
    || frames.slice(0, -1).some(({ done }) => done)
    || !Array.isArray(usageFrame.data.choices) || usageFrame.data.choices.length !== 0
    || !chatChoices(frames.slice(0, -2)).some(({ finish_reason }) => typeof finish_reason === 'string')) {
    return warn('The requested usage chunk must appear once, after the finish reason and before [DONE], with an empty choices array.');
  }
  const { prompt_tokens: prompt, completion_tokens: completion, total_tokens: total } = usageFrame.data.usage;
  if (![prompt, completion, total].every(tokenCount) || prompt + completion !== total) {
    return warn('Chat Completions usage is missing valid counts or its total does not equal prompt plus completion tokens.');
  }
  return pass('The final usage chunk accounts for all prompt and completion tokens.', { promptTokens: prompt, completionTokens: completion, totalTokens: total });
}

function checkRoleAndToolIndex({ frames }, expectParallel) {
  const choices = chatChoices(frames);
  if (choices[0]?.delta?.role !== 'assistant') {
    return fail('The first Chat Completions choice did not declare the assistant role.');
  }
  const toolIds = new Map();
  const toolIndexes = new Map();
  for (const { delta } of choices) {
    for (const tool of list(delta?.tool_calls)) {
      const index = tool?.index;
      if (!tokenCount(index)) return fail('A streamed tool call has a missing or invalid index.');
      if (typeof tool.id === 'string' && tool.id !== '') {
        if ((toolIds.get(index) !== undefined && toolIds.get(index) !== tool.id)
          || (toolIndexes.has(tool.id) && toolIndexes.get(tool.id) !== index)) {
          return fail('A streamed tool call changed identity or index across its deltas.');
        }
        toolIndexes.set(tool.id, index);
        toolIds.set(index, tool.id);
      } else if (!toolIds.has(index)) {
        toolIds.set(index, undefined);
      }
    }
  }
  const indexes = Array.from(toolIds.keys()).sort((a, b) => a - b);
  if (indexes.some((index, position) => index !== position)) {
    return fail('Streamed tool-call indexes are not contiguous from zero.');
  }
  if (expectParallel && indexes.length < 2) {
    return skip('The stream opened with assistant, but the model emitted fewer than two parallel tool calls.');
  }
  return pass('The stream opened with assistant and any tool-call indexes were contiguous.', { toolCallCount: indexes.length });
}

function nonEmptyText(parts) {
  return parts.filter((part) => typeof part === 'string').join('');
}

export function frameText({ kind, data }) {
  if (!data) return '';
  if (Array.isArray(data.choices)) {
    return data.choices.map((choice) => {
      const delta = choice?.delta;
      const calls = list(delta?.tool_calls).flatMap((tool) => [tool?.function?.name, tool?.function?.arguments]);
      return nonEmptyText([delta?.content, delta?.refusal, ...calls]);
    }).join('');
  }
  if (['response.output_text.delta', 'response.function_call_arguments.delta', 'response.refusal.delta'].includes(kind)) {
    return nonEmptyText([data.delta]);
  }
  if (kind === 'content_block_delta') {
    return nonEmptyText([data.delta?.text, data.delta?.partial_json]);
  }
  return list(data.candidates).flatMap((candidate) => list(candidate?.content?.parts))
    .map((part) => nonEmptyText([part?.text, part?.functionCall?.name])).join('');
}

function checkUtf8({ frames, replacementChars }, offline) {
  const generatedText = frames.map(frameText).join('');
  if (replacementChars > 0 || generatedText.includes('\uFFFD') || /\p{Surrogate}/u.test(generatedText)) {
    return fail('The stream contains a Unicode replacement character or an unpaired surrogate.');
  }
  const hasCjk = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u.test(generatedText);
  const hasFourByteEmoji = Array.from(generatedText).some((char) => char.codePointAt(0) > 0xffff && /\p{Extended_Pictographic}/u.test(char));
  if (!hasCjk || !hasFourByteEmoji) {
    return skip(offline ? 'The capture did not contain both CJK text and a four-byte emoji.' : 'The model did not emit both requested CJK text and a four-byte emoji.');
  }
  return pass('CJK text and a four-byte emoji survived streaming without U+FFFD.');
}

function sampleArrivals(frames) {
  return frames.flatMap((frame) => {
    const text = frameText(frame);
    return text && typeof frame.at === 'number' ? [{ at: frame.at, length: text.length }] : [];
  });
}

function roundMs(milliseconds) {
  return Math.round(milliseconds * 100) / 100;
}

function checkBuffering({ frames, timed }) {
  if (!timed) return skip('An offline text capture has no arrival times.');
  const arrivals = sampleArrivals(frames);
  if (arrivals.length === 0) return skip('The stream did not emit a timed output delta.');
  const ttft = arrivals[0].at;
  const span = arrivals.at(-1).at - ttft;
  const metrics = {
    ttftMs: roundMs(ttft),
    arrivalSpanMs: roundMs(span),
    deltaCount: arrivals.length,
    arrivalCount: new Set(arrivals.map(({ at }) => at)).size,
  };
  const outputLength = arrivals.reduce((total, { length }) => total + length, 0);
  if (ttft >= 250 && span <= 25 && (arrivals.length >= 3 || outputLength >= 128)) {
    return warn('Output arrived in a short burst after a substantial wait, suggesting buffering.', metrics);
  }
  if (span <= 25) return { ...skip('The sample did not separate output arrivals enough to assess buffering.'), metrics };
  return pass('Output deltas arrived incrementally over time.', metrics);
}

function checkAnthropic({ frames }, expectTruncation) {
  let phase = 'start';
  const blocks = new Map();
  let openIndex;
  let stopReason;
  for (const { kind, data } of frames) {
    switch (kind) {
      case 'message_start':
        if (phase !== 'start' || !object(data.message)) {
          return fail('Anthropic sent a duplicate, invalid, or out-of-order message_start.');
        }
        phase = 'content';
        break;
      case 'content_block_start':
        if (phase !== 'content' || openIndex !== undefined || !tokenCount(data.index)
          || blocks.has(data.index) || !object(data.content_block)) {
          return fail('Anthropic sent a duplicate, invalid, or out-of-order content_block_start.');
        }
        openIndex = data.index;
        blocks.set(openIndex, { tool: data.content_block.type === 'tool_use', json: '' });
        break;
      case 'content_block_delta': {
        if (phase !== 'content' || openIndex === undefined || data.index !== openIndex) {
          return fail('Anthropic sent a content delta without an open block at its index.');
        }
        const block = blocks.get(openIndex);
        if (block.tool && typeof data.delta?.partial_json === 'string') block.json += data.delta.partial_json;
        break;
      }
      case 'content_block_stop':
        if (phase !== 'content' || openIndex === undefined || data.index !== openIndex) {
          return fail('Anthropic sent a content_block_stop without an open block at its index.');
        }
        openIndex = undefined;
        break;
      case 'message_delta': {
        const reason = data.delta?.stop_reason;
        if (!['content', 'message'].includes(phase) || openIndex !== undefined
          || (reason != null && (typeof reason !== 'string' || (stopReason != null && reason !== stopReason)))) {
          return fail('Anthropic sent an out-of-order message_delta or inconsistent stop reason.');
        }
        if (reason) stopReason = reason;
        phase = 'message';
        break;
      }
      case 'message_stop':
        if (phase !== 'message' || !stopReason) return fail('Anthropic sent message_stop before a terminal message_delta.');
        phase = 'stopped';
        break;
    }
  }
  if (phase !== 'stopped') return fail('Anthropic did not complete its message_start, message_delta, and message_stop lifecycle.');
  if (stopReason === 'max_tokens') return pass('Anthropic completed its lifecycle and reported the truncation as stop_reason=max_tokens.');
  const clippedTool = Array.from(blocks.values()).some(({ tool, json }) => tool && json !== '' && !validArguments(json));
  if (clippedTool) return fail('Anthropic ended with incomplete tool input and omitted stop_reason=max_tokens.');
  if (expectTruncation) return fail('Anthropic did not report the expected output limit as stop_reason=max_tokens.');
  return pass('Anthropic completed its message and content-block lifecycle.');
}

function checkGemini({ frames }, expectTruncation) {
  let finishReason;
  let trailingUsage;
  let blocked;
  for (const { data } of frames) {
    if (!data) continue;
    if (data.promptFeedback?.blockReason && data.promptFeedback.blockReason !== 'BLOCK_REASON_UNSPECIFIED') blocked = true;
    for (const candidate of list(data.candidates)) {
      if (!object(candidate) || (candidate.index ?? 0) !== 0) continue;
      const reason = candidate.finishReason;
      if (typeof reason === 'string' && reason !== '' && reason !== 'FINISH_REASON_UNSPECIFIED') {
        if (finishReason && finishReason !== reason) return fail('Gemini sent conflicting finishReason values.');
        finishReason = reason;
      }
    }
    if (finishReason && data.usageMetadata != null) trailingUsage = data.usageMetadata;
  }
  if (!finishReason && blocked && !expectTruncation) return skip('Gemini blocked the prompt before generating a candidate.');
  if (!finishReason) return fail('Gemini did not provide a terminal candidate finishReason.');
  if (expectTruncation && finishReason !== 'MAX_TOKENS') {
    return fail('Gemini did not report the expected output limit as finishReason=MAX_TOKENS.');
  }
  if (!object(trailingUsage)) return fail('Gemini did not supply usageMetadata at or after the terminal candidate.');
  const {
    promptTokenCount: prompt,
    candidatesTokenCount: candidates = 0,
    thoughtsTokenCount: thoughts = 0,
    toolUsePromptTokenCount: tools = 0,
    totalTokenCount: total,
  } = trailingUsage;
  if (![prompt, candidates, thoughts, tools, total].every(tokenCount) || prompt + candidates + thoughts + tools !== total) {
    return fail('Gemini usageMetadata is missing valid counts or its total does not match the reported token categories.');
  }
  return pass('Gemini supplied a terminal finishReason and consistent usageMetadata.', { promptTokens: prompt, completionTokens: candidates, totalTokens: total });
}

function invalidSse(evidence) {
  if (evidence.wrongContentType) return 'Endpoint returned a content type other than text/event-stream.';
  if (evidence.invalidFrames > 0) return 'The stream contains malformed SSE JSON or conflicting event types.';
  if (evidence.frames.some(({ kind, data }) => kind === 'error' || data?.error != null)) {
    return 'The endpoint emitted an error event during streaming.';
  }
  if (!evidence.frames.some(({ data }) => data)) return 'The stream contained no JSON SSE events.';
}

function checkModelDrift(first, second) {
  if (!chatFinish(first.frames) || !chatFinish(second.frames)) {
    return fail('A seeded Chat Completions sample did not send one finish reason followed by a terminal [DONE].');
  }
  const a = observations(first);
  const b = observations(second);
  const modelComparable = a.model !== undefined && b.model !== undefined;
  const fingerprintComparable = a.fingerprint !== undefined && b.fingerprint !== undefined;
  const fingerprintChanged = fingerprintComparable && a.fingerprint !== b.fingerprint;
  if (modelComparable && a.model !== b.model) {
    return fail(fingerprintChanged
      ? 'Reported model and system_fingerprint changed across identical seeded requests.'
      : 'Reported model changed across identical seeded requests.');
  }
  if (fingerprintChanged) {
    return { ...warn('Reported system_fingerprint changed across identical seeded requests.'), severity: 'P1' };
  }
  if (!modelComparable && !fingerprintComparable) {
    return skip('Neither model nor system_fingerprint was reported in both samples.');
  }
  const identity = modelComparable && fingerprintComparable
    ? 'model and system_fingerprint'
    : modelComparable ? 'model' : 'system_fingerprint';
  return pass(`Reported ${identity} remained stable across identical seeded requests.`);
}

export function evaluateCheck(id, route, evidence, {
  offline = false, expectTruncation = !offline, expectUsage = !offline, repeat,
} = {}) {
  if (evidence.httpStatus !== undefined) return skip(`Endpoint does not expose this route (HTTP ${evidence.httpStatus}).`);
  if (id === 'C8' && offline) return skip('Model and fingerprint drift requires two live samples.');
  if (id === 'C6' && evidence.replacementChars > 0) return checkUtf8(evidence, offline);
  const invalid = invalidSse(evidence) ?? (repeat && invalidSse(repeat));
  if (invalid) return CHECKS[id].severity === 'P1' ? warn(invalid) : fail(invalid);

  switch (id) {
    case 'C1': return route === 'responses' ? checkResponsesBudget(evidence, expectTruncation) : checkChatBudget(evidence, expectTruncation);
    case 'C2': return checkReasoningStarvation(evidence);
    case 'C4': return checkUsage(evidence, expectUsage);
    case 'C5': return checkRoleAndToolIndex(evidence, !offline);
    case 'C6': return checkUtf8(evidence, offline);
    case 'C7': return checkBuffering(evidence);
    case 'C8': return checkModelDrift(evidence, repeat);
    case 'C9': return checkAnthropic(evidence, expectTruncation);
    case 'C10': return checkGemini(evidence, expectTruncation);
  }
}

export function observations({ frames = [], timed }) {
  const result = {};
  for (const { data } of frames) {
    if (!data) continue;
    const model = data.model ?? data.response?.model ?? data.message?.model ?? data.modelVersion;
    const fingerprint = data.system_fingerprint ?? data.response?.system_fingerprint;
    if (!result.model && typeof model === 'string' && model) result.model = model;
    if (!result.fingerprint && typeof fingerprint === 'string' && fingerprint) result.fingerprint = fingerprint;
  }
  if (timed) {
    const first = frames.find((frame) => frameText(frame) && typeof frame.at === 'number');
    if (first) result.ttftMs = roundMs(first.at);
  }
  return result;
}
