// Kimi upstream request body sanitation and tool-call pairing repair.
// Rules mirrored from observed Kimi coding API refusals (see docs/UPSTREAM-NOTES.md).

export function isLockedSamplingModel(model = '') {
  let m = String(model || '').toLowerCase();
  const slash = m.lastIndexOf('/');
  if (slash >= 0) m = m.slice(slash + 1);
  if (m.startsWith('kimi-for-coding')) return true;
  let rest = m.startsWith('kimi-k') ? m.slice(6) : m.startsWith('k') ? m.slice(1) : null;
  if (!rest) return false;
  const match = rest.match(/^(\d+)(.*)$/);
  if (!match) return false;
  const major = Number(match[1]);
  if (major >= 3) return true;
  if (major !== 2) return false;
  const tail = match[2];
  if (!tail.startsWith('.') && !tail.startsWith('d')) return false;
  const minorMatch = tail.slice(1).match(/^(\d+)/);
  return minorMatch ? Number(minorMatch[1]) >= 5 : false;
}

function valuesType(vals) {
  let t = '';
  for (const v of vals) {
    let vt;
    if (typeof v === 'string') vt = 'string';
    else if (typeof v === 'boolean') vt = 'boolean';
    else if (typeof v === 'number') vt = Number.isInteger(v) ? 'integer' : 'number';
    else return '';
    if (!t || t === vt) t = vt;
    else if ((t === 'integer' && vt === 'number') || (t === 'number' && vt === 'integer')) t = 'number';
    else return '';
  }
  return t;
}

function enumSchemaType(vals) {
  const nonNull = vals.filter((v) => v !== null);
  const hasNull = nonNull.length !== vals.length;
  const t = valuesType(nonNull);
  if (!t) return null;
  return hasNull ? [t, 'null'] : t;
}

function fillSchemaTypes(node, inSchema = false, depth = 0) {
  if (depth > 40 || node === null || typeof node !== 'object') return node;
  if (Array.isArray(node)) {
    for (const item of node) fillSchemaTypes(item, inSchema, depth + 1);
    return node;
  }
  if (inSchema && node.type === undefined && ('enum' in node || 'const' in node)) {
    const vals = Array.isArray(node.enum) ? node.enum : [node.const];
    let type = enumSchemaType(vals);
    if (node.properties && typeof node.properties === 'object') type = 'object';
    else if (node.items) type = 'array';
    if (type) node.type = type;
  }
  for (const [k, v] of Object.entries(node)) {
    if (!inSchema) {
      if (k === 'parameters' || k === 'input_schema') fillSchemaTypes(v, true, depth + 1);
      else if (k === 'function') fillSchemaTypes(v, false, depth + 1);
      continue;
    }
    if (['properties', '$defs', 'definitions', 'dependentSchemas', 'patternProperties'].includes(k) && v && typeof v === 'object') {
      for (const sub of Object.values(v)) fillSchemaTypes(sub, true, depth + 1);
    } else if (['items', 'additionalProperties', 'contains', 'propertyNames', 'not', 'if', 'then', 'else', 'allOf', 'anyOf', 'oneOf', 'prefixItems'].includes(k)) {
      fillSchemaTypes(v, true, depth + 1);
    }
  }
  return node;
}

export function sanitizeToolSchemas(tools) {
  if (!Array.isArray(tools) || tools.length === 0) return tools;
  const hasEnum = tools.some((t) => JSON.stringify(t?.function?.parameters || {}).match(/"(enum|const)"\s*:/));
  if (!hasEnum) return tools;
  const cloned = structuredClone(tools);
  for (const tool of cloned) {
    if (tool?.function?.parameters) fillSchemaTypes(tool.function.parameters, true);
    else if (tool?.parameters) fillSchemaTypes(tool.parameters, true);
  }
  return cloned;
}

export function convertReasoningDetails(messages) {
  if (!Array.isArray(messages)) return messages;
  let changed = false;
  const out = messages.map((m) => {
    if (!m || typeof m !== 'object' || !Array.isArray(m.reasoning_details) || m.reasoning_details.length === 0) return m;
    changed = true;
    const next = { ...m };
    if (!next.reasoning_content) {
      const text = m.reasoning_details
        .map((d) => (typeof d?.text === 'string' ? d.text : typeof d?.summary === 'string' ? d.summary : ''))
        .filter(Boolean)
        .join('\n');
      if (text) next.reasoning_content = text;
    }
    delete next.reasoning_details;
    return next;
  });
  return changed ? out : messages;
}

/**
 * Fast check: are every assistant tool_calls answered by matching tool messages
 * immediately after, and no orphan tool messages?
 */
export function toolCallsPaired(messages) {
  let pending = new Set();
  for (const m of messages) {
    if (!m || typeof m !== 'object') continue;
    if (m.role === 'tool') {
      const id = m.tool_call_id;
      if (!pending.has(id)) return false;
      pending.delete(id);
      continue;
    }
    if (pending.size > 0) return false;
    if (m.role === 'assistant' && Array.isArray(m.tool_calls) && m.tool_calls.length) {
      pending = new Set();
      for (const c of m.tool_calls) {
        if (!c?.id) return false;
        pending.add(c.id);
      }
    }
  }
  return pending.size === 0;
}

export function repairToolPairs(messages) {
  if (!Array.isArray(messages)) return messages;
  if (toolCallsPaired(messages)) return messages;

  const out = [];
  let pending = new Set();
  const flushPending = () => {
    for (const id of pending) {
      out.push({ role: 'tool', tool_call_id: id, content: '[工具调用未完成或结果缺失，由网关停补]（如可请重新执行该工具）' });
    }
    pending = new Set();
  };

  for (const m of messages) {
    if (m?.role === 'tool') {
      const id = m.tool_call_id;
      if (pending.has(id)) {
        out.push(m);
        pending.delete(id);
      }
      // Drop orphan or duplicate tool message.
      continue;
    }
    if (pending.size > 0) flushPending();
    if (m?.role === 'assistant' && Array.isArray(m.tool_calls) && m.tool_calls.length) {
      // Keep only valid calls with non-empty unique ids; merge nothing to preserve shape.
      const seen = new Set();
      const calls = m.tool_calls.filter((c) => c?.id && !seen.has(c.id) && seen.add(c.id));
      if (calls.length) {
        out.push(calls.length === m.tool_calls.length ? m : { ...m, tool_calls: calls });
        pending = new Set(calls.map((c) => c.id));
      } else {
        const clean = { ...m };
        delete clean.tool_calls;
        out.push(clean);
      }
      continue;
    }
    out.push(m);
  }
  if (pending.size > 0) flushPending();
  return out;
}

export function sanitizeKimiBody(body, model) {
  const out = { ...body };
  if (isLockedSamplingModel(model)) {
    delete out.temperature;
    delete out.top_p;
    delete out.presence_penalty;
    delete out.frequency_penalty;
  }
  out.tools = sanitizeToolSchemas(body.tools);
  out.messages = repairToolPairs(convertReasoningDetails(body.messages));
  return out;
}
