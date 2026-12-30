import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { atomicWriteFile, saveConfig } from './config.js';
import { contextWindowFor, defaultEffortFor, friendlyDisplayName, supportsImagesFor, validEffortsFor } from './model-utils.js';

export const PROVIDER_ID = 'kcw';
export const BEGIN_MARK = '# >>> kimi-cnt-workbuddy managed block >>>';
export const END_MARK = '# <<< kimi-cnt-workbuddy managed block <<<';

const tomlStr = (s) => JSON.stringify(String(s));

function escapeRegExp(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function kimiHomeDir(override = '') {
  return override || process.env.KIMI_CODE_HOME || path.join(os.homedir(), '.kimi-code');
}

export function kimiConfigPath(overrideHome = '') {
  return path.join(kimiHomeDir(overrideHome), 'config.toml');
}

export function findKimiExecutable(overrideHome = '') {
  const home = kimiHomeDir(overrideHome);
  const exeName = process.platform === 'win32' ? 'kimi.exe' : 'kimi';
  const candidates = [
    path.join(home, 'bin', exeName),
    path.join(os.homedir(), '.kimi-code', 'bin', exeName),
  ];
  for (const p of candidates) if (fs.existsSync(p)) return p;
  return 'kimi';
}

export function readTopDefaultModel(text) {
  const firstTable = text.search(/^\s*\[/m);
  const head = firstTable === -1 ? text : text.slice(0, firstTable);
  const m = head.match(/^\s*default_model\s*=\s*("(?:[^"\\]|\\.)*"|'[^']*')/m);
  if (!m) return '';
  try { return JSON.parse(m[1]); } catch { return m[1].replace(/^'|'$/g, ''); }
}

export function setTopDefaultModel(text, value) {
  const firstTable = text.search(/^\s*\[/m);
  const head = firstTable === -1 ? text : text.slice(0, firstTable);
  const rest = firstTable === -1 ? '' : text.slice(firstTable);
  const line = value ? `default_model = ${tomlStr(value)}` : null;
  const pattern = /^[ \t]*default_model[ \t]*=[^\r\n]*(?:\r?\n)?/m;
  let nextHead;
  if (pattern.test(head)) {
    nextHead = line ? head.replace(pattern, `${line}\n`) : head.replace(pattern, '');
  } else if (line) {
    nextHead = `${line}\n${head.replace(/^\r?\n+/, '')}`;
  } else {
    nextHead = head;
  }
  return `${nextHead}${rest}`;
}

export function stripManagedTomlBlocks(text) {
  let out = String(text);
  const markerRe = new RegExp(`[ \\t]*${escapeRegExp(BEGIN_MARK)}[\\s\\S]*?${escapeRegExp(END_MARK)}[ \\t]*\\r?\\n?`, 'g');
  out = out.replace(markerRe, '');

  // Also remove any stray unmarked kcw tables (provider or models."kcw/...") to stay idempotent.
  const lines = out.split(/\r?\n/);
  const kept = [];
  let skip = false;
  for (const line of lines) {
    const m = line.match(/^\s*\[([^\]]+)\]\s*$/);
    if (m) {
      const name = m[1].trim();
      skip = name === `providers.${PROVIDER_ID}` ||
        name.startsWith(`providers.${PROVIDER_ID}.`) ||
        name.startsWith(`models."${PROVIDER_ID}/`) ||
        name.startsWith(`models.'${PROVIDER_ID}/`);
    }
    if (!skip) kept.push(line);
  }
  return kept.join('\n').replace(/\n{4,}/g, '\n\n\n').replace(/^\s+/, '');
}

export function buildModelCapabilities(modelInfo = {}) {
  const levels = validEffortsFor(modelInfo).filter((e) => e !== 'none');
  const alwaysThink = modelInfo.supports_thinking_type === 'only' || modelInfo.always_thinking === true;
  const thinkingSupported = levels.length > 0 || alwaysThink || modelInfo.supports_reasoning === true || modelInfo.think_efforts?.support === true;
  const caps = [];
  if (thinkingSupported) caps.push('thinking');
  if (alwaysThink) caps.push('always_thinking');
  if (supportsImagesFor(modelInfo)) caps.push('image_in');
  if (modelInfo.supports_tool_call !== false) caps.push('tool_use');
  if (modelInfo.supports_dynamic_tools === true || modelInfo.dynamic_tools === true) caps.push('dynamically_loaded_tools');
  // Intentionally no video_in: Kimi uploads video to /files and sends ms:// IDs.
  return { caps, levels, defaultEffort: defaultEffortFor(modelInfo), alwaysThink };
}

export function buildKimiModelTable(modelId, modelInfo = {}, nameSuffix = ' (KCW)') {
  const alias = `${PROVIDER_ID}/${modelId}`;
  const lines = [
    `[models.${tomlStr(alias)}]`,
    `provider = ${tomlStr(PROVIDER_ID)}`,
    `model = ${tomlStr(modelId)}`,
    `max_context_size = ${contextWindowFor(modelInfo) || 128000}`,
  ];
  const disp = friendlyDisplayName(modelInfo || { id: modelId });
  lines.push(`display_name = ${tomlStr(`${disp}${nameSuffix || ''}`)}`);
  const { caps, levels, defaultEffort } = buildModelCapabilities(modelInfo);
  if (caps.length) lines.push(`capabilities = [${caps.map(tomlStr).join(', ')}]`);
  if (levels.length) {
    lines.push(`support_efforts = [${levels.map(tomlStr).join(', ')}]`);
    const def = levels.includes(defaultEffort) ? defaultEffort : levels.includes('high') ? 'high' : levels[0];
    lines.push(`default_effort = ${tomlStr(def)}`);
  }
  const maxOut = Number(modelInfo.max_output_size || modelInfo.max_tokens || modelInfo.maxOutputTokens || modelInfo.limit?.output || 0);
  if (Number.isFinite(maxOut) && maxOut > 0) lines.push(`max_output_size = ${Math.floor(maxOut)}`);
  return lines.join('\n');
}

/**
 * Pure transform on config.toml text: returns next text (never touches user's
 * non-kcw providers/models outside the managed block).
 */
export function renderIntegratedConfig(currentText, { proxyUrl, apiKey, modelIds, modelInfoFor = () => null, defaultModel, setDefault = true, nameSuffix = ' (KCW)' }) {
  let clean = stripManagedTomlBlocks(currentText);
  const chosenDefault = defaultModel && modelIds.includes(defaultModel) ? defaultModel : modelIds[0];
  const providerLines = [
    `[providers.${PROVIDER_ID}]`,
    `type = "kimi"`,
    `base_url = ${tomlStr(proxyUrl.replace(/\/+$/, ''))}`,
    `api_key = ${tomlStr(apiKey)}`,
  ].join('\n');
  const tables = [providerLines, ...modelIds.map((id) => buildKimiModelTable(id, modelInfoFor(id) || { id }, nameSuffix))];
  const block = `${BEGIN_MARK}\n# Generated by kimi-cnt-workbuddy. Use its UI to modify or remove.\n${tables.join('\n\n')}\n${END_MARK}\n`;
  clean = `${clean.replace(/\s+$/, '')}\n\n${block}`;
  if (setDefault && chosenDefault) {
    clean = setTopDefaultModel(clean, `${PROVIDER_ID}/${chosenDefault}`);
  }
  return clean;
}

export function isManagedInstalled(text) {
  return String(text || '').includes(BEGIN_MARK) || /^\s*\[providers\.kcw\]/m.test(String(text || ''));
}

export function runKimiDoctor(kimiHome = '') {
  const exe = findKimiExecutable(kimiHome);
  try {
    const res = spawnSync(exe, ['doctor'], {
      encoding: 'utf8',
      timeout: 25000,
      windowsHide: true,
      env: { ...process.env, KIMI_CODE_HOME: kimiHomeDir(kimiHome) },
    });
    const output = `${res.stdout || ''}${res.stderr || ''}`.trim();
    return { ok: res.status === 0 && !res.error, status: res.status, output: output.slice(0, 1500), error: res.error?.message || '' };
  } catch (err) {
    return { ok: false, output: '', error: err.message };
  }
}

function statePath(dataDir) {
  return path.join(dataDir, 'kimi-integration-state.json');
}

export function readIntegrationState(dataDir) {
  try { return JSON.parse(fs.readFileSync(statePath(dataDir), 'utf8')); } catch { return null; }
}

export function syncWorkBuddyLocalKeys(modelsFile, apiKey, expectedPort = null) {
  if (!modelsFile || !fs.existsSync(modelsFile)) return 0;
  try {
    const list = JSON.parse(fs.readFileSync(modelsFile, 'utf8'));
    if (!Array.isArray(list)) return 0;
    let changed = 0;
    for (const m of list) {
      if (!m || typeof m.url !== 'string') continue;
      const isLocal = /^http:\/\/(127\.0\.0\.1|localhost):\d+\/v1\/?$/.test(m.url.trim());
      if (isLocal && (!expectedPort || m.url.includes(`:${expectedPort}/`))) {
        if (m.apiKey !== apiKey) {
          m.apiKey = apiKey;
          changed += 1;
        }
      }
    }
    if (changed) {
      atomicWriteFile(modelsFile, `${JSON.stringify(list, null, 2)}\n`, 0o600);
    }
    return changed;
  } catch {
    return 0;
  }
}

export function ensureLocalApiKey(config, dataDir) {
  let created = false;
  if (!config.server.apiKey || !config.server.apiKey.startsWith('sk-')) {
    config.server.apiKey = `sk-kcw-${crypto.randomBytes(24).toString('hex')}`;
    saveConfig(dataDir, config);
    created = true;
  }
  // Keep any previously installed local WorkBuddy entries valid with the new key.
  const expectedPort = config.server.port || null;
  syncWorkBuddyLocalKeys(config.workbuddy?.modelsFile, config.server.apiKey, expectedPort);
  return { apiKey: config.server.apiKey, created };
}

export function getKimiIntegrationStatus({ config, dataDir, proxyUrl, kimiHome = '' }) {
  const cfgPath = kimiConfigPath(kimiHome);
  let text = '';
  try { text = fs.readFileSync(cfgPath, 'utf8'); } catch { /* missing */ }
  const st = readIntegrationState(dataDir);
  const installed = isManagedInstalled(text);
  const blockBaseMatch = text.match(/\[providers\.kcw\][\s\S]*?base_url\s*=\s*("(?:[^"\\]|\\.)*")/);
  let configuredUrl = '';
  if (blockBaseMatch) try { configuredUrl = JSON.parse(blockBaseMatch[1]); } catch { /* ignore */ }
  const currentDefaultModel = readTopDefaultModel(text);
  return {
    configPath: cfgPath,
    installed,
    currentDefaultModel,
    currentDefaultIsManaged: !currentDefaultModel || currentDefaultModel.startsWith(`${PROVIDER_ID}/`),
    managedDefaultModel: st?.defaultModel || '',
    modelIds: st?.modelIds || [],
    proxyUrl: proxyUrl.replace(/\/+$/, ''),
    configuredUrl,
    urlMatches: installed && configuredUrl === proxyUrl.replace(/\/+$/, ''),
    apiKey: config.server.apiKey || '',
    lastInstalledAt: st?.installedAt || null,
    lastBackupPath: st?.backupPath || null,
  };
}

export function installKimiIntegration({
  config, dataDir, proxyUrl, modelIds, defaultModel, setDefault = true, modelInfoFor = () => null, nameSuffix = ' (KCW)', kimiHome = '', verifyDoctor = true,
}) {
  ensureLocalApiKey(config, dataDir);
  if (!Array.isArray(modelIds) || modelIds.length === 0) {
    throw new Error('请至少选择一个要接入的模型');
  }
  const cleanIds = [...new Set(modelIds.map(String))];
  const chosenDefault = defaultModel && cleanIds.includes(defaultModel) ? defaultModel : cleanIds[0];

  const cfgPath = kimiConfigPath(kimiHome);
  fs.mkdirSync(path.dirname(cfgPath), { recursive: true });
  const currentText = fs.existsSync(cfgPath) ? fs.readFileSync(cfgPath, 'utf8') : '';
  const currentDefault = readTopDefaultModel(currentText);
  const prevState = readIntegrationState(dataDir);
  const previousDefaultModel = currentDefault && !currentDefault.startsWith(`${PROVIDER_ID}/`)
    ? currentDefault
    : (prevState?.previousDefaultModel ?? currentDefault);

  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const backupPath = `${cfgPath}.kcw-backup-${stamp}`;
  fs.writeFileSync(backupPath, currentText, 'utf8');
  const baselineDoctor = verifyDoctor ? runKimiDoctor(kimiHome) : null;

  const nextText = renderIntegratedConfig(currentText, {
    proxyUrl, apiKey: config.server.apiKey, modelIds: cleanIds,
    modelInfoFor, defaultModel: chosenDefault, setDefault, nameSuffix,
  });

  atomicWriteFile(cfgPath, nextText, 0o600);

  let doctor = null;
  if (verifyDoctor) {
    doctor = runKimiDoctor(kimiHome);
    if (!doctor.ok) {
      const norm = (v) => String(v || '').replace(/\s+/g, ' ').trim();
      const preExisting = baselineDoctor && !baselineDoctor.ok && norm(baselineDoctor.output) === norm(doctor.output);
      if (preExisting) {
        // Config had unrelated validation issues before our write (e.g. desktop-only
        // [experimental.desktop] keys the CLI doctor does not know). Keep our change.
        doctor = { ...doctor, preExistingIssue: true };
      } else {
        // Roll back automatically so Kimi Code is never left broken.
        fs.writeFileSync(cfgPath, currentText, 'utf8');
        throw new Error(`kimi doctor 校验未通过，已自动回滚 config.toml：${doctor.error || doctor.output}`);
      }
    }
  }

  const st = {
    modelIds: cleanIds,
    defaultModel: chosenDefault,
    setDefault,
    previousDefaultModel,
    nameSuffix,
    installedAt: Date.now(),
    backupPath,
    proxyUrl: proxyUrl.replace(/\/+$/, ''),
  };
  atomicWriteFile(statePath(dataDir), `${JSON.stringify(st, null, 2)}\n`, 0o600);
  return { ...st, configPath: cfgPath, doctor };
}

export function removeKimiIntegration({ dataDir, kimiHome = '' }) {
  const cfgPath = kimiConfigPath(kimiHome);
  if (!fs.existsSync(cfgPath)) return { removed: false, configPath: cfgPath };
  const currentText = fs.readFileSync(cfgPath, 'utf8');
  if (!isManagedInstalled(currentText)) return { removed: false, configPath: cfgPath };

  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const backupPath = `${cfgPath}.kcw-backup-${stamp}`;
  fs.writeFileSync(backupPath, currentText, 'utf8');

  const st = readIntegrationState(dataDir);
  let next = stripManagedTomlBlocks(currentText);
  const curDefault = readTopDefaultModel(next);
  if (curDefault.startsWith(`${PROVIDER_ID}/`)) {
    const restore = st?.previousDefaultModel || '';
    next = restore ? setTopDefaultModel(next, restore) : setTopDefaultModel(next, '');
  }
  atomicWriteFile(cfgPath, next, 0o600);
  try { fs.unlinkSync(statePath(dataDir)); } catch { /* ignore */ }
  return { removed: true, configPath: cfgPath, restoredDefaultModel: readTopDefaultModel(next), backupPath };
}
