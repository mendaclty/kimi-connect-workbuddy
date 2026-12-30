// WorkBuddy upstream transport (login, token refresh, credits, check-in, benefits).
// Endpoint shapes verified against dsh-connect-workbuddy's upstream contract and live requests.

const API_PREFIX = '/v2/plugin';
export const WB_CN_CHAT_BASE = 'https://copilot.tencent.com';
export const WB_CN_BILLING_BASE = 'https://www.codebuddy.cn';
export const WB_GLOBAL_BASE = 'https://www.workbuddy.ai';
const APP_VERSION = '5.8.3';
const PRODUCT_UA = `WorkBuddy/${APP_VERSION} WorkBuddy/${APP_VERSION} CLI/2.161.0`;
const JSON_TIMEOUT_MS = 30000;

export function regionOfDomain(domain = '') {
  const lowered = String(domain || '').trim().toLowerCase();
  if (lowered === 'workbuddy.ai' || lowered.endsWith('.workbuddy.ai')) return 'global';
  if (lowered === 'codebuddy.ai' || lowered.endsWith('.codebuddy.ai')) return 'global';
  return 'cn';
}

export function globalBaseFor(domain = '') {
  const lowered = String(domain || '').trim().toLowerCase();
  if (lowered === 'codebuddy.ai' || lowered.endsWith('.codebuddy.ai')) return 'https://www.codebuddy.ai';
  return WB_GLOBAL_BASE;
}

export function originReferer(cred) {
  return regionOfDomain(cred.domain) === 'global' ? globalBaseFor(cred.domain) : WB_CN_BILLING_BASE;
}

export function chatBase(cred, cnBase = '') {
  if (regionOfDomain(cred.domain) === 'global') return globalBaseFor(cred.domain);
  return cnBase || WB_CN_CHAT_BASE;
}

export function billingBase(cred, cnBase = '') {
  if (regionOfDomain(cred.domain) === 'global') return globalBaseFor(cred.domain);
  return cnBase || WB_CN_BILLING_BASE;
}

function originHeaders(cred) {
  return {
    'User-Agent': PRODUCT_UA,
    'X-Requested-With': 'XMLHttpRequest',
    Origin: originReferer(cred),
    Referer: `${originReferer(cred)}/`,
  };
}

export function wbBillingHeaders(cred, cnBase = '') {
  void cnBase;
  const headers = {
    Authorization: `Bearer ${cred.accessToken}`,
    Accept: 'application/json',
    'Content-Type': 'application/json',
    'User-Agent': `WorkBuddy/${APP_VERSION}`,
    'X-Requested-With': 'XMLHttpRequest',
    'X-CodeBuddy-Request': '1',
    'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
    Origin: originReferer(cred),
    Referer: `${originReferer(cred)}/`,
  };
  if (cred.uid) headers['X-User-Id'] = cred.uid;
  if (cred.enterpriseId) {
    headers['X-Enterprise-Id'] = cred.enterpriseId;
    headers['X-Tenant-Id'] = cred.enterpriseId;
  }
  if (cred.domain) headers['X-Domain'] = cred.domain;
  return headers;
}

function wbRefreshHeaders(cred) {
  const headers = {
    ...originHeaders(cred),
    Accept: 'application/json, text/plain, */*',
    'X-Refresh-Token': cred.refreshToken,
    'X-Auth-Refresh-Source': 'workbuddy',
  };
  if (cred.enterpriseId) headers['X-Enterprise-Id'] = cred.enterpriseId;
  return headers;
}

export class WbUpstreamError extends Error {
  constructor(message, { status = 0, code = null, sessionDead = false, body = '' } = {}) {
    super(message);
    this.name = 'WbUpstreamError';
    this.status = status;
    this.code = code;
    this.sessionDead = sessionDead;
    this.body = body;
  }
}

async function parseEnvelope(response) {
  const text = await response.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* non-JSON */ }
  const code = json && typeof json.code === 'number' ? json.code : null;
  const msg = json?.msg || json?.message || text.slice(0, 300);
  const sessionDead =
    response.status === 401 ||
    code === 12153 ||
    text.includes('Offline user session not found');
  if (!response.ok || (code !== null && code !== 0) || !json) {
    throw new WbUpstreamError(`HTTP ${response.status}${code !== null ? ` / code ${code}` : ''}: ${msg || '请求失败'}`, {
      status: response.status,
      code,
      sessionDead,
      body: text.slice(0, 2000),
    });
  }
  return json.data && typeof json.data === 'object' ? json.data : {};
}

async function postJson(fetchImpl, url, headers, bodyObj) {
  const response = await fetchImpl(url, {
    method: 'POST',
    headers,
    body: JSON.stringify(bodyObj ?? {}),
    signal: AbortSignal.timeout(JSON_TIMEOUT_MS),
  });
  return parseEnvelope(response);
}

function firstString(source, keys) {
  for (const key of keys) {
    const v = source?.[key];
    if (typeof v === 'string' && v.trim()) return v.trim();
    if (typeof v === 'number' && Number.isFinite(v)) return String(v);
  }
  return '';
}

function expiryToMs(source, absoluteKeys, ttlKeys) {
  for (const key of absoluteKeys) {
    const v = source?.[key];
    const n = Number(v);
    if (Number.isFinite(n) && n > 0) return n > 1e11 ? n : n * 1000;
  }
  for (const key of ttlKeys) {
    const n = Number(source?.[key]);
    if (Number.isFinite(n) && n > 0) return Date.now() + n * 1000;
  }
  return 0;
}

function jwtIdentity(token) {
  try {
    const p = JSON.parse(Buffer.from(String(token).split('.')[1], 'base64url').toString('utf8'));
    return {
      sub: firstString(p, ['sub']),
      nickname: firstString(p, ['nickname']),
      uin: firstString(p, ['uin']),
      username: firstString(p, ['preferred_username', 'preferredUsername']),
    };
  } catch {
    return { sub: '', nickname: '', uin: '', username: '' };
  }
}

export class WbUpstreamClient {
  constructor({ fetchImpl = globalThis.fetch, cnBase = '' } = {}) {
    this.fetchImpl = fetchImpl;
    this.cnBase = cnBase;
  }

  // ---- OAuth website login (same flow as dsh-connect-workbuddy) ----
  async oauthStart({ region = 'cn', base = '' } = {}) {
    const baseUrl = String(region === 'cn' ? WB_CN_BILLING_BASE : base || WB_GLOBAL_BASE).trim().replace(/\/+$/, '');
    const data = await postJson(this.fetchImpl, `${baseUrl}${API_PREFIX}/auth/state?platform=workbuddy`, {
      'Content-Type': 'application/json',
      Accept: 'application/json',
    }, {});
    const state = firstString(data, ['state', 'State']);
    if (!state) throw new WbUpstreamError('WorkBuddy 登录服务未返回 state');
    const authUrl =
      firstString(data, ['authUrl', 'auth_url', 'url', 'Url']) ||
      `${baseUrl}/login?state=${encodeURIComponent(state)}`;
    return { base: baseUrl, state, authUrl };
  }

  async oauthPollToken({ base, state }) {
    const url = `${base}${API_PREFIX}/auth/token?state=${encodeURIComponent(state)}`;
    const response = await this.fetchImpl(url, {
      method: 'GET',
      headers: { Accept: 'application/json' },
      signal: AbortSignal.timeout(JSON_TIMEOUT_MS),
    });
    const text = await response.text();
    let doc = null;
    try { doc = JSON.parse(text); } catch { /* ignore */ }
    if (!doc) return null;
    const code = typeof doc.code === 'number' ? doc.code : -1;
    if (code !== 0 && code !== 200) return null;
    const data = doc.data && typeof doc.data === 'object' ? doc.data : {};
    const accessToken = firstString(data, ['accessToken', 'access_token', 'AccessToken']);
    if (!accessToken) return null;

    const domain = firstString(data, ['domain', 'Domain']);
    const headers = { Authorization: `Bearer ${accessToken}`, Accept: 'application/json' };
    if (domain) headers['X-Domain'] = domain;

    let profile = {};
    for (const profilePath of [`${API_PREFIX}/account`, `${API_PREFIX}/login/account`]) {
      try {
        const pr = await this.fetchImpl(`${base}${profilePath}`, {
          method: 'GET',
          headers,
          signal: AbortSignal.timeout(JSON_TIMEOUT_MS),
        });
        const pd = await pr.json();
        const candidate = pd?.data && typeof pd.data === 'object' ? pd.data : {};
        if (firstString(candidate, ['uid', 'Uid', 'userId', 'UserID'])) {
          profile = candidate;
          break;
        }
      } catch { /* try next profile endpoint */ }
    }
    const jwt = jwtIdentity(accessToken);
    const uid = firstString(profile, ['uid', 'Uid', 'userId', 'UserID']) || jwt.sub;
    if (!uid) throw new WbUpstreamError('登录成功但未获取到账号 uid，请稍后重试或改用导入方式');
    const nickname = firstString(profile, ['nickname', 'NickName', 'ScreenName']) || jwt.nickname || jwt.username || `账号 ${uid.slice(0, 8)}`;
    return {
      accessToken,
      refreshToken: firstString(data, ['refreshToken', 'refresh_token', 'RefreshToken']),
      expiresAtMs: expiryToMs(data, ['expiresAt', 'expires_at', 'expires_at_ms'], ['expiresIn', 'expires_in']) || Date.now() + 28 * 86400000,
      refreshExpiresAtMs: expiryToMs(data, ['refreshExpiresAt', 'refresh_expires_at'], ['refreshExpiresIn', 'refresh_expires_in']) || 0,
      domain: domain || firstString(profile, ['domain', 'Domain']),
      uid,
      nickname,
      uin: firstString(profile, ['uin', 'Uin']) || jwt.uin,
      enterpriseId: firstString(profile, ['enterpriseId', 'EnterpriseId']),
    };
  }

  async refreshToken(cred) {
    const url = `${chatBase(cred, this.cnBase)}/v2/plugin/auth/token/refresh`;
    const response = await this.fetchImpl(url, {
      method: 'POST',
      headers: wbRefreshHeaders(cred),
      signal: AbortSignal.timeout(JSON_TIMEOUT_MS),
    });
    const data = await parseEnvelope(response);
    const accessToken = typeof data.accessToken === 'string' ? data.accessToken : '';
    if (!accessToken) throw new WbUpstreamError('刷新响应缺少 accessToken，请重新登录');
    return {
      accessToken,
      refreshToken: typeof data.refreshToken === 'string' && data.refreshToken ? data.refreshToken : cred.refreshToken,
      expiresAtMs: expiryToMs(data, ['expiresAt', 'expires_at'], ['expiresIn', 'expires_in']) || Date.now() + 28 * 86400000,
      refreshExpiresAtMs: expiryToMs(data, ['refreshExpiresAt', 'refresh_expires_at'], ['refreshExpiresIn', 'refresh_expires_in']) || cred.refreshExpiresAtMs || 0,
      domain: typeof data.domain === 'string' && data.domain ? data.domain : cred.domain,
      lastRefreshTime: Date.now(),
    };
  }

  // ---- Check-in ----
  async fetchCheckinStatus(cred) {
    const data = await postJson(
      this.fetchImpl,
      `${billingBase(cred, this.cnBase)}/v2/billing/meter/checkin-activity-status`,
      wbBillingHeaders(cred),
      {},
    );
    const num = (k) => (typeof data[k] === 'number' ? data[k] : 0);
    return {
      active: data.active === true,
      todayCheckedIn: data.today_checked_in === true,
      streakDays: num('streak_days'),
      cumulativeDays: num('cumulative_days'),
      dailyCredit: num('daily_credit'),
      todayCredit: num('today_credit'),
      totalCredits: num('total_credits'),
      isStreakDay: data.is_streak_day === true,
      nextStreakDay: num('next_streak_day'),
      streakBonusCredit: num('streak_bonus_credit'),
      claimButtonText: typeof data.claim_button_text === 'string' ? data.claim_button_text : '',
    };
  }

  async claimDailyCheckin(cred) {
    const data = await postJson(
      this.fetchImpl,
      `${billingBase(cred, this.cnBase)}/v2/billing/meter/daily-checkin`,
      wbBillingHeaders(cred),
      {},
    );
    const num = (k) => (typeof data[k] === 'number' ? data[k] : 0);
    return { credit: num('credit'), streakDays: num('streak_days'), isStreakDay: data.is_streak_day === true };
  }

  // ---- Credits ----
  async fetchCredits(cred) {
    if (cred.enterpriseId) {
      const data = await postJson(
        this.fetchImpl,
        `${billingBase(cred, this.cnBase)}/billing/meter/get-enterprise-user-usage`,
        wbBillingHeaders(cred),
        {},
      );
      const wrapper = data && typeof data === 'object' ? data : {};
      const inner = wrapper.Data && typeof wrapper.Data === 'object' ? wrapper.Data : wrapper;
      const limit = Number(inner.limitNum);
      const used = Number(inner.credit);
      if (Number.isFinite(limit) && Number.isFinite(used)) {
        const remain = Math.max(0, limit - used);
        return {
          total: remain,
          expiringSoon: 0,
          packages: [{ packageName: '企业积分', remain, size: limit, monthly: true }],
        };
      }
      throw new WbUpstreamError('企业积分响应缺少余额字段');
    }

    const format = (date) => [
      date.getFullYear().toString().padStart(4, '0'),
      (date.getMonth() + 1).toString().padStart(2, '0'),
      date.getDate().toString().padStart(2, '0'),
    ].join('-') + ' ' + [
      date.getHours().toString().padStart(2, '0'),
      date.getMinutes().toString().padStart(2, '0'),
      date.getSeconds().toString().padStart(2, '0'),
    ].join(':');

    const now = new Date();
    const data = await postJson(
      this.fetchImpl,
      `${billingBase(cred, this.cnBase)}/v2/billing/meter/get-user-resource`,
      wbBillingHeaders(cred),
      {
        PageNumber: 1,
        PageSize: 100,
        ProductCode: 'p_tcaca',
        Status: [0, 3],
        PackageEndTimeRangeBegin: format(now),
        PackageEndTimeRangeEnd: format(new Date(now.getTime() + 3185136e6)),
      },
    );
    const responseWrapper = data.Response && typeof data.Response === 'object' ? data.Response : data;
    const inner = responseWrapper.Data && typeof responseWrapper.Data === 'object' ? responseWrapper.Data : responseWrapper;
    const rawAccounts = Array.isArray(inner.Accounts) ? inner.Accounts : [];
    const parseDate = (raw) => {
      if (typeof raw === 'number' && raw > 1e11) return raw;
      if (typeof raw === 'string' && raw.trim()) {
        const t = Date.parse(raw);
        if (!Number.isNaN(t)) return t;
      }
      return undefined;
    };
    const nowMs = Date.now();
    let total = 0;
    let expiringSoon = 0;
    let nearestExpiryMs;
    const packages = [];
    for (const a of rawAccounts) {
      if (!a || typeof a !== 'object') continue;
      const unitRaw = typeof a.CapacityUnit === 'string' ? a.CapacityUnit.trim().toLowerCase() : '';
      const sub = typeof a.SubProductCode === 'string' ? a.SubProductCode.toLowerCase() : '';
      if (unitRaw ? unitRaw !== 'credits' && unitRaw !== 'credit' : sub.includes('resource_points')) continue;
      const num = (k) => (typeof a[k] === 'number' ? a[k] : 0);
      const precise = (k) => {
        const raw = a[`${k}Precise`];
        const p = Number.parseFloat(raw);
        return raw !== undefined && raw !== null && raw !== '' && Number.isFinite(p) ? p : num(k);
      };
      const monthly = num('CapacityType') === 4;
      const size = precise('CycleCapacitySize') || precise('CapacitySize');
      const remain = a.CycleCapacityRemain !== undefined || a.CycleCapacityRemainPrecise !== undefined
        ? precise('CycleCapacityRemain')
        : precise('CapacityRemain');
      const cappedRemain = Math.max(0, remain);
      const cycleEndMs = parseDate(a.CycleEndTime);
      const expiresAtMs = monthly ? undefined : (parseDate(a.ExpiredTime) ?? cycleEndMs);
      if (!monthly && (cappedRemain <= 0 || (expiresAtMs !== undefined && expiresAtMs <= nowMs))) continue;
      total += cappedRemain;
      if (expiresAtMs !== undefined) {
        nearestExpiryMs = nearestExpiryMs === undefined ? expiresAtMs : Math.min(nearestExpiryMs, expiresAtMs);
        if (expiresAtMs - nowMs <= 2592e5) expiringSoon += cappedRemain;
      }
      packages.push({
        packageName: typeof a.PackageName === 'string' ? a.PackageName : '(未命名)',
        remain: cappedRemain,
        size,
        monthly,
        expiresAtMs,
      });
    }
    return { total: Math.round(total * 100) / 100, packages, expiringSoon: Math.round(expiringSoon * 100) / 100, nearestExpiryMs };
  }

  // ---- Extra benefits (compensation / gift) ----
  async fetchBenefits(cred) {
    const read = async (kind, path) => {
      try {
        const data = await postJson(this.fetchImpl, `${billingBase(cred, this.cnBase)}${path}`, wbBillingHeaders(cred), {});
        const num = (k) => (typeof data[k] === 'number' ? data[k] : 0);
        return { kind, active: data.active === true, claimed: data.claimed === true, creditNum: num('credit_num') };
      } catch {
        return null;
      }
    };
    const items = await Promise.all([
      read('compensation', '/billing/meter/compensation-status'),
      read('gift', '/billing/meter/gift-status'),
    ]);
    return items.filter(Boolean);
  }

  async claimBenefit(cred, kind) {
    const path = kind === 'compensation' ? '/billing/meter/claim-compensation' : '/billing/meter/claim-gift';
    await postJson(this.fetchImpl, `${billingBase(cred, this.cnBase)}${path}`, wbBillingHeaders(cred), {});
    return { kind, claimed: true };
  }
}
