window.__ModuleLoader__.load({
  id: "dsh-acp-client",
  factory: (require) => {
    var module = { exports: {} };
    var exports = module.exports;

    let React = null;
    try {
      React = require("react");
      if (React === null || typeof React !== "object") React = null;
      else if (React.useState === undefined && React.default !== undefined && typeof React.default === "object") {
        React = React.default;
      }
    } catch {}

    let primitives = null;
    try {
      primitives = require("@deepseek-ai/dsh-client-ui-primitives");
      if (primitives !== null && typeof primitives === "object" && primitives.default !== undefined) {
        if (primitives.IconGlobeOutlineRegular === undefined) primitives = primitives.default;
      }
    } catch {}

    const PLUGIN = "dsh-acp-client";
    const HIDDEN_ATTR = "data-dsh-acp-hidden";
    const FENCE_LANG = "dsh-acp-tool";
    const FENCE_LANGS = ["dsh-acp-tool", "dsh-acp-plan", "dsh-acp-notice", "dsh-acp-subagent", "dsh-acp-elicit"];
    const FENCE_SLOT = "conversation.chat.markdown.fence";
    const FENCE_LAYER_ID = "dsh-acp-client/fence/tool";
    const MODE_SLOT = "conversation.input.left";
    const MODE_LAYER_ID = "dsh-acp-client/composer/mode";
    const FENCE_LOG_PREFIX = "[dsh-acp-client]";
    const PERMISSION_PATH = "/plugins/dsh-acp-client/permission";
    const ELICITATION_PATH = "/plugins/dsh-acp-client/elicitation";
    const MODE_PATH = "/plugins/dsh-acp-client/mode";
    const AGENTS_PATH = "/plugins/dsh-acp-client/agents";

    /* acp-agents:begin */
    const DEFAULT_ACP_PROVIDERS = {
      codebuddy: "codebuddy",
      claude: "claude",
      codex: "codex",
      grok: "grok",
      agy: "agy"
    };
    /* acp-agents:end */

    let acpProviders = Object.assign({}, DEFAULT_ACP_PROVIDERS);
    const agentListListeners = new Set();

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
          for (let i = 0; i < payload.agents.length; i++) {
            const item = payload.agents[i];
            if (item && typeof item.id === "string" && item.id.trim() !== "") {
              next[item.id.trim()] = typeof item.provider === "string" && item.provider.trim() !== ""
                ? item.provider.trim()
                : item.id.trim();
            }
          }
          if (Object.keys(next).length === 0) return;
          acpProviders = next;
          agentListListeners.forEach((fn) => {
            try { fn(acpProviders); } catch {}
          });
        })
        .catch(() => {});
    }

    /* process-summary:begin */
    const LIVE_STATUSES = new Set(["等待中", "进行中"]);
    const MIDDLE_DOT = " · ";

    function isBlank(value) {
      return typeof value !== "string" || value.trim() === "";
    }

    function normalizeName(title) {
      const raw = String(title ?? "");
      const cut = raw.split("：")[0].split(":")[0].trim();
      return cut.toLowerCase().replace(/[_\-\s]+/g, "");
    }

    function classifyToolKind(title) {
      const raw = String(title ?? "");
      const key = normalizeName(raw);
      if (
        /webfetch|webbrowse|webbrowser|openurl|httpget/.test(key)
        || /web\s*fetch/i.test(raw)
        || key === "fetch"
      ) {
        return "fetch";
      }
      if (
        /websearch|googlesearch/.test(key)
        || /web\s*search/i.test(raw)
        || key === "search"
        || /^search/.test(key)
        || key.endsWith("search")
      ) {
        return "search";
      }
      if (
        /^(read|readfile|readfiles|readimage|view)$/.test(key)
        || /^read\b/i.test(String(title ?? "").trim())
      ) {
        return "read";
      }
      if (
        /^(write|edit|strreplace|applypatch|createfile|writefile|editfile|applyedit|deletefile)$/.test(key)
        || /^(write|edit)\b/i.test(String(title ?? "").trim())
      ) {
        return "edit";
      }
      if (
        /^(shell|bash|zsh|sh|execute|exec|command|cmd|terminal|runcommand|run)$/.test(key)
        || /^(shell|bash|execute)\b/i.test(String(title ?? "").trim())
      ) {
        return "shell";
      }
      return "other";
    }

    function isLiveStatus(status) {
      return LIVE_STATUSES.has(String(status ?? "").trim());
    }

    function toolsAreLive(tools) {
      if (!Array.isArray(tools)) return false;
      return tools.some((tool) => isLiveStatus(tool && tool.status));
    }

    function plural(n, one, many) {
      return n === 1 ? one : many;
    }

    function liveLabel(kind, lang) {
      const en = lang === "en";
      switch (kind) {
        case "search":
          return en ? "Searching the web" : "正在搜索网页";
        case "fetch":
          return en ? "Visiting web pages" : "正在访问网页";
        case "read":
          return en ? "Reading files" : "正在读取文件";
        case "edit":
          return en ? "Editing files" : "正在编辑文件";
        case "shell":
          return en ? "Running commands" : "正在运行命令";
        default:
          return en ? "Calling tools" : "正在调用工具";
      }
    }

    function donePhrase(kind, count, lang) {
      const n = count;
      if (lang === "en") {
        switch (kind) {
          case "web":
            return `Retrieved ${n} web ${plural(n, "page", "pages")}`;
          case "read":
            return `Read ${n} ${plural(n, "file", "files")}`;
          case "edit":
            return `Edited ${n} ${plural(n, "file", "files")}`;
          case "shell":
            return `Ran ${n} ${plural(n, "command", "commands")}`;
          default:
            return `Called ${n} ${plural(n, "tool", "tools")}`;
        }
      }
      switch (kind) {
        case "web":
          return `获取了 ${n} 个网页`;
        case "read":
          return `读取了 ${n} 个文件`;
        case "edit":
          return `编辑了 ${n} 个文件`;
        case "shell":
          return `执行了 ${n} 条命令`;
        default:
          return `调用了 ${n} 个工具`;
      }
    }

    function countKinds(tools) {
      const counts = { search: 0, fetch: 0, read: 0, edit: 0, shell: 0, other: 0 };
      for (const tool of tools) {
        const kind = classifyToolKind(tool && tool.title);
        counts[kind] = (counts[kind] ?? 0) + 1;
      }
      return counts;
    }

    function formatDuration(seconds) {
      if (typeof seconds !== "number" || !Number.isFinite(seconds) || seconds < 0) return "";
      const rounded = Math.round(seconds);
      return `${rounded}s`;
    }

    function summarizeTools(tools, lang = "zh", options = {}) {
      const list = Array.isArray(tools) ? tools : [];
      if (list.length === 0) return "";
      const locale = lang === "en" ? "en" : "zh";
      const counts = countKinds(list);
      const web = counts.search + counts.fetch;
      let title;
      if (toolsAreLive(list)) {
        const parts = [];
        if (counts.search > 0) parts.push(liveLabel("search", locale));
        if (counts.fetch > 0) parts.push(liveLabel("fetch", locale));
        if (counts.read > 0) parts.push(liveLabel("read", locale));
        if (counts.edit > 0) parts.push(liveLabel("edit", locale));
        if (counts.shell > 0) parts.push(liveLabel("shell", locale));
        if (counts.other > 0) parts.push(liveLabel("other", locale));
        if (parts.length === 0) parts.push(liveLabel("other", locale));
        title = parts.join(MIDDLE_DOT);
      } else {
        const parts = [];
        if (web > 0) parts.push(donePhrase("web", web, locale));
        if (counts.read > 0) parts.push(donePhrase("read", counts.read, locale));
        if (counts.edit > 0) parts.push(donePhrase("edit", counts.edit, locale));
        if (counts.shell > 0) parts.push(donePhrase("shell", counts.shell, locale));
        if (counts.other > 0) parts.push(donePhrase("other", counts.other, locale));
        if (parts.length === 0) parts.push(donePhrase("other", list.length, locale));
        title = parts.join(MIDDLE_DOT);
      }
      const duration = !isBlank(options && options.durationText)
        ? String(options.durationText).trim()
        : formatDuration(options && options.durationSeconds);
      if (duration !== "") title = `${title} ${duration}`;
      return title;
    }
    /* process-summary:end */

    const CSS = [
      "[data-dsh-acp-hidden=\"1\"] {",
      "  display: none !important;",
      "}",
      "[data-chat-flow] [class*='_markdown_']:has(> [class*='_fenceSeat_']:only-child [data-dsh-acp-fence]:empty) {",
      "  display: none !important;",
      "}",
      ".dsh-acp-process {",
      "  margin: 0 0 0.6em;",
      "  color: var(--dsw-alias-label-caption, var(--dsw-alias-label-secondary, #8a8a8a));",
      "  font: inherit;",
      "  font-size: 13px;",
      "  line-height: 1.5;",
      "}",
      ".dsh-acp-process-toggle {",
      "  box-sizing: border-box;",
      "  display: inline-flex;",
      "  align-items: center;",
      "  gap: 6px;",
      "  max-width: 100%;",
      "  margin: 0;",
      "  padding: 0;",
      "  border: 0;",
      "  background: transparent;",
      "  color: inherit;",
      "  font: inherit;",
      "  text-align: start;",
      "  cursor: pointer;",
      "}",
      ".dsh-acp-process-toggle:focus-visible {",
      "  outline: 2px solid var(--dsw-alias-border-l2, currentColor);",
      "  outline-offset: 2px;",
      "}",
      ".dsh-acp-process-chevron,",
      ".dsh-acp-process-icon {",
      "  display: inline-flex;",
      "  align-items: center;",
      "  justify-content: center;",
      "  flex: none;",
      "  width: 14px;",
      "  height: 14px;",
      "  color: inherit;",
      "}",
      ".dsh-acp-process-chevron svg,",
      ".dsh-acp-process-icon svg {",
      "  display: block;",
      "}",
      ".dsh-acp-process-chevron {",
      "  transition: transform 0.15s ease;",
      "}",
      ".dsh-acp-process[data-open=\"true\"] .dsh-acp-process-chevron {",
      "  transform: rotate(90deg);",
      "}",
      ".dsh-acp-process-title {",
      "  min-width: 0;",
      "  font-weight: 400;",
      "}",
      ".dsh-acp-process-body {",
      "  display: none;",
      "  flex-direction: column;",
      "  gap: 2px;",
      "  margin: 4px 0 0 20px;",
      "}",
      ".dsh-acp-process[data-open=\"true\"] .dsh-acp-process-body {",
      "  display: flex;",
      "}",
      ".dsh-acp-process-row {",
      "  min-width: 0;",
      "  overflow-wrap: anywhere;",
      "  color: inherit;",
      "}",
      ".dsh-acp-process-row-main {",
      "  display: flex;",
      "  align-items: baseline;",
      "  gap: 8px;",
      "  min-width: 0;",
      "}",
      ".dsh-acp-process-row-title {",
      "  min-width: 0;",
      "  overflow-wrap: anywhere;",
      "}",
      ".dsh-acp-process-row-status {",
      "  flex: none;",
      "  color: var(--dsw-alias-label-caption, var(--dsw-alias-label-secondary, #8a8a8a));",
      "  font-size: 12px;",
      "}",
      ".dsh-acp-process-row[data-status=failed] .dsh-acp-process-row-status {",
      "  color: var(--dsw-alias-state-error-primary, #e34b4b);",
      "}",
      ".dsh-acp-process-row-options {",
      "  display: flex;",
      "  flex-direction: column;",
      "  gap: 6px;",
      "  margin-top: 4px;",
      "}",
      ".dsh-acp-tool {",
      "  box-sizing: border-box;",
      "  margin: 0 0 0.6em;",
      "  padding: 8px 10px;",
      "  border: 1px solid var(--dsw-alias-border-l2, rgba(127,127,127,.28));",
      "  border-radius: 8px;",
      "  background: var(--dsw-alias-bg-layer-1, transparent);",
      "  color: var(--dsw-alias-label-primary, inherit);",
      "  font: inherit;",
      "  font-size: 13px;",
      "  line-height: 1.5;",
      "}",
      ".dsh-acp-tool-row {",
      "  display: flex;",
      "  align-items: baseline;",
      "  gap: 8px;",
      "  min-width: 0;",
      "}",
      ".dsh-acp-tool-title {",
      "  min-width: 0;",
      "  font-weight: 500;",
      "  overflow-wrap: anywhere;",
      "}",
      ".dsh-acp-tool-status {",
      "  flex: none;",
      "  color: var(--dsw-alias-label-caption, var(--dsw-alias-label-secondary, #8a8a8a));",
      "  font-size: 12px;",
      "}",
      ".dsh-acp-tool[data-status=failed] .dsh-acp-tool-status {",
      "  color: var(--dsw-alias-state-error-primary, #e34b4b);",
      "}",
      ".dsh-acp-tool[data-status=cancelled] .dsh-acp-tool-status,",
      ".dsh-acp-tool[data-status=completed] .dsh-acp-tool-status {",
      "  color: var(--dsw-alias-label-secondary, #8a8a8a);",
      "}",
      ".dsh-acp-tool-summary {",
      "  margin-top: 2px;",
      "  color: var(--dsw-alias-label-secondary, #8a8a8a);",
      "  font-size: 12px;",
      "  overflow-wrap: anywhere;",
      "}",
      ".dsh-acp-tool-error {",
      "  margin-top: 4px;",
      "  color: var(--dsw-alias-state-error-primary, #e34b4b);",
      "  font-size: 12px;",
      "  overflow-wrap: anywhere;",
      "}",
      ".dsh-acp-tool-options {",
      "  display: flex;",
      "  flex-direction: column;",
      "  gap: 6px;",
      "  margin-top: 8px;",
      "  padding-top: 8px;",
      "  border-top: 1px solid var(--dsw-alias-border-l2, rgba(127,127,127,.28));",
      "}",
      ".dsh-acp-tool-reason {",
      "  color: var(--dsw-alias-label-secondary, #8a8a8a);",
      "  font-size: 12px;",
      "  overflow-wrap: anywhere;",
      "}",
      ".dsh-acp-tool-actions {",
      "  display: flex;",
      "  flex-wrap: wrap;",
      "  gap: 6px;",
      "}",
      ".dsh-acp-tool-option {",
      "  box-sizing: border-box;",
      "  margin: 0;",
      "  padding: 3px 10px;",
      "  border: 1px solid var(--dsw-alias-border-l2, rgba(127,127,127,.28));",
      "  border-radius: 6px;",
      "  background: var(--dsw-alias-bg-layer-1, transparent);",
      "  color: inherit;",
      "  font: inherit;",
      "  font-size: 12px;",
      "  line-height: 20px;",
      "  cursor: pointer;",
      "}",
      ".dsh-acp-tool-option:hover {",
      "  background: var(--dsw-alias-interactive-bg-hover, rgba(127,127,127,.12));",
      "}",
      ".dsh-acp-tool-option:disabled {",
      "  opacity: .55;",
      "  cursor: progress;",
      "}",
      ".dsh-acp-tool-option[data-kind=allow_once],",
      ".dsh-acp-tool-option[data-kind=allow_always] {",
      "  border-color: var(--dsw-alias-brand-primary, #3b82f6);",
      "}",
      ".dsh-acp-tool-option[data-kind=allow_once] {",
      "  background: var(--dsw-alias-brand-primary, #3b82f6);",
      "  color: var(--dsw-alias-label-on-brand, #fff);",
      "}",
      ".dsh-acp-card {",
      "  margin: 0 0 0.6em;",
      "  color: var(--dsw-alias-label-caption, var(--dsw-alias-label-secondary, #8a8a8a));",
      "  font: inherit;",
      "  font-size: 13px;",
      "  line-height: 1.5;",
      "}",
      ".dsh-acp-card-title {",
      "  font-weight: 550;",
      "  color: var(--dsw-alias-label-primary, inherit);",
      "}",
      ".dsh-acp-diff, .dsh-acp-output, .dsh-acp-preview {",
      "  margin: 6px 0 0;",
      "  max-height: 16em;",
      "  overflow: auto;",
      "  padding: 8px;",
      "  border: 1px solid var(--dsw-alias-stroke-default, rgba(127,127,127,.25));",
      "  border-radius: 6px;",
      "  background: var(--dsw-alias-bg-secondary, rgba(127,127,127,.06));",
      "  font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;",
      "  font-size: 12px;",
      "  white-space: pre-wrap;",
      "  word-break: break-word;",
      "}",
      ".dsh-acp-diff-path {",
      "  margin: 8px 0 0;",
      "  color: var(--dsw-alias-label-secondary, #8a8a8a);",
      "}",
      ".dsh-acp-form, .dsh-acp-questions {",
      "  display: flex;",
      "  flex-direction: column;",
      "  gap: 8px;",
      "  margin: 8px 0 0;",
      "}",
      ".dsh-acp-field {",
      "  display: flex;",
      "  flex-direction: column;",
      "  gap: 4px;",
      "}",
      ".dsh-acp-field label, .dsh-acp-question-title {",
      "  color: var(--dsw-alias-label-primary, inherit);",
      "}",
      ".dsh-acp-field input, .dsh-acp-field textarea, .dsh-acp-field select {",
      "  box-sizing: border-box;",
      "  width: 100%;",
      "  padding: 4px 8px;",
      "  border: 1px solid var(--dsw-alias-stroke-default, rgba(127,127,127,.3));",
      "  border-radius: 6px;",
      "  background: var(--dsw-alias-bg-primary, transparent);",
      "  color: inherit;",
      "  font: inherit;",
      "}",
      ".dsh-acp-choice {",
      "  display: flex;",
      "  align-items: flex-start;",
      "  gap: 6px;",
      "}",
      ".dsh-acp-child {",
      "  margin: 4px 0 0 12px;",
      "}",
      ".dsh-acp-plan-entry, .dsh-acp-child-row {",
      "  display: flex;",
      "  gap: 8px;",
      "  margin: 2px 0;",
      "}",
      ".dsh-acp-mode-select {",
      "  box-sizing: border-box;",
      "  height: 28px;",
      "  max-width: 140px;",
      "  padding: 0 8px;",
      "  border: 1px solid var(--dsw-alias-border-l2, rgba(127,127,127,.28));",
      "  border-radius: 999px;",
      "  background: transparent;",
      "  color: var(--dsw-alias-label-secondary, inherit);",
      "  font: inherit;",
      "  font-size: 12px;",
      "  cursor: pointer;",
      "}",
      ".dsh-acp-mode-select:hover {",
      "  background: var(--dsw-alias-interactive-bg-hover, rgba(127,127,127,.1));",
      "}"
    ].join("\n");

    const CHEVRON_SVG = '<svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M6 3.5 L11 8 L6 12.5"/></svg>';
    const GLOBE_SVG = '<svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"><circle cx="8" cy="8" r="5.2"/><path d="M2.8 8h10.4M8 2.8c1.5 1.8 2.2 3.5 2.2 5.2S9.5 11.4 8 13.2C6.5 11.4 5.8 9.7 5.8 8S6.5 4.6 8 2.8z"/></svg>';

    function langOf(ctx) {
      try {
        const loc = ctx && typeof ctx.get === "function" ? ctx.get("locale") : undefined;
        const snap = loc && typeof loc.getSnapshot === "function" ? loc.getSnapshot() : undefined;
        const id = snap && (snap.id || snap.locale || snap.language);
        if (typeof id === "string" && id.indexOf("zh") === 0) return "zh";
        if (typeof id === "string" && id.indexOf("en") === 0) return "en";
      } catch {}
      try {
        if (String(window.navigator.language || "").indexOf("zh") === 0) return "zh";
      } catch {}
      return "zh";
    }

    function iconComponent(name) {
      if (primitives === null || typeof primitives !== "object") return null;
      const value = primitives[name];
      return typeof value === "function" || (value && typeof value === "object") ? value : null;
    }

    /**
     * A view of `target` where `overrides` win and every other member is
     * forwarded (functions bound to `target`).
     */
    function forwardingProxy(target, overrides) {
      if (!target || typeof target !== "object") return target;
      const bound = new Map();
      return new Proxy(target, {
        get(object, prop) {
          if (typeof prop === "string" && Object.prototype.hasOwnProperty.call(overrides, prop)) {
            return overrides[prop];
          }
          const value = Reflect.get(object, prop, object);
          if (typeof value !== "function") return value;
          let fn = bound.get(prop);
          if (fn === undefined) {
            fn = value.bind(object);
            bound.set(prop, fn);
          }
          return fn;
        }
      });
    }

    function iconFor(kind, role) {
      if (role === "chevron") {
        return iconComponent("IconChevronRightOutlineRegular");
      }
      if (kind === "web" || kind === "search" || kind === "fetch") {
        return iconComponent("IconGlobeOutlineRegular") || iconComponent("IconSearchOutlineRegular");
      }
      if (kind === "edit" || kind === "read") {
        return iconComponent("IconEditOutlineRegular");
      }
      return iconComponent("IconCodeOutlineRegular") || iconComponent("IconGlobeOutlineRegular");
    }

    function renderIconSpan(className, kind, role) {
      const h = React.createElement;
      const Icon = iconFor(kind, role);
      if (Icon) {
        return h("span", { className, "aria-hidden": "true" }, h(Icon, { size: 14 }));
      }
      return h("span", {
        className,
        "aria-hidden": "true",
        dangerouslySetInnerHTML: { __html: role === "chevron" ? CHEVRON_SVG : GLOBE_SVG }
      });
    }

    function leadingKind(tools) {
      const counts = { search: 0, fetch: 0, read: 0, edit: 0, shell: 0, other: 0 };
      for (const tool of tools) {
        const kind = classifyToolKind(tool && tool.title);
        counts[kind] += 1;
      }
      if (counts.search + counts.fetch > 0) return "web";
      if (counts.read > 0) return "read";
      if (counts.edit > 0) return "edit";
      if (counts.shell > 0) return "shell";
      return "other";
    }

    function typographicHost(el) {
      if (!el || typeof el.closest !== "function") return el;
      const marked = el.closest("[data-dsh-acp-host]");
      if (marked) return marked;
      const parent = el.parentElement;
      const doc = typeof document !== "undefined" ? document : null;
      if (parent === null || parent === undefined || (doc && (parent === doc.body || parent === doc.documentElement))) return el;
      if (typeof parent.setAttribute === "function") parent.setAttribute("data-dsh-acp-host", "1");
      return parent;
    }

    const TOOL_STATUS_ZH = {
      pending: "等待中",
      in_progress: "进行中",
      completed: "已完成",
      failed: "失败",
      cancelled: "已取消"
    };
    const TOOL_STATUS_EN = {
      pending: "pending",
      in_progress: "in progress",
      completed: "completed",
      failed: "failed",
      cancelled: "cancelled"
    };

    function cardStatusLabel(status, lang) {
      if (typeof status !== "string" || status.trim() === "") return "";
      const table = lang === "en" ? TOOL_STATUS_EN : TOOL_STATUS_ZH;
      const trimmed = status.trim();
      return Object.prototype.hasOwnProperty.call(table, trimmed) ? table[trimmed] : trimmed;
    }

    function parseSnapshotLine(line) {
      if (typeof line !== "string") return null;
      const trimmed = line.trim();
      if (trimmed === "" || trimmed.charAt(0) !== "{") return null;
      try {
        const value = JSON.parse(trimmed);
        if (!value || typeof value !== "object" || Array.isArray(value)) return null;
        if (typeof value.toolCallId !== "string" && typeof value.title !== "string" && typeof value.type !== "string") return null;
        return value;
      } catch {
        return null;
      }
    }

    function latestSnapshotFromCode(code) {
      if (typeof code !== "string" || code.length === 0) return null;
      if (code.indexOf("{") === -1) return null;
      let end = code.length;
      while (end > 0) {
        const nl = code.lastIndexOf("\n", end - 1);
        const line = nl === -1 ? code.slice(0, end) : code.slice(nl + 1, end);
        const snapshot = parseSnapshotLine(line);
        if (snapshot !== null) return snapshot;
        if (nl === -1) break;
        end = nl;
      }
      return null;
    }

    function optionLabelOf(option, lang) {
      if (!option || typeof option !== "object") return lang === "en" ? "Option" : "选项";
      if (typeof option.name === "string" && option.name.trim() !== "") return option.name.trim();
      const kind = typeof option.kind === "string" ? option.kind : "";
      if (lang === "en") {
        if (kind === "allow_once") return "Allow once";
        if (kind === "allow_always") return "Always allow";
        if (kind === "reject_once") return "Reject";
        if (kind === "reject_always") return "Always reject";
        return "Option";
      }
      if (kind === "allow_once") return "允许一次";
      if (kind === "allow_always") return "始终允许";
      if (kind === "reject_once") return "拒绝";
      if (kind === "reject_always") return "始终拒绝";
      return "选项";
    }

    function formatAnswerError(err, lang) {
      const reason = err && err.message ? String(err.message) : "failed";
      if (reason === "missing") {
        return lang === "en" ? "This request has already expired or finished." : "该请求已过期或已完成。";
      }
      return lang === "en" ? ("Failed to submit: " + reason) : ("提交失败：" + reason);
    }

    function snapshotStoreKey(snapshot) {
      if (!snapshot || typeof snapshot !== "object") return "";
      const type = snapshot.type;
      if (type === "plan" && typeof snapshot.planId === "string" && snapshot.planId.trim() !== "") return "plan:" + snapshot.planId.trim();
      if (type === "subagent" && snapshot.id !== undefined && String(snapshot.id).trim() !== "") return "subagent:" + String(snapshot.id).trim();
      if (type === "elicitation" && snapshot.id !== undefined && String(snapshot.id).trim() !== "") return "elicitation:" + String(snapshot.id).trim();
      if ((type === "notice" || type === "compaction") && snapshot.id !== undefined && String(snapshot.id).trim() !== "") {
        return "notice:" + String(snapshot.id).trim();
      }
      if (typeof snapshot.toolCallId === "string" && snapshot.toolCallId.trim() !== "") return snapshot.toolCallId.trim();
      if (snapshot.permission && snapshot.permission.id !== undefined && snapshot.permission.id !== null) {
        return "permission:" + String(snapshot.permission.id);
      }
      return "";
    }

    function isClusterableSnapshot(snapshot) {
      const type = snapshot && snapshot.type;
      return !type || type === "tool";
    }

    const MAX_LATEST_KEYS = 500;
    const MAX_CLUSTERS = 200;
    const latestByKey = new Map();
    const latestListenersByKey = new Map();
    const domClusterIds = new WeakMap();
    let domClusterSeq = 0;

    function addLatestListener(key, fn) {
      if (!key || typeof fn !== "function") return () => {};
      let set = latestListenersByKey.get(key);
      if (set === undefined) {
        set = new Set();
        latestListenersByKey.set(key, set);
      }
      set.add(fn);
      return () => {
        const current = latestListenersByKey.get(key);
        if (!current) return;
        current.delete(fn);
        if (current.size === 0) latestListenersByKey.delete(key);
      };
    }

    function normalizeClusterScope(clusterKey) {
      if (typeof clusterKey === "string") return clusterKey.trim();
      if (clusterKey && typeof clusterKey === "object") {
        let id = domClusterIds.get(clusterKey);
        if (id === undefined) {
          domClusterSeq += 1;
          id = "dom:" + domClusterSeq;
          domClusterIds.set(clusterKey, id);
        }
        return id;
      }
      return "";
    }

    function scopedSnapshotKey(snapshot, clusterKey) {
      const raw = snapshotStoreKey(snapshot);
      if (raw === "") return "";
      const scope = normalizeClusterScope(clusterKey);
      return scope !== "" ? (scope + "\0" + raw) : raw;
    }

    function trimMap(map, max) {
      while (map.size > max) {
        const first = map.keys().next();
        if (first.done) break;
        map.delete(first.value);
      }
    }

    function notifyLatest(key, snapshot) {
      const listeners = latestListenersByKey.get(key);
      if (!listeners || listeners.size === 0) return;
      listeners.forEach((fn) => {
        try { fn(key, snapshot); } catch {}
      });
    }

    function publishSnapshot(snapshot, clusterKey, notify) {
      const key = scopedSnapshotKey(snapshot, clusterKey);
      if (key === "") return { key: "", changed: false };
      const prev = latestByKey.get(key);
      const nextSeq = snapshot && Number.isFinite(snapshot.seq) ? snapshot.seq : 0;
      const prevSeq = prev && Number.isFinite(prev.seq) ? prev.seq : -1;
      if (prev !== undefined && nextSeq < prevSeq) return { key, changed: false };
      const changed = prev === undefined || nextSeq > prevSeq || snapshotsDiffer(prev, snapshot);
      if (!changed) return { key, changed: false };
      if (latestByKey.has(key)) latestByKey.delete(key);
      latestByKey.set(key, snapshot);
      trimMap(latestByKey, MAX_LATEST_KEYS);
      if (notify !== false) notifyLatest(key, snapshot);
      return { key, changed: true };
    }

    function isWinningSnapshot(snapshot, clusterKey) {
      const key = scopedSnapshotKey(snapshot, clusterKey);
      if (key === "") return true;
      const latest = latestByKey.get(key);
      if (latest === undefined) return true;
      const nextSeq = snapshot && Number.isFinite(snapshot.seq) ? snapshot.seq : 0;
      const latestSeq = Number.isFinite(latest.seq) ? latest.seq : 0;
      return latest === snapshot || nextSeq >= latestSeq;
    }

    async function postPermissionAnswer(id, option, extra) {
      const body = { id };
      if (option && typeof option.optionId === "string" && option.optionId.trim() !== "") {
        body.optionId = option.optionId.trim();
      }
      if (option && typeof option.kind === "string" && option.kind.trim() !== "") {
        if (option.kind === "allow_always") body.decision = "allow-always";
        else if (option.kind === "allow_once") body.decision = "allow-once";
        else if (option.kind === "reject_always") body.decision = "reject-always";
        else if (option.kind === "reject_once") body.decision = "reject";
      }
      if (extra && typeof extra === "object") {
        if (extra.answers && typeof extra.answers === "object") body.answers = extra.answers;
        if (typeof extra.reply === "string") body.reply = extra.reply;
        if (typeof extra.decision === "string" && extra.decision.trim() !== "") body.decision = extra.decision.trim();
        if (typeof extra.optionId === "string" && extra.optionId.trim() !== "") body.optionId = extra.optionId.trim();
      }
      const path = extra && extra.path ? extra.path : PERMISSION_PATH;
      const response = await fetch(path, {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "application/json" },
        body: JSON.stringify(body),
        cache: "no-store"
      });
      let payload = null;
      try { payload = await response.json(); } catch { payload = null; }
      if (!response.ok || (payload && payload.ok === false)) {
        const reason = payload && payload.reason ? String(payload.reason) : "failed";
        throw new Error(reason);
      }
      return payload;
    }

    function DiffPreview(props) {
      const diffs = Array.isArray(props.diffs) ? props.diffs : [];
      if (diffs.length === 0) return null;
      const h = React.createElement;
      return h("div", { className: "dsh-acp-diffs" },
        diffs.map((diff, index) => {
          const path = diff && diff.path ? diff.path : "";
          const added = diff && Number.isFinite(diff.added) ? diff.added : 0;
          const removed = diff && Number.isFinite(diff.removed) ? diff.removed : 0;
          const counts = (added > 0 || removed > 0) ? (" +" + added + " −" + removed) : "";
          return h("div", { key: path || String(index) },
            path || counts ? h("div", { className: "dsh-acp-diff-path" }, (path || "diff") + counts) : null,
            diff && diff.preview ? h("pre", { className: "dsh-acp-diff" }, diff.preview) : null
          );
        })
      );
    }

    function OutputPreview(props) {
      if (!props.output) return null;
      return React.createElement("pre", { className: "dsh-acp-output" }, props.output);
    }

    function questionKeyOf(question, index) {
      if (question && typeof question.answerKey === "string" && question.answerKey.trim() !== "") return question.answerKey.trim();
      if (question && typeof question.question === "string" && question.question.trim() !== "") return question.question.trim();
      return String(index);
    }

    function QuestionFields(props) {
      const questions = Array.isArray(props.questions) ? props.questions : [];
      const answers = props.answers || {};
      const setAnswers = props.onChange;
      const lang = props.lang;
      const h = React.createElement;
      if (questions.length === 0) return null;
      return h("div", { className: "dsh-acp-questions" },
        questions.map((question, index) => {
          const key = questionKeyOf(question, index);
          const current = answers[key];
          const options = Array.isArray(question.options) ? question.options : [];
          const multi = question.multiSelect === true;
          const selected = Array.isArray(current) ? current : (typeof current === "string" && current !== "" ? [current] : []);
          const toggle = (value) => {
            if (multi) {
              const next = selected.indexOf(value) >= 0 ? selected.filter((item) => item !== value) : selected.concat([value]);
              setAnswers({ ...answers, [key]: next });
            } else {
              setAnswers({ ...answers, [key]: value });
            }
          };
          return h("div", { className: "dsh-acp-field", key: key },
            h("div", { className: "dsh-acp-question-title" }, question.header || question.question),
            question.question && question.header && question.question !== question.header ? h("div", { className: "dsh-acp-tool-reason" }, question.question) : null,
            options.length > 0
              ? options.map((option) => {
                  const value = option.value || option.label;
                  return h("label", { className: "dsh-acp-choice", key: value },
                    h("input", {
                      type: multi ? "checkbox" : "radio",
                      name: key,
                      checked: selected.indexOf(value) >= 0,
                      onChange: () => { toggle(value); }
                    }),
                    h("span", null, option.label || value, option.description ? h("div", { className: "dsh-acp-tool-reason" }, option.description) : null)
                  );
                })
              : h("textarea", {
                  rows: 2,
                  value: typeof current === "string" ? current : "",
                  placeholder: lang === "en" ? "Your answer" : "请输入回答",
                  onChange: (ev) => setAnswers({ ...answers, [key]: ev.target.value })
                })
          );
        })
      );
    }

    function PermissionExtras(props) {
      const permission = props.permission;
      const lang = props.lang;
      const busy = props.busy;
      const h = React.createElement;
      const questions = permission && Array.isArray(permission.questions) ? permission.questions : [];
      const [answers, setAnswers] = React.useState({});
      if (questions.length === 0) return null;
      const onSubmit = () => { props.onSubmit(answers); };
      return h("div", { className: "dsh-acp-questions-wrap" },
        h(QuestionFields, { questions, answers, onChange: setAnswers, lang }),
        h("div", { className: "dsh-acp-tool-actions" },
          h("button", {
            type: "button",
            className: "dsh-acp-tool-option",
            "data-kind": "allow_once",
            disabled: busy,
            onClick: onSubmit
          }, lang === "en" ? "Submit" : "提交")
        )
      );
    }

    function initialFormValues(form) {
      const values = {};
      const fields = form && Array.isArray(form.fields) ? form.fields : [];
      for (let i = 0; i < fields.length; i++) {
        const field = fields[i];
        if (!field || typeof field.name !== "string") continue;
        const defaults = Array.isArray(field.default) ? field.default : [];
        if (defaults.length === 0) continue;
        if (field.kind === "boolean") {
          values[field.name] = defaults[0] === true || defaults[0] === "true";
        } else if (field.kind === "choices") {
          values[field.name] = defaults.map((item) => String(item));
        } else if (field.kind === "integer") {
          const n = parseInt(defaults[0], 10);
          if (Number.isInteger(n)) values[field.name] = n;
        } else if (field.kind === "number") {
          const n = Number(defaults[0]);
          if (Number.isFinite(n)) values[field.name] = n;
        } else {
          values[field.name] = String(defaults[0]);
        }
      }
      return values;
    }

    function missingRequiredFields(form, values) {
      const fields = form && Array.isArray(form.fields) ? form.fields : [];
      const missing = [];
      for (let i = 0; i < fields.length; i++) {
        const field = fields[i];
        if (!field || field.required !== true) continue;
        const val = values ? values[field.name] : undefined;
        let present = false;
        if (field.kind === "boolean") present = typeof val === "boolean";
        else if (field.kind === "choices") present = Array.isArray(val) && val.length > 0;
        else if (field.kind === "integer" || field.kind === "number") present = typeof val === "number" && Number.isFinite(val);
        else present = typeof val === "string" && val.trim() !== "";
        if (!present) missing.push(field.title || field.name);
      }
      return missing;
    }

    function FormFields(props) {
      const form = props.form;
      const values = props.values || {};
      const setValues = props.onChange;
      const h = React.createElement;
      const fields = form && Array.isArray(form.fields) ? form.fields : [];
      if (fields.length === 0) return form && form.message ? h("div", { className: "dsh-acp-tool-reason" }, form.message) : null;
      return h("div", { className: "dsh-acp-form" },
        form && form.message ? h("div", { className: "dsh-acp-tool-reason" }, form.message) : null,
        fields.map((field) => {
          const name = field.name;
          const current = values[name];
          const options = Array.isArray(field.options) ? field.options : [];
          if (field.kind === "boolean") {
            return h("label", { className: "dsh-acp-choice", key: name },
              h("input", {
                type: "checkbox",
                checked: current === true || current === "true",
                onChange: (ev) => setValues({ ...values, [name]: ev.target.checked })
              }),
              h("span", null, field.title || name)
            );
          }
          if (field.kind === "choice" || field.kind === "choices") {
            const multi = field.kind === "choices";
            const selected = Array.isArray(current) ? current : (current !== undefined && current !== null && current !== "" ? [String(current)] : []);
            return h("div", { className: "dsh-acp-field", key: name },
              h("div", { className: "dsh-acp-question-title" }, (field.title || name) + (field.required ? " *" : "")),
              field.description ? h("div", { className: "dsh-acp-tool-reason" }, field.description) : null,
              options.map((option) => {
                const value = option.value;
                const checked = selected.indexOf(value) >= 0;
                const toggle = () => {
                  if (multi) {
                    const next = checked ? selected.filter((item) => item !== value) : selected.concat([value]);
                    setValues({ ...values, [name]: next });
                  } else {
                    setValues({ ...values, [name]: value });
                  }
                };
                return h("label", { className: "dsh-acp-choice", key: value },
                  h("input", { type: multi ? "checkbox" : "radio", name: name, checked, onChange: toggle }),
                  h("span", null, option.label || value)
                );
              })
            );
          }
          const inputType = field.kind === "integer" || field.kind === "number" ? "number" : "text";
          return h("div", { className: "dsh-acp-field", key: name },
            h("label", null, (field.title || name) + (field.required ? " *" : "")),
            field.description ? h("div", { className: "dsh-acp-tool-reason" }, field.description) : null,
            h("input", {
              type: inputType,
              value: current === undefined || current === null ? "" : String(current),
              required: field.required === true,
              min: field.min,
              max: field.max,
              onChange: (ev) => {
                const raw = ev.target.value;
                if (field.kind === "integer") setValues({ ...values, [name]: raw === "" ? "" : parseInt(raw, 10) });
                else if (field.kind === "number") setValues({ ...values, [name]: raw === "" ? "" : Number(raw) });
                else setValues({ ...values, [name]: raw });
              }
            })
          );
        })
      );
    }

    function AcpStandaloneCard(props) {
      const snapshot = props.snapshot;
      const lang = props.lang;
      const h = React.createElement;
      const type = snapshot && snapshot.type;
      const [open, setOpen] = React.useState(type === "elicitation" && snapshot.resolved !== true && snapshot.expired !== true);
      const [busy, setBusy] = React.useState(false);
      const [error, setError] = React.useState("");
      const [values, setValues] = React.useState(() => (type === "elicitation" ? initialFormValues(snapshot && snapshot.form) : {}));
      const status = cardStatusLabel(snapshot && snapshot.status, lang);
      const interactive = type === "elicitation" && snapshot.resolved !== true && snapshot.expired !== true;
      const title = snapshot && snapshot.title ? snapshot.title : (type === "plan" ? (lang === "en" ? "Plan" : "计划") : (type === "subagent" ? (lang === "en" ? "Subagent" : "子智能体") : (type === "compaction" ? (lang === "en" ? "Compaction" : "上下文压缩") : (lang === "en" ? "Notice" : "通知"))));
      const onElicit = async (decision, reply) => {
        if (busy || !snapshot || !snapshot.id) return;
        if (decision === "accept") {
          const missing = missingRequiredFields(snapshot.form, values);
          if (missing.length > 0) {
            setError(lang === "en" ? ("Required: " + missing.join(", ")) : ("请填写必填项：" + missing.join("、")));
            return;
          }
        }
        setError("");
        setBusy(true);
        try {
          await postPermissionAnswer(snapshot.id, null, { decision, reply, path: ELICITATION_PATH });
        } catch (err) {
          console.error("dsh-acp-client: elicitation answer", err);
          setError(formatAnswerError(err, lang));
          setBusy(false);
        }
      };
      const entries = Array.isArray(snapshot && snapshot.entries) ? snapshot.entries : [];
      const body = [];
      if (snapshot && snapshot.summary) body.push(h("div", { className: "dsh-acp-tool-summary", key: "summary" }, snapshot.summary));
      if (type === "plan" && open) {
        body.push(h("div", { className: "dsh-acp-plan-body", key: "plan" },
          entries.map((entry, index) => h("div", { className: "dsh-acp-plan-entry", key: String(index) },
            h("span", null, entry && entry.content ? entry.content : ""),
            entry && entry.status ? h("span", { className: "dsh-acp-tool-status" }, cardStatusLabel(entry.status, lang) || entry.status) : null
          )),
          snapshot.content ? h("pre", { className: "dsh-acp-preview" }, snapshot.content) : null
        ));
      }
      if (type === "subagent" && open) {
        body.push(h("div", { className: "dsh-acp-child", key: "kids" },
          snapshot.description ? h("div", { className: "dsh-acp-tool-reason" }, snapshot.description) : null,
          snapshot.prompt ? h("pre", { className: "dsh-acp-preview" }, snapshot.prompt) : null,
          entries.map((entry, index) => h("div", { className: "dsh-acp-child-row", key: entry && entry.toolCallId ? entry.toolCallId : String(index) },
            h("span", null, entry && entry.title ? entry.title : (lang === "en" ? "Tool" : "工具")),
            entry && entry.status ? h("span", { className: "dsh-acp-tool-status" }, cardStatusLabel(entry.status, lang) || entry.status) : null
          )),
          snapshot.reply ? h("pre", { className: "dsh-acp-preview" }, snapshot.reply) : null,
          snapshot.error ? h("div", { className: "dsh-acp-tool-reason" }, snapshot.error) : null
        ));
      }
      if (type === "notice" || type === "compaction") {
        if (snapshot.text && snapshot.text !== snapshot.title) body.push(h("div", { className: "dsh-acp-tool-reason", key: "text" }, snapshot.text));
      }
      if (type === "elicitation") {
        if (interactive) {
          body.push(h(FormFields, { key: "form", form: snapshot.form, values, onChange: (next) => { setError(""); setValues(next); } }));
          if (error) body.push(h("div", { className: "dsh-acp-tool-error", key: "err", role: "alert" }, error));
          body.push(h("div", { className: "dsh-acp-tool-actions", key: "acts" },
            h("button", { type: "button", className: "dsh-acp-tool-option", "data-kind": "allow_once", disabled: busy, onClick: () => onElicit("accept", JSON.stringify(values)) }, lang === "en" ? "Submit" : "提交"),
            h("button", { type: "button", className: "dsh-acp-tool-option", "data-kind": "reject_once", disabled: busy, onClick: () => onElicit("decline", "decline") }, lang === "en" ? "Decline" : "拒绝"),
            h("button", { type: "button", className: "dsh-acp-tool-option", disabled: busy, onClick: () => onElicit("cancelled") }, lang === "en" ? "Cancel" : "取消")
          ));
        } else if (snapshot.chosen) {
          body.push(h("div", { className: "dsh-acp-tool-summary", key: "chosen" }, snapshot.chosen));
        }
      }
      const canToggle = type === "plan" || type === "subagent" || (entries.length > 0);
      return h("div", {
        className: "dsh-acp-card dsh-acp-tool",
        "data-type": type || "",
        "data-status": snapshot && snapshot.status ? snapshot.status : "",
        "data-open": open ? "true" : "false"
      },
        h(canToggle ? "button" : "div", canToggle ? {
          type: "button",
          className: "dsh-acp-process-toggle",
          "aria-expanded": open ? "true" : "false",
          onClick: () => setOpen(!open)
        } : { className: "dsh-acp-tool-row" },
          h("span", { className: "dsh-acp-card-title" }, title),
          status ? h("span", { className: "dsh-acp-tool-status" }, status) : null
        ),
        body
      );
    }

    function toolDetails(snapshot) {
      const h = React.createElement;
      const nodes = [];
      if (snapshot && snapshot.summary) nodes.push(h("div", { className: "dsh-acp-tool-summary", key: "summary" }, snapshot.summary));
      if (snapshot && Array.isArray(snapshot.diffs) && snapshot.diffs.length > 0) nodes.push(h(DiffPreview, { key: "diffs", diffs: snapshot.diffs }));
      if (snapshot && snapshot.output) nodes.push(h(OutputPreview, { key: "output", output: snapshot.output }));
      return nodes;
    }

    function AcpToolCard(props) {
      const snapshot = props.snapshot;
      const lang = props.lang;
      const h = React.createElement;
      const [busy, setBusy] = React.useState(false);
      const [error, setError] = React.useState("");
      const status = cardStatusLabel(snapshot && snapshot.status, lang);
      const permission = snapshot && snapshot.permission;
      const showOptions = permission
        && permission.resolved !== true
        && permission.expired !== true
        && Array.isArray(permission.options)
        && permission.options.length > 0;
      const onPick = async (option, extra) => {
        if (busy || !permission || permission.id === undefined || permission.id === "") return;
        setError("");
        setBusy(true);
        try {
          await postPermissionAnswer(permission.id, option, extra);
        } catch (err) {
          console.error("dsh-acp-client: permission answer", err);
          setError(formatAnswerError(err, lang));
          setBusy(false);
        }
      };
      return h("div", {
        className: "dsh-acp-tool",
        "data-status": snapshot && snapshot.status ? snapshot.status : "",
        "data-tool-id": snapshot && snapshot.toolCallId ? snapshot.toolCallId : ""
      },
        h("div", { className: "dsh-acp-tool-row" },
          h("span", { className: "dsh-acp-tool-title" }, snapshot && snapshot.title ? snapshot.title : (lang === "en" ? "Tool" : "工具")),
          status ? h("span", { className: "dsh-acp-tool-status" }, status) : null
        ),
        toolDetails(snapshot),
        showOptions ? h("div", { className: "dsh-acp-tool-options" },
          permission.title && permission.title !== (snapshot && snapshot.title) ? h("div", null, permission.title) : null,
          permission.description ? h("div", { className: "dsh-acp-tool-reason" }, permission.description) : null,
          permission.questions && permission.questions.length ? h(PermissionExtras, {
            permission,
            lang,
            busy,
            onSubmit: (answers) => { onPick(null, { answers }); }
          }) : null,
          error ? h("div", { className: "dsh-acp-tool-error", role: "alert" }, error) : null,
          h("div", { className: "dsh-acp-tool-actions" },
            (permission.questions && permission.questions.length
              ? permission.options.filter((option) => option && (option.kind === "reject_once" || option.kind === "reject_always"))
              : permission.options
            ).map((option) => h("button", {
              key: option.optionId,
              type: "button",
              className: "dsh-acp-tool-option",
              "data-kind": option.kind || "",
              disabled: busy,
              onClick: () => { onPick(option); }
            }, optionLabelOf(option, lang)))
          )
        ) : null
      );
    }

    function hasActionablePermission(snapshot) {
      const permission = snapshot && snapshot.permission;
      const hasOptions = permission && Array.isArray(permission.options) && permission.options.length > 0;
      const hasQuestions = permission && Array.isArray(permission.questions) && permission.questions.length > 0;
      return !!(
        permission
        && permission.resolved !== true
        && permission.expired !== true
        && permission.id !== undefined
        && permission.id !== null
        && String(permission.id) !== ""
        && (hasOptions || hasQuestions)
      );
    }

    function summaryToolsFromSnapshots(snapshots, lang) {
      const list = Array.isArray(snapshots) ? snapshots : [];
      return list.map((snapshot) => ({
        title: snapshot && snapshot.title ? snapshot.title : "",
        status: cardStatusLabel(snapshot && snapshot.status, lang)
      }));
    }

    function findTurnClusterKey(el) {
      if (!el || typeof el.closest !== "function") return "";
      const turnEl = el.closest("[data-chat-turn]");
      const turn = turnEl && turnEl.getAttribute("data-chat-turn");
      if (turn) return "turn:" + turn;
      const official = el.closest("[data-step-process], [data-chat-group-key], [data-step-process-body], [data-step-process-content]");
      if (official) {
        const officialTurn = official.getAttribute("data-chat-turn");
        if (officialTurn) return "turn:" + officialTurn;
        return official;
      }
      const messageEl = el.closest("[data-message-id], [data-turn-id]");
      if (messageEl) {
        const mid = messageEl.getAttribute("data-message-id") || messageEl.getAttribute("data-turn-id");
        if (mid) return "message:" + mid;
      }
      let node = el.parentElement;
      const doc = typeof document !== "undefined" ? document : null;
      while (node && (!doc || (node !== doc.body && node !== doc.documentElement))) {
        const slot = typeof node.getAttribute === "function" ? node.getAttribute("data-slot") : "";
        if (slot === "conversation.chat.flow" || slot === "main" || slot === "main.conversation") break;
        const parent = node.parentElement;
        const parentSlot = parent && typeof parent.getAttribute === "function" ? parent.getAttribute("data-slot") : "";
        if (parentSlot === "conversation.chat.flow") return node;
        if (slot === "conversation.chat.node") {
          const flowItem = node.closest("[data-chat-turn], [class*='flowItem']");
          if (flowItem) {
            const flowTurn = flowItem.getAttribute("data-chat-turn");
            return flowTurn ? "turn:" + flowTurn : flowItem;
          }
          return node;
        }
        if (slot && slot !== FENCE_SLOT && /conversation\.(chat\.)?(message|assistant|output|node)/.test(slot)) return "slot:" + slot;
        const className = typeof node.className === "string" ? node.className : "";
        if (/hWmORq_body|hWmORq_root|flowItem/.test(className)) {
          const flowItem = node.closest("[data-chat-turn]") || node;
          const flowTurn = flowItem.getAttribute && flowItem.getAttribute("data-chat-turn");
          if (flowTurn) return "turn:" + flowTurn;
        }
        node = parent;
      }
      return typographicHost(el);
    }

    function hasVisibleContent(el) {
      if (!el) return false;
      if (el.nodeType === 3) {
        const text = el.nodeValue;
        return typeof text === "string" && text.trim() !== "";
      }
      if (el.nodeType !== 1) return false;
      if (el.getAttribute && el.getAttribute(HIDDEN_ATTR) === "1") return false;
      if (el.classList && (el.classList.contains("dsh-acp-process") || el.classList.contains("dsh-acp-card"))) return true;
      const fenceRole = el.getAttribute && el.getAttribute("data-dsh-acp-fence");
      if (fenceRole === "host" || fenceRole === "pending") return true;
      const kids = el.childNodes;
      if (!kids) return false;
      for (let i = 0; i < kids.length; i++) {
        if (hasVisibleContent(kids[i])) return true;
      }
      return false;
    }

    function closestFenceSeat(el) {
      if (!el || typeof el.closest !== "function") return null;
      const slot = el.closest('[data-slot="' + FENCE_SLOT + '"]');
      if (slot && slot.parentElement) return slot.parentElement;
      return el.closest("[class*=\"fenceSeat\"]");
    }

    function setHiddenAttr(el, hidden) {
      if (!el) return;
      const current = el.getAttribute ? el.getAttribute(HIDDEN_ATTR) === "1" : false;
      if (hidden) {
        if (!current) el.setAttribute(HIDDEN_ATTR, "1");
      } else if (current) {
        el.removeAttribute(HIDDEN_ATTR);
      }
    }

    function updateWrapperVisibility(wrap) {
      if (!wrap) return;
      if (wrap.querySelector && wrap.querySelector(".dsh-acp-process, .dsh-acp-card")) {
        setHiddenAttr(wrap, false);
        return;
      }
      if (wrap.querySelector && !wrap.querySelector('[data-slot="' + FENCE_SLOT + '"]')) return;
      setHiddenAttr(wrap, !hasVisibleContent(wrap));
    }

    function hideAcpChrome(anchor, role) {
      if (!anchor || !anchor.closest) return;
      if (!role || role === "pending") return;
      const seat = closestFenceSeat(anchor);
      if (seat) {
        setHiddenAttr(seat, role !== "host");
      }
      const root = findSweepRoot(anchor);
      if (!root) return;
      if (seat) {
        let wrap = seat.parentElement;
        while (wrap && wrap !== root) {
          updateWrapperVisibility(wrap);
          wrap = wrap.parentElement;
        }
        return;
      }
      sweepEmptyToolWrappers(root);
    }

    function findSweepRoot(el) {
      const keyHost = (function () {
        const turnEl = el.closest("[data-chat-turn]");
        if (turnEl) return turnEl;
        const official = el.closest("[data-step-process], [data-chat-group-key], [data-step-process-body], [data-step-process-content], [data-message-id]");
        return official || typographicHost(el);
      })();
      return keyHost && keyHost.nodeType === 1 ? keyHost : null;
    }

    function sweepEmptyToolWrappers(root) {
      if (!root || !root.querySelectorAll) return;
      const slots = root.querySelectorAll('[data-slot="' + FENCE_SLOT + '"]');
      const wrappers = new Set();
      for (let i = 0; i < slots.length; i++) {
        let node = slots[i].parentElement;
        while (node && node !== root) {
          wrappers.add(node);
          node = node.parentElement;
        }
      }
      wrappers.forEach((wrap) => updateWrapperVisibility(wrap));
    }

    const fenceClusters = new Map();
    const clusterListenersByKey = new Map();

    function addClusterListener(clusterKey, fn) {
      if (!clusterKey || typeof fn !== "function") return () => {};
      let set = clusterListenersByKey.get(clusterKey);
      if (set === undefined) {
        set = new Set();
        clusterListenersByKey.set(clusterKey, set);
      }
      set.add(fn);
      return () => {
        const current = clusterListenersByKey.get(clusterKey);
        if (!current) return;
        current.delete(fn);
        if (current.size === 0) clusterListenersByKey.delete(clusterKey);
      };
    }

    function notifyCluster(clusterKey) {
      const listeners = clusterListenersByKey.get(clusterKey);
      if (!listeners || listeners.size === 0) return;
      const hostId = clusterHostId(clusterKey);
      listeners.forEach((fn) => {
        try { fn(clusterKey, hostId); } catch {}
      });
    }

    function permissionSignature(permission) {
      if (!permission || typeof permission !== "object") return "";
      const optionIds = Array.isArray(permission.options)
        ? permission.options.map((option) => option && option.optionId ? option.optionId : "").join(",")
        : "";
      const questionIds = Array.isArray(permission.questions)
        ? String(permission.questions.length)
        : "0";
      return [permission.id, permission.resolved === true ? "1" : "0", permission.expired === true ? "1" : "0", optionIds, questionIds].join(":");
    }

    function snapshotsDiffer(a, b) {
      if (a === b) return false;
      if (!a || !b) return true;
      return a.status !== b.status
        || a.title !== b.title
        || a.seq !== b.seq
        || a.summary !== b.summary
        || a.output !== b.output
        || a.resolved !== b.resolved
        || a.expired !== b.expired
        || a.chosen !== b.chosen
        || a.reply !== b.reply
        || a.prompt !== b.prompt
        || JSON.stringify(a.diffs || null) !== JSON.stringify(b.diffs || null)
        || JSON.stringify(a.entries || null) !== JSON.stringify(b.entries || null)
        || JSON.stringify(a.form || null) !== JSON.stringify(b.form || null)
        || permissionSignature(a.permission) !== permissionSignature(b.permission);
    }

    function upsertClusterMember(clusterKey, snapshot, notify) {
      if (!clusterKey || !snapshot || !isClusterableSnapshot(snapshot)) return false;
      const id = snapshotStoreKey(snapshot);
      if (id === "") return false;
      let cluster = fenceClusters.get(clusterKey);
      if (cluster === undefined) {
        cluster = { order: [], byId: new Map() };
        fenceClusters.set(clusterKey, cluster);
        trimMap(fenceClusters, MAX_CLUSTERS);
      }
      const prev = cluster.byId.get(id);
      if (prev === undefined) cluster.order.push(id);
      const nextSeq = Number.isFinite(snapshot.seq) ? snapshot.seq : 0;
      const prevSeq = prev && Number.isFinite(prev.seq) ? prev.seq : -1;
      if (prev !== undefined && nextSeq < prevSeq) return false;
      const changed = prev === undefined || nextSeq > prevSeq || snapshotsDiffer(prev, snapshot);
      if (!changed) return false;
      cluster.byId.set(id, snapshot);
      if (notify !== false) notifyCluster(clusterKey);
      return true;
    }

    function listClusterTools(clusterKey) {
      const cluster = fenceClusters.get(clusterKey);
      if (!cluster) return [];
      const out = [];
      for (let i = 0; i < cluster.order.length; i++) {
        const snapshot = cluster.byId.get(cluster.order[i]);
        if (snapshot) out.push(snapshot);
      }
      return out;
    }

    function clusterHostId(clusterKey) {
      const tools = listClusterTools(clusterKey);
      return tools.length > 0 ? snapshotStoreKey(tools[0]) : "";
    }

    const clusterOpen = new Map();
    const modeCache = new Map();

    function clearClientStores() {
      latestByKey.clear();
      latestListenersByKey.clear();
      fenceClusters.clear();
      clusterListenersByKey.clear();
      clusterOpen.clear();
      modeCache.clear();
    }

    function AcpProcessRow(props) {
      const snapshot = props.snapshot;
      const lang = props.lang;
      const h = React.createElement;
      const [busy, setBusy] = React.useState(false);
      const [error, setError] = React.useState("");
      const status = cardStatusLabel(snapshot && snapshot.status, lang);
      const permission = hasActionablePermission(snapshot) ? snapshot.permission : null;
      const onPick = async (option, extra) => {
        if (busy || !permission) return;
        setError("");
        setBusy(true);
        try {
          await postPermissionAnswer(permission.id, option, extra);
        } catch (err) {
          console.error("dsh-acp-client: permission answer", err);
          setError(formatAnswerError(err, lang));
          setBusy(false);
        }
      };
      return h("div", {
        className: "dsh-acp-process-row",
        "data-status": snapshot && snapshot.status ? snapshot.status : "",
        "data-tool-id": snapshot && snapshot.toolCallId ? snapshot.toolCallId : ""
      },
        h("div", { className: "dsh-acp-process-row-main" },
          h("span", { className: "dsh-acp-process-row-title" }, snapshot && snapshot.title ? snapshot.title : (lang === "en" ? "Tool" : "工具")),
          status ? h("span", { className: "dsh-acp-process-row-status" }, status) : null
        ),
        toolDetails(snapshot),
        permission ? h("div", { className: "dsh-acp-process-row-options" },
          permission.title && permission.title !== (snapshot && snapshot.title) ? h("div", null, permission.title) : null,
          permission.description ? h("div", { className: "dsh-acp-tool-reason" }, permission.description) : null,
          permission.questions && permission.questions.length ? h(PermissionExtras, {
            permission,
            lang,
            busy,
            onSubmit: (answers) => { onPick(null, { answers }); }
          }) : null,
          error ? h("div", { className: "dsh-acp-tool-error", role: "alert" }, error) : null,
          h("div", { className: "dsh-acp-tool-actions" },
            (permission.questions && permission.questions.length
              ? permission.options.filter((option) => option && (option.kind === "reject_once" || option.kind === "reject_always"))
              : permission.options
            ).map((option) => h("button", {
              key: option.optionId,
              type: "button",
              className: "dsh-acp-tool-option",
              "data-kind": option.kind || "",
              disabled: busy,
              onClick: () => { onPick(option); }
            }, optionLabelOf(option, lang)))
          )
        ) : null
      );
    }

    function AcpProcessSummary(props) {
      const tools = Array.isArray(props.tools) ? props.tools : [];
      const lang = props.lang || "zh";
      const clusterKey = props.clusterKey;
      const h = React.createElement;
      const needsPermission = tools.some(hasActionablePermission);
      const storedOpen = clusterKey ? clusterOpen.get(clusterKey) === true : false;
      const [open, setOpen] = React.useState(storedOpen || needsPermission);
      const summaryTools = summaryToolsFromSnapshots(tools, lang);
      const kind = leadingKind(summaryTools);
      const title = summarizeTools(summaryTools, lang);
      const expanded = open || needsPermission;
      React.useLayoutEffect(() => {
        if (needsPermission && !open) setOpen(true);
      }, [needsPermission]);
      const toggle = () => {
        if (needsPermission) return;
        const next = !expanded;
        setOpen(next);
        if (clusterKey) {
          clusterOpen.set(clusterKey, next);
          trimMap(clusterOpen, MAX_CLUSTERS);
        }
      };
      return h("div", {
        className: "dsh-acp-process",
        "data-open": expanded ? "true" : "false",
        "data-plugin": PLUGIN
      },
        h("button", {
          type: "button",
          className: "dsh-acp-process-toggle",
          "aria-expanded": expanded ? "true" : "false",
          onClick: toggle
        },
          renderIconSpan("dsh-acp-process-chevron", kind, "chevron"),
          renderIconSpan("dsh-acp-process-icon", kind, "kind"),
          h("span", { className: "dsh-acp-process-title" }, title)
        ),
        expanded ? h("div", { className: "dsh-acp-process-body" },
          tools.map((snapshot, index) => h(AcpProcessRow, {
            key: snapshotStoreKey(snapshot) || String(index),
            snapshot,
            lang
          }))
        ) : null
      );
    }

    function fenceWarn(ctx, message, extra) {
      const text = FENCE_LOG_PREFIX + " " + message;
      if (extra !== undefined) console.warn(text, extra);
      else console.warn(text);
      const logger = ctx && ctx.logger;
      if (logger && typeof logger.warn === "function") {
        try {
          if (extra !== undefined) logger.warn(text, extra);
          else logger.warn(text);
        } catch {}
      }
    }

    function resolveParsedSnapshot(snapshot, clusterKey, notify) {
      if (!snapshot) return { kind: "passthrough", snapshot: null, published: false };
      const pub = publishSnapshot(snapshot, clusterKey, notify);
      if (!isWinningSnapshot(snapshot, clusterKey)) return { kind: "hide", snapshot, published: pub.changed };
      return { kind: "card", snapshot, published: pub.changed };
    }

    /**
     * Decide how one Markdown fence should render.
     * Scoped by `clusterKey` (turn/message) so repeated plan/notice/compaction
     * ids across turns or sessions never hide each other.
     */
    function resolveAcpFence(code, clusterKey) {
      const res = resolveParsedSnapshot(latestSnapshotFromCode(code), clusterKey, true);
      return { kind: res.kind, snapshot: res.snapshot };
    }

    function AcpToolFence(props) {
      const lang = props.lang || "zh";
      const anchorRef = React.useRef(null);
      const [discoveredKey, setDiscoveredKey] = React.useState(null);
      const [, bump] = React.useState(0);
      const clusterKey = props.clusterKey || discoveredKey;
      const staleRef = React.useRef(false);
      const isHostRef = React.useRef(false);
      const parseCacheRef = React.useRef(null);
      let parsedSnapshot;
      if (parseCacheRef.current !== null && parseCacheRef.current.code === props.code) {
        parsedSnapshot = parseCacheRef.current.snapshot;
      } else {
        parsedSnapshot = latestSnapshotFromCode(props.code);
        parseCacheRef.current = { code: props.code, snapshot: parsedSnapshot };
      }
      const decision = parsedSnapshot === null
        ? { kind: "passthrough", snapshot: null, published: false }
        : (clusterKey ? resolveParsedSnapshot(parsedSnapshot, clusterKey, false) : { kind: "card", snapshot: parsedSnapshot, published: false });
      const snapshot = decision.snapshot;

      const clusterChangedInRender = decision.kind === "card" && clusterKey && snapshot && isClusterableSnapshot(snapshot)
        ? upsertClusterMember(clusterKey, snapshot, false)
        : false;

      const myId = snapshot ? snapshotStoreKey(snapshot) : "";
      const isClusterable = snapshot ? isClusterableSnapshot(snapshot) : false;
      const isHostNow = !!(decision.kind === "card" && clusterKey && isClusterable && myId !== "" && clusterHostId(clusterKey) === myId);
      isHostRef.current = isHostNow;

      React.useLayoutEffect(() => {
        if (!snapshot) return undefined;
        const anchor = anchorRef.current;
        let key = props.clusterKey || discoveredKey;
        if (!key && anchor) {
          key = findTurnClusterKey(anchor);
          if (key && key !== discoveredKey) setDiscoveredKey(key);
        }
        const scopedKey = scopedSnapshotKey(snapshot, key);
        if (key) {
          if (decision.published) notifyLatest(scopedKey, snapshot);
          else publishSnapshot(snapshot, key, true);
        }
        const staleNow = decision.kind === "hide" || (key && snapshot && !isWinningSnapshot(snapshot, key));
        if (staleNow && staleRef.current !== true) {
          staleRef.current = true;
          bump((n) => n + 1);
        }
        if (decision.kind === "card" && key && snapshot && isClusterable) {
          if (clusterChangedInRender) notifyCluster(key);
          else upsertClusterMember(key, snapshot, true);
        }
        const hostIdAfter = key && isClusterable ? clusterHostId(key) : "";
        isHostRef.current = !staleNow && isClusterable && myId !== "" && hostIdAfter === myId;
        const dropSnap = !staleNow
          ? addLatestListener(scopedKey, () => {
              bump((n) => n + 1);
            })
          : () => {};
        const dropCluster = !staleNow && key && isClusterable
          ? addClusterListener(key, (_changedKey, hostId) => {
              const hostNext = hostId === myId;
              if (hostNext || isHostRef.current) {
                isHostRef.current = hostNext;
                bump((n) => n + 1);
              }
            })
          : () => {};
        const standalone = snapshot && !isClusterable;
        const role = staleNow
          ? "stale"
          : (standalone ? "host" : (!key ? "pending" : (myId === hostIdAfter ? "host" : "member")));
        if (anchor) hideAcpChrome(anchor, role);
        return () => {
          dropSnap();
          dropCluster();
        };
      }, [snapshot && snapshot.toolCallId, snapshot && snapshot.id, snapshot && snapshot.planId, snapshot && snapshot.seq, clusterKey, decision.kind]);

      if (decision.kind === "passthrough") return props.children || null;
      if (!React) return null;
      const h = React.createElement;
      if (decision.kind === "hide") {
        return h("span", { ref: anchorRef, style: { display: "contents" }, "data-dsh-acp-fence": "stale" });
      }
      if (snapshot && !isClusterable) {
        return h("span", { ref: anchorRef, style: { display: "contents" }, "data-dsh-acp-fence": "host" },
          h(AcpStandaloneCard, { snapshot, lang })
        );
      }
      if (!clusterKey) {
        return h("span", { ref: anchorRef, style: { display: "contents" }, "data-dsh-acp-fence": "pending" });
      }
      const tools = listClusterTools(clusterKey);
      const hostId = clusterHostId(clusterKey);
      if (hostId !== myId) {
        return h("span", { ref: anchorRef, style: { display: "contents" }, "data-dsh-acp-fence": "member" });
      }
      return h("span", { ref: anchorRef, style: { display: "contents" }, "data-dsh-acp-fence": "host" },
        h(AcpProcessSummary, { tools, lang, clusterKey })
      );
    }

    function registerToolFence(ctx, lang) {
      const slots = ctx && (ctx.slots || (typeof ctx.get === "function" ? ctx.get("slots") : undefined));
      if (!slots || typeof slots.inject !== "function" || typeof slots.register !== "function") {
        fenceWarn(ctx, "tool fence not registered: slots service is missing");
        return undefined;
      }
      if (!React) {
        fenceWarn(ctx, "tool fence not registered: React is not available");
        return undefined;
      }
      const Fence = (props) => React.createElement(AcpToolFence, Object.assign({}, props, { lang: lang() }));
      try {
        return slots.inject(FENCE_SLOT, () => {
          const disposers = [];
          disposers.push(slots.register({
            name: FENCE_SLOT,
            id: FENCE_LAYER_ID
          }, Fence));
          for (let i = 0; i < FENCE_LANGS.length; i++) {
            disposers.push(slots.register({
              name: FENCE_SLOT,
              key: FENCE_LANGS[i],
              id: FENCE_LAYER_ID
            }, Fence));
          }
          return () => {
            for (let i = disposers.length - 1; i >= 0; i--) {
              try { if (typeof disposers[i] === "function") disposers[i](); } catch {}
            }
          };
        });
      } catch (err) {
        fenceWarn(ctx, "tool fence slot failed", err);
        return undefined;
      }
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

    function AcpModeControl(props) {
      const sessions = props.sessions;
      const lang = props.lang || "zh";
      const sessionId = typeof props.sessionId === "string" ? props.sessionId : "";
      const [preset, setPreset] = React.useState(() => presetOfSession(sessions, sessionId));
      const [mode, setMode] = React.useState(null);
      const [busy, setBusy] = React.useState(false);

      React.useEffect(() => {
        setPreset(presetOfSession(sessions, sessionId));
        return subscribeSessionPreset(sessions, sessionId, () => {
          setPreset(presetOfSession(sessions, sessionId));
        });
      }, [sessions, sessionId]);

      const agentId = isAcpProviderId(preset) ? acpProviders[preset] : "";

      React.useEffect(() => {
        if (!agentId || typeof fetch !== "function") {
          setMode(null);
          return undefined;
        }
        const cacheKey = sessionId + "::" + agentId;
        const cached = modeCache.get(cacheKey);
        if (cached) setMode(cached);
        let cancelled = false;
        let retry = null;
        const load = (allowRetry) => {
          const url = MODE_PATH + "?sessionId=" + encodeURIComponent(sessionId) + "&agentId=" + encodeURIComponent(agentId);
          fetch(url, { headers: { Accept: "application/json" }, cache: "no-store" })
            .then((res) => (res && res.ok ? res.json() : null))
            .then((payload) => {
              if (cancelled) return;
              if (payload && payload.ok === true && payload.mode && Array.isArray(payload.mode.options) && payload.mode.options.length > 0) {
                modeCache.set(cacheKey, payload.mode);
                trimMap(modeCache, MAX_CLUSTERS);
                setMode(payload.mode);
              } else {
                setMode(null);
                if (allowRetry) {
                  retry = setTimeout(() => load(false), 2500);
                }
              }
            })
            .catch(() => {});
        };
        load(true);
        return () => {
          cancelled = true;
          if (retry !== null) clearTimeout(retry);
        };
      }, [sessionId, agentId]);

      if (!React || !agentId || !mode || !Array.isArray(mode.options) || mode.options.length === 0) return null;
      const h = React.createElement;
      const current = mode.currentValue || (mode.options[0] && mode.options[0].id) || "";
      const currentEntry = mode.options.find((item) => item && item.id === current);
      const onChange = async (ev) => {
        const nextId = ev && ev.target ? String(ev.target.value) : "";
        if (!nextId || busy) return;
        setBusy(true);
        const optimistic = { ...mode, currentValue: nextId };
        modeCache.set(sessionId + "::" + agentId, optimistic);
        setMode(optimistic);
        try {
          const res = await fetch(MODE_PATH, {
            method: "POST",
            headers: { "Content-Type": "application/json", Accept: "application/json" },
            body: JSON.stringify({ sessionId, agentId, modeId: nextId }),
            cache: "no-store"
          });
          const payload = await res.json().catch(() => null);
          if (payload && payload.ok === true && payload.mode) {
            modeCache.set(sessionId + "::" + agentId, payload.mode);
            setMode(payload.mode);
          }
        } catch (err) {
          console.error("dsh-acp-client: mode switch", err);
        } finally {
          setBusy(false);
        }
      };

      return h("select", {
        className: "dsh-acp-mode-select",
        "aria-label": lang === "en" ? "Agent mode" : "执行模式",
        title: currentEntry && currentEntry.description ? currentEntry.description : (lang === "en" ? "ACP mode" : "ACP 执行模式"),
        value: current,
        disabled: busy,
        onChange
      }, mode.options.map((item) => h("option", { key: item.id, value: item.id }, item.name || item.id)));
    }

    function registerModeControl(ctx, lang) {
      const slots = ctx && (ctx.slots || (typeof ctx.get === "function" ? ctx.get("slots") : undefined));
      const sessions = ctx && (ctx.sessions || (typeof ctx.get === "function" ? ctx.get("sessions") : undefined));
      if (!slots || typeof slots.inject !== "function" || typeof slots.register !== "function" || !React) {
        return undefined;
      }
      const Control = (props) => React.createElement(AcpModeControl, Object.assign({}, props, { sessions, lang: lang() }));
      try {
        return slots.inject(MODE_SLOT, () => slots.register({
          name: MODE_SLOT,
          id: MODE_LAYER_ID
        }, Control));
      } catch (err) {
        fenceWarn(ctx, "mode control slot failed", err);
        return undefined;
      }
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
          ? groups.filter((group) => group && group.id === scope.provider)
          : groups.filter((group) => group && !isAcpProviderId(group.id));
        const nextFailures = scope.type === "acp"
          ? failures.filter((failure) => failure && failure.id === scope.provider)
          : failures.filter((failure) => failure && !isAcpProviderId(failure.id));
        const current = state && state.current !== undefined ? state.current : null;
        const routable = !state || state.status !== "ready"
          ? (state && state.routable !== undefined ? state.routable : null)
          : !!(current && nextGroups.some((group) => group.id === current.provider && Array.isArray(group.models) && group.models.some((model) => model && model.id === current.model)));
        return Object.assign({}, state, { groups: nextGroups, failures: nextFailures, routable });
      };
      const original = models.directoryFor.bind(models);
      models.directoryFor = (sessionId) => {
        const directory = original(sessionId);
        if (!directory || directory.__dshAcpCatalogScoped) return directory;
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
        return wrapped;
      };
      models.__dshAcpCatalogScoped = true;
      return () => {
        try { models.directoryFor = original; } catch {}
        try { delete models.__dshAcpCatalogScoped; } catch {}
      };
    }

    function apply(ctx) {
      const state = { lang: langOf(ctx) };

      const styleTag = document.createElement("style");
      styleTag.dataset.plugin = PLUGIN;
      styleTag.textContent = CSS;
      document.head.appendChild(styleTag);

      refreshAgentListFromServer();

      try {
        registerToolFence(ctx, () => state.lang);
      } catch (err) {
        fenceWarn(ctx, "tool fence slot failed", err);
      }

      try {
        if (ctx && typeof ctx.inject === "function") {
          ctx.inject(["slots", "sessions"], (child) => {
            registerModeControl(child, () => state.lang);
          });
        } else {
          registerModeControl(ctx, () => state.lang);
        }
      } catch (err) {
        fenceWarn(ctx, "mode control slot failed", err);
      }

      try {
        if (ctx && typeof ctx.inject === "function") {
          ctx.inject(["modelDirectories", "sessions"], (child) => {
            if (child && typeof child.effect === "function") {
              child.effect(() => bindScopedModelDirectories(child), "dsh-acp-client: model catalog scope");
            } else {
              bindScopedModelDirectories(child);
            }
          });
        } else {
          bindScopedModelDirectories(ctx);
        }
      } catch (err) {
        console.error("dsh-acp-client: model catalog scope", err);
      }

      try {
        const loc = ctx && typeof ctx.get === "function" ? ctx.get("locale") : undefined;
        if (loc && typeof loc.subscribe === "function") {
          ctx.effect(() => loc.subscribe(() => {
            state.lang = langOf(ctx);
          }));
        }
      } catch {}

      ctx.effect(() => () => {
        clearClientStores();
        agentListListeners.clear();
        for (const hidden of document.querySelectorAll("[" + HIDDEN_ATTR + "=\"1\"]")) {
          try { hidden.removeAttribute(HIDDEN_ATTR); } catch {}
        }
        for (const host of document.querySelectorAll("[data-dsh-acp-host]")) {
          try { host.removeAttribute("data-dsh-acp-host"); } catch {}
        }
        if (styleTag.isConnected) styleTag.remove();
      });
    }

    exports.apply = apply;
    exports.inject = ["slots"];
    exports.name = "dsh-acp-client-web";
    exports.DEFAULT_ACP_PROVIDERS = DEFAULT_ACP_PROVIDERS;
    exports.FENCE_LANG = FENCE_LANG;
    exports.FENCE_LANGS = FENCE_LANGS;
    exports.ELICITATION_PATH = ELICITATION_PATH;
    exports.MODE_PATH = MODE_PATH;
    exports.AGENTS_PATH = AGENTS_PATH;
    exports.FENCE_SLOT = FENCE_SLOT;
    exports.MODE_SLOT = MODE_SLOT;
    exports.AcpStandaloneCard = AcpStandaloneCard;
    exports.AcpModeControl = AcpModeControl;
    exports.isClusterableSnapshot = isClusterableSnapshot;
    exports.FENCE_LAYER_ID = FENCE_LAYER_ID;
    exports.MODE_LAYER_ID = MODE_LAYER_ID;
    exports.FENCE_LOG_PREFIX = FENCE_LOG_PREFIX;
    exports.resolveAcpFence = resolveAcpFence;
    exports.scopedSnapshotKey = scopedSnapshotKey;
    exports.clearClientStores = clearClientStores;
    exports.initialFormValues = initialFormValues;
    exports.missingRequiredFields = missingRequiredFields;
    exports.formatAnswerError = formatAnswerError;
    exports.AcpToolFence = AcpToolFence;
    exports.AcpProcessSummary = AcpProcessSummary;
    exports.registerToolFence = registerToolFence;
    exports.registerModeControl = registerModeControl;
    exports.findTurnClusterKey = findTurnClusterKey;
    exports.hasActionablePermission = hasActionablePermission;
    exports.upsertClusterMember = upsertClusterMember;
    exports.listClusterTools = listClusterTools;
    exports.clusterHostId = clusterHostId;
    exports.summaryToolsFromSnapshots = summaryToolsFromSnapshots;
    exports.summarizeTools = summarizeTools;
    exports.latestSnapshotFromCode = latestSnapshotFromCode;
    exports.forwardingProxy = forwardingProxy;
    return module.exports;
  }
});
