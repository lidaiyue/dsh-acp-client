# dsh-acp-client

English | [中文](README.zh-CN.md)

The same model often performs better on its own harness, but constantly switching tools breaks your flow.

`dsh-acp-client` connects local CodeBuddy, Claude, Codex, Grok, Antigravity, Kimi, GLM, MiniMax, and Qwen CLIs to DeepSeek Harness Web via [ACP](https://agentclientprotocol.com) (stdio).

![Codex preset in DSH Web](screenshots/acp-codex.png)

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

```sh
# Install from npm
dsh plugin --profile web add dsh-acp-client

# Update to latest
dsh plugin --profile web add dsh-acp-client@latest

# Or install directly from GitHub / local path
dsh plugin --profile web add github:lidaiyue/dsh-acp-client
dsh plugin --profile web add /absolute/path/to/dsh-acp-client
```

Restart `dsh web` and hard-refresh. Pick an agent from the **Agent** preset selector on a new session.

## Highlights

- **Zero overhead**: Only forwards your message, images, and workspace — no DSH system prompt or tools injected; titles are generated locally with no extra tokens.
- **Native UI integration**: Thoughts, tool cards, permissions, questions/forms, subagents, background jobs, and live stats right in the main chat.
- **Session resume**: Reopens the same ACP session after refresh or restart when supported by the agent.
- **One-click updates**: Check and upgrade the plugin and CLIs/adapters in **Settings → ACP Updates**.
- **Safe by default**: Only skips ordinary tool confirmations in `danger-full-access`; `env` values are never logged.

## Configuration

Optional fields on the `acp-client` entry in `cordis.patch.yml`:

| Field | Default | Meaning |
| --- | --- | --- |
| `command` / `args` / `env` | CodeBuddy | Override CodeBuddy launch |
| `agents.<id>` | built-in | Override `codebuddy` / `claude` / `codex` / `grok` / `agy` |
| `idleTtlMs` | `900000` | Idle child process eviction in ms (`0` disables) |
| `updateCheckIntervalMs` | `21600000` | Update-check cache TTL in ms (`0` disables passive check) |
| `maxPromptAttempts` | `1` | Max attempts per turn on retryable errors (`1` disables retry) |
| `retryBackoffMs` | `800` | Retry backoff base in ms (when `maxPromptAttempts > 1`) |
| `mcpServers` | `[]` | MCP servers passed to `session/new` |
| `debugTrace` | `false` | Log raw JSON-RPC frames to `~/.dsh/dsh-acp-client/trace-*.jsonl` |

## License

[MIT](LICENSE)
