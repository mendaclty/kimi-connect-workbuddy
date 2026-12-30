import { defaultDataDir, loadConfig } from '../src/config.js';

const config = loadConfig(defaultDataDir());
const base = process.env.KCW_ADMIN_URL || `http://127.0.0.1:${config.server.port}`;

try {
  const [health, state, wb] = await Promise.all([
    fetch(`${base}/healthz`).then((r) => r.json()),
    fetch(`${base}/admin/api/state`).then((r) => r.json()),
    fetch(`${base}/admin/api/wb/state`).then((r) => r.json()),
  ]);
  console.log('服务健康:', `ok=${health.ok} upstream=${health.upstream}`);
  console.log('OpenAI 地址:', state.server.proxyUrl);
  console.log('WorkBuddy 账号池（按优先级从高到低）:');
  for (const [i, a] of (wb.accounts || []).entries()) {
    const st = !a.enabled ? '禁用' : a.poolAvailable ? '可用' : a.cooldownUntil ? `冷却至 ${new Date(a.cooldownUntil).toLocaleTimeString()}` : '不可用';
    const credits = a.status?.credits?.total;
    console.log(`${String(i + 1).padStart(2)}. [${st}] ${a.name || a.nickname} (优先级 ${a.priority}, ${a.region}) 积分 ${credits ?? '—'}`);
  }
} catch (err) {
  console.error(`连接反代失败 (${base}): ${err.message}`);
  process.exit(1);
}
