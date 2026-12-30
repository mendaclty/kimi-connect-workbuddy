import fs from 'node:fs';
import path from 'node:path';
import { atomicWriteFile } from './config.js';
import { WbUpstreamError, chatBase, originReferer } from './wb-upstream.js';
import { FALLBACK_MODELS, toOpenAiModel } from './model-utils.js';

const CATALOG_UA = 'WorkBuddy/5.8.3 WorkBuddy/5.8.3 CLI/2.161.0';
const ROUTER_IDS = new Set(['auto', 'fast', 'turbo']);
const MAX_MODELS_KEEP = 200;

export function parseCreditMultiplier(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value !== 'string') return undefined;
  const m = value.match(/x\s*([0-9]+(?:\.[0-9]+)?)/i) || value.match(/([0-9]+(?:\.[0-9]+)?)/);
  if (!m) return undefined;
  const n = Number(m[1]);
  return Number.isFinite(n) ? n : undefined;
}

export function normalizeWbModel(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const id = typeof raw.id === 'string' ? raw.id.trim() : '';
  if (!id || raw.disabled === true) return null;
  const input = Number(raw.maxInputTokens) || 0;
  const output = Number(raw.maxOutputTokens) || 0;
  if (input <= 0 || output <= 0) return null;
  const reasoning = raw.reasoning && typeof raw.reasoning === 'object' ? raw.reasoning : null;
  const supported = Array.isArray(reasoning?.supportedEfforts) ? reasoning.supportedEfforts.filter((x) => typeof x === 'string') : [];
  const effort = typeof reasoning?.defaultEffort === 'string' ? reasoning.defaultEffort : typeof reasoning?.effort === 'string' ? reasoning.effort : '';
  const name = typeof raw.name === 'string' && raw.name ? raw.name : id;
  const supportsImages = raw.disabledMultimodal === true ? false : raw.supportsImages === true;
  const multiplier = parseCreditMultiplier(raw.credits);
  return {
    id,
    name,
    display_name: name,
    provider: 'workbuddy',
    context_length: input,
    max_tokens: output,
    contextWindow: input,
    maxTokens: output,
    supports_image_in: supportsImages,
    supports_reasoning: Boolean(reasoning),
    supports_tool_call: raw.supportsToolCall !== false,
    supports_dynamic_tools: false,
    ...(reasoning ? {
      think_efforts: {
        support: true,
        valid_efforts: supported,
        default_effort: effort,
      },
      supports_thinking_type: reasoning.canDisableThinking === false ? 'only' : undefined,
      can_disable_thinking: reasoning.canDisableThinking !== false,
    } : {
      think_efforts: { support: false, valid_efforts: [], default_effort: '' },
    }),
    ...(multiplier !== undefined ? { credit_multiplier: multiplier } : {}),
    description: typeof raw.descriptionZh === 'string' ? raw.descriptionZh : typeof raw.descriptionEn === 'string' ? raw.descriptionEn : '',
    source: 'workbuddy',
  };
}

export function parseWbCatalogDocument(doc) {
  const data = doc && typeof doc === 'object' && doc.data && typeof doc.data === 'object' ? doc.data : doc;
  if (!data || typeof data !== 'object') return [];
  const rawModels = Array.isArray(data.models) ? data.models : [];
  const byId = new Map();
  for (const raw of rawModels) {
    const m = normalizeWbModel(raw);
    if (m) byId.set(m.id, m);
  }
  let cliIds = null;
  if (Array.isArray(data.agents)) {
    const cli = data.agents.find((a) => a && a.name === 'cli' && Array.isArray(a.models));
    if (cli) cliIds = cli.models.filter((x) => typeof x === 'string');
  }
  const ordered = [];
  const seen = new Set();
  const push = (id) => {
    if (ROUTER_IDS.has(id) || seen.has(id)) return;
    const m = byId.get(id);
    if (m) { seen.add(id); ordered.push(m); }
  };
  if (cliIds && cliIds.length) for (const id of cliIds) push(id);
  if (!ordered.length) for (const id of byId.keys()) push(id);
  return ordered.slice(0, MAX_MODELS_KEEP);
}

export async function fetchWbModels(cred, fetchImpl = globalThis.fetch, timeoutMs = 25000, baseUrl = '') {
  const base = String(baseUrl || chatBase(cred)).replace(/\/+$/, '');
  const url = `${base}/v3/config`;
  const headers = {
    Authorization: `Bearer ${cred.accessToken}`,
    Accept: 'application/json',
    Origin: originReferer(cred),
    Referer: `${originReferer(cred)}/`,
    'User-Agent': CATALOG_UA,
    'X-Requested-With': 'XMLHttpRequest',
    Connection: 'close',
  };
  if (cred.uid) headers['X-User-Id'] = cred.uid;
  if (cred.enterpriseId) {
    headers['X-Enterprise-Id'] = cred.enterpriseId;
    headers['X-Tenant-Id'] = cred.enterpriseId;
  }
  if (cred.domain) headers['X-Domain'] = cred.domain;

  const res = await fetchImpl(url, { method: 'GET', headers, signal: AbortSignal.timeout(timeoutMs) });
  const text = await res.text();
  let doc = null;
  try { doc = JSON.parse(text); } catch { /* non-JSON error page */ }
  if (!res.ok || !doc) {
    throw new WbUpstreamError(`WorkBuddy 模型目录请求失败 (HTTP ${res.status})`, {
      status: res.status,
      code: typeof doc?.code === 'number' ? doc.code : null,
      sessionDead: res.status === 401 || doc?.code === 12153,
      body: text.slice(0, 1000),
    });
  }
  if (typeof doc.code === 'number' && doc.code !== 0) {
    throw new WbUpstreamError(`WorkBuddy 模型目录业务错误 (code ${doc.code}): ${doc.msg || ''}`, {
      status: res.status,
      code: doc.code,
      sessionDead: doc.code === 12153,
      body: text.slice(0, 1000),
    });
  }
  return parseWbCatalogDocument(doc);
}

export class WbModelCatalog {
  constructor({ wbManager, dataDir, fetchImpl = globalThis.fetch, chatBase = '' }) {
    this.wbManager = wbManager;
    this.dataDir = dataDir;
    this.fetchImpl = fetchImpl;
    this.chatBase = chatBase || '';
    this.cacheFile = path.join(dataDir, 'wb', 'models-cache.json');
    this.models = [];
    this.fetchedAt = 0;
    this.fetchedAccountId = '';
    this.lastError = '';
    this._loadCache();
  }

  _loadCache() {
    try {
      const doc = JSON.parse(fs.readFileSync(this.cacheFile, 'utf8'));
      if (Array.isArray(doc.models) && doc.models.length) {
        this.models = doc.models;
        this.fetchedAt = doc.fetchedAt || 0;
        this.fetchedAccountId = doc.accountId || '';
      }
    } catch { /* no cache yet */ }
  }

  _saveCache() {
    try {
      atomicWriteFile(this.cacheFile, `${JSON.stringify({ models: this.models, fetchedAt: this.fetchedAt, accountId: this.fetchedAccountId }, null, 2)}\n`, 0o600);
    } catch { /* ignore */ }
  }

  hasUsableCatalog() {
    return this.models.length > 0;
  }

  isStale(maxAgeMs = 30 * 60 * 1000) {
    return !this.fetchedAt || Date.now() - this.fetchedAt > maxAgeMs;
  }

  clear() {
    this.models = [];
    this.fetchedAt = 0;
    this.fetchedAccountId = '';
    this.lastError = '';
    try { fs.unlinkSync(this.cacheFile); } catch { /* ignore */ }
  }

  /** Fetch catalog using enabled WorkBuddy accounts in priority order. */
  async refresh() {
    const accounts = this.wbManager.listAccounts().filter((a) => a.enabled !== false);
    const errors = [];
    for (const acc of accounts) {
      try {
        const models = await this.wbManager.withAuth(acc, (cred) => fetchWbModels(cred, this.fetchImpl, 25000, this.chatBase));
        if (!models.length) throw new Error('目录为空');
        this.models = models;
        this.fetchedAt = Date.now();
        this.fetchedAccountId = acc.accountId;
        this.lastError = '';
        this._saveCache();
        return { ok: true, accountId: acc.accountId, name: acc.nickname || acc.accountId, count: models.length, errors };
      } catch (err) {
        errors.push({ accountId: acc.accountId, name: acc.nickname || acc.accountId, error: err.message });
      }
    }
    this.lastError = errors.map((e) => `${e.name}: ${e.error}`).join('; ') || '没有可用的 WorkBuddy 账号';
    return { ok: false, errors, error: this.lastError, count: this.models.length };
  }

  getModels() {
    return this.models.length ? this.models : FALLBACK_MODELS;
  }

  findModelInfo(id) {
    return this.getModels().find((m) => m.id === id) || null;
  }

  aggregated() {
    return this.getModels().map((m) => toOpenAiModel(m));
  }

  status() {
    return {
      fetchedAt: this.fetchedAt || null,
      accountId: this.fetchedAccountId || null,
      count: this.models.length,
      lastError: this.lastError || null,
    };
  }
}
