import crypto from 'node:crypto';
import { chatBase, originReferer } from './wb-upstream.js';

const CLIENT_UA = 'CLI/2.63.2 CodeBuddy/2.63.2';
const APP_VERSION = '5.8.3';
const FALLBACK_SYSTEM_PROMPT = 'You are a helpful assistant.';

function uuidV4LikeFromKey(key) {
  const h = crypto.createHash('sha256').update(String(key || 'kcw')).digest('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-${((parseInt(h[16], 16) & 0x3) | 0x8).toString(16)}${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

export function buildWbChatHeaders(acc, token, affinityKey) {
  const origin = originReferer(acc);
  const requestId = crypto.randomUUID();
  const messageId = crypto.randomUUID();
  const conversationId = affinityKey ? uuidV4LikeFromKey(affinityKey) : crypto.randomUUID();
  const headers = {
    Accept: 'application/json, text/plain, */*',
    'X-Requested-With': 'XMLHttpRequest',
    Origin: origin,
    Referer: `${origin}/`,
    'User-Agent': CLIENT_UA,
    'X-CodeBuddy-Request': '1',
    'Accept-Language': acc.region === 'global' || /\.ai$/i.test(acc.domain || '') ? 'en-US' : 'zh-CN',
    'X-Private-Data': 'false',
    'Content-Type': 'application/json',
    Authorization: `Bearer ${token}`,
    ...(acc.uid ? { 'X-User-Id': acc.uid } : { 'X-No-User-Id': '1' }),
    ...(acc.enterpriseId ? { 'X-Enterprise-Id': acc.enterpriseId } : { 'X-No-Enterprise-Id': '1' }),
    ...(acc.domain ? { 'X-Domain': acc.domain } : { 'X-No-Department-Info': '1' }),
    'X-Agent-Purpose': 'conversation',
    'X-IDE-Name': 'WorkBuddy',
    'X-IDE-Type': 'WorkBuddy',
    'X-IDE-Version': APP_VERSION,
    'X-Product': 'WorkBuddy',
    'X-Conversation-ID': conversationId,
    'X-Conversation-Request-ID': requestId,
    'X-Conversation-Message-ID': messageId,
    'X-Root-Request-ID': requestId,
  };
  return headers;
}

export function prepareWbChatBody(body) {
  const out = structuredClone(body && typeof body === 'object' ? body : {});
  out.stream = true;
  if (!Array.isArray(out.messages)) out.messages = [];
  for (const msg of out.messages) {
    if (!msg || typeof msg !== 'object') continue;
    if (msg.role === 'developer') msg.role = 'system';
    // WorkBuddy's gateway reads assistant history reasoning from `reasoning`;
    // mirror reasoning_content when `reasoning` is absent.
    if (msg.role === 'assistant' && typeof msg.reasoning_content === 'string' && msg.reasoning_content && msg.reasoning === undefined) {
      msg.reasoning = msg.reasoning_content;
    }
    // Drop fields WorkBuddy gateway does not understand / never needs.
    delete msg.reasoning_details;
  }
  const first = out.messages[0];
  if (!first || typeof first !== 'object' || String(first.role || '').trim().toLowerCase() !== 'system') {
    out.messages.unshift({ role: 'system', content: FALLBACK_SYSTEM_PROMPT });
  }
  return out;
}

export async function postWbChat({ acc, token, body, affinityKey, signal, fetchImpl = globalThis.fetch, baseUrl = '' }) {
  const base = String(baseUrl || chatBase(acc)).replace(/\/+$/, '');
  const url = `${base}/v2/chat/completions`;
  const headers = buildWbChatHeaders(acc, token, affinityKey);
  return fetchImpl(url, {
    method: 'POST',
    headers,
    body: JSON.stringify(body),
    signal,
  });
}

function wbSseError(code, message, raw) {
  const err = new Error(message || `WorkBuddy SSE error ${code}`);
  err.wbCode = code;
  err.wbBody = raw || JSON.stringify({ code, msg: message || '' });
  return err;
}

function appendText(target, value) {
  if (typeof value === 'string') return target + value;
  if (Array.isArray(value)) {
    return target + value.map((p) => (typeof p === 'string' ? p : p?.text || '')).join('');
  }
  return target;
}

/**
 * Aggregate a complete WorkBuddy SSE response (always streamed upstream) into one
 * standard OpenAI chat.completion object for non-stream clients.
 */
export function aggregateWbSseText(text, { requestedModel = '', fallbackModel = '' } = {}) {
  let id = null;
  let created = null;
  let model = '';
  let content = '';
  let reasoning = '';
  let finishReason = '';
  let usage = null;
  const toolCalls = [];
  const toolMap = new Map();

  for (const line of String(text).split(/\r?\n/)) {
    if (!line.startsWith('data:')) continue;
    const payload = line.slice(5).trim();
    if (!payload) continue;
    if (payload === '[DONE]') break;
    let obj;
    try { obj = JSON.parse(payload); } catch { continue; }
    if (obj && typeof obj === 'object') {
      if (obj.code !== undefined && obj.code !== 0 && !obj.choices) {
        const msg = typeof obj.displayMsg === 'object' ? obj.displayMsg?.zh || obj.displayMsg?.en : (obj.displayMsg || obj.msg || obj.message || 'WorkBuddy SSE error');
        throw wbSseError(obj.code, msg, payload);
      }
      if (obj.id && !id) id = obj.id;
      if (obj.created && !created) created = obj.created;
      if (obj.model && !model) model = obj.model;
      if (obj.usage) usage = obj.usage;
      const choice = Array.isArray(obj.choices) ? obj.choices[0] : null;
      if (choice) {
        const delta = choice.delta && typeof choice.delta === 'object' ? choice.delta : (choice.message || {});
        if (delta.content !== undefined && delta.content !== null) content = appendText(content, delta.content);
        if (delta.reasoning_content !== undefined && delta.reasoning_content !== null) reasoning = appendText(reasoning, delta.reasoning_content);
        else if (delta.reasoning !== undefined && delta.reasoning !== null) reasoning = appendText(reasoning, delta.reasoning);
        if (Array.isArray(delta.tool_calls)) {
          for (const tc of delta.tool_calls) {
            if (!tc || typeof tc !== 'object') continue;
            const index = Number.isInteger(tc.index) ? tc.index : toolCalls.length;
            let cur = toolMap.get(index);
            if (!cur) {
              cur = { id: tc.id || '', type: tc.type || 'function', function: { name: '', arguments: '' } };
              toolMap.set(index, cur);
              toolCalls[index] = cur;
            }
            if (tc.id) cur.id = tc.id;
            if (tc.type) cur.type = tc.type;
            if (tc.function) {
              if (typeof tc.function.name === 'string' && tc.function.name) cur.function.name += tc.function.name;
              if (typeof tc.function.arguments === 'string') cur.function.arguments += tc.function.arguments;
            }
          }
        }
        if (choice.finish_reason) finishReason = choice.finish_reason;
      }
    }
  }

  const calls = toolCalls.filter(Boolean).map((c, i) => ({
    id: c.id || `call_${i}`,
    type: c.type || 'function',
    function: c.function,
  }));
  const message = { role: 'assistant', content };
  if (reasoning) message.reasoning_content = reasoning;
  if (calls.length) message.tool_calls = calls;
  const response = {
    id: id || `chatcmpl-${crypto.randomBytes(8).toString('hex')}`,
    object: 'chat.completion',
    created: created || Math.floor(Date.now() / 1000),
    model: requestedModel || model || fallbackModel,
    choices: [{ index: 0, message, finish_reason: finishReason || (calls.length ? 'tool_calls' : 'stop') }],
  };
  if (usage) response.usage = usage;
  return response;
}
