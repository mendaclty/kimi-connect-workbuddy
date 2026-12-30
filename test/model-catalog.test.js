import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { CORE_MODEL_IDS, friendlyDisplayName, pickDefaultModelIds, toOpenAiModel } from '../src/model-utils.js';
import { parseCreditMultiplier, parseWbCatalogDocument } from '../src/wb-catalog.js';
import { buildWorkBuddyCustomModel, installWorkBuddyModels } from '../src/workbuddy.js';

const rawModels = [
  { id: 'kimi-k3.2-flash', name: 'Kimi-K3.2-Flash', credits: 'x0.10 credits', maxInputTokens: 1000000, maxOutputTokens: 128000, supportsImages: true, supportsToolCall: true, reasoning: { canDisableThinking: false, defaultEffort: 'high', supportedEfforts: ['low', 'medium', 'high', 'xhigh', 'max'] } },
  { id: 'kimi-k3.1-pro', name: 'Kimi-K3.1-Pro', credits: 'x0.97 credits', maxInputTokens: 1000000, maxOutputTokens: 32000, supportsImages: true, supportsToolCall: true, reasoning: { canDisableThinking: false, defaultEffort: 'high', supportedEfforts: ['low', 'high', 'max'] } },
  { id: 'kimi-k3-1', name: 'Kimi-K3', credits: 'x1.62 credits', maxInputTokens: 1000000, maxOutputTokens: 32000, supportsImages: true, supportsToolCall: true, reasoning: { effort: 'medium' } },
  { id: 'kimi-k2.8-preview', name: 'Kimi-K2.8-Preview', credits: 'x0.77 credits', maxInputTokens: 1000000, maxOutputTokens: 64000, supportsImages: true, supportsToolCall: true, reasoning: { canDisableThinking: true, defaultEffort: 'high', supportedEfforts: ['low', 'high', 'max'] } },
  { id: 'kimi-k2.5', name: 'Kimi-K2.5', credits: 'x0.45 credits', maxInputTokens: 164000, maxOutputTokens: 32000, supportsImages: true, supportsToolCall: true, reasoning: { effort: 'high' } },
  { id: 'deepseek-v4.1-flash', name: 'DeepSeek-V4.1-Flash', credits: 'x0.11 credits', maxInputTokens: 1000000, maxOutputTokens: 128000, supportsImages: true, supportsToolCall: true },
  { id: 'auto', name: 'Auto', credits: 'x0 credits', maxInputTokens: 128000, maxOutputTokens: 8192 },
];

const doc = {
  code: 0,
  data: {
    models: rawModels,
    agents: [{ name: 'cli', models: ['kimi-k3.2-flash', 'kimi-k3.1-pro', 'kimi-k3-1', 'kimi-k2.8-preview', 'deepseek-v4.1-flash'] }],
  },
};

test('WorkBuddy catalog parser keeps the cli roster order and parses credits/context/reasoning', () => {
  assert.equal(parseCreditMultiplier('x0.10 credits'), 0.1);
  assert.equal(parseCreditMultiplier('x1.62 credits'), 1.62);
  const models = parseWbCatalogDocument(doc);
  assert.deepEqual(models.map((m) => m.id), ['kimi-k3.2-flash', 'kimi-k3.1-pro', 'kimi-k3-1', 'kimi-k2.8-preview', 'deepseek-v4.1-flash']);
  const k3 = models[0];
  assert.equal(k3.context_length, 1000000);
  assert.equal(k3.max_tokens, 128000);
  assert.equal(k3.credit_multiplier, 0.1);
  assert.equal(k3.supports_image_in, true);
  assert.equal(k3.supports_thinking_type, 'only');
  assert.deepEqual(k3.think_efforts.valid_efforts, ['low', 'medium', 'high', 'xhigh', 'max']);
  assert.equal(models[4].supports_reasoning, false);
  assert.equal(models[4].credit_multiplier, 0.11);
});

test('Default exposed models are exactly the 4 Kimi models visible in WorkBuddy (kimi-* ids)', () => {
  const models = parseWbCatalogDocument(doc);
  assert.deepEqual([...CORE_MODEL_IDS], ['kimi-k3.2-flash', 'kimi-k3.1-pro', 'kimi-k3-1', 'kimi-k2.8-preview']);
  assert.deepEqual(pickDefaultModelIds(models), ['kimi-k3.2-flash', 'kimi-k3.1-pro', 'kimi-k3-1', 'kimi-k2.8-preview']);
  const apiModels = models.map((m) => toOpenAiModel(m));
  assert.deepEqual(apiModels.filter((m) => m.core).map((m) => m.id), [...CORE_MODEL_IDS]);
  assert.equal(apiModels.filter((m) => m.core).length, 4);
  assert.equal(apiModels.find((m) => m.id === 'deepseek-v4.1-flash').core, false);
  assert.equal(apiModels[0].display_name, 'Kimi-K3.2-Flash');
  assert.equal(apiModels[0].credit_multiplier, 0.1);
});

test('friendlyDisplayName strips retiring notes and keeps WorkBuddy names', () => {
  assert.equal(friendlyDisplayName({ id: 'kimi-k3.2-flash', name: 'Kimi-K3.2-Flash' }), 'Kimi-K3.2-Flash');
  assert.equal(friendlyDisplayName({ id: 'kimi-k2.8-preview', name: 'Kimi-K2.8-Preview (Retiring Jan 12, 2027)' }), 'Kimi-K2.8-Preview');
});

test('Installing WorkBuddy custom models prunes all stale KCW local entries while keeping user models', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kcw-wbmodels-'));
  const modelsFile = path.join(dir, 'models.json');
  const userModels = [
    { id: 'mimo-v2.6-pro', name: 'mimo-v2.6-pro', vendor: 'Custom', url: 'https://token-plan-cn.xiaomimimo.com/v1', apiKey: '***' },
    { id: 'MiniMax-M3.1-Flash', name: 'MiniMax-M3.1-Flash', vendor: 'Custom', url: 'https://api.minimaxi.com/v1', apiKey: '***' },
    { id: 'gpt-6-astra', name: 'gpt-6-astra', vendor: 'Custom', url: 'https://ai.input.im', apiKey: '***' },
  ];
  // Old direction's KCW entries written by the previous version.
  const oldEntries = [
    { id: 'k3.2-flash', name: 'K3.2 Flash (KCW)', vendor: 'Custom', url: 'http://127.0.0.1:17891/v1', apiKey: 'sk-old' },
    { id: 'kimi-for-coding', name: 'K2.8 Preview (KCW)', vendor: 'Custom', url: 'http://127.0.0.1:17891/v1', apiKey: 'sk-old' },
    { id: 'k3.1-pro-highspeed', name: 'K3.1 Pro Highspeed (KCW)', vendor: 'Custom', url: 'http://127.0.0.1:17891/v1', apiKey: 'sk-old' },
  ];
  fs.writeFileSync(modelsFile, JSON.stringify([...userModels, ...oldEntries], null, 2));

  const coreInfos = parseWbCatalogDocument(doc).filter((m) => CORE_MODEL_IDS.includes(m.id));
  const entries = coreInfos.map((m) => buildWorkBuddyCustomModel({ modelId: m.id, modelInfo: m, proxyUrl: 'http://127.0.0.1:17891/v1', apiKey: 'sk-new' }));
  const res = installWorkBuddyModels({ modelsFile, entries });
  assert.deepEqual(res.installedIds, ['kimi-k3.2-flash', 'kimi-k3.1-pro', 'kimi-k3-1', 'kimi-k2.8-preview']);
  assert.deepEqual(res.removedIds.sort(), ['k3.1-pro-highspeed', 'k3.2-flash', 'kimi-for-coding'].sort());
  assert.equal(res.total, 7);
  const finalList = JSON.parse(fs.readFileSync(modelsFile, 'utf8'));
  assert.ok(finalList.filter((m) => m.id.startsWith('mimo') || m.id.startsWith('MiniMax') || m.id.startsWith('gpt')).length === 3);
  assert.deepEqual(finalList.filter((m) => m.url === 'http://127.0.0.1:17891/v1').map((m) => m.id), ['kimi-k3.2-flash', 'kimi-k3.1-pro', 'kimi-k3-1', 'kimi-k2.8-preview']);
  assert.equal(finalList.find((m) => m.id === 'kimi-k3.2-flash').name, 'Kimi-K3.2-Flash (KCW)');
});
