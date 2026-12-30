import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const PROJECT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

export function defaultDataDir() {
  return process.env.KCW_DATA_DIR ? path.resolve(process.env.KCW_DATA_DIR) : path.join(PROJECT_ROOT, 'data');
}

export function defaultConfig() {
  return {
    version: 1,
    server: {
      host: '127.0.0.1',
      port: 17891,
      apiKey: '',
      maxBodyMiB: 64,
    },
    upstream: {
      baseUrl: 'https://api.kimi.com/coding/v1',
      oauthHost: 'https://auth.kimi.com',
      clientId: '17e5f671-d194-4dfb-9706-5516cb48c098',
      version: '2.5.1',
      platform: 'kimi_code_cli',
      productName: 'kimi-code-cli',
      kimiHome: path.join(os.homedir(), '.kimi-code'),
    },
    pool: {
      sessionStickiness: true,
      affinityMode: 'session',
      sessionTtlMs: 30 * 60 * 1000,
      maxAccountsPerRequest: 0,
      maxFailoverAccounts: 3,
      maxConcurrencyPerAccount: 2,
      queueTimeoutMs: 90 * 1000,
      riskCooldownMs: 2 * 60 * 60 * 1000,
      maxEscalatedCooldownMs: 30 * 60 * 1000,
      cooldownMs: 60 * 1000,
      quotaCooldownMs: 5 * 60 * 1000,
      authCooldownMs: 5 * 60 * 1000,
      forbiddenCooldownMs: 2 * 60 * 1000,
      serverErrorCooldownMs: 30 * 1000,
      modelCooldown: true,
      minQuotaRemainingPercent: 0,
      autoRefreshQuotas: true,
      quotaRefreshIntervalMs: 5 * 60 * 1000,
      firstByteTimeoutMs: 120 * 1000,
      nonStreamTimeoutMs: 300 * 1000,
      streamIdleTimeoutMs: 180 * 1000,
    },
    models: {
      map: {},
      stripPrefixes: ['kimi-code/', 'managed:kimi-code/'],
      preserveResponseModel: true,
      effortMap: {
        minimal: 'low',
        medium: 'high',
        xhigh: 'max',
        none: 'low',
        off: 'low',
      },
    },
    workbuddy: {
      modelsFile: path.join(os.homedir(), '.workbuddy', 'models.json'),
      cnBase: '',
      chatBase: '',
      autoCheckin: {
        enabled: false,
        time: '09:10',
        claimBenefits: false,
      },
    },
    accounts: [],
  };
}

function isPlainObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

export function deepMerge(base, extra) {
  if (Array.isArray(base) || Array.isArray(extra)) {
    return extra !== undefined ? extra : base;
  }
  if (!isPlainObject(base) || !isPlainObject(extra)) {
    return extra !== undefined ? extra : base;
  }
  const out = { ...base };
  for (const [k, v] of Object.entries(extra)) {
    out[k] = k in base ? deepMerge(base[k], v) : v;
  }
  return out;
}

export function configPathFor(dataDir) {
  return path.join(dataDir, 'config.json');
}

export function atomicWriteFile(filePath, content, mode = 0o600) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2)}.tmp`;
  fs.writeFileSync(tmp, content, { encoding: 'utf8', mode });
  try {
    fs.renameSync(tmp, filePath);
  } catch (err) {
    // Windows occasionally rejects rename if another process is mid-read; retry once.
    try {
      fs.copyFileSync(tmp, filePath);
    } finally {
      try { fs.unlinkSync(tmp); } catch { /* ignore */ }
    }
    if (!fs.existsSync(filePath)) throw err;
  }
}

export function saveConfig(dataDir, config) {
  atomicWriteFile(configPathFor(dataDir), `${JSON.stringify(config, null, 2)}\n`, 0o600);
}

export function loadConfig(dataDir) {
  fs.mkdirSync(path.join(dataDir, 'accounts'), { recursive: true });
  const file = configPathFor(dataDir);
  let loaded = {};
  if (fs.existsSync(file)) {
    loaded = JSON.parse(fs.readFileSync(file, 'utf8'));
  }
  const config = deepMerge(defaultConfig(), loaded);
  // External non-secret upstream adapter config (editable without reinstalling).
  const adapterFile = path.join(dataDir, 'adapter.json');
  if (!fs.existsSync(adapterFile)) {
    const adapter = (({ baseUrl, oauthHost, clientId, version, platform, productName }) => ({ baseUrl, oauthHost, clientId, version, platform, productName }))(config.upstream);
    atomicWriteFile(adapterFile, `${JSON.stringify(adapter, null, 2)}\n`, 0o600);
  } else {
    try {
      const adapter = JSON.parse(fs.readFileSync(adapterFile, 'utf8'));
      for (const k of ['baseUrl', 'oauthHost', 'clientId', 'version', 'platform', 'productName']) {
        if (typeof adapter[k] === 'string' && adapter[k].trim()) config.upstream[k] = adapter[k].trim();
      }
    } catch { /* ignore malformed adapter override */ }
  }
  if (!fs.existsSync(file)) saveConfig(dataDir, config);
  return config;
}

export function parseCliArgs(argv = process.argv.slice(2)) {
  const args = { dataDir: defaultDataDir(), host: null, port: null };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--data-dir') args.dataDir = path.resolve(argv[++i]);
    else if (a === '--host') args.host = argv[++i];
    else if (a === '--port') args.port = Number(argv[++i]);
    else if (a.startsWith('--data-dir=')) args.dataDir = path.resolve(a.slice(11));
    else if (a.startsWith('--host=')) args.host = a.slice(7);
    else if (a.startsWith('--port=')) args.port = Number(a.slice(7));
  }
  if (process.env.KCW_PORT) args.port = Number(process.env.KCW_PORT);
  return args;
}
