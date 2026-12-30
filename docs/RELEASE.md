# 构建、安装与发布（参照 magpie 的发布模型）

本项目开源代码采用 **MIT License**，构建发布模型参照 [`yetone/magpie`](https://github.com/yetone/magpie)：

1. **源码仓库**：只放源码、测试与 GitHub Actions 流水线（`.github/workflows/test.yml`、`release.yml`）。
2. **发布仓库 / Releases 资产**：编译好的安装包、单文件便携 EXE、`latest.yml` 自更新源、`SHA256SUMS.txt` 与 winget 清单发布到 Release（可选独立 `-releases` 仓库，通过 `RELEASES_REPO` 与 `RELEASES_REPO_TOKEN` Secrets 隔离签名/发布权限，源码仓打 `v*` 标签即自动构建并上传）。未配置独立发布仓时默认发布到当前仓库的 Releases。
3. **Windows 非管理员安装**：
   - NSIS 安装包 `kimi-connect-workbuddy-setup-<version>.exe`：`perMachine: false` 安装到 `%LocalAppData%\Programs\...`（无需管理员权限，`as invoker` 原则），可选安装目录，自动生成**桌面快捷方式**和开始菜单项，带卸载程序（默认保留用户账号数据）。
   - 单文件便携版 `kimi-connect-workbuddy-portable-<version>.exe`：双击直接运行并驻留系统托盘，方便免安装分发。
   - 应用清单默认 `as invoker`、Per-Monitor DPI 感知由 Electron 内置清单处理。
4. **SHA256 与 winget 清单**：`scripts/build-release.mjs` 会为每个 EXE 计算 SHA-256（对应 magpie 的 winget `InstallerSha256` 字段），输出 `SHA256SUMS.txt`、`release-manifest.json` 和 `kimi-connect-workbuddy-portable.installer.yaml`（`InstallerType: portable`）。
5. **自更新源**：NSIS 安装包自动产出 `latest.yml`。打包时用 `--publish-url` 或环境变量 `KC_UPDATE_URL` 指定自更新地址（默认 `https://github.com/mendaclty/kimi-connect-workbuddy/releases/latest/download`，GitHub Actions 会按当前仓库或 `RELEASES_REPO` 自动生成）。桌面安装版通过 `electron-updater` 检查 `latest.yml`，用户确认后再下载并重启安装；用户数据保存在 `%APPDATA%\kimi-connect-workbuddy\data`，覆盖升级不丢账号。

## 本地一键构建

前置：Node.js >= 22（建议 24）。

```bash
npm ci --registry=https://registry.npmmirror.com
npm run dist
# 如需指定自更新源：
node scripts/build-release.mjs --publish-url "https://github.com/<你的账号>/<你的发布仓>/releases/latest/download"
```

产物在 `dist/` 目录。

## 可选代码签名（Authenticode）

与 magpie 一样，未签名的安装包首次运行可能触发 Windows SmartScreen 提示（点「更多信息 → 仍要运行」）。有代码签名证书时，设置环境变量后 `electron-builder` 会自动签名：

- `CSC_LINK`（证书 pfx 路径或 base64 / https URL）
- `CSC_KEY_PASSWORD`（证书密码）

## 数据与回滚

- 安装版数据目录：`%APPDATA%\kimi-connect-workbuddy\data`（含 WorkBuddy 账号库、凭据、账号池冷却状态、模型缓存等）。卸载程序默认**不删除**该目录。旧版目录 `%APPDATA%\kimi-cnt-workbuddy\data` 会在首次启动时自动复制迁移（仅当新目录不存在）。
- 一键接入 Kimi Code 时：原 `~/.kimi-code/config.toml` 会备份为 `config.toml.kcw-backup-<时间>`；写后执行 `kimi doctor` 校验，不通过自动回滚原文。点击「取消接入」也会恢复原 `default_model`。
