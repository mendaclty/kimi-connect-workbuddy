import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { defaultConfig } from '../src/config.js';
import { AccountStore } from '../src/store.js';
import { TokenManager } from '../src/token-manager.js';
import { AccountPool } from '../src/pool.js';

function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'kcw-test-'));
}

function makeOAuthToken(expOffsetSec = 3600, tag = 't1') {
  return {
    access_token: `at-${tag}`,
    refresh_token: `rt-${tag}`,
    expires_at: Math.floor(Date.now() / 1000) + expOffsetSec,
    expires_in: 3600,
    scope: 'kimi-code',
    token_type: 'Bearer',
  };
}

test('TokenManager refreshes expired OAuth token once under concurrency and persists wire format', async () => {
  const dir = tmpDir();
  const cfg = defaultConfig();
  const store = new AccountStore({ dataDir: dir, config: cfg, onSave: () => {} });
  const acc = store.add({ type: 'oauth', name: 'A', token: makeOAuthToken(-10, 'old') });

  let calls = 0;
  const fakeFetch = async (url, opts) => {
    calls += 1;
    assert.ok(String(url).endsWith('/api/oauth/token'));
    const body = opts.body.toString();
    assert.ok(body.includes('grant_type=refresh_token'));
    assert.ok(body.includes('refresh_token=rt-old'));
    return new Response(JSON.stringify({
      access_token: 'at-new',
      refresh_token: 'rt-new',
      expires_in: 900,
      token_type: 'Bearer',
    }), { status: 200 });
  };
  const tm = new TokenManager({ store, upstreamConfig: cfg.upstream, fetchImpl: fakeFetch });

  const results = await Promise.all([tm.getToken(acc), tm.getToken(acc), tm.getToken(acc)]);
  assert.equal(calls, 1);
  for (const r of results) assert.equal(r.token, 'at-new');

  const onDisk = JSON.parse(fs.readFileSync(store.secretPath(acc), 'utf8'));
  assert.equal(onDisk.access_token, 'at-new');
  assert.equal(onDisk.refresh_token, 'rt-new');
  assert.ok(typeof onDisk.expires_at === 'number');
});

test('TokenManager recovers from external refresh-token rotation via source file re-read', async () => {
  const dir = tmpDir();
  const cfg = defaultConfig();
  const store = new AccountStore({ dataDir: dir, config: cfg, onSave: () => {} });
  const acc = store.add({ type: 'oauth', name: 'A', token: makeOAuthToken(-10, 'old') });
  const fakeFetch = async () => new Response(JSON.stringify({ error: 'invalid_grant' }), { status: 400 });
  const tm = new TokenManager({ store, upstreamConfig: cfg.upstream, fetchImpl: fakeFetch });

  // Simulate Kimi CLI rotating and writing new token 50ms after our refresh starts.
  setTimeout(() => {
    store.writeSecret(acc, makeOAuthToken(900, 'from-cli'));
  }, 50);

  const { token } = await tm.getToken(acc, { forceRefresh: true });
  assert.equal(token, 'at-from-cli');
});

test('AccountPool respects priority, stickiness, cooldown and recovery', async () => {
  const dir = tmpDir();
  const cfg = defaultConfig();
  cfg.pool.cooldownMs = 2000;
  cfg.pool.modelCooldown = true;
  const store = new AccountStore({ dataDir: dir, config: cfg, onSave: () => {} });
  const aLow = store.add({ type: 'apikey', apiKey: 'k1', name: 'low', priority: 10 });
  const aHigh = store.add({ type: 'apikey', apiKey: 'k2', name: 'high', priority: 50 });
  const aMid = store.add({ type: 'apikey', apiKey: 'k3', name: 'mid', priority: 30 });

  const pool = new AccountPool({ store, dataDir: dir, poolConfig: cfg.pool });
  assert.deepEqual(pool.getCandidates('k3', null).map((a) => a.id), [aHigh.id, aMid.id, aLow.id]);

  // 429 cooldown on high for model k3 only -> mid becomes first for k3, high still first for other model.
  pool.recordFailure(aHigh, 'k3', { kind: 'rate_limit', scope: 'model:k3', cooldownMs: 5000, message: 'rate' });
  assert.deepEqual(pool.getCandidates('k3', null).map((a) => a.id), [aMid.id, aLow.id]);
  assert.deepEqual(pool.getCandidates('other-model', null).map((a) => a.id), [aHigh.id, aMid.id, aLow.id]);

  // Stickiness: bind affinity to mid on k3 -> mid first.
  pool.recordSuccess(aMid, 'k3', 'aff-1', { prompt_tokens: 5, completion_tokens: 3 });
  assert.equal(pool.getCandidates('k3', 'aff-1')[0].id, aMid.id);
  // Non-sticky affinity still picks highest available priority (mid).
  assert.equal(pool.getCandidates('k3', 'other-aff')[0].id, aMid.id);
  assert.equal(pool.states[aLow.id].promptTokens, 0);
  assert.equal(pool.states[aMid.id].promptTokens, 5);
});
