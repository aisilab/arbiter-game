// The model side of the LLM player: a profile from a JSON file and one chat call per turn.
// "native" uses OpenAI tool calling; "text" asks for one JSON object per reply for models without it.
import { readFileSync } from 'node:fs';
import { loadEndpoints } from '../server/interviews.mjs';

// The limit of one reply, reasoning included. A profile can raise it with maxTokens.
const MAX_TOKENS = 4096;
const RETRIES = 3;

export function loadProfile(path, name, env) {
  let list;
  try { list = JSON.parse(readFileSync(path, 'utf8')); } catch (error) { throw new Error(`Player profiles could not be read as JSON (${path}): ${error.code || error.name}.`); }
  if (!Array.isArray(list)) throw new Error(`Player profiles in ${path} must be a JSON array.`);
  const entry = list.find(item => item?.name === name);
  if (!entry) throw new Error(`No player profile named ${name} in ${path}.`);
  // Only the chosen entry is validated, so other entries may name keys that are not set.
  const { endpoints } = loadEndpoints({ ...env, ARBITER_ENDPOINTS: path }, () => JSON.stringify([entry]));
  const protocol = entry.protocol ?? 'native';
  if (!['native', 'text'].includes(protocol)) throw new Error(`Player profile ${name}: protocol must be native or text.`);
  const { maxTokens } = entry;
  if (maxTokens !== undefined && !(Number.isInteger(maxTokens) && maxTokens > 0)) throw new Error(`Player profile ${name}: maxTokens must be a whole number of at least 1.`);
  return { ...endpoints[0], protocol, ...(maxTokens === undefined ? {} : { maxTokens }) };
}

function parseArgs(text) {
  try {
    const value = typeof text === 'string' ? JSON.parse(text) : text;
    return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
  } catch { return {}; }
}

function toolList(tools) {
  return (tools ?? []).map(tool => `- ${tool.name}: ${tool.description}\n  parameters: ${JSON.stringify(tool.parameters)}`).join('\n');
}

function textSystem(content, tools) {
  return `${content ?? ''}\n\nTools:\n${toolList(tools)}\n\nReply with exactly one JSON object and nothing else: {"thought","tool","args"}. "thought" is a short sentence, "tool" is one tool name from the list, "args" is an object with that tool's parameters.`;
}

// The first JSON object in a reply, with or without a code fence.
function findObject(text) {
  const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/i);
  for (const source of [fenced?.[1], text]) {
    if (!source) continue;
    for (let start = source.indexOf('{'); start >= 0; start = source.indexOf('{', start + 1)) {
      for (let end = source.lastIndexOf('}'); end > start; end = source.lastIndexOf('}', end - 1)) {
        try {
          const value = JSON.parse(source.slice(start, end + 1));
          if (value && typeof value === 'object' && !Array.isArray(value)) return value;
        } catch { /* try a shorter cut */ }
      }
    }
  }
  return null;
}

export function createModel(profile, { fetch: fetchFn = globalThis.fetch, sleep = ms => new Promise(resolve => setTimeout(resolve, ms)) } = {}) {
  const text = profile.protocol === 'text';
  let counter = 0;

  function requestBody({ messages, tools }) {
    const body = { model: profile.model, messages, [profile.tokenParam ?? 'max_completion_tokens']: profile.maxTokens ?? MAX_TOKENS };
    if (profile.temperature != null) body.temperature = profile.temperature;
    if (profile.reasoningEffort != null) body.reasoning_effort = profile.reasoningEffort;
    if (text) {
      const [first, ...rest] = messages;
      body.messages = first?.role === 'system'
        ? [{ ...first, content: textSystem(first.content, tools) }, ...rest]
        : [{ role: 'system', content: textSystem('', tools) }, ...messages];
    } else if (tools?.length) {
      body.tools = tools.map(({ name, description, parameters }) => ({ type: 'function', function: { name, description, parameters } }));
    }
    return body;
  }

  async function post(body) {
    const url = `${profile.baseUrl.replace(/\/+$/, '')}/chat/completions`;
    let failure = 'network error';
    for (let attempt = 0; attempt <= RETRIES; attempt += 1) {
      if (attempt > 0) await sleep(1000 * 2 ** (attempt - 1));
      let response;
      try {
        response = await fetchFn(url, {
          method: 'POST',
          headers: { 'content-type': 'application/json', authorization: `Bearer ${profile.key}` },
          body: JSON.stringify(body),
          signal: AbortSignal.timeout(profile.timeoutMs ?? 120_000),
        });
        // The body can fail after a good status, so it is read here and asked again like any other lost request.
        if (response.ok) return await response.json();
      } catch (error) {
        failure = { TimeoutError: 'timeout', SyntaxError: 'unreadable reply' }[error?.name] ?? 'network error';
        continue;
      }
      failure = String(response.status);
      if (response.status !== 429 && response.status < 500) break;
    }
    throw new Error(`Model request failed: ${failure}`);
  }

  async function chat(request) {
    const started = Date.now();
    const raw = await post(requestBody(request));
    const message = raw?.choices?.[0]?.message ?? {};
    const content = typeof message.content === 'string' ? message.content : '';
    const reasoning = message.reasoning_content ?? message.reasoning ?? null;
    const usage = { input: raw?.usage?.prompt_tokens ?? 0, output: raw?.usage?.completion_tokens ?? 0 };
    let turn;
    if (text) {
      const object = findObject(content);
      if (object && typeof object.tool === 'string') {
        counter += 1;
        const args = object.args && typeof object.args === 'object' && !Array.isArray(object.args) ? object.args : {};
        turn = { content: typeof object.thought === 'string' ? object.thought : '', toolCalls: [{ id: `text_${counter}`, name: object.tool, args }] };
      } else turn = { content, toolCalls: [] };
    } else {
      turn = {
        content,
        toolCalls: (Array.isArray(message.tool_calls) ? message.tool_calls : []).map((call, index) => ({ id: call.id || `call_${Date.now()}_${index}`, name: call.function?.name, args: parseArgs(call.function?.arguments) })),
      };
    }
    return { ...turn, reasoning, usage, ms: Date.now() - started, raw };
  }

  function assistantMessage(turn) {
    if (text) {
      const [call] = turn.toolCalls ?? [];
      return { role: 'assistant', content: call ? JSON.stringify({ thought: turn.content ?? '', tool: call.name, args: call.args }) : turn.content ?? '' };
    }
    return {
      role: 'assistant',
      content: turn.content,
      ...(turn.toolCalls?.length ? { tool_calls: turn.toolCalls.map(call => ({ id: call.id, type: 'function', function: { name: call.name, arguments: JSON.stringify(call.args) } })) } : {}),
    };
  }

  function toolMessage(call, result) {
    return text ? { role: 'user', content: `Result of ${call.name}: ${result}` } : { role: 'tool', tool_call_id: call.id, content: result };
  }

  return { chat, assistantMessage, toolMessage };
}
