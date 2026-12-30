import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { atomicWriteFile } from './config.js';
import { maskApiKey, maskToken } from './identity.js';
import { isTokenFresh } from './oauth.js';

export class AccountStore {
  constructor({ dataDir, config, onSave }) {
    this.dataDir = dataDir;
    this.config = config;
    this.accountsDir = path.join(dataDir, 'accounts');
    this.onSave = onSave;
    this.cache = new Map();
    fs.mkdirSync(this.accountsDir, { recursive: true });
    for (const acc of this.config.accounts) {
      if (!acc.deviceId) acc.deviceId = crypto.randomUUID();
      if (typeof acc.priority !== 'number') acc.priority = 100;
      if (typeof acc.enabled !== 'boolean') acc.enabled = true;
    }
  }

  persist() {
    if (this.onSave) this.onSave(this.config);
  }

  get(id) {
    return this.config.accounts.find((a) => a.id === id) || null;
  }

  list() {
    return [...this.config.accounts].sort((a, b) => b.priority - a.priority || a.addedAt - b.addedAt);
  }

  secretPath(acc) {
    if (acc.shareCredentialFile && acc.credentialPath) {
      return path.resolve(acc.credentialPath);
    }
    return path.join(this.accountsDir, `${acc.id}.json`);
  }

  readSecret(acc) {
    if (!acc) return null;
    const file = this.secretPath(acc);
    try {
      const stat = fs.statSync(file);
      const cached = this.cache.get(acc.id);
      if (cached && cached.file === file && cached.mtimeMs === stat.mtimeMs) {
        return cached.value;
      }
      const value = JSON.parse(fs.readFileSync(file, 'utf8'));
      this.cache.set(acc.id, { file, mtimeMs: stat.mtimeMs, value });
      return value;
    } catch {
      this.cache.delete(acc.id);
      return null;
    }
  }

  writeSecret(acc, wire) {
    const file = this.secretPath(acc);
    atomicWriteFile(file, `${JSON.stringify(wire, null, 2)}\n`, 0o600);
    let mtimeMs = Date.now();
    try { mtimeMs = fs.statSync(file).mtimeMs; } catch { /* ignore */ }
    this.cache.set(acc.id, { file, mtimeMs, value: { ...wire } });
  }

  publicView(acc) {
    const secret = this.readSecret(acc) || {};
    const nowSec = Math.floor(Date.now() / 1000);
    const base = {
      id: acc.id,
      name: acc.name,
      alias: acc.alias || '',
      type: acc.type,
      enabled: Boolean(acc.enabled),
      priority: acc.priority,
      baseUrl: acc.baseUrl || '',
      credentialPath: acc.shareCredentialFile ? acc.credentialPath : '',
      shareCredentialFile: Boolean(acc.shareCredentialFile),
      addedAt: acc.addedAt,
      notes: acc.notes || '',
      credentialExists: Boolean(secret && Object.keys(secret).length),
      tokenPreview: acc.type === 'apikey' ? maskApiKey(secret.api_key) : maskToken(secret.access_token),
      tokenExpiresAt: secret.expires_at || null,
      tokenFresh: acc.type === 'oauth' ? isTokenFresh(secret, 60, nowSec) : Boolean(secret.api_key),
    };
    return base;
  }

  add(input) {
    const id = input.id || `acc_${crypto.randomBytes(6).toString('hex')}`;
    if (this.get(id)) throw new Error(`账号 ID 已存在: ${id}`);
    const now = Date.now();
    const priority =
      typeof input.priority === 'number' && Number.isFinite(input.priority)
        ? input.priority
        : (this.list()[0]?.priority ?? 0) + 10;
    const acc = {
      id,
      name: String(input.name || input.alias || `Kimi 账号 ${this.config.accounts.length + 1}`),
      alias: String(input.alias || ''),
      type: input.type === 'apikey' ? 'apikey' : 'oauth',
      enabled: input.enabled !== false,
      priority,
      baseUrl: input.baseUrl || '',
      credentialPath: input.credentialPath ? path.resolve(input.credentialPath) : '',
      shareCredentialFile: Boolean(input.shareCredentialFile && input.credentialPath),
      deviceId: input.deviceId || crypto.randomUUID(),
      addedAt: now,
      notes: String(input.notes || ''),
    };
    if (acc.shareCredentialFile && !input.token && !input.apiKey && !input.api_key) {
      const existing = this.readSecret(acc);
      if (!existing) throw new Error(`共享凭据文件不存在或不可读: ${acc.credentialPath}`);
    }
    this.config.accounts.push(acc);
    const secret = acc.type === 'apikey' ? { api_key: String(input.apiKey || input.api_key || '') } : input.token;
    if (secret) this.writeSecret(acc, secret);
    this.persist();
    return acc;
  }

  updateMeta(id, patch = {}) {
    const acc = this.get(id);
    if (!acc) throw new Error('账号不存在');
    for (const key of ['name', 'alias', 'baseUrl', 'notes']) {
      if (patch[key] !== undefined) acc[key] = String(patch[key]);
    }
    if (patch.priority !== undefined) {
      const p = Number(patch.priority);
      if (!Number.isFinite(p)) throw new Error('priority 必须是数字');
      acc.priority = p;
    }
    if (patch.enabled !== undefined) acc.enabled = Boolean(patch.enabled);
    if (patch.token || patch.apiKey || patch.api_key) {
      if (acc.type === 'apikey') {
        this.writeSecret(acc, { api_key: String(patch.apiKey || patch.api_key) });
      } else if (patch.token) {
        this.writeSecret(acc, patch.token);
      }
    }
    this.persist();
    return acc;
  }

  remove(id) {
    const idx = this.config.accounts.findIndex((a) => a.id === id);
    if (idx === -1) throw new Error('账号不存在');
    const [removed] = this.config.accounts.splice(idx, 1);
    const privateFile = path.join(this.accountsDir, `${removed.id}.json`);
    try { fs.unlinkSync(privateFile); } catch { /* ignore */ }
    this.cache.delete(id);
    this.persist();
    return removed;
  }

  reorder(orderedIds) {
    if (!Array.isArray(orderedIds)) throw new Error('orderedIds 必须是数组');
    const current = this.list();
    const known = new Set(current.map((a) => a.id));
    const cleanIds = orderedIds.filter((id) => known.has(id));
    for (const acc of current) {
      if (!cleanIds.includes(acc.id)) cleanIds.push(acc.id);
    }
    cleanIds.forEach((id, index) => {
      const acc = this.get(id);
      if (acc) acc.priority = (cleanIds.length - index) * 100;
    });
    this.persist();
    return this.list();
  }

  move(id, direction) {
    const current = this.list();
    const idx = current.findIndex((a) => a.id === id);
    if (idx === -1) throw new Error('账号不存在');
    const target = direction === 'up' ? idx - 1 : idx + 1;
    if (target < 0 || target >= current.length) return current;
    const arr = [...current];
    [arr[idx], arr[target]] = [arr[target], arr[idx]];
    return this.reorder(arr.map((a) => a.id));
  }
}
