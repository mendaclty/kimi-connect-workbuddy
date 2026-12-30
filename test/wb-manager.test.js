import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { defaultConfig } from '../src/config.js';
import { WbAccountManager } from '../src/wb-manager.js';

function makeMockWbFetch(stateByUid) {
  const calls = { claims: 0, refreshes: 0, tokenPolls: 0 };
  const fetchImpl = async (url, opts = {}) => {
    const u = new URL(url);
    const method = opts.method || 'GET';
    const body = opts.body ? JSON.parse(opts.body) : {};
    void body; void method;

    if (u.pathname === '/v2/plugin/auth/state') {
      return Response.json({ code: 0, msg: 'OK', data: { state: 'state-abc', authUrl: 'https://www.codebuddy.cn/login?state=state-abc' } });
    }
    if (u.pathname === '/v2/plugin/auth/token' && u.searchParams.get('state')) {
      calls.tokenPolls += 1;
      if (calls.tokenPolls === 1) return Response.json({ code: 1001, msg: 'pending' });
      return Response.json({ code: 0, msg: 'OK', data: { accessToken: 'at-oauth-new', refreshToken: 'rt-oauth-new', expiresIn: 3600, domain: 'www.codebuddy.cn' } });
    }
    if (u.pathname === '/v2/plugin/account') {
      return Response.json({ code: 0, data: { uid: 'uid-oauth-1', nickname: '139****1111', domain: 'www.codebuddy.cn' } });
    }
    if (u.pathname === '/v2/plugin/auth/token/refresh') {
      calls.refreshes += 1;
      assert.ok(opts.headers['X-Refresh-Token']);
      return Response.json({ code: 0, data: { accessToken: 'at-refreshed-new', refreshToken: 'rt-refreshed-new', expiresIn: 3600 } });
    }

    const at = (opts.headers?.Authorization || '').replace('Bearer ', '');
    let st = Object.values(stateByUid).find((s) => s.accessToken === at);
    if (!st) {
      return Response.json({ code: 12153, msg: 'Offline user session not found' }, { status: 401 });
    }

    if (u.pathname === '/v2/billing/meter/checkin-activity-status') {
      return Response.json({ code: 0, msg: 'OK', data: { active: true, today_checked_in: st.todayCheckedIn, streak_days: st.streakDays || 3, daily_credit: 100, today_credit: st.todayCheckedIn ? 100 : 0, total_credits: 500 } });
    }
    if (u.pathname === '/v2/billing/meter/daily-checkin') {
      calls.claims += 1;
      st.todayCheckedIn = true;
      st.streakDays = (st.streakDays || 3) + 1;
      return Response.json({ code: 0, msg: 'OK', data: { credit: 100, streak_days: st.streakDays } });
    }
    if (u.pathname === '/v2/billing/meter/get-user-resource') {
      return Response.json({
        code: 0, msg: 'OK',
        data: { Response: { Data: { Accounts: [{ CapacityUnit: 'credits', CapacityType: 1, CycleCapacityRemain: 500, CycleCapacitySize: 500, PackageName: '测试包', ExpiredTime: Date.now() + 86400000 }] } } },
      });
    }
    if (u.pathname === '/billing/meter/compensation-status') return Response.json({ code: 0, data: { active: true, claimed: false, credit_num: 200 } });
    if (u.pathname === '/billing/meter/gift-status') return Response.json({ code: 0, data: { active: false, claimed: true, credit_num: 0 } });
    if (u.pathname === '/billing/meter/claim-compensation') return Response.json({ code: 0, data: {} });
    return Response.json({ code: 404, msg: 'not found' }, { status: 404 });
  };
  return { fetchImpl, calls };
}

test('WbAccountManager OAuth website login, check-in dedupe, refresh, vault import and auto-checkin', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kcw-wb-'));
  const homeDir = path.join(dir, 'home');
  const vaultDir = path.join(homeDir, '.dsh', 'workbuddy-vault', 'cn');
  fs.mkdirSync(vaultDir, { recursive: true });

  // Seed one account in plugin's vault format.
  fs.writeFileSync(path.join(vaultDir, 'acc1.json'), JSON.stringify({
    version: 1,
    accountId: 'acc1',
    auth: { accessToken: 'at-vault-1', refreshToken: 'rt-vault-1', expiresAt: Date.now() + 3600e3, lastRefreshTime: Date.now(), domain: 'www.codebuddy.cn' },
    account: { uid: 'uid-1', nickname: '138****0001' },
  }));

  const stateByUid = {
    'uid-1': { accessToken: 'at-vault-1', todayCheckedIn: false, streakDays: 4 },
    'uid-oauth-1': { accessToken: 'at-oauth-new', todayCheckedIn: true, streakDays: 8 },
  };
  const { fetchImpl, calls } = makeMockWbFetch(stateByUid);
  const config = defaultConfig();
  const mgr = new WbAccountManager({ dataDir: dir, config, fetchImpl, homeDir, dshHome: path.join(homeDir, '.dsh') });

  // Import vault
  const imp = mgr.importFromPluginVault();
  assert.equal(imp.imported, 1);
  assert.equal(imp.total, 1);
  // Second import dedupes (no duplicates).
  const imp2 = mgr.importFromPluginVault();
  assert.equal(imp2.imported, 0);
  assert.equal(mgr.accounts.size, 1);

  // OAuth login start -> poll pending -> poll done (bypass 1.5s throttle by adjusting nextPollAt via small wait or sleep 1.6s).
  const start = await mgr.startOAuthLogin({ region: 'cn' });
  assert.equal(start.verificationUri, 'https://www.codebuddy.cn/login?state=state-abc');
  const p1 = await mgr.pollOAuthLogin(start.loginId);
  assert.equal(p1.status, 'pending');
  await new Promise((r) => setTimeout(r, 1600));
  const p2 = await mgr.pollOAuthLogin(start.loginId);
  assert.equal(p2.status, 'done');
  assert.equal(p2.account.nickname, '139****1111');
  assert.equal(mgr.accounts.size, 2);
  // Polling again after completion still returns done (cached session result).
  const p3 = await mgr.pollOAuthLogin(start.loginId);
  assert.equal(p3.status, 'done');

  // Batch check-in: vault account unchecked -> claimed, oauth account already checked -> already.
  const batch = await mgr.runBatchCheckin({ claimBenefits: true });
  assert.equal(batch.total, 2);
  assert.equal(calls.claims, 1);
  const claimedRow = batch.results.find((r) => r.accountId !== p2.account.accountId);
  assert.equal(claimedRow.status, 'claimed');
  assert.equal(claimedRow.credit, 100);
  assert.ok(claimedRow.claimedBenefits.includes('compensation'));
  const pub = mgr.listPublic();
  for (const row of pub) {
    assert.equal(row.status.checkin.todayCheckedIn, true);
    assert.equal(row.status.credits.total, 500);
    // Token strings must never leak in public API view.
    assert.equal(row.accessToken, undefined);
    assert.equal(row.refreshToken, undefined);
  }

  // Second batch: nobody claims again because everyone is checked in.
  const batch2 = await mgr.runBatchCheckin({});
  assert.equal(calls.claims, 1);
  assert.ok(batch2.results.every((r) => r.status === 'already'));

  // Force expired token on vault account -> ensureFreshToken calls refresh endpoint.
  const vaultAcc = [...mgr.accounts.values()].find((a) => a.source === 'vault');
  vaultAcc.expiresAtMs = Date.now() - 10000;
  const tok = await mgr.ensureFreshToken(vaultAcc);
  assert.equal(tok, 'at-refreshed-new');
  assert.equal(calls.refreshes, 1);
  // stateByUid token changed after refresh -> update mock to recognize refreshed token for later ticks
  stateByUid['uid-1'].accessToken = 'at-refreshed-new';

  // Auto check-in scheduler: enabled at 08:00, tick at 09:30 runs once per day.
  mgr.configureAuto({ enabled: true, time: '08:00' });
  // Mark both unchecked so next auto tick claims for both.
  for (const s of Object.values(stateByUid)) s.todayCheckedIn = false;
  const beforeAuto = calls.claims;
  const d1 = new Date('2026-12-30T09:30:00');
  await mgr.tick(d1);
  assert.equal(calls.claims, beforeAuto + 2);
  await mgr.tick(new Date('2026-12-30T10:00:00'));
  assert.equal(calls.claims, beforeAuto + 2); // same day: not repeated
  mgr.dispose();
});
