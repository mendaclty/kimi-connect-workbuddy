<p align="center">
  <img src="build/icon-256.png" width="96" alt="kimi-connect-workbuddy icon" />
</p>

<h1 align="center">kimi-connect-workbuddy</h1>

<p align="center">
  开源（MIT）的 Windows 桌面网关：把 <b>Kimi Code</b> 接入你自己的 <b>WorkBuddy 多账号积分池</b>。
</p>

<p align="center">
  <a href="LICENSE"><img src="https://img.shields.io/badge/License-MIT-blue.svg" alt="License: MIT" /></a>
  <a href="https://github.com/mendaclty/kimi-connect-workbuddy"><img src="https://img.shields.io/badge/platform-Windows-0078D4.svg" alt="Platform: Windows" /></a>
  <a href="#方式-b从源码运行"><img src="https://img.shields.io/badge/Node.js-%3E%3D22-339933.svg" alt="Node.js >= 22" /></a>
  <a href="https://github.com/mendaclty/kimi-connect-workbuddy"><img src="https://img.shields.io/badge/GitHub-mendaclty%2Fkimi--connect--workbuddy-181717?logo=github" alt="GitHub repository" /></a>
</p>

> 让 Kimi Code 直接使用你已登录的 **WorkBuddy 账号积分** 调用 WorkBuddy 的模型（Kimi-K3.2-Flash / K3.1-Pro / K3 / K2.8-Preview 以及 Hy4、DeepSeek、GLM、MiniMax 等）。支持多账号优先级调度、会话保持、限流/积分不足自动换号、并发保护，以及 WorkBuddy 网站登录、一键签到、积分查询与自动签到。

```
Kimi Code 本体 (config.toml: provider "kcw", type = "kimi")
        │  base_url = http://127.0.0.1:17891/v1
        │  api_key  = 软件自动生成的 sk-kcw-…
        ▼
本软件本地网关 + WorkBuddy 账号池（127.0.0.1 回环监听）
   ├─ 按优先级选号：优先级高的 WorkBuddy 账号优先消耗积分
   ├─ 每账号并发闸 + 本地 FIFO 排队
   ├─ 风控拒绝隔离（不连坐扩散到其他账号）
   ├─ 401 自动刷新重试；429/5xx/积分耗尽指数退避与自动换号
   ├─ 会话粘性（Session / 严格优先级 / 轮内锁定）
   └─ WorkBuddy 官方 chat 协议适配（会话身份三件套、system 头、reasoning 镜像、SSE 聚合）
        │
        ▼
WorkBuddy 上游（copilot.tencent.com / workbuddy.ai 等，按账号 domain 路由）
```

## 功能特性

- **Kimi Code 一键接入**：桌面软件内自动生成本地 API Key（`sk-kcw-…`），勾选模型后一键原子写入 `~/.kimi-code/config.toml`：
  - 注册独立供应商 `kcw`（`type = "kimi"`），在 Kimi Code 模型选择器底部「切换供应商」里与 `Memcpy`、`大号` 等并列；`kimi provider list` 可看到 `kcw type=kimi models=4`；
  - 默认列出 WorkBuddy 里的 **4 个 Kimi 模型**（`kimi-k3.2-flash`、`kimi-k3.1-pro`、`kimi-k3-1`、`kimi-k2.8-preview`）；WorkBuddy 其他模型（Hy4、DeepSeek、GLM、MiniMax 等）勾选「显示 WorkBuddy 其他模型」后可选；
  - capabilities 按 WorkBuddy 目录动态生成（上下文、输出上限、思考档位、图片输入、工具调用），不写 `video_in`；
  - 写前自动备份、写后运行 `kimi doctor` 校验；只拒绝本次新引入的错误，预存的无关配置提示（如桌面版 `[experimental.desktop]`）保留并说明；写入失败自动回滚；「取消接入」恢复原默认模型；
  - 不覆盖你已在 Kimi Code 里切走的默认供应商：只有当前 `default_model` 为空或已是 `kcw/…` 时才更新它。
- **WorkBuddy 多账号池（消耗账号积分）**：
  - 每个账号有优先级 `priority`（数值越大越优先），面板支持 `↑ / ↓`、直接改数字并保存备注名；新建/新登录账号默认排在末尾；
  - 最高优先级可用账号服务新会话；同一会话绑定的账号健康时保持（Session 粘性），工具调用轮内永不换号；可切换严格优先级模式；
  - 401/会话失效：先用 refresh token 自动刷新重试本账号一次，仍失败才冷却并换下一个账号；refresh token 已失效的账号自动标为「需重新登录」并从调度池跳过，重新网站登录后自动恢复启用；
  - 按 WorkBuddy 业务码分类处理：14018 积分耗尽、12153 会话失效、11140 风控/策略、14003 模型繁忙、11158 档位、11102 模型不存在、6004 级联限流；
  - 风控拒绝只冷却当前账号、本请求不再发给其他账号（避免内容风控连坐）；连续限流/5xx 冷却指数递增；单请求默认最多换 3 个号；冷却期不请求上游，全池冷却时返回带 `Retry-After` 的 429；
  - 每账号默认最多 2 个并发请求，超出在队列中等待；排队不算失败、不冷却账号，客户端取消立即退出队列；
  - 只读积分/签到查询走 WorkBuddy 官方计费接口，不消耗模型积分。
- **WorkBuddy 账号助手**：
  - 与官方/插件一致的**网站跳转 OAuth 登录**（在浏览器打开 WorkBuddy 官方授权页），也支持导入 `dsh-connect-workbuddy` 插件 vault 已有账号；
  - 一键签到（已签自动跳过、未签才领取并复核）、活动福利领取、积分余额/72h 到期/连签天数查询、每日定时自动签到、后台定时刷新积分与 Token 自动续期；
  - 账号卡片展示积分余额、今日签到/连签、并发/排队、本机累计 Token、Token 到期时间与最近错误。
- **蓝白简洁桌面软件**：Electron 原生窗口 + 系统托盘（关闭窗口最小化到托盘）、自动更新（`electron-updater` + `latest.yml`）、桌面快捷方式与卸载程序。

## 借鉴的项目与致谢

本项目的协议事实、风控经验与发布模型来自以下开源项目与官方客户端实践；**代码为本项目独立编写的 Node.js / Electron 实现**，不包含上述项目的运行时代码。

| 项目 | 借鉴与参考内容 |
| --- | --- |
| [`yetone/magpie`](https://github.com/yetone/magpie)（MIT） | 多账号/多渠道池的路由与故障转移思路；限流/过载指数退避与单请求换号上限；每账号并发闸与本地排队；风控拒绝不跨账号连坐；会话粘性模式；以及 `build-release` 打包发布模型（NSIS 安装包 + 单文件便携版 + SHA256/winget 清单 + 发布仓库分离的 GitHub Actions 流水线）。相关设计见其 `docs/subsystems/gateway-routing.md`、`internal/gateway/` 等。 |
| [`dingminhua/dsh-connect-workbuddy`](https://github.com/dingminhua/dsh-connect-workbuddy)（MIT） | WorkBuddy 客户端协议的实测结论：网站 OAuth 登录流程、插件 vault 账号结构、`/v2/chat/completions` 对话请求头与会话身份三件套、`/v3/config` 模型目录、`/v2/billing/meter/*` 积分与签到接口、业务错误码（14018/12153/11140 等）。本项目据此用 Node.js 重新实现了 WorkBuddy 账号管理与上游代理。 |
| Kimi Code 官方客户端 | Kimi Code 的 `config.toml` / `tui.toml` 配置格式、供应商 `type = "kimi"` 协议及 `kimi doctor` 校验行为；本项目仅通过公开的本地配置与 OpenAI/Chat 兼容接口与其集成。 |
| WorkBuddy 官方客户端 | 仅用于观察其请求身份/协议格式，以实现更贴近官方客户端的请求兼容性。 |

特别感谢上述开源作者分享的实测经验与工程实践。本项目与 Moonshot AI（Kimi）、腾讯 WorkBuddy、magpie 及 dsh-connect-workbuddy 作者均无隶属或背书关系。

## 安装与运行

### 方式 A：桌面安装包（推荐普通用户）

从 [Releases](https://github.com/mendaclty/kimi-connect-workbuddy/releases) 下载（如果尚未发布构建产物，可按下方源码方式构建）：

- **安装版** `kimi-connect-workbuddy-setup-<version>.exe`：无需管理员权限，可选安装目录，安装后在**桌面生成「Kimi-WorkBuddy 桥接」快捷方式**，带卸载程序与自动更新。关闭窗口最小化到系统托盘。
- **便携版** `kimi-connect-workbuddy-portable-<version>.exe`：单文件免安装，双击运行并驻留托盘。

安装版数据保存在 `%APPDATA%\kimi-connect-workbuddy\data`，升级与卸载（默认）都不会删除账号与 token。旧版 `%APPDATA%\kimi-cnt-workbuddy\data` 在首次启动时会自动复制迁移。

### 方式 B：从源码运行

要求 Node.js `>= 22`（已在 Node 24 验证）：

```bash
git clone https://github.com/mendaclty/kimi-connect-workbuddy.git
cd kimi-connect-workbuddy
npm ci
npm start          # 只跑本地网关 + 浏览器面板，http://127.0.0.1:17891/admin
npm run desktop    # 以 Electron 桌面软件形式运行（窗口 + 系统托盘）
```

> 注意：若终端环境设置了 `ELECTRON_RUN_AS_NODE=1`（某些 IDE/工具链会设），从该终端启动 Electron 会被当作 Node 运行。请先 `set ELECTRON_RUN_AS_NODE=` 再启动，或直接点桌面快捷方式。

CLI 辅助：`npm run status` 查看网关与 WorkBuddy 账号池；`npm run wb:checkin` 一键签到（`-- --benefits` 顺带领福利）。

## 使用流程（软件内）

1. **WorkBuddy 账号**：打开左侧「WorkBuddy 账号」→ 点「跳转网站登录 WorkBuddy」在浏览器完成授权（可重复添加多个账号）；有 `dsh-connect-workbuddy` 插件 vault 时可直接点「导入插件已有账号」。账号卡片可编辑备注名/优先级并点「保存」，也可 `↑ / ↓` 调整顺序；同时可「立即签到 / 领福利 / 刷新积分」。
2. **一键接入 Kimi Code**：打开「一键接入 Kimi Code」→ 默认勾选 4 个 Kimi 模型 → 点「一键接入 Kimi Code 本体」。软件自动写入 `config.toml` 并运行 `kimi doctor`。
3. **在 Kimi Code 使用**：重开 Kimi Code 会话，模型选择器底部「切换供应商」→ 选 `kcw`（或 `/model kcw/kimi-k3.2-flash`）。请求经本地网关消耗 WorkBuddy 账号池里最高优先级可用账号的积分。（`[providers.kcw] type = "kimi"` 是 Kimi Code 客户端的对话协议类型，与上游实际是 WorkBuddy 无关。）

## 模型说明

- WorkBuddy 的 `cli` 模型名单里 Kimi 相关只有 4 个：`kimi-k3.2-flash`、`kimi-k3.1-pro`、`kimi-k3-1`（显示为 Kimi-K3）、`kimi-k2.8-preview`。软件默认只暴露这 4 个，避免模型列表被不必要地塞长。
- 其他 WorkBuddy 模型（Hy4、Hy4.1-Flash、DeepSeek-V4.1-Flash、GLM-5.x、MiniMax-M4、Qwen4-Max 等）在勾选「显示 WorkBuddy 其他模型」后可选。
- 模型目录从当前可用的最高优先级 WorkBuddy 账号实时读取 `/v3/config`，超过 30 分钟或账号变化时自动刷新。

## 稳定性与防封号

详见 [docs/UPSTREAM-NOTES.md](docs/UPSTREAM-NOTES.md)。核心原则来自 magpie 与 dsh-connect-workbuddy 的实测经验：**失败要退避而不是猛敲、排队不要溢出、风控拒绝绝不能扩散到同池其他账号、身份/协议尽量贴近官方客户端**。软件按此内置默认保护，并全部可在「路由与设置」中调整。请合理使用（不要用几十个并发账号狂刷）。

## 构建开源安装包

```bash
npm ci
npm run dist
```

`npm run dist` 会先执行图标生成与全部测试（不通过不出包），再构建 NSIS 安装包与便携 EXE 到 `dist/`，并生成 `SHA256SUMS.txt`、`release-manifest.json` 和 winget 清单。发布模型、双仓发布、Authenticode 签名与自更新说明见 [docs/RELEASE.md](docs/RELEASE.md)。

## 安全与隐私

- 网关默认只绑定 `127.0.0.1`；开启 `server.apiKey` 后 `/v1/*` 请求必须携带该 Key；`/admin` 仅本机回环访问。
- 所有 OAuth token、API Key 只保存在本机数据目录（`data/` 已在 `.gitignore`），不上传第三方；日志只记录路由状态、耗时与 token 计数，不记录 prompt 正文与密钥。
- **免责声明**：本项目为独立社区开源工具，与 Moonshot AI（Kimi）、腾讯 WorkBuddy、magpie 均无隶属或背书关系。使用非官方客户端接口存在账号受限风险，请遵守对应服务条款；软件按 MIT「按原样」提供，作者不对账号处罚或数据损失承担责任。

## License

[MIT](LICENSE)
