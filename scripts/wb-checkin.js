import { defaultDataDir, loadConfig } from '../src/config.js';

const config = loadConfig(defaultDataDir());
const base = process.env.KCW_ADMIN_URL || `http://127.0.0.1:${config.server.port}`;
const args = process.argv.slice(2);
const claimBenefits = args.includes('--benefits');

try {
  const batch = await fetch(`${base}/admin/api/wb/checkin-all`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ wait: true, claimBenefits }),
    signal: AbortSignal.timeout(300000),
  }).then(async (r) => {
    const data = await r.json();
    if (!r.ok) throw new Error(data.error || `HTTP ${r.status}`);
    return data;
  });

  console.log(`WorkBuddy 签到完成：共 ${batch.total} 个账号`);
  for (const row of batch.results) {
    const tag = row.status === 'claimed' ? '已签+' + row.credit : row.status === 'already' ? '已签过' : '失败';
    console.log(`  [${tag}] ${row.name} — ${row.message}`);
  }
} catch (err) {
  console.error(`签到请求失败（请确认反代已启动 npm start）: ${err.message}`);
  process.exit(1);
}
