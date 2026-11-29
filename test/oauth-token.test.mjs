/**
 * oauth-token.js 的续期归因测试。
 *
 * 覆盖本次修复的两处判定：
 *   1) data.bin 里的 refresh 凭据是密文（非 JWT）时，不发 refresh 请求，直接标「本地刷新凭据不可用」；
 *   2) 服务端返回 INVALID_REFRESH_TOKEN 时，文案不得断言「服务端已整体作废登录态」；
 *   3) 正常成功路径行为不变（照旧发请求、照旧解析 token / exp）。
 *
 * 运行：node test/oauth-token.test.mjs
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fsPromises, { mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { inspect } from "node:util";
import { createOAuthClient, LOCAL_REFRESH_UNAVAILABLE } from "../oauth-token.js";
import { acquireFileLock } from "../file-lock.js";
import { credentialErrorCode } from "../protocol.js";
import { createService } from "../service.js";

let checks = 0;

function ok(cond, label) {
  checks += 1;
  assert.ok(cond, label);
}

function eq(actual, expected, label) {
  checks += 1;
  assert.deepEqual(actual, expected, label);
}

/** 构造 base64url JWT（签名随意）。 */
function makeJwt(payload) {
  const enc = (obj) => Buffer.from(JSON.stringify(obj), "utf8").toString("base64url");
  return `${enc({ alg: "HS256", typ: "JWT" })}.${enc(payload)}.signature`;
}

const exp = Math.floor(Date.now() / 1000) + 3600;
const accessToken = makeJwt({ exp: exp - 60, userId: "user-1" });
const refreshToken = makeJwt({ exp: exp + 86400, typ: "refresh", userId: "user-1" });
/** 桌面端加密密文：148 字符 base64，无点分隔，不是 JWT。 */
const sealedRefresh = "Z0FBQUFBQn" + "bX".repeat(69);

function jsonResponse(payload) {
  return new Response(JSON.stringify(payload), { status: 200, headers: { "content-type": "application/json" } });
}

function overrideKey(cred) {
  const source = String(cred.source || "");
  const userId = String(cred.userId || "");
  const refreshTokenHash = createHash("sha256").update(cred.refreshToken, "utf8").digest("hex");
  return createHash("sha256").update(JSON.stringify([source, userId, refreshTokenHash]), "utf8").digest("hex");
}

function overrideEntry(cred, token, at = 1) {
  return {
    source: String(cred.source || ""),
    userId: String(cred.userId || ""),
    refreshTokenHash: createHash("sha256").update(cred.refreshToken, "utf8").digest("hex"),
    token,
    at,
  };
}

async function expectReject(fn) {
  try {
    await fn();
  } catch (error) {
    return error;
  }
  return null;
}

/** 同步替换 node:fs/promises 的具名导出，oauth-token.js 的已绑定 import 也会使用替身。 */
async function mockFsMethod(method, replacement, fn) {
  const original = fsPromises[method];
  fsPromises[method] = (...args) => replacement(original, ...args);
  syncBuiltinESMExports();
  try {
    return await fn();
  } finally {
    fsPromises[method] = original;
    syncBuiltinESMExports();
  }
}

// 1) 密文刷新凭据：不发请求，直接归因为「本地刷新凭据不可用」
{
  let calls = 0;
  const client = createOAuthClient({
    upstreamFetch: async () => {
      calls += 1;
      return jsonResponse({ data: { Response: { Code: 0, AccessToken: accessToken } } });
    },
    warn: () => {},
  });

  const error = await expectReject(() =>
    client.refreshOAuthToken({ mode: "oauth", source: "C:\\fake\\data.bin", token: accessToken, refreshToken: sealedRefresh })
  );
  ok(error, "密文刷新凭据应抛错");
  eq(calls, 0, "密文刷新凭据不得发起 refresh 请求");
  eq(error.credentialCode, LOCAL_REFRESH_UNAVAILABLE, "应标记 LOCAL_REFRESH_UNAVAILABLE");
  ok(/本地刷新凭据不可用/.test(error.message), "文案应指出本地刷新凭据不可用");
  ok(/not-jwt/.test(error.message), "文案应带上形态判定原因");
  ok(!/已被服务端整体作废/.test(error.message), "不得断言服务端整体作废");
  ok(/启动 OrcaTerm/.test(error.message), "应优先引导走 CDP 主路径");
}

// 2) 含不可打印字节的刷新凭据：同样不发请求
{
  let calls = 0;
  const client = createOAuthClient({
    upstreamFetch: async () => {
      calls += 1;
      return jsonResponse({ data: { Response: { Code: 0, AccessToken: accessToken } } });
    },
    warn: () => {},
  });

  const error = await expectReject(() =>
    client.refreshOAuthToken({ mode: "oauth", source: "C:\\fake\\data.bin", token: accessToken, refreshToken: "abc\u0001def" + "x".repeat(60) })
  );
  ok(error, "不可打印刷新凭据应抛错");
  eq(calls, 0, "不可打印刷新凭据不得发起 refresh 请求");
  ok(/non-printable/.test(error.message), "文案应带上 non-printable");
  eq(error.credentialCode, LOCAL_REFRESH_UNAVAILABLE, "应标记 LOCAL_REFRESH_UNAVAILABLE");
}

// 3) 服务端返回 INVALID_REFRESH_TOKEN：文案纠偏，不再断言「服务端作废登录态」
{
  const client = createOAuthClient({
    upstreamFetch: async () =>
      jsonResponse({ data: { Response: { Error: { Code: "INVALID_REFRESH_TOKEN", Message: "invalid refresh token" } } } }),
    warn: () => {},
  });

  const error = await expectReject(() =>
    client.refreshOAuthToken({ mode: "oauth", source: "C:\\fake\\data.bin", token: accessToken, refreshToken })
  );
  ok(error, "INVALID_REFRESH_TOKEN 应抛错");
  ok(/INVALID_REFRESH_TOKEN/.test(error.message), "文案应带上游错误码");
  ok(/本地刷新凭据不可用/.test(error.message), "文案应改为「本地刷新凭据不可用」");
  ok(/重新登录/.test(error.message), "文案仍应给出重登兜底");
  ok(!/已被服务端整体作废/.test(error.message), "不得断言「已被服务端整体作废」");
  ok(!/唯一的办法是在 OrcaTerm 窗口退出登录/.test(error.message), "不得把重登说成唯一办法");
  ok(/启动 OrcaTerm/.test(error.message), "应先引导走 CDP 主路径");
  eq(error.credentialCode, "INVALID_REFRESH_TOKEN", "应保留 INVALID_REFRESH_TOKEN 错误码供降级链归因");
}

// 4) 正常成功路径不变：照旧发一次请求、带上 refreshToken、解析出 token 与 exp
{
  const nextPayload = { exp, userId: "user-1" };
  const nextToken = makeJwt(nextPayload);
  let seen = null;
  const client = createOAuthClient({
    upstreamFetch: async (url, init) => {
      seen = { url, body: JSON.parse(init.body), headers: init.headers };
      return jsonResponse({ data: { Response: { Code: 0, AccessToken: nextToken, ExpiresIn: 7200 } } });
    },
    warn: () => {},
  });

  const result = await client.refreshOAuthToken({
    mode: "oauth",
    source: "C:\\fake\\data.bin",
    token: accessToken,
    refreshToken,
    userId: "user-1",
  });
  ok(seen, "应发起 refresh 请求");
  ok(/OAuthRefreshToken/.test(seen.url), "应打到 OAuthRefreshToken 端点");
  eq(seen.body.action, "OAuthRefreshToken", "请求 action 不变");
  eq(seen.body.data.accessToken, accessToken, "请求应带 accessToken");
  eq(seen.body.data.refreshToken, refreshToken, "请求应带 refreshToken");
  eq(result.token, nextToken, "应返回新 token");
  eq(result.exp, exp, "exp 应取自新 token");
  eq(result.newRefreshToken, null, "上游未轮换时不产生 newRefreshToken");
  eq(Object.keys(result), ["token", "exp", "userId", "newRefreshToken", "responseKeys"], "请求凭证不得新增为可枚举输出字段");
  eq(Object.getOwnPropertySymbols(result), [], "refresh 结果不得暴露内部请求上下文的 Symbol");
  const diagnosticText = inspect(result, { showHidden: true, depth: null });
  ok(!diagnosticText.includes(accessToken), "showHidden 诊断不得带出原始请求 access token");
  ok(!diagnosticText.includes(refreshToken), "showHidden 诊断不得带出原始请求 refresh token");
  ok(diagnosticText.includes(nextToken), "showHidden 诊断仍可显示契约内的新 token");
  const diagnostic = client.getLastRefresh();
  ok(!JSON.stringify(diagnostic).includes(accessToken), "lastRefresh 不得记录 access token");
  ok(!JSON.stringify(diagnostic).includes(refreshToken), "lastRefresh 不得记录 refresh token");
}

// 5) 空刷新凭据沿用旧行为（只带 accessToken 发请求），不被形态判定拦下
{
  let seen = null;
  const client = createOAuthClient({
    upstreamFetch: async (url, init) => {
      seen = { body: JSON.parse(init.body) };
      return jsonResponse({ data: { Response: { Code: 0, AccessToken: accessToken } } });
    },
    warn: () => {},
  });

  await client.refreshOAuthToken({ mode: "oauth", source: "C:\\fake\\data.bin", token: accessToken, refreshToken: "" });
  ok(seen, "空 refreshToken 仍应发请求（保持原行为）");
  eq(seen.body.data.refreshToken, undefined, "空 refreshToken 不应写进请求体");
}

// 5b) 每次凭证请求可绑定代理快照；省略时继续交给 live 通道
{
  const dir = await mkdtemp(join(tmpdir(), "dsh-orcaterm-oauth-proxy-"));
  const proxyMode = "http://snapshot-proxy.example:8080";
  const seenModes = [];
  const client = createOAuthClient({
    overrideFile: join(dir, "refresh.json"),
    upstreamFetch: async (_url, _init, mode) => {
      seenModes.push(mode);
      return jsonResponse({ data: { Response: { Code: 0, AccessToken: makeJwt({ exp, userId: "user-1" }) } } });
    },
  });
  try {
    await client.refreshOAuthToken({
      mode: "oauth", source: "C:\\fake\\data.bin", token: accessToken, refreshToken, userId: "user-1",
    }, { proxyMode });
    await client.issueSessionToken({ mode: "session", cookie: "__Secure-ot_session=snapshot" }, { proxyMode });
    await client.issueSessionToken({ mode: "session", cookie: "__Secure-ot_session=live" });
    eq(seenModes, [proxyMode, proxyMode, undefined], "refresh/issue 应透传绑定代理，省略时保留 live 行为");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

// 6) 续期凭据覆盖文件遵循注入路径，轮换后写回同一文件
{
  const dir = await mkdtemp(join(tmpdir(), "dsh-orcaterm-oauth-"));
  const overrideFile = join(dir, "refresh.json");
  const fallbackRefresh = makeJwt({ exp: exp + 86400, typ: "refresh", userId: "user-1", nonce: "fallback" });
  const rotatedRefresh = makeJwt({ exp: exp + 86400, typ: "refresh", userId: "user-1", nonce: "rotated" });
  const nextToken = makeJwt({ exp, userId: "user-1", nonce: "next" });
  const cred = {
    mode: "oauth",
    source: "C:\\fake\\data.bin",
    token: accessToken,
    refreshToken,
    userId: "user-1",
  };
  const key = overrideKey(cred);
  await writeFile(overrideFile, JSON.stringify({
    version: 2,
    entries: { [key]: overrideEntry(cred, fallbackRefresh) },
  }), "utf8");
  try {
    const seen = [];
    const client = createOAuthClient({
      overrideFile,
      upstreamFetch: async (_url, init) => {
        seen.push(JSON.parse(init.body).data.refreshToken);
        if (seen.length === 1) {
          return jsonResponse({ data: { Response: { Error: { Code: "INVALID_REFRESH_TOKEN", Message: "invalid refresh token" } } } });
        }
        return jsonResponse({ data: { Response: { Code: 0, AccessToken: nextToken, RefreshToken: rotatedRefresh } } });
      },
    });
    const result = await client.refreshOAuthToken(cred);
    eq(seen, [refreshToken, fallbackRefresh], "应依次使用原始与覆盖文件中的 refresh token");
    eq(result.newRefreshToken, rotatedRefresh, "应返回轮换后的 refresh token");
    eq(Object.getOwnPropertySymbols(result), [], "override 重试结果不得暴露内部请求上下文的 Symbol");
    const diagnosticText = inspect(result, { showHidden: true, depth: null });
    ok(!diagnosticText.includes(accessToken), "override showHidden 诊断不得带出原始 access token");
    ok(!diagnosticText.includes(refreshToken), "override showHidden 诊断不得带出原始 refresh token");
    ok(!diagnosticText.includes(fallbackRefresh), "override showHidden 诊断不得带出回退 refresh token");
    ok(diagnosticText.includes(nextToken), "override showHidden 诊断仍可显示新 access token");
    ok(diagnosticText.includes(rotatedRefresh), "override showHidden 诊断仍可显示新 refresh token");
    const diagnostic = client.getLastRefresh();
    ok(!JSON.stringify(diagnostic).includes(fallbackRefresh), "lastRefresh 不得记录 override refresh token");
    ok(!JSON.stringify(diagnostic).includes(rotatedRefresh), "lastRefresh 不得记录轮换后的 refresh token");
    eq(
      JSON.parse(await readFile(overrideFile, "utf8")).entries[key].token,
      rotatedRefresh,
      "轮换凭据应写回同一身份槽位",
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

// 7) data.bin 只更新 token 相关字段，原子替换后不留临时文件/锁
{
  const dir = await mkdtemp(join(tmpdir(), "dsh-orcaterm-persist-"));
  const dataFile = join(dir, "data.bin");
  const original = {
    oauth_access_token: "old-access",
    oauth_refresh_token_v2: "old-refresh",
    oauth_expires_at: exp - 3600,
    userId: "user-1",
    theme: "dark",
    nested: { keep: true },
  };
  await writeFile(dataFile, JSON.stringify(original), "utf8");
  try {
    const nextToken = makeJwt({ exp: exp + 60, userId: "user-1" });
    const nextRefresh = makeJwt({ exp: exp + 86400, typ: "refresh", nonce: "new" });
    const client = createOAuthClient({ upstreamFetch: async () => jsonResponse({}) });
    eq(await client.persistDesktopOAuthTokens(dataFile, {
      token: nextToken,
      newRefreshToken: nextRefresh,
      exp: exp + 60,
      userId: "user-1",
    }), true, "token 变化时应回写 data.bin");
    const saved = JSON.parse(await readFile(dataFile, "utf8"));
    eq(saved.oauth_access_token, nextToken, "应更新 access token");
    eq(saved.oauth_refresh_token_v2, nextRefresh, "应更新轮换后的 refresh token");
    eq(saved.oauth_expires_at, (exp + 60) * 1000, "应写入毫秒有效期");
    eq(saved.userId, "user-1", "应保持同一账号身份");
    eq(saved.theme, original.theme, "无关配置必须保留");
    eq(saved.nested, original.nested, "嵌套无关字段必须保留");
    eq(await readdir(dir), ["data.bin"], "成功后不得遗留临时文件或锁文件");
    if (process.platform !== "win32") {
      eq((await stat(dataFile)).mode & 0o777, 0o600, "POSIX 下 data.bin 权限应为 0600");
    }
    eq(await client.persistDesktopOAuthTokens(dataFile, {
      token: nextToken,
      newRefreshToken: nextRefresh,
      exp: exp + 60,
      userId: "user-1",
    }), false, "相同 token 数据不应重复写入");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

// 8) 多实例并发回写时，较迟拿到锁的旧 token 不能覆盖较新 token
{
  const dir = await mkdtemp(join(tmpdir(), "dsh-orcaterm-persist-race-"));
  const dataFile = join(dir, "data.bin");
  await writeFile(dataFile, JSON.stringify({
    oauth_access_token: "old-access",
    oauth_refresh_token_v2: "old-refresh",
    oauth_expires_at: exp - 7200,
    keep: "latest-config",
  }), "utf8");
  try {
    const client = createOAuthClient({ upstreamFetch: async () => jsonResponse({}) });
    const older = { token: "older-access", newRefreshToken: "older-refresh", exp: exp + 60, userId: "u" };
    const middle = { token: "middle-access", newRefreshToken: "middle-refresh", exp: exp + 3600, userId: "u" };
    const newer = { token: "newer-access", newRefreshToken: "newer-refresh", exp: exp + 7200, userId: "u" };
    await Promise.all([
      client.persistDesktopOAuthTokens(dataFile, older),
      client.persistDesktopOAuthTokens(dataFile, newer),
      client.persistDesktopOAuthTokens(dataFile, middle),
    ]);
    const saved = JSON.parse(await readFile(dataFile, "utf8"));
    eq(saved.oauth_access_token, newer.token, "最终必须保留有效期最长的 access token");
    eq(saved.oauth_refresh_token_v2, newer.newRefreshToken, "refresh token 必须与最新 access token 一致");
    eq(saved.oauth_expires_at, newer.exp * 1000, "最终有效期必须来自最新 token");
    eq(saved.keep, "latest-config", "并发回写仍须保留无关字段");
    eq(await readdir(dir), ["data.bin"], "并发成功后不得遗留锁或临时文件");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

// 9) 等待锁期间其它实例更新的 JSON 必须在锁内重新读入
{
  const dir = await mkdtemp(join(tmpdir(), "dsh-orcaterm-persist-reread-"));
  const dataFile = join(dir, "data.bin");
  await writeFile(dataFile, JSON.stringify({
    oauth_access_token: "old-access",
    oauth_expires_at: exp - 3600,
    keep: "before",
  }), "utf8");
  try {
    const client = createOAuthClient({ upstreamFetch: async () => jsonResponse({}) });
    const release = await acquireFileLock(dataFile);
    const pending = client.persistDesktopOAuthTokens(dataFile, {
      token: "next-access",
      exp: exp + 60,
      userId: "next-user",
    });
    await writeFile(dataFile, JSON.stringify({
      oauth_access_token: "concurrent-access",
      oauth_expires_at: exp - 30,
      keep: "after",
      addedByOtherInstance: true,
    }), "utf8");
    await release();
    eq(await pending, true, "释放锁后应完成回写");
    const saved = JSON.parse(await readFile(dataFile, "utf8"));
    eq(saved.oauth_access_token, "next-access", "应写入本次续期结果");
    eq(saved.keep, "after", "必须保留等待锁期间其它实例更新的字段");
    eq(saved.addedByOtherInstance, true, "必须保留其它实例新增的字段");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

// 10) 即使 data.bin 缺少过期字段，JWT 内较新的 exp 也应阻止旧结果覆盖
{
  const dir = await mkdtemp(join(tmpdir(), "dsh-orcaterm-persist-jwt-exp-"));
  const dataFile = join(dir, "data.bin");
  const currentToken = makeJwt({ exp: exp + 7200, userId: "current" });
  await writeFile(dataFile, JSON.stringify({ oauth_access_token: currentToken, keep: true }), "utf8");
  try {
    const client = createOAuthClient({ upstreamFetch: async () => jsonResponse({}) });
    eq(await client.persistDesktopOAuthTokens(dataFile, {
      token: "older-access",
      exp: exp + 60,
      userId: "older",
    }), false, "JWT exp 较新时应拒绝旧 token 回写");
    const saved = JSON.parse(await readFile(dataFile, "utf8"));
    eq(saved.oauth_access_token, currentToken, "盘上较新的 JWT token 不得被覆盖");
    eq(saved.keep, true, "拒绝回写时不得修改任何字段");
    eq(await readdir(dir), ["data.bin"], "拒绝回写后仍须释放锁");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

// 11) 其它账号/来源的 override 不得作为回退；无身份绑定的旧扁平文件也不得使用。
{
  const dir = await mkdtemp(join(tmpdir(), "dsh-orcaterm-oauth-isolation-"));
  const overrideFile = join(dir, "refresh.json");
  const otherCred = {
    source: "C:\\fake\\data.bin",
    token: makeJwt({ exp, userId: "user-2" }),
    refreshToken: makeJwt({ exp: exp + 86400, typ: "refresh", userId: "user-2" }),
    userId: "user-2",
  };
  const otherKey = overrideKey(otherCred);
  const cred = { source: otherCred.source, token: accessToken, refreshToken, userId: "user-1" };
  await writeFile(overrideFile, JSON.stringify({
    version: 2,
    entries: { [otherKey]: overrideEntry(otherCred, otherCred.refreshToken) },
  }), "utf8");
  try {
    const seen = [];
    const client = createOAuthClient({
      overrideFile,
      upstreamFetch: async (_url, init) => {
        seen.push(JSON.parse(init.body).data.refreshToken);
        return jsonResponse({ data: { Response: { Error: { Code: "INVALID_REFRESH_TOKEN", Message: "invalid refresh token" } } } });
      },
    });
    const error = await expectReject(() => client.refreshOAuthToken(cred));
    ok(error, "原始 refresh 失败应抛错");
    eq(seen, [refreshToken], "不得发送其它账号的 override token");
    eq(JSON.parse(await readFile(overrideFile, "utf8")).entries[otherKey].token, otherCred.refreshToken, "其它账号槽位不得被改动");

    await writeFile(overrideFile, JSON.stringify({ token: otherCred.refreshToken, at: 1 }), "utf8");
    const legacyError = await expectReject(() => client.refreshOAuthToken(cred));
    ok(legacyError, "旧扁平 override 被忽略后仍应返回原始错误");
    eq(seen, [refreshToken, refreshToken], "旧扁平 override 不得跨账号回退");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

// 12) 不同账号并发轮换时，锁内重读合并，任何槽位都不能丢失。
{
  const dir = await mkdtemp(join(tmpdir(), "dsh-orcaterm-oauth-merge-"));
  const overrideFile = join(dir, "refresh.json");
  const creds = [
    {
      source: "C:\\fake\\data.bin",
      token: makeJwt({ exp, userId: "user-a" }),
      refreshToken: makeJwt({ exp: exp + 86400, typ: "refresh", userId: "user-a" }),
      userId: "user-a",
    },
    {
      source: "D:\\fake\\data.bin",
      token: makeJwt({ exp, userId: "user-b" }),
      refreshToken: makeJwt({ exp: exp + 86400, typ: "refresh", userId: "user-b" }),
      userId: "user-b",
    },
  ];
  const rotated = creds.map((cred) => makeJwt({ exp: exp + 86400, typ: "refresh", userId: cred.userId, nonce: cred.userId }));
  try {
    const client = createOAuthClient({
      overrideFile,
      upstreamFetch: async (_url, init) => {
        const sent = JSON.parse(init.body).data.refreshToken;
        const index = creds.findIndex((cred) => cred.refreshToken === sent);
        return jsonResponse({ data: { Response: {
          Code: 0,
          AccessToken: makeJwt({ exp, userId: creds[index].userId }),
          RefreshToken: rotated[index],
        } } });
      },
    });
    await Promise.all(creds.map((cred) => client.refreshOAuthToken(cred)));
    const saved = JSON.parse(await readFile(overrideFile, "utf8"));
    eq(Object.keys(saved.entries).length, 2, "并发轮换应合并为两个身份槽位");
    for (let i = 0; i < creds.length; i += 1) {
      eq(saved.entries[overrideKey(creds[i])].token, rotated[i], `账号 ${creds[i].userId} 的轮换 token 不得丢失或混用`);
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

// 13) 等待 override 锁期间其它实例新增的槽位，必须在锁内重新读入后合并。
{
  const dir = await mkdtemp(join(tmpdir(), "dsh-orcaterm-oauth-reread-"));
  const overrideFile = join(dir, "refresh.json");
  const cred = { source: "C:\\fake\\data.bin", token: accessToken, refreshToken, userId: "user-1" };
  const otherCred = { ...cred, userId: "user-2", refreshToken: makeJwt({ exp: exp + 86400, typ: "refresh", userId: "user-2" }) };
  const rotated = makeJwt({ exp: exp + 86400, typ: "refresh", userId: "user-1", nonce: "rotated" });
  await writeFile(overrideFile, JSON.stringify({ version: 2, entries: {} }), "utf8");
  try {
    const release = await acquireFileLock(overrideFile);
    const client = createOAuthClient({
      overrideFile,
      upstreamFetch: async () => jsonResponse({ data: { Response: { Code: 0, AccessToken: accessToken, RefreshToken: rotated } } }),
    });
    const pending = client.refreshOAuthToken(cred);
    await new Promise((resolve) => setTimeout(resolve, 30));
    await writeFile(overrideFile, JSON.stringify({
      version: 2,
      entries: { [overrideKey(otherCred)]: overrideEntry(otherCred, otherCred.refreshToken) },
    }), "utf8");
    await release();
    await pending;
    const saved = JSON.parse(await readFile(overrideFile, "utf8"));
    eq(Object.keys(saved.entries).length, 2, "锁内重读应保留等待期间新增的账号槽位");
    eq(saved.entries[overrideKey(cred)].token, rotated, "当前账号轮换结果应写入自己的槽位");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

// 14) 续期响应账号与请求身份不一致时，拒绝使用/保存。
{
  const dir = await mkdtemp(join(tmpdir(), "dsh-orcaterm-oauth-identity-"));
  const overrideFile = join(dir, "refresh.json");
  try {
    const client = createOAuthClient({
      overrideFile,
      upstreamFetch: async () => jsonResponse({ data: { Response: {
        Code: 0,
        AccessToken: makeJwt({ exp, userId: "other-user" }),
        RefreshToken: makeJwt({ exp: exp + 86400, typ: "refresh", userId: "other-user" }),
      } } }),
    });
    const error = await expectReject(() => client.refreshOAuthToken({
      source: "C:\\fake\\data.bin", token: accessToken, refreshToken, userId: "user-1",
    }));
    ok(/身份不匹配/.test(error?.message), "账号身份不匹配应明确拒绝");
    eq(await readdir(dir), [], "身份不匹配不得写出 override 文件");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

// 15) exp 相同但 token/refresh/userId 元组不同，不得覆盖盘上结果。
{
  const dir = await mkdtemp(join(tmpdir(), "dsh-orcaterm-oauth-equal-exp-"));
  const dataFile = join(dir, "data.bin");
  const current = {
    oauth_access_token: "current-access",
    oauth_refresh_token_v2: "current-refresh",
    oauth_expires_at: exp * 1000,
    userId: "u",
    keep: true,
  };
  await writeFile(dataFile, JSON.stringify(current), "utf8");
  try {
    const client = createOAuthClient({ upstreamFetch: async () => jsonResponse({}) });
    eq(await client.persistDesktopOAuthTokens(dataFile, {
      token: "different-access", newRefreshToken: current.oauth_refresh_token_v2, exp, userId: "u",
    }), false, "同 expiry 的不同 access token 必须拒绝");
    eq(await client.persistDesktopOAuthTokens(dataFile, {
      token: current.oauth_access_token, newRefreshToken: "different-refresh", exp, userId: "u",
    }), false, "同 expiry 的不同 refresh token 必须拒绝");
    eq(await client.persistDesktopOAuthTokens(dataFile, {
      token: current.oauth_access_token, newRefreshToken: current.oauth_refresh_token_v2, exp, userId: "other-user",
    }), false, "同 expiry 的不同 userId 必须拒绝");
    eq(JSON.parse(await readFile(dataFile, "utf8")), current, "拒绝时 data.bin 必须保持原样");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

// 16) 两个不同 token 元组并发回写相同 expiry 时，只能有一个获胜，不能混用组合。
{
  const dir = await mkdtemp(join(tmpdir(), "dsh-orcaterm-oauth-equal-race-"));
  const dataFile = join(dir, "data.bin");
  await writeFile(dataFile, JSON.stringify({
    oauth_access_token: "old-access",
    oauth_refresh_token_v2: "old-refresh",
    oauth_expires_at: (exp - 60) * 1000,
    userId: "u",
  }), "utf8");
  try {
    const client = createOAuthClient({ upstreamFetch: async () => jsonResponse({}) });
    const results = await Promise.all([
      client.persistDesktopOAuthTokens(dataFile, { token: "access-a", newRefreshToken: "refresh-a", exp, userId: "u" }),
      client.persistDesktopOAuthTokens(dataFile, { token: "access-b", newRefreshToken: "refresh-b", exp, userId: "u" }),
    ]);
    eq(results.filter(Boolean).length, 1, "相同 expiry 只能接受一个 token 元组");
    const saved = JSON.parse(await readFile(dataFile, "utf8"));
    ok(
      (saved.oauth_access_token === "access-a" && saved.oauth_refresh_token_v2 === "refresh-a") ||
      (saved.oauth_access_token === "access-b" && saved.oauth_refresh_token_v2 === "refresh-b"),
      "最终 access/refresh token 必须来自同一个获胜元组",
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

// 17) 桌面端切换账号后，旧账号在途续期结果即使 expiry 更新也不能回写。
{
  const dir = await mkdtemp(join(tmpdir(), "dsh-orcaterm-oauth-account-switch-"));
  const dataFile = join(dir, "data.bin");
  const current = {
    oauth_access_token: makeJwt({ exp: exp + 60, userId: "current-user" }),
    oauth_refresh_token_v2: "current-refresh",
    oauth_expires_at: (exp + 60) * 1000,
    userId: "current-user",
  };
  await writeFile(dataFile, JSON.stringify(current), "utf8");
  try {
    const client = createOAuthClient({ upstreamFetch: async () => jsonResponse({}) });
    eq(await client.persistDesktopOAuthTokens(dataFile, {
      token: makeJwt({ exp: exp + 3600, userId: "stale-user" }),
      newRefreshToken: "stale-refresh",
      exp: exp + 3600,
      userId: "stale-user",
    }), false, "跨账号在途结果必须拒绝");
    eq(JSON.parse(await readFile(dataFile, "utf8")), current, "跨账号拒绝时不得修改 data.bin");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

// 18) access JWT 账号优先于残留 metadata；二者冲突时不得把新账号 token 写进旧账号 data.bin。
{
  const dir = await mkdtemp(join(tmpdir(), "dsh-orcaterm-oauth-jwt-identity-"));
  const dataFile = join(dir, "data.bin");
  const current = {
    oauth_access_token: makeJwt({ exp: exp - 60, userId: "old-user" }),
    oauth_refresh_token_v2: "old-refresh",
    oauth_expires_at: (exp - 60) * 1000,
    userId: "old-user",
    keep: "unchanged",
  };
  await writeFile(dataFile, JSON.stringify(current), "utf8");
  try {
    const client = createOAuthClient({ upstreamFetch: async () => jsonResponse({}) });
    eq(await client.persistDesktopOAuthTokens(dataFile, {
      token: makeJwt({ exp: exp + 3600, userId: "new-user" }),
      newRefreshToken: "new-user-refresh",
      exp: exp + 3600,
      userId: "old-user",
    }), false, "JWT 与 next.userId 冲突时必须拒绝回写");
    eq(JSON.parse(await readFile(dataFile, "utf8")), current, "身份冲突时 data.bin 必须保持原样");
    eq(await readdir(dir), ["data.bin"], "身份冲突后仍须释放锁且不遗留临时文件");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

// 19) 磁盘 access JWT 已属于新账号时，旧账号在途结果不得借残留 userId metadata 覆盖。
{
  const dir = await mkdtemp(join(tmpdir(), "dsh-orcaterm-oauth-stale-metadata-"));
  const dataFile = join(dir, "data.bin");
  const current = {
    oauth_access_token: makeJwt({ exp: exp + 60, userId: "current-user" }),
    oauth_refresh_token_v2: "current-refresh",
    oauth_expires_at: (exp + 60) * 1000,
    userId: "stale-user",
    keep: "current-account",
  };
  await writeFile(dataFile, JSON.stringify(current), "utf8");
  try {
    const client = createOAuthClient({ upstreamFetch: async () => jsonResponse({}) });
    eq(await client.persistDesktopOAuthTokens(dataFile, {
      token: makeJwt({ exp: exp + 3600, userId: "stale-user" }),
      newRefreshToken: "stale-refresh",
      exp: exp + 3600,
      userId: "stale-user",
    }), false, "磁盘 JWT 已换账号时必须拒绝旧账号在途结果");
    eq(JSON.parse(await readFile(dataFile, "utf8")), current, "旧账号在途结果不得修改新账号 data.bin");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

// 20) JWT 与 metadata 一致的同账号续期仍可正常回写。
{
  const dir = await mkdtemp(join(tmpdir(), "dsh-orcaterm-oauth-same-account-"));
  const dataFile = join(dir, "data.bin");
  const current = {
    oauth_access_token: makeJwt({ exp: exp - 60, userId: "same-user" }),
    oauth_refresh_token_v2: "old-refresh",
    oauth_expires_at: (exp - 60) * 1000,
    userId: "same-user",
    keep: { value: true },
  };
  const nextToken = makeJwt({ exp: exp + 60, userId: "same-user" });
  await writeFile(dataFile, JSON.stringify(current), "utf8");
  try {
    const client = createOAuthClient({ upstreamFetch: async () => jsonResponse({}) });
    eq(await client.persistDesktopOAuthTokens(dataFile, {
      token: nextToken,
      newRefreshToken: "rotated-refresh",
      exp: exp + 60,
      userId: "same-user",
    }), true, "同账号续期必须允许回写");
    const saved = JSON.parse(await readFile(dataFile, "utf8"));
    eq(saved.oauth_access_token, nextToken, "同账号续期应更新 access token");
    eq(saved.oauth_refresh_token_v2, "rotated-refresh", "同账号续期应更新 refresh token");
    eq(saved.userId, "same-user", "同账号身份不得变化");
    eq(saved.keep, current.keep, "同账号回写仍须保留无关字段");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

// 21) 更换 access token 却完全没有身份依据时，不得假定属于盘上账号。
{
  const dir = await mkdtemp(join(tmpdir(), "dsh-orcaterm-oauth-missing-identity-"));
  const dataFile = join(dir, "data.bin");
  const current = {
    oauth_access_token: makeJwt({ exp: exp + 60, userId: "current-user" }),
    oauth_refresh_token_v2: "current-refresh",
    oauth_expires_at: (exp + 60) * 1000,
    userId: "current-user",
    keep: true,
  };
  await writeFile(dataFile, JSON.stringify(current), "utf8");
  try {
    const client = createOAuthClient({ upstreamFetch: async () => jsonResponse({}) });
    eq(await client.persistDesktopOAuthTokens(dataFile, {
      token: "identity-less-access",
      newRefreshToken: "unknown-refresh",
      exp: exp + 3600,
    }), false, "无 JWT userId 且无 metadata 的 access token 必须拒绝回写");
    eq(JSON.parse(await readFile(dataFile, "utf8")), current, "无身份依据时不得修改 data.bin");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

// 22) 等待锁期间桌面端已登出并清空身份，旧账号在途 refresh 结果不得复活令牌。
{
  const dir = await mkdtemp(join(tmpdir(), "dsh-orcaterm-oauth-logout-race-"));
  const dataFile = join(dir, "data.bin");
  const current = {
    oauth_access_token: makeJwt({ exp: exp - 60, userId: "stale-user" }),
    oauth_refresh_token_v2: "stale-refresh",
    oauth_expires_at: (exp - 60) * 1000,
    userId: "stale-user",
  };
  const loggedOut = {
    oauth_access_token: "",
    oauth_refresh_token_v2: "",
    oauth_expires_at: 0,
    userId: "",
    keep: "logged-out",
  };
  await writeFile(dataFile, JSON.stringify(current), "utf8");
  try {
    const client = createOAuthClient({ upstreamFetch: async () => jsonResponse({}) });
    const release = await acquireFileLock(dataFile);
    const pending = client.persistDesktopOAuthTokens(dataFile, {
      token: makeJwt({ exp: exp + 3600, userId: "stale-user" }),
      newRefreshToken: "stale-rotated-refresh",
      exp: exp + 3600,
      userId: "stale-user",
    });
    await writeFile(dataFile, JSON.stringify(loggedOut), "utf8");
    await release();
    eq(await pending, false, "锁内重读发现已登出时必须拒绝旧账号在途结果");
    eq(JSON.parse(await readFile(dataFile, "utf8")), loggedOut, "登出状态不得被旧 refresh 结果复活");
    eq(await readdir(dir), ["data.bin"], "拒绝回写后仍须释放锁且不遗留临时文件");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

// 23) 盘上 access token 已清空时，即使残留 refresh/userId metadata 也不得重建登录态。
{
  const dir = await mkdtemp(join(tmpdir(), "dsh-orcaterm-oauth-unknown-current-"));
  const dataFile = join(dir, "data.bin");
  try {
    const client = createOAuthClient({ upstreamFetch: async () => jsonResponse({}) });
    for (const current of [
      { keep: true },
      { oauth_access_token: "", oauth_refresh_token_v2: "", userId: "" },
      { oauth_access_token: null, oauth_refresh_token_v2: "old-refresh", userId: "stale-user" },
    ]) {
      await writeFile(dataFile, JSON.stringify(current), "utf8");
      eq(await client.persistDesktopOAuthTokens(dataFile, {
        token: makeJwt({ exp: exp + 3600, userId: "stale-user" }),
        newRefreshToken: "stale-rotated-refresh",
        exp: exp + 3600,
        userId: "stale-user",
      }), false, "盘上无现存 access token 时必须拒绝 OAuth 轮换回写");
      eq(JSON.parse(await readFile(dataFile, "utf8")), current, "登出状态时 data.bin 必须保持原样");
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

// 24) 首次保存轮换凭据时，override 文件尚不存在仍须正常创建。
{
  const dir = await mkdtemp(join(tmpdir(), "dsh-orcaterm-oauth-first-write-"));
  const overrideFile = join(dir, "refresh.json");
  const cred = { source: "C:\\fake\\data.bin", token: accessToken, refreshToken, userId: "user-1" };
  const rotated = makeJwt({ exp: exp + 86400, typ: "refresh", userId: "user-1", nonce: "first" });
  try {
    const client = createOAuthClient({
      overrideFile,
      upstreamFetch: async () => jsonResponse({ data: { Response: {
        Code: 0,
        AccessToken: makeJwt({ exp, userId: "user-1" }),
        RefreshToken: rotated,
      } } }),
    });
    const result = await client.refreshOAuthToken(cred);
    eq(result.newRefreshToken, rotated, "首次续期应正常返回轮换凭据");
    eq(JSON.parse(await readFile(overrideFile, "utf8")).entries[overrideKey(cred)].token, rotated, "首次写入仍须创建 override 槽位");
    eq(await readdir(dir), ["refresh.json"], "首次写入不得遗留锁或临时文件");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

// 25) 无 refresh 轮换的首次 access token 写入仍可正常完成。
{
  const dir = await mkdtemp(join(tmpdir(), "dsh-orcaterm-oauth-first-access-"));
  const dataFile = join(dir, "data.bin");
  const current = { keep: true };
  const nextToken = makeJwt({ exp, userId: "first-user" });
  await writeFile(dataFile, JSON.stringify(current), "utf8");
  try {
    const client = createOAuthClient({ upstreamFetch: async () => jsonResponse({}) });
    eq(await client.persistDesktopOAuthTokens(dataFile, {
      token: nextToken,
      exp,
      userId: "first-user",
    }), true, "首次 access token 写入不得被登出防护误伤");
    const saved = JSON.parse(await readFile(dataFile, "utf8"));
    eq(saved.oauth_access_token, nextToken, "首次写入应保存 access token");
    eq(saved.userId, "first-user", "首次写入应保存账号身份");
    eq(saved.keep, true, "首次写入仍须保留无关字段");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

// 26) console cookie 本身没有 access token，合法换 token 路径不受 data.bin 身份校验影响。
{
  const nextToken = makeJwt({ exp, userId: "console-user" });
  let seen = null;
  const client = createOAuthClient({
    upstreamFetch: async (url, init) => {
      seen = { url, body: JSON.parse(init.body), cookie: init.headers.cookie };
      return jsonResponse({ data: { Response: { Code: 0, AccessToken: nextToken } } });
    },
  });
  const result = await client.issueSessionToken({ mode: "console", cookie: "uin=1; skey=secret" });
  ok(/OAuthIssueAccessToken/.test(seen.url), "console 应继续走换 token 端点");
  eq(seen.cookie, "uin=1; skey=secret", "console 请求应携带 cookie");
  eq(result.token, nextToken, "无初始 access token 的 console 仍应正常换 token");
  eq(result.userId, "console-user", "console 换 token 应解析账号身份");
}

// 27) OAuth 轮换的锁内 access/refresh 必须与请求起点一致（含同账号重登）。
{
  const dir = await mkdtemp(join(tmpdir(), "dsh-orcaterm-oauth-request-start-"));
  const dataFile = join(dir, "data.bin");
  const current = {
    oauth_access_token: makeJwt({ exp: exp - 60, userId: "same-user", nonce: "before-request" }),
    oauth_refresh_token_v2: "before-request-refresh",
    oauth_expires_at: (exp - 60) * 1000,
    userId: "same-user",
    keep: true,
  };
  const nextToken = makeJwt({ exp: exp + 3600, userId: "same-user", nonce: "next" });
  const next = { token: nextToken, newRefreshToken: "next-refresh", exp: exp + 3600, userId: "same-user" };
  const expected = { token: current.oauth_access_token, refreshToken: current.oauth_refresh_token_v2 };
  await writeFile(dataFile, JSON.stringify(current), "utf8");
  try {
    const client = createOAuthClient({ upstreamFetch: async () => jsonResponse({}) });
    const changedStates = [
      {
        label: "access 已变化",
        value: { ...current, oauth_access_token: makeJwt({ exp: exp - 60, userId: "same-user", nonce: "new-access" }) },
      },
      {
        label: "refresh 已变化",
        value: { ...current, oauth_refresh_token_v2: "new-refresh" },
      },
      {
        label: "同账号已重新登录",
        value: {
          ...current,
          oauth_access_token: makeJwt({ exp: exp - 60, userId: "same-user", nonce: "relogin" }),
          oauth_refresh_token_v2: "relogin-refresh",
        },
      },
    ];
    for (const changed of changedStates) {
      await writeFile(dataFile, JSON.stringify(changed.value), "utf8");
      eq(await client.persistDesktopOAuthTokens(dataFile, next, expected), false, `${changed.label}时不得回写旧请求结果`);
      eq(JSON.parse(await readFile(dataFile, "utf8")), changed.value, `${changed.label}时 data.bin 必须保持桌面状态`);
    }
    await writeFile(dataFile, JSON.stringify(current), "utf8");
    eq(await client.persistDesktopOAuthTokens(dataFile, next, expected), true, "请求起点元组匹配时同账号轮换仍应成功");
    const saved = JSON.parse(await readFile(dataFile, "utf8"));
    eq(saved.oauth_access_token, nextToken, "匹配时应更新 access token");
    eq(saved.oauth_refresh_token_v2, next.newRefreshToken, "匹配时应更新 refresh token");
    eq(saved.keep, true, "匹配时仍须保留无关字段");
    eq(await readdir(dir), ["data.bin"], "起点校验失败/成功均不得遗留临时文件或锁");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

// 28) 生产两参数路径从 refresh 结果的 WeakMap 上下文获得等价请求起点校验。
{
  const dir = await mkdtemp(join(tmpdir(), "dsh-orcaterm-oauth-production-context-"));
  const dataFile = join(dir, "data.bin");
  const overrideFile = join(dir, "refresh.json");
  const current = {
    oauth_access_token: accessToken,
    oauth_refresh_token_v2: refreshToken,
    oauth_expires_at: (exp - 60) * 1000,
    userId: "user-1",
  };
  const nextToken = makeJwt({ exp: exp + 3600, userId: "user-1", nonce: "production-next" });
  const rotatedRefresh = makeJwt({ exp: exp + 86400, typ: "refresh", userId: "user-1", nonce: "production-rotated" });
  await writeFile(dataFile, JSON.stringify(current), "utf8");
  try {
    const client = createOAuthClient({
      overrideFile,
      upstreamFetch: async () => jsonResponse({ data: { Response: {
        Code: 0,
        AccessToken: nextToken,
        RefreshToken: rotatedRefresh,
      } } }),
    });
    const result = await client.refreshOAuthToken({
      mode: "oauth",
      source: dataFile,
      token: accessToken,
      refreshToken,
      userId: "user-1",
    });
    const relogged = {
      ...current,
      oauth_access_token: makeJwt({ exp: exp - 30, userId: "user-1", nonce: "production-relogin" }),
      oauth_refresh_token_v2: "production-relogin-refresh",
    };
    await writeFile(dataFile, JSON.stringify(relogged), "utf8");
    eq(await client.persistDesktopOAuthTokens(dataFile, result), false, "两参数生产路径也必须识别同账号重登");
    eq(JSON.parse(await readFile(dataFile, "utf8")), relogged, "内部起点校验失败时须保留桌面重登状态");
    await writeFile(dataFile, JSON.stringify(current), "utf8");
    eq(await client.persistDesktopOAuthTokens(dataFile, result), true, "内部起点匹配时两参数生产路径应正常回写");
    const saved = JSON.parse(await readFile(dataFile, "utf8"));
    eq(saved.oauth_access_token, nextToken, "生产路径应保存成功续期的 access token");
    eq(saved.oauth_refresh_token_v2, rotatedRefresh, "生产路径应保存成功轮换的 refresh token");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

// 29) 首次锁内校验后、beforeRename 重读期间桌面端变更，不得被陈旧结果覆盖。
{
  const scenarios = [
    {
      label: "仅修改主题",
      desktopValue: (value) => ({ ...value, theme: "light" }),
    },
    {
      label: "仅新增配置",
      desktopValue: (value) => ({ ...value, newDesktopConfig: { enabled: true } }),
    },
    {
      label: "仅修改 expiry",
      desktopValue: (value) => ({ ...value, oauth_expires_at: (exp - 30) * 1000 }),
    },
    {
      label: "仅修改 userId",
      desktopValue: (value) => ({ ...value, userId: "desktop-user" }),
    },
    {
      label: "仅修改嵌套配置",
      desktopValue: (value) => ({ ...value, nested: { keep: false, added: 1 } }),
    },
    {
      label: "登出",
      desktopRaw: JSON.stringify({
        oauth_access_token: "",
        oauth_refresh_token_v2: "",
        oauth_expires_at: 0,
        userId: "",
        keep: "logged-out",
      }),
    },
    {
      label: "切换账号",
      desktopRaw: JSON.stringify({
        oauth_access_token: makeJwt({ exp: exp - 30, userId: "desktop-user" }),
        oauth_refresh_token_v2: "desktop-refresh",
        oauth_expires_at: (exp - 30) * 1000,
        userId: "desktop-user",
        keep: "other-account",
      }),
    },
    { label: "非法 JSON", desktopRaw: "{" },
    { label: "删除 JSON", desktopRaw: null },
  ];
  for (const scenario of scenarios) {
    const dir = await mkdtemp(join(tmpdir(), "dsh-orcaterm-oauth-before-rename-"));
    const dataFile = join(dir, "data.bin");
    const current = {
      oauth_access_token: accessToken,
      oauth_refresh_token_v2: refreshToken,
      oauth_expires_at: (exp - 60) * 1000,
      userId: "user-1",
      theme: "dark",
      keep: "before",
      nested: { keep: true },
    };
    let desktopRaw;
    if ("desktopRaw" in scenario) {
      desktopRaw = scenario.desktopRaw;
    } else {
      desktopRaw = JSON.stringify(scenario.desktopValue(current));
    }
    await writeFile(dataFile, JSON.stringify(current), "utf8");
    try {
      const client = createOAuthClient({ upstreamFetch: async () => jsonResponse({}) });
      let dataReads = 0;
      await mockFsMethod("readFile", async (original, ...args) => {
        if (String(args[0]) !== dataFile) return original(...args);
        dataReads += 1;
        const snapshot = await original(...args);
        if (dataReads === 2) {
          // 第二次数据读取来自 beforeRename：先完成物理读取，再模拟桌面写入，
          // 并重新取得读取结果，确保校验看见桌面新状态而真正 rename 尚未发生。
          if (desktopRaw === null) await rm(dataFile);
          else await writeFile(dataFile, desktopRaw, "utf8");
          return original(...args);
        }
        return snapshot;
      }, async () => {
        eq(await client.persistDesktopOAuthTokens(dataFile, {
          token: makeJwt({ exp: exp + 3600, userId: "user-1", nonce: scenario.label }),
          newRefreshToken: `stale-refresh-${scenario.label}`,
          exp: exp + 3600,
          userId: "user-1",
        }), false, `${scenario.label}必须在 rename 前拒绝陈旧结果`);
        eq(dataReads, 2, `${scenario.label}必须经过锁内读取和 beforeRename 重读`);
      });
      if (desktopRaw === null) {
        eq(await readdir(dir), [], `${scenario.label}后不得遗留临时文件或锁`);
      } else {
        eq(await readFile(dataFile, "utf8"), desktopRaw, `${scenario.label}后必须保留桌面写入`);
        eq(await readdir(dir), ["data.bin"], `${scenario.label}后不得遗留临时文件或锁`);
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }
}

// 30) override 首次与回退均失败：保留两个错误，cause 指向回退错误的根因；
// 即使组合文案像凭证错误，结构化代理认证错误仍必须优先归因代理出口。
{
  const dir = await mkdtemp(join(tmpdir(), "dsh-orcaterm-oauth-combined-proxy-"));
  const overrideFile = join(dir, "refresh.json");
  const proxyMode = "http://proxy.invalid:8080";
  const fallbackRefresh = makeJwt({ exp: exp + 86400, typ: "refresh", userId: "user-1", nonce: "fallback-proxy" });
  const cred = { mode: "oauth", source: join(dir, "data.bin"), token: accessToken, refreshToken, userId: "user-1" };
  const proxyError = Object.assign(new Error("proxy authentication failed"), { code: "ERR_PROXY_AUTHENTICATION" });
  await writeFile(overrideFile, JSON.stringify({
    version: 2,
    entries: { [overrideKey(cred)]: overrideEntry(cred, fallbackRefresh) },
  }), "utf8");
  try {
    const seen = [];
    const client = createOAuthClient({
      overrideFile,
      upstreamFetch: async (_url, init) => {
        seen.push(JSON.parse(init.body).data.refreshToken);
        if (seen.length === 1) {
          return jsonResponse({ data: { Response: { Error: { Code: "INVALID_REFRESH_TOKEN", Message: "invalid refresh token" } } } });
        }
        throw proxyError;
      },
    });
    const error = await expectReject(() => client.refreshOAuthToken(cred, { proxyMode }));
    ok(error, "首次与 override 回退均失败应抛组合错误");
    eq(seen, [refreshToken, fallbackRefresh], "组合失败前必须实际尝试原始与 override refresh token");
    eq(error.errors?.length, 2, "error.errors 必须保留首次与回退两个错误");
    eq(error.errors[0].credentialCode, "INVALID_REFRESH_TOKEN", "首次错误必须保留其凭证归因");
    ok(error.errors[1] instanceof Error, "回退错误必须保留在 error.errors 中");
    eq(error.errors[1].cause, proxyError, "回退网络错误必须保留结构化代理根因");
    eq(error.cause, proxyError, "组合 cause 必须指向回退错误的 cause");
    ok(error.message.includes(error.errors[0].message), "组合文案必须保留首次失败");
    ok(error.message.includes(error.errors[1].message), "组合文案必须保留回退失败");
    ok(credentialErrorCode("", error.message), "构造一个仅看文案会误判为凭证错误的组合错误");

    const service = createService({
      config: { authMode: "console", uin: "123", skey: "test-only", proxy: "none", dshHome: dir, configFile: join(dir, "config.json") },
      warn: () => {},
    });
    eq(service.recordProxyFailure(cred, proxyMode, error), true, "结构化代理认证必须优先于 credential-like 组合文案");
    eq(service.getProxyCooldown(cred, proxyMode)?.reason, error.message, "代理出口冷却必须记录组合失败原因");
    const ordinaryCredentialError = Object.assign(new Error("invalid refresh token"), { credentialCode: "INVALID_REFRESH_TOKEN" });
    eq(service.recordProxyFailure(cred, proxyMode, ordinaryCredentialError), false, "普通凭证错误仍不得写成代理出口冷却");
    eq(service.getProxyCooldown(cred, proxyMode)?.reason, error.message, "普通凭证错误不得覆盖已有代理冷却");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

// 31) override 回退错误没有 cause 时，组合 cause 应直接指向回退错误本身。
{
  const dir = await mkdtemp(join(tmpdir(), "dsh-orcaterm-oauth-combined-fallback-"));
  const overrideFile = join(dir, "refresh.json");
  const fallbackRefresh = makeJwt({ exp: exp + 86400, typ: "refresh", userId: "user-1", nonce: "fallback-rejected" });
  const cred = { mode: "oauth", source: join(dir, "data.bin"), token: accessToken, refreshToken, userId: "user-1" };
  await writeFile(overrideFile, JSON.stringify({
    version: 2,
    entries: { [overrideKey(cred)]: overrideEntry(cred, fallbackRefresh) },
  }), "utf8");
  try {
    const seen = [];
    const client = createOAuthClient({
      overrideFile,
      upstreamFetch: async (_url, init) => {
        seen.push(JSON.parse(init.body).data.refreshToken);
        return seen.length === 1
          ? jsonResponse({ data: { Response: { Error: { Code: "INVALID_REFRESH_TOKEN", Message: "invalid refresh token" } } } })
          : jsonResponse({ data: { Response: { Error: { Code: "FALLBACK_REJECTED", Message: "fallback refresh rejected" } } } });
      },
    });
    const error = await expectReject(() => client.refreshOAuthToken(cred));
    ok(error, "两次上游拒绝应抛组合错误");
    eq(seen, [refreshToken, fallbackRefresh], "必须按顺序完成两次 refresh 尝试");
    eq(error.errors?.length, 2, "两次上游拒绝都须保留在 error.errors");
    eq(error.errors[0].credentialCode, "INVALID_REFRESH_TOKEN", "首次上游拒绝必须保留");
    ok(/fallback refresh rejected/.test(error.errors[1].message), "回退上游拒绝必须保留");
    eq(error.errors[1].cause, undefined, "该回退错误本身没有 cause");
    eq(error.cause, error.errors[1], "无下级 cause 时组合 cause 必须指向回退错误本身");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

// 32) acquireToken 的真实失败分支必须把结构化代理认证错误记到代理出口冷却，
// 而不是凭证冷却；全局 fetch 替身保证不发真实网络。
{
  const dir = await mkdtemp(join(tmpdir(), "dsh-orcaterm-oauth-acquire-proxy-"));
  const originalFetch = globalThis.fetch;
  const proxyError = Object.assign(new Error("proxy authentication failed"), { code: "ERR_PROXY_AUTHENTICATION" });
  let calls = 0;
  globalThis.fetch = async () => {
    calls += 1;
    throw proxyError;
  };
  try {
    const service = createService({
      config: {
        authMode: "session",
        cookie: "__Secure-ot_session=test-only",
        desktopAuth: false,
        proxy: "none",
        dshHome: dir,
        configFile: join(dir, "config.json"),
      },
      warn: () => {},
    });
    await service.ready();
    const cred = await service.resolveCredential();
    ok(cred?.mode === "session", "占位 session 凭证必须进入候选链");
    const error = await expectReject(() => service.acquireToken({ force: true, proxyMode: "none" }));
    ok(error, "代理认证失败应使 acquireToken 失败");
    eq(calls, 1, "占位代理错误只应触发一次换 token 请求");
    const cooldown = service.getProxyCooldown(cred, "none");
    ok(cooldown && /proxy authentication failed/.test(cooldown.reason), "真实 acquireToken 分支必须登记代理出口冷却");
    eq(service.getProxyCooldown(cred, "http://other-proxy.invalid:8080"), null, "代理出口冷却不得污染其它代理通道");
  } finally {
    globalThis.fetch = originalFetch;
    await rm(dir, { recursive: true, force: true });
  }
}

console.log(`OAUTH TOKEN TESTS PASSED (${checks} checks)`);
