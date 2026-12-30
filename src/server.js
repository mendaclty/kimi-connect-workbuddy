import { parseCliArgs } from './config.js';
import { createProxyApp } from './app.js';
import { ensureLocalApiKey } from './kimi-integrate.js';

const args = parseCliArgs();
const app = createProxyApp({ dataDir: args.dataDir });
ensureLocalApiKey(app.config, args.dataDir);
const host = args.host || process.env.KCW_HOST || app.config.server.host;
const port = args.port ?? app.config.server.port;

const addr = await app.start({ host, port });
const actualPort = typeof addr === 'object' ? addr.port : port;
console.log(`[kimi-cnt-workbuddy] OpenAI 接口: http://${host === '0.0.0.0' ? '127.0.0.1' : host}:${actualPort}/v1`);
console.log(`[kimi-cnt-workbuddy] 管理面板:   http://127.0.0.1:${actualPort}/admin`);
console.log(`[kimi-cnt-workbuddy] 数据目录:   ${args.dataDir}`);
const wbAccounts = app.wbManager.listPublic();
console.log(`[kimi-cnt-workbuddy] WorkBuddy 账号: ${wbAccounts.filter((a) => a.enabled).length} / ${wbAccounts.length} 个启用（上游按优先级消耗 WorkBuddy 积分）`);
if (!wbAccounts.length) {
  console.log('[kimi-cnt-workbuddy] 提示：尚未添加 WorkBuddy 账号。可打开管理面板「WorkBuddy 账号」跳转网站登录，或导入插件已有账号。');
}

// Warm the WorkBuddy model catalog and account statuses in the background.
setImmediate(async () => {
  await app.refreshWbCatalog().catch(() => {});
  if (app.config.pool.autoRefreshQuotas && wbAccounts.length) {
    await app.wbManager.refreshAllStatus().catch(() => {});
  }
});

const timer = setInterval(async () => {
  if (!app.config.pool.autoRefreshQuotas) return;
  const list = app.wbManager.listAccounts().filter((a) => a.enabled !== false);
  if (list.length) await app.wbManager.refreshAllStatus().catch(() => {});
  // Refresh catalog if empty or older than 30 minutes (picks up new WorkBuddy models).
  const st = app.wbCatalog.status();
  if (!st.fetchedAt || Date.now() - st.fetchedAt > 30 * 60 * 1000) {
    await app.refreshWbCatalog().catch(() => {});
  }
}, Math.max(60000, app.config.pool.quotaRefreshIntervalMs || 300000));
timer.unref();

let shuttingDown = false;
async function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`\n[kimi-cnt-workbuddy] 收到 ${signal}，正在退出…`);
  clearInterval(timer);
  try { await app.close(); } catch { /* ignore */ }
  process.exit(0);
}
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
