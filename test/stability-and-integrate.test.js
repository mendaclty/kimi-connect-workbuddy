import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { defaultConfig, saveConfig } from '../src/config.js';
import { LaneLimiter } from '../src/concurrency.js';
import { isLockedSamplingModel, sanitizeKimiBody, toolCallsPaired, repairToolPairs } from '../src/kimi-body.js';
import { AccountStore } from '../src/store.js';
import { AccountPool, classifyUpstreamError } from '../src/pool.js';
import {
  ensureLocalApiKey, installKimiIntegration, removeKimiIntegration,
  getKimiIntegrationStatus, kimiConfigPath,
} from '../src/kimi-integrate.js';

test('LaneLimiter enforces per-account concurrency cap and drops aborted waiters without sending', async () => {
  const lanes = new LaneLimiter({ defaultLimit: 2 });
  let running = 0;
  let peak = 0;
  const task = async (id, signal) => {
    const release = await lanes.acquire('acc', { limit: 2, signal, timeoutMs: 5000 });
    try {
      running += 1;
      peak = Math.max(peak, running);
      await new Promise((r) => setTimeout(r, 30));
      running -= 1;
    } finally {
      release();
    }
  };
  await Promise.all(Array.from({ length: 8 }, (_, i) => task(i)));
  assert.equal(peak, 2);

  // Queued abort never occupies a slot.
  const ctrl = new AbortController();
  const holderRelease = await lanes.acquire('acc2', { limit: 1, timeoutMs: 5000 });
  const order = [];
  const w1 = lanes.acquire('acc2', { limit: 1, timeoutMs: 5000 })
    .then((rel) => { order.push('w1'); rel(); return 'ok'; });
  const w2 = lanes.acquire('acc2', { limit: 1, signal: ctrl.signal, timeoutMs: 5000 })
    .then(() => { order.push('w2'); return 'unexpected'; }, (e) => e.code);
  assert.equal(lanes.stats('acc2').queued, 2);
  ctrl.abort();
  assert.equal(await w2, 'QUEUE_ABORTED');
  assert.equal(lanes.stats('acc2').queued, 1);
  holderRelease();
  assert.equal(await w1, 'ok');
  assert.deepEqual(order, ['w1']);
  assert.deepEqual(lanes.stats('acc2'), { active: 0, queued: 0 });

  // Queue timeout does not block later slots.
  const hold2 = await lanes.acquire('acc3', { limit: 1, timeoutMs: 1000 });
  const timedOut = await lanes.acquire('acc3', { limit: 1, timeoutMs: 40 }).catch((e) => e.code);
  assert.equal(timedOut, 'QUEUE_TIMEOUT');
  assert.equal(lanes.stats('acc3').queued, 0);
  hold2();
  assert.deepEqual(lanes.stats('acc3'), { active: 0, queued: 0 });
});

test('Kimi body sanitation strips locked sampling, fills enum types, converts reasoning_details, repairs tool pairs', () => {
  assert.equal(isLockedSamplingModel('k3.2-flash'), true);
  assert.equal(isLockedSamplingModel('kimi-for-coding-highspeed'), true);
  assert.equal(isLockedSamplingModel('kimi-k2.5'), true);
  assert.equal(isLockedSamplingModel('kimi-k2-0905-preview'), false);

  const pairedMessages = [
    { role: 'user', content: 'hi' },
    { role: 'assistant', content: 'ok' },
  ];
  assert.equal(toolCallsPaired(pairedMessages), true);
  assert.equal(repairToolPairs(pairedMessages), pairedMessages); // byte-identical passthrough when paired

  const broken = [
    { role: 'user', content: 'do stuff' },
    { role: 'assistant', content: '', tool_calls: [
      { id: 'c1', type: 'function', function: { name: 'f', arguments: '{}' } },
      { id: 'c2', type: 'function', function: { name: 'g', arguments: '{}' } },
    ] },
    { role: 'tool', tool_call_id: 'c1', content: 'r1' },
    { role: 'tool', tool_call_id: 'orphan-id', content: 'orphan' },
    { role: 'assistant', content: 'thinking...', tool_calls: [
      { id: 'c3', type: 'function', function: { name: 'h', arguments: '{}' } },
    ] },
  ];
  assert.equal(toolCallsPaired(broken), false);

  const body = sanitizeKimiBody({
    model: 'k3.2-flash',
    temperature: 0.3,
    top_p: 0.8,
    presence_penalty: 0.5,
    frequency_penalty: 0.2,
    messages: [
      { role: 'user', content: 'hi' },
      { role: 'assistant', content: 'a', reasoning_details: [{ type: 'reasoning.text', text: 'thought', index: 0 }] },
      ...broken.slice(1),
    ],
    tools: [{
      type: 'function',
      function: {
        name: 'parse',
        parameters: {
          type: 'object',
          properties: {
            kind: { enum: ['text', 'icon'] },
            mode: { enum: ['auto', null] },
          },
        },
      },
    }],
  }, 'k3.2-flash');

  assert.equal('temperature' in body, false);
  assert.equal('top_p' in body, false);
  assert.equal('presence_penalty' in body, false);
  assert.equal('frequency_penalty' in body, false);
  assert.equal(body.tools[0].function.parameters.properties.kind.type, 'string');
  assert.deepEqual(body.tools[0].function.parameters.properties.mode.type, ['string', 'null']);
  assert.equal(body.messages[1].reasoning_content, 'thought');
  assert.equal('reasoning_details' in body.messages[1], false);
  assert.equal(toolCallsPaired(body.messages), true);
});

test('Pool risk-control refusal does not fan out to sibling accounts; 5xx escalates', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kcw-pool-'));
  const cfg = defaultConfig();
  const pool = new AccountPool({ store: new AccountStore({ dataDir: dir, config: cfg, onSave: () => {} }), dataDir: dir, poolConfig: cfg.pool });

  const risk = classifyUpstreamError(403, '{"error":{"message":"request has been blocked due to unusual activity"}}', {}, 'k3', cfg.pool);
  assert.equal(risk.kind, 'risk_restricted');
  assert.equal(risk.shouldFailover, false);
  assert.equal(risk.cooldownMs, 2 * 3600 * 1000);

  const plain403 = classifyUpstreamError(403, '{"error":{"message":"Forbidden"}}', {}, 'k3', cfg.pool);
  assert.equal(plain403.shouldFailover, true);

  const acc = { id: 'a1' };
  pool.recordFailure(acc, 'k3', { kind: 'upstream_error', scope: 'model:k3', cooldownMs: 30000, message: '500' });
  const cd1 = pool.states.a1.cooldowns['model:k3'] - Date.now();
  pool.pruneExpired();
  // Simulate expired cooldown and immediate next 500 failure -> streak escalates.
  pool.states.a1.cooldowns = {};
  pool.recordFailure(acc, 'k3', { kind: 'upstream_error', scope: 'model:k3', cooldownMs: 30000, message: '500' });
  const cd2 = pool.states.a1.cooldowns['model:k3'] - Date.now();
  assert.ok(cd2 > cd1 * 1.5, `expected escalation ${cd1} -> ${cd2}`);
});

test('Pool affinity: tool-loop turns never switch mid-turn in order mode; user turns follow priority', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kcw-aff-'));
  const cfg = defaultConfig();
  cfg.pool.affinityMode = 'order';
  const store = new AccountStore({ dataDir: dir, config: cfg, onSave: () => {} });
  const low = store.add({ type: 'apikey', apiKey: 'k1', name: 'low', priority: 10 });
  const high = store.add({ type: 'apikey', apiKey: 'k2', name: 'high', priority: 50 });
  const pool = new AccountPool({ store, dataDir: dir, poolConfig: cfg.pool });
  pool.recordSuccess(low, 'k3', 'aff', null);
  assert.equal(pool.getCandidates('k3', 'aff', new Set(), 'user')[0].id, high.id);
  assert.equal(pool.getCandidates('k3', 'aff', new Set(), 'tool')[0].id, low.id);
});

test('Kimi Code config.toml integration is atomic, idempotent, keeps user providers and restores on remove', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kcw-int-'));
  const home = path.join(dir, 'kimi-home');
  fs.mkdirSync(home, { recursive: true });
  const cfgPath = kimiConfigPath(home);
  const original = `# user comment
default_model = "Memcpy/k3.2-flash"

[thinking]
enabled = true

[providers.Memcpy]
base_url = "https://api.kimi.com/coding/v1"
type = "kimi"

[models."Memcpy/k3.2-flash"]
provider = "Memcpy"
model = "k3.2-flash"
`;
  fs.writeFileSync(cfgPath, original);

  const config = defaultConfig();
  saveConfig(dir, config);
  ensureLocalApiKey(config, dir);
  assert.ok(config.server.apiKey.startsWith('sk-kcw-'));

  const modelInfoFor = (id) => ({
    id, display_name: id === 'kimi-k3.2-flash' ? 'Kimi-K3.2-Flash' : 'Kimi-K2.8-Preview',
    context_length: 1048576, supports_thinking_type: 'only', supports_image_in: true,
    supports_dynamic_tools: id === 'kimi-k3.2-flash',
    think_efforts: { valid_efforts: ['none', 'low', 'high', 'max'], default_effort: 'high' },
  });

  const r1 = installKimiIntegration({
    config, dataDir: dir, proxyUrl: 'http://127.0.0.1:17891/v1', kimiHome: home,
    modelIds: ['kimi-k3.2-flash', 'kimi-k2.8-preview'], defaultModel: 'kimi-k3.2-flash', setDefault: true,
    modelInfoFor, verifyDoctor: false,
  });
  assert.ok(r1.doctor === null);

  const written = fs.readFileSync(cfgPath, 'utf8');
  assert.ok(written.includes('# user comment'));
  assert.ok(written.includes('[providers.Memcpy]'));
  assert.ok(written.includes('type = "kimi"'));
  assert.ok(written.includes('default_model = "kcw/kimi-k3.2-flash"'));
  assert.ok(!/^\[models\."kcw\/[^\n]+\]\nprovider = "kcw"\nmodel = [^\n]+\nmax_context_size = [^\n]+\n(?:[^\n]+\n)*capabilities = \[[^\]]*video_in/m.test(written), 'video_in must not be present');

  // Idempotent re-install: still only one provider table.
  installKimiIntegration({
    config, dataDir: dir, proxyUrl: 'http://127.0.0.1:17891/v1', kimiHome: home,
    modelIds: ['kimi-k3.2-flash'], defaultModel: 'kimi-k3.2-flash', setDefault: true, modelInfoFor, verifyDoctor: false,
  });
  const twice = fs.readFileSync(cfgPath, 'utf8');
  assert.equal((twice.match(/\[providers\.kcw\]/g) || []).length, 1);
  assert.ok(!twice.includes('models."kcw/kimi-k2.8-preview"')); // stale model cleaned

  const st = getKimiIntegrationStatus({ config, dataDir: dir, proxyUrl: 'http://127.0.0.1:17891/v1', kimiHome: home });
  assert.equal(st.installed, true);
  assert.equal(st.urlMatches, true);
  assert.equal(st.currentDefaultModel, 'kcw/kimi-k3.2-flash');
  assert.equal(st.currentDefaultIsManaged, true);

  // User switches provider in Kimi Code (default_model becomes another provider).
  // A later re-install with setDefault=false must keep that choice and still list kcw models.
  fs.writeFileSync(cfgPath, fs.readFileSync(cfgPath, 'utf8').replace('default_model = "kcw/kimi-k3.2-flash"', 'default_model = "Memcpy/kimi-k3.2-flash"'));
  const switched = getKimiIntegrationStatus({ config, dataDir: dir, proxyUrl: 'http://127.0.0.1:17891/v1', kimiHome: home });
  assert.equal(switched.currentDefaultModel, 'Memcpy/kimi-k3.2-flash');
  assert.equal(switched.currentDefaultIsManaged, false);
  installKimiIntegration({
    config, dataDir: dir, proxyUrl: 'http://127.0.0.1:17891/v1', kimiHome: home,
    modelIds: ['kimi-k3.2-flash', 'kimi-k3-1'], defaultModel: 'kimi-k3.2-flash', setDefault: false, modelInfoFor, verifyDoctor: false,
  });
  assert.ok(fs.readFileSync(cfgPath, 'utf8').includes('default_model = "Memcpy/kimi-k3.2-flash"'));
  assert.equal(getKimiIntegrationStatus({ config, dataDir: dir, proxyUrl: 'http://127.0.0.1:17891/v1', kimiHome: home }).currentDefaultModel, 'Memcpy/kimi-k3.2-flash');

  const removed = removeKimiIntegration({ dataDir: dir, kimiHome: home });
  assert.equal(removed.removed, true);
  assert.equal(removed.restoredDefaultModel, 'Memcpy/kimi-k3.2-flash');
  assert.ok(!fs.readFileSync(cfgPath, 'utf8').includes('providers.kcw'));
  assert.ok(fs.readFileSync(cfgPath, 'utf8').includes('[providers.Memcpy]'));
});
