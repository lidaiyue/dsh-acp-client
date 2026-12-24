import assert from "node:assert/strict";
import { test } from "node:test";

import {
  billingBaseOf,
  findAppExecutable,
  parseCreditPackages,
  parseEnterpriseCredits,
  parseInstant,
  regionOf,
  selectWorkBuddyCredential,
} from "../src/quota/providers/codebuddy.js";

function account(overrides = {}) {
  return {
    PackageName: "礼包",
    CapacityType: 1,
    CycleCapacityRemain: 0,
    CycleCapacitySize: 100,
    CycleCapacityRemainPrecise: "0",
    CycleCapacitySizePrecise: "100",
    CycleEndTime: "2027-01-01 00:00:00",
    ExpiredTime: "",
    Status: 0,
    ...overrides,
  };
}

test("billing gateway follows the credential domain", () => {
  assert.equal(regionOf("www.codebuddy.cn"), "cn");
  assert.equal(regionOf("copilot.tencent.com"), "cn");
  assert.equal(regionOf("www.workbuddy.ai"), "global");
  assert.equal(regionOf("www.codebuddy.ai"), "global");

  assert.equal(billingBaseOf("www.codebuddy.cn"), "https://www.codebuddy.cn");
  assert.equal(billingBaseOf("www.workbuddy.ai"), "https://www.workbuddy.ai");
  assert.equal(billingBaseOf("www.codebuddy.ai"), "https://www.codebuddy.ai");
});

test("parseCreditPackages sums the cycle family, not the pool, and avoids float drift", () => {
  const now = parseInstant("2026-11-17 10:00:00");
  const parsed = parseCreditPackages([
    account({ CapacityType: 1, CycleCapacityRemainPrecise: "252.14", CycleCapacitySizePrecise: "300" }),
    // 订阅包：本周期已用完（cycle=0），池子里还有 9000 —— 不能当余额。
    account({
      CapacityType: 2,
      CycleCapacityRemain: 0,
      CycleCapacityRemainPrecise: "0",
      CapacityRemain: 9000,
      CapacityRemainPrecise: "9000",
      CycleCapacitySizePrecise: "1500",
      CycleEndTime: "2026-11-22 15:33:22",
    }),
    account({ CapacityType: 1, CycleCapacityRemainPrecise: "22155.63", CycleCapacitySizePrecise: "24000" }),
    account({ CapacityType: 1, CycleCapacityRemainPrecise: "0.1", CycleCapacitySizePrecise: "1" }),
    account({ CapacityType: 1, CycleCapacityRemainPrecise: "0.2", CycleCapacitySizePrecise: "1" }),
  ], now);
  assert.equal(parsed.total, 22408.07);
  assert.equal(parsed.expiringSoon, 0);
  assert.equal(parsed.packages.length, 4);
  assert.equal(parsed.windows.length, 0);
});

test("parseCreditPackages skips exhausted and expired packages", () => {
  const now = parseInstant("2026-11-17 10:00:00");
  const parsed = parseCreditPackages([
    account({ CycleCapacityRemainPrecise: "50", ExpiredTime: "2026-11-01 00:00:00" }),
    account({ CycleCapacityRemainPrecise: "0" }),
    account({ CycleCapacityRemainPrecise: "80", ExpiredTime: "2026-11-19 00:00:00" }),
  ], now);
  assert.equal(parsed.total, 80);
  assert.equal(parsed.expiringSoon, 80);
  assert.equal(parsed.packages.length, 1);
  assert.equal(typeof parsed.nearestExpiryMs, "number");
});

test("parseCreditPackages reports a monthly window and refresh point independent of timezone", () => {
  const now = parseInstant("2026-11-17 10:00:00");
  const parsed = parseCreditPackages([
    account({
      CapacityType: 2,
      CycleCapacityRemainPrecise: "500",
      CycleCapacitySizePrecise: "1500",
      CycleEndTime: "2026-11-22 15:33:22",
    }),
  ], now);
  assert.equal(parsed.total, 500);
  assert.equal(parsed.windows.length, 1);
  assert.equal(parsed.windows[0].remainingPercent, 33.3);
  assert.equal(parsed.windows[0].resetsAtMs, new Date(2026, 10, 22, 15, 33, 23).getTime());
});

test("parseCreditPackages falls back to the integer field without a precise value", () => {
  const parsed = parseCreditPackages([account({
    CycleCapacityRemain: 7,
    CycleCapacityRemainPrecise: "",
    CycleCapacitySize: 10,
    CycleCapacitySizePrecise: "",
  })], parseInstant("2026-11-17 10:00:00"));
  assert.equal(parsed.total, 7);
});

test("parseEnterpriseCredits treats credit as used and limitNum as the cap", () => {
  const parsed = parseEnterpriseCredits({ Data: { credit: 1234, limitNum: 5000, cycleResetTime: "2026-12-01 00:00:00" } });
  assert.equal(parsed.total, 3766);
  assert.equal(parsed.packages.length, 1);
  assert.equal(parsed.packages[0].monthly, true);
  assert.equal(parsed.windows[0].remainingPercent, 75.3);
  assert.equal(parseEnterpriseCredits({ credit: "x" }), undefined);
});

test("selectWorkBuddyCredential drops cache on sign-out or account switch", () => {
  const cached = {
    accessToken: "new-u1",
    refreshToken: "r-new",
    uid: "u1",
    domain: "www.codebuddy.cn",
    expiresAtMs: 5000,
    lastRefreshAtMs: 2000,
  };
  const storedSameOlder = {
    accessToken: "old-u1",
    refreshToken: "r-old",
    uid: "u1",
    domain: "www.codebuddy.cn",
    expiresAtMs: 3000,
    lastRefreshAtMs: 1000,
  };
  const storedSameNewer = {
    ...storedSameOlder,
    accessToken: "desktop-u1",
    expiresAtMs: 4000,
    lastRefreshAtMs: 3000,
  };
  const storedOtherUser = {
    accessToken: "u2-token",
    refreshToken: "r-u2",
    uid: "u2",
    domain: "www.codebuddy.cn",
    expiresAtMs: 3000,
    lastRefreshAtMs: 1000,
  };

  assert.equal(selectWorkBuddyCredential(undefined, cached), undefined);
  assert.equal(selectWorkBuddyCredential(storedSameOlder, cached), cached);
  assert.equal(selectWorkBuddyCredential(storedSameNewer, cached), storedSameNewer);
  assert.equal(selectWorkBuddyCredential(storedOtherUser, cached), storedOtherUser);
});

test("findAppExecutable auto-detects Windows default install paths and respects overrides", () => {
  const home = "C:\\Users\\alice";
  const env = {
    LOCALAPPDATA: "C:\\Users\\alice\\AppData\\Local",
    ProgramFiles: "C:\\Program Files",
    "ProgramFiles(x86)": "C:\\Program Files (x86)",
  };
  const perUserExe = "C:\\Users\\alice\\AppData\\Local\\Programs\\WorkBuddy\\WorkBuddy.exe";
  const localRootAiExe = "C:\\Users\\alice\\AppData\\Local\\WorkBuddy AI\\WorkBuddy AI.exe";
  const programFilesExe = "C:\\Program Files\\WorkBuddy\\WorkBuddy.exe";
  const programFilesX86AiExe = "C:\\Program Files (x86)\\WorkBuddy AI\\WorkBuddy AI.exe";

  // Prefers per-user Programs\WorkBuddy over Program Files.
  assert.equal(
    findAppExecutable(env, "win32", home, (p) => p === perUserExe || p === programFilesExe),
    perUserExe,
  );
  // Falls back to %LOCALAPPDATA%\WorkBuddy AI, %ProgramFiles%, and %ProgramFiles(x86)%.
  assert.equal(
    findAppExecutable(env, "win32", home, (p) => p === localRootAiExe || p === programFilesExe),
    localRootAiExe,
  );
  assert.equal(
    findAppExecutable(env, "win32", home, (p) => p === programFilesExe),
    programFilesExe,
  );
  assert.equal(
    findAppExecutable(env, "win32", home, (p) => p === programFilesX86AiExe),
    programFilesX86AiExe,
  );
  // Falls back to home\AppData\Local when LOCALAPPDATA is unset.
  assert.equal(
    findAppExecutable({}, "win32", home, (p) => p === perUserExe),
    perUserExe,
  );
  // Explicit override wins and does not fall back if missing.
  const customExe = "D:\\Apps\\WorkBuddy\\WorkBuddy.exe";
  assert.equal(
    findAppExecutable({ ...env, CODEBUDDY_APP_EXECUTABLE: customExe }, "win32", home, (p) => p === customExe || p === perUserExe),
    customExe,
  );
  assert.equal(
    findAppExecutable({ ...env, WORKBUDDY_APP_EXECUTABLE: customExe }, "win32", home, (p) => p === perUserExe),
    undefined,
  );
  // Does not probe macOS/Windows paths on Linux.
  assert.equal(
    findAppExecutable(env, "linux", home, () => true),
    undefined,
  );
});
