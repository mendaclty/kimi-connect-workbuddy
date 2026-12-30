const { app, BrowserWindow, Menu, Tray, dialog, shell, ipcMain, nativeImage } = require('electron');
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const PROJECT_DIR = __dirname;
const CODE_ROOT = app.isPackaged
  ? path.join(process.resourcesPath, 'app.asar.unpacked')
  : path.resolve(PROJECT_DIR, '..');

// Store user data OUTSIDE the program directory so upgrades never overwrite accounts.
const DATA_DIR = process.env.KCW_DATA_DIR || (app.isPackaged
  ? path.join(process.env.APPDATA || app.getPath('appData'), 'kimi-connect-workbuddy', 'data')
  : path.join(path.resolve(PROJECT_DIR, '..'), 'data'));

// One-time migration from the pre-open-source folder name (kimi-cnt-workbuddy).
// Existing installs keep their accounts, tokens, pool state and WorkBuddy status cache.
if (app.isPackaged && !process.env.KCW_DATA_DIR) {
  try {
    const legacyDir = path.join(process.env.APPDATA || app.getPath('appData'), 'kimi-cnt-workbuddy', 'data');
    if (!fs.existsSync(DATA_DIR) && fs.existsSync(legacyDir)) {
      fs.mkdirSync(path.dirname(DATA_DIR), { recursive: true });
      fs.cpSync(legacyDir, DATA_DIR, { recursive: true });
    }
  } catch { /* migration is best-effort; app still starts with a fresh data dir */ }
}

fs.mkdirSync(DATA_DIR, { recursive: true });

let mainWindow = null;
let tray = null;
let proxyApp = null;
let isQuitting = false;
let proxyPort = null;
const iconPng = path.join(CODE_ROOT, 'build', 'icon.png');
const iconIco = path.join(CODE_ROOT, 'build', 'icon.ico');

const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (mainWindow) {
      if (!mainWindow.isVisible()) mainWindow.show();
      mainWindow.focus();
    }
  });
}

async function importModule(rel) {
  return import(pathToFileURL(path.join(CODE_ROOT, rel)).href);
}

async function startProxy() {
  const { createProxyApp } = await importModule('src/app.js');
  const { ensureLocalApiKey } = await importModule('src/kimi-integrate.js');

  proxyApp = createProxyApp({ dataDir: DATA_DIR, workBuddyAutoStart: true });
  ensureLocalApiKey(proxyApp.config, DATA_DIR);

  const preferred = proxyApp.config.server.port || 17891;
  const host = proxyApp.config.server.host || '127.0.0.1';
  let started = false;
  let lastErr = null;
  for (let p = preferred; p < preferred + 10; p += 1) {
    try {
      await proxyApp.start({ host, port: p });
      started = true;
      proxyPort = proxyApp.getPort();
      break;
    } catch (err) {
      lastErr = err;
      if (err.code !== 'EADDRINUSE') throw err;
    }
  }
  if (!started) throw lastErr || new Error('无法绑定本地端口');
}

function showMainWindow() {
  if (!mainWindow) createWindow();
  if (!mainWindow.isVisible()) mainWindow.show();
  mainWindow.focus();
}

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1220,
    height: 860,
    minWidth: 980,
    minHeight: 680,
    backgroundColor: '#f3f7ff',
    autoHideMenuBar: true,
    title: 'Kimi-WorkBuddy 桥接',
    icon: fs.existsSync(iconPng) ? iconPng : undefined,
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
    },
  });

  // External links (WorkBuddy website login, Kimi OAuth auth page) open in the user's default browser.
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//i.test(url) && !url.startsWith(`http://127.0.0.1:${proxyPort}`)) {
      shell.openExternal(url).catch(() => {});
      return { action: 'deny' };
    }
    return { action: 'allow' };
  });
  mainWindow.webContents.on('will-navigate', (event, url) => {
    if (!url.startsWith(`http://127.0.0.1:${proxyPort}`)) {
      event.preventDefault();
      if (/^https?:\/\//i.test(url)) shell.openExternal(url).catch(() => {});
    }
  });

  mainWindow.on('close', (e) => {
    if (!isQuitting) {
      e.preventDefault();
      mainWindow.hide();
    }
  });

  mainWindow.loadURL(`http://127.0.0.1:${proxyPort}/admin`);
}

function buildTray() {
  const img = fs.existsSync(iconPng)
    ? nativeImage.createFromPath(iconPng).resize({ width: 18, height: 18 })
    : nativeImage.createEmpty();
  tray = new Tray(img);
  tray.setToolTip('Kimi-WorkBuddy 桥接（运行中）');
  refreshTrayMenu();
}

function refreshTrayMenu() {
  if (!tray) return;
  const openAtLogin = app.getLoginItemSettings().openAtLogin;
  const menu = Menu.buildFromTemplate([
    { label: '打开主面板', click: showMainWindow },
    { type: 'separator' },
    {
      label: '一键接入 Kimi Code（按面板已选模型）',
      click: async () => {
        try {
          const r = await fetch(`http://127.0.0.1:${proxyPort}/admin/api/kimi-integration`);
          const st = await r.json();
          const ids = st.modelIds?.length ? st.modelIds : undefined;
          // Respect the user's current provider choice: only set default_model when it is
          // empty or already pointing at our provider (so switching in Kimi Code is never undone).
          const setDefault = !st.currentDefaultModel || st.currentDefaultModel.startsWith('kcw/');
          await fetch(`http://127.0.0.1:${proxyPort}/admin/api/kimi-integration/install`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ modelIds: ids, defaultModel: st.managedDefaultModel || st.currentDefaultModel.replace(/^kcw\//, ''), setDefault }),
          }).then((res) => res.json()).then((out) => {
            if (out.ok) dialog.showMessageBox({ type: 'info', title: '接入完成', message: '已写入 Kimi Code config.toml 并通过 doctor 校验。' });
            else dialog.showMessageBox({ type: 'error', title: '接入失败', message: out.error || '未知错误' });
          });
        } catch (err) {
          dialog.showMessageBox({ type: 'error', title: '接入失败', message: String(err.message || err) });
        }
      },
    },
    {
      label: 'WorkBuddy 一键签到',
      click: () => {
        fetch(`http://127.0.0.1:${proxyPort}/admin/api/wb/checkin-all`, {
          method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}',
        }).then(() => {
          tray.displayBalloon?.({ title: 'WorkBuddy 签到', content: '已开始批量签到，可在主面板查看进度。' });
        }).catch(() => {});
      },
    },
    { type: 'separator' },
    {
      label: '开机自动启动',
      type: 'checkbox',
      checked: openAtLogin,
      click: (item) => app.setLoginItemSettings({ openAtLogin: item.checked }),
    },
    {
      label: '检查更新',
      click: () => {
        showMainWindow();
        ipcMain.emit('kcw:menu-check-updates');
        mainWindow?.webContents.send('kcw:update-status', { type: 'trigger-check' });
      },
    },
    { type: 'separator' },
    {
      label: '退出软件（停止反代）',
      click: async () => {
        isQuitting = true;
        await cleanupProxy();
        app.quit();
      },
    },
  ]);
  tray.setContextMenu(menu);
  tray.on('double-click', showMainWindow);
}

let autoUpdater = null;
function setupAutoUpdater() {
  try {
    ({ autoUpdater } = require('electron-updater'));
  } catch {
    return;
  }
  autoUpdater.autoDownload = false;
  autoUpdater.autoInstallOnAppQuit = true;
  const send = (type, data = {}) => mainWindow?.webContents.send('kcw:update-status', { type, ...data });
  autoUpdater.on('checking-for-update', () => send('checking'));
  autoUpdater.on('update-available', (info) => send('available', { version: info.version }));
  autoUpdater.on('update-not-available', (info) => send('none', { version: info?.version }));
  autoUpdater.on('download-progress', (p) => send('progress', { percent: p.percent }));
  autoUpdater.on('update-downloaded', (info) => send('downloaded', { version: info.version }));
  autoUpdater.on('error', (err) => send('error', { message: err.message || String(err) }));
}

async function cleanupProxy() {
  if (proxyApp) {
    const appRef = proxyApp;
    proxyApp = null;
    await appRef.close().catch(() => {});
  }
}

app.whenReady().then(async () => {
  try {
    await startProxy();
  } catch (err) {
    dialog.showErrorBox('反代启动失败', String(err.message || err));
    app.quit();
    return;
  }

  setupAutoUpdater();
  createWindow();
  buildTray();

  ipcMain.handle('kcw:get-version', () => app.getVersion());
  ipcMain.handle('kcw:get-runtime', () => ({ packaged: app.isPackaged, dataDir: DATA_DIR, port: proxyPort, electron: process.versions.electron }));
  ipcMain.handle('kcw:open-external', (_e, url) => {
    if (typeof url === 'string' && /^https?:\/\//i.test(url)) return shell.openExternal(url);
    return null;
  });
  ipcMain.handle('kcw:open-path', (_e, target) => {
    if (typeof target === 'string' && target) return shell.openPath(target);
    return null;
  });
  ipcMain.handle('kcw:check-updates', async () => {
    if (!autoUpdater || !app.isPackaged) return { supported: false, message: '当前为源码/开发运行模式，在线更新仅在安装版生效。' };
    try { await autoUpdater.checkForUpdates(); return { ok: true }; }
    catch (err) { return { ok: false, message: err.message || String(err) }; }
  });
  ipcMain.handle('kcw:download-update', async () => {
    if (!autoUpdater) return { ok: false, message: '更新模块不可用' };
    try { await autoUpdater.downloadUpdate(); return { ok: true }; }
    catch (err) { return { ok: false, message: err.message || String(err) }; }
  });
  ipcMain.handle('kcw:install-update', () => {
    isQuitting = true;
    if (autoUpdater) autoUpdater.quitAndInstall();
  });
});

app.on('window-all-closed', () => {
  // Stay resident in tray; only exit via tray 退出.
});
app.on('before-quit', (e) => {
  if (!isQuitting) {
    e.preventDefault();
    isQuitting = true;
    cleanupProxy().then(() => app.quit());
  }
});
