import assert from "node:assert/strict";
import path from "node:path";
import { test } from "node:test";

import { quoteWinArg, resolveSpawnCommand } from "../src/protocol/launch-command.js";

function makeVirtualWinFs(entries) {
  const files = new Map();
  for (const [rawPath, content] of Object.entries(entries)) {
    const key = path.win32.normalize(rawPath).toLowerCase();
    files.set(key, content);
  }
  const lookup = (filePath) => files.get(path.win32.normalize(String(filePath)).toLowerCase());
  return {
    existsSync: (filePath) => lookup(filePath) !== undefined,
    statSync: (filePath) => {
      const val = lookup(filePath);
      if (val === undefined) {
        const err = new Error(`ENOENT: ${filePath}`);
        err.code = "ENOENT";
        throw err;
      }
      return {
        isFile: () => true,
        size: Buffer.byteLength(val, "utf8"),
      };
    },
    readFileSync: (filePath) => {
      const val = lookup(filePath);
      if (val === undefined) {
        const err = new Error(`ENOENT: ${filePath}`);
        err.code = "ENOENT";
        throw err;
      }
      return val;
    },
  };
}

const MODERN_CODEBUDDY_CMD = [
  "@ECHO off",
  "GOTO start",
  ":find_dp0",
  "SET dp0=%~dp0",
  "EXIT /b",
  ":start",
  "SETLOCAL",
  "CALL :find_dp0",
  "",
  'IF EXIST "%dp0%\\node.exe" (',
  '  SET "_prog=%dp0%\\node.exe"',
  ") ELSE (",
  '  SET "_prog=node"',
  "  SET PATHEXT=%PATHEXT:;.JS;=;%",
  ")",
  "",
  'endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\node_modules\\@tencent-ai\\codebuddy-code\\bin\\codebuddy" %*',
].join("\r\n");

const NPM_NPX_CMD = [
  ":: Created by npm, please don't edit manually.",
  "@ECHO OFF",
  "",
  "SETLOCAL",
  "",
  'SET "NODE_EXE=%~dp0\\node.exe"',
  'IF NOT EXIST "%NODE_EXE%" (',
  '  SET "NODE_EXE=node"',
  ")",
  "",
  'SET "NPX_CLI_JS=%~dp0\\node_modules\\npm\\bin\\npx-cli.js"',
  'FOR /F "delims=" %%F IN (\'CALL "%NODE_EXE%" "%NPX_CLI_JS%" --version 2^>NUL\') DO SET NPM_PREFIX_NPX_CLI_JS=%%F\\node_modules\\npm\\bin\\npx-cli.js',
  'IF EXIST "%NPM_PREFIX_NPX_CLI_JS%" (',
  '  SET "NPX_CLI_JS=%NPM_PREFIX_NPX_CLI_JS%"',
  ")",
  "",
  '"%NODE_EXE%" "%NPX_CLI_JS%" %*',
].join("\r\n");

const CLASSIC_NODE_FLAGS_CMD = [
  "@IF EXIST \"%~dp0\\node.exe\" (",
  '  "%~dp0\\node.exe" --no-warnings "%~dp0\\node_modules\\demo\\bin\\cli.js" %*',
  ") ELSE (",
  '  @SETLOCAL',
  '  @SET PATHEXT=%PATHEXT:;.JS;=;%',
  '  node --no-warnings "%~dp0\\node_modules\\demo\\bin\\cli.js" %*',
  ")",
].join("\r\n");

test("resolveSpawnCommand leaves non-win32 commands untouched", () => {
  const args = ["--acp"];
  for (const platform of ["darwin", "linux"]) {
    const out = resolveSpawnCommand("codebuddy", args, { PATH: "/usr/bin" }, { platform });
    assert.deepEqual(out, { command: "codebuddy", args: ["--acp"] });
    assert.notEqual(out.args, args);
  }
});

test("resolveSpawnCommand resolves modern cmd-shim with and without sibling node.exe and forward slashes", () => {
  const base = "C:\\Users\\alice\\AppData\\Local\\dsh-node";
  const script = `${base}\\node_modules\\@tencent-ai\\codebuddy-code\\bin\\codebuddy`;

  const withNode = makeVirtualWinFs({
    [`${base}\\codebuddy.cmd`]: MODERN_CODEBUDDY_CMD,
    [`${base}\\node.exe`]: "",
    [script]: "",
  });
  const res1 = resolveSpawnCommand(
    "C:/Users/alice/AppData/Local/dsh-node/codebuddy.cmd",
    ["--acp"],
    {},
    { platform: "win32", pathApi: path.win32, fs: withNode },
  );
  assert.deepEqual(res1, {
    command: `${base}\\node.exe`,
    args: [script, "--acp"],
  });

  const withoutNode = makeVirtualWinFs({
    [`${base}\\codebuddy.cmd`]: MODERN_CODEBUDDY_CMD,
    [script]: "",
  });
  const res2 = resolveSpawnCommand(
    `${base}\\codebuddy.cmd`,
    ["--version"],
    {},
    { platform: "win32", pathApi: path.win32, fs: withoutNode },
  );
  assert.deepEqual(res2, {
    command: "node",
    args: [script, "--version"],
  });
});

test("resolveSpawnCommand resolves bare names via PATH/PathExt including quoted PATH entries", () => {
  const binDir = "C:\\Tools\\Node Bin";
  const codebuddyScript = `${binDir}\\node_modules\\@tencent-ai\\codebuddy-code\\bin\\codebuddy`;
  const npxScript = `${binDir}\\node_modules\\npm\\bin\\npx-cli.js`;
  const pnpmRealExe = `${binDir}\\pnpm-real.exe`;
  const vfs = makeVirtualWinFs({
    [`${binDir}\\codebuddy.cmd`]: MODERN_CODEBUDDY_CMD,
    [codebuddyScript]: "",
    [`${binDir}\\npx.cmd`]: NPM_NPX_CMD,
    [npxScript]: "",
    [`${binDir}\\pnpm.cmd`]: `@ECHO off\r\n"%~dp0\\pnpm-real.exe" %*\r\n`,
    [pnpmRealExe]: "",
    [`${binDir}\\node.exe`]: "",
  });
  const env = { Path: `"${binDir}";C:\\Windows\\System32`, PathExt: ".COM;.EXE;.BAT;.CMD" };
  const opts = { platform: "win32", pathApi: path.win32, fs: vfs };

  assert.deepEqual(resolveSpawnCommand("codebuddy", ["--acp"], env, opts), {
    command: `${binDir}\\node.exe`,
    args: [codebuddyScript, "--acp"],
  });
  assert.deepEqual(resolveSpawnCommand("npx", ["-y", "pkg"], env, opts), {
    command: `${binDir}\\node.exe`,
    args: [npxScript, "-y", "pkg"],
  });
  assert.deepEqual(resolveSpawnCommand("pnpm", ["--version"], env, opts), {
    command: pnpmRealExe,
    args: ["--version"],
  });
});

test("resolveSpawnCommand preserves classic cmd-shim node flags and handles UTF-8 BOM + CRLF", () => {
  const dir = "C:\\npm";
  const entry = `${dir}\\node_modules\\demo\\bin\\cli.js`;
  const vfs = makeVirtualWinFs({
    [`${dir}\\demo.cmd`]: `\uFEFF${CLASSIC_NODE_FLAGS_CMD}`,
    [`${dir}\\node.exe`]: "",
    [entry]: "",
  });
  assert.deepEqual(
    resolveSpawnCommand(`${dir}\\demo.cmd`, ["--flag"], {}, { platform: "win32", pathApi: path.win32, fs: vfs }),
    {
      command: `${dir}\\node.exe`,
      args: ["--no-warnings", entry, "--flag"],
    },
  );
});

test("resolveSpawnCommand passes .exe and missing bare commands through unchanged", () => {
  const vfs = makeVirtualWinFs({
    "C:\\bin\\real.exe": "",
  });
  const opts = { platform: "win32", pathApi: path.win32, fs: vfs };
  assert.deepEqual(resolveSpawnCommand("C:\\bin\\real.exe", ["--acp"], {}, opts), {
    command: "C:\\bin\\real.exe",
    args: ["--acp"],
  });
  assert.deepEqual(resolveSpawnCommand("nonexistent-cli", ["--acp"], { PATH: "C:\\bin" }, opts), {
    command: "nonexistent-cli",
    args: ["--acp"],
  });
});

test("resolveSpawnCommand falls back to cmd.exe for unparseable or dangling shims and enforces UNSAFE_ARG", () => {
  const dir = "C:\\My Tools";
  const customCmd = `${dir}\\custom.cmd`;
  const danglingCmd = `${dir}\\dangling.cmd`;
  const vfs = makeVirtualWinFs({
    [customCmd]: "@echo off\r\ncustom_runner %*\r\n",
    [danglingCmd]: MODERN_CODEBUDDY_CMD, // target script intentionally missing
  });
  const env = { ComSpec: "C:\\Windows\\System32\\cmd.exe" };
  const opts = { platform: "win32", pathApi: path.win32, fs: vfs };

  assert.deepEqual(resolveSpawnCommand(customCmd, ["hello world", "plain"], env, opts), {
    command: "C:\\Windows\\System32\\cmd.exe",
    args: ["/d", "/s", "/c", `""${customCmd}" "hello world" plain"`],
    windowsVerbatimArguments: true,
  });

  assert.deepEqual(resolveSpawnCommand(danglingCmd, ["--version"], env, opts), {
    command: "C:\\Windows\\System32\\cmd.exe",
    args: ["/d", "/s", "/c", `""${danglingCmd}" --version"`],
    windowsVerbatimArguments: true,
  });

  for (const bad of ['a"b', "a%b", "a!b", "a\rb", "a\nb", "a\0b"]) {
    assert.throws(() => quoteWinArg(bad), (err) => err && err.code === "UNSAFE_ARG");
    assert.throws(() => resolveSpawnCommand(customCmd, [bad], env, opts), (err) => err && err.code === "UNSAFE_ARG");
  }

  // Batch delimiters (=, ,, ;) must be quoted for cmd.exe fallback.
  assert.equal(quoteWinArg("--omit=dev"), '"--omit=dev"');
  assert.equal(quoteWinArg("a,b"), '"a,b"');
  assert.equal(quoteWinArg("a;b"), '"a;b"');

  // Extensionless POSIX #!/bin/sh shim must not shadow .cmd/.exe on Windows.
  const shimDir = "C:\\npm-global";
  const realScript = `${shimDir}\\node_modules\\@tencent-ai\\codebuddy-code\\bin\\codebuddy`;
  const shadowVfs = makeVirtualWinFs({
    [`${shimDir}\\codebuddy`]: "#!/bin/sh\nexec node foo\n",
    [`${shimDir}\\codebuddy.cmd`]: MODERN_CODEBUDDY_CMD,
    [`${shimDir}\\node.exe`]: "",
    [realScript]: "",
  });
  const shadowOpts = { platform: "win32", pathApi: path.win32, fs: shadowVfs };
  assert.deepEqual(resolveSpawnCommand(`${shimDir}\\codebuddy`, ["--acp"], env, shadowOpts), {
    command: `${shimDir}\\node.exe`,
    args: [realScript, "--acp"],
  });
  assert.deepEqual(resolveSpawnCommand("codebuddy", ["--acp"], { PATH: `"${shimDir}"` }, shadowOpts), {
    command: `${shimDir}\\node.exe`,
    args: [realScript, "--acp"],
  });

  // Parsed Node shim runs directly without cmd.exe, so special chars are safe as argv elements.
  const codebuddyScript = `${dir}\\node_modules\\@tencent-ai\\codebuddy-code\\bin\\codebuddy`;
  const safeVfs = makeVirtualWinFs({
    [`${dir}\\codebuddy.cmd`]: MODERN_CODEBUDDY_CMD,
    [`${dir}\\node.exe`]: "",
    [codebuddyScript]: "",
  });
  assert.deepEqual(
    resolveSpawnCommand(
      `${dir}\\codebuddy.cmd`,
      ['say "hi" %TEMP% !bang!'],
      env,
      { platform: "win32", pathApi: path.win32, fs: safeVfs },
    ),
    {
      command: `${dir}\\node.exe`,
      args: [codebuddyScript, 'say "hi" %TEMP% !bang!'],
    },
  );
});
