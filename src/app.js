import http from 'node:http';
import fs from 'node:fs';
import crypto from 'node:crypto';
import { once } from 'node:events';
import { loadConfig, saveConfig, atomicWriteFile } from './config.js';
import { AccountStore } from './store.js';
import { TokenManager } from './token-manager.js';
import { AccountPool, computeAffinityKey } from './pool.js';
import { ModelCatalog } from './catalog.js';
import { WbAccountManager } from './wb-manager.js';
import { WbPool, classifyWbFailure } from './wb-pool.js';
import { WbModelCatalog } from './wb-catalog.js';
import { LaneLimiter } from './concurrency.js';
import { normalizeChatBody, resolveUpstreamModel } from './model-utils.js';
import { prepareWbChatBody, postWbChat, aggregateWbSseText } from './wb-chat.js';
import { createAdminHandler, readJsonBody, sendJson } from './admin-api.js';

function isLoopback(req) {
  const addr = req.socket?.remoteAddress || '';
  return addr === '127.0.0.1' || addr === '::1' || addr === '::ffff:127.0.0.1' || addr.startsWith('127.');
}

function plainHeaders(headers) {
  const out = {};
  headers.forEach((v, k) => { out[k.toLowerCase()] = v; });
  return out;
}

function extractUsage(obj) {
  return obj && obj.usage && typeof obj.usage === 'object' ? obj.usage : null;
}

/** Incremental SSE transformer: rewrites model name and collects usage. */
function createSseTransformer(requestedModel, rewriteModel) {
  let pending = '';
  const usageRef = { usage: null };
  const processLine = (rawLine, ending) => {
    const clean = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
    if (clean.startsWith('data:')) {
      const payload = clean.slice(5).replace(/^ /, '');
      if (payload && payload !== '[DONE]') {
        try {
          const obj = JSON.parse(payload);
          const u = extractUsage(obj);
          if (u) usageRef.usage = u;
          if (rewriteModel && requestedModel && obj && typeof obj === 'object' && obj.model) {
            obj.model = requestedModel;
            return `data: ${JSON.stringify(obj)}${ending}`;
          }
        } catch { /* forward non-JSON data unchanged */ }
      }
    }
    return `${clean}${ending}`;
  };
  return {
    usageRef,
    push(buf, flush = false) {
      pending += buf.toString('utf8');
      let out = '';
      let idx;
      while ((idx = pending.indexOf('\n')) !== -1) {
        const line = pending.slice(0, idx + 1);
        pending = pending.slice(idx + 1);
        out += processLine(line.slice(0, -1), '\n');
      }
      if (flush && pending) {
        out += processLine(pending, '');
        pending = '';
      }
      return Buffer.from(out, 'utf8');
    },
    end() {
      return this.push(Buffer.alloc(0), true);
    },
  };
}

function errorResponseObject(message, type, code) {
  return { error: { message, type: type || 'upstream_error', code: code || type || 'upstream_error' } };
}

function timeoutError(label) {
  const err = new Error(`${label} 超时`);
  err.name = 'TimeoutError';
  err.code = 'ETIMEDOUT';
  return err;
}

export function createProxyApp({ dataDir, config: presetConfig, fetchImpl = globalThis.fetch, workBuddyAutoStart = true } = {}) {
  const config = presetConfig || loadConfig(dataDir);
  // Legacy Kimi modules are kept only so older admin routes do not crash; routing uses WorkBuddy below.
  const store = new AccountStore({ dataDir, config, onSave: (cfg) => saveConfig(dataDir, cfg) });
  const tokens = new TokenManager({ store, upstreamConfig: config.upstream, fetchImpl });
  const pool = new AccountPool({ store, dataDir, poolConfig: config.pool });
  const catalog = new ModelCatalog({ store, tokens, fetchImpl });

  const wbManager = new WbAccountManager({ dataDir, config, fetchImpl });
  const wbPool = new WbPool({ wbManager, dataDir, poolConfig: config.pool });
  const wbLanes = new LaneLimiter({ defaultLimit: config.pool.maxConcurrencyPerAccount || 2 });
  wbPool.laneStats = (id) => wbLanes.stats(id);
  const wbCatalog = new WbModelCatalog({ wbManager, dataDir, fetchImpl, chatBase: config.workbuddy.chatBase || '' });
  if (workBuddyAutoStart) wbManager.init({ autoImportVault: true });

  const logs = [];
  const pushLog = (entry) => {
    logs.unshift(entry);
    if (logs.length > 200) logs.length = 200;
  };

  async function testAccount(acc) {
    const started = Date.now();
    try {
      const { token } = await tokens.getToken(acc);
      return { ok: true, latencyMs: Date.now() - started, message: '连接正常' };
    } catch (err) {
      return { ok: false, latencyMs: Date.now() - started, error: err.message || String(err) };
    }
  }

  async function refreshWbCatalog() {
    return wbCatalog.refresh();
  }

  let server = null;
  const getPort = () => {
    const addr = server?.address();
    return addr && typeof addr === 'object' ? addr.port : config.server.port;
  };

  const adminHandler = createAdminHandler({
    config, dataDir, store, pool, tokens, catalog, testAccount, wbManager, wbPool, wbCatalog, fetchImpl,
    getPort,
    getLogs: (n = 50) => logs.slice(0, n),
  });

  async function handleChatCompletions(req, res) {
    const requestId = crypto.randomBytes(6).toString('hex');
    const logEntry = {
      id: requestId, ts: Date.now(), requestedModel: '', model: '', stream: false,
      attempts: [], finalStatus: 0, finalAccountId: null, durationMs: 0,
    };
    const started = Date.now();

    let body;
    try {
      body = await readJsonBody(req, (config.server.maxBodyMiB || 64) * 1024 * 1024);
    } catch (err) {
      logEntry.finalStatus = err.status || 400;
      pushLog(logEntry);
      return sendJson(res, err.status || 400, errorResponseObject(err.message, 'invalid_request_error'));
    }

    const requestedModel = String(body.model || '');
    const upstreamModel = resolveUpstreamModel(config.models, requestedModel) || 'kimi-k3.2-flash';
    const modelInfo = wbCatalog.findModelInfo(upstreamModel);
    const normalizedBody = normalizeChatBody(config.models, body, requestedModel, upstreamModel, modelInfo);
    const wbBody = prepareWbChatBody(normalizedBody);
    const isStream = Boolean(body.stream);
    const lastMsg = Array.isArray(body.messages) ? body.messages[body.messages.length - 1] : null;
    const lastRole = lastMsg?.role || '';
    const affinityKey = computeAffinityKey(req.headers, body, upstreamModel);

    logEntry.requestedModel = requestedModel;
    logEntry.model = upstreamModel;
    logEntry.stream = isStream;

    // Ensure catalog is available so unknown models are caught early.
    if (!wbCatalog.hasUsableCatalog()) {
      try { await wbCatalog.refresh(); } catch { /* fallback model metadata below */ }
    }
    if (!wbCatalog.findModelInfo(upstreamModel)) {
      logEntry.finalStatus = 404;
      logEntry.durationMs = Date.now() - started;
      pushLog(logEntry);
      return sendJson(res, 404, errorResponseObject(`当前 WorkBuddy 模型目录中没有模型「${upstreamModel}」。请在软件面板刷新模型目录并重新勾选。`, 'invalid_request_error', 'model_not_found'));
    }

    const candidates = wbPool.getCandidates(upstreamModel, affinityKey, lastRole);
    if (!candidates.length) {
      const retryMs = wbPool.earliestCooldownMs();
      logEntry.finalStatus = 429;
      logEntry.durationMs = Date.now() - started;
      logEntry.poolExhausted = true;
      pushLog(logEntry);
      return sendJson(
        res, 429,
        errorResponseObject(`WorkBuddy 账号池当前无可用账号（共 ${wbManager.listPublic().length} 个账号，均在冷却/积分不足/已禁用或模型级限流暂停中）。最早恢复约 ${Math.ceil(retryMs / 1000)} 秒后。`, 'rate_limit_error', 'kcw_pool_exhausted'),
        { 'Retry-After': String(Math.max(1, Math.ceil(retryMs / 1000))), 'X-KCW-Pool-Exhausted': '1' },
      );
    }

    const clientAbort = new AbortController();
    res.on('close', () => { if (!res.writableEnded) clientAbort.abort(); });

    let lastError = { status: 503, body: null, message: 'WorkBuddy 上游请求失败', retryAfterSec: 0 };

    const sendUpstreamError = (status, message, kind, extraHeaders = {}) => {
      if (res.writableEnded || res.destroyed) return;
      res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', ...extraHeaders });
      res.end(JSON.stringify(errorResponseObject(message, kind, kind)));
    };

    for (let ci = 0; ci < candidates.length; ci += 1) {
      const acc = candidates[ci];
      const accName = acc.nickname || acc.accountId;
      let releaseLane = null;
      try {
        releaseLane = await wbLanes.acquire(acc.accountId, {
          limit: config.pool.maxConcurrencyPerAccount || 2,
          signal: clientAbort.signal,
          timeoutMs: config.pool.queueTimeoutMs || 90000,
        });
      } catch (laneErr) {
        if (laneErr.code === 'QUEUE_ABORTED' || clientAbort.signal.aborted) {
          logEntry.finalStatus = 499;
          logEntry.durationMs = Date.now() - started;
          pushLog(logEntry);
          try { res.destroy(); } catch { /* ignore */ }
          return;
        }
        logEntry.attempts.push({ accountId: acc.accountId, name: accName, outcome: 'queue_timeout', error: laneErr.message });
        lastError = { status: 429, body: null, message: `WorkBuddy 账号「${accName}」繁忙排队超时`, retryAfterSec: 20 };
        continue;
      }

      try {
        let token;
        try {
          token = await wbManager.ensureFreshToken(acc);
        } catch (err) {
          const cls = classifyWbFailure(401, err.message || '', {}, upstreamModel, config.pool);
          wbPool.recordFailure(acc, upstreamModel, cls);
          logEntry.attempts.push({ accountId: acc.accountId, name: accName, stage: 'token', status: 401, outcome: cls.kind, error: err.message, cooldownMs: cls.cooldownMs });
          lastError = { status: 401, body: null, message: `WorkBuddy 账号「${accName}」登录态获取/刷新失败: ${err.message}`, retryAfterSec: 0 };
          continue;
        }

        for (let authAttempt = 0; authAttempt < 2; authAttempt += 1) {
          const attemptStart = Date.now();
          const attemptRecord = { accountId: acc.accountId, name: accName, priority: acc.priority ?? 0 };
          const ctrl = new AbortController();
          const signal = AbortSignal.any([ctrl.signal, clientAbort.signal]);
          const headerTimeoutMs = config.pool.firstByteTimeoutMs || 120000;
          let timer = setTimeout(() => ctrl.abort(timeoutError('首字节')), headerTimeoutMs);
          let upstreamRes = null;
          let networkErr = null;
          try {
            upstreamRes = await postWbChat({ acc, token, body: wbBody, affinityKey, signal, fetchImpl, baseUrl: config.workbuddy.chatBase || '' });
          } catch (err) {
            networkErr = err;
          } finally {
            clearTimeout(timer);
          }
          logEntry.attempts.push(attemptRecord);

          if (networkErr || !upstreamRes) {
            attemptRecord.status = 0;
            attemptRecord.durationMs = Date.now() - attemptStart;
            attemptRecord.outcome = clientAbort.signal.aborted ? 'client_aborted' : 'network_error';
            if (clientAbort.signal.aborted) {
              logEntry.finalStatus = 499;
              logEntry.durationMs = Date.now() - started;
              pushLog(logEntry);
              try { res.destroy(); } catch { /* ignore */ }
              return;
            }
            const cls = classifyWbFailure(0, networkErr?.message || '网络错误', {}, upstreamModel, config.pool);
            attemptRecord.error = cls.message;
            attemptRecord.cooldownMs = cls.cooldownMs;
            wbPool.recordFailure(acc, upstreamModel, cls);
            lastError = { status: cls.httpStatus || 502, body: null, message: `WorkBuddy 账号「${accName}」连接失败: ${cls.message}`, retryAfterSec: cls.retryAfterSec || 0 };
            break;
          }

          if (upstreamRes.status === 401 && authAttempt === 0) {
            clearTimeout(timer);
            try { await upstreamRes.text(); } catch { /* ignore */ }
            attemptRecord.status = 401;
            attemptRecord.outcome = 'refresh_token_retry';
            try {
              token = await wbManager.ensureFreshToken(acc, { forceRefresh: true, failedToken: token });
              continue;
            } catch (err) {
              attemptRecord.error = `401 且刷新失败: ${err.message}`;
              attemptRecord.outcome = 'auth_failed';
              const cls = classifyWbFailure(401, err.message || 'token refresh failed', {}, upstreamModel, config.pool);
              attemptRecord.cooldownMs = cls.cooldownMs;
              wbPool.recordFailure(acc, upstreamModel, cls);
              lastError = { status: 401, body: null, message: `WorkBuddy 账号「${accName}」登录态失效且刷新失败: ${err.message}`, retryAfterSec: 0 };
              break;
            }
          }

          if (!upstreamRes.ok) {
            const errText = await upstreamRes.text().catch(() => '');
            clearTimeout(timer);
            const cls = classifyWbFailure(upstreamRes.status, errText, plainHeaders(upstreamRes.headers), upstreamModel, config.pool);
            attemptRecord.status = upstreamRes.status;
            attemptRecord.durationMs = Date.now() - attemptStart;
            attemptRecord.outcome = cls.kind;
            attemptRecord.error = cls.message.slice(0, 220);
            attemptRecord.cooldownMs = cls.shouldFailover ? cls.cooldownMs : 0;
            wbPool.recordFailure(acc, upstreamModel, cls);
            lastError = { status: cls.httpStatus || upstreamRes.status, body: errText, message: cls.message, retryAfterSec: cls.retryAfterSec || 0 };

            if (cls.shouldFailover) break;

            logEntry.finalStatus = cls.httpStatus || upstreamRes.status;
            logEntry.durationMs = Date.now() - started;
            pushLog(logEntry);
            const extra = {};
            if (cls.retryAfterSec) extra['Retry-After'] = String(cls.retryAfterSec);
            extra['X-KCW-Account'] = acc.accountId;
            extra['X-KCW-Failover'] = String(ci);
            sendUpstreamError(cls.httpStatus || upstreamRes.status, cls.message, cls.kind, extra);
            return;
          }

          // ---- 2xx upstream response ----
          if (isStream) {
            let reader = null;
            try {
              reader = upstreamRes.body.getReader();
              let firstTimer;
              const firstResult = await Promise.race([
                reader.read(),
                new Promise((_, reject) => {
                  firstTimer = setTimeout(() => {
                    try { reader.cancel(); } catch { /* ignore */ }
                    reject(timeoutError('流式首包'));
                  }, headerTimeoutMs);
                }).finally(() => clearTimeout(firstTimer)),
              ]);
              clearTimeout(timer);
              const pendingChunks = [];
              if (!firstResult.done && firstResult.value?.length) pendingChunks.push(Buffer.from(firstResult.value));

              const sse = createSseTransformer(requestedModel, config.models.preserveResponseModel);
              wbPool.recordSuccess(acc, upstreamModel, affinityKey, null);
              attemptRecord.status = upstreamRes.status;
              attemptRecord.durationMs = Date.now() - attemptStart;
              attemptRecord.outcome = 'ok_stream';
              logEntry.finalStatus = upstreamRes.status;
              logEntry.finalAccountId = acc.accountId;

              if (res.writableEnded || res.destroyed) {
                try { await reader.cancel(); } catch { /* ignore */ }
                return;
              }
              res.writeHead(upstreamRes.status, {
                'Content-Type': upstreamRes.headers.get('content-type') || 'text/event-stream; charset=utf-8',
                'Cache-Control': 'no-cache',
                Connection: 'keep-alive',
                'X-Accel-Buffering': 'no',
                'X-KCW-Account': acc.accountId,
                'X-KCW-Failover': String(ci),
              });
              const writeChunk = async (buf) => {
                if (!buf.length || res.writableEnded || res.destroyed) return;
                if (!res.write(buf)) await Promise.race([once(res, 'drain'), once(res, 'close')]);
              };
              for (const chunk of pendingChunks) await writeChunk(sse.push(chunk));

              const idleMs = config.pool.streamIdleTimeoutMs || 180000;
              while (true) {
                let idleTimer;
                const result = await Promise.race([
                  reader.read(),
                  new Promise((_, reject) => {
                    idleTimer = setTimeout(() => {
                      try { reader.cancel(); } catch { /* ignore */ }
                      reject(timeoutError('流式空闲'));
                    }, idleMs);
                  }).finally(() => clearTimeout(idleTimer)),
                ]);
                if (result.done) break;
                if (result.value?.length) await writeChunk(sse.push(Buffer.from(result.value)));
              }
              const tail = sse.end();
              if (tail && tail.length) await writeChunk(tail);
              if (!res.writableEnded && !res.destroyed) res.end();
              logEntry.durationMs = Date.now() - started;
              logEntry.usage = sse.usageRef.usage || undefined;
              pushLog(logEntry);
              return;
            } catch (streamErr) {
              clearTimeout(timer);
              if (reader) { try { await reader.cancel(); } catch { /* ignore */ } }
              if (clientAbort.signal.aborted) {
                logEntry.finalStatus = 499;
                logEntry.durationMs = Date.now() - started;
                pushLog(logEntry);
                try { res.destroy(); } catch { /* ignore */ }
                return;
              }
              if (res.headersSent) {
                logEntry.finalStatus = 200;
                logEntry.streamInterrupted = true;
                logEntry.error = streamErr.message;
                logEntry.durationMs = Date.now() - started;
                pushLog(logEntry);
                if (!res.writableEnded && !res.destroyed) res.end();
                return;
              }
              attemptRecord.outcome = 'stream_preflight_failed';
              attemptRecord.error = streamErr.message;
              const cls = classifyWbFailure(0, `流式首包失败: ${streamErr.message}`, {}, upstreamModel, config.pool);
              wbPool.recordFailure(acc, upstreamModel, cls);
              lastError = { status: cls.httpStatus || 502, body: null, message: `WorkBuddy 账号「${accName}」流式请求失败: ${cls.message}`, retryAfterSec: cls.retryAfterSec || 0 };
              break;
            }
          } else {
            // Non-stream client, always streamed upstream: aggregate the SSE into one JSON completion.
            const bodyTimeout = config.pool.nonStreamTimeoutMs || 300000;
            const nonStreamTimer = setTimeout(() => ctrl.abort(timeoutError('非流式响应')), bodyTimeout);
            try {
              const text = await upstreamRes.text();
              clearTimeout(nonStreamTimer);
              clearTimeout(timer);
              if (clientAbort.signal.aborted) {
                logEntry.finalStatus = 499;
                logEntry.durationMs = Date.now() - started;
                pushLog(logEntry);
                try { res.destroy(); } catch { /* ignore */ }
                return;
              }
              const ctype = upstreamRes.headers.get('content-type') || '';
              let resultJson;
              if (ctype.includes('text/event-stream') || text.startsWith('data:')) {
                resultJson = aggregateWbSseText(text, { requestedModel, fallbackModel: upstreamModel });
              } else {
                let obj;
                try { obj = JSON.parse(text); } catch { throw new Error(`WorkBuddy 返回非 JSON 响应: ${text.slice(0, 200)}`); }
                if (obj && obj.code !== undefined && obj.code !== 0 && !obj.choices) {
                  const err = new Error(obj.msg || obj.displayMsg || `WorkBuddy 业务错误 ${obj.code}`);
                  err.wbCode = obj.code;
                  err.wbBody = text;
                  throw err;
                }
                resultJson = obj;
                if (config.models.preserveResponseModel && resultJson && typeof resultJson === 'object') resultJson.model = requestedModel;
              }
              const outBuf = Buffer.from(JSON.stringify(resultJson), 'utf8');
              wbPool.recordSuccess(acc, upstreamModel, affinityKey, extractUsage(resultJson));
              attemptRecord.status = upstreamRes.status;
              attemptRecord.durationMs = Date.now() - attemptStart;
              attemptRecord.outcome = 'ok';
              logEntry.finalStatus = upstreamRes.status;
              logEntry.finalAccountId = acc.accountId;
              logEntry.usage = extractUsage(resultJson) || undefined;
              logEntry.durationMs = Date.now() - started;
              pushLog(logEntry);
              if (res.writableEnded || res.destroyed) return;
              res.writeHead(upstreamRes.status, {
                'Content-Type': 'application/json; charset=utf-8',
                'Content-Length': outBuf.length,
                'X-KCW-Account': acc.accountId,
                'X-KCW-Failover': String(ci),
              });
              res.end(outBuf);
              return;
            } catch (err) {
              clearTimeout(nonStreamTimer);
              clearTimeout(timer);
              if (clientAbort.signal.aborted) {
                logEntry.finalStatus = 499;
                logEntry.durationMs = Date.now() - started;
                pushLog(logEntry);
                try { res.destroy(); } catch { /* ignore */ }
                return;
              }
              const isBusiness = err.wbCode !== undefined;
              const cls = classifyWbFailure(isBusiness ? 200 : 0, err.wbBody || err.message || 'body error', {}, upstreamModel, config.pool);
              attemptRecord.outcome = isBusiness ? cls.kind : 'body_error';
              attemptRecord.error = cls.message.slice(0, 220);
              attemptRecord.cooldownMs = cls.shouldFailover ? cls.cooldownMs : 0;
              wbPool.recordFailure(acc, upstreamModel, cls);
              lastError = { status: cls.httpStatus || 502, body: null, message: cls.message, retryAfterSec: cls.retryAfterSec || 0 };
              if (cls.shouldFailover) break;
              logEntry.finalStatus = cls.httpStatus || 502;
              logEntry.durationMs = Date.now() - started;
              pushLog(logEntry);
              const extra = { 'X-KCW-Account': acc.accountId, 'X-KCW-Failover': String(ci) };
              if (cls.retryAfterSec) extra['Retry-After'] = String(cls.retryAfterSec);
              sendUpstreamError(cls.httpStatus || 502, cls.message, cls.kind, extra);
              return;
            }
          }
        }
      } finally {
        if (releaseLane) releaseLane();
      }
    }

    logEntry.finalStatus = lastError.status || 503;
    logEntry.durationMs = Date.now() - started;
    logEntry.exhausted = true;
    pushLog(logEntry);
    if (res.writableEnded || res.destroyed) return;
    const status = lastError.status || 503;
    const headers = { 'X-KCW-All-Failed': '1' };
    if (status === 429 || status === 503) {
      const retrySec = lastError.retryAfterSec || Math.max(5, Math.min(3600, Math.ceil(wbPool.earliestCooldownMs() / 1000)));
      headers['Retry-After'] = String(retrySec);
    }
    let bodyOut = null;
    if (lastError.body) {
      try { const j = JSON.parse(lastError.body); bodyOut = JSON.stringify(j); } catch { /* ignore non-JSON */ }
    }
    if (!bodyOut) bodyOut = JSON.stringify(errorResponseObject(`所有候选 WorkBuddy 账号均请求失败。最后错误: ${lastError.message}`, 'upstream_error', 'kcw_all_failed'));
    res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', ...headers });
    res.end(bodyOut);
  }

  server = http.createServer(async (req, res) => {
    let url;
    try { url = new URL(req.url || '/', 'http://127.0.0.1'); } catch { return sendJson(res, 400, { error: 'Bad URL' }); }

    if (req.method === 'OPTIONS') {
      res.writeHead(204, {
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Methods': 'GET,POST,DELETE,OPTIONS',
        'Access-Control-Allow-Headers': 'Content-Type,Authorization,X-Api-Key',
        'Access-Control-Max-Age': '600',
      });
      res.end();
      return;
    }

    try {
      if (url.pathname.startsWith('/admin')) {
        if (!isLoopback(req)) return sendJson(res, 403, { error: '管理面板仅允许本机回环访问' });
        const handled = await adminHandler(req, res, url);
        if (handled) return;
        return sendJson(res, 404, { error: 'Not found' });
      }

      // Loopback health endpoint (no key needed for local scripts/monitor).
      if (req.method === 'GET' && url.pathname === '/healthz') {
        if (!isLoopback(req) && !config.server.apiKey) return sendJson(res, 403, { error: 'Forbidden' });
        return sendJson(res, 200, { ok: true, service: 'kimi-cnt-workbuddy', upstream: 'workbuddy', accounts: wbPool.stats() });
      }

      // Auth for OpenAI-compatible endpoints.
      if (config.server.apiKey) {
        const auth = req.headers.authorization || '';
        const bearer = auth.startsWith('Bearer ') ? auth.slice(7).trim() : '';
        const apiKeyHeader = Array.isArray(req.headers['x-api-key']) ? req.headers['x-api-key'][0] : req.headers['x-api-key'];
        if (bearer !== config.server.apiKey && apiKeyHeader !== config.server.apiKey) {
          return sendJson(res, 401, errorResponseObject('Invalid API key', 'authentication_error', 'invalid_api_key'));
        }
      } else if (!isLoopback(req)) {
        return sendJson(res, 403, errorResponseObject('未设置 server.apiKey 时仅允许本机访问', 'authentication_error'));
      }

      if (req.method === 'GET' && url.pathname === '/') {
        return sendJson(res, 200, { ok: true, service: 'kimi-cnt-workbuddy', upstream: 'workbuddy', accounts: wbPool.stats() });
      }

      if (req.method === 'GET' && (url.pathname === '/v1/models' || url.pathname === '/models')) {
        return sendJson(res, 200, { object: 'list', data: wbCatalog.aggregated() });
      }

      if (req.method === 'POST' && (url.pathname === '/v1/chat/completions' || url.pathname === '/chat/completions')) {
        return await handleChatCompletions(req, res);
      }

      return sendJson(res, 404, errorResponseObject('Not found', 'invalid_request_error'));
    } catch (err) {
      if (!res.writableEnded) sendJson(res, 500, errorResponseObject(err.message || String(err), 'internal_error'));
    }
  });

  server.headersTimeout = Math.max(120000, (config.pool.firstByteTimeoutMs || 120000) + 10000);
  server.requestTimeout = 0;

  async function start({ host = config.server.host, port = config.server.port } = {}) {
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(port, host, () => { server.off('error', reject); resolve(); });
    });
    const addr = server.address();
    const actualPort = addr && typeof addr === 'object' ? addr.port : port;
    const publicHost = host === '0.0.0.0' || host === '::' ? '127.0.0.1' : host;
    try {
      atomicWriteFile(`${dataDir}/gateway.json`, `${JSON.stringify({ pid: process.pid, host: publicHost, port: actualPort, url: `http://${publicHost}:${actualPort}`, v1: `http://${publicHost}:${actualPort}/v1`, startedAt: Date.now() }, null, 2)}\n`);
    } catch { /* best-effort */ }
    // Warm the WorkBuddy model catalog when missing or stale (>30 minutes).
    if (wbCatalog.isStale() && wbManager.listAccounts().some((a) => a.enabled !== false && a.needsRelogin !== true)) {
      setImmediate(() => { wbCatalog.refresh().catch(() => {}); });
    }
    return addr;
  }

  async function close() {
    pool.flush();
    wbPool.flush();
    wbManager.dispose();
    try { fs.unlinkSync(`${dataDir}/gateway.json`); } catch { /* ignore */ }
    await new Promise((resolve) => {
      server.close(() => resolve());
      server.closeIdleConnections?.();
      server.closeAllConnections?.();
    });
  }

  return {
    server, config, store, pool, tokens, catalog, testAccount,
    wbManager, wbPool, wbCatalog, wbLanes, refreshWbCatalog,
    start, close, getPort, handleChatCompletions,
  };
}
