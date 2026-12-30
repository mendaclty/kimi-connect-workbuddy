import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { atomicWriteFile, saveConfig } from './config.js';
import { pollDeviceToken, requestDeviceAuthorization } from './oauth.js';
import { createIdentityHeaders } from './identity.js';
import { parseUsages } from './pool.js';
import { upstreamModels, upstreamUsages } from './upstream.js';
import { buildWorkBuddyCustomModel, installWorkBuddyModels } from './workbuddy.js';
import { PROJECT_ROOT } from './config.js';
import { pickDefaultModelIds } from './model-utils.js';
import {
  ensureLocalApiKey, getKimiIntegrationStatus, installKimiIntegration,
  removeKimiIntegration, syncWorkBuddyLocalKeys,
} from './kimi-integrate.js';

function isPlainObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function normalizeTokenInput(raw) {
  let obj = raw;
  if (typeof raw === 'string') obj = JSON.parse(raw);
  if (!obj || typeof obj !== 'object') throw new Error('凭据 JSON 格式不正确');
  const accessToken = obj.access_token || obj.accessToken;
  const refreshToken = obj.refresh_token || obj.refreshToken;
  if (!accessToken || !refreshToken) throw new Error('凭据需要包含 access_token 和 refresh_token');
  const expiresAt = Number(obj.expires_at || obj.expiresAt || 0);
  const expiresIn = Number(obj.expires_in || obj.expiresIn || Math.max(0, expiresAt - Math.floor(Date.now() / 1000)) || 900);
  return {
    access_token: accessToken,
    refresh_token: refreshToken,
    expires_at: expiresAt || Math.floor(Date.now() / 1000) + 60,
    expires_in: expiresIn || 900,
    scope: obj.scope || 'kimi-code',
    token_type: obj.token_type || obj.tokenType || 'Bearer',
  };
}

export function readJsonBody(req, maxBytes = 4 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > maxBytes) {
        reject(Object.assign(new Error('请求体过大'), { status: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (!chunks.length) return resolve({});
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch {
        reject(Object.assign(new Error('JSON 解析失败'), { status: 400 }));
      }
    });
    req.on('error', reject);
  });
}

export function sendJson(res, status, payload, extraHeaders = {}) {
  if (res.writableEnded || res.destroyed) return;
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
    ...extraHeaders,
  });
  res.end(body);
}

function decodeJwtPayload(token) {
  try {
    return JSON.parse(Buffer.from(String(token).split('.')[1], 'base64url').toString('utf8'));
  } catch {
    return {};
  }
}

export function createAdminHandler(ctx) {
  const { config, dataDir, store, pool, tokens, catalog, testAccount, wbManager, wbPool, wbCatalog, fetchImpl } = ctx;
  const flows = new Map();

  function persist() {
    saveConfig(dataDir, config);
  }

  function proxyPublicUrl() {
    const port = ctx.getPort();
    const host = config.server.host === '0.0.0.0' || config.server.host === '::' ? '127.0.0.1' : config.server.host;
    return `http://${host}:${port}/v1`;
  }

  async function handleApi(req, res, url) {
    const method = req.method;
    const p = url.pathname;

    if (method === 'GET' && p === '/admin/api/state') {
      const accounts = wbPool ? wbPool.summaries() : [];
      const modelsFile = config.workbuddy.modelsFile;
      let wbModels = [];
      try {
        if (fs.existsSync(modelsFile)) {
          const parsed = JSON.parse(fs.readFileSync(modelsFile, 'utf8'));
          if (Array.isArray(parsed)) wbModels = parsed.filter((m) => m?.vendor === 'Custom').map((m) => ({ id: m.id, name: m.name, url: m.url }));
        }
      } catch { /* ignore malformed external file for status view */ }
      return sendJson(res, 200, {
        dataDir,
        server: {
          host: config.server.host,
          port: ctx.getPort(),
          proxyUrl: proxyPublicUrl(),
          hasApiKey: Boolean(config.server.apiKey),
        },
        pool: config.pool,
        models: config.models,
        upstream: { kind: 'workbuddy', chatBase: 'https://copilot.tencent.com', catalog: wbCatalog ? wbCatalog.status() : null },
        accounts,
        wbPool: wbPool ? wbPool.stats() : null,
        logs: ctx.getLogs(50),
        workbuddy: { modelsFile, customModels: wbModels },
        oauthFlows: [...flows.values()]
          .filter((f) => Date.now() - f.createdAt < 10 * 60 * 1000)
          .map((f) => ({ flowId: f.flowId, userCode: f.userCode, verificationUriComplete: f.verificationUriComplete, status: f.status, expiresAt: f.expiresAt, accountId: f.accountId })),
      });
    }

    // ---- WorkBuddy account login, check-in, credits, auto-checkin ----
    if (wbManager && p.startsWith('/admin/api/wb/')) {
      if (method === 'GET' && p === '/admin/api/wb/state') {
        return sendJson(res, 200, {
          accounts: wbPool ? wbPool.summaries() : wbManager.listPublic(),
          pool: wbPool ? wbPool.stats() : null,
          batch: wbManager.batch,
          autoState: wbManager.autoState,
          autoConfig: config.workbuddy.autoCheckin,
        });
      }
      if (method === 'POST' && p === '/admin/api/wb/reorder') {
        const body = await readJsonBody(req);
        wbManager.reorder(body.ids || []);
        return sendJson(res, 200, { ok: true, accounts: wbPool ? wbPool.summaries() : wbManager.listPublic() });
      }
      if (method === 'POST' && p === '/admin/api/wb/login/start') {
        const body = await readJsonBody(req);
        const result = await wbManager.startOAuthLogin({ region: body.region || 'cn', base: body.base || '' });
        return sendJson(res, 200, result);
      }
      if (method === 'POST' && p === '/admin/api/wb/login/poll') {
        const body = await readJsonBody(req);
        const result = await wbManager.pollOAuthLogin(String(body.loginId || ''));
        if (result.status === 'done') {
          setImmediate(() => wbCatalog.refresh().catch(() => {}));
        }
        return sendJson(res, 200, result);
      }
      if (method === 'POST' && p === '/admin/api/wb/import-vault') {
        const summary = wbManager.importFromPluginVault();
        setImmediate(async () => {
          await wbManager.refreshAllStatus({ skipNeedsRelogin: true }).catch(() => {});
          if (summary.imported > 0 || !wbCatalog.hasUsableCatalog()) await wbCatalog.refresh().catch(() => {});
        });
        return sendJson(res, 200, { ...summary, accounts: wbManager.listPublic() });
      }
      if (method === 'POST' && p === '/admin/api/wb/refresh-all') {
        return sendJson(res, 200, { accounts: await wbManager.refreshAllStatus() });
      }
      if (method === 'POST' && p === '/admin/api/wb/checkin-all') {
        const body = await readJsonBody(req);
        const opts = { accountIds: body.accountIds || null, claimBenefits: Boolean(body.claimBenefits) };
        if (body.wait) return sendJson(res, 200, await wbManager.runBatchCheckin(opts));
        if (!wbManager.batch.running) {
          wbManager.runBatchCheckin(opts).catch(() => {});
        }
        return sendJson(res, 200, { batch: wbManager.batch });
      }
      if (method === 'POST' && p === '/admin/api/wb/auto') {
        const body = await readJsonBody(req);
        const cfg = wbManager.configureAuto(body);
        return sendJson(res, 200, { autoConfig: cfg });
      }

      const wbMatch = p.match(/^\/admin\/api\/wb\/accounts\/([^/]+)(?:\/(checkin|refresh|benefit|move))?$/);
      if (wbMatch) {
        const id = decodeURIComponent(wbMatch[1]);
        const action = wbMatch[2] || '';
        if (method === 'POST' && action === 'checkin') {
          const body = await readJsonBody(req);
          try {
            return sendJson(res, 200, { result: await wbManager.checkinOne(id, { claimBenefits: Boolean(body.claimBenefits) }) });
          } catch (err) {
            return sendJson(res, 200, { result: { accountId: id, status: 'failed', message: err.message } });
          }
        }
        if (method === 'POST' && action === 'refresh') {
          try {
            return sendJson(res, 200, { status: await wbManager.refreshAccountStatus(wbManager.accounts.get(id)) });
          } catch (err) {
            return sendJson(res, 502, { error: err.message });
          }
        }
        if (method === 'POST' && action === 'benefit') {
          try {
            return sendJson(res, 200, { result: await wbManager.claimBenefitsOne(id) });
          } catch (err) {
            return sendJson(res, 200, { result: { accountId: id, status: 'failed', message: err.message } });
          }
        }
        if (method === 'POST' && action === 'move') {
          const body = await readJsonBody(req);
          const accounts = wbManager.move(id, body.direction);
          return sendJson(res, 200, { ok: true, accounts: wbPool ? wbPool.summaries() : accounts });
        }
        if (method === 'POST' && !action) {
          const body = await readJsonBody(req);
          const updated = wbManager.updateAccount(id, body);
          const acc = wbManager.accounts.get(id);
          return sendJson(res, 200, { account: wbPool && acc ? wbPool.summaryFor(acc) : updated });
        }
        if (method === 'DELETE' && !action) {
          wbManager.removeAccount(id);
          if (wbManager.accounts.size === 0) wbCatalog.clear();
          else if (wbCatalog.fetchedAccountId === id) setImmediate(() => wbCatalog.refresh().catch(() => {}));
          return sendJson(res, 200, { ok: true });
        }
      }
      return sendJson(res, 404, { error: '未找到该 WorkBuddy 账号接口' });
    }

    if (method === 'POST' && p === '/admin/api/accounts') {
      const body = await readJsonBody(req);
      const mode = body.mode || (body.apiKey || body.api_key ? 'apikey' : 'token');
      let acc;
      if (mode === 'apikey') {
        const key = String(body.apiKey || body.api_key || '').trim();
        if (!key) return sendJson(res, 400, { error: 'API Key 不能为空' });
        acc = store.add({
          type: 'apikey', apiKey: key, name: body.name, alias: body.alias,
          priority: body.priority, baseUrl: body.baseUrl, enabled: body.enabled, notes: body.notes,
        });
      } else if (mode === 'local') {
        const credPath = path.resolve(body.credentialPath || path.join(config.upstream.kimiHome, 'credentials', 'kimi-code.json'));
        if (!fs.existsSync(credPath)) return sendJson(res, 404, { error: `本机 Kimi 凭据不存在: ${credPath}` });
        const share = body.shareCredentialFile !== false;
        acc = store.add({
          type: 'oauth',
          name: body.name || '本机 Kimi Code',
          alias: body.alias,
          priority: body.priority,
          baseUrl: body.baseUrl,
          credentialPath: share ? credPath : '',
          shareCredentialFile: share,
          token: share ? undefined : normalizeTokenInput(fs.readFileSync(credPath, 'utf8')),
        });
      } else {
        const token = normalizeTokenInput(body.token || body.tokenJson || body.credential);
        acc = store.add({
          type: 'oauth', token, name: body.name, alias: body.alias,
          priority: body.priority, baseUrl: body.baseUrl, enabled: body.enabled, notes: body.notes,
        });
      }
      pool.clearCooldowns(acc.id);
      setImmediate(() => {
        testAccount(acc).catch(() => {});
        catalog.refreshForAccount(acc).catch(() => {});
      });
      return sendJson(res, 201, { account: store.publicView(acc) });
    }

    if (method === 'POST' && p === '/admin/api/accounts/reorder') {
      const body = await readJsonBody(req);
      store.reorder(body.ids || []);
      return sendJson(res, 200, { accounts: store.list().map((a) => pool.summaryFor(a)) });
    }

    if (method === 'POST' && p === '/admin/api/accounts/test-all') {
      const targets = store.list().filter((a) => a.enabled);
      const results = await Promise.all(targets.map(async (acc) => {
        const r = await testAccount(acc);
        return { accountId: acc.id, name: acc.name, ...r };
      }));
      return sendJson(res, 200, { results });
    }

    const accMatch = p.match(/^\/admin\/api\/accounts\/([^/]+)(?:\/(test|move|cooldown\/clear))?$/);
    if (accMatch) {
      const id = decodeURIComponent(accMatch[1]);
      const action = accMatch[2] || '';
      const acc = store.get(id);
      if (!acc) return sendJson(res, 404, { error: '账号不存在' });

      if (method === 'POST' && action === 'test') {
        const result = await testAccount(acc);
        return sendJson(res, result.ok ? 200 : 502, result);
      }
      if (method === 'POST' && action === 'move') {
        const body = await readJsonBody(req);
        store.move(id, body.direction);
        return sendJson(res, 200, { ok: true });
      }
      if (method === 'POST' && action === 'cooldown/clear') {
        pool.clearCooldowns(id);
        return sendJson(res, 200, { ok: true });
      }
      if (method === 'POST' && !action) {
        const body = await readJsonBody(req);
        store.updateMeta(id, body);
        if (body.enabled === true || body.token || body.apiKey || body.api_key) pool.clearCooldowns(id);
        return sendJson(res, 200, { account: store.publicView(acc) });
      }
      if (method === 'DELETE' && !action) {
        store.remove(id);
        return sendJson(res, 200, { ok: true });
      }
    }

    if (method === 'POST' && p === '/admin/api/oauth/start') {
      const body = await readJsonBody(req).catch(() => ({}));
      const headers = createIdentityHeaders(config.upstream, { deviceId: crypto.randomUUID() });
      try {
        const d = await requestDeviceAuthorization(
          { oauthHost: config.upstream.oauthHost, clientId: config.upstream.clientId, headers },
          fetchImpl,
        );
        const flowId = crypto.randomBytes(8).toString('hex');
        flows.set(flowId, {
          flowId,
          deviceCode: d.deviceCode,
          intervalMs: Math.max(2, d.interval || 5) * 1000,
          nextPollAt: 0,
          createdAt: Date.now(),
          expiresAt: Date.now() + Math.min(d.expiresIn, 900) * 1000,
          userCode: d.userCode,
          verificationUri: d.verificationUri,
          verificationUriComplete: d.verificationUriComplete,
          status: 'pending',
          name: body.name || '',
          priority: body.priority,
        });
        return sendJson(res, 200, {
          flowId,
          userCode: d.userCode,
          verificationUri: d.verificationUri,
          verificationUriComplete: d.verificationUriComplete,
          expiresIn: d.expiresIn,
          interval: d.interval || 5,
        });
      } catch (err) {
        return sendJson(res, 502, { error: `发起设备登录失败: ${err.message}` });
      }
    }

    if (method === 'POST' && p === '/admin/api/oauth/poll') {
      const body = await readJsonBody(req);
      const flow = flows.get(body.flowId);
      if (!flow) return sendJson(res, 404, { status: 'error', error: '登录会话不存在或已过期，请重新开始' });
      if (flow.status === 'done') return sendJson(res, 200, { status: 'done', accountId: flow.accountId });
      if (flow.status === 'error') return sendJson(res, 200, { status: 'error', error: flow.error });
      if (Date.now() > flow.expiresAt) {
        flow.status = 'expired';
        return sendJson(res, 200, { status: 'error', error: '设备码已过期，请重新生成' });
      }
      if (Date.now() < flow.nextPollAt) {
        return sendJson(res, 200, { status: 'pending', retryInMs: flow.nextPollAt - Date.now() });
      }
      flow.nextPollAt = Date.now() + flow.intervalMs;
      const r = await pollDeviceToken(
        {
          oauthHost: config.upstream.oauthHost,
          clientId: config.upstream.clientId,
          deviceCode: flow.deviceCode,
          headers: createIdentityHeaders(config.upstream, { deviceId: crypto.randomUUID() }),
        },
        fetchImpl,
      );
      if (r.kind === 'success') {
        const acc = store.add({
          type: 'oauth',
          token: r.token,
          name: flow.name || `Kimi 账号 ${store.config.accounts.length + 1}`,
          priority: flow.priority,
        });
        flow.status = 'done';
        flow.accountId = acc.id;
        setImmediate(() => {
          testAccount(acc).catch(() => {});
          catalog.refreshForAccount(acc).catch(() => {});
        });
        return sendJson(res, 200, { status: 'done', accountId: acc.id });
      }
      if (r.kind === 'slow_down') {
        flow.intervalMs += 5000;
        flow.nextPollAt = Date.now() + flow.intervalMs;
        return sendJson(res, 200, { status: 'pending' });
      }
      if (r.kind === 'error') {
        flow.status = 'error';
        flow.error = r.error;
        return sendJson(res, 200, { status: 'error', error: r.error });
      }
      return sendJson(res, 200, { status: 'pending' });
    }

    if (method === 'POST' && p === '/admin/api/config') {
      const body = await readJsonBody(req);
      const numKeys = [
        'sessionTtlMs', 'maxAccountsPerRequest', 'maxFailoverAccounts', 'maxConcurrencyPerAccount',
        'queueTimeoutMs', 'riskCooldownMs', 'maxEscalatedCooldownMs', 'cooldownMs', 'quotaCooldownMs',
        'authCooldownMs', 'forbiddenCooldownMs', 'serverErrorCooldownMs', 'minQuotaRemainingPercent',
        'quotaRefreshIntervalMs', 'firstByteTimeoutMs', 'nonStreamTimeoutMs', 'streamIdleTimeoutMs',
      ];
      if (isPlainObject(body.pool)) {
        for (const [k, v] of Object.entries(body.pool)) {
          if (!(k in config.pool)) continue;
          if (numKeys.includes(k)) {
            const n = Number(v);
            if (Number.isFinite(n) && n >= 0) config.pool[k] = n;
          } else if (typeof config.pool[k] === 'boolean') {
            config.pool[k] = Boolean(v);
          } else if (k === 'affinityMode' && ['session', 'order', 'turn'].includes(v)) {
            config.pool[k] = v;
          }
        }
      }
      if (isPlainObject(body.models)) {
        if (isPlainObject(body.models.map)) config.models.map = body.models.map;
        if (isPlainObject(body.models.effortMap)) config.models.effortMap = body.models.effortMap;
        if (typeof body.models.preserveResponseModel === 'boolean') config.models.preserveResponseModel = body.models.preserveResponseModel;
      }
      if (typeof body.serverApiKey === 'string') config.server.apiKey = body.serverApiKey.trim();
      persist();
      pool.scheduleSave();
      return sendJson(res, 200, { ok: true, pool: config.pool, models: config.models, hasApiKey: Boolean(config.server.apiKey) });
    }

    // ---- Local API Key & one-click integration into Kimi Code ----
    if (p === '/admin/api/kimi-integration' && method === 'GET') {
      ensureLocalApiKey(config, dataDir);
      return sendJson(res, 200, getKimiIntegrationStatus({ config, dataDir, proxyUrl: proxyPublicUrl() }));
    }
    if (p === '/admin/api/apikey/rotate' && method === 'POST') {
      config.server.apiKey = `sk-kcw-${crypto.randomBytes(24).toString('hex')}`;
      persist();
      const port = Number(url.searchParams.get('port')) || null;
      const syncedWb = syncWorkBuddyLocalKeys(config.workbuddy?.modelsFile, config.server.apiKey, port);
      // If Kimi Code integration is currently active, rewrite its api_key atomically with the new key.
      const statusBefore = getKimiIntegrationStatus({ config, dataDir, proxyUrl: proxyPublicUrl() });
      let reintegrated = false;
      if (statusBefore.installed && statusBefore.modelIds.length) {
        installKimiIntegration({
          config, dataDir, proxyUrl: proxyPublicUrl(),
          modelIds: statusBefore.modelIds, defaultModel: statusBefore.managedDefaultModel || statusBefore.currentDefaultModel.replace(/^kcw\//, '').replace(/^kcw:/, ''),
          setDefault: statusBefore.currentDefaultModel.startsWith('kcw/'), modelInfoFor: (id) => wbCatalog.findModelInfo(id),
        });
        reintegrated = true;
      }
      return sendJson(res, 200, { apiKey: config.server.apiKey, syncedWorkBuddyModels: syncedWb, updatedKimiConfig: reintegrated });
    }
    if (p === '/admin/api/kimi-integration/install' && method === 'POST') {
      const body = await readJsonBody(req);
      if (wbCatalog && !wbCatalog.hasUsableCatalog()) { try { await wbCatalog.refresh(); } catch { /* fallback below */ } }
      const aggregated = wbCatalog.aggregated();
      // Default to the 4 primary Kimi models; variant/high-speed models only when chosen explicitly.
      let modelIds = Array.isArray(body.modelIds) && body.modelIds.length
        ? body.modelIds.map(String)
        : pickDefaultModelIds(aggregated);
      modelIds = [...new Set(modelIds.filter((id) => id && !id.includes('(缓存')) )];
      const result = installKimiIntegration({
        config, dataDir, proxyUrl: proxyPublicUrl(),
        modelIds,
        defaultModel: body.defaultModel || '',
        setDefault: body.setDefault !== false,
        modelInfoFor: (id) => wbCatalog.findModelInfo(id),
        nameSuffix: body.nameSuffix !== undefined ? String(body.nameSuffix) : ' (KCW)',
        verifyDoctor: body.verifyDoctor !== false,
      });
      return sendJson(res, 200, { ok: true, ...result, status: getKimiIntegrationStatus({ config, dataDir, proxyUrl: proxyPublicUrl() }) });
    }
    if (p === '/admin/api/kimi-integration/remove' && method === 'POST') {
      const result = removeKimiIntegration({ dataDir });
      return sendJson(res, 200, { ok: true, ...result, status: getKimiIntegrationStatus({ config, dataDir, proxyUrl: proxyPublicUrl() }) });
    }
    if (p === '/admin/api/kimi-integration/test' && method === 'POST') {
      ensureLocalApiKey(config, dataDir);
      const body = await readJsonBody(req);
      const model = String(body.model || config.models.defaultModel || 'kimi-k3.2-flash');
      const startedAt = Date.now();
      try {
        const r = await fetchImpl(`http://127.0.0.1:${ctx.getPort()}/v1/chat/completions`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${config.server.apiKey}` },
          body: JSON.stringify({
            model,
            messages: [{ role: 'user', content: body.prompt || '请只回复 OK 两个字符' }],
            max_completion_tokens: 64,
            reasoning_effort: 'low',
            stream: false,
          }),
          signal: AbortSignal.timeout(90000),
        });
        const text = await r.text();
        let json = null;
        try { json = JSON.parse(text); } catch { /* ignore */ }
        return sendJson(res, r.ok ? 200 : 502, {
          ok: r.ok,
          status: r.status,
          latencyMs: Date.now() - startedAt,
          content: json?.choices?.[0]?.message?.content || '',
          account: r.headers.get('x-kcw-account') || '',
          error: r.ok ? '' : (json?.error?.message || text.slice(0, 300)),
        });
      } catch (err) {
        return sendJson(res, 502, { ok: false, error: err.message, latencyMs: Date.now() - startedAt });
      }
    }

    if (method === 'GET' && p === '/admin/api/models') {
      return sendJson(res, 200, { data: wbCatalog.aggregated(), status: wbCatalog.status() });
    }
    if (method === 'POST' && p === '/admin/api/models/refresh') {
      const result = await wbCatalog.refresh();
      return sendJson(res, 200, { ok: result.ok, results: [result], data: wbCatalog.aggregated(), status: wbCatalog.status(), error: result.error || '' });
    }

    if (method === 'POST' && p === '/admin/api/workbuddy/install') {
      const body = await readJsonBody(req);
      const available = wbCatalog.aggregated();
      let modelIds = Array.isArray(body.modelIds) && body.modelIds.length ? body.modelIds : pickDefaultModelIds(available);
      modelIds = [...new Set(modelIds.map(String))];
      const apiKey = body.apiKey !== undefined ? String(body.apiKey) : (config.server.apiKey || 'kimi-cnt-workbuddy-local');
      const entries = modelIds.map((id) =>
        buildWorkBuddyCustomModel({
          modelId: id,
          modelInfo: wbCatalog.findModelInfo(id) || available.find((m) => m.id === id) || { id },
          proxyUrl: proxyPublicUrl(),
          apiKey,
          nameSuffix: body.nameSuffix !== undefined ? String(body.nameSuffix) : ' (KCW)',
        }),
      );
      const result = installWorkBuddyModels({ modelsFile: config.workbuddy.modelsFile, entries });
      return sendJson(res, 200, { ...result, entries });
    }

    if (method === 'POST' && p === '/admin/api/import-workbuddy-accounts') {
      // Helper: add another local Kimi profile credential file with one click.
      const body = await readJsonBody(req);
      const credPath = path.resolve(body.credentialPath);
      if (!credPath || !fs.existsSync(credPath)) return sendJson(res, 404, { error: '文件不存在' });
      const token = normalizeTokenInput(JSON.parse(fs.readFileSync(credPath, 'utf8')));
      const acc = store.add({ type: 'oauth', token, name: body.name, priority: body.priority });
      return sendJson(res, 201, { account: store.publicView(acc) });
    }

    return sendJson(res, 404, { error: '未找到该管理接口' });
  }

  const staticFiles = {
    '/admin': { file: 'index.html', type: 'text/html; charset=utf-8' },
    '/admin/': { file: 'index.html', type: 'text/html; charset=utf-8' },
    '/admin/app.js': { file: 'app.js', type: 'text/javascript; charset=utf-8' },
    '/admin/style.css': { file: 'style.css', type: 'text/css; charset=utf-8' },
  };

  return async function handleAdmin(req, res, url) {
    if (req.method === 'GET' && staticFiles[url.pathname]) {
      const spec = staticFiles[url.pathname];
      const full = path.join(PROJECT_ROOT, 'public', spec.file);
      const content = fs.readFileSync(full);
      res.writeHead(200, { 'Content-Type': spec.type, 'Content-Length': content.length, 'Cache-Control': 'no-cache' });
      res.end(content);
      return true;
    }
    if (url.pathname.startsWith('/admin/api/')) {
      try {
        await handleApi(req, res, url);
      } catch (err) {
        sendJson(res, err.status || 500, { error: err.message || String(err) });
      }
      return true;
    }
    return false;
  };
}
