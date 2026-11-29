/**
 * credential-chain.js 的候选顺序测试。
 *
 * 重点固定本次修复的优先级：CDP 活 token（9223）是主路径，data.bin OAuth 是次选；
 * 且 data.bin 的刷新凭据不可用时（refreshTokenIssue 非空），链上仍保留该来源但
 * refreshToken 为空，不会被拿去盲发 refresh。
 *
 * 运行：node test/credential-chain.test.mjs
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createCredentialChain, credKey } from "../credential-chain.js";

let checks = 0;

function ok(cond, label) {
  checks += 1;
  assert.ok(cond, label);
}

function eq(actual, expected, label) {
  checks += 1;
  assert.deepEqual(actual, expected, label);
}

const now = Math.floor(Date.now() / 1000);
const liveToken = "eyJhbGciOiJIUzI1NiJ9.live-cdp-payload.signature";
const oauthToken = "eyJhbGciOiJIUzI1NiJ9.data-bin-payload.signature";
const cookieFile = join(tmpdir(), "dsh-oc-chain-test-cookie.txt");

function buildChain({ runtime, live = true, oauth = true, callLog = null }) {
  return createCredentialChain({
    getRuntime: () => runtime,
    cdpPortNow: () => 9223,
    cookieFile,
    harvestLive: async ({ port }) => {
      if (callLog) callLog.push(`live:${port}`);
      if (!live) return null;
      return {
        mode: "oauth",
        token: liveToken,
        refreshToken: "",
        exp: now + 3600,
        userId: "live-user",
        source: `cdp:${port}`,
      };
    },
    harvestOauth: async () => {
      if (callLog) callLog.push("oauth");
      if (!oauth) return null;
      return {
        mode: "oauth",
        token: oauthToken,
        refreshToken: "",
        refreshTokenIssue: "not-jwt",
        exp: now - 60,
        userId: "oauth-user",
        source: "C:\\fake\\data.bin",
      };
    },
    harvestCookies: async () => null,
  });
}

// 1) auto 模式：CDP 活 token 在前，data.bin OAuth 在后
{
  const chain = buildChain({ runtime: { authMode: "auto", desktopAuth: true } });
  const list = await chain.resolveCredentialChain();
  eq(list.length, 2, "auto 模式应有 2 个桌面来源");
  eq(list[0].source, "cdp:9223", "auto：CDP 活 token 应排第一");
  eq(list[1].source, "C:\\fake\\data.bin", "auto：data.bin OAuth 应排第二");
  const picked = await chain.resolveCredential();
  eq(picked.source, "cdp:9223", "auto：首选来源应是 CDP");
}

// 2) desktop 模式：同样 CDP 优先
{
  const chain = buildChain({ runtime: { authMode: "desktop", desktopAuth: true } });
  const list = await chain.resolveCredentialChain();
  eq(list.length, 2, "desktop 模式应有 2 个桌面来源");
  eq(list[0].source, "cdp:9223", "desktop：CDP 活 token 应排第一");
  eq(list[1].source, "C:\\fake\\data.bin", "desktop：data.bin OAuth 应排第二");
}

// 3) CDP 不可用（端口没开 / 桌面端没运行）：差集里只剩 data.bin，且刷新凭据被判不可用
{
  const chain = buildChain({ runtime: { authMode: "auto", desktopAuth: true }, live: false });
  const list = await chain.resolveCredentialChain();
  eq(list.length, 1, "CDP 不可用时只应有 data.bin 一个来源");
  eq(list[0].source, "C:\\fake\\data.bin", "退化为 data.bin 来源");
  eq(list[0].refreshToken, "", "密文刷新凭据不应进入候选链");
  eq(list[0].refreshTokenIssue, "not-jwt", "应保留形态判定原因");
}

// 4) desktopAuth=false：不采集任何桌面来源，也不启动 CDP
{
  const callLog = [];
  const chain = buildChain({ runtime: { authMode: "auto", desktopAuth: false }, callLog });
  const list = await chain.resolveCredentialChain();
  eq(list.length, 0, "关闭桌面凭证后链应为空");
  eq(callLog, [], "不应调用任何桌面端采集函数");
}

// 5) 快照复用：同一实例内重复解析不应重复采集
{
  const callLog = [];
  const chain = buildChain({ runtime: { authMode: "auto", desktopAuth: true }, callLog });
  await chain.resolveCredentialChain();
  const first = callLog.length;
  await chain.resolveCredentialChain();
  ok(first >= 2, "首次解析应采集 live 与 oauth");
  eq(callLog.filter((x) => x === "oauth").length, 1, "data.bin 采集应命中间隙缓存");
  chain.resetCredentialSnapshots();
}

// 6) JWT 公共头/前缀相同但 token 不同，不能共用缓存身份
{
  const shared = "eyJhbGciOiJIUzI1NiJ9.eyJ1c2VySWQiOiJzaGFyZWQtcHJlZml4In0.";
  const tokenA = `${shared}aaaaaaaa`;
  const tokenB = `${shared}bbbbbbbb`;
  ok(tokenA.slice(0, 24) === tokenB.slice(0, 24), "测试 token 必须具有完全相同的前 24 字符");
  const keyA = credKey({ mode: "oauth", source: "data.bin", token: tokenA });
  const keyB = credKey({ mode: "oauth", source: "data.bin", token: tokenB });
  ok(keyA !== keyB, "同来源同前缀的不同 token 必须具有不同 credKey");
  ok(!keyA.includes(tokenA) && !keyA.includes(shared), "credKey 不得泄露完整 token 或其公共前缀");
  eq(credKey({ mode: "oauth", source: "data.bin", token: tokenA }), keyA, "相同 token 与 source 应稳定生成同一 key");
  ok(credKey({ mode: "oauth", source: "cdp:9223", token: tokenA }) !== keyA, "source 仍必须参与身份区分");
}

// 7) session/console credKey 必须使用 mode:source:完整凭证 SHA-256，不保留 cookie。
{
  const cookie = "__Secure-ot_session=super-secret-cookie";
  const hash = createHash("sha256").update(cookie, "utf8").digest("hex");
  const sessionKey = credKey({ mode: "session", source: "patch", cookie });
  eq(sessionKey, `session:patch:${hash}`, "session key 格式必须固定");
  ok(!sessionKey.includes(cookie) && !sessionKey.includes("super-secret"), "session key 不得泄露 cookie");
  ok(credKey({ mode: "session", source: "file", cookie }) !== sessionKey, "session source 必须参与身份");
  eq(credKey({ mode: "session", source: "patch", cookie }), sessionKey, "相同 session 凭证应稳定");

  const consoleCookie = "uin=123; skey=console-secret";
  const consoleHash = createHash("sha256").update(consoleCookie, "utf8").digest("hex");
  const consoleKey = credKey({ mode: "console", source: "patch", cookie: consoleCookie });
  eq(consoleKey, `console:patch:${consoleHash}`, "console key 格式必须固定");
  ok(!consoleKey.includes(consoleCookie) && !consoleKey.includes("console-secret"), "console key 不得泄露 cookie/skey");
}

// 8) 控制台输入中的控制字符必须在进入候选链/请求头前拒绝。
{
  for (const unsafe of ["123\r\nX-Injected: yes", "123\0tail", "123\u0085tail"]) {
    const chain = createCredentialChain({
      getRuntime: () => ({ authMode: "console", uin: unsafe, skey: "secret", desktopAuth: false }),
      cdpPortNow: () => 9223,
      cookieFile,
      harvestLive: async () => null,
      harvestOauth: async () => null,
      harvestCookies: async () => null,
    });
    await assert.rejects(() => chain.resolveCredentialChain(), /非法控制字符/);
    checks += 1;
  }
}

console.log(`CREDENTIAL CHAIN TESTS PASSED (${checks} checks)`);
