import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

function ascii(value, fallback = '') {
  const cleaned = String(value ?? '').replace(/[^\x20-\x7e]/g, '').trim();
  return cleaned || fallback;
}

export function readDeviceId(kimiHome) {
  try {
    const file = path.join(kimiHome, 'device_id');
    const text = fs.readFileSync(file, 'utf8').trim();
    if (text) return text;
  } catch {
    // Fall through to per-account device id.
  }
  return null;
}

/**
 * Matches Kimi Code's createKimiDefaultHeaders() shape so OAuth and coding
 * requests carry the same identity headers as the official client.
 */
export function createIdentityHeaders(upstreamCfg, account) {
  const version = upstreamCfg.version || '2.5.1';
  const homeDir = upstreamCfg.kimiHome || path.join(os.homedir(), '.kimi-code');
  const deviceId = readDeviceId(homeDir) || account?.deviceId || 'kimi-cnt-workbuddy';
  return {
    'User-Agent': `${upstreamCfg.productName || 'kimi-code-cli'}/${version}`,
    'X-Msh-Platform': upstreamCfg.platform || 'kimi_code_cli',
    'X-Msh-Version': version,
    'X-Msh-Device-Name': ascii(os.hostname(), 'workbuddy'),
    'X-Msh-Device-Model': ascii(`Windows ${os.release()} ${os.arch()}`),
    'X-Msh-Os-Version': ascii(os.release()),
    'X-Msh-Device-Id': ascii(deviceId),
  };
}

export function maskToken(value) {
  if (!value || typeof value !== 'string') return '';
  if (value.length <= 12) return '***';
  return `${value.slice(0, 6)}…${value.slice(-4)}`;
}

export function maskApiKey(value) {
  if (!value || typeof value !== 'string') return '';
  if (value.length <= 8) return '***';
  return `${value.slice(0, 4)}***${value.slice(-3)}`;
}
