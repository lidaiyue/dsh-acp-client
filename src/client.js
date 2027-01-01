window.__ModuleLoader__.load({
  id: "dsh-acp-client",
  factory: (require) => {
    var module = { exports: {} };
    var exports = module.exports;

    let React = null;
    let ReactDOM = null;
    if (typeof require === "function") {
      try {
        React = require("react");
        if (React && React.useState === undefined && React.default && typeof React.default === "object") {
          React = React.default;
        }
      } catch {}
      try {
        ReactDOM = require("react-dom");
        if (ReactDOM && ReactDOM.createPortal === undefined && ReactDOM.default && typeof ReactDOM.default === "object") {
          ReactDOM = ReactDOM.default;
        }
      } catch {}
    }

    const useIsoLayoutEffect = React && typeof React.useLayoutEffect === "function"
      ? React.useLayoutEffect
      : (React ? React.useEffect : null);

    const PLUGIN = "dsh-acp-client";
    const AGENTS_PATH = "/plugins/dsh-acp-client/agents";
    const COMMANDS_PATH = "/plugins/dsh-acp-client/commands";
    const PREWARM_PATH = "/plugins/dsh-acp-client/prewarm";
    const MODELS_REFRESH_PATH = "/plugins/dsh-acp-client/models/refresh";
    const LIVE_STATS_PATH = "/plugins/dsh-acp-client/live-stats";
    const UPDATES_PATH = "/plugins/dsh-acp-client/updates";
    const UPDATES_CHECK_PATH = "/plugins/dsh-acp-client/updates/check";
    const UPDATES_APPLY_PATH = "/plugins/dsh-acp-client/updates/apply";
    const QUOTA_STATUS_PATH = "/plugins/dsh-acp-client/quota/status";
    const PRESETS_PATH = "/plugins/dsh-acp-client/presets";

    const LIVE_POLL_MS = 2000;
    const COMMAND_CLIENT_CACHE_TTL_MS = 15000;
    const COMMAND_FALLBACK_RETRY_MS = 3000;
    const PREWARM_COOLDOWN_MS = 60000;
    const MAX_PREWARM_ENTRIES = 64;
    const prewarmCooldowns = new Map();

    function requestClientPrewarm(sessionId, preset, cwd) {
      if (typeof fetch !== "function" || !sessionId || !isAcpProviderId(preset)) return false;
      const sid = String(sessionId).trim();
      if (sid === "") return false;
      const dir = typeof cwd === "string" ? cwd.trim() : "";
      const key = sid + "::" + preset + "::" + dir;
      const now = Date.now();
      const last = prewarmCooldowns.get(key) || 0;
      if (last > 0 && now - last < PREWARM_COOLDOWN_MS) return false;
      prewarmCooldowns.delete(key);
      prewarmCooldowns.set(key, now);
      if (prewarmCooldowns.size > MAX_PREWARM_ENTRIES) {
        const oldest = prewarmCooldowns.keys().next().value;
        if (oldest !== undefined) prewarmCooldowns.delete(oldest);
      }
      try {
        void fetch(PREWARM_PATH, {
          method: "POST",
          headers: { "Content-Type": "application/json", Accept: "application/json" },
          body: JSON.stringify({ sessionId: sid, agentId: preset, ...(dir !== "" ? { cwd: dir } : {}) }),
          cache: "no-store"
        }).catch(() => {});
        return true;
      } catch {
        return false;
      }
    }

    const DEFAULT_ACP_PROVIDERS = {
      codebuddy: "codebuddy",
      claude: "claude",
      codex: "codex",
      grok: "grok",
      agy: "agy",
      kimi: "kimi",
      glm: "glm",
      minimax: "minimax",
      qianwen: "qianwen",
      doubao: "doubao"
    };

    const QUOTA_AGENT_IDS = Object.keys(DEFAULT_ACP_PROVIDERS).filter((id) => id !== "doubao");
    const QUOTA_RESET_REFRESH_DELAY_MS = 2500;
    const QUOTA_FETCH_CONCURRENCY = 4;

    function fetchWithTimeout(url, init, timeoutMs = 15000) {
      const next = init && typeof init === "object" ? { ...init } : {};
      if (timeoutMs > 0 && next.signal === undefined
        && typeof AbortSignal !== "undefined" && typeof AbortSignal.timeout === "function") {
        try { next.signal = AbortSignal.timeout(timeoutMs); } catch {}
      }
      return fetch(url, next);
    }

    const DEFAULT_ACP_AGENT_NAMES = {
      codebuddy: "CodeBuddy",
      claude: "Claude",
      codex: "Codex",
      grok: "Grok",
      agy: "Antigravity",
      kimi: "Kimi Code",
      glm: "GLM",
      minimax: "MiniMax Code",
      qianwen: "Qwen Code",
      doubao: "Doubao"
    };

    let acpProviders = Object.assign({}, DEFAULT_ACP_PROVIDERS);
    let acpAgentNames = Object.assign({}, DEFAULT_ACP_AGENT_NAMES);
    const agentListListeners = new Set();

    const COPY = {
      zh: {
        updatesTitle: "ACP 组件与插件更新",
        updatesIntro: "检查并一键更新 dsh-acp-client 插件及各 ACP Agent CLI / 适配器。",
        checkNow: "检查更新",
        checking: "检查中…",
        updateAll: "全部更新",
        updating: "更新中…",
        oneClickUpdate: "一键更新",
        manualUpdate: "手动更新",
        retryCheck: "重新检查",
        lastChecked: "上次检查：",
        neverChecked: "尚未检查",
        upToDate: "已是最新",
        updateAvailable: "有新版本",
        notInstalled: "未安装",
        manualStatus: "需手动检查",
        checkError: "检查失败",
        unchecked: "未检查",
        currentVer: "当前",
        latestVer: "最新",
        restartHint: "dsh-acp-client 插件已更新，请重启 DSH Web 并刷新页面以生效。",
        headerBadge: "ACP 更新",
        headerTitle: "可更新的 ACP 组件",
        allUpdatedMsg: "所有可检查的 ACP 组件均已是最新。",
        liveSpeedEst: "首轮估算速度（ACP 结算后自动切换为官方统计）",
        liveSpeedRollup: "ACP 实时估算速度（整轮汇总模式下替代末步失真速度）",
        liveContextEst: "ACP 实时上下文占用（{used} / {size}）",
        pluginGroup: "插件本体",
        agentsGroup: "ACP Agent 与 CLI",
        acpCommandsAllSection: "{name} 指令与技能",
        acpCommandsSection: "{name} 指令",
        acpSkillsSection: "{name} 技能",
        refreshAllModels: "刷新模型",
        refreshRowModels: "刷新模型",
        refreshingModels: "刷新中…",
        refreshModelsSummary: "已刷新 {ok}/{total} 个 Agent 的模型列表",
        refreshModelsFailed: "刷新模型失败",
        quotaLoading: "读取额度…",
        quotaUnavailable: "额度不可用",
        quotaRefreshing: "刷新中…",
        quotaRefreshed: "已刷新",
        quotaRefreshFailed: "刷新失败",
        quotaResetSoon: "即将重置",
        quotaResetDH: "{d}天 {h}小时后重置",
        quotaResetHM: "{h}小时 {m}分钟后重置",
        quotaResetM: "{m}分钟后重置",
        quotaResetS: "{n}秒后重置",
        quotaNoKey: "未配置 Key",
        quotaSignedOut: "未登录",
        quotaNoKeyHint: "设 ZAI_API_KEY",
        quotaSignedOutGrok: "运行 grok login",
        quotaSignedOutCodex: "需 openai-codex 登录",
        quotaSignedOutAgy: "打开 agy 登录",
        quotaSignedOutClaude: "运行 claude login",
        quotaSignedOutKimi: "打开 Kimi CLI 刷新登录",
        quotaSignedOutMinimax: "打开 MiniMax Code 刷新登录",
        quotaSignedOutQianwen: "打开 Qwen Code 登录",
        quotaSignedOutCodebuddy: "打开 CodeBuddy 登录",
        quotaWeek: "周",
        quotaMonth: "月",
        quotaDay: "天",
        quotaWindow: "窗口",
        quotaWeeks: "{n} 周",
        quotaDays: "{n} 天",
        quotaHours: "{n} 小时",
        quotaMinutes: "{n} 分钟",
        quotaLeft: "{label}剩 {pct}",
        quotaRefreshTitle: "点击刷新{name}额度",
        quotaRefreshingTitle: "正在刷新{name}额度",
        quotaCreditsLeft: "剩余积分",
        quotaCreditsSoon: "{n} 分 3 天内到期",
        quotaNearestExpiry: "最近到期",
        quotaSoonLabel: "临期",
        quotaExpiresDays: "{n} 天后到期",
        quotaExpiresHours: "{n} 小时后到期",
        quotaExpired: "已到期",
        quotaLocalMonth: "本月用量",
        quotaLocalToday: "今日用量",
        quotaLocalRequests: "本月请求",
        quotaUpdatedAt: "{time} 更新",
        quotaCardsGroup: "顶部额度卡片",
        quotaCardsIntro: "默认「自动」只显示已登录或当前会话使用的 Agent 额度卡片；也可手动固定显示或隐藏。",
        quotaModeAuto: "自动",
        quotaModeShow: "显示",
        quotaModeHide: "隐藏",
        quotaResetAllAuto: "全部恢复自动",
        quotaHideAll: "全部隐藏",
        quotaSignedIn: "已登录",
        quotaCardControlTitle: "顶部额度卡片显示",
        showUninstalledAgents: "展开未安装 ({n})",
        hideUninstalledAgents: "收起未安装"
      },
      en: {
        updatesTitle: "ACP Plugin & CLI Updates",
        updatesIntro: "Check for updates and upgrade dsh-acp-client or ACP agent CLIs and adapters with one click.",
        checkNow: "Check Updates",
        checking: "Checking…",
        updateAll: "Update All",
        updating: "Updating…",
        oneClickUpdate: "Update",
        manualUpdate: "Run Update",
        retryCheck: "Re-check",
        lastChecked: "Last checked: ",
        neverChecked: "Not checked yet",
        upToDate: "Up to date",
        updateAvailable: "Update available",
        notInstalled: "Not installed",
        manualStatus: "Manual check",
        checkError: "Check failed",
        unchecked: "Unchecked",
        currentVer: "Current",
        latestVer: "Latest",
        restartHint: "dsh-acp-client was updated. Restart DSH Web and hard-refresh to apply changes.",
        headerBadge: "ACP Updates",
        headerTitle: "ACP Updates Available",
        allUpdatedMsg: "All checkable ACP components are up to date.",
        liveSpeedEst: "Estimated first-turn speed (switches to official stats once settled)",
        liveSpeedRollup: "Estimated ACP decode speed (used instead of skewed rollup speed)",
        liveContextEst: "Live ACP context usage ({used} / {size})",
        pluginGroup: "Plugin",
        agentsGroup: "ACP Agents & CLIs",
        acpCommandsAllSection: "{name} Commands & Skills",
        acpCommandsSection: "{name} Commands",
        acpSkillsSection: "{name} Skills",
        refreshAllModels: "Refresh Models",
        refreshRowModels: "Refresh Models",
        refreshingModels: "Refreshing…",
        refreshModelsSummary: "Refreshed models for {ok}/{total} agents",
        refreshModelsFailed: "Failed to refresh models",
        quotaLoading: "Loading quota…",
        quotaUnavailable: "Quota unavailable",
        quotaRefreshing: "Refreshing…",
        quotaRefreshed: "Refreshed",
        quotaRefreshFailed: "Refresh failed",
        quotaResetSoon: "Resets soon",
        quotaResetDH: "Resets in {d}d {h}h",
        quotaResetHM: "Resets in {h}h {m}m",
        quotaResetM: "Resets in {m}m",
        quotaResetS: "Resets in {n}s",
        quotaNoKey: "No API key",
        quotaSignedOut: "Signed out",
        quotaNoKeyHint: "Set ZAI_API_KEY",
        quotaSignedOutGrok: "Run grok login",
        quotaSignedOutCodex: "Sign in to openai-codex",
        quotaSignedOutAgy: "Sign in with agy",
        quotaSignedOutClaude: "Run claude login",
        quotaSignedOutKimi: "Refresh sign-in in Kimi CLI",
        quotaSignedOutMinimax: "Refresh sign-in in MiniMax Code",
        quotaSignedOutQianwen: "Sign in with Qwen Code",
        quotaSignedOutCodebuddy: "Sign in to CodeBuddy",
        quotaWeek: "Week",
        quotaMonth: "Month",
        quotaDay: "Day",
        quotaWindow: "Window",
        quotaWeeks: "{n}w",
        quotaDays: "{n}d",
        quotaHours: "{n}h",
        quotaMinutes: "{n}m",
        quotaLeft: "{label} {pct} left",
        quotaRefreshTitle: "Click to refresh {name} quota",
        quotaRefreshingTitle: "Refreshing {name} quota",
        quotaCreditsLeft: "Credits left",
        quotaCreditsSoon: "{n} credits expire within 3 days",
        quotaNearestExpiry: "Expires",
        quotaSoonLabel: "Expiring",
        quotaExpiresDays: "Expires in {n}d",
        quotaExpiresHours: "Expires in {n}h",
        quotaExpired: "Expired",
        quotaLocalMonth: "This month",
        quotaLocalToday: "Today",
        quotaLocalRequests: "Requests",
        quotaUpdatedAt: "Updated {time}",
        quotaCardsGroup: "Header Quota Cards",
        quotaCardsIntro: "Auto shows cards only for signed-in agents or the active session; pin or hide any card manually.",
        quotaModeAuto: "Auto",
        quotaModeShow: "Show",
        quotaModeHide: "Hide",
        quotaResetAllAuto: "Reset to Auto",
        quotaHideAll: "Hide All",
        quotaSignedIn: "Signed in",
        quotaCardControlTitle: "Header quota card visibility",
        showUninstalledAgents: "Show uninstalled ({n})",
        hideUninstalledAgents: "Hide uninstalled"
      }
    };

    let currentLang = "zh";
    const langListeners = new Set();

    function tr(key, vars) {
      const table = COPY[currentLang] || COPY.zh;
      let text = table[key] || COPY.zh[key] || key;
      if (vars && typeof vars === "object") {
        for (const k of Object.keys(vars)) {
          text = text.replaceAll("{" + k + "}", String(vars[k]));
        }
      }
      return text;
    }

    function setLang(next) {
      const normalized = next === "en" ? "en" : "zh";
      if (normalized === currentLang) return;
      currentLang = normalized;
      for (const fn of langListeners) {
        try { fn(); } catch {}
      }
    }

    function langFromCtx(ctx) {
      try {
        const loc = serviceOf(ctx, "locale");
        const snap = loc && typeof loc.getSnapshot === "function" ? loc.getSnapshot() : undefined;
        // DSH 0.3 LocaleSnapshot names the active language `active`; older builds used id/locale/language.
        const id = snap && (snap.active || snap.id || snap.locale || snap.language);
        const value = typeof id === "string" ? id.toLowerCase() : "";
        if (value === "en" || value.startsWith("en-") || value.startsWith("en_")) return "en";
        if (value === "zh" || value.startsWith("zh-") || value.startsWith("zh_")) return "zh";
      } catch {}
      return "zh";
    }

    function watchLocale(ctx) {
      setLang(langFromCtx(ctx));
      try {
        const loc = serviceOf(ctx, "locale");
        if (loc && typeof loc.subscribe === "function") {
          const stop = loc.subscribe(() => setLang(langFromCtx(ctx)));
          if (ctx && typeof ctx.effect === "function") ctx.effect(() => stop);
        }
      } catch {}
    }

    function useLang() {
      const [, bump] = React.useState(0);
      React.useEffect(() => {
        const fn = () => bump((n) => n + 1);
        langListeners.add(fn);
        return () => { langListeners.delete(fn); };
      }, []);
      return currentLang;
    }

    const CSS = [
      ".dsh-acp-pill-group { display: inline-flex; align-items: center; gap: 4px; min-width: 0; }",
      ".dsh-acp-pill-group[data-acp-tps-inlined=\"true\"] .dsh-acp-stat-pill[data-acp-tps-pill=\"true\"] { display: none; }",
      "[data-composer-dock]:has([data-acp-live-stats=\"true\"][data-acp-has-context=\"true\"]) button[aria-label*=\"上下文已用\"],",
      "[data-composer-dock]:has([data-acp-live-stats=\"true\"][data-acp-has-context=\"true\"]) button[aria-label*=\"of context used\"] { display: none; }",
      ".dsh-acp-stat-pill {",
      "  display: inline-flex; align-items: center; gap: 5px; box-sizing: border-box;",
      "  padding: 1px 8px; border: none; border-radius: var(--dsw-radius-sm, 6px);",
      "  background: transparent; color: var(--dsw-alias-label-tertiary);",
      "  font-size: calc(var(--dsh-content-font-size-secondary, 13px) - 1px);",
      "  line-height: calc(20px + var(--dsh-content-font-delta-secondary, 0px));",
      "  font-variant-numeric: tabular-nums; white-space: nowrap;",
      "}",
      ".dsh-acp-stat-pill svg { width: 14px; height: 14px; flex: none; }",
      ".dsh-acp-ring-track { fill: none; stroke: var(--dsw-alias-border-l3); stroke-width: 2; }",
      ".dsh-acp-ring-fill { fill: none; stroke: var(--dsw-alias-label-tertiary); stroke-width: 2; stroke-linecap: round; }",
      ".dsh-acp-updates-section { display: flex; flex-direction: column; gap: 14px; max-width: 760px; color: var(--dsw-alias-label-primary); }",
      ".dsh-acp-updates-header { display: flex; align-items: flex-start; justify-content: space-between; gap: 16px; flex-wrap: wrap; }",
      ".dsh-acp-updates-title { margin: 0; font-size: 18px; font-weight: 600; line-height: 26px; }",
      ".dsh-acp-updates-intro { margin: 4px 0 0; font-size: 13px; color: var(--dsw-alias-label-tertiary); line-height: 20px; }",
      ".dsh-acp-updates-meta { font-size: 12px; color: var(--dsw-alias-label-tertiary); margin-top: 4px; }",
      ".dsh-acp-updates-actions { display: flex; align-items: center; gap: 8px; flex: none; }",
      ".dsh-acp-btn {",
      "  box-sizing: border-box; display: inline-flex; align-items: center; justify-content: center; gap: 6px;",
      "  height: 32px; padding: 0 12px; border-radius: var(--dsw-radius-md, 8px);",
      "  border: 1px solid var(--dsw-alias-border-l2); background: var(--dsw-alias-bg-layer-1);",
      "  color: var(--dsw-alias-label-primary); font: inherit; font-size: 12px; font-weight: 500;",
      "  cursor: pointer; white-space: nowrap; transition: background-color .12s, border-color .12s, opacity .12s;",
      "}",
      ".dsh-acp-btn:hover:not(:disabled) { background: var(--dsw-alias-interactive-bg-hover); }",
      ".dsh-acp-btn:disabled { opacity: .55; cursor: not-allowed; }",
      ".dsh-acp-btn-primary {",
      "  border-color: var(--dsw-alias-button-primary-fill, var(--dsw-alias-brand-primary, #4d6bfe));",
      "  background: var(--dsw-alias-button-primary-fill, var(--dsw-alias-brand-primary, #4d6bfe));",
      "  color: var(--dsw-alias-label-primary-foreground, #fff);",
      "}",
      ".dsh-acp-btn-primary:hover:not(:disabled) {",
      "  border-color: var(--dsw-alias-button-primary-hover, var(--dsw-alias-button-primary-fill, var(--dsw-alias-brand-primary, #4d6bfe)));",
      "  background: var(--dsw-alias-button-primary-hover, var(--dsw-alias-button-primary-fill, var(--dsw-alias-brand-primary, #4d6bfe)));",
      "}",
      ".dsh-acp-btn-sm { height: 28px; padding: 0 10px; font-size: 12px; }",
      ".dsh-acp-banner {",
      "  padding: 10px 12px; border-radius: var(--dsw-radius-md, 8px);",
      "  border: 1px solid var(--dsw-alias-border-l2); background: var(--dsw-alias-bg-layer-1);",
      "  font-size: 12px; line-height: 18px; color: var(--dsw-alias-label-primary);",
      "}",
      ".dsh-acp-banner-warn { border-color: var(--dsw-alias-state-warning-primary, #d97a00); color: var(--dsw-alias-state-warning-primary, #d97a00); }",
      ".dsh-acp-banner-error { border-color: var(--dsw-alias-state-error-primary, #d93025); color: var(--dsw-alias-state-error-primary, #d93025); }",
      ".dsh-acp-group-title { margin: 4px 0 0; font-size: 12px; font-weight: 600; color: var(--dsw-alias-label-tertiary); text-transform: uppercase; letter-spacing: .02em; }",
      ".dsh-acp-group-head { display: flex; align-items: center; justify-content: space-between; gap: 12px; flex-wrap: wrap; margin: 4px 0 0; }",
      ".dsh-acp-group-head .dsh-acp-group-title { margin: 0; }",
      ".dsh-acp-group-actions { display: flex; align-items: center; gap: 6px; flex: none; }",
      ".dsh-acp-seg { display: inline-flex; align-items: center; padding: 2px; border: 1px solid var(--dsw-alias-border-l2); border-radius: var(--dsw-radius-md, 8px); background: var(--dsw-alias-bg-layer-2, var(--dsw-alias-interactive-bg-hover)); gap: 2px; }",
      ".dsh-acp-seg-btn { box-sizing: border-box; height: 24px; padding: 0 9px; border: none; border-radius: calc(var(--dsw-radius-md, 8px) - 2px); background: transparent; color: var(--dsw-alias-label-secondary); font: inherit; font-size: 11px; font-weight: 500; cursor: pointer; white-space: nowrap; transition: background-color .12s, color .12s; }",
      ".dsh-acp-seg-btn:hover:not([data-active=true]) { color: var(--dsw-alias-label-primary); background: var(--dsw-alias-interactive-bg-hover); }",
      ".dsh-acp-seg-btn[data-active=true] { background: var(--dsw-alias-bg-layer-1); color: var(--dsw-alias-label-primary); box-shadow: 0 1px 2px rgba(0,0,0,.1); }",
      ".dsh-acp-card-list { display: flex; flex-direction: column; border: 1px solid var(--dsw-alias-border-l2); border-radius: var(--dsw-radius-lg, 10px); background: var(--dsw-alias-bg-layer-1); overflow: hidden; }",
      ".dsh-acp-row { display: flex; align-items: center; justify-content: space-between; gap: 16px; padding: 12px 14px; border-bottom: 0.5px solid var(--dsw-alias-border-l2); }",
      ".dsh-acp-row:last-child { border-bottom: none; }",
      ".dsh-acp-row-main { min-width: 0; flex: 1; display: flex; flex-direction: column; gap: 3px; }",
      ".dsh-acp-row-actions { display: flex; align-items: center; gap: 6px; flex: none; flex-wrap: wrap; justify-content: flex-end; }",
      ".dsh-acp-row-head { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }",
      ".dsh-acp-row-name { font-size: 13px; font-weight: 600; color: var(--dsw-alias-label-primary); }",
      ".dsh-acp-tag {",
      "  display: inline-flex; align-items: center; padding: 1px 7px; border-radius: 999px;",
      "  font-size: 11px; line-height: 16px; font-weight: 500; background: var(--dsw-alias-interactive-bg-hover); color: var(--dsw-alias-label-secondary);",
      "}",
      ".dsh-acp-tag-info { background: color-mix(in srgb, var(--dsw-alias-brand-primary, #4d6bfe) 14%, transparent); color: var(--dsw-alias-brand-primary, #4d6bfe); }",
      ".dsh-acp-tag-ok { background: color-mix(in srgb, #16a34a 14%, transparent); color: #16a34a; }",
      ".dsh-acp-tag-error { background: color-mix(in srgb, var(--dsw-alias-state-error-primary, #d93025) 14%, transparent); color: var(--dsw-alias-state-error-primary, #d93025); }",
      ".dsh-acp-row-sub { font-size: 12px; color: var(--dsw-alias-label-tertiary); font-variant-numeric: tabular-nums; word-break: break-word; }",
      ".dsh-acp-row-note { font-size: 11px; color: var(--dsw-alias-label-tertiary); }",
      ".dsh-acp-header-wrap { position: relative; display: inline-flex; align-items: center; }",
      ".dsh-acp-header-chip {",
      "  box-sizing: border-box; display: inline-flex; align-items: center; gap: 5px; height: 26px; padding: 0 9px;",
      "  border: 1px solid var(--dsw-alias-border-l2); border-radius: 7px; background: var(--dsw-alias-bg-layer-1);",
      "  color: var(--dsw-alias-brand-primary, #4d6bfe); font: inherit; font-size: 12px; font-weight: 500;",
      "  cursor: pointer; white-space: nowrap; transition: background-color .12s, border-color .12s;",
      "}",
      ".dsh-acp-header-chip:hover { background: var(--dsw-alias-interactive-bg-hover); }",
      ".dsh-acp-popover {",
      "  position: fixed; z-index: 1200; box-sizing: border-box; width: min(340px, calc(100vw - 24px));",
      "  padding: 12px; border-radius: var(--dsw-radius-lg, 12px); background: var(--dsw-specific-menu, var(--dsw-alias-bg-layer-2, var(--dsw-alias-bg-layer-1)));",
      "  backdrop-filter: var(--dsw-menu-backdrop-filter, blur(24px) saturate(150%));",
      "  border: 1px solid var(--dsw-alias-border-l2); box-shadow: var(--dsw-elevation-prominent, 0 8px 28px rgba(0,0,0,.22));",
      "  color: var(--dsw-alias-label-primary); font-size: 12px; display: flex; flex-direction: column; gap: 10px;",
      "}",
      ".dsh-acp-popover-head { display: flex; align-items: center; justify-content: space-between; gap: 8px; }",
      ".dsh-acp-popover-title { font-size: 13px; font-weight: 600; }",
      ".dsh-acp-popover-list { display: flex; flex-direction: column; gap: 8px; max-height: 280px; overflow-y: auto; }",
      ".dsh-acp-popover-item { display: flex; align-items: center; justify-content: space-between; gap: 10px; padding: 8px; border-radius: 8px; background: var(--dsw-alias-bg-layer-1); border: 1px solid var(--dsw-alias-border-l1); }",
      ".dsh-acp-popover-foot { display: flex; align-items: center; justify-content: space-between; gap: 8px; padding-top: 4px; border-top: 0.5px solid var(--dsw-alias-border-l2); }",
      ".dsh-acp-output { margin-top: 4px; padding: 6px 8px; border-radius: 6px; background: var(--dsw-alias-bg-layer-2, var(--dsw-alias-interactive-bg-hover)); font-family: monospace; font-size: 11px; white-space: pre-wrap; max-height: 120px; overflow-y: auto; }",
      '[class*="itemDesc"]:empty, [class*="cardDesc"]:empty { display: none; }',
      ".dsh-acp-quota-row {",
      "  display: inline-flex;",
      "  align-items: center;",
      "  gap: 6px;",
      "  min-width: 0;",
      "}",
      ".dsh-acp-quota-chip {",
      "  box-sizing: border-box;",
      "  display: flex;",
      "  align-items: center;",
      "  justify-content: center;",
      "  width: 80px;",
      "  margin: 0;",
      "  padding: 4px 6px;",
      "  border: 1px solid var(--dsw-alias-border-l2);",
      "  border-radius: 7px;",
      "  background: var(--dsw-alias-bg-layer-1);",
      "  color: var(--dsw-alias-label-primary);",
      "  font: inherit;",
      "  text-align: center;",
      "  cursor: pointer;",
      "  position: relative;",
      "  z-index: 1;",
      "  transition: background-color .12s, border-color .12s, transform .08s, opacity .12s;",
      "}",
      ".dsh-acp-quota-chip:not([data-status=ok]) {",
      "  width: auto;",
      "  min-width: 80px;",
      "}",
      ".dsh-acp-quota-chip:hover {",
      "  z-index: 2;",
      "  background: var(--dsw-alias-interactive-bg-hover);",
      "}",
      ".dsh-acp-quota-chip:active {",
      "  transform: translateY(1px);",
      "  background: var(--dsw-alias-bg-layer-2);",
      "}",
      ".dsh-acp-quota-chip:focus-visible {",
      "  z-index: 2;",
      "  outline: 2px solid var(--dsw-alias-brand-primary);",
      "  outline-offset: 1px;",
      "}",
      ".dsh-acp-quota-chip[data-busy=true] {",
      "  opacity: .72;",
      "  cursor: progress;",
      "  animation: dsh-acp-quota-pulse 1s ease-in-out infinite;",
      "}",
      "@keyframes dsh-acp-quota-pulse { 50% { opacity: .45; } }",
      ".dsh-acp-quota-chip[data-busy=true]:active { transform: none; }",
      ".dsh-acp-quota-remain-row {",
      "  display: flex;",
      "  align-items: center;",
      "  justify-content: center;",
      "  gap: 4px;",
      "  width: 100%;",
      "  min-width: 0;",
      "}",
      ".dsh-acp-quota-icon {",
      "  flex: none;",
      "  width: 12px;",
      "  height: 12px;",
      "  color: var(--dsw-alias-label-primary);",
      "}",
      ".dsh-acp-quota-remain {",
      "  max-width: 100%;",
      "  overflow: hidden;",
      "  font-size: 12px;",
      "  font-weight: 600;",
      "  font-variant-numeric: tabular-nums;",
      "  line-height: 16px;",
      "  color: var(--dsw-alias-label-primary);",
      "  text-overflow: ellipsis;",
      "  white-space: nowrap;",
      "}",
      ".dsh-acp-quota-remain[data-tier=warn] { color: var(--dsw-alias-state-warning-primary, #d97a00); }",
      ".dsh-acp-quota-remain[data-tier=danger] { color: var(--dsw-alias-state-error-primary); }",
      ".dsh-acp-quota-tip-label[data-tier=warn] { color: var(--dsw-alias-state-warning-primary, #d97a00); }",
      ".dsh-acp-quota-tip-label[data-tier=danger] { color: var(--dsw-alias-state-error-primary); }",
      ".dsh-acp-quota-tip {",
      "  display: none;",
      "  position: absolute;",
      "  top: calc(100% + 6px);",
      "  right: 0;",
      "  z-index: 30;",
      "  box-sizing: border-box;",
      "  max-width: calc(100vw - 16px);",
      "  padding: 6px 10px;",
      "  border: 1px solid var(--dsw-alias-border-l2);",
      "  border-radius: 8px;",
      "  background: var(--dsw-alias-bg-layer-2, var(--dsw-alias-bg-layer-1));",
      "  box-shadow: 0 4px 16px rgba(0,0,0,.18);",
      "  color: var(--dsw-alias-label-primary);",
      "  font-size: 11px;",
      "  font-variant-numeric: tabular-nums;",
      "  line-height: 18px;",
      "  overflow: hidden;",
      "  text-align: right;",
      "  text-overflow: ellipsis;",
      "  white-space: nowrap;",
      "  pointer-events: none;",
      "}",
      ".dsh-acp-quota-tip[data-portal=true] {",
      "  display: block;",
      "  position: fixed;",
      "  top: auto;",
      "  right: auto;",
      "  z-index: 1200;",
      "}",
      ".dsh-acp-quota-chip:hover .dsh-acp-quota-tip, .dsh-acp-quota-chip:focus .dsh-acp-quota-tip, .dsh-acp-quota-chip[data-busy=true] .dsh-acp-quota-tip { display: block; }",
      ".dsh-acp-quota-tip-row { display: flex; justify-content: flex-end; gap: 6px; }",
      ".dsh-acp-quota-tip-label { color: var(--dsw-alias-label-secondary); }",
      ".dsh-acp-quota-muted { color: var(--dsw-alias-label-secondary); font-weight: 500; }",
      ".dsh-acp-quota-error { color: var(--dsw-alias-state-error-primary); font-weight: 500; }"
    ].join("\n");

    const updateState = {
      status: "idle",
      checkedAt: 0,
      availableCount: 0,
      items: [],
      updatingIds: new Set(),
      resultsById: {},
      refreshingModelIds: new Set(),
      modelResultsByAgentId: {},
      modelRefreshSummary: "",
      lastMessage: "",
      requiresRestart: false,
      error: ""
    };
    const updateListeners = new Set();
    let inflightUpdateCheck = null;
    let inflightUpdateAbort = null;
    let updateCheckEpoch = 0;

    function notifyUpdates() {
      for (const fn of updateListeners) {
        try { fn(); } catch {}
      }
    }

    function applyReport(payload, { merge = false } = {}) {
      if (!payload || typeof payload !== "object") return;
      if (typeof payload.checkedAt === "number") updateState.checkedAt = payload.checkedAt;
      if (Array.isArray(payload.items)) {
        if ((merge || payload.partial === true) && updateState.items.length > 0) {
          const byId = new Map();
          for (const item of payload.items) {
            if (item && item.id) byId.set(item.id, item);
          }
          const seen = new Set();
          const merged = updateState.items.map((item) => {
            if (item && item.id && byId.has(item.id)) {
              seen.add(item.id);
              return byId.get(item.id);
            }
            return item;
          });
          for (const item of payload.items) {
            if (item && item.id && !seen.has(item.id)) merged.push(item);
          }
          updateState.items = merged;
          updateState.availableCount = merged.filter((i) => i && i.updateAvailable === true).length;
        } else {
          updateState.items = payload.items;
          if (typeof payload.availableCount === "number") updateState.availableCount = payload.availableCount;
        }
      } else if (typeof payload.availableCount === "number") {
        updateState.availableCount = payload.availableCount;
      }
      updateState.status = "ready";
      updateState.error = "";
    }

    async function fetchUpdates(force) {
      if (typeof fetch !== "function") return null;
      if (inflightUpdateCheck && !force) return inflightUpdateCheck;
      if (force && inflightUpdateAbort) {
        try { inflightUpdateAbort.abort(); } catch {}
        inflightUpdateAbort = null;
      }
      const epoch = ++updateCheckEpoch;
      const controller = typeof AbortController === "function" ? new AbortController() : null;
      inflightUpdateAbort = controller;
      const timeoutMs = force ? 30000 : 15000;
      const timeoutId = controller && typeof setTimeout === "function"
        ? setTimeout(() => { try { controller.abort(); } catch {} }, timeoutMs)
        : 0;
      updateState.status = "loading";
      updateState.error = "";
      notifyUpdates();

      const reqPromise = force
        ? fetchWithTimeout(UPDATES_CHECK_PATH, {
            method: "POST",
            headers: { "Content-Type": "application/json", Accept: "application/json" },
            body: "{}",
            cache: "no-store",
            ...(controller ? { signal: controller.signal } : {})
          }, timeoutMs)
        : fetchWithTimeout(UPDATES_PATH, {
            headers: { Accept: "application/json" },
            cache: "no-store",
            ...(controller ? { signal: controller.signal } : {})
          }, timeoutMs);

      const run = reqPromise
        .then(async (res) => {
          const data = res ? await res.json().catch(() => null) : null;
          if (!res || !res.ok || !data || data.ok !== true) {
            throw new Error((data && data.error) || ("HTTP " + (res ? res.status : "error")));
          }
          if (epoch !== updateCheckEpoch) return data;
          applyReport(data);
          notifyUpdates();
          return data;
        })
        .catch((err) => {
          if (epoch !== updateCheckEpoch) return null;
          updateState.status = "error";
          updateState.error = err && err.message ? err.message : String(err);
          notifyUpdates();
          return null;
        })
        .finally(() => {
          if (timeoutId && typeof clearTimeout === "function") clearTimeout(timeoutId);
          if (inflightUpdateCheck === run) inflightUpdateCheck = null;
          if (inflightUpdateAbort === controller) inflightUpdateAbort = null;
        });

      inflightUpdateCheck = run;
      return run;
    }

    async function applyTargetUpdate(targetIdOrAll) {
      if (typeof fetch !== "function") return null;
      const isAll = targetIdOrAll === true;
      const targets = isAll
        ? updateState.items.filter((i) => i && i.updateAvailable && i.updateSupported).map((i) => i.id)
        : [String(targetIdOrAll)];
      if (targets.length === 0) return null;

      for (const id of targets) updateState.updatingIds.add(id);
      updateState.error = "";
      updateState.lastMessage = "";
      notifyUpdates();

      try {
        const res = await fetchWithTimeout(UPDATES_APPLY_PATH, {
          method: "POST",
          headers: { "Content-Type": "application/json", Accept: "application/json" },
          body: JSON.stringify(isAll ? { all: true } : { targetId: String(targetIdOrAll) }),
          cache: "no-store"
        }, 120000);
        const data = res ? await res.json().catch(() => null) : null;
        if (!res || !data) throw new Error("Empty response from updater");
        if (data.report) applyReport(data.report, { merge: !isAll });
        if (Array.isArray(data.results)) {
          for (const r of data.results) {
            if (r && r.targetId) {
              updateState.resultsById[r.targetId] = r;
              if (r.requiresRestart) updateState.requiresRestart = true;
            }
          }
          const last = data.results[data.results.length - 1];
          if (last && last.message) updateState.lastMessage = last.message;
        } else if (data.error) {
          updateState.error = data.error;
        }
        return data;
      } catch (err) {
        updateState.error = err && err.message ? err.message : String(err);
        return null;
      } finally {
        for (const id of targets) updateState.updatingIds.delete(id);
        notifyUpdates();
      }
    }

    async function refreshAgentModels(agentIdOrAll) {
      if (typeof fetch !== "function") return null;
      const isAll = agentIdOrAll === true;
      const agentIds = isAll
        ? Array.from(new Set(
            updateState.items
              .filter((i) => i && i.kind === "agent" && typeof i.agentId === "string" && i.agentId !== "" && i.installed !== false)
              .map((i) => i.agentId)
          ))
        : [String(agentIdOrAll || "").trim()].filter(Boolean);
      const pendingKeys = agentIds.length > 0 ? agentIds : (isAll ? ["__all__"] : []);
      if (pendingKeys.length === 0) return null;

      for (const id of pendingKeys) updateState.refreshingModelIds.add(id);
      updateState.error = "";
      if (isAll) updateState.modelRefreshSummary = "";
      notifyUpdates();

      try {
        const body = isAll
          ? (agentIds.length > 0 ? { agentIds } : { all: true })
          : { agentId: agentIds[0] };
        const res = await fetchWithTimeout(MODELS_REFRESH_PATH, {
          method: "POST",
          headers: { "Content-Type": "application/json", Accept: "application/json" },
          body: JSON.stringify(body),
          cache: "no-store"
        }, 60000);
        const data = res ? await res.json().catch(() => null) : null;
        if (!res || !data) throw new Error(tr("refreshModelsFailed"));
        if (Array.isArray(data.results)) {
          let okCount = 0;
          for (const r of data.results) {
            if (r && typeof r.agentId === "string" && r.agentId !== "") {
              updateState.modelResultsByAgentId[r.agentId] = r;
              if (r.ok === true) okCount += 1;
            }
          }
          if (isAll && data.results.length > 0) {
            updateState.modelRefreshSummary = tr("refreshModelsSummary", { ok: okCount, total: data.results.length });
          }
        } else if (data.error) {
          updateState.error = data.error;
        }
        return data;
      } catch (err) {
        updateState.error = err && err.message ? err.message : tr("refreshModelsFailed");
        return null;
      } finally {
        for (const id of pendingKeys) updateState.refreshingModelIds.delete(id);
        notifyUpdates();
      }
    }

    function useUpdatesStore() {
      const [, bump] = React.useState(0);
      React.useEffect(() => {
        const fn = () => bump((n) => n + 1);
        updateListeners.add(fn);
        return () => { updateListeners.delete(fn); };
      }, []);
      return updateState;
    }

    function formatTps(tps) {
      if (typeof tps !== "number" || !Number.isFinite(tps) || tps < 0) return "";
      return tps >= 10 ? String(Math.round(tps)) : String(Math.round(tps * 10) / 10);
    }

    function formatCompactTokens(value) {
      if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return "0";
      if (value < 1000) return String(Math.round(value));
      if (value < 1000000) {
        const k = value / 1000;
        return (k >= 100 ? String(Math.round(k)) : String(Math.round(k * 10) / 10)) + "K";
      }
      const m = value / 1000000;
      return (m >= 100 ? String(Math.round(m)) : String(Math.round(m * 10) / 10)) + "M";
    }

    const ROLLUP_USAGE_PRESETS = new Set(["agy", "grok"]);
    const ROLLUP_PREFILL_PER_STEP_MS = 1500;

    function isRollupUsagePreset(preset) {
      return typeof preset === "string" && ROLLUP_USAGE_PRESETS.has(preset);
    }

    function computeRollupSessionTps(sessionStats) {
      if (!sessionStats || typeof sessionStats !== "object") return null;
      const tokens = sessionStats.decodeTokens;
      if (typeof tokens !== "number" || !Number.isFinite(tokens) || tokens <= 0) return null;
      const decodeMs = typeof sessionStats.decodeMs === "number" && Number.isFinite(sessionStats.decodeMs) && sessionStats.decodeMs > 0
        ? sessionStats.decodeMs
        : 0;
      const llmMs = typeof sessionStats.llmMs === "number" && Number.isFinite(sessionStats.llmMs) && sessionStats.llmMs > 0
        ? sessionStats.llmMs
        : 0;
      const steps = typeof sessionStats.steps === "number" && Number.isFinite(sessionStats.steps) && sessionStats.steps >= 0
        ? sessionStats.steps
        : 1;
      const ttftMs = typeof sessionStats.ttftMs === "number" && Number.isFinite(sessionStats.ttftMs) && sessionStats.ttftMs > 0
        ? sessionStats.ttftMs
        : 0;
      const ttftSteps = typeof sessionStats.ttftSteps === "number" && Number.isFinite(sessionStats.ttftSteps) && sessionStats.ttftSteps > 0
        ? sessionStats.ttftSteps
        : 0;
      let inferredMs = 0;
      if (llmMs > 0) {
        const estimatedPrefillMs = Math.min(steps * ROLLUP_PREFILL_PER_STEP_MS, llmMs * 0.5);
        const estimatedMs = Math.max(0, llmMs - estimatedPrefillMs);
        if (ttftMs > 0 && ttftSteps > 0) {
          // llmMs - ttftMs is the summed decode wall time of every first-token
          // step, even when a provider reports whole-turn usage only on the
          // final step (decodeMs then covers just that step). Only steps with
          // no recorded first token fall back to the prefill estimate.
          const missingSteps = Math.max(0, steps - ttftSteps);
          const missingPrefillMs = Math.min(llmMs, missingSteps * ROLLUP_PREFILL_PER_STEP_MS);
          const rawInferredMs = Math.max(0, llmMs - ttftMs - missingPrefillMs);
          const avgTtftMs = ttftMs / ttftSteps;
          const rawImpliedTps = rawInferredMs > 0 ? tokens / (rawInferredMs / 1000) : Infinity;
          // Hidden reasoning or buffered tool-call JSON folds generation time
          // into ttftMs, leaving only a tiny post-first-byte window and an
          // implausibly high tok/s. Fall back to the prefill estimate then.
          const estimatedTps = estimatedMs > 0 ? tokens / (estimatedMs / 1000) : Infinity;
          const hiddenGeneration = rawImpliedTps > 400
            && (
              (avgTtftMs > ROLLUP_PREFILL_PER_STEP_MS * 2 && rawInferredMs < llmMs * 0.25)
              || (estimatedMs > rawInferredMs && rawImpliedTps > estimatedTps * 2)
            );
          inferredMs = hiddenGeneration ? estimatedMs : rawInferredMs;
        } else {
          inferredMs = estimatedMs;
        }
      }
      const effectiveMs = Math.max(decodeMs, inferredMs);
      if (effectiveMs <= 0) return null;
      return Math.round((tokens / (effectiveMs / 1000)) * 10) / 10;
    }

    function selectAcpDisplayTps({ isRollup, running, sessionTps, liveTps, liveRunningTps } = {}) {
      if (!isRollup) return liveTps ?? null;
      if (running) return liveRunningTps ?? sessionTps ?? liveTps ?? null;
      return sessionTps ?? liveTps ?? null;
    }

    function replaceTpsInText(text, replacement) {
      if (typeof text !== "string" || !replacement) return text;
      if (!/tok\/s/i.test(text)) return text;
      return text.replace(/~?[\d.,]+\s*tok\/s/i, replacement);
    }

    function shouldShowLiveStats(preset, sessionStats, contextPressure) {
      if (!isAcpProviderId(preset)) return { showSpeed: false, showContext: false };
      // Turn-rollup providers (agy, grok) report whole-turn totals on the final
      // step only, so DSH's native tok/s and context ring inflate after settlement;
      // keep the plugin's live ACP estimates visible alongside exact cumulative totals.
      if (isRollupUsagePreset(preset)) {
        return { showSpeed: true, showContext: true };
      }
      const hasOfficialSpeed = Boolean(
        sessionStats && typeof sessionStats.decodeMs === "number" && sessionStats.decodeMs > 0
      );
      const hasOfficialContext = Boolean(
        contextPressure
        && (contextPressure.projectedTokens !== undefined || contextPressure.pressureTokens !== undefined)
        && contextPressure.contextWindow !== undefined
      );
      return {
        showSpeed: !hasOfficialSpeed,
        showContext: !hasOfficialContext
      };
    }

    function formatCheckedTime(ts) {
      if (typeof ts !== "number" || !Number.isFinite(ts) || ts <= 0) return tr("neverChecked");
      try {
        return new Date(ts).toLocaleTimeString(currentLang === "en" ? "en-US" : "zh-CN", {
          hour: "2-digit",
          minute: "2-digit",
          second: "2-digit"
        });
      } catch {
        return new Date(ts).toISOString();
      }
    }

    function isAcpProviderId(id) {
      return typeof id === "string" && Object.prototype.hasOwnProperty.call(acpProviders, id);
    }

    function isAcpModelProvider(providerId) {
      if (typeof providerId !== "string" || providerId === "") return false;
      const values = Object.values(acpProviders);
      return values.indexOf(providerId) !== -1;
    }

    function refreshAgentListFromServer() {
      if (typeof fetch !== "function") return;
      fetchWithTimeout(AGENTS_PATH, { headers: { Accept: "application/json" }, cache: "no-store" }, 10000)
        .then((res) => (res && res.ok ? res.json() : null))
        .then((payload) => {
          if (!payload || payload.ok !== true || !Array.isArray(payload.agents) || payload.agents.length === 0) return;
          const next = {};
          const nextNames = Object.assign({}, DEFAULT_ACP_AGENT_NAMES);
          for (let i = 0; i < payload.agents.length; i++) {
            const item = payload.agents[i];
            if (item && typeof item.id === "string" && item.id.trim() !== "") {
              const id = item.id.trim();
              next[id] = typeof item.provider === "string" && item.provider.trim() !== ""
                ? item.provider.trim()
                : id;
              if (typeof item.name === "string" && item.name.trim() !== "") {
                nextNames[id] = item.name.trim();
              }
            }
          }
          if (Object.keys(next).length === 0) return;
          acpProviders = next;
          acpAgentNames = nextNames;
          for (const listener of agentListListeners) {
            try { listener(); } catch {}
          }
        })
        .catch(() => {});
    }

    function forwardingProxy(target, overrides) {
      return new Proxy(target, {
        get(t, prop) {
          if (Object.prototype.hasOwnProperty.call(overrides, prop)) {
            return Reflect.get(overrides, prop, overrides);
          }
          const value = Reflect.get(t, prop, t);
          return typeof value === "function" ? value.bind(t) : value;
        },
        has(t, prop) {
          return Object.prototype.hasOwnProperty.call(overrides, prop) || Reflect.has(t, prop);
        },
        ownKeys(t) {
          const seen = new Set(Reflect.ownKeys(t));
          for (const key of Reflect.ownKeys(overrides)) seen.add(key);
          return Array.from(seen);
        },
        getOwnPropertyDescriptor(t, prop) {
          if (Object.prototype.hasOwnProperty.call(overrides, prop)) {
            return Object.getOwnPropertyDescriptor(overrides, prop);
          }
          return Reflect.getOwnPropertyDescriptor(t, prop);
        }
      });
    }

    function presetOfSession(sessions, sessionId) {
      try {
        const binding = sessions && typeof sessions.binding === "function" ? sessions.binding(sessionId) : undefined;
        const face = binding && binding.session && binding.session.projections && typeof binding.session.projections.faceOf === "function"
          ? binding.session.projections.faceOf("agentPreset")
          : undefined;
        const value = face && typeof face.getSnapshot === "function" ? face.getSnapshot() : undefined;
        return typeof value === "string" && value !== "" ? value : undefined;
      } catch {
        return undefined;
      }
    }

    function subscribeSessionPreset(sessions, sessionId, listener) {
      try {
        const binding = sessions && typeof sessions.binding === "function" ? sessions.binding(sessionId) : undefined;
        const face = binding && binding.session && binding.session.projections && typeof binding.session.projections.faceOf === "function"
          ? binding.session.projections.faceOf("agentPreset")
          : undefined;
        if (face && typeof face.subscribe === "function") return face.subscribe(() => listener());
      } catch {}
      return () => {};
    }

    function cwdOfSession(sessions, sessionId) {
      try {
        const snap = sessions && sessions.list && typeof sessions.list.getSnapshot === "function"
          ? sessions.list.getSnapshot()
          : undefined;
        const entry = snap && snap.byId ? snap.byId[sessionId] : undefined;
        if (entry && typeof entry.cwd === "string" && entry.cwd.trim() !== "") return entry.cwd.trim();
      } catch {}
      try {
        const binding = sessions && typeof sessions.binding === "function" ? sessions.binding(sessionId) : undefined;
        const face = binding && binding.session && binding.session.projections && typeof binding.session.projections.faceOf === "function"
          ? binding.session.projections.faceOf("workingDirectory")
          : undefined;
        const val = face && typeof face.getSnapshot === "function" ? face.getSnapshot() : undefined;
        if (typeof val === "string" && val.trim() !== "") return val.trim();
      } catch {}
      return "";
    }

    function isSubagentSession(sessions, sessionId) {
      try {
        return Boolean(sessions && typeof sessions.subagentAddress === "function" && sessions.subagentAddress(sessionId) !== undefined);
      } catch {
        return false;
      }
    }

    function scoreCommandNameMatch(name, query) {
      const target = String(name || "").toLowerCase();
      const q = String(query || "").trim().toLowerCase();
      if (q === "") return 0;
      if (target === q) return 0;
      if (target.startsWith(q)) return 1;
      const segs = target.split(/[-_:./]+/);
      for (let i = 1; i < segs.length; i++) {
        if (segs[i].startsWith(q)) return 2;
      }
      if (target.indexOf(q) >= 0) return 3;
      let qi = 0;
      for (let i = 0; i < target.length && qi < q.length; i++) {
        if (target[i] === q[qi]) qi += 1;
      }
      return qi === q.length ? 4 : -1;
    }

    function filterAcpCommands(commands, query, position) {
      const list = Array.isArray(commands) ? commands : [];
      const pos = position === "inline" ? "inline" : "leading";
      const visible = [];
      for (let i = 0; i < list.length; i++) {
        const cmd = list[i];
        if (!cmd || typeof cmd.name !== "string" || cmd.name.trim() === "") continue;
        const hasHint = Boolean(cmd.input && typeof cmd.input.hint === "string" && cmd.input.hint.trim() !== "");
        if (pos === "inline" && hasHint && cmd.kind !== "skill") continue;
        visible.push(cmd);
      }
      const q = typeof query === "string" ? query.trim() : "";
      if (q === "") return visible;
      const ranked = [];
      for (let i = 0; i < visible.length; i++) {
        const score = scoreCommandNameMatch(visible[i].name, q);
        if (score >= 0) ranked.push({ cmd: visible[i], score, idx: i });
      }
      ranked.sort((a, b) => (a.score - b.score) || (a.idx - b.idx));
      return ranked.map((r) => r.cmd);
    }

    function formatAcpCommandCandidates(commands, agentName, query, position) {
      const filtered = filterAcpCommands(commands, query, position);
      if (filtered.length === 0) return [];
      const labelName = (typeof agentName === "string" && agentName.trim() !== "") ? agentName.trim() : "ACP";
      const hasSkill = filtered.some((c) => c.kind === "skill");
      const hasCommand = filtered.some((c) => c.kind !== "skill");
      const q = typeof query === "string" ? query.trim() : "";
      const splitSections = hasSkill && hasCommand && q === "";
      const ordered = splitSections
        ? filtered.filter((c) => c.kind !== "skill").concat(filtered.filter((c) => c.kind === "skill"))
        : filtered;

      const allTitle = tr("acpCommandsAllSection", { name: labelName });
      const cmdTitle = tr("acpCommandsSection", { name: labelName });
      const skillTitle = tr("acpSkillsSection", { name: labelName });

      return ordered.map((cmd) => {
        const hint = cmd.input && typeof cmd.input.hint === "string" ? cmd.input.hint.trim() : "";
        const desc = typeof cmd.description === "string" && cmd.description.trim() !== ""
          ? cmd.description.trim()
          : hint;
        const section = splitSections
          ? (cmd.kind === "skill" ? skillTitle : cmdTitle)
          : (hasSkill && !hasCommand ? skillTitle : allTitle);
        const row = { name: cmd.name, section };
        if (desc !== "") row.description = desc;
        return row;
      });
    }

    function sameNameList(a, b) {
      if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
      for (let i = 0; i < a.length; i++) {
        if (a[i] !== b[i]) return false;
      }
      return true;
    }

    function bindAcpSlashCommands(ctx) {
      const inputTriggers = serviceOf(ctx, "inputTriggers");
      const sessions = serviceOf(ctx, "sessions");
      if (!inputTriggers || typeof inputTriggers.registerSource !== "function" || !sessions) return undefined;

      const entries = new Map(); // sessionId -> { preset, cwd, promise, settled, fetchedAt, abort }
      const lexiconListeners = new Map(); // sessionId -> Set<fn>
      const presetUnsubs = new Map(); // sessionId -> () => void
      const MAX_COMMAND_ENTRIES = 64;
      let disposed = false;

      const notifyLexicon = (sessionId) => {
        const set = lexiconListeners.get(sessionId);
        if (!set) return;
        for (const fn of Array.from(set)) {
          try { fn(); } catch {}
        }
      };

      const invalidateSession = (sessionId) => {
        const prev = entries.get(sessionId);
        if (prev) {
          entries.delete(sessionId);
          try { if (prev.abort) prev.abort.abort(); } catch {}
        }
        notifyLexicon(sessionId);
      };

      const evictIdleEntries = () => {
        if (entries.size <= MAX_COMMAND_ENTRIES) return;
        for (const [sid, entry] of Array.from(entries.entries())) {
          if (entries.size <= MAX_COMMAND_ENTRIES) break;
          if (!entry.settled) continue;
          const listeners = lexiconListeners.get(sid);
          if (listeners && listeners.size > 0) continue;
          entries.delete(sid);
          try { if (entry.abort) entry.abort.abort(); } catch {}
          const stopPreset = presetUnsubs.get(sid);
          if (typeof stopPreset === "function") {
            try { stopPreset(); } catch {}
            presetUnsubs.delete(sid);
          }
        }
      };

      const clearAll = () => {
        for (const sid of Array.from(entries.keys())) invalidateSession(sid);
      };

      const watchSessionPreset = (sessionId) => {
        if (presetUnsubs.has(sessionId)) return;
        const stop = subscribeSessionPreset(sessions, sessionId, () => {
          const prev = entries.get(sessionId);
          const nextPreset = presetOfSession(sessions, sessionId);
          if (!prev || prev.preset !== nextPreset) {
            invalidateSession(sessionId);
            if (!isAcpProviderId(nextPreset)) {
              const listeners = lexiconListeners.get(sessionId);
              if (!listeners || listeners.size === 0) {
                const stopSelf = presetUnsubs.get(sessionId);
                if (typeof stopSelf === "function") {
                  try { stopSelf(); } catch {}
                  presetUnsubs.delete(sessionId);
                }
              }
            }
          }
        });
        if (typeof stop === "function") presetUnsubs.set(sessionId, stop);
      };

      const fetchCommands = (sessionId, { refresh = false } = {}) => {
        if (disposed || typeof fetch !== "function" || isSubagentSession(sessions, sessionId)) {
          return Promise.resolve({ commands: [], agentName: "" });
        }
        const preset = presetOfSession(sessions, sessionId);
        if (!isAcpProviderId(preset)) {
          return Promise.resolve({ commands: [], agentName: "" });
        }
        watchSessionPreset(sessionId);
        const cwd = cwdOfSession(sessions, sessionId);
        const now = Date.now();
        const existing = entries.get(sessionId);
        if (existing && existing.preset === preset && existing.cwd === cwd) {
          if (!existing.settled) return existing.promise;
          if (!refresh && now - existing.fetchedAt < COMMAND_CLIENT_CACHE_TTL_MS) {
            return existing.promise;
          }
        }
        if (existing && existing.abort) {
          try { existing.abort.abort(); } catch {}
        }

        const prevNames = existing && existing.settled && Array.isArray(existing.settled.commands)
          ? existing.settled.commands.map((c) => c.name)
          : null;
        const abort = typeof AbortController === "function" ? new AbortController() : null;
        const timeoutId = abort && typeof setTimeout === "function"
          ? setTimeout(() => { try { abort.abort(); } catch {} }, 15000)
          : 0;
        const params = "sessionId=" + encodeURIComponent(String(sessionId))
          + "&agentId=" + encodeURIComponent(preset)
          + (cwd !== "" ? "&cwd=" + encodeURIComponent(cwd) : "")
          + (refresh ? "&refresh=1" : "&noWait=1");

        const entry = {
          preset,
          cwd,
          promise: null,
          settled: existing && existing.preset === preset ? existing.settled : null,
          fetchedAt: 0,
          abort
        };

        const promise = fetchWithTimeout(COMMANDS_PATH + "?" + params, {
          headers: { Accept: "application/json" },
          cache: "no-store",
          ...(abort ? { signal: abort.signal } : {})
        }, 15000)
          .then((res) => (res && res.ok ? res.json().catch(() => null) : null))
          .then((payload) => {
            if (disposed || entries.get(sessionId) !== entry) {
              return { commands: [], agentName: acpAgentNames[preset] || preset };
            }
            const commands = payload && payload.ok === true && Array.isArray(payload.commands) ? payload.commands : [];
            const agentName = (payload && typeof payload.agentName === "string" && payload.agentName.trim() !== "")
              ? payload.agentName.trim()
              : (acpAgentNames[preset] || preset);
            const source = payload && typeof payload.source === "string" ? payload.source : "none";
            entry.settled = { commands, agentName, source };
            entry.fetchedAt = (source === "fallback" || source === "none")
              ? Date.now() - COMMAND_CLIENT_CACHE_TTL_MS + COMMAND_FALLBACK_RETRY_MS
              : Date.now();
            const nextNames = commands.map((c) => c.name);
            if (!sameNameList(prevNames || [], nextNames)) {
              notifyLexicon(sessionId);
            }
            return entry.settled;
          })
          .catch(() => {
            if (entries.get(sessionId) === entry) entries.delete(sessionId);
            return entry.settled || { commands: [], agentName: acpAgentNames[preset] || preset };
          })
          .finally(() => {
            if (timeoutId && typeof clearTimeout === "function") clearTimeout(timeoutId);
          });

        entry.promise = promise;
        entries.delete(sessionId);
        entries.set(sessionId, entry);
        evictIdleEntries();
        return promise;
      };

      const source = {
        trigger: "/",
        name: "acp-commands",
        order: 1,
        async candidates(session, req) {
          if (!session || typeof session.sessionId !== "string" || session.sessionId === "") return [];
          const result = await fetchCommands(session.sessionId, { refresh: false });
          if (req && req.signal && req.signal.aborted) return [];
          return formatAcpCommandCandidates(
            result.commands,
            result.agentName,
            req && req.query,
            req && req.position
          );
        },
        warm() {
          // Commands are fetched lazily on first `/` query to avoid spawning an ACP
          // probe process before the session's first prompt.
        },
        lexicon(session) {
          if (!session || typeof session.sessionId !== "string") return undefined;
          const entry = entries.get(session.sessionId);
          if (!entry || !entry.settled || !Array.isArray(entry.settled.commands)) return undefined;
          const preset = presetOfSession(sessions, session.sessionId);
          if (!isAcpProviderId(preset) || entry.preset !== preset) return undefined;
          return entry.settled.commands.map((c) => c.name);
        },
        subscribeLexicon(session, listener) {
          if (!session || typeof session.sessionId !== "string" || typeof listener !== "function") return () => {};
          const sid = session.sessionId;
          watchSessionPreset(sid);
          let set = lexiconListeners.get(sid);
          if (!set) {
            set = new Set();
            lexiconListeners.set(sid, set);
          }
          set.add(listener);
          return () => {
            set.delete(listener);
            if (set.size === 0) {
              lexiconListeners.delete(sid);
              const stopPreset = presetUnsubs.get(sid);
              if (typeof stopPreset === "function") {
                try { stopPreset(); } catch {}
                presetUnsubs.delete(sid);
              }
            }
          };
        },
        onPick(pick) {
          const name = pick && pick.candidate && typeof pick.candidate.name === "string"
            ? pick.candidate.name.trim()
            : "";
          if (name === "") return undefined;
          return { text: "/" + name + " " };
        }
      };

      const unregister = inputTriggers.registerSource(source);
      const onAgents = () => clearAll();
      agentListListeners.add(onAgents);

      let offPresetSelected;
      const remote = serviceOf(ctx, "remote");
      if (remote && typeof remote.$on === "function") {
        try {
          offPresetSelected = remote.$on("agent-preset/selected", (sid) => {
            if (typeof sid === "string" && sid !== "") invalidateSession(sid);
          });
        } catch {}
      }

      let offConnReset;
      if (ctx && typeof ctx.on === "function") {
        try { offConnReset = ctx.on("connection/reset", clearAll); } catch {}
      }

      return () => {
        disposed = true;
        agentListListeners.delete(onAgents);
        try { if (typeof offPresetSelected === "function") offPresetSelected(); } catch {}
        try { if (typeof offConnReset === "function") offConnReset(); } catch {}
        for (const stop of presetUnsubs.values()) {
          try { if (typeof stop === "function") stop(); } catch {}
        }
        presetUnsubs.clear();
        clearAll();
        lexiconListeners.clear();
        try { if (typeof unregister === "function") unregister(); } catch {}
      };
    }

    function bindScopedModelDirectories(ctx) {
      const models = ctx && (ctx.modelDirectories || (typeof ctx.get === "function" ? ctx.get("modelDirectories") : undefined));
      const sessions = ctx && (ctx.sessions || (typeof ctx.get === "function" ? ctx.get("sessions") : undefined));
      if (!models || typeof models.directoryFor !== "function") return undefined;
      if (models.__dshAcpCatalogScoped) return undefined;

      const scopeOf = (preset) => isAcpProviderId(preset) ? { type: "acp", provider: acpProviders[preset] } : { type: "standard" };
      const filterState = (state, sessionId) => {
        const scope = scopeOf(presetOfSession(sessions, sessionId));
        const groups = state && Array.isArray(state.groups) ? state.groups : [];
        const failures = state && Array.isArray(state.failures) ? state.failures : [];
        const nextGroups = scope.type === "acp"
          ? groups.filter((g) => g && g.id === scope.provider)
          : groups.filter((g) => g && !isAcpModelProvider(g.id));
        const nextFailures = scope.type === "acp"
          ? failures.filter((f) => f && f.id === scope.provider)
          : failures.filter((f) => f && !isAcpModelProvider(f.id));
        const current = state && state.current !== undefined ? state.current : null;
        const hasScopedData = nextGroups.length > 0 || nextFailures.length > 0;
        const nextStatus = state && state.status === "loading" && hasScopedData ? "ready" : (state && state.status);
        const routable = !state || nextStatus !== "ready"
          ? (state && state.routable !== undefined ? state.routable : null)
          : Boolean(current && nextGroups.some((g) => g.id === current.provider && Array.isArray(g.models) && g.models.some((m) => m && m.id === current.model)));
        return Object.assign({}, state, {
          groups: nextGroups,
          failures: nextFailures,
          ...(nextStatus !== undefined ? { status: nextStatus } : {}),
          routable
        });
      };

      const hadOwnDirectoryFor = Object.prototype.hasOwnProperty.call(models, "directoryFor");
      const rawDirectoryFor = hadOwnDirectoryFor ? models.directoryFor : undefined;
      const original = models.directoryFor.bind(models);
      const wrappedByDirectory = new WeakMap();
      models.directoryFor = (sessionId) => {
        const directory = original(sessionId);
        if (!directory || directory.__dshAcpCatalogScoped) return directory;
        const existing = wrappedByDirectory.get(directory);
        if (existing) return existing;

        const store = directory.store;
        let cachedSource;
        let cachedPreset;
        let cachedProviders;
        let cachedState;
        const getSnapshot = () => {
          const source = store.getSnapshot();
          const preset = presetOfSession(sessions, sessionId);
          if (cachedState !== undefined && cachedSource === source && Object.is(cachedPreset, preset) && cachedProviders === acpProviders) {
            return cachedState;
          }
          cachedSource = source;
          cachedPreset = preset;
          cachedProviders = acpProviders;
          cachedState = filterState(source, sessionId);
          return cachedState;
        };

        const filteredStore = forwardingProxy(store, {
          getSnapshot,
          subscribe(listener) {
            if (typeof listener !== "function") return () => {};
            let unsub = () => {};
            if (store && typeof store.subscribe === "function") {
              const stop = store.subscribe(listener);
              if (typeof stop === "function") unsub = stop;
            }
            const unsubPreset = subscribeSessionPreset(sessions, sessionId, listener);
            const onAgents = () => listener();
            agentListListeners.add(onAgents);
            return () => {
              try { unsub(); } catch {}
              try { unsubPreset(); } catch {}
              agentListListeners.delete(onAgents);
            };
          }
        });

        const wrapped = forwardingProxy(directory, {
          __dshAcpCatalogScoped: true,
          get store() { return filteredStore; },
          load: async () => filterState(await directory.load(), sessionId),
          select: async (selection) => {
            const scope = scopeOf(presetOfSession(sessions, sessionId));
            const provider = selection && typeof selection.provider === "string" ? selection.provider : "";
            const allowed = scope.type === "acp" ? provider === scope.provider : !isAcpModelProvider(provider);
            if (!allowed) {
              return { ok: false, error: { code: "session/model-unavailable", message: "This model is not available for the current agent preset." } };
            }
            return directory.select(selection);
          }
        });
        wrappedByDirectory.set(directory, wrapped);
        return wrapped;
      };
      models.__dshAcpCatalogScoped = true;
      return () => {
        try {
          if (hadOwnDirectoryFor) models.directoryFor = rawDirectoryFor;
          else delete models.directoryFor;
        } catch {}
        try { delete models.__dshAcpCatalogScoped; } catch {}
      };
    }

    function serviceOf(ctx, key) {
      if (!ctx || typeof ctx !== "object") return undefined;
      if (typeof ctx.get === "function") {
        try { const got = ctx.get(key); if (got !== undefined) return got; } catch {}
      }
      try { return ctx[key]; } catch { return undefined; }
    }

    function hasDotDotSegment(path) {
      return String(path || "").split("/").some((seg) => seg === "..");
    }

    function normalizeSlashPath(path) {
      const raw = String(path || "").replace(/\\/g, "/");
      const driveMatch = /^([A-Za-z]:)(\/.*)?$/.exec(raw);
      const prefix = driveMatch ? driveMatch[1] + "/" : (raw.startsWith("/") ? "/" : "");
      const body = driveMatch ? (driveMatch[2] || "") : (raw.startsWith("/") ? raw.slice(1) : raw);
      const parts = body.split("/");
      const out = [];
      for (let i = 0; i < parts.length; i++) {
        const seg = parts[i];
        if (seg === "" || seg === ".") continue;
        if (seg === "..") {
          if (out.length > 0 && out[out.length - 1] !== "..") out.pop();
          else if (prefix === "") out.push("..");
          continue;
        }
        out.push(seg);
      }
      return prefix + out.join("/");
    }

    function parseFileUri(href) {
      if (typeof href !== "string" || !/^file:\/\//i.test(href.trim())) return undefined;
      const trimmedHref = href.trim();
      let url;
      try { url = new URL(trimmedHref); } catch { return undefined; }
      if (url.protocol !== "file:") return undefined;
      const host = url.hostname;
      if (host !== "" && host.toLowerCase() !== "localhost") return undefined;
      const rawAfterScheme = trimmedHref.slice("file://".length).split(/[?#]/, 1)[0];
      const slashIdx = rawAfterScheme.indexOf("/");
      if (slashIdx !== -1) {
        let decodedRawPath;
        try { decodedRawPath = decodeURIComponent(rawAfterScheme.slice(slashIdx)); } catch { return undefined; }
        if (/[\u0000-\u001f\u007f\\]/.test(decodedRawPath) || hasDotDotSegment(decodedRawPath)) return undefined;
      }
      let pathname;
      try { pathname = decodeURIComponent(url.pathname); } catch { return undefined; }
      if (pathname === "" || /[\u0000-\u001f\u007f\\]/.test(pathname)) return undefined;
      if (hasDotDotSegment(pathname)) return undefined;

      let filePath = /^\/[A-Za-z]:(?:\/|$)/.test(pathname) ? pathname.slice(1) : pathname;

      let line;
      const hash = url.hash.startsWith("#") ? url.hash.slice(1) : "";
      if (hash === "") {
        const m = /:(\d+)(?::\d+|-(\d+))?$/.exec(filePath);
        if (m) {
          const stripped = filePath.slice(0, -m[0].length);
          if (stripped !== "") {
            filePath = stripped;
            const start = Number(m[1]);
            if (Number.isSafeInteger(start) && start >= 1) line = start;
          }
        }
      } else {
        const m = /^L?(\d+)(?:C\d+)?(?:-L?(\d+)(?:C\d+)?)?$/i.exec(hash);
        if (m) {
          const start = Number(m[1]);
          if (Number.isSafeInteger(start) && start >= 1) line = start;
        }
      }
      if (hasDotDotSegment(filePath)) return undefined;
      return line === undefined ? { path: filePath } : { path: filePath, line };
    }

    function encodePath(path) {
      return path.split("/").map((seg) => encodeURIComponent(seg).replace(/%3A/gi, ":")).join("/");
    }

    function fileAddressFor(sessionId, cwd, filePath, hostId) {
      const normalized = normalizeSlashPath(filePath);
      if (hasDotDotSegment(normalized)) return undefined;
      if (typeof sessionId !== "string" || sessionId === "") {
        return "dsh-resource://file/absolute/" + encodePath(normalized.replace(/^\/+/, ""));
      }
      const isAbs = normalized.startsWith("/") || /^[A-Za-z]:\//.test(normalized) || normalized.startsWith("//");
      const encSid = encodeURIComponent(sessionId).replace(/%3A/gi, ":");
      let target = normalized;
      if (!isAbs) {
        const clean = normalized.replace(/^(?:\.\/)+/, "");
        const root = typeof cwd === "string" && cwd.trim() !== ""
          ? normalizeSlashPath(cwd).replace(/\/+$/, "")
          : "";
        target = root !== "" ? (clean !== "" ? root + "/" + clean : root) : clean;
      }
      const query = typeof hostId === "string" && hostId !== "" ? "?host=" + encodeURIComponent(hostId) : "";
      return "dsh-resource://file/session/" + encSid + "/" + encodePath(target) + query;
    }

    function sessionHostOf(sessions, sessionId) {
      if (!sessions || typeof sessions.get !== "function" || typeof sessionId !== "string" || sessionId === "") return undefined;
      try {
        const live = sessions.get(sessionId);
        const face = live && live.projections && typeof live.projections.faceOf === "function"
          ? live.projections.faceOf("workingDirectoryHost")
          : undefined;
        const host = face && typeof face.getSnapshot === "function" ? face.getSnapshot() : undefined;
        if (host && typeof host === "object" && typeof host.id === "string" && host.id !== "") {
          return { id: host.id, cwd: typeof host.cwd === "string" ? host.cwd : undefined };
        }
      } catch {}
      return undefined;
    }

    function activeSessionOf(ctx, sidebarRight) {
      let sessionId;
      try {
        const val = sidebarRight && sidebarRight.mounted && typeof sidebarRight.mounted.getSnapshot === "function"
          ? sidebarRight.mounted.getSnapshot() : undefined;
        if (typeof val === "string" && val !== "") sessionId = val;
      } catch {}
      if (sessionId === undefined) {
        try {
          const ui = serviceOf(ctx, "uiSession");
          const key = ui && ui.adapter && ui.adapter.current && typeof ui.adapter.current.getSnapshot === "function"
            ? ui.adapter.current.getSnapshot()?.key : undefined;
          if (typeof key === "string" && key !== "") sessionId = key;
        } catch {}
      }
      const sessions = serviceOf(ctx, "sessions");
      let snap;
      try { snap = sessions && sessions.list && typeof sessions.list.getSnapshot === "function" ? sessions.list.getSnapshot() : undefined; } catch {}
      const entry = sessionId !== undefined && snap && snap.byId ? snap.byId[sessionId] : undefined;
      const host = sessionHostOf(sessions, sessionId);
      const cwd = (host && host.cwd) || (entry && typeof entry.cwd === "string" ? entry.cwd : undefined);
      return { id: sessionId, cwd, hostId: host ? host.id : undefined };
    }

    function bindFileLinkClicks(ctx, doc) {
      const targetDoc = doc !== undefined ? doc : (typeof document !== "undefined" ? document : undefined);
      if (!targetDoc || typeof targetDoc.addEventListener !== "function") return undefined;
      const onClick = (event) => {
        if (!event || event.defaultPrevented || event.button !== 0 || event.altKey || event.shiftKey) return;
        const target = event.target;
        const anchor = target && typeof target.closest === "function" ? target.closest("a[href]") : undefined;
        if (!anchor) return;
        const href = typeof anchor.getAttribute === "function" ? anchor.getAttribute("href") : anchor.href;
        const parsed = parseFileUri(href);
        if (!parsed) return;
        const sidebarRight = serviceOf(ctx, "sidebarRight");
        if (!sidebarRight || typeof sidebarRight.openResource !== "function") return;
        const session = activeSessionOf(ctx, sidebarRight);
        const address = fileAddressFor(session.id, session.cwd, parsed.path, session.hostId);
        if (!address) return;
        try {
          if (parsed.line === undefined) sidebarRight.openResource(address);
          else sidebarRight.openResource(address, { params: { line: parsed.line } });
          if (typeof event.preventDefault === "function") event.preventDefault();
        } catch (err) {
          console.error("dsh-acp-client: failed to open local file link", err);
        }
      };
      targetDoc.addEventListener("click", onClick, false);
      return () => { try { targetDoc.removeEventListener("click", onClick, false); } catch {} };
    }

    function GaugeIcon() {
      return React.createElement(
        "svg",
        { viewBox: "0 0 16 16", fill: "none", "aria-hidden": "true" },
        React.createElement("path", {
          d: "M2.5 11.5A6 6 0 1 1 13.5 11.5",
          stroke: "currentColor",
          strokeWidth: "1.4",
          strokeLinecap: "round"
        }),
        React.createElement("path", {
          d: "M8 9.2L10.9 5.9",
          stroke: "currentColor",
          strokeWidth: "1.4",
          strokeLinecap: "round"
        }),
        React.createElement("circle", { cx: "8", cy: "9.5", r: "1", fill: "currentColor" })
      );
    }

    function UpdateArrowIcon(props) {
      const size = (props && props.size) || 14;
      return React.createElement(
        "svg",
        { viewBox: "0 0 16 16", width: size, height: size, fill: "none", "aria-hidden": "true" },
        React.createElement("path", {
          d: "M8 12.5V3.5M8 3.5L4.5 7M8 3.5L11.5 7",
          stroke: "currentColor",
          strokeWidth: "1.5",
          strokeLinecap: "round",
          strokeLinejoin: "round"
        }),
        React.createElement("path", {
          d: "M3 13.5H13",
          stroke: "currentColor",
          strokeWidth: "1.5",
          strokeLinecap: "round"
        })
      );
    }

    function AcpLiveStatsPill(props) {
      useLang();
      const sessionId = props && props.sessionId;
      const useProjection = props && props.useProjection;
      const useSession = props && props.useSession;

      const preset = typeof useProjection === "function" ? useProjection("agentPreset") : undefined;
      const sessionStats = typeof useProjection === "function" ? useProjection("sessionStats") : undefined;
      const contextPressure = typeof useProjection === "function" ? useProjection("contextPressure") : undefined;
      const workingDirectory = typeof useProjection === "function" ? useProjection("workingDirectory") : undefined;
      const running = typeof useSession === "function" ? Boolean(useSession((s) => Boolean(s && s.running))) : false;
      const prewarmCwd = typeof workingDirectory === "string" ? workingDirectory.trim() : "";

      const gate = shouldShowLiveStats(preset, sessionStats, contextPressure);
      const activeNeed = Boolean(sessionId && (gate.showSpeed || gate.showContext));

      React.useEffect(() => {
        if (!sessionId || !isAcpProviderId(preset) || typeof document === "undefined" || typeof document.addEventListener !== "function") {
          return undefined;
        }
        const maybeTrigger = (target) => {
          if (!target || typeof target.closest !== "function") return;
          if (!target.closest("[data-composer-dock]")) return;
          if (!target.closest("textarea, [contenteditable=\"true\"], [role=\"textbox\"]")) return;
          requestClientPrewarm(sessionId, preset, prewarmCwd);
        };
        const onFocusIn = (ev) => maybeTrigger(ev && ev.target);
        maybeTrigger(document.activeElement);
        document.addEventListener("focusin", onFocusIn, true);
        return () => {
          try { document.removeEventListener("focusin", onFocusIn, true); } catch {}
        };
      }, [sessionId, preset, prewarmCwd]);

      const [stats, setStats] = React.useState(null);
      const prevSessionRef = React.useRef(sessionId);
      const rootRef = React.useRef(null);
      const isRollup = isRollupUsagePreset(preset);
      const rawRollupSessionTps = isRollup ? computeRollupSessionTps(sessionStats) : null;
      const liveTps = stats && typeof stats.tps === "number" && Number.isFinite(stats.tps) && stats.tps > 0
        ? stats.tps
        : null;
      const liveRunningTps = stats && stats.running === true ? liveTps : null;
      const displayTps = selectAcpDisplayTps({
        isRollup,
        running,
        sessionTps: rawRollupSessionTps,
        liveTps,
        liveRunningTps
      });
      const showTpsPill = Boolean(activeNeed && gate.showSpeed && displayTps !== null);
      const showCtxPill = Boolean(activeNeed && stats && gate.showContext && typeof stats.contextPercent === "number" && Number.isFinite(stats.contextPercent));
      const inlineTpsText = isRollup && showTpsPill ? ("~" + formatTps(displayTps) + " tok/s") : "";

      React.useEffect(() => {
        if (prevSessionRef.current !== sessionId) {
          prevSessionRef.current = sessionId;
          setStats(null);
        }
        if (!activeNeed || typeof fetch !== "function") {
          setStats(null);
          return undefined;
        }
        let alive = true;
        let timer = 0;
        let pollSeq = 0;
        let pollAbort = null;

        const abortPoll = () => {
          if (pollAbort) {
            try { pollAbort.abort(); } catch {}
            pollAbort = null;
          }
        };

        const poll = () => {
          if (!alive) return;
          if (typeof document !== "undefined" && document.visibilityState === "hidden") return;
          abortPoll();
          const seq = ++pollSeq;
          const controller = typeof AbortController === "function" ? new AbortController() : null;
          pollAbort = controller;
          const init = {
            headers: { Accept: "application/json" },
            cache: "no-store",
            ...(controller ? { signal: controller.signal } : {})
          };
          const timeoutTimer = controller && typeof setTimeout === "function"
            ? setTimeout(() => { try { controller.abort(); } catch {} }, 5000)
            : 0;
          fetchWithTimeout(LIVE_STATS_PATH + "?sessionId=" + encodeURIComponent(String(sessionId)), init, 5000)
            .then((res) => (res && res.ok ? res.json() : null))
            .then((payload) => {
              if (!alive || seq !== pollSeq || !payload || payload.ok !== true) return;
              setStats(payload.stats || null);
            })
            .catch(() => {})
            .finally(() => {
              if (timeoutTimer) clearTimeout(timeoutTimer);
              if (pollAbort === controller) pollAbort = null;
            });
        };

        const stopTimer = () => {
          if (timer) {
            clearInterval(timer);
            timer = 0;
          }
        };
        const startTimer = () => {
          stopTimer();
          if (!alive || !running || typeof setInterval !== "function") return;
          if (typeof document !== "undefined" && document.visibilityState === "hidden") return;
          timer = setInterval(poll, LIVE_POLL_MS);
        };
        const onVisible = () => {
          if (!alive) return;
          if (typeof document !== "undefined" && document.visibilityState === "hidden") {
            stopTimer();
            abortPoll();
            return;
          }
          poll();
          startTimer();
        };

        poll();
        startTimer();
        if (typeof document !== "undefined" && typeof document.addEventListener === "function") {
          document.addEventListener("visibilitychange", onVisible);
        }
        return () => {
          alive = false;
          stopTimer();
          abortPoll();
          if (typeof document !== "undefined" && typeof document.removeEventListener === "function") {
            document.removeEventListener("visibilitychange", onVisible);
          }
        };
      }, [activeNeed, sessionId, running]);

      const inlineTpsTextRef = React.useRef(inlineTpsText);
      inlineTpsTextRef.current = inlineTpsText;
      const applyTpsPatchRef = React.useRef(null);

      React.useEffect(() => {
        const root = rootRef.current;
        if (!root || !activeNeed || !isRollup || typeof document === "undefined" || typeof document.createTreeWalker !== "function") {
          if (root) root.removeAttribute("data-acp-tps-inlined");
          return undefined;
        }
        const dock = typeof root.closest === "function" ? root.closest("[data-composer-dock]") : null;
        if (!dock) {
          root.removeAttribute("data-acp-tps-inlined");
          return undefined;
        }
        let targetNode = null;
        let savedOriginal = "";
        let appliedText = "";
        let targetButton = null;
        let savedAriaLabel = "";
        let appliedAriaLabel = "";
        let targetDialogNode = null;
        let savedDialogOriginal = "";
        let appliedDialogText = "";
        let dockObserver = null;
        let bodyObserver = null;
        let patching = false;
        const curText = () => inlineTpsTextRef.current || "";

        const findTpsTextNode = (container) => {
          if (!container) return null;
          const walker = document.createTreeWalker(container, 4 /* NodeFilter.SHOW_TEXT */);
          let last = null;
          let cur;
          while ((cur = walker.nextNode())) {
            if (typeof cur.nodeValue === "string" && /tok\/s/i.test(cur.nodeValue)) {
              last = cur;
            }
          }
          return last;
        };

        const restoreTargetNode = () => {
          if (targetNode && savedOriginal && appliedText !== "" && targetNode.nodeValue === appliedText) {
            try { targetNode.nodeValue = savedOriginal; } catch {}
          }
          targetNode = null;
          savedOriginal = "";
          appliedText = "";
        };

        const restoreDialogNode = () => {
          if (targetDialogNode && savedDialogOriginal && appliedDialogText !== "" && targetDialogNode.nodeValue === appliedDialogText) {
            try { targetDialogNode.nodeValue = savedDialogOriginal; } catch {}
          }
          targetDialogNode = null;
          savedDialogOriginal = "";
          appliedDialogText = "";
        };

        const restoreButtonAria = () => {
          if (targetButton && savedAriaLabel && appliedAriaLabel !== "" && targetButton.getAttribute("aria-label") === appliedAriaLabel) {
            try { targetButton.setAttribute("aria-label", savedAriaLabel); } catch {}
          }
          targetButton = null;
          savedAriaLabel = "";
          appliedAriaLabel = "";
        };

        const findOpenStatsDialog = (activity) => {
          if (!activity || typeof document.querySelectorAll !== "function") return null;
          const expanded = activity.querySelector("button[aria-expanded=\"true\"]");
          if (!expanded) return null;
          const lists = document.querySelectorAll("[data-session-stats-details]");
          if (!lists || lists.length === 0) return null;
          const anchorName = activity.style && typeof activity.style.anchorName === "string"
            ? activity.style.anchorName
            : "";
          if (anchorName) {
            for (let i = 0; i < lists.length; i++) {
              const panel = typeof lists[i].closest === "function" ? lists[i].closest("[role=\"dialog\"]") : null;
              if (panel && panel.style && panel.style.positionAnchor === anchorName) {
                return lists[i];
              }
            }
            return null;
          }
          return lists[lists.length - 1];
        };

        const applyPatch = () => {
          const text = curText();
          patching = true;
          try {
            if (!text) {
              restoreTargetNode();
              restoreButtonAria();
              restoreDialogNode();
              root.removeAttribute("data-acp-tps-inlined");
              return;
            }
            const activity = dock.querySelector("[data-composer-stat=\"activity\"]");
            if (!activity) {
              restoreTargetNode();
              restoreButtonAria();
              restoreDialogNode();
              root.removeAttribute("data-acp-tps-inlined");
              return;
            }
            const node = findTpsTextNode(activity);
            if (!node) {
              restoreTargetNode();
              restoreButtonAria();
              restoreDialogNode();
              root.removeAttribute("data-acp-tps-inlined");
              return;
            }
            if (node !== targetNode) {
              restoreTargetNode();
              targetNode = node;
              savedOriginal = node.nodeValue || "";
              appliedText = "";
            } else if (node.nodeValue !== text && node.nodeValue !== appliedText) {
              savedOriginal = node.nodeValue || "";
            }
            if (node.nodeValue !== text) {
              node.nodeValue = text;
              appliedText = text;
            }
            root.setAttribute("data-acp-tps-inlined", "true");

            const btn = activity.querySelector("button[aria-label]");
            if (!btn) {
              restoreButtonAria();
            } else {
              const curAria = btn.getAttribute("aria-label") || "";
              if (btn !== targetButton) {
                restoreButtonAria();
                targetButton = btn;
                savedAriaLabel = curAria;
                appliedAriaLabel = "";
              } else if (curAria !== appliedAriaLabel) {
                savedAriaLabel = curAria;
              }
              const nextAria = replaceTpsInText(savedAriaLabel, text);
              if (nextAria !== curAria) {
                btn.setAttribute("aria-label", nextAria);
                appliedAriaLabel = nextAria;
              }
            }

            const dialogList = findOpenStatsDialog(activity);
            const dialogNode = dialogList ? findTpsTextNode(dialogList) : null;
            if (!dialogNode) {
              restoreDialogNode();
            } else {
              if (dialogNode !== targetDialogNode) {
                restoreDialogNode();
                targetDialogNode = dialogNode;
                savedDialogOriginal = dialogNode.nodeValue || "";
                appliedDialogText = "";
              } else if (dialogNode.nodeValue !== text && dialogNode.nodeValue !== appliedDialogText) {
                savedDialogOriginal = dialogNode.nodeValue || "";
              }
              if (dialogNode.nodeValue !== text) {
                dialogNode.nodeValue = text;
                appliedDialogText = text;
              }
            }
          } finally {
            patching = false;
          }
        };

        applyTpsPatchRef.current = applyPatch;
        applyPatch();
        let disposed = false;
        let patchQueued = false;
        const schedulePatch = () => {
          if (disposed || patching || patchQueued) return;
          patchQueued = true;
          const run = () => {
            patchQueued = false;
            if (!disposed) applyPatch();
          };
          if (typeof queueMicrotask === "function") queueMicrotask(run);
          else Promise.resolve().then(run);
        };
        if (typeof MutationObserver === "function") {
          dockObserver = new MutationObserver(schedulePatch);
          dockObserver.observe(dock, {
            childList: true,
            subtree: true,
            characterData: true,
            attributes: true,
            attributeFilter: ["aria-expanded", "aria-label"]
          });
          if (document.body) {
            bodyObserver = new MutationObserver(schedulePatch);
            bodyObserver.observe(document.body, { childList: true });
          }
        }
        return () => {
          disposed = true;
          if (applyTpsPatchRef.current === applyPatch) applyTpsPatchRef.current = null;
          if (dockObserver) {
            try { dockObserver.disconnect(); } catch {}
          }
          if (bodyObserver) {
            try { bodyObserver.disconnect(); } catch {}
          }
          restoreTargetNode();
          restoreButtonAria();
          restoreDialogNode();
          root.removeAttribute("data-acp-tps-inlined");
        };
      }, [isRollup, activeNeed]);

      React.useEffect(() => {
        if (typeof applyTpsPatchRef.current === "function") {
          applyTpsPatchRef.current();
        }
      }, [inlineTpsText, isRollup, activeNeed]);

      if (!activeNeed || (!showTpsPill && !showCtxPill)) return null;

      const radius = 5.5;
      const circumference = 2 * Math.PI * radius;
      const pct = showCtxPill ? Math.max(0, Math.min(100, stats.contextPercent)) : 0;

      return React.createElement(
        "span",
        {
          ref: rootRef,
          className: "dsh-acp-pill-group",
          "data-acp-live-stats": "true",
          "data-acp-has-context": showCtxPill ? "true" : undefined
        },
        showTpsPill
          ? React.createElement(
              "span",
              {
                className: "dsh-acp-stat-pill",
                "data-acp-tps-pill": "true",
                title: isRollup ? tr("liveSpeedRollup") : tr("liveSpeedEst")
              },
              React.createElement(GaugeIcon, null),
              React.createElement("span", null, "~" + formatTps(displayTps) + " tok/s")
            )
          : null,
        showCtxPill
          ? React.createElement(
              "span",
              {
                className: "dsh-acp-stat-pill",
                title: tr("liveContextEst", {
                  used: formatCompactTokens(stats.contextUsed || 0),
                  size: formatCompactTokens(stats.contextSize || 0)
                })
              },
              React.createElement(
                "svg",
                { viewBox: "0 0 14 14", width: 14, height: 14, "aria-hidden": "true" },
                React.createElement("circle", { className: "dsh-acp-ring-track", cx: 7, cy: 7, r: radius }),
                React.createElement("circle", {
                  className: "dsh-acp-ring-fill",
                  cx: 7,
                  cy: 7,
                  r: radius,
                  strokeDasharray: (circumference * pct / 100) + " " + circumference,
                  transform: "rotate(-90 7 7)"
                })
              ),
              React.createElement("span", null, pct + "%")
            )
          : null
      );
    }

    function statusTagProps(item) {
      if (item.status === "update-available") return { cls: "dsh-acp-tag dsh-acp-tag-info", text: tr("updateAvailable") };
      if (item.status === "up-to-date") return { cls: "dsh-acp-tag dsh-acp-tag-ok", text: tr("upToDate") };
      if (item.status === "not-installed") return { cls: "dsh-acp-tag", text: tr("notInstalled") };
      if (item.status === "manual") return { cls: "dsh-acp-tag", text: tr("manualStatus") };
      if (item.status === "error") return { cls: "dsh-acp-tag dsh-acp-tag-error", text: tr("checkError") };
      return { cls: "dsh-acp-tag", text: tr("unchecked") };
    }

    function quotaCardStatusTag(id, data) {
      if (!data || typeof data !== "object" || typeof data.status !== "string" || data.status === "" || data.status === "quota-loading") {
        return null;
      }
      if (data.status === "ok") {
        if (data.usage && typeof data.usage === "object" && typeof data.usage.monthTokens === "number") {
          return { cls: "dsh-acp-tag dsh-acp-tag-ok", text: formatCompactTokens(data.usage.monthTokens) };
        }
        if (data.credits && typeof data.credits === "object" && typeof data.credits.total === "number") {
          return { cls: "dsh-acp-tag dsh-acp-tag-ok", text: formatQuotaCredits(data.credits.total) };
        }
        const primary = primaryQuotaWindow(data.windows, id);
        const pct = primary !== undefined ? formatQuotaPercent(primary.remainingPercent) : "";
        return { cls: "dsh-acp-tag dsh-acp-tag-ok", text: pct || tr("quotaSignedIn") };
      }
      if (data.status === "signed-out") return { cls: "dsh-acp-tag", text: tr("quotaSignedOut") };
      if (data.status === "no-key") return { cls: "dsh-acp-tag", text: tr("quotaNoKey") };
      if (data.status === "error") return { cls: "dsh-acp-tag dsh-acp-tag-error", text: tr("quotaUnavailable") };
      return null;
    }

    function partitionUpdateAgentItems(agentItems, quotaStoreMap, getVis) {
      const list = Array.isArray(agentItems) ? agentItems.filter(Boolean) : [];
      const isInstalled = (item) => item.installed !== false && item.status !== "not-installed";
      const isQuotaActive = (agentId) => {
        if (typeof agentId !== "string" || QUOTA_AGENT_IDS.indexOf(agentId) === -1) return false;
        if (typeof getVis === "function" && getVis(agentId) !== "auto") return true;
        const data = quotaStoreMap && quotaStoreMap[agentId];
        return Boolean(data && (data.status === "ok" || data.status === "error"));
      };
      const activeAgentIds = new Set();
      for (const item of list) {
        if (isInstalled(item) || item.updateAvailable === true || item.status === "error" || isQuotaActive(item.agentId)) {
          if (typeof item.agentId === "string" && item.agentId !== "") activeAgentIds.add(item.agentId);
        }
      }
      const primary = [];
      const secondary = [];
      for (const item of list) {
        if (
          isInstalled(item)
          || item.updateAvailable === true
          || item.status === "error"
          || (typeof item.agentId === "string" && activeAgentIds.has(item.agentId))
        ) {
          primary.push(item);
        } else {
          secondary.push(item);
        }
      }
      return { primary, secondary };
    }

    function AcpUpdatesPanel(props) {
      useLang();
      const state = useUpdatesStore();
      const enabledQuotaIds = useQuotaEnabledIds();
      useQuotaVisibility();
      useQuotaStatusRevision();
      const [showUninstalled, setShowUninstalled] = React.useState(false);
      const embeddedInPluginPage = Boolean(props && props.view === "page");

      React.useEffect(() => {
        if (state.status === "idle") {
          void fetchUpdates(false);
        }
      }, []);

      const busyAny = state.status === "loading" || state.updatingIds.size > 0;
      const refreshingAnyModels = state.refreshingModelIds.size > 0;
      const pluginItems = state.items.filter((i) => i && i.kind === "plugin");
      const agentItems = state.items.filter((i) => i && i.kind !== "plugin");
      const quotaIds = enabledQuotaIds.length > 0 ? enabledQuotaIds : QUOTA_AGENT_IDS;
      const quotaIdSet = new Set(quotaIds);
      const { primary: primaryAgentItems, secondary: secondaryAgentItems } = partitionUpdateAgentItems(
        agentItems,
        quotaStore,
        getQuotaVisibility
      );
      const hasCollapsible = primaryAgentItems.length > 0 && secondaryAgentItems.length > 0;
      const visibleAgentItems = showUninstalled || primaryAgentItems.length === 0 ? agentItems : primaryAgentItems;
      const coveredQuotaIds = new Set(
        agentItems
          .filter((i) => i && i.kind === "agent" && typeof i.agentId === "string" && i.agentId !== "")
          .map((i) => i.agentId)
      );
      const extraQuotaIds = quotaIds.filter((id) => !coveredQuotaIds.has(id));
      const hasCustomVisibility = quotaIds.some((id) => getQuotaVisibility(id) !== "auto");
      const allHidden = quotaIds.length > 0 && quotaIds.every((id) => getQuotaVisibility(id) === "hide");
      const modeOptions = [
        { mode: "auto", label: tr("quotaModeAuto") },
        { mode: "show", label: tr("quotaModeShow") },
        { mode: "hide", label: tr("quotaModeHide") }
      ];

      const renderQuotaSeg = (id) => {
        const currentMode = getQuotaVisibility(id);
        return React.createElement(
          "div",
          {
            className: "dsh-acp-seg",
            role: "group",
            title: tr("quotaCardControlTitle"),
            "aria-label": acpAgentNames[id] || id
          },
          modeOptions.map((opt) => {
            const active = currentMode === opt.mode;
            return React.createElement(
              "button",
              {
                key: opt.mode,
                type: "button",
                className: "dsh-acp-seg-btn",
                "data-active": active ? "true" : "false",
                "aria-pressed": active ? "true" : "false",
                onClick: () => { setQuotaVisibility(id, opt.mode); }
              },
              opt.label
            );
          })
        );
      };

      const renderQuotaFallbackRow = (id) => {
        const tag = quotaCardStatusTag(id, quotaStore[id]);
        return React.createElement(
          "div",
          { key: "quota-vis-" + id, className: "dsh-acp-row" },
          React.createElement(
            "div",
            { className: "dsh-acp-row-main" },
            React.createElement(
              "div",
              { className: "dsh-acp-row-head" },
              React.createElement(QuotaMark, { id }),
              React.createElement("span", { className: "dsh-acp-row-name" }, acpAgentNames[id] || id),
              tag ? React.createElement("span", { className: tag.cls }, tag.text) : null
            )
          ),
          React.createElement(
            "div",
            { className: "dsh-acp-row-actions" },
            renderQuotaSeg(id)
          )
        );
      };

      const renderRow = (item) => {
        const tag = statusTagProps(item);
        const updating = state.updatingIds.has(item.id);
        const rowResult = state.resultsById[item.id];
        const hasQuota = item.kind === "agent" && typeof item.agentId === "string" && quotaIdSet.has(item.agentId);
        const quotaData = hasQuota ? quotaStore[item.agentId] : undefined;
        const quotaTag = hasQuota && (item.installed !== false || (quotaData && (quotaData.status === "ok" || quotaData.status === "error")))
          ? quotaCardStatusTag(item.agentId, quotaData)
          : null;
        const canRefreshModels = item.kind === "agent" && typeof item.agentId === "string" && item.agentId !== "" && item.installed !== false;
        const refreshingModels = canRefreshModels && (state.refreshingModelIds.has(item.agentId) || state.refreshingModelIds.has("__all__"));
        const modelResult = canRefreshModels ? state.modelResultsByAgentId[item.agentId] : null;
        const verParts = [];
        if (item.currentVersion) verParts.push(tr("currentVer") + " " + item.currentVersion);
        if (item.latestVersion) verParts.push(tr("latestVer") + " " + item.latestVersion);
        if (item.packageManager) verParts.push(item.packageManager);
        if (item.localSha && item.remoteSha && item.localSha !== item.remoteSha) {
          verParts.push(item.localSha + " -> " + item.remoteSha);
        }
        const canClick = item.updateSupported && (item.updateAvailable || item.status === "manual");
        const btnLabel = updating
          ? tr("updating")
          : (item.status === "manual" ? tr("manualUpdate") : tr("oneClickUpdate"));

        return React.createElement(
          "div",
          { key: item.id, className: "dsh-acp-row" },
          React.createElement(
            "div",
            { className: "dsh-acp-row-main" },
            React.createElement(
              "div",
              { className: "dsh-acp-row-head" },
              hasQuota ? React.createElement(QuotaMark, { id: item.agentId }) : null,
              React.createElement("span", { className: "dsh-acp-row-name" }, item.name || item.id),
              React.createElement("span", { className: tag.cls }, tag.text),
              quotaTag ? React.createElement("span", { className: quotaTag.cls }, quotaTag.text) : null
            ),
            verParts.length > 0
              ? React.createElement("div", { className: "dsh-acp-row-sub" }, verParts.join(" · "))
              : null,
            item.note ? React.createElement("div", { className: "dsh-acp-row-note" }, item.note) : null,
            item.error ? React.createElement("div", { className: "dsh-acp-row-note", style: { color: "var(--dsw-alias-state-error-primary, #d93025)" } }, item.error) : null,
            rowResult && rowResult.message
              ? React.createElement("div", { className: "dsh-acp-row-note" }, rowResult.message)
              : null,
            modelResult && modelResult.message
              ? React.createElement(
                  "div",
                  {
                    className: "dsh-acp-row-note",
                    style: modelResult.ok ? { color: "#16a34a" } : { color: "var(--dsw-alias-state-error-primary, #d93025)" }
                  },
                  modelResult.message
                )
              : null,
            rowResult && !rowResult.ok && rowResult.output
              ? React.createElement("pre", { className: "dsh-acp-output" }, rowResult.output)
              : null
          ),
          (hasQuota || canRefreshModels || canClick)
            ? React.createElement(
                "div",
                { className: "dsh-acp-row-actions" },
                hasQuota ? renderQuotaSeg(item.agentId) : null,
                canRefreshModels
                  ? React.createElement(
                      "button",
                      {
                        type: "button",
                        className: "dsh-acp-btn dsh-acp-btn-sm",
                        disabled: updating || refreshingModels,
                        onClick: () => { void refreshAgentModels(item.agentId); }
                      },
                      refreshingModels ? tr("refreshingModels") : tr("refreshRowModels")
                    )
                  : null,
                canClick
                  ? React.createElement(
                      "button",
                      {
                        type: "button",
                        className: item.updateAvailable ? "dsh-acp-btn dsh-acp-btn-primary dsh-acp-btn-sm" : "dsh-acp-btn dsh-acp-btn-sm",
                        disabled: updating || refreshingModels,
                        onClick: () => { void applyTargetUpdate(item.id); }
                      },
                      btnLabel
                    )
                  : null
              )
            : null
        );
      };

      return React.createElement(
        "div",
        { className: "dsh-acp-updates-section" },
        React.createElement(
          "div",
          { className: "dsh-acp-updates-header" },
          React.createElement(
            "div",
            null,
            !embeddedInPluginPage ? React.createElement("h2", { className: "dsh-acp-updates-title" }, tr("updatesTitle")) : null,
            React.createElement("p", { className: "dsh-acp-updates-intro" }, tr("updatesIntro")),
            React.createElement("div", { className: "dsh-acp-updates-meta" }, tr("lastChecked") + formatCheckedTime(state.checkedAt))
          ),
          React.createElement(
            "div",
            { className: "dsh-acp-updates-actions" },
            React.createElement(
              "button",
              {
                type: "button",
                className: "dsh-acp-btn",
                disabled: busyAny || refreshingAnyModels,
                onClick: () => { void refreshAgentModels(true); }
              },
              refreshingAnyModels ? tr("refreshingModels") : tr("refreshAllModels")
            ),
            React.createElement(
              "button",
              {
                type: "button",
                className: "dsh-acp-btn",
                disabled: busyAny,
                onClick: () => { void fetchUpdates(true); }
              },
              state.status === "loading" ? tr("checking") : tr("checkNow")
            ),
            state.availableCount > 0
              ? React.createElement(
                  "button",
                  {
                    type: "button",
                    className: "dsh-acp-btn dsh-acp-btn-primary",
                    disabled: busyAny,
                    onClick: () => { void applyTargetUpdate(true); }
                  },
                  state.updatingIds.size > 0 ? tr("updating") : (tr("updateAll") + " (" + state.availableCount + ")")
                )
              : null
          )
        ),
        state.requiresRestart
          ? React.createElement("div", { className: "dsh-acp-banner dsh-acp-banner-warn" }, tr("restartHint"))
          : null,
        state.modelRefreshSummary
          ? React.createElement("div", { className: "dsh-acp-banner" }, state.modelRefreshSummary)
          : null,
        state.error
          ? React.createElement("div", { className: "dsh-acp-banner dsh-acp-banner-error" }, state.error)
          : null,
        pluginItems.length > 0
          ? React.createElement("div", { className: "dsh-acp-group-title" }, tr("pluginGroup"))
          : null,
        pluginItems.length > 0
          ? React.createElement("div", { className: "dsh-acp-card-list" }, pluginItems.map(renderRow))
          : null,
        (agentItems.length > 0 || extraQuotaIds.length > 0)
          ? React.createElement(
              "div",
              { className: "dsh-acp-group-head" },
              React.createElement("div", { className: "dsh-acp-group-title" }, tr("agentsGroup")),
              React.createElement(
                "div",
                { className: "dsh-acp-group-actions" },
                hasCollapsible
                  ? React.createElement(
                      "button",
                      {
                        type: "button",
                        className: "dsh-acp-btn dsh-acp-btn-sm",
                        onClick: () => { setShowUninstalled((v) => !v); }
                      },
                      showUninstalled
                        ? tr("hideUninstalledAgents")
                        : tr("showUninstalledAgents", { n: secondaryAgentItems.length })
                    )
                  : null,
                hasCustomVisibility
                  ? React.createElement(
                      "button",
                      {
                        type: "button",
                        className: "dsh-acp-btn dsh-acp-btn-sm",
                        onClick: () => { setAllQuotaVisibility("auto", quotaIds); }
                      },
                      tr("quotaResetAllAuto")
                    )
                  : null,
                !allHidden
                  ? React.createElement(
                      "button",
                      {
                        type: "button",
                        className: "dsh-acp-btn dsh-acp-btn-sm",
                        onClick: () => { setAllQuotaVisibility("hide", quotaIds); }
                      },
                      tr("quotaHideAll")
                    )
                  : null
              )
            )
          : null,
        (agentItems.length > 0 || extraQuotaIds.length > 0)
          ? React.createElement("div", { className: "dsh-acp-row-note" }, tr("quotaCardsIntro"))
          : null,
        (agentItems.length > 0 || extraQuotaIds.length > 0)
          ? React.createElement(
              "div",
              { className: "dsh-acp-card-list" },
              visibleAgentItems.map(renderRow),
              extraQuotaIds.map(renderQuotaFallbackRow)
            )
          : null
      );
    }

    function AcpUpdateHeaderChip() {
      useLang();
      const state = useUpdatesStore();
      const [open, setOpen] = React.useState(false);
      const [coords, setCoords] = React.useState({ top: 44, left: 12 });
      const btnRef = React.useRef(null);
      const panelRef = React.useRef(null);

      const updatable = state.items.filter((i) => i && i.updateAvailable === true);

      React.useEffect(() => {
        if (updatable.length === 0 && open && !state.requiresRestart) {
          setOpen(false);
        }
      }, [updatable.length, open, state.requiresRestart]);

      React.useEffect(() => {
        if (!open || typeof document === "undefined") return undefined;
        const onPointer = (e) => {
          const t = e && e.target;
          if (btnRef.current && btnRef.current.contains(t)) return;
          if (panelRef.current && panelRef.current.contains(t)) return;
          setOpen(false);
        };
        const onKey = (e) => {
          if (e && e.key === "Escape") setOpen(false);
        };
        document.addEventListener("mousedown", onPointer);
        document.addEventListener("keydown", onKey);
        return () => {
          document.removeEventListener("mousedown", onPointer);
          document.removeEventListener("keydown", onKey);
        };
      }, [open]);

      if (updatable.length === 0 && !state.requiresRestart) return null;

      const toggle = () => {
        if (!open && btnRef.current && typeof btnRef.current.getBoundingClientRect === "function") {
          const rect = btnRef.current.getBoundingClientRect();
          const width = 340;
          const vw = typeof window !== "undefined" ? window.innerWidth : 1024;
          const left = Math.max(12, Math.min(rect.right - width, vw - width - 12));
          const top = Math.max(12, rect.bottom + 6);
          setCoords({ top, left });
        }
        setOpen((v) => !v);
      };

      const popover = open
        ? React.createElement(
            "div",
            {
              ref: panelRef,
              className: "dsh-acp-popover",
              role: "dialog",
              "aria-label": tr("headerTitle"),
              style: { top: coords.top + "px", left: coords.left + "px" }
            },
            React.createElement(
              "div",
              { className: "dsh-acp-popover-head" },
              React.createElement("span", { className: "dsh-acp-popover-title" }, tr("headerTitle")),
              React.createElement(
                "button",
                {
                  type: "button",
                  className: "dsh-acp-btn dsh-acp-btn-sm",
                  disabled: state.status === "loading" || state.updatingIds.size > 0,
                  onClick: () => { void fetchUpdates(true); }
                },
                state.status === "loading" ? tr("checking") : tr("retryCheck")
              )
            ),
            state.requiresRestart
              ? React.createElement("div", { className: "dsh-acp-banner dsh-acp-banner-warn" }, tr("restartHint"))
              : null,
            state.error
              ? React.createElement("div", { className: "dsh-acp-banner dsh-acp-banner-error" }, state.error)
              : null,
            updatable.length > 0
              ? React.createElement(
                  "div",
                  { className: "dsh-acp-popover-list" },
                  updatable.map((item) => {
                    const updating = state.updatingIds.has(item.id);
                    return React.createElement(
                      "div",
                      { key: item.id, className: "dsh-acp-popover-item" },
                      React.createElement(
                        "div",
                        { className: "dsh-acp-row-main" },
                        React.createElement("span", { className: "dsh-acp-row-name" }, item.name || item.id),
                        React.createElement(
                          "span",
                          { className: "dsh-acp-row-sub" },
                          (item.currentVersion || "?") + " -> " + (item.latestVersion || "?")
                        )
                      ),
                      item.updateSupported
                        ? React.createElement(
                            "button",
                            {
                              type: "button",
                              className: "dsh-acp-btn dsh-acp-btn-primary dsh-acp-btn-sm",
                              disabled: updating,
                              onClick: () => { void applyTargetUpdate(item.id); }
                            },
                            updating ? tr("updating") : tr("oneClickUpdate")
                          )
                        : null
                    );
                  })
                )
              : React.createElement("div", { className: "dsh-acp-row-note" }, tr("allUpdatedMsg")),
            updatable.some((i) => i.updateSupported)
              ? React.createElement(
                  "div",
                  { className: "dsh-acp-popover-foot" },
                  React.createElement("span", { className: "dsh-acp-row-note" }, formatCheckedTime(state.checkedAt)),
                  React.createElement(
                    "button",
                    {
                      type: "button",
                      className: "dsh-acp-btn dsh-acp-btn-primary dsh-acp-btn-sm",
                      disabled: state.status === "loading" || state.updatingIds.size > 0,
                      onClick: () => { void applyTargetUpdate(true); }
                    },
                    state.updatingIds.size > 0 ? tr("updating") : tr("updateAll")
                  )
                )
              : null
          )
        : null;

      return React.createElement(
        "span",
        { className: "dsh-acp-header-wrap" },
        React.createElement(
          "button",
          {
            ref: btnRef,
            type: "button",
            className: "dsh-acp-header-chip",
            "aria-haspopup": "dialog",
            "aria-expanded": open ? "true" : "false",
            onClick: toggle
          },
          React.createElement(UpdateArrowIcon, { size: 12 }),
          React.createElement(
            "span",
            null,
            updatable.length > 0 ? (tr("headerBadge") + " · " + updatable.length) : tr("headerBadge")
          )
        ),
        popover && ReactDOM && typeof ReactDOM.createPortal === "function" && typeof document !== "undefined"
          ? ReactDOM.createPortal(popover, document.body)
          : popover
      );
    }

    const QUOTA_VISIBILITY_STORAGE_KEY = "dsh-acp-client:quota-visibility:v1";
    const quotaVisibility = {};
    let quotaVisibilityLoaded = false;
    const quotaVisibilityListeners = new Set();
    const quotaStatusListeners = new Set();
    let quotaVisibilityStorageBound = false;

    const quotaStore = {};
    const quotaStoreAt = {};
    const quotaStoreFetchedAt = {};
    const quotaEpoch = {};
    const quotaInflight = {};
    const quotaInflightForced = {};
    const quotaPendingForced = {};
    const quotaResetTriggered = {};
    const quotaResetTimers = {};
    const quotaDeferredResets = new Set();
    const quotaChipMounts = {};
    const quotaRefreshError = {};
    const quotaProviderListeners = {};
    const quotaPresetListeners = new Set();
    const quotaClockListeners = new Set();
    let quotaResetVisibilityBound = false;
    let quotaClockTimer = 0;
    let quotaEnabledIds = [];
    let quotaPresetLoaded = false;
    let quotaPresetInflight = null;

    function readQuotaVisibilityStorage() {
      const next = {};
      try {
        const storage = typeof window !== "undefined" ? window.localStorage : undefined;
        if (!storage || typeof storage.getItem !== "function") return next;
        const raw = storage.getItem(QUOTA_VISIBILITY_STORAGE_KEY);
        if (!raw) return next;
        const parsed = JSON.parse(raw);
        if (parsed && typeof parsed === "object") {
          for (const id of QUOTA_AGENT_IDS) {
            const val = parsed[id];
            if (val === "show" || val === "hide") next[id] = val;
          }
        }
      } catch {}
      return next;
    }

    function writeQuotaVisibilityStorage() {
      try {
        const storage = typeof window !== "undefined" ? window.localStorage : undefined;
        if (!storage || typeof storage.setItem !== "function") return;
        const out = {};
        for (const id of Object.keys(quotaVisibility)) {
          if (quotaVisibility[id] === "show" || quotaVisibility[id] === "hide") out[id] = quotaVisibility[id];
        }
        if (Object.keys(out).length === 0 && typeof storage.removeItem === "function") {
          storage.removeItem(QUOTA_VISIBILITY_STORAGE_KEY);
        } else {
          storage.setItem(QUOTA_VISIBILITY_STORAGE_KEY, JSON.stringify(out));
        }
      } catch {}
    }

    function ensureQuotaVisibilityLoaded() {
      if (quotaVisibilityLoaded) return;
      quotaVisibilityLoaded = true;
      const loaded = readQuotaVisibilityStorage();
      for (const id of Object.keys(quotaVisibility)) delete quotaVisibility[id];
      for (const id of Object.keys(loaded)) quotaVisibility[id] = loaded[id];
    }

    function notifyQuotaVisibility() {
      quotaVisibilityListeners.forEach((fn) => { try { fn(); } catch {} });
    }

    function onQuotaVisibilityStorage(event) {
      if (event && event.key !== null && event.key !== QUOTA_VISIBILITY_STORAGE_KEY) return;
      quotaVisibilityLoaded = false;
      ensureQuotaVisibilityLoaded();
      notifyQuotaVisibility();
    }

    function ensureQuotaVisibilityStorageWatch() {
      if (quotaVisibilityStorageBound) return;
      if (typeof window === "undefined" || typeof window.addEventListener !== "function") return;
      try {
        window.addEventListener("storage", onQuotaVisibilityStorage);
        quotaVisibilityStorageBound = true;
      } catch {}
    }

    function getQuotaVisibility(id) {
      ensureQuotaVisibilityLoaded();
      const val = quotaVisibility[id];
      return val === "show" || val === "hide" ? val : "auto";
    }

    function setQuotaVisibility(id, mode) {
      if (QUOTA_AGENT_IDS.indexOf(id) === -1) return;
      ensureQuotaVisibilityLoaded();
      const normalized = mode === "show" || mode === "hide" ? mode : "auto";
      const prev = quotaVisibility[id] || "auto";
      if (prev === normalized) return;
      if (normalized === "auto") delete quotaVisibility[id];
      else quotaVisibility[id] = normalized;
      writeQuotaVisibilityStorage();
      notifyQuotaVisibility();
      if (normalized !== "hide" && !quotaStoreAt[id]) {
        void loadQuotaOne(id, false);
      }
    }

    function setAllQuotaVisibility(mode, ids = QUOTA_AGENT_IDS) {
      ensureQuotaVisibilityLoaded();
      const targetIds = Array.isArray(ids) ? ids.filter((id) => QUOTA_AGENT_IDS.indexOf(id) !== -1) : QUOTA_AGENT_IDS;
      let changed = false;
      if (mode === "hide") {
        for (const id of targetIds) {
          if (quotaVisibility[id] !== "hide") {
            quotaVisibility[id] = "hide";
            changed = true;
          }
        }
      } else {
        for (const id of targetIds) {
          if (quotaVisibility[id] !== undefined) {
            delete quotaVisibility[id];
            changed = true;
          }
        }
      }
      if (!changed) return;
      writeQuotaVisibilityStorage();
      notifyQuotaVisibility();
      if (mode !== "hide") {
        const missing = targetIds.filter((id) => !quotaStoreAt[id]);
        if (missing.length > 0) void loadQuotaManyLimited(missing);
      }
    }

    function useQuotaVisibility() {
      ensureQuotaVisibilityLoaded();
      const [, bump] = React.useState(0);
      React.useEffect(() => {
        ensureQuotaVisibilityStorageWatch();
        const fn = () => bump((n) => n + 1);
        quotaVisibilityListeners.add(fn);
        return () => { quotaVisibilityListeners.delete(fn); };
      }, []);
      return quotaVisibility;
    }

    function useQuotaStatusRevision() {
      const [, bump] = React.useState(0);
      React.useEffect(() => {
        const fn = () => bump((n) => n + 1);
        quotaStatusListeners.add(fn);
        return () => { quotaStatusListeners.delete(fn); };
      }, []);
    }

    function shouldShowQuotaChip(id, mode, data, currentPreset) {
      if (mode === "hide") return false;
      if (mode === "show") return true;
      const activePreset = typeof currentPreset === "string" ? currentPreset.trim() : "";
      if (activePreset !== "" && activePreset === id) return true;
      const status = data && typeof data.status === "string" ? data.status : "";
      return status === "ok" || status === "error";
    }

    function setQuotaEnabledIds(ids) {
      const next = QUOTA_AGENT_IDS.filter((id) => ids.indexOf(id) !== -1);
      if (quotaPresetLoaded && next.join(",") === quotaEnabledIds.join(",")) return;
      quotaEnabledIds = next;
      quotaPresetLoaded = true;
      for (const fn of quotaPresetListeners) {
        try { fn(); } catch {}
      }
    }

    async function refreshQuotaEnabledIds() {
      if (quotaPresetInflight !== null) return quotaPresetInflight;
      if (typeof fetch !== "function") {
        if (!quotaPresetLoaded) setQuotaEnabledIds(QUOTA_AGENT_IDS);
        return Promise.resolve();
      }
      const run = Promise.resolve()
        .then(() => fetchWithTimeout(PRESETS_PATH, { headers: { accept: "application/json" }, cache: "no-store", credentials: "same-origin" }, 10000))
        .then(async (response) => {
          if (!response || response.ok !== true) throw new Error("preset list unavailable");
          const payload = await response.json();
          if (!payload || typeof payload !== "object" || payload.ok !== true) throw new Error("invalid preset list");
          if (payload.available === false) {
            setQuotaEnabledIds(QUOTA_AGENT_IDS);
            return;
          }
          const presets = Array.isArray(payload.presets) ? payload.presets : [];
          const enabled = [];
          for (const row of presets) {
            if (!row || typeof row !== "object" || row.broken !== undefined) continue;
            if (typeof row.id === "string" && QUOTA_AGENT_IDS.indexOf(row.id) !== -1) enabled.push(row.id);
          }
          setQuotaEnabledIds(enabled);
        })
        .catch(() => {
          if (!quotaPresetLoaded) setQuotaEnabledIds(QUOTA_AGENT_IDS);
        })
        .finally(() => {
          if (quotaPresetInflight === run) quotaPresetInflight = null;
        });
      quotaPresetInflight = run;
      return run;
    }

    function bindQuotaPresetWatch(ctx) {
      void refreshQuotaEnabledIds();
      const refresh = () => { void refreshQuotaEnabledIds(); };
      try {
        const remote = serviceOf(ctx, "remote");
        if (remote && typeof remote.$on === "function") {
          const stop = remote.$on("settings/document-updated", refresh);
          if (typeof stop === "function" && ctx && typeof ctx.effect === "function") ctx.effect(() => stop);
        }
      } catch {}
      try {
        if (ctx && typeof ctx.on === "function") {
          const stop = ctx.on("connection/reset", refresh);
          if (typeof stop === "function" && ctx && typeof ctx.effect === "function") ctx.effect(() => stop);
        }
      } catch {}
      try {
        if (typeof document !== "undefined" && typeof document.addEventListener === "function") {
          const onVisible = () => {
            try { if (document.visibilityState !== "hidden") refresh(); } catch {}
          };
          document.addEventListener("visibilitychange", onVisible);
          if (ctx && typeof ctx.effect === "function") {
            ctx.effect(() => () => { try { document.removeEventListener("visibilitychange", onVisible); } catch {} });
          }
        }
      } catch {}
    }

    function useQuotaEnabledIds() {
      const [, bump] = React.useState(0);
      React.useEffect(() => {
        const fn = () => bump((n) => n + 1);
        quotaPresetListeners.add(fn);
        void refreshQuotaEnabledIds();
        return () => { quotaPresetListeners.delete(fn); };
      }, []);
      return quotaEnabledIds;
    }

    function subscribeQuotaClock(fn) {
      quotaClockListeners.add(fn);
      if (quotaClockTimer === 0) {
        quotaClockTimer = window.setInterval(() => {
          try { if (document.visibilityState === "hidden") return; } catch {}
          quotaClockListeners.forEach((listener) => { try { listener(); } catch {} });
        }, 1000);
      }
      return () => {
        quotaClockListeners.delete(fn);
        if (quotaClockListeners.size === 0 && quotaClockTimer !== 0) {
          window.clearInterval(quotaClockTimer);
          quotaClockTimer = 0;
        }
      };
    }

    function emitQuotaStore(id, statusChanged) {
      const listeners = id !== undefined ? quotaProviderListeners[id] : undefined;
      if (listeners !== undefined) listeners.forEach((fn) => { try { fn(); } catch {} });
      if (statusChanged) quotaStatusListeners.forEach((fn) => { try { fn(); } catch {} });
    }

    function applyQuotaProvider(id, value, meta, gen) {
      if (quotaEpoch[id] !== gen) return false;
      const now = Date.now();
      const fetchedAt = meta && typeof meta.fetchedAt === "number" && isFinite(meta.fetchedAt) ? meta.fetchedAt : now;
      const next = value && typeof value === "object" ? value : { status: "error", message: "missing provider" };
      const refreshError = meta && typeof meta.refreshError === "string" && meta.refreshError !== "" ? meta.refreshError : undefined;
      const prevStatus = quotaStore[id] && typeof quotaStore[id].status === "string" ? quotaStore[id].status : "";
      const hadOk = prevStatus === "ok";
      if (next.status === "error" && hadOk) {
        quotaStoreAt[id] = now;
        quotaRefreshError[id] = refreshError ?? (typeof next.message === "string" && next.message !== "" ? next.message : "refresh failed");
        return false;
      }
      quotaStore[id] = next;
      quotaStoreAt[id] = now;
      quotaStoreFetchedAt[id] = fetchedAt;
      if (next.status === "ok" && refreshError !== undefined) quotaRefreshError[id] = refreshError;
      else delete quotaRefreshError[id];
      const nextStatus = typeof next.status === "string" ? next.status : "";
      return prevStatus !== nextStatus;
    }

    function startQuotaOne(id, fresh) {
      const gen = (quotaEpoch[id] || 0) + 1;
      quotaEpoch[id] = gen;
      quotaInflightForced[id] = !!fresh;
      const qs = "providers=" + encodeURIComponent(id);
      const pending = fetchWithTimeout(QUOTA_STATUS_PATH + "?" + qs, {
        headers: {
          accept: "application/json",
          ...(fresh ? { "x-dsh-acp-quota-refresh": "1" } : {})
        },
        cache: "no-store",
        credentials: "same-origin"
      }, 35000).then(async (response) => {
        const value = await response.json().catch(() => undefined);
        if (!response.ok) {
          const msg = value && typeof value.message === "string" && value.message !== ""
            ? value.message
            : (value && typeof value.error === "string" && value.error !== "" ? value.error : "");
          const detail = msg !== "" ? ": " + msg : "";
          throw new Error("HTTP " + response.status + detail);
        }
        if (!value || typeof value !== "object") throw new Error("invalid status");
        return value;
      }).then((value) => {
        const providers = value.providers && typeof value.providers === "object" ? value.providers : {};
        const meta = value.meta && typeof value.meta === "object" ? value.meta : {};
        const statusChanged = applyQuotaProvider(id, providers[id], meta[id], gen);
        emitQuotaStore(id, statusChanged);
      }).catch((error) => {
        const message = String(error && error.message ? error.message : error).slice(0, 120);
        const statusChanged = applyQuotaProvider(id, { status: "error", message }, undefined, gen);
        emitQuotaStore(id, statusChanged);
      }).finally(() => {
        if (quotaInflight[id] === pending) {
          delete quotaInflight[id];
          delete quotaInflightForced[id];
        }
      });
      quotaInflight[id] = pending;
      return pending;
    }

    function loadQuotaOne(id, fresh) {
      if (quotaInflight[id] !== undefined) {
        if (!fresh || quotaInflightForced[id]) return quotaInflight[id];
        if (quotaPendingForced[id] !== undefined) return quotaPendingForced[id];
        const queued = quotaInflight[id]
          .then(() => startQuotaOne(id, true))
          .finally(() => {
            if (quotaPendingForced[id] === queued) delete quotaPendingForced[id];
          });
        quotaPendingForced[id] = queued;
        return queued;
      }
      return startQuotaOne(id, fresh);
    }

    function loadQuotaManyLimited(ids, limit = QUOTA_FETCH_CONCURRENCY) {
      const queue = ids.slice();
      if (queue.length === 0) return Promise.resolve();
      const worker = () => {
        const id = queue.shift();
        if (id === undefined) return Promise.resolve();
        return loadQuotaOne(id, false).then(worker, worker);
      };
      const workers = [];
      const count = Math.min(Math.max(1, limit), queue.length);
      for (let i = 0; i < count; i++) workers.push(worker());
      return Promise.all(workers);
    }

    function quotaAutoRefreshSkip(id) {
      if (getQuotaVisibility(id) === "hide") return true;
      const value = quotaStore[id];
      return value !== undefined && (value.status === "signed-out" || value.status === "no-key");
    }

    function resolveActiveQuotaIds(ids, state) {
      const { hasRunningSignal, runningFromSessions, sessionRunning, unknownRunning, runningPresets, currentPreset } = state;
      if (!hasRunningSignal) return ids.slice();
      if (!runningFromSessions && !sessionRunning) return [];
      const current = typeof currentPreset === "string" ? currentPreset.trim() : "";
      // 运行中的会话拿不到 preset 时保守返回全部，避免漏更新。
      if (!runningFromSessions && sessionRunning && current === "") return ids.slice();
      if (unknownRunning > 0) return ids.slice();
      const active = [];
      for (const item of runningPresets) {
        const preset = typeof item === "string" ? item.trim() : "";
        if (preset !== "" && ids.indexOf(preset) !== -1 && active.indexOf(preset) === -1) active.push(preset);
      }
      if (sessionRunning && current !== "" && ids.indexOf(current) !== -1 && active.indexOf(current) === -1) {
        active.push(current);
      }
      return active;
    }

    function buildRunningSessionsSignature(snapshot) {
      const byId = snapshot && snapshot.byId && typeof snapshot.byId === "object" ? snapshot.byId : undefined;
      if (!byId) return "";
      const seen = new Set();
      const entries = [];
      const visit = (id) => {
        if (seen.has(id)) return;
        seen.add(id);
        const row = byId[id];
        if (!row || row.running !== true) return;
        const preset = row.projectionValues && typeof row.projectionValues.agentPreset === "string"
          ? row.projectionValues.agentPreset.trim()
          : "";
        entries.push(String(id) + "\t" + preset);
      };
      if (Array.isArray(snapshot.ids)) {
        for (let i = 0; i < snapshot.ids.length; i++) visit(snapshot.ids[i]);
      }
      for (const id of Object.keys(byId)) visit(id);
      entries.sort();
      return entries.join("\n");
    }

    function parseRunningSessions(signature) {
      const entries = [];
      const presets = [];
      let unknown = 0;
      if (typeof signature !== "string" || signature === "") return { entries, presets, unknown };
      for (const line of signature.split("\n")) {
        if (line === "") continue;
        const tab = line.indexOf("\t");
        const id = tab === -1 ? line : line.slice(0, tab);
        const preset = tab === -1 ? "" : line.slice(tab + 1).trim();
        entries.push({ id, preset });
        if (preset === "") unknown++;
        else presets.push(preset);
      }
      return { entries, presets, unknown };
    }

    function quotaRefreshTargets(stoppedPresets, ids, isSkipped) {
      const targets = [];
      const add = (id) => {
        if (ids.indexOf(id) === -1 || targets.indexOf(id) !== -1) return;
        if (typeof isSkipped === "function" && isSkipped(id)) return;
        targets.push(id);
      };
      for (const preset of stoppedPresets) {
        if (preset === "") {
          for (const id of ids) add(id);
        } else {
          add(preset);
        }
      }
      return targets;
    }

    function useQuotaProvider(id) {
      const [, bump] = React.useState(0);
      React.useEffect(() => {
        const fn = () => bump((n) => n + 1);
        const listeners = quotaProviderListeners[id] || (quotaProviderListeners[id] = new Set());
        listeners.add(fn);
        return () => {
          listeners.delete(fn);
          if (listeners.size === 0 && quotaProviderListeners[id] === listeners) delete quotaProviderListeners[id];
        };
      }, [id]);
      return quotaStore[id];
    }

    function formatQuotaRemain(ms) {
      if (typeof ms !== "number" || !isFinite(ms)) return "";
      if (ms <= 0) return tr("quotaResetSoon");
      const total = Math.floor(ms / 1000);
      if (total <= 0) return tr("quotaResetSoon");
      const d = Math.floor(total / 86400);
      const h = Math.floor((total % 86400) / 3600);
      const m = Math.floor((total % 3600) / 60);
      if (d > 0) return tr("quotaResetDH", { d, h });
      if (h > 0) return tr("quotaResetHM", { h, m });
      if (m > 0) return tr("quotaResetM", { m });
      return tr("quotaResetS", { n: total });
    }

    function formatQuotaPercent(value) {
      const n = Number(value);
      if (!isFinite(n)) return "";
      return (Math.round(n * 10) / 10) + "%";
    }

    function formatQuotaClock(ms) {
      const date = new Date(ms);
      if (Number.isNaN(date.getTime())) return "";
      const locale = currentLang === "en" ? "en-US" : "zh-CN";
      try {
        return date.toLocaleTimeString(locale, { hour: "2-digit", minute: "2-digit" });
      } catch {
        return String(date.getHours()).padStart(2, "0") + ":" + String(date.getMinutes()).padStart(2, "0");
      }
    }

    function formatQuotaCredits(value, exact) {
      const n = Number(value);
      if (!isFinite(n)) return "";
      const locale = currentLang === "en" ? "en-US" : "zh-CN";
      const digits = exact === true || Math.abs(n) < 100 ? 2 : 0;
      try {
        if (exact !== true && Math.abs(n) >= 1e6) {
          return new Intl.NumberFormat(locale, { notation: "compact", maximumFractionDigits: 1 }).format(n);
        }
        return new Intl.NumberFormat(locale, {
          minimumFractionDigits: 0,
          maximumFractionDigits: digits
        }).format(n);
      } catch {
        return String(Math.round(n * 100) / 100);
      }
    }

    function formatQuotaCreditsExpiry(ms, now = Date.now()) {
      if (typeof ms !== "number" || !isFinite(ms)) return "";
      const diff = ms - now;
      if (diff <= 0) return tr("quotaExpired");
      const hours = Math.floor(diff / 3600000);
      if (hours >= 24) return tr("quotaExpiresDays", { n: Math.ceil(diff / 86400000) });
      return tr("quotaExpiresHours", { n: Math.max(1, hours) });
    }

    function formatQuotaWindow(seconds) {
      if (typeof seconds !== "number" || !isFinite(seconds) || seconds <= 0) return "";
      if (seconds % 604800 === 0) return tr("quotaWeeks", { n: seconds / 604800 });
      if (seconds % 86400 === 0) return tr("quotaDays", { n: seconds / 86400 });
      if (seconds % 3600 === 0) return tr("quotaHours", { n: seconds / 3600 });
      return tr("quotaMinutes", { n: Math.round(seconds / 60) });
    }

    function quotaWindowKindLabel(item) {
      if (item.kind === "5h") return "5h";
      if (item.kind === "week") return tr("quotaWeek");
      if (item.kind === "month") return tr("quotaMonth");
      if (item.kind === "day") {
        const span = formatQuotaWindow(item.seconds);
        return span || tr("quotaDay");
      }
      return formatQuotaWindow(item.seconds) || tr("quotaWindow");
    }

    function quotaWindowLabel(item) {
      if (!item || typeof item !== "object") return "";
      const base = quotaWindowKindLabel(item);
      return typeof item.group === "string" && item.group !== "" ? item.group + " · " + base : base;
    }

    function filterAgyQuotaWindows(windows) {
      if (!Array.isArray(windows)) return [];
      const list = windows.filter((item) => item && typeof item === "object");
      return list.filter((item) => {
        if (typeof item.group !== "string" || item.group === "" || item.group === "Gemini") return true;
        return !/claude/i.test(item.group);
      });
    }

    /** agy 只展示 Gemini 自身额度：过滤上游捆绑的 Claude 第三方组，去掉组名前缀并按 5h、周排序，与 codex / glm 卡片一致。 */
    function displayQuotaWindows(windows, providerId) {
      if (!Array.isArray(windows)) return [];
      const list = windows.filter((item) => item && typeof item === "object");
      if (providerId !== "agy") return list;
      const own = filterAgyQuotaWindows(list);
      const rank = (item) => (item.kind === "5h" ? 0 : item.kind === "week" ? 1 : 2);
      return own
        .map((item, index) => ({ item, index }))
        .sort((a, b) => rank(a.item) - rank(b.item) || a.index - b.index)
        .map(({ item }) => {
          if (typeof item.group !== "string" || item.group === "") return item;
          const { group: _group, ...rest } = item;
          return rest;
        });
    }

    function primaryQuotaWindow(windows, providerId) {
      if (!Array.isArray(windows) || windows.length === 0) return undefined;
      let scope = windows.filter(Boolean);
      if (providerId === "agy") {
        const gemini = scope.filter((item) => item.group === "Gemini");
        const geminiWeekly = gemini.filter((item) => item.kind === "week");
        if (geminiWeekly.length > 0) scope = geminiWeekly;
        else if (gemini.length > 0) scope = gemini;
        else {
          scope = filterAgyQuotaWindows(scope);
          if (scope.length === 0) return undefined;
        }
      }
      const weekly = scope.filter((item) => item.kind === "week");
      const fiveHour = scope.filter((item) => item.kind === "5h");
      const pool = weekly.length > 0 ? weekly : fiveHour.length > 0 ? fiveHour : scope;
      return pool.reduce((best, item) => (Number(item.remainingPercent) < Number(best.remainingPercent) ? item : best));
    }

    function quotaTierOf(remainingPercent) {
      const used = 100 - Number(remainingPercent);
      if (!isFinite(used)) return "ok";
      if (used >= 90) return "danger";
      if (used >= 70) return "warn";
      return "ok";
    }

    function quotaChipTier(credits, primary) {
      if (credits !== undefined) {
        const hasExtra = Array.isArray(credits.packages)
          && credits.packages.some((item) => item && !item.monthly && Number(item.remain) > 0);
        if (hasExtra) return "ok";
      }
      return primary !== undefined ? quotaTierOf(primary.remainingPercent) : "ok";
    }

    function quotaCountdownSignature(data, now) {
      if (!data || data.status !== "ok") return "";
      const parts = [];
      if (data.credits && typeof data.credits.nearestExpiryMs === "number") {
        parts.push("c:" + formatQuotaCreditsExpiry(data.credits.nearestExpiryMs, now));
      }
      const windows = Array.isArray(data.windows) ? data.windows : [];
      for (let i = 0; i < windows.length; i++) {
        const w = windows[i];
        if (w && typeof w.resetsAtMs === "number" && isFinite(w.resetsAtMs)) {
          parts.push("w" + i + ":" + formatQuotaRemain(w.resetsAtMs - now));
        }
      }
      return parts.join("|");
    }

    function findQuotaPassedReset(data, fetchedAt, now) {
      if (!data || data.status !== "ok" || !Array.isArray(data.windows)) return undefined;
      let passed;
      for (const w of data.windows) {
        if (!w || typeof w.resetsAtMs !== "number" || !isFinite(w.resetsAtMs)) continue;
        if (w.resetsAtMs > fetchedAt && w.resetsAtMs <= now) {
          if (passed === undefined || w.resetsAtMs > passed) passed = w.resetsAtMs;
        }
      }
      return passed;
    }

    function onQuotaResetVisibility() {
      try { if (typeof document !== "undefined" && document.visibilityState === "hidden") return; } catch {}
      if (quotaDeferredResets.size === 0) return;
      const ids = Array.from(quotaDeferredResets);
      quotaDeferredResets.clear();
      for (const id of ids) {
        if (quotaChipMounts[id] > 0) loadQuotaOne(id, true);
      }
    }

    function ensureQuotaResetVisibilityWatch() {
      if (quotaResetVisibilityBound) return;
      if (typeof document === "undefined" || typeof document.addEventListener !== "function") return;
      document.addEventListener("visibilitychange", onQuotaResetVisibility);
      quotaResetVisibilityBound = true;
    }

    function maybeRefreshQuotaOnReset(id, data, now) {
      const fetchedAt = quotaStoreFetchedAt[id] || quotaStoreAt[id] || 0;
      const passed = findQuotaPassedReset(data, fetchedAt, now);
      if (passed === undefined || quotaResetTriggered[id] === passed) return;
      quotaResetTriggered[id] = passed;
      window.clearTimeout(quotaResetTimers[id]);
      const run = () => {
        delete quotaResetTimers[id];
        try {
          if (typeof document !== "undefined" && document.visibilityState === "hidden") {
            quotaDeferredResets.add(id);
            ensureQuotaResetVisibilityWatch();
            return;
          }
        } catch {}
        quotaDeferredResets.delete(id);
        loadQuotaOne(id, true);
      };
      quotaResetTimers[id] = window.setTimeout(run, QUOTA_RESET_REFRESH_DELAY_MS);
    }

    function QuotaMark(props) {
      const id = props.id;
      const common = { className: "dsh-acp-quota-icon", "aria-hidden": true };
      if (id === "codex") {
        return React.createElement(
          "svg",
          { ...common, viewBox: "0 0 24 24", fill: "currentColor" },
          React.createElement("path", { d: "M9.205 8.658v-2.26c0-.19.072-.333.238-.428l4.543-2.616c.619-.357 1.356-.523 2.117-.523 2.854 0 4.662 2.212 4.662 4.566 0 .167 0 .357-.024.547l-4.71-2.759a.797.797 0 00-.856 0l-5.97 3.473zm10.609 8.8V12.06c0-.333-.143-.57-.429-.737l-5.97-3.473 1.95-1.118a.433.433 0 01.476 0l4.543 2.617c1.309.76 2.189 2.378 2.189 3.948 0 1.808-1.07 3.473-2.76 4.163zM7.802 12.703l-1.95-1.142c-.167-.095-.239-.238-.239-.428V5.899c0-2.545 1.95-4.472 4.591-4.472 1 0 1.927.333 2.712.928L8.23 5.067c-.285.166-.428.404-.428.737v6.898zM12 15.128l-2.795-1.57v-3.33L12 8.658l2.795 1.57v3.33L12 15.128zm1.796 7.23c-1 0-1.927-.332-2.712-.927l4.686-2.712c.285-.166.428-.404.428-.737v-6.898l1.974 1.142c.167.095.238.238.238.428v5.233c0 2.545-1.974 4.472-4.614 4.472zm-5.637-5.303l-4.544-2.617c-1.308-.761-2.188-2.378-2.188-3.948A4.482 4.482 0 014.21 6.327v5.423c0 .333.143.571.428.738l5.947 3.449-1.95 1.118a.432.432 0 01-.476 0zm-.262 3.9c-2.688 0-4.662-2.021-4.662-4.519 0-.19.024-.38.047-.57l4.686 2.71c.286.167.571.167.856 0l5.97-3.448v2.26c0 .19-.07.333-.237.428l-4.543 2.616c-.619.357-1.356.523-2.117.523zm5.899 2.83a5.947 5.947 0 005.827-4.756C22.287 18.339 24 15.84 24 13.296c0-1.665-.713-3.282-1.998-4.448.119-.5.19-.999.19-1.498 0-3.401-2.759-5.947-5.946-5.947-.642 0-1.26.095-1.88.31A5.962 5.962 0 0010.205 0a5.947 5.947 0 00-5.827 4.757C1.713 5.447 0 7.945 0 10.49c0 1.666.713 3.283 1.998 4.448-.119.5-.19 1-.19 1.499 0 3.401 2.759 5.946 5.946 5.946.642 0 1.26-.095 1.88-.309a5.96 5.96 0 004.162 1.713z" }),
        );
      }
      if (id === "grok") {
        return React.createElement(
          "svg",
          { ...common, viewBox: "0 0 24 24", fill: "currentColor" },
          React.createElement("path", { d: "M9.27 15.29l7.978-5.897c.391-.29.95-.177 1.137.272.98 2.369.542 5.215-1.41 7.169-1.951 1.954-4.667 2.382-7.149 1.406l-2.711 1.257c3.889 2.661 8.611 2.003 11.562-.953 2.341-2.344 3.066-5.539 2.388-8.42l.006.007c-.983-4.232.242-5.924 2.75-9.383.06-.082.12-.164.179-.248l-3.301 3.305v-.01L9.267 15.292M7.623 16.723c-2.792-2.67-2.31-6.801.071-9.184 1.761-1.763 4.647-2.483 7.166-1.425l2.705-1.25a7.808 7.808 0 00-1.829-1A8.975 8.975 0 005.984 5.83c-2.533 2.536-3.33 6.436-1.962 9.764 1.022 2.487-.653 4.246-2.34 6.022-.599.63-1.199 1.259-1.682 1.925l7.62-6.815" }),
        );
      }
      if (id === "glm") {
        return React.createElement(
          "svg",
          { ...common, viewBox: "5 6.5 20 17", fill: "currentColor" },
          React.createElement("path", { d: "M15.47 7.1l-1.3 1.85c-.2.29-.54.47-.9.47h-7.1V7.09z" }),
          React.createElement("polygon", { points: "24.3,7.1 13.14,22.91 5.7,22.91 16.86,7.1" }),
          React.createElement("path", { d: "M14.53 22.91l1.31-1.86c.2-.29.54-.47.9-.47h7.09v2.33z" }),
        );
      }
      if (id === "codebuddy") {
        return React.createElement(
          "svg",
          { ...common, viewBox: "0 0 24 24", fill: "none", stroke: "currentColor", strokeWidth: 2, strokeLinecap: "round", strokeLinejoin: "round" },
          React.createElement("path", { d: "M4 7l3.6 10L12 9.5 16.4 17 20 7" }),
        );
      }
      if (id === "agy") {
        return React.createElement(
          "svg",
          { ...common, viewBox: "0 0 24 24", fill: "none", stroke: "currentColor", strokeWidth: 2, strokeLinecap: "round", strokeLinejoin: "round" },
          React.createElement("path", { d: "M4.5 19L12 4.5l7.5 14.5" }),
          React.createElement("path", { d: "M8.4 13.6h7.2" }),
        );
      }
      if (id === "claude") {
        return React.createElement(
          "svg",
          { ...common, viewBox: "0 0 24 24", fill: "none", stroke: "currentColor", strokeWidth: 2.1, strokeLinecap: "round" },
          React.createElement("path", { d: "M12 3v18M4.2 7.5l15.6 9M19.8 7.5L4.2 16.5" }),
        );
      }
      if (id === "kimi") {
        return React.createElement(
          "svg",
          { ...common, viewBox: "0 0 24 24", fill: "none", stroke: "currentColor", strokeWidth: 2.2, strokeLinecap: "round", strokeLinejoin: "round" },
          React.createElement("path", { d: "M6 4v16M18 5l-9 7 9 7" }),
        );
      }
      if (id === "minimax") {
        return React.createElement(
          "svg",
          { ...common, viewBox: "0 0 24 24", fill: "none", stroke: "currentColor", strokeWidth: 2.1, strokeLinecap: "round", strokeLinejoin: "round" },
          React.createElement("path", { d: "M4 18V7l8 7 8-7v11" }),
        );
      }
      return React.createElement(
        "svg",
        { ...common, viewBox: "0 0 24 24", fill: "none", stroke: "currentColor", strokeWidth: 1.9, strokeLinecap: "round", strokeLinejoin: "round" },
        React.createElement("path", { d: "M12 3l7.8 4.5v9L12 21l-7.8-4.5v-9L12 3z" }),
        React.createElement("path", { d: "M9.2 15.4l5.6-6.8M10.2 10.6a2.7 2.7 0 103.8 2.8" }),
      );
    }

    function quotaSignedOutHint(id) {
      if (id === "grok") return tr("quotaSignedOutGrok");
      if (id === "codex") return tr("quotaSignedOutCodex");
      if (id === "codebuddy") return tr("quotaSignedOutCodebuddy");
      if (id === "agy") return tr("quotaSignedOutAgy");
      if (id === "claude") return tr("quotaSignedOutClaude");
      if (id === "kimi") return tr("quotaSignedOutKimi");
      if (id === "minimax") return tr("quotaSignedOutMinimax");
      if (id === "qianwen") return tr("quotaSignedOutQianwen");
      return "";
    }

    function computeQuotaTipPosition(chipRect, tipRect, vw, vh) {
      if (!chipRect || typeof chipRect.bottom !== "number" || typeof chipRect.right !== "number") return null;
      const viewW = typeof vw === "number" && isFinite(vw) && vw > 0 ? vw : 1024;
      const viewH = typeof vh === "number" && isFinite(vh) && vh > 0 ? vh : 768;
      const margin = 8;
      const gap = 6;
      const tipW = tipRect && typeof tipRect.width === "number" && isFinite(tipRect.width) ? tipRect.width : 0;
      const tipH = tipRect && typeof tipRect.height === "number" && isFinite(tipRect.height) ? tipRect.height : 0;

      let right = Math.round(viewW - chipRect.right);
      if (right < margin) right = margin;
      if (tipW > 0 && viewW - right - tipW < margin) {
        right = Math.max(margin, Math.round(viewW - tipW - margin));
      }

      let top = Math.round(chipRect.bottom + gap);
      if (tipH > 0 && top + tipH > viewH - margin && typeof chipRect.top === "number" && chipRect.top - tipH - gap >= margin) {
        top = Math.round(chipRect.top - tipH - gap);
      }
      if (top < margin) top = margin;
      return { top, right };
    }

    function QuotaChipImpl(props) {
      const id = props.id;
      const langNow = useLang();
      const data = useQuotaProvider(id) || { status: "quota-loading" };
      const [busy, setBusy] = React.useState(false);
      const [note, setNote] = React.useState("");
      const [hovered, setHovered] = React.useState(false);
      const [focused, setFocused] = React.useState(false);
      const [tipPos, setTipPos] = React.useState(null);
      const chipRef = React.useRef(null);
      const tipRef = React.useRef(null);
      const noteTimer = React.useRef(0);
      const mountedRef = React.useRef(true);
      const [, setTick] = React.useState(0);
      const dataRef = React.useRef(data);
      dataRef.current = data;
      const tickLabel = React.useRef("");
      const canPortal = Boolean(ReactDOM && typeof ReactDOM.createPortal === "function" && typeof document !== "undefined" && document.body);
      const tipOpen = hovered || focused || busy;

      const syncTipPos = () => {
        if (!canPortal || !chipRef.current || typeof chipRef.current.getBoundingClientRect !== "function") return;
        const chipRect = chipRef.current.getBoundingClientRect();
        const tipRect = tipRef.current && typeof tipRef.current.getBoundingClientRect === "function"
          ? tipRef.current.getBoundingClientRect()
          : null;
        const vw = typeof window !== "undefined" && typeof window.innerWidth === "number" ? window.innerWidth : 1024;
        const vh = typeof window !== "undefined" && typeof window.innerHeight === "number" ? window.innerHeight : 768;
        const next = computeQuotaTipPosition(chipRect, tipRect, vw, vh);
        if (!next) return;
        setTipPos((prev) => (prev && prev.top === next.top && prev.right === next.right ? prev : next));
      };

      React.useEffect(() => {
        mountedRef.current = true;
        quotaChipMounts[id] = (quotaChipMounts[id] || 0) + 1;
        const unsub = subscribeQuotaClock(() => {
          if (!mountedRef.current) return;
          const now = Date.now();
          const current = dataRef.current;
          maybeRefreshQuotaOnReset(id, current, now);
          const label = quotaCountdownSignature(current, now);
          if (label === tickLabel.current) return;
          tickLabel.current = label;
          setTick((n) => n + 1);
        });
        return () => {
          mountedRef.current = false;
          unsub();
          window.clearTimeout(noteTimer.current);
          noteTimer.current = 0;
          const remaining = (quotaChipMounts[id] || 1) - 1;
          if (remaining > 0) {
            quotaChipMounts[id] = remaining;
            return;
          }
          delete quotaChipMounts[id];
          quotaDeferredResets.delete(id);
          if (quotaResetTimers[id] !== undefined) {
            window.clearTimeout(quotaResetTimers[id]);
            delete quotaResetTimers[id];
          }
          delete quotaResetTriggered[id];
        };
      }, [id]);

      const name = acpAgentNames[id] || id;
      const rawStatus = data && typeof data.status === "string" ? data.status : "";
      const status = rawStatus === "quota-loading" || rawStatus === "" ? "loading" : rawStatus;
      const rawWindows = status === "ok" ? data.windows : [];
      const windows = displayQuotaWindows(rawWindows, id);
      const credits = status === "ok" && data.credits && typeof data.credits === "object"
        && typeof data.credits.total === "number" ? data.credits : undefined;
      const usage = status === "ok" && data.usage && typeof data.usage === "object"
        && typeof data.usage.monthTokens === "number" ? data.usage : undefined;
      const primary = primaryQuotaWindow(rawWindows, id);
      let extra = "dsh-acp-quota-muted";
      let mainText = tr("quotaLoading");
      let expireText = "";
      let tier = "ok";
      if (usage !== undefined) {
        extra = "";
        mainText = formatCompactTokens(usage.monthTokens);
        tier = "ok";
      } else if (credits !== undefined) {
        extra = "";
        mainText = formatQuotaCredits(credits.total);
        tier = quotaChipTier(credits, primary);
        expireText = typeof credits.nearestExpiryMs === "number" ? formatQuotaCreditsExpiry(credits.nearestExpiryMs) : "";
      } else if (status === "ok" && primary !== undefined) {
        extra = "";
        mainText = formatQuotaPercent(primary.remainingPercent) || "?";
        tier = quotaChipTier(undefined, primary);
        expireText = typeof primary.resetsAtMs === "number" && isFinite(primary.resetsAtMs)
          ? formatQuotaRemain(primary.resetsAtMs - Date.now())
          : "";
      } else if (status === "no-key") {
        mainText = tr("quotaNoKey");
        expireText = tr("quotaNoKeyHint");
      } else if (status === "signed-out") {
        mainText = tr("quotaSignedOut");
        expireText = quotaSignedOutHint(id);
      } else if (status === "error" || (status === "ok" && windows.length === 0 && usage === undefined && credits === undefined)) {
        extra = "dsh-acp-quota-error";
        mainText = tr("quotaUnavailable");
        expireText = typeof data.message === "string" ? data.message : "";
      }
      const tipNote = busy ? tr("quotaRefreshing") : note && status === "ok" ? note : "";
      const title = busy ? tr("quotaRefreshingTitle", { name }) : tr("quotaRefreshTitle", { name });
      const refreshFailure = status === "ok" ? quotaRefreshError[id] : undefined;
      const fetchedAt = quotaStoreFetchedAt[id];
      const updatedAt = status === "ok" && typeof fetchedAt === "number" && fetchedAt > 0 ? formatQuotaClock(fetchedAt) : "";
      const ariaDetail = [mainText, expireText].filter(Boolean).join(langNow === "en" ? ", " : "，");
      const ariaLabel = ariaDetail === "" ? title : title + " — " + ariaDetail;
      const okDisplay = status === "ok" && (credits !== undefined || usage !== undefined || windows.length > 0);

      const tooltipMain = status === "ok" && !tipNote
        ? usage !== undefined
          ? [
              React.createElement(
                "span",
                { className: "dsh-acp-quota-tip-row", key: "usage-month" },
                React.createElement("span", { className: "dsh-acp-quota-tip-label" }, tr("quotaLocalMonth")),
                React.createElement("span", null, formatCompactTokens(usage.monthTokens)),
              ),
              React.createElement(
                "span",
                { className: "dsh-acp-quota-tip-row", key: "usage-today" },
                React.createElement("span", { className: "dsh-acp-quota-tip-label" }, tr("quotaLocalToday")),
                React.createElement("span", null, formatCompactTokens(usage.todayTokens)),
              ),
              usage.requests > 0
                ? React.createElement(
                    "span",
                    { className: "dsh-acp-quota-tip-row", key: "usage-requests" },
                    React.createElement("span", { className: "dsh-acp-quota-tip-label" }, tr("quotaLocalRequests")),
                    React.createElement("span", null, String(usage.requests)),
                  )
                : null,
            ]
          : credits !== undefined
            ? [
                React.createElement(
                  "span",
                  { className: "dsh-acp-quota-tip-row", key: "credits-total" },
                  React.createElement("span", { className: "dsh-acp-quota-tip-label" }, tr("quotaCreditsLeft")),
                  React.createElement("span", null, formatQuotaCredits(credits.total, true)),
                ),
                typeof credits.nearestExpiryMs === "number"
                  ? React.createElement(
                      "span",
                      { className: "dsh-acp-quota-tip-row", key: "credits-expiry" },
                      React.createElement("span", { className: "dsh-acp-quota-tip-label" }, tr("quotaNearestExpiry")),
                      React.createElement("span", null, formatQuotaCreditsExpiry(credits.nearestExpiryMs)),
                    )
                  : null,
                credits.expiringSoon > 0
                  ? React.createElement(
                      "span",
                      { className: "dsh-acp-quota-tip-row", key: "credits-soon" },
                      React.createElement("span", { className: "dsh-acp-quota-tip-label", "data-tier": "warn" }, tr("quotaSoonLabel")),
                      React.createElement("span", null, tr("quotaCreditsSoon", { n: formatQuotaCredits(credits.expiringSoon, true) })),
                    )
                  : null,
              ]
            : windows.map((item, index) => React.createElement(
                "span",
                { className: "dsh-acp-quota-tip-row", key: (item.kind || "w") + index },
                React.createElement(
                  "span",
                  { className: "dsh-acp-quota-tip-label", "data-tier": quotaTierOf(item.remainingPercent) },
                  tr("quotaLeft", { label: quotaWindowLabel(item), pct: formatQuotaPercent(item.remainingPercent) }),
                ),
                React.createElement(
                  "span",
                  null,
                  typeof item.resetsAtMs === "number" && isFinite(item.resetsAtMs) ? formatQuotaRemain(item.resetsAtMs - Date.now()) : "",
                ),
              ))
        : tipNote || expireText;

      const tipBody = [
        tooltipMain,
        updatedAt !== ""
          ? React.createElement(
              "span",
              { className: "dsh-acp-quota-tip-row", key: "updated-at" },
              React.createElement("span", { className: "dsh-acp-quota-tip-label" }, tr("quotaUpdatedAt", { time: updatedAt })),
            )
          : null,
        status === "ok" && !tipNote && refreshFailure !== undefined
          ? React.createElement(
              "span",
              { className: "dsh-acp-quota-tip-row", key: "refresh-error" },
              React.createElement("span", { className: "dsh-acp-quota-tip-label", "data-tier": "warn" }, tr("quotaRefreshFailed")),
            )
          : null,
      ];
      const hasTipContent = Boolean(
        (Array.isArray(tooltipMain) ? tooltipMain.length > 0 : tooltipMain)
        || updatedAt !== ""
        || (status === "ok" && !tipNote && refreshFailure !== undefined)
      );

      useIsoLayoutEffect(() => {
        if (!canPortal || !tipOpen) {
          setTipPos((prev) => (prev === null ? prev : null));
          return undefined;
        }
        syncTipPos();
        const onWindowBlur = () => {
          setHovered(false);
        };
        if (typeof window !== "undefined" && typeof window.addEventListener === "function") {
          window.addEventListener("resize", syncTipPos);
          window.addEventListener("scroll", syncTipPos, true);
          window.addEventListener("blur", onWindowBlur);
        }
        return () => {
          if (typeof window !== "undefined" && typeof window.removeEventListener === "function") {
            window.removeEventListener("resize", syncTipPos);
            window.removeEventListener("scroll", syncTipPos, true);
            window.removeEventListener("blur", onWindowBlur);
          }
        };
      }, [canPortal, tipOpen, hasTipContent, status, data, langNow, updatedAt, tipNote, refreshFailure]);

      const tipElement = canPortal
        ? (tipOpen && hasTipContent
            ? ReactDOM.createPortal(
                React.createElement(
                  "span",
                  {
                    ref: tipRef,
                    role: "tooltip",
                    className: "dsh-acp-quota-tip",
                    "data-portal": "true",
                    "data-provider": id,
                    style: tipPos
                      ? { top: tipPos.top + "px", right: tipPos.right + "px" }
                      : { top: "0px", right: "0px", visibility: "hidden" },
                  },
                  ...tipBody,
                ),
                document.body,
              )
            : null)
        : (hasTipContent
            ? React.createElement(
                "span",
                { className: "dsh-acp-quota-tip", role: "tooltip" },
                ...tipBody,
              )
            : null);

      return React.createElement(
        "button",
        {
          ref: chipRef,
          type: "button",
          className: "dsh-acp-quota-chip",
          "data-provider": id,
          "data-status": okDisplay ? "ok" : status,
          "data-busy": busy ? "true" : "false",
          "aria-busy": busy ? "true" : undefined,
          "aria-disabled": busy ? "true" : undefined,
          title,
          "aria-label": ariaLabel,
          onMouseEnter: () => {
            setHovered(true);
          },
          onMouseLeave: () => {
            setHovered(false);
          },
          onFocus: () => {
            setFocused(true);
          },
          onBlur: () => {
            setFocused(false);
          },
          onKeyDown: (event) => {
            if (event && event.key === "Escape") {
              setHovered(false);
              setFocused(false);
              if (chipRef.current && typeof chipRef.current.blur === "function") chipRef.current.blur();
            }
          },
          onMouseDown: (event) => { event.stopPropagation(); },
          onClick: (event) => {
            event.preventDefault();
            event.stopPropagation();
            if (busy) return;
            setBusy(true);
            setNote("");
            loadQuotaOne(id, true).then(() => {
              if (!mountedRef.current) return;
              const next = quotaStore[id];
              if (next && next.status === "ok") {
                setNote(quotaRefreshError[id] !== undefined ? tr("quotaRefreshFailed") : tr("quotaRefreshed"));
                window.clearTimeout(noteTimer.current);
                noteTimer.current = window.setTimeout(() => {
                  noteTimer.current = 0;
                  if (mountedRef.current) setNote("");
                }, 2000);
              }
            }).finally(() => {
              if (mountedRef.current) setBusy(false);
            });
          },
        },
        React.createElement(
          "span",
          { className: "dsh-acp-quota-remain-row" },
          React.createElement(
            "span",
            {
              className: extra ? "dsh-acp-quota-remain " + extra : "dsh-acp-quota-remain",
              "data-tier": status === "ok" ? tier : undefined,
            },
            mainText,
          ),
          React.createElement(QuotaMark, { id }),
        ),
        tipElement,
      );
    }
    const QuotaChip = React && typeof React.memo === "function" ? React.memo(QuotaChipImpl) : QuotaChipImpl;

    function AcpQuotaHeaderChips(props) {
      useLang();
      const ids = useQuotaEnabledIds();
      useQuotaVisibility();
      useQuotaStatusRevision();
      const key = ids.join(",");
      const sessionId = props && props.sessionId;
      const useSession = props && props.useSession;
      const useSessions = props && props.useSessions;
      const useProjection = props && props.useProjection;
      const sessionRunning = typeof useSession === "function" ? Boolean(useSession((s) => Boolean(s && s.running))) : false;
      const currentPreset = typeof useProjection === "function" ? useProjection("agentPreset") : undefined;
      const sessionsInfo = typeof useSessions === "function"
        ? useSessions(buildRunningSessionsSignature)
        : "";
      const hasRunningSignal = typeof useSession === "function" || typeof useSessions === "function";
      const parsedSessions = parseRunningSessions(sessionsInfo);
      const runningFromSessions = parsedSessions.entries.length > 0;
      const unknownRunning = parsedSessions.unknown;
      const runningPresets = parsedSessions.presets.slice();
      const normalizedCurrentPreset = typeof currentPreset === "string" ? currentPreset.trim() : "";
      if (sessionRunning && normalizedCurrentPreset !== "") {
        runningPresets.push(normalizedCurrentPreset);
      }
      const running = hasRunningSignal ? runningFromSessions || sessionRunning : true;
      const activeIds = resolveActiveQuotaIds(ids, {
        hasRunningSignal,
        runningFromSessions,
        sessionRunning,
        unknownRunning,
        runningPresets,
        currentPreset,
      });
      const activeKey = activeIds.join(",");
      const lastActiveIdsRef = React.useRef(activeIds);
      const prevRunStateRef = React.useRef(null);
      if (prevRunStateRef.current === null) {
        prevRunStateRef.current = {
          sessionId,
          sessions: new Map(parsedSessions.entries.map((entry) => [entry.id, entry.preset])),
          currentRunning: sessionRunning,
          currentPreset: normalizedCurrentPreset,
        };
      }

      React.useEffect(() => {
        if (running) lastActiveIdsRef.current = activeIds;
      }, [running, activeKey]);

      React.useEffect(() => {
        if (ids.length === 0) return undefined;
        let alive = true;
        let online = true;
        try {
          if (typeof navigator !== "undefined" && navigator.onLine === false) online = false;
        } catch {}
        const loadMissing = () => {
          const missing = ids.filter((id) => getQuotaVisibility(id) !== "hide" && !quotaStoreAt[id]);
          if (missing.length === 0) return;
          const active = lastActiveIdsRef.current;
          const prioritized = [];
          const rest = [];
          for (const id of missing) (active.indexOf(id) !== -1 ? prioritized : rest).push(id);
          // 首屏/切会话时限制并发，避免同时开太多境外 TLS 隧道，也避开浏览器 6 连接上限。
          void loadQuotaManyLimited(prioritized.concat(rest));
        };
        // 首次打开时只补从没读过的 provider；空闲会话之间切换不重复回源。
        if (online) loadMissing();
        const onOnline = () => {
          online = true;
          if (!alive) return;
          loadMissing();
        };
        const onOffline = () => {
          online = false;
        };
        if (typeof window !== "undefined" && typeof window.addEventListener === "function") {
          window.addEventListener("online", onOnline);
          window.addEventListener("offline", onOffline);
        }
        return () => {
          alive = false;
          if (typeof window !== "undefined" && typeof window.removeEventListener === "function") {
            window.removeEventListener("online", onOnline);
            window.removeEventListener("offline", onOffline);
          }
        };
      }, [key]);

      React.useEffect(() => {
        const nextSessions = new Map(parsedSessions.entries.map((entry) => [entry.id, entry.preset]));
        const prev = prevRunStateRef.current;
        const stopped = [];
        if (prev !== null) {
          // 任一运行中的会话结束（即使还有其他会话仍在跑）都要补刷它对应的 provider。
          for (const [id, preset] of prev.sessions) {
            if (!nextSessions.has(id)) stopped.push(preset);
          }
          if (prev.sessionId === sessionId && prev.currentRunning && !sessionRunning) {
            stopped.push(prev.currentPreset);
          }
        }
        prevRunStateRef.current = {
          sessionId,
          sessions: nextSessions,
          currentRunning: sessionRunning,
          currentPreset: normalizedCurrentPreset,
        };
        if (!hasRunningSignal || stopped.length === 0) return;
        const unique = [];
        for (const preset of stopped) {
          if (unique.indexOf(preset) === -1) unique.push(preset);
        }
        const targets = quotaRefreshTargets(unique, ids, quotaAutoRefreshSkip);
        if (targets.length > 0) loadQuotaManyLimited(targets);
      }, [sessionId, sessionsInfo, sessionRunning, currentPreset, key]);

      if (ids.length === 0) return null;
      const visibleIds = ids.filter((id) => shouldShowQuotaChip(id, getQuotaVisibility(id), quotaStore[id], normalizedCurrentPreset));
      if (visibleIds.length === 0) return null;
      return React.createElement(
        "span",
        { className: "dsh-acp-quota-row" },
        visibleIds.map((id) => React.createElement(QuotaChip, { key: id, id }))
      );
    }

    function registerUiSlots(ctx) {
      if (!React) return;
      const slots = serviceOf(ctx, "slots");
      if (!slots || typeof slots.inject !== "function" || typeof slots.register !== "function") return;

      const stops = [];
      stops.push(slots.inject("conversation.composer.dock", () => slots.register(
        { name: "conversation.composer.dock", id: "acp-live-stats", order: 2 },
        AcpLiveStatsPill
      )));
      stops.push(slots.inject("plugins.bundle.config", () => slots.register(
        { name: "plugins.bundle.config", key: PLUGIN },
        AcpUpdatesPanel
      )));
      stops.push(slots.inject("conversation.session.header.utilities", () => slots.register(
        { name: "conversation.session.header.utilities", id: "acp-quota", order: -20 },
        AcpQuotaHeaderChips
      )));
      stops.push(slots.inject("conversation.session.header.utilities", () => slots.register(
        { name: "conversation.session.header.utilities", id: "acp-update-badge", order: -10 },
        AcpUpdateHeaderChip
      )));

      if (ctx && typeof ctx.effect === "function") {
        ctx.effect(() => () => {
          for (const stop of stops) {
            try { if (typeof stop === "function") stop(); } catch {}
          }
        }, "dsh-acp-client: ui slots");
      }
    }

    function mountUi(ctx) {
      if (!React) return;
      watchLocale(ctx);
      try { bindQuotaPresetWatch(ctx); } catch {}

      if (typeof document !== "undefined" && document.head) {
        const styleTag = document.createElement("style");
        styleTag.dataset.plugin = PLUGIN;
        styleTag.textContent = CSS;
        document.head.appendChild(styleTag);
        if (ctx && typeof ctx.effect === "function") {
          ctx.effect(() => () => {
            if (styleTag.isConnected) styleTag.remove();
          }, "dsh-acp-client: styles");
        }
      }

      if (ctx && typeof ctx.inject === "function") {
        ctx.inject(["slots"], (child) => registerUiSlots(child));
      } else {
        registerUiSlots(ctx);
      }

    }

    function apply(ctx) {
      refreshAgentListFromServer();
      try {
        if (ctx && typeof ctx.inject === "function") {
          ctx.inject(["modelDirectories", "sessions"], (child) => {
            if (child && typeof child.effect === "function") child.effect(() => bindScopedModelDirectories(child), "dsh-acp-client: model scope");
            else bindScopedModelDirectories(child);
          });
        } else {
          bindScopedModelDirectories(ctx);
        }
      } catch (err) {
        console.error("dsh-acp-client: model scope", err);
      }
      try {
        if (ctx && typeof ctx.inject === "function") {
          ctx.inject(["inputTriggers", "sessions"], (child) => {
            if (child && typeof child.effect === "function") child.effect(() => bindAcpSlashCommands(child), "dsh-acp-client: slash commands");
            else bindAcpSlashCommands(child);
          });
        } else {
          bindAcpSlashCommands(ctx);
        }
      } catch (err) {
        console.error("dsh-acp-client: slash commands", err);
      }
      try {
        if (ctx && typeof ctx.effect === "function") ctx.effect(() => bindFileLinkClicks(ctx), "dsh-acp-client: file links");
        else bindFileLinkClicks(ctx);
      } catch (err) {
        console.error("dsh-acp-client: file links", err);
      }
      try {
        mountUi(ctx);
      } catch (err) {
        console.error("dsh-acp-client: ui", err);
      }
      if (ctx && typeof ctx.effect === "function") {
        ctx.effect(() => () => {
          agentListListeners.clear();
          updateListeners.clear();
          langListeners.clear();
          quotaPresetListeners.clear();
          quotaVisibilityListeners.clear();
          quotaStatusListeners.clear();
          quotaClockListeners.clear();
          if (quotaVisibilityStorageBound) {
            try {
              if (typeof window !== "undefined" && typeof window.removeEventListener === "function") {
                window.removeEventListener("storage", onQuotaVisibilityStorage);
              }
            } catch {}
            quotaVisibilityStorageBound = false;
          }
          if (quotaClockTimer !== 0) {
            window.clearInterval(quotaClockTimer);
            quotaClockTimer = 0;
          }
          for (const id of Object.keys(quotaResetTimers)) {
            window.clearTimeout(quotaResetTimers[id]);
            delete quotaResetTimers[id];
          }
          for (const id of Object.keys(quotaResetTriggered)) {
            delete quotaResetTriggered[id];
          }
          for (const id of Object.keys(quotaChipMounts)) {
            delete quotaChipMounts[id];
          }
          quotaDeferredResets.clear();
          if (quotaResetVisibilityBound) {
            try {
              if (typeof document !== "undefined" && typeof document.removeEventListener === "function") {
                document.removeEventListener("visibilitychange", onQuotaResetVisibility);
              }
            } catch {}
            quotaResetVisibilityBound = false;
          }
          for (const id of Object.keys(quotaProviderListeners)) {
            delete quotaProviderListeners[id];
          }
          for (const id of Object.keys(quotaInflight)) delete quotaInflight[id];
          for (const id of Object.keys(quotaInflightForced)) delete quotaInflightForced[id];
          for (const id of Object.keys(quotaPendingForced)) delete quotaPendingForced[id];
          prewarmCooldowns.clear();
        });
      }
    }

    exports.apply = apply;
    exports.name = "dsh-acp-client-web";
    exports.DEFAULT_ACP_PROVIDERS = DEFAULT_ACP_PROVIDERS;
    exports.COMMANDS_PATH = COMMANDS_PATH;
    exports.MODELS_REFRESH_PATH = MODELS_REFRESH_PATH;
    exports.LIVE_STATS_PATH = LIVE_STATS_PATH;
    exports.UPDATES_PATH = UPDATES_PATH;
    exports.UPDATES_CHECK_PATH = UPDATES_CHECK_PATH;
    exports.UPDATES_APPLY_PATH = UPDATES_APPLY_PATH;
    exports.QUOTA_STATUS_PATH = QUOTA_STATUS_PATH;
    exports.PRESETS_PATH = PRESETS_PATH;
    exports._quotaInternals = {
      displayQuotaWindows,
      primaryQuotaWindow,
      formatQuotaRemain,
      computeQuotaTipPosition,
      QuotaChip,
      AcpQuotaHeaderChips,
      AcpUpdatesPanel,
      partitionUpdateAgentItems,
      shouldShowQuotaChip,
      getQuotaVisibility,
      setQuotaVisibility,
      setAllQuotaVisibility,
      loadQuotaOne,
      quotaAutoRefreshSkip,
      resolveActiveQuotaIds,
      quotaEnabledIds: () => quotaEnabledIds,
      quotaRefreshError,
      quotaStore,
      refreshQuotaEnabledIds,
      setQuotaEnabledIds,
      buildRunningSessionsSignature,
      parseRunningSessions,
      quotaRefreshTargets
    };
    exports.bindScopedModelDirectories = bindScopedModelDirectories;
    exports.bindAcpSlashCommands = bindAcpSlashCommands;
    exports.filterAcpCommands = filterAcpCommands;
    exports.formatAcpCommandCandidates = formatAcpCommandCandidates;
    exports.formatTps = formatTps;
    exports.formatCompactTokens = formatCompactTokens;
    exports.shouldShowLiveStats = shouldShowLiveStats;
    exports.computeRollupSessionTps = computeRollupSessionTps;
    exports.selectAcpDisplayTps = selectAcpDisplayTps;
    exports.replaceTpsInText = replaceTpsInText;
    exports.langFromCtx = langFromCtx;
    return module.exports;
  }
});
