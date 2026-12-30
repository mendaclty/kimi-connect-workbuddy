// WorkBuddy model helpers.
// The 4 primary models mirror the Kimi models visible in WorkBuddy's own model picker.
export const CORE_MODEL_IDS = ['kimi-k3.2-flash', 'kimi-k3.1-pro', 'kimi-k3-1', 'kimi-k2.8-preview'];

// Models previously written by older versions of this tool (Kimi Code upstream era)
// plus the current WorkBuddy model ids. Used only to prune stale entries this tool
// itself created in WorkBuddy's models.json; never touches user-authored models.
export const KNOWN_KIMI_MODEL_IDS = new Set([
  ...CORE_MODEL_IDS,
  'k3.2-flash', 'k3.1-pro', 'k3', 'kimi-for-coding',
  'k3.1-pro-highspeed', 'k3-256k', 'kimi-for-coding-highspeed',
  'kimi-k3.2-flash', 'kimi-k3.1-pro', 'kimi-k3-1', 'kimi-k2.8-preview',
  'kimi-k2.5', 'kimi-k2-thinking',
]);

export function isCoreModel(id) {
  return CORE_MODEL_IDS.includes(String(id || ''));
}

export function pickDefaultModelIds(models = []) {
  const ids = models.map((m) => m?.id).filter(Boolean);
  const cores = CORE_MODEL_IDS.filter((id) => ids.includes(id));
  return cores.length ? cores : ids.slice(0, 4);
}

export function friendlyDisplayName(modelInfo) {
  const raw = String(modelInfo?.name || modelInfo?.display_name || modelInfo?.id || '');
  return raw.replace(/\s*\(Retiring[^)]*\)\s*/i, '').trim() || String(modelInfo?.id || '');
}

export const FALLBACK_MODELS = [
  {
    id: 'kimi-k3.2-flash', name: 'Kimi-K3.2-Flash', display_name: 'Kimi-K3.2-Flash', provider: 'workbuddy',
    context_length: 1000000, max_tokens: 128000, supports_image_in: true, supports_reasoning: true,
    supports_tool_call: true, supports_thinking_type: 'only', credit_multiplier: 0.1,
    think_efforts: { support: true, valid_efforts: ['low', 'medium', 'high', 'xhigh', 'max'], default_effort: 'high' },
  },
  {
    id: 'kimi-k3.1-pro', name: 'Kimi-K3.1-Pro', display_name: 'Kimi-K3.1-Pro', provider: 'workbuddy',
    context_length: 1000000, max_tokens: 32000, supports_image_in: true, supports_reasoning: true,
    supports_tool_call: true, supports_thinking_type: 'only', credit_multiplier: 0.97,
    think_efforts: { support: true, valid_efforts: ['low', 'high', 'max'], default_effort: 'high' },
  },
  {
    id: 'kimi-k3-1', name: 'Kimi-K3', display_name: 'Kimi-K3', provider: 'workbuddy',
    context_length: 1000000, max_tokens: 32000, supports_image_in: true, supports_reasoning: true,
    supports_tool_call: true, credit_multiplier: 1.62,
    think_efforts: { support: true, valid_efforts: [], default_effort: 'medium' },
  },
  {
    id: 'kimi-k2.8-preview', name: 'Kimi-K2.8-Preview', display_name: 'Kimi-K2.8-Preview', provider: 'workbuddy',
    context_length: 1000000, max_tokens: 64000, supports_image_in: true, supports_reasoning: true,
    supports_tool_call: true, credit_multiplier: 0.77,
    think_efforts: { support: true, valid_efforts: ['low', 'high', 'max'], default_effort: 'high' },
  },
];

export function resolveUpstreamModel(modelsCfg, requestedModel) {
  const original = String(requestedModel || '').trim();
  if (!original) return original;
  const map = modelsCfg.map || {};
  if (map[original]) return map[original];
  let stripped = original;
  for (const prefix of ['kcw/', ...(modelsCfg.stripPrefixes || [])]) {
    while (prefix && stripped.startsWith(prefix)) stripped = stripped.slice(prefix.length);
  }
  return map[stripped] || stripped;
}

export function validEffortsFor(modelInfo) {
  const te = modelInfo?.think_efforts;
  if (te && Array.isArray(te.valid_efforts)) return te.valid_efforts.filter((x) => typeof x === 'string');
  const list = modelInfo?.reasoning?.effort?.valid || modelInfo?.reasoning?.supportedEfforts;
  if (Array.isArray(list)) return list.filter((x) => typeof x === 'string');
  if (te && te.support === false) return [];
  if (modelInfo?.supports_reasoning === false) return [];
  // Legacy fallback for generic descriptors without explicit reasoning metadata.
  return ['low', 'high', 'max'];
}

export function defaultEffortFor(modelInfo) {
  const valid = validEffortsFor(modelInfo);
  const d = modelInfo?.think_efforts?.default_effort || modelInfo?.reasoning?.defaultEffort || modelInfo?.reasoning?.effort || modelInfo?.default_effort;
  if (d && valid.includes(d)) return d;
  if (d && valid.length === 0) return d;
  return valid.includes('high') ? 'high' : (valid[0] || '');
}

export function normalizeChatBody(modelsCfg, body, requestedModel, upstreamModel, modelInfo) {
  const out = { ...body, model: upstreamModel };
  const effortMap = modelsCfg.effortMap || {};
  const valid = validEffortsFor(modelInfo);
  const defaultEffort = defaultEffortFor(modelInfo);

  if (out.thinking && typeof out.thinking === 'object' && out.thinking.type === 'disabled') {
    delete out.thinking;
    if (!out.reasoning_effort && valid.length) out.reasoning_effort = valid.includes('low') ? 'low' : valid[0];
  } else {
    delete out.thinking;
  }
  if (out.enable_thinking === false) {
    delete out.enable_thinking;
    if (!out.reasoning_effort && valid.length) out.reasoning_effort = valid.includes('low') ? 'low' : valid[0];
  } else {
    delete out.enable_thinking;
  }

  if (typeof out.reasoning_effort === 'string' && out.reasoning_effort) {
    let effort = out.reasoning_effort;
    if (valid.length) {
      if (!valid.includes(effort)) effort = effortMap[effort] || effort;
      if (!valid.includes(effort)) effort = defaultEffort || valid[0];
      out.reasoning_effort = effort;
    } else if (defaultEffort) {
      out.reasoning_effort = defaultEffort;
    } else {
      delete out.reasoning_effort;
    }
  } else if (!('reasoning_effort' in out) && modelInfo?.supports_reasoning === false) {
    delete out.reasoning_effort;
  }

  delete out.store;
  delete out.stream_options;
  return out;
}

export function contextWindowFor(modelInfo) {
  return (
    Number(modelInfo?.context_length) ||
    Number(modelInfo?.contextWindow) ||
    Number(modelInfo?.maxInputTokens) ||
    Number(modelInfo?.limit?.context) ||
    128000
  );
}

export function maxOutputFor(modelInfo) {
  return (
    Number(modelInfo?.max_tokens) ||
    Number(modelInfo?.maxTokens) ||
    Number(modelInfo?.maxOutputTokens) ||
    Number(modelInfo?.max_output_size) ||
    Number(modelInfo?.limit?.output) ||
    32000
  );
}

export function supportsImagesFor(modelInfo) {
  if (typeof modelInfo?.supports_image_in === 'boolean') return modelInfo.supports_image_in;
  if (Array.isArray(modelInfo?.modalities?.input)) return modelInfo.modalities.input.includes('image');
  return false;
}

export function toOpenAiModel(modelInfo, accountNames = []) {
  return {
    id: modelInfo.id,
    object: 'model',
    created: modelInfo.created || Math.floor(Date.now() / 1000),
    owned_by: 'workbuddy',
    display_name: modelInfo.display_name || modelInfo.name || modelInfo.id,
    friendly_name: friendlyDisplayName(modelInfo),
    core: isCoreModel(modelInfo.id),
    context_length: contextWindowFor(modelInfo),
    max_output_tokens: maxOutputFor(modelInfo),
    supports_image_in: supportsImagesFor(modelInfo),
    supports_reasoning: Boolean(modelInfo.supports_reasoning),
    ...(modelInfo.think_efforts ? { think_efforts: modelInfo.think_efforts } : {}),
    ...(modelInfo.credit_multiplier !== undefined ? { credit_multiplier: modelInfo.credit_multiplier } : {}),
    ...(accountNames.length ? { x_kcw_accounts: accountNames } : {}),
  };
}
