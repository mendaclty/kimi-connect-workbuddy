import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { PROJECT_ROOT, defaultConfig } from '../src/config.js';
import { buildIcons } from './make-icons.mjs';

function sha256File(file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

function run(cmd, args, env = {}) {
  console.log(`\n$ ${cmd} ${args.join(' ')}`);
  const r = spawnSync(cmd, args, {
    cwd: PROJECT_ROOT,
    stdio: 'inherit',
    env: { ...process.env, ...env },
    shell: process.platform === 'win32' && cmd === 'npm',
  });
  if (r.status !== 0) process.exit(r.status || 1);
}

const args = process.argv.slice(2);
const publishIdx = args.indexOf('--publish-url');
const publishUrl = publishIdx >= 0
  ? args[publishIdx + 1]
  : (process.env.KC_UPDATE_URL || '');

// 1. Icons + tests gate release (same discipline as CI before a release).
buildIcons();
run(process.execPath, ['--test', '--test-force-exit', 'test/*.test.js']);

// 2. electron-builder: NSIS installer + portable single-file exe.
const builderBin = path.join(PROJECT_ROOT, 'node_modules', 'electron-builder', 'out', 'cli', 'cli.js');
const builderArgs = [builderBin, '--win', 'nsis', 'portable', '--publish', 'never'];
if (publishUrl) builderArgs.push('-c.publish.provider=generic', `-c.publish.url=${publishUrl}`);

const mirrorEnv = {
  ELECTRON_MIRROR: process.env.ELECTRON_MIRROR || 'https://npmmirror.com/mirrors/electron/',
  ELECTRON_BUILDER_BINARIES_MIRROR: process.env.ELECTRON_BUILDER_BINARIES_MIRROR || 'https://npmmirror.com/mirrors/electron-builder-binaries/',
};
run(process.execPath, builderArgs, mirrorEnv);

// 3. Emit SHA256 checksums, release manifest and winget portable manifest (like magpie).
const pkg = JSON.parse(fs.readFileSync(path.join(PROJECT_ROOT, 'package.json'), 'utf8'));
const distDir = path.join(PROJECT_ROOT, 'dist');
const exes = fs.readdirSync(distDir).filter((f) => f.endsWith('.exe')).sort();
const filesMeta = exes.map((name) => {
  const full = path.join(distDir, name);
  return { name, bytes: fs.statSync(full).size, sha256: sha256File(full) };
});

fs.writeFileSync(
  path.join(distDir, 'SHA256SUMS.txt'),
  filesMeta.map((f) => `${f.sha256}  ${f.name}`).join('\n') + '\n',
);
fs.writeFileSync(
  path.join(distDir, 'release-manifest.json'),
  `${JSON.stringify({ version: pkg.version, generatedAt: new Date().toISOString(), files: filesMeta }, null, 2)}\n`,
);

const portable = filesMeta.find((f) => f.name.includes('portable'));
if (portable) {
  const url = (publishUrl || 'https://github.com/mendaclty/kimi-connect-workbuddy/releases/latest/download').replace(/\/+$/, '');
  const yaml = [
    '# yaml-language-server: $schema=https://aka.ms/winget-manifest.installer.1.10.0.schema.json',
    'PackageIdentifier: mendaclty.KimiConnectWorkBuddy',
    `PackageVersion: ${pkg.version}`,
    'InstallerType: portable',
    'Commands:',
    '- kcw',
    'Installers:',
    '  - Architecture: x64',
    `    InstallerUrl: ${url}/${portable.name}`,
    `    InstallerSha256: ${portable.sha256.toUpperCase()}`,
    'ManifestType: installer',
    'ManifestVersion: 1.10.0',
    '',
  ].join('\n');
  fs.writeFileSync(path.join(distDir, 'kimi-connect-workbuddy-portable.installer.yaml'), yaml);
}

console.log('\n=== Release artifacts ===');
for (const f of filesMeta) console.log(`${f.name}  (${(f.bytes / 1024 / 1024).toFixed(1)} MiB, sha256 ${f.sha256.slice(0, 16)}…)`);
