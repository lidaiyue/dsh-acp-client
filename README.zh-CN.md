# dsh-acp-client

[English](README.md) | 中文

同一个模型在自家 Harness 上往往表现更好，但频繁切换工具很割裂。

`dsh-acp-client` 通过官方 [ACP](https://agentclientprotocol.com)（stdio）把本机 CodeBuddy、Claude、Codex、Grok、Antigravity、Kimi、GLM、MiniMax、Qwen CLI 接入 DeepSeek Harness Web。

![dsh-acp-client 界面预览](./docs/preview.png)

## 前提

先在终端用对应官方 CLI 登录一次；会话需指定工作区目录。

| 预设 | 命令 | 兜底 |
| --- | --- | --- |
| CodeBuddy | `codebuddy --acp` | 无 |
| Claude | `claude-agent-acp` | `npx -y @agentclientprotocol/claude-agent-acp@0.111.0` |
| Codex | 官方 `codex-acp` | `npx -y @agentclientprotocol/codex-acp@2.10.0` |
| Grok | `grok agent stdio` | `npx -y @xai-official/grok@1.0.90 agent stdio` |
| Antigravity | `agy acp` | 无 |
| Kimi Code | `kimi acp` | `npx -y @moonshot-ai/kimi-code acp` |
| GLM | `glm-acp-agent` | `npx -y glm-acp-agent` |
| MiniMax Code | `mcode acp` | `npx -y -p @minimax-ai/code mcode acp` |
| Qwen Code | `qwen --acp` | `npx -y @qwen-code/qwen-code --acp` |

> `claude` / `codex` 通过 `CLAUDE_CODE_EXECUTABLE` / `CODEX_PATH` 复用已有登录；Grok 需 `grok login`（或 `XAI_API_KEY`）；Antigravity 需 `agy acp --login`；Kimi 需 `kimi acp --login`；MiniMax 需 `mcode login`；Qwen 在 `qwen` 内执行 `/auth`。

## 安装与更新

**方式一：DSH Web 界面安装（最简单）**

在 DSH Web 侧边栏打开 **插件 → 添加插件**，输入 `dsh-acp-client` 点击安装并启用；后续可在 **设置 → ACP 更新** 一键升级。

**方式二：命令行安装**

```sh
# 从 npm 安装（推荐，兼容国内镜像）
dsh plugin --profile web add dsh-acp-client

# 更新到最新版本
dsh plugin --profile web add dsh-acp-client@latest
```

命令行安装后重启 `dsh web` 并硬刷新页面，新建会话时在 **Agent / 智能体** 预设中选择即可。

## 开启 / 关闭预设

在 **插件 → 已安装 → dsh-acp-client** 中，单独切换各 `preset-*` 开关（`preset-codebuddy`、`preset-claude`、`preset-codex`、`preset-grok`、`preset-agy`、`preset-kimi`、`preset-glm`、`preset-minimax`、`preset-qianwen`）；保持主组件 `dsh-acp-client`（`acp-client`）为开启状态。

关闭后的预设会自动从新建会话的 **Agent / 智能体** 预设列表与顶部订阅额度卡片中隐藏。

![开启或关闭 ACP 预设](./docs/presets.png)

## 刷新模型

打开 **设置 → ACP 更新**（或在 **插件 → 已安装 → dsh-acp-client** 页面向下滚动）：

- 点击右上角 **刷新模型**：一键强制刷新所有 Agent 的模型列表。
- 点击对应行右侧 **刷新模型**：仅刷新该 Agent 的模型列表。

切换进入预设或遇到未知模型报错时，插件也会自动刷新目录。

![刷新 ACP 模型列表](./docs/refresh-models.png)

## 特性

- **原汁原味**：只转发你的消息、图片和工作区，不注入 DSH 系统提示词和工具；标题本地生成，无额外 token 消耗。
- **完整交互**：思考、工具卡、权限确认、提问表单、子智能体、后台任务和实时统计均在主界面呈现。
- **会话恢复**：刷新或重启后自动恢复原 ACP 会话（支持的前提下）。
- **一键更新**：可在 **设置 → ACP 更新** 检查并更新插件及各 CLI / 适配器。
- **安全**：仅在会话为 `danger-full-access` 时跳过普通工具确认；不记录 `env` 值。
- **订阅额度卡片**：会话标题栏为每个已启用的 ACP 预设显示一张额度/用量芯片，禁用的预设不显示。


## 配置

`cordis.patch.yml` 中 `acp-client` 的可选字段：

| 字段 | 默认 | 说明 |
| --- | --- | --- |
| `command` / `args` / `env` | CodeBuddy | 仅覆盖 CodeBuddy 启动参数 |
| `agents.<id>` | 内置 | 覆盖 `codebuddy` / `claude` / `codex` / `grok` / `agy` / `kimi` / `glm` / `minimax` / `qianwen` |
| `idleTtlMs` | `900000` | 空闲子进程回收时间（ms，`0` 关闭） |
| `updateCheckIntervalMs` | `21600000` | 更新检查缓存周期（ms，`0` 关闭自动检查） |
| `maxPromptAttempts` | `1` | 上游报错单轮最大尝试次数（`1` 关闭自动重试） |
| `retryBackoffMs` | `800` | 重试退避基数（ms，`maxPromptAttempts > 1` 生效） |
| `replayGraceMs` | `300` | `session/load` 后等待历史回放完成的最长时间（ms；`session/resume` 不等待） |
| `mcpServers` | `[]` | 传给 `session/new` 的 MCP 服务列表 |
| `debugTrace` | `false` | 将 ACP 启动分段耗时（initialize / session / replay）写入 DSH 日志 |

## 许可证

[MIT](LICENSE)
