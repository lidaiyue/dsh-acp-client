# dsh-acp-client

English | [中文](README.zh-CN.md)

An [Agent Client Protocol](https://agentclientprotocol.com) (ACP) client for DeepSeek Harness Web. Choose CodeBuddy, Claude, Codex, Grok, or Antigravity as the Agent preset, and the main DSH conversation runs through that agent's own stdio ACP process.

- It is a client, not a server: DSH calls the agent. `@deepseek-ai/dsh-acp` is the opposite direction.
- It does not reuse a desktop login or call an unofficial gateway; that is `dsh-workbuddy`'s approach.
- These presets load no DSH tools. The agent uses its own tools, edits, and permission prompts.

Tested with dsh `0.2.2-rc.5` and `0.3.0-rc.1`.

![Codex preset in a DSH Web session](screenshots/acp-codex.png)

## Prerequisites

Sign in once in a terminal with the agent's official CLI. Sessions need a workspace directory.

| Preset | PATH command | Fallback |
| --- | --- | --- |
| CodeBuddy | `codebuddy --acp` | none (fails if `codebuddy` is missing) |
| Claude | `claude-agent-acp` | `npx -y @agentclientprotocol/claude-agent-acp@0.111.0` |
| Codex | official `codex-acp` only | `npx -y @agentclientprotocol/codex-acp@2.10.0` |
| Grok | `grok agent stdio` | `npx -y @xai-official/grok@1.0.90 agent stdio` |
| Antigravity | `agy acp` | none (fails if `agy` is missing) |

`claude` and `codex` are not ACP servers. They are passed to the official adapters through `CLAUDE_CODE_EXECUTABLE` and `CODEX_PATH`, so the existing login is reused. An older `@zed-industries/codex-acp` on PATH is skipped.

Grok: `grok login` (or set `XAI_API_KEY`). Antigravity: `agy acp --login`.

## Install

```sh
dsh plugin --profile web add /absolute/path/to/dsh-acp-client
# or straight from GitHub
dsh plugin --profile web add github:lidaiyue/dsh-acp-client
```

Restart `dsh web` and hard-refresh the page. The presets and model adapters are registered on the host, so a refresh alone is not enough.

## Use

1. On the new-session screen, open the **Agent / 智能体** preset picker and choose one of the five presets.
2. The model picker lists that agent's own catalog. Entering the preset re-reads it (a live ACP session's `session/new` result is reused when available), and a changed catalog is pushed to an open picker. Model and reasoning changes go through ACP `session/set_config_option` (or `session/set_model`). If the catalog fails, the preset shows a load failure instead of disappearing.
3. Send from the normal composer. Replies, thoughts, tool cards, permission prompts, questions, and forms appear in the main transcript. The session title is derived locally from your own first message — no extra model call is sent through the agent. Tool cards are display-only and never become executable DSH tools. Only your latest typed turn (text and images) and the workspace are forwarded, not the DSH system prompt.
4. Stopping the turn cancels a pending prompt. Switching presets starts a new ACP session; the old context is not migrated.
5. **First-turn live stats**: Model context windows learned from ACP `usage_update` are persisted per `(agent, model)` in `~/.dsh/dsh-acp-client/catalogs.json` and backfilled onto the active session immediately. While a turn is streaming before final ACP settlement, the composer dock displays a lightweight estimated `~tok/s` and context pill, then hands over seamlessly to DSH's official stats once settled.
6. **ACP update checker & one-click update**: Checks `dsh-acp-client` (against GitHub) and built-in ACP CLIs/adapters (`codebuddy`, `claude-agent-acp`, `claude`, `codex-acp`, `codex`, `grok`, plus manual update trigger for `agy`). Open **Settings → ACP Updates** (or the plugin config page, or the header update chip when updates are found) to inspect versions and trigger one-click updates. Updating the plugin itself requires restarting `dsh web` and refreshing the page.

After a refresh or process exit, the plugin reopens the same ACP session for the same conversation and agent when the agent supports it. Session ids are kept in `~/.dsh/dsh-acp-client/sessions.json`. If resume fails, you are asked to send another message to start a new session.

## Configuration

Optional fields on the `acp-client` bundle entry in `cordis.patch.yml`:

| Field | Default | Meaning |
| --- | --- | --- |
| `command` / `args` / `env` | CodeBuddy | Overlay for CodeBuddy only |
| `agents.<id>` | built-in | Overlay for `codebuddy`, `claude`, `codex`, `grok`, or `agy` |
| `idleTtlMs` | `900000` (15 min) | Idle ACP child process eviction timeout in ms (`0` disables) |
| `updateCheckIntervalMs` | `21600000` (6 h) | Cached ACP update-check interval in ms (`0` disables passive auto-check) |
| `maxPromptAttempts` | `1` | Max attempts per turn on retryable upstream errors (`1` disables automatic retry; e.g. `3` allows 2 retries) |
| `retryBackoffMs` | `800` | Linear retry backoff base in ms when `maxPromptAttempts > 1` |
| `mcpServers` | `[]` | Optional MCP server list passed to `session/new` (global or per-agent) |
| `debugTrace` | `false` | Write raw JSON-RPC wire traces to `~/.dsh/dsh-acp-client/trace-*.jsonl` |

`env` values are never logged.

## Safety

Nothing is auto-approved, except that a session already on `danger-full-access` skips ordinary tool prompts and picks an allow option the agent offered. Questions and forms are still shown. There is no client-side "always allow" list; the agent owns that memory.

## License

[MIT](LICENSE)
