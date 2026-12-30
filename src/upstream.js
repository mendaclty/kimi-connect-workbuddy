export function joinEndpoint(baseUrl, suffix) {
  let base = String(baseUrl || '').trim().replace(/\/+$/, '');
  base = base.replace(/\/chat\/completions$/i, '');
  return `${base}${suffix}`;
}

export async function upstreamChat({ baseUrl, headers, body, signal, fetchImpl = globalThis.fetch }) {
  const url = joinEndpoint(baseUrl, '/chat/completions');
  return fetchImpl(url, {
    method: 'POST',
    headers,
    body: JSON.stringify(body),
    signal,
    redirect: 'error',
  });
}

export async function upstreamModels({ baseUrl, headers, fetchImpl = globalThis.fetch, timeoutMs = 20000 }) {
  const url = joinEndpoint(baseUrl, '/models');
  const { 'Content-Type': _contentType, ...getHeaders } = headers;
  const response = await fetchImpl(url, {
    method: 'GET',
    headers: { ...getHeaders, Accept: 'application/json' },
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!response.ok) {
    const text = await response.text();
    throw new Error(`GET /models HTTP ${response.status}: ${text.slice(0, 200)}`);
  }
  const data = await response.json();
  return Array.isArray(data.data) ? data.data : Array.isArray(data) ? data : [];
}

export async function upstreamUsages({ baseUrl, headers, fetchImpl = globalThis.fetch, timeoutMs = 20000 }) {
  const url = joinEndpoint(baseUrl, '/usages');
  const response = await fetchImpl(url, {
    method: 'GET',
    headers: {
      Authorization: headers.Authorization,
      Accept: 'application/json',
      ...(headers['User-Agent'] ? { 'User-Agent': headers['User-Agent'] } : {}),
    },
    signal: AbortSignal.timeout(timeoutMs),
  });
  const text = await response.text();
  let data = {};
  try { data = JSON.parse(text); } catch { /* ignore */ }
  if (!response.ok) {
    const err = new Error(data.message || data.error?.message || `HTTP ${response.status}`);
    err.status = response.status;
    err.body = text;
    throw err;
  }
  return data;
}
