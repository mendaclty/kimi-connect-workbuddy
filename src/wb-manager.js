import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { atomicWriteFile, saveConfig } from './config.js';
import { WbUpstreamClient, WbUpstreamError, regionOfDomain } from './wb-upstream.js';

function expiryToMs(obj, keys, ttlKeys) {
  for (const k of keys) {
    const n = Number(obj?.[k]);
    if (Number.isFinite(n) && n > 0) return n > 1e11 ? n : n * 1000;
  }
  for (const k of ttlKeys) {
    const n = Number(obj?.[k]);
    if (Number.isFinite(n) && n > 0) return Date.now() + n * 1000;
  }
  return 0;
}

function shortName(acc) {
  return acc.alias ? `${acc.alias} · ${acc.nickname || ''}` : acc.nickname || `账号 ${String(acc.uid).slice(0, 8)}`;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export class WbAccountManager {
  constructor({ dataDir, config, fetchImpl = globalThis.fetch, homeDir = os.homedir(), dshHome = process.env.DSH_HOME || null }) {
    this.dshHome = dshHome || path.join(homeDir, '.dsh');
    this.dataDir = dataDir;
    this.wbDir = path.join(dataDir, 'wb');
    this.accountsDir = path.join(this.wbDir, 'accounts');
    this.cacheFile = path.join(this.wbDir, 'status-cache.json');
    this.autoFile = path.join(this.wbDir, 'auto-state.json');
    this.config = config;
    this.homeDir = homeDir;
    this.client = new WbUpstreamClient({ fetchImpl, cnBase: config.workbuddy?.cnBase || '' });
    this.accounts = new Map();
    this.statusCache = new Map();
    this.refreshing = new Map();
    this.sessions = new Map();
    this.batch = { running: false, kind: '', total: 0, completed: 0, current: '', startedAt: null, finishedAt: null, results: [] };
    this.autoState = { lastRunDate: '', lastRunAt: null, lastSummary: '' };
    this.timer = null;
    this.initialTimer = null;
    this.refreshTimer = null;
    this.refreshInFlight = false;
    this.saveCacheTimer = null;

    fs.mkdirSync(this.accountsDir, { recursive: true });
    this._loadAll();
  }

  _loadAll() {
    for (const f of fs.readdirSync(this.accountsDir).filter((x) => x.endsWith('.json'))) {
      try {
        const rec = JSON.parse(fs.readFileSync(path.join(this.accountsDir, f), 'utf8'));
        if (rec?.accountId) this.accounts.set(rec.accountId, rec);
      } catch { /* skip corrupt file */ }
    }
    try {
      const cache = JSON.parse(fs.readFileSync(this.cacheFile, 'utf8'));
      for (const [k, v] of Object.entries(cache)) this.statusCache.set(k, v);
    } catch { /* ignore */ }
    try {
      this.autoState = { ...this.autoState, ...JSON.parse(fs.readFileSync(this.autoFile, 'utf8')) };
    } catch { /* ignore */ }
    // Assign default priorities to accounts created before priority existed.
    const list = [...this.accounts.values()].sort((a, b) => (b.addedAt || 0) - (a.addedAt || 0));
    list.forEach((acc, index) => {
      if (typeof acc.priority !== 'number' || !Number.isFinite(acc.priority)) {
        acc.priority = (list.length - index) * 10;
        this.saveAccount(acc);
      }
    });
  }

  saveAccount(acc) {
    acc.updatedAt = Date.now();
    atomicWriteFile(path.join(this.accountsDir, `${acc.accountId}.json`), `${JSON.stringify(acc, null, 2)}\n`, 0o600);
  }

  scheduleSaveCache() {
    if (this.saveCacheTimer) return;
    this.saveCacheTimer = setTimeout(() => {
      this.saveCacheTimer = null;
      const out = {};
      for (const [k, v] of this.statusCache) out[k] = v;
      try { atomicWriteFile(this.cacheFile, `${JSON.stringify(out, null, 2)}\n`, 0o600); } catch { /* ignore */ }
    }, 400);
    this.saveCacheTimer.unref?.();
  }

  saveAutoState() {
    atomicWriteFile(this.autoFile, `${JSON.stringify(this.autoState, null, 2)}\n`, 0o600);
  }

  publicAccount(acc) {
    if (!acc) return null;
    const now = Date.now();
    const st = this.statusCache.get(acc.accountId) || null;
    return {
      accountId: acc.accountId,
      region: acc.region || regionOfDomain(acc.domain),
      domain: acc.domain || '',
      uidShort: acc.uid ? `${String(acc.uid).slice(0, 8)}…` : '',
      nickname: acc.nickname || '',
      alias: acc.alias || '',
      name: shortName(acc),
      uin: acc.uin ? String(acc.uin) : '',
      hasEnterprise: Boolean(acc.enterpriseId),
      source: acc.source || 'oauth',
      enabled: acc.enabled !== false,
      autoCheckin: acc.autoCheckin !== false,
      readOnly: Boolean(acc.readOnly),
      needsRelogin: Boolean(acc.needsRelogin),
      renewable: Boolean(acc.refreshToken && !acc.readOnly),
      priority: typeof acc.priority === 'number' ? acc.priority : 100,
      addedAt: acc.addedAt,
      expiresAtMs: acc.expiresAtMs || 0,
      tokenExpired: Boolean(acc.expiresAtMs && acc.expiresAtMs <= now),
      status: st,
    };
  }

  nextPriority() {
    const priorities = [...this.accounts.values()].map((a) => (typeof a.priority === 'number' ? a.priority : 0));
    return priorities.length ? Math.min(...priorities) - 10 : 100;
  }

  /** Raw account records ordered by priority (highest first). Used by routing pool. */
  listAccounts() {
    return [...this.accounts.values()]
      .sort((a, b) => (b.priority ?? 0) - (a.priority ?? 0) || (a.addedAt || 0) - (b.addedAt || 0));
  }

  listPublic() {
    return this.listAccounts().map((a) => this.publicAccount(a));
  }

  // ---- Import existing accounts from dsh-connect-workbuddy's plaintext vault ----
  importFromPluginVault() {
    const dshHome = this.dshHome;
    const dirs = [
      path.join(dshHome, 'workbuddy-vault', 'cn'),
      path.join(dshHome, 'workbuddy-vault', 'global'),
    ];
    const files = [];
    for (const dir of dirs) {
      if (fs.existsSync(dir)) {
        for (const f of fs.readdirSync(dir).filter((x) => x.endsWith('.json'))) files.push(path.join(dir, f));
      }
    }
    let imported = 0;
    let updated = 0;
    for (const file of files) {
      try {
        const doc = JSON.parse(fs.readFileSync(file, 'utf8'));
        const auth = doc.auth && typeof doc.auth === 'object' ? doc.auth : doc;
        const accInfo = doc.account && typeof doc.account === 'object' ? doc.account : {};
        const accessToken = typeof auth.accessToken === 'string' ? auth.accessToken : '';
        if (!accessToken) continue;
        const domain = auth.domain || doc.domain || '';
        const region = regionOfDomain(domain || (file.includes('\\global\\') ? 'workbuddy.ai' : ''));
        const uid = String(accInfo.uid || doc.uid || doc.accountId || '');
        const expiresAtMs = expiryToMs(auth, ['expiresAt', 'expiresAtMs'], ['expiresIn']);
        const lastRefreshTime = Number(auth.lastRefreshTime || doc.refreshedAtMs || 0) || 0;
        const idSeed = `${region}:${uid || doc.accountId || accessToken.slice(-24)}`;
        const accountId = `wb_${crypto.createHash('sha256').update(idSeed).digest('hex').slice(0, 20)}`;
        const existing = this.accounts.get(accountId);

        if (!existing) {
          const rec = {
            accountId,
            region,
            domain,
            uid,
            nickname: String(accInfo.nickname || doc.nickname || `账号 ${String(uid).slice(0, 6)}`),
            uin: String(accInfo.uin || ''),
            enterpriseId: accInfo.enterpriseId || '',
            accessToken,
            refreshToken: typeof auth.refreshToken === 'string' ? auth.refreshToken : '',
            expiresAtMs,
            refreshExpiresAtMs: Number(auth.refreshExpiresAt || 0) || 0,
            lastRefreshTime,
            owner: 'plugin',
            readOnly: false,
            source: 'vault',
            sourceVaultPath: file,
            enabled: true,
            autoCheckin: true,
            alias: '',
            priority: this.nextPriority(),
            addedAt: Date.now(),
          };
          this.accounts.set(accountId, rec);
          this.saveAccount(rec);
          imported += 1;
        } else {
          // Adopt plugin's token only when its file is newer than ours.
          const sourceIsNewer =
            (lastRefreshTime && lastRefreshTime > (existing.lastRefreshTime || 0)) ||
            (!lastRefreshTime && expiresAtMs > (existing.expiresAtMs || 0)) ||
            (sourceVaultDiffersOnlyToken(existing, accessToken) && expiresAtMs >= (existing.expiresAtMs || 0) - 60000);
          existing.sourceVaultPath = file;
          if (sourceIsNewer && accessToken !== existing.accessToken) {
            existing.accessToken = accessToken;
            if (auth.refreshToken) existing.refreshToken = auth.refreshToken;
            existing.expiresAtMs = expiresAtMs || existing.expiresAtMs;
            existing.lastRefreshTime = lastRefreshTime || Date.now();
            this.saveAccount(existing);
            updated += 1;
          }
        }
      } catch { /* skip unreadable entry */ }
    }
    return { imported, updated, total: this.accounts.size };
  }

  // ---- Token refresh ----
  _adoptFromSourceVault(acc) {
    if (!acc.sourceVaultPath || !fs.existsSync(acc.sourceVaultPath)) return false;
    try {
      const doc = JSON.parse(fs.readFileSync(acc.sourceVaultPath, 'utf8'));
      const auth = doc.auth && typeof doc.auth === 'object' ? doc.auth : doc;
      const tok = auth.accessToken;
      const exp = expiryToMs(auth, ['expiresAt', 'expiresAtMs'], ['expiresIn']);
      const lastRef = Number(auth.lastRefreshTime || 0) || 0;
      if (typeof tok === 'string' && tok && tok !== acc.accessToken && exp > Date.now() + 60000) {
        if (lastRef >= (acc.lastRefreshTime || 0) - 60000) {
          acc.accessToken = tok;
          if (auth.refreshToken) acc.refreshToken = auth.refreshToken;
          if (exp) acc.expiresAtMs = exp;
          acc.lastRefreshTime = lastRef || Date.now();
          this.saveAccount(acc);
          return true;
        }
      }
    } catch { /* ignore */ }
    return false;
  }

  async ensureFreshToken(acc, { forceRefresh = false, failedToken = '' } = {}) {
    if (acc.readOnly) return acc.accessToken;
    const freshEnough = () => acc.accessToken && (!acc.expiresAtMs || acc.expiresAtMs - Date.now() > 120000);

    if (!forceRefresh && freshEnough()) return acc.accessToken;
    if (forceRefresh && failedToken && acc.accessToken !== failedToken && freshEnough()) return acc.accessToken;

    if (this.refreshing.has(acc.accountId)) return this.refreshing.get(acc.accountId);

    const task = (async () => {
      // Re-read our own disk file first in case another tab/process refreshed it.
      const diskFile = path.join(this.accountsDir, `${acc.accountId}.json`);
      try {
        if (fs.existsSync(diskFile)) {
          const disk = JSON.parse(fs.readFileSync(diskFile, 'utf8'));
          if (disk.accessToken && disk.accessToken !== acc.accessToken && (!disk.expiresAtMs || disk.expiresAtMs - Date.now() > 120000)) {
            acc.accessToken = disk.accessToken;
            if (disk.refreshToken) acc.refreshToken = disk.refreshToken;
            acc.expiresAtMs = disk.expiresAtMs || acc.expiresAtMs;
            return acc.accessToken;
          }
        }
      } catch { /* ignore */ }

      this._adoptFromSourceVault(acc);
      if (acc.accessToken && acc.expiresAtMs - Date.now() > 120000 && (!forceRefresh || acc.accessToken !== failedToken)) {
        if (!forceRefresh) return acc.accessToken;
        if (failedToken && acc.accessToken !== failedToken) return acc.accessToken;
      }

      if (!acc.refreshToken) {
        throw new WbUpstreamError(`WorkBuddy 账号「${shortName(acc)}」缺少 refreshToken，请重新登录`, { sessionDead: true });
      }
      try {
        const next = await this.client.refreshToken(acc);
        // Re-check source vault before overwriting (in case plugin rotated concurrently).
        const beforeToken = acc.accessToken;
        this._adoptFromSourceVault(acc);
        if (acc.accessToken !== beforeToken && acc.expiresAtMs - Date.now() > 120000) {
          return acc.accessToken;
        }
        Object.assign(acc, next);
        this.saveAccount(acc);
        return acc.accessToken;
      } catch (err) {
        if (this._adoptFromSourceVault(acc) && acc.expiresAtMs - Date.now() > 60000) return acc.accessToken;
        throw err;
      }
    })().finally(() => this.refreshing.delete(acc.accountId));

    this.refreshing.set(acc.accountId, task);
    return task;
  }

  async withAuth(acc, fn) {
    await this.ensureFreshToken(acc);
    try {
      return await fn(acc);
    } catch (err) {
      if (err instanceof WbUpstreamError && err.sessionDead && !acc.readOnly && acc.refreshToken) {
        const failedToken = acc.accessToken;
        await this.ensureFreshToken(acc, { forceRefresh: true, failedToken });
        return fn(acc);
      }
      throw err;
    }
  }

  // ---- OAuth website login (same flow as dsh-connect-workbuddy) ----
  async startOAuthLogin({ region = 'cn', base = '' } = {}) {
    const started = await this.client.oauthStart({ region, base });
    const loginId = `wbo_${crypto.randomBytes(16).toString('hex')}`;
    this.sessions.set(loginId, {
      loginId,
      region,
      base: started.base,
      state: started.state,
      verificationUri: started.authUrl,
      createdAt: Date.now(),
      expiresAtMs: Date.now() + 600000,
      nextPollAt: 0,
      status: 'pending',
      accountId: null,
      error: null,
    });
    return { loginId, verificationUri: started.authUrl, expiresIn: 600, region };
  }

  async pollOAuthLogin(loginId) {
    const s = this.sessions.get(loginId);
    if (!s) return { status: 'error', error: '登录会话不存在或已过期，请重新发起' };
    if (s.status === 'done') return { status: 'done', account: this.publicAccount(this.accounts.get(s.accountId)) };
    if (s.status === 'error') return { status: 'error', error: s.error };
    if (Date.now() > s.expiresAtMs) {
      s.status = 'error';
      s.error = '登录超时，请重新生成授权链接';
      return { status: 'error', error: s.error };
    }
    if (Date.now() < s.nextPollAt) return { status: 'pending' };
    s.nextPollAt = Date.now() + 1500;

    try {
      const info = await this.client.oauthPollToken({ base: s.base, state: s.state });
      if (!info) return { status: 'pending' };
      const region = info.domain ? regionOfDomain(info.domain) : s.region;
      const accountId = `wb_${crypto.createHash('sha256').update(`${region}:${info.uid}`).digest('hex').slice(0, 20)}`;
      let acc = this.accounts.get(accountId);
      if (acc) {
        // Re-login refreshes credentials and re-enables the account for routing.
        Object.assign(acc, info, { readOnly: false, enabled: true, needsRelogin: false });
      } else {
        acc = {
          accountId,
          region,
          ...info,
          owner: 'plugin',
          source: 'oauth',
          sourceVaultPath: '',
          enabled: true,
          autoCheckin: true,
          alias: '',
          priority: this.nextPriority(),
          addedAt: Date.now(),
        };
        this.accounts.set(accountId, acc);
      }
      this.saveAccount(acc);
      s.status = 'done';
      s.accountId = accountId;
      setImmediate(() => this.refreshAccountStatus(acc).catch(() => {}));
      return { status: 'done', account: this.publicAccount(acc) };
    } catch (err) {
      s.status = 'error';
      s.error = err.message || String(err);
      return { status: 'error', error: s.error };
    }
  }

  updateAccount(accountId, patch = {}) {
    const acc = this.accounts.get(accountId);
    if (!acc) throw new Error('WorkBuddy 账号不存在');
    for (const key of ['alias']) if (patch[key] !== undefined) acc[key] = String(patch[key]);
    for (const key of ['enabled', 'autoCheckin', 'readOnly']) {
      if (patch[key] !== undefined) acc[key] = Boolean(patch[key]);
    }
    if (patch.priority !== undefined) {
      const p = Number(patch.priority);
      if (!Number.isFinite(p)) throw new Error('priority 必须是数字');
      acc.priority = p;
    }
    this.saveAccount(acc);
    return this.publicAccount(acc);
  }

  reorder(orderedIds) {
    if (!Array.isArray(orderedIds)) throw new Error('orderedIds 必须是数组');
    const current = this.listAccounts();
    const known = new Set(current.map((a) => a.accountId));
    const clean = orderedIds.filter((id) => known.has(id));
    for (const acc of current) if (!clean.includes(acc.accountId)) clean.push(acc.accountId);
    clean.forEach((id, index) => {
      const acc = this.accounts.get(id);
      if (acc) {
        acc.priority = (clean.length - index) * 10;
        this.saveAccount(acc);
      }
    });
    return this.listPublic();
  }

  move(accountId, direction) {
    const current = this.listAccounts();
    const idx = current.findIndex((a) => a.accountId === accountId);
    if (idx === -1) throw new Error('WorkBuddy 账号不存在');
    const target = direction === 'up' ? idx - 1 : idx + 1;
    if (target < 0 || target >= current.length) return this.listPublic();
    const arr = [...current];
    [arr[idx], arr[target]] = [arr[target], arr[idx]];
    return this.reorder(arr.map((a) => a.accountId));
  }

  removeAccount(accountId) {
    const acc = this.accounts.get(accountId);
    if (!acc) return false;
    this.accounts.delete(accountId);
    this.statusCache.delete(accountId);
    try { fs.unlinkSync(path.join(this.accountsDir, `${accountId}.json`)); } catch { /* ignore */ }
    this.scheduleSaveCache();
    return true;
  }

  // ---- Status, check-in, benefits ----
  _storeStatus(acc, patch) {
    const prev = this.statusCache.get(acc.accountId) || {};
    this.statusCache.set(acc.accountId, { ...prev, ...patch, updatedAt: Date.now() });
    this.scheduleSaveCache();
  }

  async refreshAccountStatus(acc) {
    const isAuthDead = (err) => Boolean(err && (err.sessionDead || err.status === 401 || err.code === 12153 || err.code === 'invalid_grant'));
    try {
      const [checkin, credits, benefits] = await this.withAuth(acc, async (cred) => {
        const errors = [];
        const results = await Promise.allSettled([
          this.client.fetchCheckinStatus(cred).catch((e) => { errors.push(e); throw e; }),
          this.client.fetchCredits(cred).catch((e) => { errors.push(e); throw e; }),
          this.client.fetchBenefits(cred).catch((e) => { errors.push(e); throw e; }),
        ]);
        const authErr = errors.find(isAuthDead);
        // fetchBenefits swallows errors into [], so check any rejection for auth failure.
        if (authErr) throw authErr;
        return results.map((r) => (r.status === 'fulfilled' ? r.value : null));
      });
      if (acc.needsRelogin) {
        acc.needsRelogin = false;
        this.saveAccount(acc);
      }
      const trimmedCredits = credits ? { ...credits, packages: (credits.packages || []).slice(0, 12) } : undefined;
      this._storeStatus(acc, {
        checkin: checkin || undefined,
        credits: trimmedCredits,
        benefits: benefits || undefined,
        error: !checkin && !credits ? '状态与积分读取均失败' : null,
      });
      return this.statusCache.get(acc.accountId);
    } catch (err) {
      if (isAuthDead(err) && !acc.needsRelogin) {
        acc.needsRelogin = true;
        this.saveAccount(acc);
      }
      this._storeStatus(acc, { error: err.message });
      throw err;
    }
  }

  async refreshAllStatus({ skipNeedsRelogin = false } = {}) {
    const targets = [...this.accounts.values()].filter((a) => !skipNeedsRelogin || (a.needsRelogin !== true && a.enabled !== false));
    if (this.refreshInFlight && skipNeedsRelogin) return this.listPublic();
    if (skipNeedsRelogin) this.refreshInFlight = true;
    let idx = 0;
    const worker = async () => {
      while (idx < targets.length) {
        const acc = targets[idx++];
        try { await this.refreshAccountStatus(acc); } catch { /* recorded on status */ }
        await sleep(150);
      }
    };
    try {
      await Promise.all([worker(), worker(), worker()]);
    } finally {
      if (skipNeedsRelogin) this.refreshInFlight = false;
    }
    return this.listPublic();
  }

  async checkinOne(accountId, { claimBenefits = false } = {}) {
    const acc = this.accounts.get(accountId);
    if (!acc) throw new Error('WorkBuddy 账号不存在');
    let checkin = await this.withAuth(acc, (c) => this.client.fetchCheckinStatus(c));
    let claim = null;
    let result = 'already';
    let message = `今日已签到（连签 ${checkin.streakDays} 天）`;

    if (!checkin.todayCheckedIn) {
      claim = await this.withAuth(acc, (c) => this.client.claimDailyCheckin(c));
      result = 'claimed';
      message = `签到成功 +${claim.credit} 积分（连签 ${claim.streakDays} 天）`;
      // Re-read status after claiming, never trust stale status.
      try { checkin = await this.withAuth(acc, (c) => this.client.fetchCheckinStatus(c)); } catch { /* keep pre-read */ }
    }

    const claimedBenefits = [];
    if (claimBenefits) {
      try {
        const benefits = await this.withAuth(acc, (c) => this.client.fetchBenefits(c));
        for (const b of benefits) {
          if (b.active && !b.claimed) {
            try {
              await this.withAuth(acc, (c) => this.client.claimBenefit(c, b.kind));
              claimedBenefits.push(b.kind);
            } catch { /* skip failed campaign */ }
          }
        }
      } catch { /* benefits optional */ }
    }

    let credits = this.statusCache.get(accountId)?.credits;
    try {
      credits = await this.withAuth(acc, (c) => this.client.fetchCredits(c));
      credits = { ...credits, packages: (credits.packages || []).slice(0, 12) };
    } catch { /* keep previous credits */ }
    const benefitsNow = this.statusCache.get(accountId)?.benefits;

    this._storeStatus(acc, { checkin, credits, benefits: benefitsNow, lastCheckin: { at: Date.now(), result, message, credit: claim?.credit || 0 }, error: null });
    return { accountId, name: shortName(acc), status: result, message, credit: claim?.credit || 0, claim, checkin, claimedBenefits };
  }

  async runBatchCheckin({ accountIds = null, claimBenefits = false } = {}) {
    if (this.batch.running) return this.batch;
    const targets = accountIds?.length
      ? accountIds.map((id) => this.accounts.get(id)).filter(Boolean)
      : [...this.accounts.values()].filter((a) => a.enabled !== false && a.needsRelogin !== true);
    this.batch = {
      running: true,
      kind: 'checkin',
      total: targets.length,
      completed: 0,
      current: '',
      startedAt: Date.now(),
      finishedAt: null,
      results: [],
    };
    try {
      for (const acc of targets) {
        this.batch.current = shortName(acc);
        try {
          const row = await this.checkinOne(acc.accountId, { claimBenefits });
          this.batch.results.push(row);
        } catch (err) {
          this.batch.results.push({ accountId: acc.accountId, name: shortName(acc), status: 'failed', message: err.message });
          this._storeStatus(acc, { error: err.message });
        }
        this.batch.completed += 1;
        if (this.batch.completed < targets.length) await sleep(300);
      }
    } finally {
      this.batch.running = false;
      this.batch.finishedAt = Date.now();
      this.batch.current = '';
    }
    return this.batch;
  }

  startBatchCheckin(opts = {}) {
    if (!this.batch.running) {
      const run = this.runBatchCheckin(opts);
      if (opts.wait) return run;
    }
    return Promise.resolve(this.batch);
  }

  async claimBenefitsOne(accountId) {
    const acc = this.accounts.get(accountId);
    if (!acc) throw new Error('WorkBuddy 账号不存在');
    const benefits = await this.withAuth(acc, (c) => this.client.fetchBenefits(c));
    const claimed = [];
    for (const b of benefits) {
      if (b.active && !b.claimed) {
        await this.withAuth(acc, (c) => this.client.claimBenefit(c, b.kind));
        claimed.push(b.kind);
      }
    }
    const [benefitsAfter, credits] = await Promise.all([
      this.withAuth(acc, (c) => this.client.fetchBenefits(c)).catch(() => benefits),
      this.withAuth(acc, (c) => this.client.fetchCredits(c)).catch(() => this.statusCache.get(accountId)?.credits),
    ]);
    this._storeStatus(acc, { benefits: benefitsAfter, credits: credits ? { ...credits, packages: (credits.packages || []).slice(0, 12) } : credits });
    return { accountId, name: shortName(acc), claimed, message: claimed.length ? `已领取福利：${claimed.join('、')}` : '当前无可领取的新福利' };
  }

  // ---- Auto check-in scheduler ----
  configureAuto({ enabled, time, claimBenefits } = {}) {
    const cfg = this.config.workbuddy.autoCheckin || { enabled: false, time: '09:10', claimBenefits: false };
    if (enabled !== undefined) cfg.enabled = Boolean(enabled);
    if (time !== undefined) {
      const s = String(time).trim();
      if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(s)) throw new Error('自动签到时间格式应为 HH:mm');
      cfg.time = s;
    }
    if (claimBenefits !== undefined) cfg.claimBenefits = Boolean(claimBenefits);
    this.config.workbuddy.autoCheckin = cfg;
    saveConfig(this.dataDir, this.config);
    return cfg;
  }

  async tick(now = new Date()) {
    const cfg = this.config.workbuddy.autoCheckin;
    if (!cfg?.enabled) return null;
    const pad = (n) => String(n).padStart(2, '0');
    const today = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
    const hhmm = `${pad(now.getHours())}:${pad(now.getMinutes())}`;
    if (hhmm < cfg.time || this.autoState.lastRunDate === today || this.batch.running) return null;
    this.autoState.lastRunDate = today;
    this.saveAutoState();
    const batch = await this.runBatchCheckin({ claimBenefits: Boolean(cfg.claimBenefits) });
    const okCount = batch.results.filter((r) => r.status === 'claimed' || r.status === 'already').length;
    this.autoState.lastRunAt = Date.now();
    this.autoState.lastSummary = `完成 ${batch.results.length} 个账号（${okCount} 成功/已签）`;
    this.saveAutoState();
    return batch;
  }

  init({ autoImportVault = true } = {}) {
    if (autoImportVault) this.importFromPluginVault();
    this.timer = setInterval(() => this.tick().catch(() => {}), 30000);
    this.timer.unref?.();
    // Periodically refresh credits / check-in status in the background (skips accounts needing re-login).
    const refreshEveryMs = Math.max(300000, Number(this.config.pool?.quotaRefreshIntervalMs) || 300000);
    this.refreshTimer = setInterval(() => {
      this.refreshAllStatus({ skipNeedsRelogin: true }).catch(() => {});
    }, refreshEveryMs);
    this.refreshTimer.unref?.();
    this.initialTimer = setTimeout(() => {
      this.tick().catch(() => {});
      if (this.accounts.size) this.refreshAllStatus({ skipNeedsRelogin: true }).catch(() => {});
    }, 1500);
    this.initialTimer.unref?.();
  }

  dispose() {
    if (this.timer) clearInterval(this.timer);
    if (this.refreshTimer) clearInterval(this.refreshTimer);
    if (this.initialTimer) clearTimeout(this.initialTimer);
    if (this.saveCacheTimer) {
      clearTimeout(this.saveCacheTimer);
      this.saveCacheTimer = null;
    }
    try {
      const out = {};
      for (const [k, v] of this.statusCache) out[k] = v;
      atomicWriteFile(this.cacheFile, `${JSON.stringify(out)}\n`, 0o600);
    } catch { /* ignore */ }
  }
}

function sourceVaultDiffersOnlyToken(existing, accessToken) {
  return existing.accessToken !== accessToken && existing.source === 'vault';
}
