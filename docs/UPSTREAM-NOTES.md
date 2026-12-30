# WorkBuddy 上游协议、账号池与 Kimi Code 接入笔记

本文件记录软件与 WorkBuddy 上游、Kimi Code 客户端交互时遵循的规则与依据（参考 `dsh-connect-workbuddy` 与 `yetone/magpie` 的实测结论；代码为本项目独立编写）。

## 1. 谁在消耗积分

反代的上游是 **WorkBuddy**（不是 Kimi Code 计费接口）。Kimi Code 通过本软件的 `kcw` 供应商发出请求后，网关使用 **WorkBuddy 已登录账号的 access token** 调用 WorkBuddy `/v2/chat/completions`，因此扣的是 **WorkBuddy 账号积分**（模型目录里的 `credits: "x0.10 credits"` 等倍率对应 WorkBuddy 积分）。

- CN 账号：chat 主机 `https://copilot.tencent.com`，Origin/Referer `https://www.codebuddy.cn`。
- Global 账号：chat 主机 `https://www.workbuddy.ai`（`codebuddy.ai` 域名账号用 `https://www.codebuddy.ai`），区域由账号 `domain` 决定。
- 可用测试覆写：`workbuddy.chatBase`（仅用于本地假上游测试/自建转发，默认空）。

## 2. WorkBuddy 模型目录（`/v3/config`）

- 请求：`GET {chatBase}/v3/config`，带 `Authorization: Bearer <accessToken>`、`X-User-Id`、`X-Enterprise-Id`/`X-Tenant-Id`（企业号）、`X-Domain`、`Origin/Referer`、`User-Agent: WorkBuddy/5.8.3 WorkBuddy/5.8.3 CLI/2.161.0`、`X-Requested-With: XMLHttpRequest`。
- 响应 `data.models` 是模型定义（`id/name/credits/maxInputTokens/maxOutputTokens/supportsImages/supportsToolCall/reasoning/disabled`），`data.agents[name=cli].models` 是 CLI 实际开放的模型顺序名单。
- 只取 `cli` 名单内且解析出正数 token 上限的模型，过滤路由器 id（`auto` 等）。
- WorkBuddy 里的 Kimi 模型为 4 个：`kimi-k3.2-flash`、`kimi-k3.1-pro`、`kimi-k3-1`（展示名 Kimi-K3）、`kimi-k2.8-preview`。软件的默认勾选就是这 4 个；其余 WorkBuddy 模型在「显示 WorkBuddy 其他模型」后可选。

## 3. WorkBuddy 对话请求（`/v2/chat/completions`）

请求头（对齐官方桌面/CLI 身份，实测 200）：
```
Authorization: Bearer <accessToken>
Content-Type: application/json
Accept: application/json, text/plain, */*
X-Requested-With: XMLHttpRequest
Origin: https://www.codebuddy.cn
Referer: https://www.codebuddy.cn/
User-Agent: CLI/2.63.2 CodeBuddy/2.63.2
X-CodeBuddy-Request: 1
Accept-Language: zh-CN (global: en-US)
X-Private-Data: false
X-User-Id / X-No-User-Id
X-Enterprise-Id / X-No-Enterprise-Id
X-Domain / X-No-Department-Info
X-Agent-Purpose: conversation
X-IDE-Name/Type: WorkBuddy ; X-IDE-Version: 5.8.3 ; X-Product: WorkBuddy
X-Conversation-ID / X-Conversation-Request-ID / X-Root-Request-ID / X-Conversation-Message-ID
```
- `X-Conversation-ID` 按会话亲和键派生稳定 UUID 形状（保留前缀缓存），其余 id 每请求随机生成。
- 请求体：
  - `stream` 恒为 `true`（上游只回 SSE；客户端要非流式时由网关聚合）；
  - `developer` 角色改写为 `system`；若首条不是 `system` 则补 `You are a helpful assistant.`（WorkBuddy 网关要求系统消息开头）；
  - assistant 历史中 `reasoning_content` 在缺省 `reasoning` 时镜像到 `reasoning`（实测上游只读取后者）；
  - 去掉 `stream_options`；`reasoning_effort` 按模型支持的档位归一化；
  - 流式 SSE 以 `data: [DONE]` 结束；末帧 `usage` 含 `prompt_tokens/completion_tokens/total_tokens/cached_tokens` 等字段，非流式响应由这些 chunk 聚合而来。
- 模型名：Kimi Code 请求 `kcw/kimi-k3.2-flash`，网关剥掉 `kcw/` 前缀后向 WorkBuddy 发送 `kimi-k3.2-flash`；返回给客户端时按需还原为请求的模型名。

## 4. WorkBuddy 业务错误分类与账号池策略

| 上游信号 | 分类 | 处理 |
| --- | --- | --- |
| HTTP 401 / code 12153 / `Offline user session not found` | 登录失效 | 先用 refresh token 刷新重试一次；仍失败则该账号冷却 `authCooldownMs` 并换下一个优先级账号 |
| HTTP 402 / code 14018 / 积分不足等文案 | 积分耗尽 | 该账号全局冷却 `quotaCooldownMs`，自动换号 |
| code 6004 | 级联限流 | 不换号，全池暂停该模型 5 分钟，返回 429 + `Retry-After` |
| code 14003 | 模型繁忙 | 不连坐换号，模型冷却 30s，返回 429 + `Retry-After` |
| code 11140 + 账号限制/风控措辞 | 风控拒绝 | 仅冷却当前账号 `riskCooldownMs`（默认 2h），**本请求立即返回错误，不扩散给同池其他账号** |
| code 11140（其他）/ code 11128 | 内容/渠道策略拒绝 | 不冷却账号，直接返回 400 给客户端（同一请求换号也会被拒，且可能连累其他账号） |
| code 11102 / 11158 | 模型不存在 / 档位不可用 | 不换号，直接返回错误 |
| HTTP 429（无上述业务码） | 限流 | 优先用 `Retry-After`，否则默认冷却；按模型隔离（可配置），换下一个账号 |
| HTTP 5xx / 网络错误 / 流式首包失败 | 上游故障 | 冷却递增（30s→2m→10m，上限 30m），换下一个账号 |
| HTTP 400/404 其他 | 请求错误 | 不换号、不冷却，直接透传错误 |

**账号池规则**：
- 候选顺序 = 启用且未冷却的 WorkBuddy 账号按 `priority` 降序；`priority` 可在面板 ↑↓ 或直接输入数字保存。
- 会话粘性默认 `session`：同一对话优先绑定上次成功的账号；切走后保持绑定直到不可用，避免来回跳动破坏缓存；工具循环轮（最后一条消息是 `tool`）无论模式都锁定当前账号。可切 `order`（每轮按优先级）或 `turn`。
- 单请求最多尝试 `maxFailoverAccounts`（默认 3）个账号；每账号每轮最多 1 次请求（401 刷新重试除外）。
- 每账号并发上限 `maxConcurrencyPerAccount`（默认 2），超出本地 FIFO 排队；排队取消不发上游、排队超时不冷却账号。
- 只读积分/签到使用 WorkBuddy `/v2/billing/meter/*` 与 `/billing/meter/*` 接口，和模型推理流量分开；签到串行、已签跳过、每天自动任务只执行一次。

## 5. Kimi Code 客户端接入（`config.toml` 与 `tui.toml`）

- `config.toml`：新增 `[providers.kcw]`，`type = "kimi"`（Kimi Code 自身的对话协议类型，`reasoning_content` 原生透传），`base_url = "http://127.0.0.1:<port>/v1"`，`api_key = "sk-kcw-..."`。
- 每个模型写 `[models."kcw/<modelId>"]`：`provider = "kcw"`、`model = "<modelId>"`、`max_context_size`、`display_name`、`capabilities`（按上游 reasoning/supportsImages/supportsToolCall 生成；不写 `video_in`）、`support_efforts`/`default_effort`（仅当模型声明了档位列表）、`max_output_size`。
- 整块写入使用标记 `# >>> kimi-cnt-workbuddy managed block >>>`，单次原子写；保留用户其他 provider/model/注释；重新接入会清理旧的 `kcw/...` 模型；写前备份，写后 `kimi doctor` 校验（只拒绝本次新引入的错误，预存无关错误不阻塞并标记 `preExistingIssue`）。
- 默认模型：只有当前 `default_model` 为空或已是 `kcw/...` 时才更新；用户在 Kimi Code 内切到 Memcpy/大号 等供应商时不会被覆盖，可随时在「切换供应商」菜单再选回 `kcw`。
