import { setTimeout as sleep } from 'node:timers/promises';

export class OAuthError extends Error {
  constructor(message, { code = 'oauth_error', status = 0, retryable = false, data = null } = {}) {
    super(message);
    this.name = 'OAuthError';
    this.code = code;
    this.status = status;
    this.retryable = retryable;
    this.data = data;
  }
}

export function tokenFromResponse(payload) {
  const accessToken = payload?.access_token;
  const refreshToken = payload?.refresh_token;
  const expiresIn = Number(payload?.expires_in);
  if (typeof accessToken !== 'string' || accessToken.length === 0) {
    throw new OAuthError('OAuth 响应缺少 access_token', { code: 'bad_response' });
  }
  if (typeof refreshToken !== 'string' || refreshToken.length === 0) {
    throw new OAuthError('OAuth 响应缺少 refresh_token', { code: 'bad_response' });
  }
  if (!Number.isFinite(expiresIn) || expiresIn <= 0) {
    throw new OAuthError('OAuth 响应缺少有效的 expires_in', { code: 'bad_response' });
  }
  return {
    access_token: accessToken,
    refresh_token: refreshToken,
    expires_at: Math.floor(Date.now() / 1000) + expiresIn,
    scope: typeof payload.scope === 'string' ? payload.scope : '',
    token_type: typeof payload.token_type === 'string' ? payload.token_type : 'Bearer',
    expires_in: expiresIn,
  };
}

export function isTokenFresh(wire, marginSec = 60, nowSec = Math.floor(Date.now() / 1000)) {
  return Boolean(
    wire &&
      typeof wire.access_token === 'string' &&
      wire.access_token.length > 0 &&
      typeof wire.expires_at === 'number' &&
      wire.expires_at - marginSec > nowSec,
  );
}

async function postForm(fetchImpl, url, params, headers, timeoutMs = 20000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetchImpl(url, {
      method: 'POST',
      headers: {
        ...headers,
        'Content-Type': 'application/x-www-form-urlencoded',
        Accept: 'application/json',
      },
      body: new URLSearchParams(params).toString(),
      signal: controller.signal,
    });
    const text = await response.text();
    let data = {};
    try {
      const parsed = JSON.parse(text);
      if (parsed && typeof parsed === 'object') data = parsed;
    } catch {
      // Keep raw text for diagnostics.
    }
    return { status: response.status, data, text };
  } finally {
    clearTimeout(timer);
  }
}

function errorFromResponse(status, data, fallbackText) {
  const code =
    (typeof data.error === 'string' && data.error) ||
    (data.error && typeof data.error.code === 'string' && data.error.code) ||
    `http_${status}`;
  const detail =
    data.error_description ||
    data.detail ||
    data.message ||
    (data.error && typeof data.error.message === 'string' ? data.error.message : '') ||
    fallbackText.slice(0, 300) ||
    code;
  const retryable = status >= 500 || status === 408 || status === 429;
  return new OAuthError(`HTTP ${status}: ${detail}`, { code, status, retryable, data });
}

export async function refreshAccessToken(
  { oauthHost, clientId, refreshToken, headers = {}, maxAttempts = 3 },
  fetchImpl = globalThis.fetch,
) {
  const url = `${String(oauthHost).replace(/\/+$/, '')}/api/oauth/token`;
  let lastError = null;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    let result;
    try {
      result = await postForm(fetchImpl, url, {
        client_id: clientId,
        grant_type: 'refresh_token',
        refresh_token: refreshToken,
      }, headers);
    } catch (err) {
      lastError = new OAuthError(`OAuth 刷新网络错误: ${err.message}`, {
        code: 'network_error',
        retryable: true,
      });
      if (attempt < maxAttempts) {
        await sleep(800 * 2 ** (attempt - 1));
        continue;
      }
      throw lastError;
    }
    if (result.status === 200 && result.data.access_token) {
      return tokenFromResponse(result.data);
    }
    const error = errorFromResponse(result.status, result.data, result.text);
    lastError = error;
    if (!error.retryable || attempt === maxAttempts) throw error;
    await sleep(800 * 2 ** (attempt - 1));
  }
  throw lastError;
}

export async function requestDeviceAuthorization(
  { oauthHost, clientId, headers = {} },
  fetchImpl = globalThis.fetch,
) {
  const url = `${String(oauthHost).replace(/\/+$/, '')}/api/oauth/device_authorization`;
  const result = await postForm(fetchImpl, url, { client_id: clientId }, headers);
  if (result.status !== 200) {
    throw errorFromResponse(result.status, result.data, result.text);
  }
  const d = result.data;
  if (!d.user_code || !d.device_code) {
    throw new OAuthError('设备授权响应缺少 user_code / device_code', {
      code: 'bad_response',
      data: d,
    });
  }
  return {
    userCode: d.user_code,
    deviceCode: d.device_code,
    verificationUri: d.verification_uri || '',
    verificationUriComplete: d.verification_uri_complete || d.verification_uri || '',
    expiresIn: Number(d.expires_in || 300),
    interval: Number(d.interval || 5),
  };
}

export async function pollDeviceToken(
  { oauthHost, clientId, deviceCode, headers = {} },
  fetchImpl = globalThis.fetch,
) {
  const url = `${String(oauthHost).replace(/\/+$/, '')}/api/oauth/token`;
  const result = await postForm(fetchImpl, url, {
    client_id: clientId,
    device_code: deviceCode,
    grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
  }, headers);
  if (result.status === 200 && result.data.access_token) {
    return { kind: 'success', token: tokenFromResponse(result.data) };
  }
  const errorCode = typeof result.data.error === 'string' ? result.data.error : '';
  if (errorCode === 'authorization_pending') return { kind: 'pending' };
  if (errorCode === 'slow_down') return { kind: 'slow_down' };
  if (result.status >= 500) {
    const err = errorFromResponse(result.status, result.data, result.text);
    return { kind: 'retryable_error', error: err.message };
  }
  return {
    kind: 'error',
    error: result.data.error_description || errorCode || `HTTP ${result.status}`,
    code: errorCode || `http_${result.status}`,
  };
}
