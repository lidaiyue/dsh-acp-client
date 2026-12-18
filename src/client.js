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
      } catch {}
    }

    const PLUGIN = "dsh-acp-client";
    const AGENTS_PATH = "/plugins/dsh-acp-client/agents";
    const COMMANDS_PATH = "/plugins/dsh-acp-client/commands";
    const MODELS_REFRESH_PATH = "/plugins/dsh-acp-client/models/refresh";
    const LIVE_STATS_PATH = "/plugins/dsh-acp-client/live-stats";
    const UPDATES_PATH = "/plugins/dsh-acp-client/updates";
    const UPDATES_CHECK_PATH = "/plugins/dsh-acp-client/updates/check";
    const UPDATES_APPLY_PATH = "/plugins/dsh-acp-client/updates/apply";

    const LIVE_POLL_MS = 600;
    const PASSIVE_CHECK_DELAY_MS = 3000;
    const COMMAND_CLIENT_CACHE_TTL_MS = 15000;
    const COMMAND_FALLBACK_RETRY_MS = 3000;

    const DEFAULT_ACP_PROVIDERS = {
      codebuddy: "codebuddy",
      claude: "claude",
      codex: "codex",
      grok: "grok",
      agy: "agy",
      kimi: "kimi",
      glm: "glm",
      minimax: "minimax",
      qianwen: "qianwen"
    };

    const DEFAULT_ACP_AGENT_NAMES = {
      codebuddy: "CodeBuddy",
      claude: "Claude",
      codex: "Codex",
      grok: "Grok",
      agy: "Antigravity",
      kimi: "Kimi Code",
      glm: "GLM",
      minimax: "MiniMax Code",
      qianwen: "Qwen Code"
    };

    let acpProviders = Object.assign({}, DEFAULT_ACP_PROVIDERS);
    let acpAgentNames = Object.assign({}, DEFAULT_ACP_AGENT_NAMES);
    const agentListListeners = new Set();

    const COPY = {
      zh: {
        updatesNav: "ACP 更新",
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
        liveContextEst: "ACP 实时上下文占用（{used} / {size}）",
        pluginGroup: "插件本体",
        agentsGroup: "ACP Agent 与 CLI",
        close: "关闭",
        acpCommandsAllSection: "{name} 指令与技能",
        acpCommandsSection: "{name} 指令",
        acpSkillsSection: "{name} 技能",
        refreshAllModels: "刷新模型",
        refreshRowModels: "刷新模型",
        refreshingModels: "刷新中…",
        refreshModelsSummary: "已刷新 {ok}/{total} 个 Agent 的模型列表",
        refreshModelsFailed: "刷新模型失败"
      },
      en: {
        updatesNav: "ACP Updates",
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
        liveContextEst: "Live ACP context usage ({used} / {size})",
        pluginGroup: "Plugin",
        agentsGroup: "ACP Agents & CLIs",
        close: "Close",
        acpCommandsAllSection: "{name} Commands & Skills",
        acpCommandsSection: "{name} Commands",
        acpSkillsSection: "{name} Skills",
        refreshAllModels: "Refresh Models",
        refreshRowModels: "Refresh Models",
        refreshingModels: "Refreshing…",
        refreshModelsSummary: "Refreshed models for {ok}/{total} agents",
        refreshModelsFailed: "Failed to refresh models"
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
      ".dsh-acp-card-list { display: flex; flex-direction: column; border: 1px solid var(--dsw-alias-border-l2); border-radius: var(--dsw-radius-lg, 10px); background: var(--dsw-alias-bg-layer-1); overflow: hidden; }",
      ".dsh-acp-row { display: flex; align-items: center; justify-content: space-between; gap: 16px; padding: 12px 14px; border-bottom: 0.5px solid var(--dsw-alias-border-l2); }",
      ".dsh-acp-row:last-child { border-bottom: none; }",
      ".dsh-acp-row-main { min-width: 0; flex: 1; display: flex; flex-direction: column; gap: 3px; }",
      ".dsh-acp-row-actions { display: flex; align-items: center; gap: 6px; flex: none; }",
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
      '[class*="itemDesc"]:empty, [class*="cardDesc"]:empty { display: none; }'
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

    function notifyUpdates() {
      for (const fn of updateListeners) {
        try { fn(); } catch {}
      }
    }

    function applyReport(payload) {
      if (!payload || typeof payload !== "object") return;
      if (typeof payload.checkedAt === "number") updateState.checkedAt = payload.checkedAt;
      if (typeof payload.availableCount === "number") updateState.availableCount = payload.availableCount;
      if (Array.isArray(payload.items)) updateState.items = payload.items;
      updateState.status = "ready";
      updateState.error = "";
    }

    async function fetchUpdates(force) {
      if (typeof fetch !== "function") return null;
      if (inflightUpdateCheck && !force) return inflightUpdateCheck;
      updateState.status = "loading";
      updateState.error = "";
      notifyUpdates();

      const run = (force
        ? fetch(UPDATES_CHECK_PATH, {
            method: "POST",
            headers: { "Content-Type": "application/json", Accept: "application/json" },
            body: "{}",
            cache: "no-store"
          })
        : fetch(UPDATES_PATH, { headers: { Accept: "application/json" }, cache: "no-store" }))
        .then(async (res) => {
          const data = res ? await res.json().catch(() => null) : null;
          if (!res || !res.ok || !data || data.ok !== true) {
            throw new Error((data && data.error) || ("HTTP " + (res ? res.status : "error")));
          }
          applyReport(data);
          notifyUpdates();
          return data;
        })
        .catch((err) => {
          updateState.status = "error";
          updateState.error = err && err.message ? err.message : String(err);
          notifyUpdates();
          return null;
        })
        .finally(() => {
          if (inflightUpdateCheck === run) inflightUpdateCheck = null;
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
        const res = await fetch(UPDATES_APPLY_PATH, {
          method: "POST",
          headers: { "Content-Type": "application/json", Accept: "application/json" },
          body: JSON.stringify(isAll ? { all: true } : { targetId: String(targetIdOrAll) }),
          cache: "no-store"
        });
        const data = res ? await res.json().catch(() => null) : null;
        if (!res || !data) throw new Error("Empty response from updater");
        if (data.report) applyReport(data.report);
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
        const res = await fetch(MODELS_REFRESH_PATH, {
          method: "POST",
          headers: { "Content-Type": "application/json", Accept: "application/json" },
          body: JSON.stringify(body),
          cache: "no-store"
        });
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

    function shouldShowLiveStats(preset, sessionStats, contextPressure) {
      if (!isAcpProviderId(preset)) return { showSpeed: false, showContext: false };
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

    function refreshAgentListFromServer() {
      if (typeof fetch !== "function") return;
      fetch(AGENTS_PATH, { headers: { Accept: "application/json" }, cache: "no-store" })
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
            if (isAcpProviderId(nextPreset)) {
              void fetchCommands(sessionId, { refresh: true }).catch(() => {});
            }
          }
        });
        if (typeof stop === "function") presetUnsubs.set(sessionId, stop);
      };

      const fetchCommands = (sessionId, { refresh = false } = {}) => {
        if (disposed || typeof fetch !== "function" || isSubagentSession(sessions, sessionId)) {
          return Promise.resolve({ commands: [], agentName: "" });
        }
        watchSessionPreset(sessionId);
        const preset = presetOfSession(sessions, sessionId);
        if (!isAcpProviderId(preset)) {
          return Promise.resolve({ commands: [], agentName: "" });
        }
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
        const params = "sessionId=" + encodeURIComponent(String(sessionId))
          + "&agentId=" + encodeURIComponent(preset)
          + (cwd !== "" ? "&cwd=" + encodeURIComponent(cwd) : "")
          + (refresh ? "&refresh=1" : "");

        const entry = {
          preset,
          cwd,
          promise: null,
          settled: existing && existing.preset === preset ? existing.settled : null,
          fetchedAt: 0,
          abort
        };

        const promise = fetch(COMMANDS_PATH + "?" + params, {
          headers: { Accept: "application/json" },
          cache: "no-store",
          ...(abort ? { signal: abort.signal } : {})
        })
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
            entry.fetchedAt = source === "fallback"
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
          });

        entry.promise = promise;
        entries.set(sessionId, entry);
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
        warm(session) {
          if (!session || typeof session.sessionId !== "string" || session.sessionId === "") return;
          void fetchCommands(session.sessionId, { refresh: true }).catch(() => {});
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
            if (typeof sid === "string" && sid !== "") {
              invalidateSession(sid);
              void fetchCommands(sid, { refresh: true }).catch(() => {});
            }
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
          : groups.filter((g) => g && !isAcpProviderId(g.id));
        const nextFailures = scope.type === "acp"
          ? failures.filter((f) => f && f.id === scope.provider)
          : failures.filter((f) => f && !isAcpProviderId(f.id));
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
            const allowed = scope.type === "acp" ? provider === scope.provider : !isAcpProviderId(provider);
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
        try { models.directoryFor = original; } catch {}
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

    function parseFileUri(href) {
      if (typeof href !== "string" || !/^file:\/\//i.test(href.trim())) return undefined;
      let url;
      try { url = new URL(href.trim()); } catch { return undefined; }
      if (url.protocol !== "file:") return undefined;
      let pathname;
      try { pathname = decodeURIComponent(url.pathname); } catch { return undefined; }
      if (pathname === "" || /[\u0000-\u001f\u007f]/.test(pathname)) return undefined;

      let filePath;
      const host = url.hostname;
      if (host !== "" && host.toLowerCase() !== "localhost") filePath = "//" + host + pathname;
      else if (/^\/[A-Za-z]:(?:\/|$)/.test(pathname)) filePath = pathname.slice(1);
      else filePath = pathname;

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
      return line === undefined ? { path: filePath } : { path: filePath, line };
    }

    function encodePath(path) {
      return path.split("/").map((seg) => encodeURIComponent(seg).replace(/%3A/gi, ":")).join("/");
    }

    function fileAddressFor(sessionId, cwd, filePath) {
      const normalized = filePath.replace(/\\/g, "/");
      if (typeof sessionId !== "string" || sessionId === "") {
        const unc = normalized.startsWith("//");
        return "dsh-resource://file/absolute/" + (unc ? "/" : "") + encodePath(normalized.replace(/^\/+/, ""));
      }
      const isAbs = normalized.startsWith("/") || /^[A-Za-z]:[/\\]/.test(normalized) || normalized.startsWith("\\\\");
      const encSid = encodeURIComponent(sessionId).replace(/%3A/gi, ":");
      if (!isAbs) return "dsh-resource://file/session/" + encSid + "/" + encodePath(normalized.replace(/^(?:\.\/)+/, ""));
      const root = typeof cwd === "string" ? cwd.replace(/\\/g, "/").replace(/\/+$/, "") : "";
      if (root !== "" && normalized === root) return "dsh-resource://file/session/" + encSid + "/";
      if (root !== "" && normalized.startsWith(root + "/")) {
        return "dsh-resource://file/session/" + encSid + "/" + encodePath(normalized.slice(root.length + 1));
      }
      return "dsh-resource://file/session/" + encSid + "/" + encodePath(normalized);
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
      return { id: sessionId, cwd: entry && typeof entry.cwd === "string" ? entry.cwd : undefined };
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
        const address = fileAddressFor(session.id, session.cwd, parsed.path);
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

    function AcpUpdatesSectionIcon(props) {
      const size = (props && props.size) || 16;
      return React.createElement(UpdateArrowIcon, { size });
    }

    function AcpLiveStatsPill(props) {
      useLang();
      const sessionId = props && props.sessionId;
      const useProjection = props && props.useProjection;
      const useSession = props && props.useSession;

      const preset = typeof useProjection === "function" ? useProjection("agentPreset") : undefined;
      const sessionStats = typeof useProjection === "function" ? useProjection("sessionStats") : undefined;
      const contextPressure = typeof useProjection === "function" ? useProjection("contextPressure") : undefined;
      const running = typeof useSession === "function" ? Boolean(useSession((s) => Boolean(s && s.running))) : false;

      const gate = shouldShowLiveStats(preset, sessionStats, contextPressure);
      const activeNeed = Boolean(sessionId && (gate.showSpeed || gate.showContext));

      const [stats, setStats] = React.useState(null);
      const prevRunningRef = React.useRef(running);
      const prevSessionRef = React.useRef(sessionId);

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

        const poll = () => {
          if (!alive) return;
          if (typeof document !== "undefined" && document.visibilityState === "hidden") return;
          fetch(LIVE_STATS_PATH + "?sessionId=" + encodeURIComponent(String(sessionId)), {
            headers: { Accept: "application/json" },
            cache: "no-store"
          })
            .then((res) => (res && res.ok ? res.json() : null))
            .then((payload) => {
              if (!alive || !payload || payload.ok !== true) return;
              setStats(payload.stats || null);
            })
            .catch(() => {});
        };

        poll();
        if (running && typeof setInterval === "function") {
          timer = setInterval(poll, LIVE_POLL_MS);
        }
        return () => {
          alive = false;
          if (timer) clearInterval(timer);
        };
      }, [activeNeed, sessionId, running]);

      React.useEffect(() => {
        const wasRunning = prevRunningRef.current;
        prevRunningRef.current = running;
        if (wasRunning && !running && activeNeed && typeof fetch === "function") {
          fetch(LIVE_STATS_PATH + "?sessionId=" + encodeURIComponent(String(sessionId)), {
            headers: { Accept: "application/json" },
            cache: "no-store"
          })
            .then((res) => (res && res.ok ? res.json() : null))
            .then((payload) => {
              if (payload && payload.ok === true) setStats(payload.stats || null);
            })
            .catch(() => {});
        }
      }, [running, activeNeed, sessionId]);

      if (!activeNeed || !stats) return null;

      const showTpsPill = gate.showSpeed && typeof stats.tps === "number" && Number.isFinite(stats.tps) && stats.tps > 0;
      const showCtxPill = gate.showContext && typeof stats.contextPercent === "number" && Number.isFinite(stats.contextPercent);
      if (!showTpsPill && !showCtxPill) return null;

      const radius = 5.5;
      const circumference = 2 * Math.PI * radius;
      const pct = showCtxPill ? Math.max(0, Math.min(100, stats.contextPercent)) : 0;

      return React.createElement(
        "span",
        { className: "dsh-acp-pill-group", "data-acp-live-stats": "true" },
        showTpsPill
          ? React.createElement(
              "span",
              {
                className: "dsh-acp-stat-pill",
                title: tr("liveSpeedEst")
              },
              React.createElement(GaugeIcon, null),
              React.createElement("span", null, "~" + formatTps(stats.tps) + " tok/s")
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

    function AcpUpdatesPanel(props) {
      useLang();
      const state = useUpdatesStore();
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

      const renderRow = (item) => {
        const tag = statusTagProps(item);
        const updating = state.updatingIds.has(item.id);
        const rowResult = state.resultsById[item.id];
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
              React.createElement("span", { className: "dsh-acp-row-name" }, item.name || item.id),
              React.createElement("span", { className: tag.cls }, tag.text)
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
          (canRefreshModels || canClick)
            ? React.createElement(
                "div",
                { className: "dsh-acp-row-actions" },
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
        agentItems.length > 0
          ? React.createElement("div", { className: "dsh-acp-group-title" }, tr("agentsGroup"))
          : null,
        agentItems.length > 0
          ? React.createElement("div", { className: "dsh-acp-card-list" }, agentItems.map(renderRow))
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

    function registerUiSlots(ctx) {
      if (!React) return;
      const slots = serviceOf(ctx, "slots");
      if (!slots || typeof slots.inject !== "function" || typeof slots.register !== "function") return;

      const stops = [];
      stops.push(slots.inject("conversation.composer.dock", () => slots.register(
        { name: "conversation.composer.dock", id: "acp-live-stats", order: 2 },
        AcpLiveStatsPill
      )));
      stops.push(slots.inject("settings.section", () => slots.register(
        { name: "settings.section", id: "acp-updates", order: 26, label: () => tr("updatesNav") },
        AcpUpdatesPanel
      )));
      stops.push(slots.inject("settings.section.icon", () => slots.register(
        { name: "settings.section.icon", id: "acp-updates" },
        AcpUpdatesSectionIcon
      )));
      stops.push(slots.inject("plugins.bundle.config", () => slots.register(
        { name: "plugins.bundle.config", key: PLUGIN },
        AcpUpdatesPanel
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

      if (typeof setTimeout === "function") {
        const timer = setTimeout(() => {
          try {
            if (typeof document !== "undefined" && document.visibilityState === "hidden") return;
          } catch {}
          void fetchUpdates(false);
        }, PASSIVE_CHECK_DELAY_MS);
        if (timer && typeof timer.unref === "function") timer.unref();
        if (ctx && typeof ctx.effect === "function") {
          ctx.effect(() => () => {
            try { clearTimeout(timer); } catch {}
          }, "dsh-acp-client: update check timer");
        }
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
        });
      }
    }

    exports.apply = apply;
    exports.name = "dsh-acp-client-web";
    exports.DEFAULT_ACP_PROVIDERS = DEFAULT_ACP_PROVIDERS;
    exports.AGENTS_PATH = AGENTS_PATH;
    exports.COMMANDS_PATH = COMMANDS_PATH;
    exports.MODELS_REFRESH_PATH = MODELS_REFRESH_PATH;
    exports.LIVE_STATS_PATH = LIVE_STATS_PATH;
    exports.UPDATES_PATH = UPDATES_PATH;
    exports.UPDATES_CHECK_PATH = UPDATES_CHECK_PATH;
    exports.UPDATES_APPLY_PATH = UPDATES_APPLY_PATH;
    exports.bindScopedModelDirectories = bindScopedModelDirectories;
    exports.bindAcpSlashCommands = bindAcpSlashCommands;
    exports.filterAcpCommands = filterAcpCommands;
    exports.formatAcpCommandCandidates = formatAcpCommandCandidates;
    exports.parseFileUri = parseFileUri;
    exports.formatTps = formatTps;
    exports.formatCompactTokens = formatCompactTokens;
    exports.shouldShowLiveStats = shouldShowLiveStats;
    exports.langFromCtx = langFromCtx;
    return module.exports;
  }
});
