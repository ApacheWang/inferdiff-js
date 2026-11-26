import { TextDecoder } from 'node:util';
import { detectRoute, frameText } from './probes.mjs';

const MAX_FRAME_CHARS = 512 * 1024;
const MAX_ARGUMENT_CHARS = 512 * 1024;
const MAX_TOOLS = 128;
const MAX_ID_CHARS = 256;
const REPLACEMENT = '\uFFFD';
const LEGACY_TOOL = Symbol('function_call');
const DIALECTS = { chat: 'openai-chat', responses: 'openai-responses', anthropic: 'anthropic', gemini: 'gemini' };

const list = value => Array.isArray(value) ? value : [];
const record = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const validIndex = value => Number.isSafeInteger(value) && value >= 0;

function jsonObject(value) {
  try {
    return typeof value === 'string' && record(JSON.parse(value));
  } catch {
    return false;
  }
}

function containsReplacement(data) {
  const pending = [data];
  while (pending.length) {
    const value = pending.pop();
    if (typeof value === 'string' && value.includes(REPLACEMENT)) return true;
    if (value && typeof value === 'object') {
      for (const key of Object.keys(value)) {
        if (key.includes(REPLACEMENT)) return true;
        pending.push(value[key]);
      }
    }
  }
  return false;
}

function generatedText(kind, data) {
  if (frameText({ kind, data })) return true;
  if (kind === 'response.output_item.added' && data.item?.type === 'function_call') return Boolean(data.item.name);
  if (kind === 'content_block_start') return Boolean(data.content_block?.text || data.content_block?.name);
  return list(data.choices).some(choice => {
    const delta = choice?.delta;
    return delta?.reasoning_content || delta?.reasoning || delta?.function_call?.name || delta?.function_call?.arguments;
  });
}

// Only the current SSE frame is retained. Stop inspecting oversized frames until their blank line.
function readSse(onFrame, onReplacement) {
  const decoder = new TextDecoder();
  let line = '';
  let longLine = false;
  let previousCR = false;
  let event = '';
  let data = [];
  let dataSize = 0;
  let hasData = false;
  let oversized = false;

  function append(part) {
    if (longLine || part.length === 0) return;
    const available = MAX_FRAME_CHARS - line.length;
    line += part.slice(0, available);
    longLine = part.length > available;
  }

  function readLine() {
    if (!line) {
      if (hasData) onFrame(event, oversized ? undefined : data.join('\n'));
      event = '';
      data = [];
      dataSize = 0;
      hasData = false;
      oversized = false;
      return;
    }
    const colon = line.indexOf(':');
    const field = line.slice(0, colon < 0 ? line.length : colon);
    const offset = colon < 0 ? line.length : colon + (line[colon + 1] === ' ' ? 2 : 1);
    if (field === 'event') event = !longLine && line.length - offset <= MAX_ID_CHARS ? line.slice(offset) : '';
    if (field === 'data') {
      hasData = true;
      if (!oversized) {
        dataSize += line.length - offset + 1;
        oversized = longLine || dataSize > MAX_FRAME_CHARS;
        if (oversized) data = [];
        else data.push(line.slice(offset));
      }
    }
    line = '';
    longLine = false;
  }

  function read(text) {
    if (text.includes(REPLACEMENT)) onReplacement();
    let start = 0;
    for (const match of text.matchAll(/[\r\n]/g)) {
      const index = match.index;
      // A CR was already processed as a line break. Its LF can arrive in a later chunk.
      if (!(previousCR && index === start && match[0] === '\n')) {
        append(text.slice(start, index));
        readLine();
      }
      previousCR = match[0] === '\r';
      start = index + 1;
    }
    if (start < text.length) {
      append(text.slice(start));
      previousCR = false;
    }
  }

  return {
    write(chunk) { read(decoder.decode(chunk, { stream: true })); },
    end() {
      read(decoder.decode());
      // SSE does not dispatch a pending event without its final blank line.
      line = '';
      event = '';
      data = [];
    },
  };
}

function toolGroup() {
  return { byIndex: new Map(), byId: new Map(), tools: [] };
}

export function createProxyObserver(initialDialect, configuredExpectUsage) {
  let dialect = initialDialect;
  let detected = false;
  let frameCount = 0;
  let hasToken = false;
  let toolCount = 0;
  let argumentChars = 0;
  let sawChatChunk = false;
  let chatFinished = false;
  let chatDone = false;
  let trailingUsage = false;
  const findings = new Set();
  const chatTools = new Map();
  const responses = toolGroup();
  const anthropic = toolGroup();
  const geminiCalls = new Map();

  function toolFor(group, index, rawId) {
    const id = typeof rawId === 'string' && rawId.length > 0 && rawId.length <= MAX_ID_CHARS ? rawId : undefined;
    let indexed = group.byIndex.get(index);
    if (indexed?.id !== undefined && id !== undefined && indexed.id !== id) {
      findings.add('D3');
      indexed = undefined;
    }
    let tool = group.byId.get(id) ?? indexed;
    if (!tool) {
      if (toolCount === MAX_TOOLS) return undefined;
      toolCount++;
      tool = { fragments: '', snapshot: false, malformed: false, ambiguous: false, oversized: false };
      group.tools.push(tool);
    }
    if (id !== undefined && tool.id === undefined) {
      tool.id = id;
      group.byId.set(id, tool);
    }
    if (index !== undefined && tool.index === undefined && !group.byIndex.has(index)) {
      tool.index = index;
      group.byIndex.set(index, tool);
    }
    return tool;
  }

  function appendArgument(tool, fragment) {
    if (!tool || fragment === undefined) return;
    if (typeof fragment !== 'string') {
      tool.malformed = true;
      return;
    }
    if (tool.oversized) return;
    if (argumentChars + fragment.length > MAX_ARGUMENT_CHARS) {
      argumentChars -= tool.fragments.length;
      tool.fragments = '';
      tool.oversized = true;
      return;
    }
    tool.fragments += fragment;
    argumentChars += fragment.length;
  }

  function checkSnapshot(tool, value, valid, status) {
    if (!tool) return;
    if (value !== undefined) {
      tool.snapshot = true;
      if (!valid(value)) tool.malformed = true;
    }
    if (status === 'incomplete') tool.malformed = true;
  }

  function checkTools(group) {
    if (group?.tools.some(tool => tool.malformed || (!tool.ambiguous && !tool.oversized
      && (tool.fragments !== '' || !tool.snapshot) && !jsonObject(tool.fragments)))) {
      findings.add('D1');
    }
  }

  function chat(data) {
    if (chatDone || !Array.isArray(data.choices)) return;
    sawChatChunk = true;
    trailingUsage = chatFinished && data.choices.length === 0 && record(data.usage);
    for (const choice of data.choices) {
      if (!record(choice)) continue;
      const index = validIndex(choice.index) ? choice.index : 0;
      const calls = list(choice.delta?.tool_calls);
      const legacy = choice.delta?.function_call;
      let group = chatTools.get(index);
      if (!group && (calls.length || record(legacy)) && chatTools.size < MAX_TOOLS) {
        group = toolGroup();
        chatTools.set(index, group);
      }
      if (group) {
        const seen = new Map();
        for (const call of calls) {
          if (!record(call)) continue;
          const toolIndex = validIndex(call.index) ? call.index : 0;
          const tool = toolFor(group, toolIndex, call.id);
          if (validIndex(call.index) && seen.has(toolIndex)) {
            findings.add('D3');
            if (tool && seen.get(toolIndex) === tool) tool.ambiguous = true;
          }
          seen.set(toolIndex, tool);
          appendArgument(tool, call.function?.arguments);
        }
        if (record(legacy)) appendArgument(toolFor(group, LEGACY_TOOL), legacy.arguments);
        if (choice.finish_reason === 'stop') checkTools(group);
      }
      if (typeof choice.finish_reason === 'string' && choice.finish_reason !== '') chatFinished = true;
    }
  }

  function openaiResponses(kind, data) {
    const item = data.item;
    const itemEvent = kind === 'response.output_item.added' || kind === 'response.output_item.done';
    if (itemEvent && item?.type === 'function_call') {
      const tool = responseTool(data.output_index, item.id);
      if (kind === 'response.output_item.added') appendArgument(tool, item.arguments);
      else checkSnapshot(tool, item.arguments, jsonObject, item.status);
    } else if (kind === 'response.function_call_arguments.delta') {
      appendArgument(responseTool(data.output_index, data.item_id), data.delta);
    } else if (kind === 'response.function_call_arguments.done') {
      checkSnapshot(responseTool(data.output_index, data.item_id), data.arguments, jsonObject);
    }
    const completed = data.response?.status ?? data.status;
    if (completed === 'completed' || (completed == null && kind === 'response.completed')) {
      list(data.response?.output ?? data.output).forEach((output, index) => {
        if (output?.type === 'function_call') {
          checkSnapshot(responseTool(index, output.id), output.arguments, jsonObject, output.status);
        }
      });
      checkTools(responses);
    }
  }

  function responseTool(index, id) {
    return toolFor(responses, validIndex(index) ? index : (typeof id === 'string' ? undefined : 0), id);
  }

  function anthropicMessages(kind, data) {
    const index = validIndex(data.index) ? data.index : 0;
    const block = data.content_block;
    if (kind === 'content_block_start' && ['tool_use', 'server_tool_use'].includes(block?.type)) {
      const tool = toolFor(anthropic, index, block.id);
      if (tool?.started) findings.add('D3');
      if (tool) tool.started = true;
      checkSnapshot(tool, block.input, record);
    } else if (kind === 'content_block_delta' && (data.delta?.type === 'input_json_delta'
      || typeof data.delta?.partial_json === 'string')) {
      appendArgument(toolFor(anthropic, index), data.delta.partial_json);
    }
    if ((data.delta?.stop_reason ?? data.message?.stop_reason ?? data.stop_reason) === 'end_turn') checkTools(anthropic);
  }

  function gemini(data) {
    for (const candidate of list(data.candidates)) {
      const index = validIndex(candidate?.index) ? candidate.index : 0;
      let state = geminiCalls.get(index);
      for (const part of list(candidate?.content?.parts)) {
        const call = part?.functionCall;
        if (!record(call)) continue;
        if (!state) {
          if (geminiCalls.size === MAX_TOOLS) break;
          state = { malformed: false, continuing: false };
          geminiCalls.set(index, state);
        }
        if (call.args !== undefined && !record(call.args)) state.malformed = true;
        state.continuing = call.willContinue === true;
      }
      if (candidate?.finishReason === 'STOP' && state && (state.malformed || state.continuing)) findings.add('D1');
    }
  }

  function onFrame(event, raw) {
    frameCount++;
    if (raw === undefined) return;
    if (raw.trim() === '[DONE]') {
      chatDone = true;
      return;
    }
    let data;
    try {
      data = JSON.parse(raw);
    } catch {
      return;
    }
    if (!record(data)) return;
    if (!findings.has('D2') && /\\u[fF]{3}[dD]/.test(raw) && containsReplacement(data)) findings.add('D2');
    const kind = event && event !== 'message' ? event : (typeof data.type === 'string' ? data.type : '');
    if (!detected) {
      const actual = DIALECTS[detectRoute({ frames: [{ kind, data }] })];
      if (actual) {
        dialect = actual;
        detected = true;
      }
    }
    hasToken ||= generatedText(kind, data);
    switch (dialect) {
      case 'openai-chat': chat(data); break;
      case 'openai-responses': openaiResponses(kind, data); break;
      case 'anthropic': anthropicMessages(kind, data); break;
      case 'gemini': gemini(data); break;
    }
  }

  const sse = readSse(onFrame, () => findings.add('D2'));
  return {
    write: sse.write,
    end(expectUsage = configuredExpectUsage) {
      sse.end();
      if (expectUsage && dialect === 'openai-chat' && (sawChatChunk || chatDone) && !trailingUsage) findings.add('D4');
    },
    get dialect() { return dialect; },
    get frameCount() { return frameCount; },
    get hasToken() { return hasToken; },
    get findings() {
      return [...findings].sort().map(id => ({ id, severity: id === 'D1' ? 'P0' : 'P1' }));
    },
  };
}
