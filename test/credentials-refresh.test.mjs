/**
 * credentials.js 的刷新凭据形态判定测试。
 *
 * 覆盖本次修复的前置判定：data.bin 里的 oauth_refresh_token_v2 是桌面端加密密文时，
 * harvestDesktopOAuth 必须把 refreshToken 留空并写下 refreshTokenIssue，避免续期逻辑
 * 拿它盲目调 OAuthRefreshToken 并把结果误归因成「服务端作废登录态」。
 *
 * 运行：node test/credentials-refresh.test.mjs
 */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { harvestDesktopOAuth, refreshTokenStatus } from "../credentials.js";

let checks = 0;

function ok(cond, label) {
  checks += 1;
  assert.ok(cond, label);
}

function eq(actual, expected, label) {
  checks += 1;
  assert.deepEqual(actual, expected, label);
}

const jwt = (() => {
  const enc = (obj) => Buffer.from(JSON.stringify(obj), "utf8").toString("base64url");
  return `${enc({ alg: "HS256", typ: "JWT" })}.${enc({ exp: 2000000000, typ: "refresh" })}.signature`;
})();

// 1) refreshTokenStatus：合法 JWT 可用
eq(refreshTokenStatus(jwt), { usable: true, reason: "ok" }, "JWT 刷新型态应可用");

// 2) refreshTokenStatus：空值
eq(refreshTokenStatus(""), { usable: false, reason: "empty" }, "空值应为 empty");
eq(refreshTokenStatus("   "), { usable: false, reason: "empty" }, "纯空白应为 empty");
eq(refreshTokenStatus(null), { usable: false, reason: "empty" }, "非字符串应为 empty");

// 3) refreshTokenStatus：桌面端加密密文（base64、无点分隔）
{
  const sealed = "Z0FBQUFBQn" + "bX".repeat(69);
  eq(refreshTokenStatus(sealed), { usable: false, reason: "not-jwt" }, "base64 密文应为 not-jwt");
}

// 4) refreshTokenStatus：含不可打印字节（真实密文解码后的形态）
eq(refreshTokenStatus("abc\u0007def" + "x".repeat(60)), { usable: false, reason: "non-printable" }, "含控制字符应为 non-printable");

// 5) refreshTokenStatus：长度异常
eq(refreshTokenStatus("short.token.value"), { usable: false, reason: "too-short" }, "过短应为 too-short");
eq(refreshTokenStatus(`${jwt}${"a".repeat(8300)}`), { usable: false, reason: "too-long" }, "超长应为 too-long");

/** 造一个临时 APPDATA 下的 data.bin。 */
function withDataBin(payload, fn) {
  const tmp = mkdtempSync(join(tmpdir(), "cred-refresh-"));
  const dir = join(tmp, "com.orcaterm-desktop.app");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "data.bin"), JSON.stringify(payload), "utf8");
  const prev = process.env.APPDATA;
  process.env.APPDATA = tmp;
  return (async () => {
    try {
      await fn();
    } finally {
      if (prev === undefined) delete process.env.APPDATA;
      else process.env.APPDATA = prev;
      rmSync(tmp, { recursive: true, force: true });
    }
  })();
}

// 6) data.bin 里是密文：refreshToken 留空 + 记 issue
await withDataBin(
  { oauth_access_token: "eyJhbGciOiJIUzI1NiJ9.access.payload", oauth_refresh_token_v2: "Z0FBQUFBQn" + "bX".repeat(69), oauth_expires_at: "2026-01-01T00:00:00Z" },
  async () => {
    const cred = await harvestDesktopOAuth();
    ok(cred, "应解析出 data.bin 凭证");
    eq(cred.refreshToken, "", "密文刷新凭据不得作为 refreshToken");
    eq(cred.refreshTokenIssue, "not-jwt", "应记录 not-jwt");
    ok(/data\.bin$/.test(cred.source), "来源应为 data.bin");
  }
);

// 7) data.bin 里是合法 JWT：refreshToken 正常透出，issue 为空
await withDataBin(
  { oauth_access_token: "eyJhbGciOiJIUzI1NiJ9.access.payload", oauth_refresh_token_v2: jwt, oauth_expires_at: "2026-01-01T00:00:00Z" },
  async () => {
    const cred = await harvestDesktopOAuth();
    ok(cred, "应解析出 data.bin 凭证");
    eq(cred.refreshToken, jwt, "合法刷新凭据应原样透出");
    eq(cred.refreshTokenIssue, "", "合法刷新凭据不应产生 issue");
  }
);

// 8) data.bin 里没有刷新凭据字段：refreshToken 为空、issue 为 empty
await withDataBin({ oauth_access_token: "eyJhbGciOiJIUzI1NiJ9.access.payload" }, async () => {
  const cred = await harvestDesktopOAuth();
  ok(cred, "应解析出 data.bin 凭证");
  eq(cred.refreshToken, "", "缺字段时 refreshToken 为空");
  eq(cred.refreshTokenIssue, "empty", "缺字段时 issue 为 empty");
});

console.log(`CREDENTIALS REFRESH TESTS PASSED (${checks} checks)`);
