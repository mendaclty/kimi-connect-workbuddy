import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { atomicWriteFile } from './config.js';

function safeJson(text) {
  try { return JSON.parse(text); } catch { return null; }
}

function parseRetryAfterMs(value) {
  if (!value) return null;
  const sec = Number(value);
  if (Number.isFinite(sec) && sec >= 0) return sec * 1000;
  const ts = Date.parse(value);
  if (Number.isFinite(ts)) return Math.max(0, ts - Date.now());
  return null;
}

function extractResetMs(obj, text) {
  const candidates = [];
  const visit = (node, depth) => {
    if (!node || typeof node !== 'object' || depth > 4) return;
    for (const [k, v] of Object.entries(node)) {
      if (/^(resetTime|reset_at|resetAt|next_reset_time|retryAfterMs)$/i.test(k) && (typeof v === 'string' || typeof v === 'number')) {
        candidates.push(v);
      } else if (typeof v === 'object') {
        visit(v, depth + 1);
      }
    }
  };
  visit(obj, 0);
  for (const c of candidates) {
    if (typeof c === 'number') {
      if (c > 1e11) return Math.max(0, c - Date.now());
      if (c > 1e8) return Math.max(0, c * 1000 - Date.now());
      if (c >= 1 && c < 1e7) return c * 1000;
    }
    const ts = Date.parse(String(c));
    if (Number.isFinite(ts)) return Math.max(0, ts - Date.now());
  }
  const m = String(text).match(/reset(?:s|ting)?\s+(?:at\s+)?(\d{4}-\d{2}-\d{2}T[\d:.]+Z?)/i);
  if (m) {
    const ts = Date.parse(m[1]);
    if (Number.isFinite(ts)) return Math.max(0, ts - Date.now());
  }
  return null;
}

export function classifyUpstreamError(status, bodyText, headers = {}, model = '', poolCfg = {}) {
  const j = safeJson(bodyText);
  const errObj = j?.error && typeof j.error === 'object' ? j.error : j || {};
  const msg = String(
    errObj.message ||
      (typeof j?.error === 'string' ? j.error : '') ||
      j?.msg ||
      bodyText ||
      `HTTP ${status}`,
  ).slice(0, 500);
  const code = String(errObj.code || errObj.type || j?.code || '');
  const hay = `${msg} ${code}`.toLowerCase();
  const modelScope = poolCfg.modelCooldown !== false && model ? `model:${model}` : '*';

  // Explicit vendor risk-control / account restriction: never fan out this same
  // request to sibling accounts of the same upstream (risk-control isolation).
  if (
    /unusual activity|risk[_\s-]?control|风控|账号已被限制|账户已被限制|request has been blocked|for safety reasons.*account|account.*(banned|suspended|disabled for)|temporary ban|abuse/i.test(hay) ||
    (code && /^(11140|3012|410004)$/.test(code))
  ) {
    return {
      kind: 'risk_restricted',
      scope: '*',
      cooldownMs: poolCfg.riskCooldownMs ?? 2 * 3600 * 1000,
      shouldFailover: false,
      message: msg,
    };
  }
  if (status === 401) {
    return { kind: 'auth', scope: '*', cooldownMs: poolCfg.authCooldownMs ?? 300000, shouldFailover: true, message: msg };
  }
  if (
    status === 402 ||
    /insufficient_quota|quota_exhausted|insufficient balance|余额不足|额度不足|额度已用完|配额已用完/.test(hay)
  ) {
    return { kind: 'quota', scope: '*', cooldownMs: poolCfg.quotaCooldownMs ?? 300000, shouldFailover: true, message: msg };
  }
  if (status === 429) {
    const headerRetry = parseRetryAfterMs(headers['retry-after'] || headers.get?.('retry-after'));
    const resetRetry = extractResetMs(j, bodyText);
    const retryMs = headerRetry ?? resetRetry ?? poolCfg.cooldownMs ?? 60000;
    return {
      kind: 'rate_limit',
      scope: modelScope,
      cooldownMs: Math.max(5000, Math.min(retryMs, 6 * 3600 * 1000)),
      explicitRetry: headerRetry !== null || resetRetry !== null,
      shouldFailover: true,
      message: msg,
    };
  }
  if (status === 403) {
    return {
      kind: 'forbidden',
      scope: modelScope,
      cooldownMs: poolCfg.forbiddenCooldownMs ?? 120000,
      shouldFailover: true,
      message: msg,
    };
  }
  if (status === 404 || status === 400 || status === 422) {
    if (/model_not_found|model.*not.*(found|exist)|unsupported.*model|invalid model|model.*unavailable|not have access to.*model/.test(hay)) {
      return {
        kind: 'model_unavailable',
        scope: `model:${model}`,
        cooldownMs: 10 * 60 * 1000,
        shouldFailover: true,
        message: msg,
      };
    }
    return { kind: 'bad_request', scope: null, cooldownMs: 0, shouldFailover: false, message: msg };
  }
  if (status === 408 || status >= 500) {
    return {
      kind: 'upstream_error',
      scope: modelScope,
      cooldownMs: poolCfg.serverErrorCooldownMs ?? 30000,
      shouldFailover: true,
      message: msg,
    };
  }
  return { kind: 'http_error', scope: modelScope, cooldownMs: poolCfg.cooldownMs ?? 60000, shouldFailover: true, message: msg };
}

export function parseUsages(payload) {
  const lines = [];
  let minRemainingPct = null;
  const considerPct = (pct) => {
    if (pct === null || !Number.isFinite(pct)) return;
    const clamped = Math.max(0, Math.min(100, pct));
    minRemainingPct = minRemainingPct === null ? clamped : Math.min(minRemainingPct, clamped);
  };

  for (const key of ['limit5h', 'limit7d', 'monthTotal', 'monthCode']) {
    const item = payload?.[key];
    if (item && typeof item.usedRatio === 'number') {
      const ratio = item.usedRatio <= 1 ? item.usedRatio * 100 : item.usedRatio;
      const rem = Math.max(0, 100 - ratio);
      considerPct(rem);
      lines.push(`${key}: 已用 ${ratio.toFixed(1)}% / 剩 ${rem.toFixed(1)}%`);
    }
  }

  if (Array.isArray(payload?.limits)) {
    for (const item of payload.limits) {
      const w = item.window || {};
      const d = item.detail || {};
      const unit = String(w.timeUnit || '').toUpperCase();
      let minutes = Number(w.duration) || 0;
      if (unit.includes('HOUR')) minutes *= 60;
      else if (unit.includes('DAY')) minutes *= 1440;
      else if (unit.includes('SECOND')) minutes /= 60;
      const label = minutes >= 1440 ? `${(minutes / 1440).toFixed(minutes % 1440 ? 1 : 0)}天` : minutes >= 60 ? `${(minutes / 60).toFixed(minutes % 60 ? 1 : 0)}小时` : `${minutes}分钟`;
      const limit = Number(d.limit);
      const remaining = Number(d.remaining);
      let pct = null;
      if (Number.isFinite(limit) && limit > 0 && Number.isFinite(remaining)) {
        pct = (remaining / limit) * 100;
      }
      considerPct(pct);
      lines.push(`${label}窗口: ${d.remaining ?? '?'}/${d.limit ?? '?'}${pct !== null ? ` (剩 ${pct.toFixed(1)}%)` : ''}${d.resetTime ? ` 重置 ${d.resetTime}` : ''}`);
    }
  }

  const bw = payload?.booster_wallet?.balance;
  if (bw) {
    const amount = Number(bw.amount);
    const left = Number(bw.amountLeft);
    const pct = Number.isFinite(amount) && amount > 0 && Number.isFinite(left) ? (left / amount) * 100 : null;
    lines.push(`加油包余额比例: ${pct !== null ? `${pct.toFixed(2)}%` : `${bw.amountLeft}`}`);
  }

  return { remainingPercent: minRemainingPct, lines, fetchedAt: Date.now() };
}

function extractTextContent(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => (typeof part === 'string' ? part : part?.type === 'text' ? part.text : ''))
      .filter(Boolean)
      .join('\n');
  }
  return '';
}

export function computeAffinityKey(headers, body, resolvedModel) {
  for (const name of ['x-conversation-id', 'x-session-id', 'x-thread-id']) {
    const val = headers[name];
    if (typeof val === 'string' && val.trim()) return `h:${resolvedModel}:${val.trim()}`;
  }
  const firstUser = (body.messages || []).find((m) => m?.role === 'user');
  const text = extractTextContent(firstUser?.content).slice(0, 512);
  const hash = crypto.createHash('sha256').update(text).digest('hex').slice(0, 24);
  return `p:${resolvedModel}:${hash}`;
}

export class AccountPool {
  constructor({ store, dataDir, poolConfig }) {
    this.store = store;
    this.poolConfig = poolConfig;
    this.stateFile = path.join(dataDir, 'pool-state.json');
    this.states = {};
    this.sticky = new Map();
    this.saveTimer = null;
    this.loadState();
  }

  loadState() {
    try {
      if (fs.existsSync(this.stateFile)) {
        const parsed = JSON.parse(fs.readFileSync(this.stateFile, 'utf8'));
        this.states = parsed.states || {};
        for (const [k, v] of Object.entries(parsed.sticky || {})) {
          if (v.expiresAt > Date.now()) this.sticky.set(k, v);
        }
      }
    } catch {
      this.states = {};
    }
    for (const acc of this.store.config.accounts) this._ensureState(acc.id);
  }

  _ensureState(id) {
    if (!this.states[id]) {
      this.states[id] = {
        cooldowns: {},
        lastError: null,
        lastOkAt: null,
        successCount: 0,
        failCount: 0,
        requestCount: 0,
        promptTokens: 0,
        completionTokens: 0,
        quota: null,
      };
    }
    return this.states[id];
  }

  scheduleSave() {
    if (this.saveTimer) return;
    this.saveTimer = setTimeout(() => {
      this.saveTimer = null;
      try {
        atomicWriteFile(this.stateFile, `${JSON.stringify({ states: this.states, sticky: Object.fromEntries(this.sticky) }, null, 2)}\n`);
      } catch { /* best-effort */ }
    }, 400);
    this.saveTimer.unref?.();
  }

  flush() {
    if (this.saveTimer) {
      clearTimeout(this.saveTimer);
      this.saveTimer = null;
    }
    atomicWriteFile(this.stateFile, `${JSON.stringify({ states: this.states, sticky: Object.fromEntries(this.sticky) })}\n`);
  }

  pruneExpired() {
    const now = Date.now();
    for (const st of Object.values(this.states)) {
      for (const [scope, until] of Object.entries(st.cooldowns || {})) {
        if (until <= now) delete st.cooldowns[scope];
      }
    }
    for (const [k, v] of this.sticky.entries()) {
      if (v.expiresAt <= now) this.sticky.delete(k);
    }
  }

  cooldownRemainingMs(id, model) {
    const st = this._ensureState(id);
    const now = Date.now();
    const candidates = [];
    if (st.cooldowns['*'] > now) candidates.push(st.cooldowns['*']);
    if (model && st.cooldowns[`model:${model}`] > now) candidates.push(st.cooldowns[`model:${model}`]);
    return candidates.length ? Math.max(...candidates) - now : 0;
  }

  earliestCooldownMs() {
    this.pruneExpired();
    const now = Date.now();
    let min = Infinity;
    for (const st of Object.values(this.states)) {
      for (const until of Object.values(st.cooldowns || {})) {
        if (until > now) min = Math.min(min, until - now);
      }
    }
    return Number.isFinite(min) ? min : 60000;
  }

  isQuotaFloorBlocked(id) {
    const floor = Number(this.poolConfig.minQuotaRemainingPercent) || 0;
    if (floor <= 0) return false;
    const q = this.states[id]?.quota;
    if (!q || typeof q.remainingPercent !== 'number') return false;
    const maxAge = Math.max(this.poolConfig.quotaRefreshIntervalMs || 300000, 10 * 60 * 1000) * 2;
    if (Date.now() - q.fetchedAt > maxAge) return false;
    return q.remainingPercent < floor;
  }

  isAvailable(acc, model) {
    if (!acc.enabled) return false;
    if (this.cooldownRemainingMs(acc.id, model) > 0) return false;
    if (this.isQuotaFloorBlocked(acc.id)) return false;
    return true;
  }

  getCandidates(model, affinityKey = null, excludeIds = new Set(), lastRole = '') {
    this.pruneExpired();
    const sorted = this.store.list().filter((acc) => acc.enabled && !excludeIds.has(acc.id));
    const available = sorted.filter((acc) => this.isAvailable(acc, model));
    const mode = this.poolConfig.affinityMode || (this.poolConfig.sessionStickiness ? 'session' : 'order');
    // Within a tool loop (last message role === 'tool') always keep the bound
    // account when available, even in 'order' mode: a turn's reasoning chain
    // never jumps accounts mid-loop. 'session' mode also keeps it across turns.
    const keepSticky = mode === 'session' || lastRole === 'tool' || mode === 'turn';
    if (keepSticky && this.poolConfig.sessionStickiness !== false && affinityKey) {
      const bound = this.sticky.get(affinityKey);
      if (bound && bound.expiresAt > Date.now()) {
        const idx = available.findIndex((a) => a.id === bound.accountId);
        if (idx > 0) {
          const [acc] = available.splice(idx, 1);
          available.unshift(acc);
        }
      }
    }
    const configuredMax = Number(this.poolConfig.maxAccountsPerRequest) > 0
      ? Number(this.poolConfig.maxAccountsPerRequest)
      : Number(this.poolConfig.maxFailoverAccounts) || 3;
    return configuredMax > 0 ? available.slice(0, configuredMax) : available;
  }

  applyCooldown(accId, scope, durationMs) {
    if (!scope || durationMs <= 0) return;
    const st = this._ensureState(accId);
    const until = Date.now() + durationMs;
    if (!st.cooldowns[scope] || until > st.cooldowns[scope]) st.cooldowns[scope] = until;
    this.scheduleSave();
  }

  recordFailure(acc, model, classification) {
    const st = this._ensureState(acc.id);
    const now = Date.now();
    st.failCount += 1;
    let cooldownMs = classification.cooldownMs || 0;

    // Escalate repeated rate-limit / overload failures (30s -> 2m -> 10m -> 30m),
    // never overriding an explicit upstream Retry-After with a shorter time.
    if (classification.kind === 'rate_limit' || classification.kind === 'upstream_error') {
      st.rateStreak = now - (st.lastRateFailureAt || 0) < 15 * 60 * 1000 ? (st.rateStreak || 0) + 1 : 0;
      st.lastRateFailureAt = now;
      if (!classification.explicitRetry && cooldownMs > 0) {
        const base = Number(this.poolConfig.serverErrorCooldownMs) || 30000;
        const cap = Number(this.poolConfig.maxEscalatedCooldownMs) || 30 * 60 * 1000;
        const escalated = Math.min(cap, Math.max(cooldownMs, base * 2 ** Math.min(st.rateStreak, 5)));
        cooldownMs = escalated;
      }
    }

    st.lastError = {
      at: now,
      kind: classification.kind,
      message: classification.message,
      cooldownUntil: cooldownMs ? now + cooldownMs : null,
      scope: classification.scope || null,
    };
    if (cooldownMs > 0 && classification.scope) {
      this.applyCooldown(acc.id, classification.scope, cooldownMs);
    }
    this.scheduleSave();
  }

  recordSuccess(acc, model, affinityKey, usage) {
    const st = this._ensureState(acc.id);
    st.successCount += 1;
    st.lastOkAt = Date.now();
    st.rateStreak = 0;
    if (usage) {
      st.promptTokens += Number(usage.prompt_tokens || 0) || 0;
      st.completionTokens += Number(usage.completion_tokens || 0) || 0;
    }
    if (model) delete st.cooldowns[`model:${model}`];
    if (st.lastError?.scope === '*') delete st.cooldowns['*'];
    if (st.cooldowns['*'] && st.cooldowns['*'] <= Date.now()) delete st.cooldowns['*'];
    // Clear transient errors once the account succeeds again.
    if (st.lastError && !st.cooldowns['*'] && !st.cooldowns[`model:${model}`]) {
      st.lastError = null;
    }
    if (this.poolConfig.sessionStickiness && affinityKey) {
      this.sticky.set(affinityKey, {
        accountId: acc.id,
        expiresAt: Date.now() + (this.poolConfig.sessionTtlMs || 1800000),
      });
    }
    this.scheduleSave();
  }

  clearCooldowns(accId) {
    const st = this._ensureState(accId);
    st.cooldowns = {};
    st.lastError = null;
    this.scheduleSave();
  }

  setQuota(accId, quota) {
    this._ensureState(accId).quota = quota;
    this.scheduleSave();
  }

  summaryFor(acc, model = '') {
    const st = this._ensureState(acc.id);
    this.pruneExpired();
    const globalRemaining = Math.max(0, (st.cooldowns['*'] || 0) - Date.now());
    const modelRemaining = model ? Math.max(0, (st.cooldowns[`model:${model}`] || 0) - Date.now()) : 0;
    const activeUntilList = Object.values(st.cooldowns || {}).filter((until) => until > Date.now());
    const overallCooldownUntil = activeUntilList.length ? Math.max(...activeUntilList) : null;
    return {
      ...this.store.publicView(acc),
      cooling: overallCooldownUntil !== null || modelRemaining > 0,
      cooldownUntil: model ? (globalRemaining > 0 ? st.cooldowns['*'] : modelRemaining > 0 ? st.cooldowns[`model:${model}`] : null) : overallCooldownUntil,
      globalCooldownUntil: globalRemaining > 0 ? st.cooldowns['*'] : null,
      modelCooldowns: Object.fromEntries(
        Object.entries(st.cooldowns)
          .filter(([k, until]) => k.startsWith('model:') && until > Date.now())
          .map(([k, until]) => [k.slice(6), until]),
      ),
      quotaFloorBlocked: this.isQuotaFloorBlocked(acc.id),
      affinityMode: this.poolConfig.affinityMode,
      lanes: this.laneStats ? this.laneStats(acc.id) : undefined,
      available: this.isAvailable(acc, model || null),
      lastError: st.lastError,
      lastOkAt: st.lastOkAt,
      successCount: st.successCount,
      failCount: st.failCount,
      promptTokens: st.promptTokens,
      completionTokens: st.completionTokens,
      quota: st.quota,
    };
  }
}
