import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, test } from "node:test";
import {
  classifyToolKind,
  formatDuration,
  formatToolRow,
  isPureToolText,
  matchToolLine,
  parseToolLines,
  summarizeTools,
  toolsAreLive
} from "../lib/process-summary.js";

const SCREENSHOT_23_35 = [
  "[工具] WebSearch：「今日A股收评 2026-11-18 板块 资金」（已完成）",
  "[工具] WebSearch：「A股 11月18日 北向资金 成交额 涨跌停」（已完成）",
  "[工具] WebSearch：「今日A股热点板块 涨幅 龙虎榜 2026-11-18」（已完成）",
  "[工具] WebSearch：「财经媒体 今日A股收评 券商策略 2026-11-18」（已完成）"
].join("\n");

describe("matchToolLine / parseToolLines", () => {
  test("parses a completed WebSearch line", () => {
    const line = "[工具] WebSearch：「今日A股收评 2026-11-18 板块 资金」（已完成）";
    assert.deepEqual(matchToolLine(line), {
      title: "WebSearch：「今日A股收评 2026-11-18 板块 资金」",
      status: "已完成",
      raw: line
    });
  });

  test("parses live and pending statuses", () => {
    assert.equal(matchToolLine("[工具] WebSearch：「q」（进行中）").status, "进行中");
    assert.equal(matchToolLine("[工具] WebSearch：「q」（等待中）").status, "等待中");
    assert.equal(matchToolLine("[工具] Shell：「ls」（失败）").status, "失败");
    assert.equal(matchToolLine("[工具] Shell：「ls」（已取消）").status, "已取消");
  });

  test("parses a line without a status", () => {
    assert.deepEqual(matchToolLine("[工具] WebSearch：「q」"), {
      title: "WebSearch：「q」",
      status: "",
      raw: "[工具] WebSearch：「q」"
    });
  });

  test("takes the trailing status when the title itself has fullwidth parens", () => {
    const line = "[工具] WebSearch：「收评（已完成）提纲」（进行中）";
    const match = matchToolLine(line);
    assert.equal(match.title, "WebSearch：「收评（已完成）提纲」");
    assert.equal(match.status, "进行中");
  });

  test("ignores surrounding whitespace", () => {
    assert.equal(matchToolLine("  [工具] Read：「a.ts」（已完成）  ").title, "Read：「a.ts」");
  });

  test("returns null for ordinary prose", () => {
    assert.equal(matchToolLine("今日A股主要指数收绿。"), null);
    assert.equal(matchToolLine(""), null);
    assert.equal(matchToolLine("工具 WebSearch：「q」（已完成）"), null);
  });

  test("splits tools from following prose and keeps the prose", () => {
    const text = `${SCREENSHOT_23_35}\n\n今日A股主要指数收绿，成交额尚可。`;
    const parsed = parseToolLines(text);
    assert.equal(parsed.tools.length, 4);
    assert.equal(parsed.tools[0].title, "WebSearch：「今日A股收评 2026-11-18 板块 资金」");
    assert.equal(parsed.prose, "今日A股主要指数收绿，成交额尚可。");
  });

  test("isPureToolText allows blank lines between tool rows only", () => {
    assert.equal(isPureToolText(SCREENSHOT_23_35), true);
    assert.equal(isPureToolText(`${SCREENSHOT_23_35}\n\n今日收评`), false);
    assert.equal(isPureToolText("\n[工具] Read：「a.ts」（已完成）\n\n"), true);
  });
});

describe("classifyToolKind", () => {
  test("classifies web search and fetch titles", () => {
    assert.equal(classifyToolKind("WebSearch：「今日A股收评」"), "search");
    assert.equal(classifyToolKind("web_search"), "search");
    assert.equal(classifyToolKind("Search：「keyword」"), "search");
    assert.equal(classifyToolKind("WebFetch：「https://example.com」"), "fetch");
    assert.equal(classifyToolKind("web_fetch"), "fetch");
    assert.equal(classifyToolKind("fetch"), "fetch");
  });

  test("classifies read, edit/write, and shell titles", () => {
    assert.equal(classifyToolKind("Read：「lib/stream.js」"), "read");
    assert.equal(classifyToolKind("read_file"), "read");
    assert.equal(classifyToolKind("Edit：「lib/client.js」"), "edit");
    assert.equal(classifyToolKind("Write：「notes.md」"), "edit");
    assert.equal(classifyToolKind("StrReplace"), "edit");
    assert.equal(classifyToolKind("Shell：「ls」"), "shell");
    assert.equal(classifyToolKind("Bash：「pwd」"), "shell");
    assert.equal(classifyToolKind("execute"), "shell");
  });

  test("falls back to other for unknown tools", () => {
    assert.equal(classifyToolKind("Think"), "other");
    assert.equal(classifyToolKind("SwitchMode"), "other");
    assert.equal(classifyToolKind(""), "other");
  });
});

describe("summarizeTools", () => {
  test("folds the four WebSearch lines from the 23:35 screenshot into one web summary", () => {
    const tools = parseToolLines(SCREENSHOT_23_35).tools;
    assert.equal(tools.length, 4);
    assert.equal(summarizeTools(tools, "zh"), "获取了 4 个网页");
    assert.equal(summarizeTools(tools, "en"), "Retrieved 4 web pages");
  });

  test("uses singular English for one web page", () => {
    const tools = parseToolLines("[工具] WebSearch：「q」（已完成）").tools;
    assert.equal(summarizeTools(tools, "en"), "Retrieved 1 web page");
    assert.equal(summarizeTools(tools, "zh"), "获取了 1 个网页");
  });

  test("summarizes read, edit, and shell kinds", () => {
    const text = [
      "[工具] Read：「a.ts」（已完成）",
      "[工具] Read：「b.ts」（已完成）",
      "[工具] Edit：「a.ts」（已完成）",
      "[工具] Shell：「ls」（已完成）"
    ].join("\n");
    const tools = parseToolLines(text).tools;
    assert.equal(summarizeTools(tools, "zh"), "读取了 2 个文件 · 编辑了 1 个文件 · 执行了 1 条命令");
    assert.equal(summarizeTools(tools, "en"), "Read 2 files · Edited 1 file · Ran 1 command");
  });

  test("joins mixed web and file kinds with a middle dot", () => {
    const text = [
      "[工具] WebSearch：「q」（已完成）",
      "[工具] WebFetch：「https://example.com」（已完成）",
      "[工具] Read：「a.ts」（已完成）"
    ].join("\n");
    const tools = parseToolLines(text).tools;
    assert.equal(summarizeTools(tools, "zh"), "获取了 2 个网页 · 读取了 1 个文件");
    assert.equal(summarizeTools(tools, "en"), "Retrieved 2 web pages · Read 1 file");
  });

  test("falls back to a generic tool count", () => {
    const tools = parseToolLines("[工具] Think：「plan」（已完成）\n[工具] SwitchMode（已完成）").tools;
    assert.equal(summarizeTools(tools, "zh"), "调用了 2 个工具");
    assert.equal(summarizeTools(tools, "en"), "Called 2 tools");
  });

  test("uses official live labels while any tool is pending or in progress", () => {
    const searching = parseToolLines("[工具] WebSearch：「q」（进行中）").tools;
    assert.equal(toolsAreLive(searching), true);
    assert.equal(summarizeTools(searching, "zh"), "正在搜索网页");
    assert.equal(summarizeTools(searching, "en"), "Searching the web");

    const waiting = parseToolLines("[工具] Read：「a.ts」（等待中）").tools;
    assert.equal(summarizeTools(waiting, "zh"), "正在读取文件");
    assert.equal(summarizeTools(waiting, "en"), "Reading files");

    const mixedLive = parseToolLines(
      "[工具] WebSearch：「q」（已完成）\n[工具] Shell：「ls」（进行中）"
    ).tools;
    assert.equal(summarizeTools(mixedLive, "zh"), "正在搜索网页 · 正在运行命令");
  });

  test("uses visiting-pages live copy for fetch-only work", () => {
    const tools = parseToolLines("[工具] WebFetch：「https://example.com」（进行中）").tools;
    assert.equal(summarizeTools(tools, "zh"), "正在访问网页");
    assert.equal(summarizeTools(tools, "en"), "Visiting web pages");
  });

  test("appends a duration only when the caller supplies a real value", () => {
    const tools = parseToolLines(SCREENSHOT_23_35).tools;
    assert.equal(summarizeTools(tools, "zh"), "获取了 4 个网页");
    assert.equal(summarizeTools(tools, "zh", { durationSeconds: 13 }), "获取了 4 个网页 13s");
    assert.equal(summarizeTools(tools, "zh", { durationText: "13s" }), "获取了 4 个网页 13s");
    assert.equal(summarizeTools(tools, "zh", { durationSeconds: Number.NaN }), "获取了 4 个网页");
    assert.equal(formatDuration(-1), "");
    assert.equal(formatDuration(undefined), "");
  });

  test("formats expanded rows without the [工具] prefix", () => {
    const tool = matchToolLine("[工具] WebSearch：「q」（已完成）");
    assert.equal(formatToolRow(tool), "WebSearch：「q」（已完成）");
    assert.equal(formatToolRow({ title: "Read：「a.ts」", status: "" }), "Read：「a.ts」");
  });
});

describe("client helper copy stays in sync with process-summary.js", () => {
  test("the ModuleLoader client copy returns the same results as this module", () => {
    const root = join(dirname(fileURLToPath(import.meta.url)), "..");
    const source = readFileSync(join(root, "lib/client.js"), "utf8");
    const begin = source.indexOf("/* process-summary:begin */");
    const end = source.indexOf("/* process-summary:end */");
    assert.ok(begin >= 0, "client.js is missing process-summary:begin");
    assert.ok(end > begin, "client.js is missing process-summary:end");
    const block = source.slice(begin + "/* process-summary:begin */".length, end);
    const clientApi = new Function(
      `${block}; return { classifyToolKind, formatDuration, formatToolRow, isPureToolText, matchToolLine, parseToolLines, summarizeTools, toolsAreLive };`
    )();
    const fixtures = [
      SCREENSHOT_23_35,
      "[工具] WebSearch：「q」（进行中）",
      "[工具] WebFetch：「https://example.com」（已完成）",
      "[工具] Read：「a.ts」（等待中）\n[工具] Edit：「a.ts」（已完成）\n[工具] Shell：「ls」（失败）",
      "[工具] Think：「plan」（已完成）",
      "[工具] WebSearch：「收评（已完成）提纲」（进行中）\n正文第一段",
      ""
    ];
    for (const text of fixtures) {
      const officialParsed = parseToolLines(text);
      const clientParsed = clientApi.parseToolLines(text);
      assert.deepEqual(clientParsed, officialParsed, `parseToolLines diverged for: ${text}`);
      for (const lang of ["zh", "en"]) {
        assert.equal(
          clientApi.summarizeTools(officialParsed.tools, lang),
          summarizeTools(officialParsed.tools, lang),
          `summarizeTools(${lang}) diverged for: ${text}`
        );
      }
      assert.equal(clientApi.isPureToolText(text), isPureToolText(text));
      for (const tool of officialParsed.tools) {
        assert.equal(clientApi.classifyToolKind(tool.title), classifyToolKind(tool.title));
        assert.equal(clientApi.formatToolRow(tool), formatToolRow(tool));
      }
    }
    assert.equal(clientApi.formatDuration(13), formatDuration(13));
    assert.equal(clientApi.toolsAreLive(parseToolLines("[工具] Read：「a」（进行中）").tools), true);
  });
});

test("legacy [工具] lines still parse next to a tool fence", () => {
  const text = [
    "```dsh-acp-tool",
    '{"v":1,"toolCallId":"t1","title":"WebSearch","status":"completed","seq":2}',
    "```",
    "",
    "[工具] Edit a.ts（已完成）",
    "[工具] WebSearch（进行中）"
  ].join("\n");
  const parsed = parseToolLines(text);
  assert.deepEqual(parsed.tools.map((tool) => ({ title: tool.title, status: tool.status })), [
    { title: "Edit a.ts", status: "已完成" },
    { title: "WebSearch", status: "进行中" }
  ]);
  assert.equal(parsed.tools.length, 2);
});
