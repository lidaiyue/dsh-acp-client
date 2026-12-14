# dsh-acp-client

[English](README.md) | 中文

DeepSeek Harness Web 上的 [Agent Client Protocol](https://agentclientprotocol.com)（ACP）客户端。在智能体预设里选中 CodeBuddy、Claude、Codex、Grok 或 Antigravity 后，DSH 主对话会走该智能体自己的 stdio ACP 进程。

- 它是客户端，不是服务端：由 DSH 调用智能体。`@deepseek-ai/dsh-acp` 方向相反。
- 不读取桌面端登录态，也不调用非官方网关；那是 `dsh-workbuddy` 的做法。
- 这些预设不加载 DSH 工具。智能体使用自己的工具、改文件能力和权限确认。

已在 dsh `0.2.2-rc.5`、`0.3.0-rc.1` 上测试。

![在 DSH Web 会话中使用 Codex 预设](screenshots/acp-codex.png)

## 前提

先在终端里用官方 CLI 登录一次。会话需要工作区目录。

| 预设 | PATH 命令 | 兜底 |
| --- | --- | --- |
| CodeBuddy | `codebuddy --acp` | 无（找不到 `codebuddy` 就失败） |
| Claude | `claude-agent-acp` | `npx -y @agentclientprotocol/claude-agent-acp@0.111.0` |
| Codex | 仅官方 `codex-acp` | `npx -y @agentclientprotocol/codex-acp@2.10.0` |
| Grok | `grok agent stdio` | `npx -y @xai-official/grok@1.0.90 agent stdio` |
| Antigravity | `agy acp` | 无（找不到 `agy` 就失败） |

`claude` 和 `codex` 不是 ACP 服务器，而是通过 `CLAUDE_CODE_EXECUTABLE`、`CODEX_PATH` 交给官方适配器，以复用已有登录。PATH 上旧的 `@zed-industries/codex-acp` 会被跳过。

Grok：`grok login`（或设置 `XAI_API_KEY`）。Antigravity：`agy acp --login`。

## 安装

```sh
dsh plugin --profile web add /absolute/path/to/dsh-acp-client
# 或直接从 GitHub 安装
dsh plugin --profile web add github:lidaiyue/dsh-acp-client
```

重启 `dsh web`，再硬刷新页面。智能体预设和模型适配器在宿主进程注册，只刷新页面不够。

## 使用

1. 新建会话时打开 **Agent / 智能体** 预设选择器，选中五个预设之一。
2. 模型列表来自该智能体自己的目录。每次进入该预设都会重新读取目录（有活跃 ACP 会话时直接复用其 `session/new` 结果），目录有变化会推送给已打开的选择器。切换模型和推理等级走 ACP `session/set_config_option`（或 `session/set_model`）。目录加载失败时，预设显示为失败，而不是消失。
3. 在正常输入框发送。回复、思考、工具卡、权限请求、问题和表单都出现在主对话里。会话标题由你的首条输入在本地生成，不会额外向智能体发一次请求。工具卡只用于展示，不会变成可执行的 DSH 工具。只转发你最新的一条输入（文字和图片）和工作区，不转发 DSH 系统提示词。
4. 停止本轮会取消等待中的请求。切换预设会新开一个 ACP 会话，旧上下文不会迁移。
5. **首轮对话统计与上下文显示**：从 ACP `usage_update` 学到的模型上下文窗口会按 `(agent, model)` 持久化到 `~/.dsh/dsh-acp-client/catalogs.json`，并在首轮动态补齐会话上下文容量；在首轮结算前，输入框下方会实时显示估算的 `~tok/s` 与上下文占用，结算后自动切换为 DSH 官方精确统计。
6. **ACP 检测更新与一键更新**：自动检查 `dsh-acp-client` 插件（GitHub）及内置 ACP CLI / 适配器（`codebuddy`、`claude-agent-acp`、`claude`、`codex-acp`、`codex`、`grok`，以及 `agy` 手动触发更新）。可在 **设置 → ACP 更新**、插件配置页或顶栏更新提示芯片中查看版本并一键更新；插件本体更新后需重启 `dsh web` 并刷新页面。

刷新页面或进程退出后，在智能体支持的前提下，插件会为同一会话、同一智能体重开 ACP 会话。会话 id 保存在 `~/.dsh/dsh-acp-client/sessions.json`。恢复失败时会提示你再发一条消息以开启新会话。

## 配置

`cordis.patch.yml` 里 `acp-client` 条目的可选字段：

| 字段 | 默认 | 含义 |
| --- | --- | --- |
| `command` / `args` / `env` | CodeBuddy | 仅覆盖 CodeBuddy |
| `agents.<id>` | 内置规则 | 覆盖 `codebuddy`、`claude`、`codex`、`grok` 或 `agy` 之一 |
| `idleTtlMs` | `900000`（15 分钟） | 空闲 ACP 子进程自动回收时间（毫秒，`0` 关闭） |
| `updateCheckIntervalMs` | `21600000`（6 小时） | ACP 更新检查缓存有效期（毫秒，`0` 关闭后台自动检查） |
| `maxPromptAttempts` | `1` | 遇到可重试上游错误时的单轮最大尝试次数（`1` 关闭自动重试；如 `3` 表示最多自动重试 2 次） |
| `retryBackoffMs` | `800` | 开启自动重试（`maxPromptAttempts > 1`）时的线性退避基数（毫秒） |
| `mcpServers` | `[]` | 透传给 `session/new` 的 MCP 服务列表（支持全局或按智能体配置） |
| `debugTrace` | `false` | 开启后将原始 JSON-RPC 协议帧写入 `~/.dsh/dsh-acp-client/trace-*.jsonl` |

`env` 的值不会写进日志。

## 安全

没有自动批准。只有会话已经是 `danger-full-access` 时，才跳过普通工具确认并选择一个智能体提供的允许选项。问题和表单仍会显示。客户端不保存“始终允许”，那份状态由智能体自己管理。

## 许可证

[MIT](LICENSE)
