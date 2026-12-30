import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { defaultConfig } from '../src/config.js';
import { createProxyApp } from '../src/app.js';

const rawModels = [
  { id: 'kimi-k3.2-flash', name: 'Kimi-K3.2-Flash', credits: 'x0.10 credits', maxInputTokens: 1000000, maxOutputTokens: 128000, supportsImages: true, supportsToolCall: true, reasoning: { canDisableThinking: false, defaultEffort: 'high', supportedEfforts: ['low', 'medium', 'high', 'xhigh', 'max'] } },
  { id: 'kimi-k3.1-pro', name: 'Kimi-K3.1-Pro', credits: 'x0.97 credits', maxInputTokens: 1000000, maxOutputTokens: 32000, supportsImages: true, supportsToolCall: true, reasoning: { canDisableThinking: false, defaultEffort: 'high', supportedEfforts: ['low', 'high', 'max'] } },
  { id: 'kimi-k3-1', name: 'Kimi-K3', credits: 'x1.62 credits', maxInputTokens: 1000000, maxOutputTokens: 32000, supportsImages: true, supportsToolCall: true, reasoning: { effort: 'medium' } },
  { id: 'kimi-k2.8-preview', name: 'Kimi-K2.8-Preview', credits: 'x0.77 credits', maxInputTokens: 1000000, maxOutputTokens: 64000, supportsImages: true, supportsToolCall: true, reasoning: { canDisableThinking: true, defaultEffort: 'high', supportedEfforts: ['low', 'high', 'max'] } },
];
const catalogDoc = { code: 0, data: { models: rawModels, agents: [{ name: 'cli', models: rawModels.map((m) => m.id) }] } };

async function listen(server) {
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return server.address().port;
}
async function closeServer(server) {
  await new Promise((r) => { server.close(() => r()); server.closeIdleConnections?.(); server.closeAllConnections?.(); });
}

test('WorkBuddy upstream proxy: priority failover on 429, SSE aggregation, streaming passthrough and priority reorder', async (t) => {
  const hits = [];
  const upstream = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const raw = Buffer.concat(chunks).toString('utf8');
    if (req.url === '/v3/config') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(catalogDoc));
      return;
    }
    if (req.url === '/v2/chat/completions') {
      const body = JSON.parse(raw);
      const auth = req.headers.authorization || '';
      hits.push({ auth, body, headers: req.headers });
      if (auth === 'Bearer wtok-bad') {
        res.writeHead(429, { 'Content-Type': 'application/json', 'Retry-After': '30' });
        res.end(JSON.stringify({ code: 429, msg: 'rate limit reached' }));
        return;
      }
      if (auth === 'Bearer wtok-good') {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        res.write('data: {"id":"c1","model":"kimi-k3.2-flash","object":"chat.completion.chunk","choices":[{"index":0,"delta":{"role":"assistant","content":"","reasoning_content":"think"},"finish_reason":""}]}\n\n');
        res.write('data: {"id":"c1","model":"kimi-k3.2-flash","object":"chat.completion.chunk","choices":[{"index":0,"delta":{"content":"Hello","reasoning_content":""},"finish_reason":""}],"usage":null}\n\n');
        res.write('data: {"id":"c1","model":"kimi-k3.2-flash","object":"chat.completion.chunk","choices":[{"index":0,"delta":{"content":"","reasoning_content":"","tool_calls":[]},"finish_reason":"stop"}],"usage":{"prompt_tokens":120,"completion_tokens":10,"total_tokens":130,"cached_tokens":60,"prompt_tokens_details":{"cached_tokens":60}}}\n\n');
        res.end('data: [DONE]\n\n');
        return;
      }
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ code: 12153, msg: 'Offline user session not found' }));
      return;
    }
    res.writeHead(404); res.end();
  });
  const upstreamPort = await listen(upstream);

  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kcw-wbproxy-'));
  const cfg = defaultConfig();
  cfg.workbuddy.chatBase = `http://127.0.0.1:${upstreamPort}`;
  cfg.workbuddy.modelsFile = path.join(dataDir, 'wb-models.json');
  const app = createProxyApp({ dataDir, config: cfg, workBuddyAutoStart: false });
  const now = Date.now();
  const inject = (accountId, nickname, token, priority, extra = {}) => {
    const acc = {
      accountId, nickname, region: 'cn', domain: 'www.codebuddy.cn', uid: `uid-${accountId}`, accessToken: token,
      refreshToken: `rt-${accountId}`, expiresAtMs: now + 86400000, enabled: true, autoCheckin: false, priority,
      addedAt: now + priority, source: 'oauth', alias: '', ...extra,
    };
    app.wbManager.accounts.set(accountId, acc);
    app.wbManager.saveAccount(acc);
    return acc;
  };
  const bad = inject('wb_bad', 'BadWb', 'wtok-bad', 200);
  const good = inject('wb_good', 'GoodWb', 'wtok-good', 100);
  app.wbCatalog.models = [];
  app.wbCatalog.fetchedAt = 0;
  const cat = await app.refreshWbCatalog();
  assert.equal(cat.ok, true);
  assert.equal(cat.count, 4);
  await app.start({ host: '127.0.0.1', port: 0 });
  const port = app.getPort();
  const base = `http://127.0.0.1:${port}`;

  t.after(async () => {
    await app.close();
    await closeServer(upstream);
  });

  // 1) Non-stream client request: highest-priority account gets 429, second account answers; SSE is aggregated.
  const r1 = await fetch(`${base}/v1/chat/completions`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      model: 'kcw/kimi-k3.2-flash', stream: false, max_completion_tokens: 64, reasoning_effort: 'xhigh',
      messages: [{ role: 'user', content: 'hello workbuddy pool' }],
    }),
  });
  assert.equal(r1.status, 200);
  assert.equal(r1.headers.get('x-kcw-account'), 'wb_good');
  const j1 = await r1.json();
  assert.equal(j1.model, 'kcw/kimi-k3.2-flash');
  assert.equal(j1.choices[0].message.content, 'Hello');
  assert.equal(j1.choices[0].message.reasoning_content, 'think');
  assert.equal(j1.usage.prompt_tokens, 120);
  assert.equal(hits.length, 2);
  assert.equal(hits[0].auth, 'Bearer wtok-bad');
  assert.equal(hits[1].auth, 'Bearer wtok-good');

  // Upstream body was prepared for WorkBuddy: stream always true, model id stripped of kcw/, system head added.
  const sent = hits[1].body;
  assert.equal(sent.model, 'kimi-k3.2-flash');
  assert.equal(sent.stream, true);
  assert.equal(sent.messages[0].role, 'system');
  assert.equal(sent.max_completion_tokens, 64);
  assert.equal(sent.reasoning_effort, 'xhigh');
  // WorkBuddy conversation identity headers present.
  assert.ok(hits[1].headers['x-conversation-id']);
  assert.ok(hits[1].headers['x-conversation-message-id']);
  assert.equal(hits[1].headers['x-product'], 'WorkBuddy');
  assert.equal(hits[1].headers['authorization'], 'Bearer wtok-good');

  // Bad account is cooling down for this model after the 429.
  const badSummary = app.wbPool.summaryFor(bad, 'kimi-k3.2-flash');
  assert.ok(badSummary.cooldownUntil > Date.now());
  assert.equal(badSummary.poolAvailable, false);

  // 2) Next request with different prompt skips the cooling account and goes straight to priority-available good account.
  const hitsBefore = hits.length;
  const r2 = await fetch(`${base}/v1/chat/completions`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: 'kimi-k3.2-flash', stream: false, messages: [{ role: 'user', content: 'second prompt' }] }),
  });
  assert.equal(r2.status, 200);
  await r2.json();
  assert.equal(hits.length, hitsBefore + 1);
  assert.equal(hits[hits.length - 1].auth, 'Bearer wtok-good');

  // 3) Streaming client gets SSE passthrough with rewritten model and [DONE].
  const r3 = await fetch(`${base}/v1/chat/completions`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: 'kcw/kimi-k3.2-flash', stream: true, messages: [{ role: 'user', content: 'stream please' }] }),
  });
  assert.equal(r3.status, 200);
  assert.ok(r3.headers.get('content-type').includes('text/event-stream'));
  const sseText = await r3.text();
  assert.ok(sseText.includes('"content":"Hello"'));
  assert.ok(sseText.includes('data: [DONE]'));
  assert.ok(sseText.includes('"model":"kcw/kimi-k3.2-flash"'));
  assert.ok(!sseText.includes('"model":"kimi-k3.2-flash"'));

  // 4) Admin priority management: reorder swaps priority, summary follows.
  const beforeState = await fetch(`${base}/admin/api/wb/state`).then((r) => r.json());
  assert.equal(beforeState.accounts[0].accountId, 'wb_bad'); // priority 200 > 100 initially
  const reorder = await fetch(`${base}/admin/api/wb/reorder`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ids: ['wb_good', 'wb_bad'] }),
  }).then((r) => r.json());
  assert.equal(reorder.ok, true);
  assert.deepEqual(reorder.accounts.map((a) => a.accountId), ['wb_good', 'wb_bad']);
  assert.ok(reorder.accounts[0].priority > reorder.accounts[1].priority);

  // Move action also works.
  const move = await fetch(`${base}/admin/api/wb/accounts/wb_bad/move`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ direction: 'up' }),
  }).then((r) => r.json());
  assert.deepEqual(move.accounts.map((a) => a.accountId), ['wb_bad', 'wb_good']);

  // 5) Catalog endpoint returns WorkBuddy models with core flags.
  const models = await fetch(`${base}/v1/models`).then((r) => r.json());
  assert.equal(models.data.length, 4);
  assert.equal(models.data.filter((m) => m.core).length, 4);
  assert.equal(models.data[0].id, 'kimi-k3.2-flash');
});
