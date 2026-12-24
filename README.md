# dsh-acp-client

English | [中文](README.zh-CN.md)

The same model often performs better on its own harness, but constantly switching tools breaks your flow.

`dsh-acp-client` connects local CodeBuddy, Claude, Codex, Grok, Antigravity, Kimi, GLM, MiniMax, and Qwen CLIs to DeepSeek Harness Web via [ACP](https://agentclientprotocol.com) (stdio).

![dsh-acp-client preview](./docs/preview.png)

## Prerequisites

Sign in once with each official CLI in your terminal. Sessions require a workspace directory.

| Preset | Command | Fallback |
| --- | --- | --- |
| CodeBuddy | `codebuddy --acp` | none |
| Claude | `claude-agent-acp` | `npx -y @agentclientprotocol/claude-agent-acp@0.111.0` |
| Codex | official `codex-acp` | `npx -y @agentclientprotocol/codex-acp@2.10.0` |
| Grok | `grok agent stdio` | `npx -y @xai-official/grok@1.0.90 agent stdio` |
| Antigravity | `agy acp` | none |
| Kimi Code | `kimi acp` | `npx -y @moonshot-ai/kimi-code acp` |
| GLM | `glm-acp-agent` | `npx -y glm-acp-agent` |
| MiniMax Code | `mcode acp` | `npx -y -p @minimax-ai/code mcode acp` |
| Qwen Code | `qwen --acp` | `npx -y @qwen-code/qwen-code --acp` |

> `claude` / `codex` reuse existing logins via `CLAUDE_CODE_EXECUTABLE` / `CODEX_PATH`. Grok: `grok login` (or `XAI_API_KEY`). Antigravity: `agy acp --login`. Kimi: `kimi acp --login`. MiniMax: `mcode login`. Qwen: `/auth` inside `qwen`.

## Install & Update

**Option 1 — DSH Web UI (easiest)**

Open **Plugins → Add plugin**, enter `dsh-acp-client`, then install and enable it. Future updates can be applied in one click from **Settings → ACP Updates**.

**Option 2 — CLI**

```sh
# Install from npm
dsh plugin --profile web add dsh-acp-client

# Update to latest
dsh plugin --profile web add dsh-acp-client@latest
```

Restart `dsh web` (if installed via CLI) and hard-refresh. Pick an agent from the **Agent** preset selector on a new session.

## Enable / Disable Presets

Open **Plugins → Installed → dsh-acp-client** and toggle individual `preset-*` entries (`preset-codebuddy`, `preset-claude`, `preset-codex`, `preset-grok`, `preset-agy`, `preset-kimi`, `preset-glm`, `preset-minimax`, `preset-qianwen`). Keep the main `dsh-acp-client` (`acp-client`) switch enabled.

Disabled presets are automatically hidden from both the new-session **Agent** preset picker and the top-bar subscription quota chips.

![Enable or disable ACP presets](./docs/presets.png)

## Refresh Models

Open **Settings → ACP Updates** (or scroll down inside **Plugins → Installed → dsh-acp-client**):

- Click **Refresh Models** in the top-right to force-refresh model catalogs for all agents.
- Click **Refresh Models** on an individual row to refresh just that agent.

Each preset also refreshes its catalog automatically when you switch into it or after an unknown-model error.

![Refresh ACP model catalogs](./docs/refresh-models.png)

## Highlights

- **Zero overhead**: Only forwards your message, images, and workspace — no DSH system prompt or tools injected; titles are generated locally with no extra tokens.
- **Native UI integration**: Thoughts, tool cards, permissions, questions/forms, subagents, background jobs, and live stats right in the main chat.
- **Session resume**: Reopens the same ACP session after refresh or restart when supported by the agent.
- **One-click updates**: Check and upgrade the plugin and CLIs/adapters in **Settings → ACP Updates**.
- **Safe by default**: Only skips ordinary tool confirmations in `danger-full-access`; `env` values are never logged.
- **Subscription quota chips**: The session header shows a quota/usage chip for each enabled ACP preset and hides chips for disabled presets. Click a chip to refresh just that agent.

## Subscription quota

Quota chips follow the enabled ACP presets in DSH (disabled presets are hidden) and read local CLI credentials inside the host process without exposing them. Click a chip to refresh it; Qwen displays local monthly/today token usage instead of subscription quota.

- Overseas quota endpoints use `DSH_QUOTA_PROXY` (`http://` only) or `HTTPS_PROXY` / `https_proxy`.
- If upgrading from the standalone `dsh-quota` plugin, uninstall it to avoid duplicate chips (existing GLM/WorkBuddy credentials remain supported).

## Configuration

Optional fields on the `acp-client` entry in `cordis.patch.yml`:

| Field | Default | Meaning |
| --- | --- | --- |
| `command` / `args` / `env` | CodeBuddy | Override CodeBuddy launch |
| `agents.<id>` | built-in | Override `codebuddy` / `claude` / `codex` / `grok` / `agy` / `kimi` / `glm` / `minimax` / `qianwen` |
| `idleTtlMs` | `900000` | Idle child process eviction in ms (`0` disables) |
| `updateCheckIntervalMs` | `21600000` | Update-check cache TTL in ms (`0` disables passive check) |
| `maxPromptAttempts` | `1` | Max attempts per turn on retryable errors (`1` disables retry) |
| `retryBackoffMs` | `800` | Retry backoff base in ms (when `maxPromptAttempts > 1`) |
| `replayGraceMs` | `300` | Max wait after `session/load` for replay completion in ms (`session/resume` skips it) |
| `mcpServers` | `[]` | MCP servers passed to `session/new` |
| `debugTrace` | `false` | Log ACP startup phase timings (initialize / session / replay) to the DSH log |

## License

[MIT](LICENSE)
