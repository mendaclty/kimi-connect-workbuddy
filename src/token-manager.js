import fs from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';
import { createIdentityHeaders } from './identity.js';
import { isTokenFresh, OAuthError, refreshAccessToken } from './oauth.js';

export class AccountAuthError extends Error {
  constructor(message, code = 'account_auth_error') {
    super(message);
    this.name = 'AccountAuthError';
    this.code = code;
  }
}

async function acquireDirLock(lockPath, { timeoutMs = 15000, staleMs = 60000 } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (true) {
    try {
      fs.mkdirSync(lockPath, { recursive: false });
      try {
        fs.writeFileSync(`${lockPath}/owner.json`, JSON.stringify({ pid: process.pid, at: Date.now() }));
      } catch { /* ignore */ }
      let released = false;
      return () => {
        if (released) return;
        released = true;
        try { fs.rmSync(lockPath, { recursive: true, force: true }); } catch { /* ignore */ }
      };
    } catch (err) {
      if (err.code !== 'EEXIST') {
        // e.g. EPERM on shared dir: proceed unlocked after re-reading the file.
        return () => {};
      }
    }
    try {
      const st = fs.statSync(lockPath);
      if (Date.now() - st.mtimeMs > staleMs) {
        fs.rmSync(lockPath, { recursive: true, force: true });
        continue;
      }
    } catch { /* lock disappeared; retry immediately */ continue; }
    if (Date.now() >= deadline) return () => {};
    await sleep(180);
  }
}

export class TokenManager {
  constructor({ store, upstreamConfig, fetchImpl = globalThis.fetch, refreshMarginSec = 60 }) {
    this.store = store;
    this.upstreamConfig = upstreamConfig;
    this.fetchImpl = fetchImpl;
    this.refreshMarginSec = refreshMarginSec;
    this.inflight = new Map();
  }

  baseUrlFor(acc) {
    return String(acc.baseUrl || this.upstreamConfig.baseUrl).replace(/\/+$/, '');
  }

  isKimiUpstream(acc) {
    try {
      const host = new URL(this.baseUrlFor(acc)).hostname.toLowerCase();
      return host === 'api.kimi.com' || host === 'api.kimi.ai' || host.endsWith('.kimi.com');
    } catch {
      return true;
    }
  }

  buildHeaders(acc, token, stream = false) {
    const headers = {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
      Accept: stream ? 'text/event-stream, application/json' : 'application/json',
    };
    if (this.isKimiUpstream(acc)) {
      Object.assign(headers, createIdentityHeaders(this.upstreamConfig, acc));
      headers.Authorization = `Bearer ${token}`;
      headers.Accept = stream ? 'text/event-stream, application/json' : 'application/json';
      headers['Content-Type'] = 'application/json';
    }
    return headers;
  }

  async getToken(acc, { forceRefresh = false, failedToken = '' } = {}) {
    if (acc.type === 'apikey') {
      const secret = this.store.readSecret(acc);
      if (!secret?.api_key) throw new AccountAuthError(`账号「${acc.name}」未配置 API Key`, 'missing_api_key');
      return { token: secret.api_key, refreshed: false };
    }
    if (!forceRefresh) {
      const wire = this.store.readSecret(acc);
      if (isTokenFresh(wire, this.refreshMarginSec)) {
        return { token: wire.access_token, refreshed: false };
      }
    }
    const key = acc.id;
    if (this.inflight.has(key)) {
      return this.inflight.get(key);
    }
    const task = this._refreshSerialized(acc, { forceRefresh, failedToken })
      .finally(() => this.inflight.delete(key));
    this.inflight.set(key, task);
    return task;
  }

  async _refreshSerialized(acc, { forceRefresh, failedToken }) {
    const secretFile = this.store.secretPath(acc);
    const lockPath = `${secretFile}.refresh-lock`;
    const release = await acquireDirLock(lockPath);
    try {
      let wire = this.store.readSecret(acc);
      // Another process may have refreshed while we waited for the lock.
      if (wire && failedToken && wire.access_token !== failedToken && isTokenFresh(wire, 30)) {
        return { token: wire.access_token, refreshed: false };
      }
      if (!forceRefresh && isTokenFresh(wire, this.refreshMarginSec)) {
        return { token: wire.access_token, refreshed: false };
      }
      if (!wire?.refresh_token) {
        throw new AccountAuthError(`账号「${acc.name}」缺少 refresh_token，请重新登录`, 'missing_refresh_token');
      }
      const usedRefreshToken = wire.refresh_token;
      try {
        const next = await refreshAccessToken(
          {
            oauthHost: this.upstreamConfig.oauthHost,
            clientId: this.upstreamConfig.clientId,
            refreshToken: usedRefreshToken,
            headers: createIdentityHeaders(this.upstreamConfig, acc),
          },
          this.fetchImpl,
        );
        // Avoid overwriting a newer token written concurrently by Kimi Code or another proxy.
        const latest = this.store.readSecret(acc);
        if (latest && latest.refresh_token !== usedRefreshToken && isTokenFresh(latest, 30)) {
          return { token: latest.access_token, refreshed: false };
        }
        this.store.writeSecret(acc, next);
        return { token: next.access_token, refreshed: true };
      } catch (err) {
        // Refresh-token rotation race: re-read once; if someone else rotated the lineage, use it.
        if (err instanceof OAuthError && !err.retryable) {
          await sleep(250);
          const latest = this.store.readSecret(acc);
          if (latest?.refresh_token && latest.refresh_token !== usedRefreshToken && latest.access_token) {
            return { token: latest.access_token, refreshed: false };
          }
          throw new AccountAuthError(`账号「${acc.name}」OAuth 刷新失败 (${err.code}): ${err.message}`, err.code);
        }
        throw new AccountAuthError(`账号「${acc.name}」OAuth 刷新异常: ${err.message}`, err.code || 'network_error');
      }
    } finally {
      release();
    }
  }
}
