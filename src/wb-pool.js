import fs from 'node:fs';
import path from 'node:path';
import { atomicWriteFile } from './config.js';

function localized(value) {
  if (typeof value === 'string') return value;
  if (value && typeof value === 'object') {
    if (typeof value.zh === 'string') return value.zh;
    if (typeof value.en === 'string') return value.en;
  }
  return '';
}

function parseError(status, text) {
  let json = null;
  try { json = JSON.parse(text); } catch { /* HTML/plain */ }
  let code = null;
  if (json && typeof json === 'object') {
    const raw = json.code ?? json.error?.code ?? json.data?.code;
    if (typeof raw === 'number') code = raw;
    else if (typeof raw === 'string' && /^\d+$/.test(raw)) code = Number(raw);
  }
  const msg = String(
    localized(json?.displayMsg) || localized(json?.displayTips) || json?.msg || json?.message || json?.error?.message || text || `HTTP ${status}`,
  ).replace(/\s+/g, ' ').trim().slice(0, 400);
  return { code, msg, json };
}

function retryAfterMs(value) {
  if (!value) return null;
  const n = Number(value);
  if (Number.isFinite(n) && n >= 0) return n * 1000;
  const ts = Date.parse(value);
  return Number.isFinite(ts) ? Math.max(0, ts - Date.now()) : null;
}

/** Classify a WorkBuddy upstream failure for pool scheduling. */
export function classifyWbFailure(status, bodyText, headers = {}, model = '', cfg = {}) {
  const { code, msg } = parseError(status, bodyText);
  const hay = `${msg} ${bodyText || ''}`.toLowerCase();
  const modelScope = cfg.modelCooldown !== false && model ? `model:${model}` : '*';

  if (
    status === 402 || code === 14018 ||
    /insufficient credit|credit exhausted|credits exhausted|out of credit|no credit|quota exceeded|quota exhaust|credits? not enough|积分不足|额度不足|余额不足|积分用完|额度用尽|没有积分/.test(hay)
  ) {
    return {
      kind: 'quota', scope: '*', cooldownMs: cfg.quotaCooldownMs ?? 300000,
      shouldFailover: true, httpStatus: 429, message: msg || 'WorkBuddy 账号积分/额度不足',
    };
  }
  if (
    status === 401 || code === 12153 ||
    /offline user session not found|12153|refresh token/.test(hay)
  ) {
    return {
      kind: 'auth', scope: '*', cooldownMs: cfg.authCooldownMs ?? 300000,
      shouldFailover: true, httpStatus: 401, message: msg || 'WorkBuddy 登录态失效',
    };
  }
  if (code === 6004) {
    return {
      kind: 'cascade_limit', scope: model ? `model:${model}` : '*', cooldownMs: 5 * 60 * 1000,
      shouldFailover: false, httpStatus: 429, retryAfterSec: 300, pauseModelMs: 5 * 60 * 1000,
      message: msg || 'WorkBuddy 模型触发级联限流（6004），全池暂停该模型 5 分钟',
    };
  }
  if (code === 14003) {
    return {
      kind: 'model_busy', scope: model ? `model:${model}` : '*', cooldownMs: 30000,
      shouldFailover: false, httpStatus: 429, retryAfterSec: 30,
      message: msg || 'WorkBuddy 模型繁忙（14003），请稍后重试',
    };
  }
  if (code === 11102) {
    return {
      kind: 'model_not_found', scope: null, cooldownMs: 0,
      shouldFailover: false, httpStatus: 400, message: msg || 'WorkBuddy 上游不再提供该模型（11102）',
    };
  }
  if (code === 11158) {
    return {
      kind: 'model_tier', scope: null, cooldownMs: 0,
      shouldFailover: false, httpStatus: 403, message: msg || '当前 WorkBuddy 账号档位不可用该模型（11158）',
    };
  }
  if (code === 11140 && /restrict|suspend|bann|blocked|unusual activity|封禁|限制|冻结|风控|异常|违规/.test(hay)) {
    return {
      kind: 'risk_restricted', scope: '*', cooldownMs: cfg.riskCooldownMs ?? 2 * 3600 * 1000,
      shouldFailover: false, httpStatus: 403,
      message: msg || 'WorkBuddy 账号被风控限制（11140），已单独冷却，不再把同一请求扩散到其他账号',
    };
  }
  if (code === 11140 || code === 11128 || /unapproved channel|channel_?reject|渠道校验|content policy|内容安全/.test(hay)) {
    return {
      kind: 'policy_reject', scope: null, cooldownMs: 0,
      shouldFailover: false, httpStatus: 400, message: msg || `WorkBuddy 拒绝了该请求（${code || 'policy'}）`,
    };
  }
  if (status === 429) {
    const ra = retryAfterMs(headers['retry-after'] || headers.get?.('retry-after'));
    return {
      kind: 'rate_limit', scope: modelScope, cooldownMs: Math.max(5000, Math.min(ra ?? cfg.cooldownMs ?? 60000, 6 * 3600 * 1000)),
      explicitRetry: ra !== null, shouldFailover: true, httpStatus: 429, retryAfterSec: Math.ceil((ra ?? cfg.cooldownMs ?? 60000) / 1000),
      message: msg || 'WorkBuddy 上游限流',
    };
  }
  if (status === 403) {
    return {
      kind: 'forbidden', scope: modelScope, cooldownMs: cfg.forbiddenCooldownMs ?? 120000,
      shouldFailover: true, httpStatus: 403, message: msg || 'WorkBuddy 上游 403',
    };
  }
  if (status === 404) {
    return { kind: 'not_found', scope: null, cooldownMs: 0, shouldFailover: false, httpStatus: 404, message: msg || 'WorkBuddy 上游 404' };
  }
  if (status >= 500) {
    return {
      kind: 'upstream_error', scope: modelScope, cooldownMs: cfg.serverErrorCooldownMs ?? 30000,
      shouldFailover: true, httpStatus: 503, message: msg || `WorkBuddy 上游 ${status}`,
    };
  }
  if (status >= 400) {
    return { kind: 'bad_request', scope: null, cooldownMs: 0, shouldFailover: false, httpStatus: status, message: msg || `WorkBuddy 请求错误 ${status}` };
  }
  // status 0 / network
  return {
    kind: 'network', scope: modelScope, cooldownMs: cfg.serverErrorCooldownMs ?? 30000,
    shouldFailover: true, httpStatus: 502, message: msg || 'WorkBuddy 网络错误',
  };
}

export class WbPool {
  constructor({ wbManager, dataDir, poolConfig }) {
    this.wbManager = wbManager;
    this.poolConfig = poolConfig;
    this.stateFile = path.join(dataDir, 'wb', 'pool-state.json');
    this.states = {};
    this.modelPauses = {};
    this.sticky = new Map();
    this.saveTimer = null;
    this.laneStats = null;
    this._load();
  }

  _load() {
    try {
      const doc = JSON.parse(fs.readFileSync(this.stateFile, 'utf8'));
      this.states = doc.states || {};
      this.modelPauses = doc.modelPauses || {};
      for (const [k, v] of Object.entries(doc.sticky || {})) {
        if (v.expiresAt > Date.now()) this.sticky.set(k, v);
      }
    } catch { this.states = {}; this.modelPauses = {}; }
    for (const acc of this.wbManager.listAccounts()) this._ensure(acc.accountId);
  }

  _ensure(id) {
    if (!this.states[id]) {
      this.states[id] = { cooldowns: {}, lastError: null, lastOkAt: null, successCount: 0, failCount: 0, promptTokens: 0, completionTokens: 0, rateStreak: 0 };
    }
    return this.states[id];
  }

  scheduleSave() {
    if (this.saveTimer) return;
    this.saveTimer = setTimeout(() => {
      this.saveTimer = null;
      try { this.flush(); } catch { /* best effort */ }
    }, 500);
    this.saveTimer.unref?.();
  }

  flush() {
    if (this.saveTimer) { clearTimeout(this.saveTimer); this.saveTimer = null; }
    atomicWriteFile(this.stateFile, `${JSON.stringify({ states: this.states, sticky: Object.fromEntries(this.sticky), modelPauses: this.modelPauses }, null, 2)}\n`, 0o600);
  }

  pruneExpired() {
    const now = Date.now();
    for (const st of Object.values(this.states)) {
      for (const [scope, until] of Object.entries(st.cooldowns || {})) if (until <= now) delete st.cooldowns[scope];
    }
    for (const [model, until] of Object.entries(this.modelPauses)) if (until <= now) delete this.modelPauses[model];
    for (const [k, v] of this.sticky.entries()) if (v.expiresAt <= now) this.sticky.delete(k);
  }

  pauseModel(model, ms) {
    if (!model || !ms) return;
    this.modelPauses[model] = Math.max(this.modelPauses[model] || 0, Date.now() + ms);
    this.scheduleSave();
  }

  cooldownRemainingMs(id, model) {
    const st = this._ensure(id);
    const now = Date.now();
    let max = 0;
    if (st.cooldowns['*'] > now) max = Math.max(max, st.cooldowns['*'] - now);
    if (model && st.cooldowns[`model:${model}`] > now) max = Math.max(max, st.cooldowns[`model:${model}`] - now);
    return max;
  }

  earliestCooldownMs() {
    this.pruneExpired();
    const now = Date.now();
    let min = Infinity;
    for (const st of Object.values(this.states)) {
      for (const until of Object.values(st.cooldowns || {})) if (until > now) min = Math.min(min, until - now);
    }
    for (const until of Object.values(this.modelPauses)) if (until > now) min = Math.min(min, until - now);
    return Number.isFinite(min) ? min : 60000;
  }

  isAvailable(acc, model) {
    if (acc.enabled === false || acc.needsRelogin === true) return false;
    if (this.cooldownRemainingMs(acc.accountId, model) > 0) return false;
    return true;
  }

  getCandidates(model, affinityKey = null, lastRole = '') {
    this.pruneExpired();
    if (model && this.modelPauses[model] > Date.now()) return [];
    const sorted = this.wbManager.listAccounts();
    const available = sorted.filter((acc) => this.isAvailable(acc, model));
    const mode = this.poolConfig.affinityMode || (this.poolConfig.sessionStickiness !== false ? 'session' : 'order');
    const keepSticky = mode === 'session' || mode === 'turn' || lastRole === 'tool';
    if (keepSticky && this.poolConfig.sessionStickiness !== false && affinityKey) {
      const bound = this.sticky.get(affinityKey);
      if (bound && bound.expiresAt > Date.now()) {
        const idx = available.findIndex((a) => a.accountId === bound.accountId);
        if (idx > 0) {
          const [acc] = available.splice(idx, 1);
          available.unshift(acc);
        }
      }
    }
    const max = Number(this.poolConfig.maxAccountsPerRequest) > 0
      ? Number(this.poolConfig.maxAccountsPerRequest)
      : Number(this.poolConfig.maxFailoverAccounts) || 3;
    return max > 0 ? available.slice(0, max) : available;
  }

  applyCooldown(accId, scope, ms) {
    if (!scope || ms <= 0) return;
    const st = this._ensure(accId);
    const until = Date.now() + ms;
    if (!st.cooldowns[scope] || until > st.cooldowns[scope]) st.cooldowns[scope] = until;
    this.scheduleSave();
  }

  recordFailure(acc, model, cls) {
    const st = this._ensure(acc.accountId);
    const now = Date.now();
    st.failCount += 1;
    let cooldownMs = cls.cooldownMs || 0;
    if ((cls.kind === 'rate_limit' || cls.kind === 'upstream_error' || cls.kind === 'network') && cooldownMs > 0) {
      st.rateStreak = now - (st.lastRateFailureAt || 0) < 15 * 60 * 1000 ? (st.rateStreak || 0) + 1 : 0;
      st.lastRateFailureAt = now;
      if (!cls.explicitRetry) {
        const base = Number(this.poolConfig.serverErrorCooldownMs) || 30000;
        const cap = Number(this.poolConfig.maxEscalatedCooldownMs) || 30 * 60 * 1000;
        cooldownMs = Math.min(cap, Math.max(cooldownMs, base * 2 ** Math.min(st.rateStreak, 5)));
      }
    }
    st.lastError = { at: now, kind: cls.kind, message: cls.message, cooldownUntil: cooldownMs ? now + cooldownMs : null, scope: cls.scope || null };
    if (cooldownMs > 0 && cls.scope) this.applyCooldown(acc.accountId, cls.scope, cooldownMs);
    if (cls.pauseModelMs && model) this.pauseModel(model, cls.pauseModelMs);
    this.scheduleSave();
  }

  recordSuccess(acc, model, affinityKey, usage) {
    const st = this._ensure(acc.accountId);
    st.successCount += 1;
    st.lastOkAt = Date.now();
    st.rateStreak = 0;
    if (usage) {
      st.promptTokens += Number(usage.prompt_tokens || 0) || 0;
      st.completionTokens += Number(usage.completion_tokens || 0) || 0;
    }
    if (model) {
      delete st.cooldowns[`model:${model}`];
      if (st.lastError?.scope === `model:${model}`) st.lastError = null;
    }
    if (st.lastError?.scope === '*' && (!st.cooldowns['*'] || st.cooldowns['*'] <= Date.now())) st.lastError = null;
    if (this.poolConfig.sessionStickiness !== false && affinityKey) {
      this.sticky.set(affinityKey, { accountId: acc.accountId, expiresAt: Date.now() + (this.poolConfig.sessionTtlMs || 1800000) });
    }
    this.scheduleSave();
  }

  clearCooldowns(accountId) {
    const st = this._ensure(accountId);
    st.cooldowns = {};
    st.lastError = null;
    st.rateStreak = 0;
    this.scheduleSave();
  }

  summaryFor(acc, model = '') {
    const st = this._ensure(acc.accountId);
    this.pruneExpired();
    const now = Date.now();
    const globalRemaining = Math.max(0, (st.cooldowns['*'] || 0) - now);
    const modelRemaining = model ? Math.max(0, (st.cooldowns[`model:${model}`] || 0) - now) : 0;
    const activeUntil = Object.values(st.cooldowns || {}).filter((u) => u > now);
    const overall = activeUntil.length ? Math.max(...activeUntil) : null;
    const base = this.wbManager.publicAccount(acc);
    return {
      ...base,
      cooling: overall !== null,
      cooldownUntil: model ? (globalRemaining > 0 ? st.cooldowns['*'] : modelRemaining > 0 ? st.cooldowns[`model:${model}`] : null) : overall,
      globalCooldownUntil: globalRemaining > 0 ? st.cooldowns['*'] : null,
      modelCooldowns: Object.fromEntries(
        Object.entries(st.cooldowns)
          .filter(([k, until]) => k.startsWith('model:') && until > now)
          .map(([k, until]) => [k.slice(6), until]),
      ),
      lanes: this.laneStats ? this.laneStats(acc.accountId) : undefined,
      poolAvailable: this.isAvailable(acc, model || null),
      lastError: st.lastError,
      lastOkAt: st.lastOkAt,
      successCount: st.successCount,
      failCount: st.failCount,
      promptTokens: st.promptTokens,
      completionTokens: st.completionTokens,
    };
  }

  summaries(model = '') {
    return this.wbManager.listAccounts().map((acc) => this.summaryFor(acc, model));
  }

  stats() {
    this.pruneExpired();
    const accounts = this.wbManager.listAccounts();
    const enabled = accounts.filter((a) => a.enabled !== false);
    const available = enabled.filter((a) => this.isAvailable(a, null));
    const needsRelogin = accounts.filter((a) => a.needsRelogin === true).length;
    const cooling = enabled.filter((a) => a.needsRelogin !== true && this.cooldownRemainingMs(a.accountId, null) > 0).length;
    return {
      total: accounts.length,
      enabled: enabled.length,
      available: available.length,
      cooling,
      needsRelogin,
      pausedModels: { ...this.modelPauses },
      earliestCooldownMs: this.earliestCooldownMs(),
    };
  }
}
