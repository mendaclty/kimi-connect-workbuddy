const $ = (id) => document.getElementById(id);
let intStatus = null;
let intModels = [];
let intSelected = null;
let intShowVariants = false;
let intDefaultInitialized = false;
let poolState = null;
let settingsFilled = false;
let wbState = null;
let wbAutoFilled = false;
let wbLoginPollTimer = null;
let toastTimer = null;

function esc(v) {
  return String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}
function fmtTime(ts) { return ts ? new Date(ts).toLocaleString('zh-CN', { hour12: false }) : '—'; }
function fmtDur(ms) {
  const s = Math.max(0, Math.ceil(ms / 1000));
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.floor(s / 60)}分${s % 60}秒`;
  return `${Math.floor(s / 3600)}时${Math.floor((s % 3600) / 60)}分`;
}
function toast(msg) {
  const el = $('toast');
  el.textContent = msg;
  el.classList.remove('hidden');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.add('hidden'), 3800);
}
async function api(path, method = 'GET', body) {
  const opts = { method, headers: {} };
  if (body !== undefined) { opts.headers['Content-Type'] = 'application/json'; opts.body = JSON.stringify(body); }
  const res = await fetch(path, opts);
  let data = {};
  try { data = await res.json(); } catch { data = {}; }
  if (!res.ok) throw new Error(data.error?.message || data.error || `HTTP ${res.status}`);
  return data;
}
async function copyText(text) {
  try { await navigator.clipboard.writeText(text); toast('已复制到剪贴板'); }
  catch {
    const ta = document.createElement('textarea');
    ta.value = text; document.body.appendChild(ta); ta.select(); document.execCommand('copy'); ta.remove(); toast('已复制');
  }
}

document.querySelectorAll('.nav-item[data-page]').forEach((btn) => {
  btn.addEventListener('click', () => {
    document.querySelectorAll('.nav-item[data-page]').forEach((b) => b.classList.remove('active'));
    document.querySelectorAll('.page').forEach((p) => p.classList.add('hidden'));
    btn.classList.add('active');
    $(`page-${btn.dataset.page}`).classList.remove('hidden');
  });
});

// ================= Kimi Code integration =================
const FALLBACK_CORE_IDS = ['kimi-k3.2-flash', 'kimi-k3.1-pro', 'kimi-k3-1', 'kimi-k2.8-preview'];
function isCoreIntModel(m) { return m.core !== undefined ? Boolean(m.core) : FALLBACK_CORE_IDS.includes(m.id); }
function selectedIntModels() {
  const known = new Set(intModels.map((m) => m.id));
  return [...(intSelected || [])].filter((id) => known.has(id));
}
function reconcileIntSelection() {
  const known = new Set(intModels.map((m) => m.id));
  const coreIds = intModels.filter((m) => isCoreIntModel(m)).map((m) => m.id);
  if (!intSelected) {
    const saved = intStatus?.installed && intStatus.modelIds?.length ? intStatus.modelIds : null;
    intSelected = new Set((saved || coreIds).filter((id) => known.has(id)));
  } else {
    for (const id of [...intSelected]) if (!known.has(id)) intSelected.delete(id);
  }
  if (intSelected.size === 0) intSelected = new Set(coreIds);
}
function refreshDefaultOptions() {
  const ids = intModels.filter((m) => intSelected?.has(m.id)).map((m) => m.id);
  const sel = $('int-default-model');
  const prev = sel.value || intStatus?.managedDefaultModel || '';
  sel.innerHTML = ids.map((id) => `<option value="${esc(id)}">${esc(id)}</option>`).join('');
  if (ids.includes(prev)) sel.value = prev;
  else if (ids.length) sel.value = ids[0];
  const cnt = $('int-selected-count');
  if (cnt) cnt.textContent = `已选 ${ids.length} 个`;
}
function renderIntModels() {
  const box = $('int-model-list');
  if (!intModels.length) { box.innerHTML = '<span class="muted small">暂无模型，点击右侧「刷新 WorkBuddy 模型目录」。</span>'; return; }
  reconcileIntSelection();
  const visible = intModels.filter((m) => isCoreIntModel(m) || intShowVariants || intSelected.has(m.id));
  box.innerHTML = visible.map((m) => {
    const label = m.friendly_name || m.display_name || m.id;
    const extra = [];
    if (m.context_length) extra.push(`${Math.round(m.context_length / 1000)}K`);
    if (m.credit_multiplier !== undefined) extra.push(`x${m.credit_multiplier} 积分`);
    if (!isCoreIntModel(m)) extra.push('WorkBuddy 其他模型');
    return `
      <label class="chip" title="${esc(m.display_name || m.id)}">
        <input type="checkbox" value="${esc(m.id)}" ${intSelected.has(m.id) ? 'checked' : ''} />
        <span><span class="chip-name">${esc(label)}</span><br /><span class="chip-sub">${esc(extra.join(' · ') || m.id)}</span></span>
      </label>`;
  }).join('');
  refreshDefaultOptions();
}
function renderIntStatus() {
  if (!intStatus) return;
  $('int-proxy-url').value = intStatus.proxyUrl;
  $('int-api-key').value = intStatus.apiKey || '';
  const badge = $('int-top-status');
  badge.textContent = intStatus.installed ? '已接入 Kimi Code' : '尚未接入';
  badge.className = `badge ${intStatus.installed ? 'green' : 'gray'}`;
  const box = $('int-status-box');
  box.className = `info-box mt16 ${intStatus.installed ? 'ok' : ''}`;
  const activeProvider = (intStatus.currentDefaultModel || '').split('/')[0];
  box.innerHTML = `
    <div>当前状态：<b>${intStatus.installed ? '✓ 已写入 Kimi Code 配置' : '未写入'}</b>${intStatus.urlMatches === false && intStatus.installed ? ' <span class="err-text">（端口与当前服务不一致，建议重新点一次一键接入）</span>' : ''}</div>
    ${intStatus.installed ? `<div>已注册供应商 <code>kcw</code>，含 ${intStatus.modelIds.length} 个模型：${intStatus.modelIds.map((m) => `<code>${esc(m)}</code>`).join(' ')}</div>` : ''}
    <div>Kimi Code 当前默认模型：<code>${esc(intStatus.currentDefaultModel || '未设置')}</code>${activeProvider && activeProvider !== 'kcw' ? `（当前使用 <b>${esc(activeProvider)}</b> 供应商；本软件的 <code>kcw</code> 仍保留在「切换供应商」菜单随时可切回来）` : ''}　配置路径：<code>${esc(intStatus.configPath)}</code></div>
    <div class="muted small">切换方式：在 Kimi Code 模型选择器底部点「切换供应商」→ 选 <code>kcw</code>，即可看到本软件接入的模型（按供应商分组，和 Memcpy / 大号等并列）；<code>kimi provider list</code> 也能看到 <code>kcw type=kimi</code>。这些模型的实际推理走你 <b>WorkBuddy 账号的积分</b>，不再消耗 Kimi Code 账号额度。</div>
  `;
  if (!intDefaultInitialized) {
    $('int-set-default').checked = intStatus.currentDefaultIsManaged !== false;
    intDefaultInitialized = true;
  }
  refreshDefaultOptions();
}
async function loadIntegrate() {
  try { intStatus = await api('/admin/api/kimi-integration'); renderIntStatus(); } catch (err) { toast(`读取接入状态失败: ${err.message}`); }
}
async function loadIntModels() {
  try { const data = await api('/admin/api/models'); intModels = data.data || []; renderIntModels(); } catch { /* ignore */ }
}
$('btn-copy-url').addEventListener('click', () => copyText($('int-proxy-url').value));
$('btn-copy-key').addEventListener('click', () => copyText($('int-api-key').value));
$('btn-toggle-key').addEventListener('click', () => {
  const el = $('int-api-key');
  el.type = el.type === 'password' ? 'text' : 'password';
  $('btn-toggle-key').textContent = el.type === 'password' ? '显示' : '隐藏';
});
$('btn-rotate-key').addEventListener('click', async () => {
  try {
    if (!confirm('重新生成本地 API Key？若 Kimi Code 已接入会自动用新 Key 重写配置并校验；已有 WorkBuddy 本地模型的 Key 也会同步。')) return;
    const r = await api('/admin/api/apikey/rotate', 'POST', {});
    toast('已更换 Key' + (r.updatedKimiConfig ? '，并已更新 Kimi Code 配置' : ''));
    await loadIntegrate();
  } catch (err) { toast(err.message); }
});
$('btn-int-select-all').addEventListener('click', () => {
  const boxes = [...$('int-model-list').querySelectorAll('input[type=checkbox]')];
  if (!boxes.length) return;
  const allChecked = boxes.every((b) => b.checked);
  boxes.forEach((b) => { b.checked = !allChecked; if (b.checked) intSelected.add(b.value); else intSelected.delete(b.value); });
  refreshDefaultOptions();
});
$('int-show-variants').addEventListener('change', (e) => { intShowVariants = e.target.checked; renderIntModels(); });
$('int-model-list').addEventListener('change', (e) => {
  if (e.target.type !== 'checkbox') return;
  if (e.target.checked) intSelected.add(e.target.value); else intSelected.delete(e.target.value);
  refreshDefaultOptions();
});
$('btn-int-refresh-models').addEventListener('click', async () => {
  try {
    toast('正在通过 WorkBuddy 账号刷新真实模型目录…');
    const r = await api('/admin/api/models/refresh', 'POST', {});
    intModels = r.data || [];
    renderIntModels();
    if (r.ok === false) toast(`刷新失败: ${r.error || ''}`);
    else toast(`模型目录已刷新（${r.results?.[0]?.name || 'WorkBuddy'}：${intModels.length} 个模型）`);
  } catch (err) { toast(err.message); }
});
$('btn-kcw-install').addEventListener('click', async () => {
  const btn = $('btn-kcw-install');
  try {
    const ids = selectedIntModels();
    if (!ids.length) return toast('请至少勾选一个模型');
    btn.disabled = true; btn.textContent = '正在写入并校验…';
    const r = await api('/admin/api/kimi-integration/install', 'POST', {
      modelIds: ids, defaultModel: $('int-default-model').value,
      setDefault: $('int-set-default').checked, nameSuffix: $('int-name-suffix').value,
      verifyDoctor: $('int-verify-doctor').checked,
    });
    intStatus = r.status; renderIntStatus();
    const box = $('int-status-box');
    box.className = 'info-box mt16 ok';
    box.innerHTML += `<div><b>✓ 一键接入完成！</b>备份已保存在 <code>${esc(r.backupPath)}</code></div>${r.doctor ? `<div class="muted small">${r.doctor.ok ? 'kimi doctor 校验通过' : (r.doctor.preExistingIssue ? 'kimi doctor 校验通过（配置中已有桌面版 experimental 段的既存提示，与本次写入无关）' : esc(r.doctor.output || ''))}</div>` : ''}`;
    toast('已接入 Kimi Code 本体（走 WorkBuddy 账号积分）');
  } catch (err) {
    const box = $('int-status-box');
    box.className = 'info-box mt16 err';
    box.textContent = `接入失败：${err.message}`;
    toast(`接入失败：${err.message}`);
  } finally { btn.disabled = false; btn.textContent = '一键接入 Kimi Code 本体'; }
});
$('btn-kcw-remove').addEventListener('click', async () => {
  if (!confirm('取消接入并移除 config.toml 中由本软件写入的模型？若默认模型仍指向 kcw/ 将恢复为原来的默认模型。')) return;
  try { await api('/admin/api/kimi-integration/remove', 'POST', {}); toast('已取消接入并还原配置'); await loadIntegrate(); }
  catch (err) { toast(err.message); }
});
$('btn-kcw-test').addEventListener('click', async () => {
  const btn = $('btn-kcw-test'); const box = $('int-test-result');
  try {
    btn.disabled = true; btn.textContent = '测试中…';
    box.classList.remove('hidden'); box.className = 'info-box mt12';
    box.textContent = '正在通过本地网关向 WorkBuddy 上游发送一条真实测试请求（会消耗少量 WorkBuddy 积分）…';
    const r = await api('/admin/api/kimi-integration/test', 'POST', { model: $('int-default-model').value || 'kimi-k3.2-flash' });
    box.className = `info-box mt12 ${r.ok ? 'ok' : 'err'}`;
    box.innerHTML = r.ok
      ? `<b>✓ 测试成功（HTTP ${r.status}，${r.latencyMs}ms，WorkBuddy 账号 ${esc(r.account || '')}）</b><br />模型回复：<code>${esc(r.content || '(空)')}</code>`
      : `<b>✗ 测试失败（HTTP ${r.status}）</b><br />${esc(r.error)}`;
  } catch (err) {
    box.className = 'info-box mt12 err'; box.textContent = `测试异常：${err.message}`;
  } finally { btn.disabled = false; btn.textContent = '发送测试请求（消耗少量 WorkBuddy 积分）'; }
});

// ================= WorkBuddy accounts (priority pool) =================
function renderWb() {
  if (!wbState) return;
  const list = wbState.accounts || [];
  const pool = wbState.pool || {};
  $('wb-pool-summary').textContent = `可用 ${pool.available ?? 0} · 冷却 ${pool.cooling ?? 0} · 需重登 ${pool.needsRelogin ?? 0} · 共 ${pool.total ?? list.length}`;
  const top = list.find((a) => a.enabled && a.poolAvailable && !a.needsRelogin);
  const topEl = $('wb-top-account');
  if (top) { topEl.className = 'badge green'; topEl.textContent = `优先使用：${top.name || top.nickname}`; }
  else { topEl.className = 'badge orange'; topEl.textContent = '暂无可用账号'; }
  $('nav-wb-badge').textContent = String(list.length);
  if (!wbAutoFilled) {
    $('wb-auto-enabled').checked = Boolean(wbState.autoConfig?.enabled);
    $('wb-auto-time').value = wbState.autoConfig?.time || '09:10';
    wbAutoFilled = true;
  }
  const batch = wbState.batch;
  const checkBtn = $('btn-wb-checkin-all');
  if (checkBtn) {
    checkBtn.disabled = Boolean(batch && batch.running);
    checkBtn.textContent = batch && batch.running ? '签到进行中…' : '一键签到（全部参与账号）';
  }
  if (batch && (batch.running || batch.finishedAt)) {
    const pct = batch.total ? Math.round((batch.completed / batch.total) * 100) : 100;
    const okCount = batch.results.filter((r) => r.status === 'claimed' || r.status === 'already').length;
    $('wb-batch-box').innerHTML = `<div class="progress-track"><div class="progress-fill" style="width:${pct}%"></div></div>
      ${batch.running ? `正在处理 ${esc(batch.current)}（${batch.completed}/${batch.total}）` : `上次完成于 ${fmtTime(batch.finishedAt)}（${okCount}/${batch.total} 成功/已签）`}
      ${!batch.running && batch.results.length ? `<details style="margin-top:4px"><summary style="cursor:pointer">查看签到明细</summary><div style="margin-top:4px">${batch.results.map((r) => `<div class="${r.status === 'failed' ? 'err-text' : ''}">· ${esc(r.name)}：${esc(r.message || r.status)}</div>`).join('')}</div></details>` : ''}`;
  } else if (wbState.autoState?.lastRunAt) {
    $('wb-batch-box').textContent = `上次自动签到：${fmtTime(wbState.autoState.lastRunAt)}（${wbState.autoState.lastSummary || ''}）`;
  }
  const box = $('wb-accounts-list');
  const active = document.activeElement;
  if (active && box.contains(active) && active.tagName === 'INPUT' && ['text', 'number', 'search'].includes(active.type)) return;
  if (!list.length) {
    box.innerHTML = '<div class="muted small">暂无 WorkBuddy 账号。点上方「跳转网站登录 WorkBuddy」或「导入插件已有账号」。</div>';
    return;
  }
  const now = Date.now();
  box.innerHTML = list.map((a, i) => {
    const st = a.status || {};
    const ci = st.checkin, cr = st.credits;
    let statusBadge = ''; let cls = 'disabled';
    if (a.needsRelogin) { statusBadge = '<span class="badge red">需重新登录</span>'; cls = 'cooling'; }
    else if (!a.enabled) statusBadge = '<span class="badge gray">已禁用</span>';
    else if (a.cooling && a.cooldownUntil && a.cooldownUntil > now) { statusBadge = `<span class="badge orange">冷却中 · 剩 ${fmtDur(a.cooldownUntil - now)}</span>`; cls = 'cooling'; }
    else if (a.poolAvailable) { statusBadge = '<span class="badge green">可用</span>'; cls = 'available'; }
    else { statusBadge = '<span class="badge orange">不可用</span>'; cls = 'cooling'; }
    const sourceLabel = a.source === 'vault' ? '插件导入' : a.source === 'oauth' ? '网站登录' : (a.source || '—');
    const creditsText = cr ? Number(cr.total).toLocaleString('zh-CN', { maximumFractionDigits: 2 }) : '—';
    const creditsSub = cr
      ? (cr.expiringSoon > 0 ? `72h 内到期 ${Number(cr.expiringSoon).toLocaleString('zh-CN', { maximumFractionDigits: 2 })}` : '无即将到期积分')
      : '点「刷新积分」读取';
    const checkinText = ci ? (ci.todayCheckedIn ? '✓ 已签到' : '未签到') : '—';
    const checkinSub = ci ? `连签 ${ci.streakDays || 0} 天 · 今日 +${ci.todayCredit ?? ci.dailyCredit ?? 0}` : '尚未读取';
    const laneText = a.lanes ? `${a.lanes.active} / ${a.lanes.queued}` : '—';
    const lastErr = a.lastError && !a.needsRelogin ? `<div class="err-text">最近错误（${esc(a.lastError.kind || '')}）：${esc(a.lastError.message || '')}</div>` : '';
    const reloginHint = a.needsRelogin
      ? '<div class="acc-hint">该账号登录态已失效（refresh token 已 revoked）。点上方「跳转网站登录 WorkBuddy」用同一账号重新登录，会自动刷新凭据并恢复为可用；无需删除账号。</div>'
      : '';
    return `<div class="acc-card ${cls}" data-wbid="${esc(a.accountId)}">
      <div class="acc-top">
        <div class="acc-identity">
          <span class="rank-badge">#${i + 1}</span>
          <div>
            <div class="acc-title">
              <span class="acc-name">${esc(a.alias || a.nickname || a.name || a.accountId)}</span>
              ${a.alias && a.nickname ? `<span class="muted small">${esc(a.nickname)}</span>` : ''}
              <span class="badge blue">${a.region === 'cn' ? '国内版' : '国际版'}</span>
              ${statusBadge}
            </div>
            <div class="acc-meta">
              <span>来源 ${esc(sourceLabel)}</span>
              <span>UID ${esc(a.uidShort || '—')}</span>
              <span>Token 有效期至 ${fmtTime(a.expiresAtMs)}</span>
            </div>
          </div>
        </div>
        <div class="prio-box">
          <span class="muted small">优先级</span>
          <input class="prio-input" type="number" value="${esc(a.priority ?? 0)}" data-wb-role="prio" title="数值越大越优先" />
          <button class="btn icon-btn" data-wbact="up" ${i === 0 ? 'disabled' : ''} title="上移（提高优先级）">↑</button>
          <button class="btn icon-btn" data-wbact="down" ${i === list.length - 1 ? 'disabled' : ''} title="下移（降低优先级）">↓</button>
          <button class="btn btn-sm btn-primary" data-wbact="save-prio">保存</button>
        </div>
      </div>
      <div class="account-stats">
        <div class="stat"><span class="stat-label">积分余额</span><span class="stat-value">${esc(creditsText)}</span><span class="stat-sub">${esc(creditsSub)}</span></div>
        <div class="stat"><span class="stat-label">今日签到</span><span class="stat-value">${esc(checkinText)}</span><span class="stat-sub">${esc(checkinSub)}</span></div>
        <div class="stat"><span class="stat-label">并发 / 排队</span><span class="stat-value">${esc(laneText)}</span><span class="stat-sub">账号调用成功 ${a.successCount || 0} · 失败 ${a.failCount || 0}</span></div>
        <div class="stat"><span class="stat-label">本机累计 Token</span><span class="stat-value">${(a.promptTokens || 0).toLocaleString()} in / ${(a.completionTokens || 0).toLocaleString()} out</span><span class="stat-sub">上次成功 ${fmtTime(a.lastOkAt)}</span></div>
      </div>
      <div class="acc-bottom">
        <div class="inline-actions wrap">
          <label class="check"><input type="checkbox" data-wb-role="enabled" ${a.enabled ? 'checked' : ''} /> 参与调度与签到</label>
          <label class="inline-edit">备注名 <input data-wb-role="alias" value="${esc(a.alias || '')}" placeholder="如：主力号 / 备用号" maxlength="32" /></label>
        </div>
        <div class="acc-actions">
          <button class="btn btn-sm" data-wbact="checkin">立即签到</button>
          <button class="btn btn-sm" data-wbact="benefit">领福利</button>
          <button class="btn btn-sm" data-wbact="refresh">刷新积分</button>
          <button class="btn btn-sm btn-soft-danger" data-wbact="del">移除</button>
        </div>
      </div>
      ${reloginHint}
      ${lastErr}
      ${!a.needsRelogin && st.error ? `<div class="err-text">${esc(st.error)}</div>` : ''}
    </div>`;
  }).join('');
}
async function loadWb() {
  try { wbState = await api('/admin/api/wb/state'); renderWb(); } catch { /* ignore */ }
}
$('btn-wb-login').addEventListener('click', async () => {
  try {
    const info = await api('/admin/api/wb/login/start', 'POST', { region: $('wb-login-region').value });
    if (window.kcwDesktop) window.kcwDesktop.openExternal(info.verificationUri); else window.open(info.verificationUri, '_blank');
    $('wb-login-box').classList.remove('hidden');
    $('wb-login-box').innerHTML = `<div>已在浏览器打开 WorkBuddy 官方登录页：<a class="btn-link" href="${esc(info.verificationUri)}" target="_blank" rel="noopener">点击重新打开 →</a></div><div id="wb-login-status" class="muted small">等待网页登录确认…</div>`;
    clearInterval(wbLoginPollTimer);
    wbLoginPollTimer = setInterval(async () => {
      try {
        const r = await api('/admin/api/wb/login/poll', 'POST', { loginId: info.loginId });
        const st = $('wb-login-status');
        if (r.status === 'done') { clearInterval(wbLoginPollTimer); if (st) st.innerHTML = `<b style="color:var(--green)">✓ 登录成功：${esc(r.account?.name || '')}</b>`; toast('WorkBuddy 账号登录成功'); loadWb(); setTimeout(loadIntModels, 1500); }
        else if (r.status === 'error') { clearInterval(wbLoginPollTimer); if (st) st.innerHTML = `<span class="err-text">${esc(r.error)}</span>`; }
      } catch { /* retry */ }
    }, 2000);
  } catch (err) { toast(`登录发起失败: ${err.message}`); }
});
$('btn-wb-import-vault').addEventListener('click', async () => {
  try { const r = await api('/admin/api/wb/import-vault', 'POST', {}); toast(`扫描完成：新增 ${r.imported}，当前共 ${r.total} 个 WorkBuddy 账号`); loadWb(); setTimeout(loadIntModels, 1500); }
  catch (err) { toast(err.message); }
});
$('btn-wb-checkin-all').addEventListener('click', async () => {
  const btn = $('btn-wb-checkin-all');
  try {
    btn.disabled = true; btn.textContent = '正在启动签到…';
    await api('/admin/api/wb/checkin-all', 'POST', { claimBenefits: $('wb-batch-benefits').checked });
    toast('已开始一键签到');
    const timer = setInterval(async () => { await loadWb(); if (wbState && wbState.batch && !wbState.batch.running) clearInterval(timer); }, 1000);
  } catch (err) { toast(err.message); btn.disabled = false; btn.textContent = '一键签到（全部参与账号）'; }
});
$('btn-wb-refresh-all').addEventListener('click', async () => {
  const btn = $('btn-wb-refresh-all');
  try { btn.disabled = true; btn.textContent = '刷新中…'; toast('正在只读刷新积分与签到状态…'); await api('/admin/api/wb/refresh-all', 'POST', {}); await loadWb(); toast('刷新完成'); }
  catch (err) { toast(err.message); }
  finally { btn.disabled = false; btn.textContent = '刷新积分与状态'; }
});
$('btn-wb-save-auto').addEventListener('click', async () => {
  try { await api('/admin/api/wb/auto', 'POST', { enabled: $('wb-auto-enabled').checked, time: $('wb-auto-time').value.trim() }); toast('自动签到已保存'); wbAutoFilled = true; loadWb(); }
  catch (err) { toast(err.message); }
});
$('wb-accounts-list').addEventListener('change', async (e) => {
  const card = e.target.closest('[data-wbid]');
  if (!card || e.target.dataset.wbRole !== 'enabled') return;
  try { await api(`/admin/api/wb/accounts/${encodeURIComponent(card.dataset.wbid)}`, 'POST', { enabled: e.target.checked }); loadWb(); }
  catch (err) { toast(err.message); }
});
$('wb-accounts-list').addEventListener('click', async (e) => {
  const btn = e.target.closest('button[data-wbact]');
  if (!btn) return;
  const card = btn.closest('[data-wbid]');
  const id = encodeURIComponent(card.dataset.wbid);
  const act = btn.dataset.wbact;
  try {
    btn.disabled = true;
    if (act === 'up' || act === 'down') await api(`/admin/api/wb/accounts/${id}/move`, 'POST', { direction: act });
    else if (act === 'save-prio') {
      const p = Number(card.querySelector('[data-wb-role=prio]').value);
      if (!Number.isFinite(p)) throw new Error('优先级必须是数字');
      const alias = card.querySelector('[data-wb-role=alias]').value.trim();
      await api(`/admin/api/wb/accounts/${id}`, 'POST', { priority: p, alias });
      toast('已保存优先级与备注名');
    } else if (act === 'checkin') { const r = await api(`/admin/api/wb/accounts/${id}/checkin`, 'POST', { claimBenefits: $('wb-batch-benefits').checked }); toast(r.result.message || ''); }
    else if (act === 'benefit') { const r = await api(`/admin/api/wb/accounts/${id}/benefit`, 'POST', {}); toast(r.result.message || ''); }
    else if (act === 'refresh') { await api(`/admin/api/wb/accounts/${id}/refresh`, 'POST', {}); toast('已刷新该账号的积分与签到状态'); }
    else if (act === 'del') { if (!confirm('从列表移除该 WorkBuddy 账号（不影响桌面端/插件文件）？')) return; await api(`/admin/api/wb/accounts/${id}`, 'DELETE'); }
    await loadWb();
  } catch (err) { toast(err.message); }
  finally { btn.disabled = false; }
});

// ================= Settings =================
function fillSettingsForm() {
  if (!poolState) return;
  const p = poolState.pool || {};
  $('cfg-affinity').value = p.affinityMode || 'session';
  $('cfg-concurrency').value = p.maxConcurrencyPerAccount ?? 2;
  $('cfg-max-failover').value = p.maxFailoverAccounts ?? (p.maxAccountsPerRequest || 3);
  $('cfg-cooldown').value = Math.round((p.cooldownMs || 60000) / 1000);
  $('cfg-quota-cooldown').value = Math.round((p.quotaCooldownMs || 300000) / 1000);
  $('cfg-auth-cooldown').value = Math.round((p.authCooldownMs || 300000) / 1000);
  $('cfg-risk-cooldown').value = Math.round((p.riskCooldownMs || 7200000) / 60000);
  $('cfg-ttl-min').value = Math.round((p.sessionTtlMs || 1800000) / 60000);
  $('cfg-stickiness').checked = p.sessionStickiness !== false;
  $('cfg-model-cooldown').checked = p.modelCooldown !== false;
  $('cfg-model-map').value = JSON.stringify(poolState.models?.map || {}, null, 2);
  settingsFilled = true;
}
async function loadState() {
  try {
    poolState = await api('/admin/api/state');
    if (!settingsFilled) fillSettingsForm();
    if (poolState.dataDir) $('rt-data-dir').textContent = poolState.dataDir;
  } catch { /* ignore */ }
}
$('btn-save-config').addEventListener('click', async () => {
  try {
    const map = JSON.parse($('cfg-model-map').value || '{}');
    await api('/admin/api/config', 'POST', {
      pool: {
        affinityMode: $('cfg-affinity').value,
        maxConcurrencyPerAccount: Number($('cfg-concurrency').value) || 2,
        maxFailoverAccounts: Number($('cfg-max-failover').value) || 3,
        cooldownMs: Number($('cfg-cooldown').value) * 1000,
        quotaCooldownMs: Number($('cfg-quota-cooldown').value) * 1000,
        authCooldownMs: Number($('cfg-auth-cooldown').value) * 1000,
        riskCooldownMs: Number($('cfg-risk-cooldown').value) * 60000,
        sessionTtlMs: Number($('cfg-ttl-min').value) * 60000,
        sessionStickiness: $('cfg-stickiness').checked,
        modelCooldown: $('cfg-model-cooldown').checked,
      },
      models: { map },
    });
    toast('策略已保存并立即生效'); settingsFilled = false; loadState();
  } catch (err) { toast(err.message); }
});
$('btn-reset-config').addEventListener('click', () => {
  $('cfg-affinity').value = 'session';
  $('cfg-concurrency').value = 2;
  $('cfg-max-failover').value = 3;
  $('cfg-cooldown').value = 60;
  $('cfg-quota-cooldown').value = 300;
  $('cfg-auth-cooldown').value = 300;
  $('cfg-risk-cooldown').value = 120;
  $('cfg-ttl-min').value = 30;
  $('cfg-stickiness').checked = true;
  $('cfg-model-cooldown').checked = true;
  toast('已填入推荐默认值，点击「保存策略配置」后生效');
});

// ================= Runtime / updates =================
async function loadHealth() {
  const textEl = $('side-status-text');
  const dotEl = document.querySelector('.side-status .dot');
  if (!textEl) return;
  try {
    const h = await fetch('/healthz', { cache: 'no-store' }).then((r) => r.json());
    const a = h.accounts || {};
    textEl.textContent = `网关运行中 · ${a.available ?? 0}/${a.enabled ?? 0} 个账号可用`;
    if (dotEl) dotEl.className = `dot ${(a.available ?? 0) > 0 ? 'green' : 'orange'}`;
  } catch {
    textEl.textContent = '网关未响应';
    if (dotEl) dotEl.className = 'dot red';
  }
}
async function initRuntime() {
  if (window.kcwDesktop) {
    try {
      const v = await window.kcwDesktop.getVersion();
      $('side-version').textContent = `v${v}`;
      const rt = await window.kcwDesktop.getRuntime();
      $('rt-mode').textContent = rt.packaged ? '桌面安装版（含自动更新与托盘）' : '桌面开发模式（源码目录）';
      if (rt.dataDir) $('rt-data-dir').textContent = rt.dataDir;
    } catch { /* ignore */ }
    window.kcwDesktop.onUpdateStatus(async (msg) => {
      const txt = $('update-status-text');
      if (msg.type === 'trigger-check') $('btn-check-update').click();
      else if (msg.type === 'checking' && txt) txt.textContent = '正在检查更新…';
      else if (msg.type === 'available') {
        toast(`发现新版本 v${msg.version}`);
        if (txt) txt.textContent = `发现新版本 v${msg.version}，是否下载？`;
        if (confirm(`发现新版本 v${msg.version}，立即下载更新？`)) await window.kcwDesktop.downloadUpdate();
      } else if (msg.type === 'progress' && txt) txt.textContent = `正在下载更新：${Number(msg.percent || 0).toFixed(1)}%`;
      else if (msg.type === 'downloaded') { if (confirm(`v${msg.version} 已下载完成，立即重启并安装？`)) window.kcwDesktop.installUpdate(); }
      else if (msg.type === 'none' && txt) txt.textContent = '当前已是最新版本。';
      else if (msg.type === 'error' && txt) txt.textContent = `更新检查提示：${msg.message}`;
    });
  } else {
    $('rt-mode').textContent = 'CLI 服务模式（npm start）';
  }
}
async function checkUpdates() {
  if (!window.kcwDesktop) {
    toast('CLI 模式请使用 npm start 运行最新源码；在线更新请使用桌面安装版。');
    $('update-status-text').textContent = '当前为 CLI 模式，在线更新仅在桌面安装版中启用。';
    return;
  }
  const r = await window.kcwDesktop.checkForUpdates();
  if (r.message) { $('update-status-text').textContent = r.message; toast(r.message); }
}
$('btn-check-update').addEventListener('click', checkUpdates);
$('btn-page-check-update').addEventListener('click', checkUpdates);
$('btn-open-data-dir').addEventListener('click', async () => {
  const dir = $('rt-data-dir').textContent;
  if (window.kcwDesktop && dir && dir !== '—') window.kcwDesktop.openPath(dir); else toast(`数据目录：${dir}`);
});

loadIntegrate();
loadIntModels();
loadState();
loadWb();
loadHealth();
initRuntime();
setInterval(loadIntegrate, 6000);
setInterval(loadWb, 5000);
setInterval(loadState, 15000);
setInterval(loadHealth, 10000);
