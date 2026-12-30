import { upstreamModels } from './upstream.js';
import { FALLBACK_MODELS, toOpenAiModel } from './model-utils.js';

export class ModelCatalog {
  constructor({ store, tokens, fetchImpl = globalThis.fetch }) {
    this.store = store;
    this.tokens = tokens;
    this.fetchImpl = fetchImpl;
    this.byAccount = new Map();
  }

  async refreshForAccount(acc) {
    const baseUrl = this.tokens.baseUrlFor(acc);
    let { token } = await this.tokens.getToken(acc);
    let lastErr = null;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        const list = await upstreamModels({
          baseUrl,
          headers: this.tokens.buildHeaders(acc, token, false),
          fetchImpl: this.fetchImpl,
        });
        this.byAccount.set(acc.id, { models: list, fetchedAt: Date.now(), error: null });
        return list;
      } catch (err) {
        lastErr = err;
        if (attempt === 0 && acc.type === 'oauth' && /HTTP 401/.test(err.message)) {
          ({ token } = await this.tokens.getToken(acc, { forceRefresh: true, failedToken: token }));
          continue;
        }
        break;
      }
    }
    const prev = this.byAccount.get(acc.id);
    this.byAccount.set(acc.id, {
      models: prev?.models || [],
      fetchedAt: prev?.fetchedAt || 0,
      error: lastErr?.message || String(lastErr),
    });
    throw lastErr;
  }

  async refreshAll() {
    const results = await Promise.allSettled(
      this.store.list().filter((a) => a.enabled).map(async (acc) => {
        try {
          const list = await this.refreshForAccount(acc);
          return { accountId: acc.id, name: acc.name, ok: true, count: list.length };
        } catch (err) {
          return { accountId: acc.id, name: acc.name, ok: false, error: err.message };
        }
      }),
    );
    return results.map((r) => (r.status === 'fulfilled' ? r.value : { ok: false, error: String(r.reason) }));
  }

  findModelInfo(modelId) {
    for (const [accId, entry] of this.byAccount) {
      if (!this.store.get(accId)?.enabled) continue;
      const found = entry.models.find((m) => m.id === modelId);
      if (found) return found;
    }
    return FALLBACK_MODELS.find((m) => m.id === modelId) || null;
  }

  aggregated() {
    const map = new Map();
    const accounts = this.store.list().filter((a) => a.enabled);
    for (const acc of accounts) {
      const entry = this.byAccount.get(acc.id);
      if (!entry) continue;
      for (const m of entry.models) {
        if (!m?.id) continue;
        if (!map.has(m.id)) map.set(m.id, { info: m, accounts: [] });
        map.get(m.id).accounts.push(acc.name);
      }
    }
    if (map.size === 0) {
      return FALLBACK_MODELS.map((m) => toOpenAiModel(m, ['(缓存目录尚未刷新)']));
    }
    return [...map.values()].map(({ info, accounts: names }) => toOpenAiModel(info, names));
  }

  cacheStatus() {
    return this.store.list().map((acc) => {
      const e = this.byAccount.get(acc.id);
      return {
        accountId: acc.id,
        name: acc.name,
        enabled: acc.enabled,
        count: e?.models.length || 0,
        fetchedAt: e?.fetchedAt || null,
        error: e?.error || null,
      };
    });
  }
}
