import fs from 'node:fs';
import path from 'node:path';
import { atomicWriteFile } from './config.js';
import { contextWindowFor, defaultEffortFor, friendlyDisplayName, isCoreModel, KNOWN_KIMI_MODEL_IDS, supportsImagesFor, validEffortsFor } from './model-utils.js';

const LOCAL_PROXY_URL = /^http:\/\/(127\.0\.0\.1|localhost):\d+\/v\d*\/?$/i;

/** True for entries this tool manages in WorkBuddy's models.json. */
export function isKcwManagedModelEntry(entry) {
  if (!entry || typeof entry !== 'object') return false;
  const url = typeof entry.url === 'string' ? entry.url.trim() : '';
  if (!LOCAL_PROXY_URL.test(url)) return false;
  if (typeof entry.name === 'string' && /\(KCW\)\s*$/.test(entry.name)) return true;
  return KNOWN_KIMI_MODEL_IDS.has(String(entry.id || '')) || entry.vendor === 'Custom' && isCoreModel(entry.id);
}

export function buildWorkBuddyCustomModel({ modelId, modelInfo, proxyUrl, apiKey, nameSuffix = ' (KCW)' }) {
  const display = friendlyDisplayName(modelInfo || { id: modelId });
  const supportedEfforts = validEffortsFor(modelInfo);
  return {
    id: modelId,
    name: `${display}${nameSuffix || ''}`,
    vendor: 'Custom',
    url: proxyUrl.replace(/\/+$/, ''),
    apiKey: apiKey || 'kimi-cnt-workbuddy-local',
    supportsToolCall: true,
    supportsImages: supportsImagesFor(modelInfo),
    supportsReasoning: modelInfo?.supports_reasoning !== false,
    useCustomProtocol: false,
    maxInputTokens: contextWindowFor(modelInfo),
    maxOutputTokens: 32768,
    reasoning: {
      supportedEfforts,
      defaultEffort: defaultEffortFor(modelInfo),
      canDisableThinking: false,
    },
  };
}

export function installWorkBuddyModels({ modelsFile, entries, pruneManaged = true }) {
  fs.mkdirSync(path.dirname(modelsFile), { recursive: true });
  let existing = [];
  let backupPath = null;
  if (fs.existsSync(modelsFile)) {
    const raw = fs.readFileSync(modelsFile, 'utf8').trim();
    if (raw) {
      const parsed = JSON.parse(raw);
      if (!Array.isArray(parsed)) throw new Error(`${modelsFile} 不是 JSON 数组，已中止`);
      existing = parsed;
    }
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    backupPath = `${modelsFile}.kcw-backup-${stamp}`;
    fs.copyFileSync(modelsFile, backupPath);
  }

  const desired = new Set(entries.map((e) => e.id));
  const removedIds = [];
  // Drop stale entries previously written by this tool that are no longer selected,
  // while never touching the user's own custom models (non-local URLs or other ids).
  const kept = existing.filter((m) => {
    if (!m || typeof m !== 'object') return false;
    if (desired.has(m.id)) return true;
    if (pruneManaged && isKcwManagedModelEntry(m)) {
      removedIds.push(m.id);
      return false;
    }
    return true;
  });

  const merged = [...kept];
  for (const entry of entries) {
    const idx = merged.findIndex((m) => m && m.id === entry.id);
    if (idx >= 0) merged[idx] = entry;
    else merged.push(entry);
  }
  atomicWriteFile(modelsFile, `${JSON.stringify(merged, null, 2)}\n`, 0o600);
  return { path: modelsFile, backupPath, total: merged.length, installedIds: entries.map((e) => e.id), removedIds };
}
