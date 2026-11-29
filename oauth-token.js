/**
 * 桌面端 OAuth token 续期与会话换 token。
 * 从 service.js 拆出：refreshOAuthToken / persistDesktopOAuthTokens / issueSessionToken。
 *
 * lastRefresh 只用于面板展示「上次续期」诊断，因此随模块保存，经 getLastRefresh 暴露。
 */
import { createHash } from "node:crypto";
import { readFile, mkdir } from "node:fs/promises";
import { homedir } from "node:os";
import { join, dirname } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { parseJwt } from "./jwt.js";
import { refreshTokenStatus } from "./credentials.js";
import { ISSUE_URL, ORIGIN, REFRESH_URL } from "./upstream-endpoints.js";
import { UA, credentialErrorCode } from "./protocol.js";
import { withFileLock, writeFileAtomic } from "./file-lock.js";

/** 「本地刷新凭据不可用」的稳定错误码，供降级链按类归因（不要靠文案匹配）。 */
export const LOCAL_REFRESH_UNAVAILABLE = "LOCAL_REFRESH_UNAVAILABLE";

const sha256 = (value) => createHash("sha256").update(String(value), "utf8").digest("hex");

// 请求起点只保存在 WeakMap 中，避免结果对象的属性/符号暴露原始凭证。
const oauthRequestContexts = new WeakMap();

class DesktopOAuthStateChangedError extends Error {
  constructor() {
    super("桌面端登录态已变化，已拒绝回写 OAuth token");
    this.name = "DesktopOAuthStateChangedError";
    this.code = "DESKTOP_OAUTH_STATE_CHANGED";
  }
}

function tokenTuple(accessToken, refreshToken) {
  return [
    typeof accessToken === "string" ? accessToken : "",
    typeof refreshToken === "string" ? refreshToken : "",
  ];
}

function desktopTokenTuple(json) {
  return tokenTuple(json?.oauth_access_token, json?.oauth_refresh_token_v2);
}

function sameTokenTuple(left, right) {
  return Boolean(left && right && left[0] === right[0] && left[1] === right[1]);
}

function refreshIdentity(cred) {
  const source = String(cred?.source || "");
  const userId = String(cred?.userId || "") || String(parseJwt(cred?.token)?.userId || "");
  const refreshToken = typeof cred?.refreshToken === "string" ? cred.refreshToken : "";
  const refreshTokenHash = sha256(refreshToken);
  const key = sha256(JSON.stringify([source, userId, refreshTokenHash]));
  return { key, source, userId, refreshTokenHash };
}

function emptyOverrideStore() {
  return { version: 2, entries: {} };
}

function parseOverrideStore(raw) {
  try {
    const parsed = JSON.parse(raw);
    if (parsed?.version === 2 && parsed.entries && typeof parsed.entries === "object" && !Array.isArray(parsed.entries)) {
      return parsed;
    }
  } catch {}
  // 旧版扁平 { token, at } 没有账号/来源绑定，不能安全地分配给任一账号，因此忽略。
  return emptyOverrideStore();
}

async function readOverrideStore(refreshFile) {
  try {
    return parseOverrideStore(await readFile(refreshFile, "utf8"));
  } catch {
    return emptyOverrideStore();
  }
}

function selectedOverride(store, identity) {
  const entry = store.entries?.[identity.key];
  if (!entry || typeof entry.token !== "string" || !entry.token) return null;
  if (
    entry.source !== identity.source || entry.userId !== identity.userId ||
    entry.refreshTokenHash !== identity.refreshTokenHash
  ) return null;
  return entry;
}

async function persistRefreshOverride(refreshFile, identity, token, at) {
  await mkdir(dirname(refreshFile), { recursive: true });
  await withFileLock(refreshFile, async (assertOwnership) => {
    // 全局文件按身份分槽；锁内重读合并，避免并发账号互相覆盖。
    const parsed = await readOverrideStore(refreshFile);
    const current = selectedOverride(parsed, identity);
    if (current && Number(current.at) > at && current.token !== token) return;
    parsed.entries[identity.key] = {
      source: identity.source,
      userId: identity.userId,
      refreshTokenHash: identity.refreshTokenHash,
      token,
      at,
    };
    await writeFileAtomic(refreshFile, JSON.stringify(parsed), 0o600, { beforeRename: assertOwnership });
  });
}

function expiryMs(value) {
  if (typeof value === "number" && Number.isFinite(value)) {
    return value > 1e12 ? Math.floor(value) : Math.floor(value * 1000);
  }
  if (typeof value === "string" && value.trim()) {
    const numeric = Number(value);
    if (Number.isFinite(numeric)) return expiryMs(numeric);
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return null;
}

/**
 * @param {{ upstreamFetch: Function, warn?: (msg: string) => void, getRuntime?: () => object, overrideFile?: string }} deps
 */
export function createOAuthClient({ upstreamFetch, warn = () => {}, getRuntime = () => ({}), overrideFile } = {}) {
  let lastRefresh = null;

/** 调 OAuthRefreshToken 换桌面端 token。 */
async function refreshOAuthToken(cred, { proxyMode } = {}) {
  // 刷新凭据形态判定：data.bin 里的 oauth_refresh_token_v2 是桌面端加密密文（非 JWT）时，
  // 发请求必然被服务端判 INVALID_REFRESH_TOKEN，反而把「插件解不开密文」误写成「服务端作废登录态」。
  // 这类值直接不发请求，按「本地刷新凭据不可用」归因。
  const refreshStatus = refreshTokenStatus(cred?.refreshToken);
  if (refreshStatus.reason !== "ok" && refreshStatus.reason !== "empty") {
    const err = new Error(
      `本地刷新凭据不可用（data.bin 里的 oauth_refresh_token_v2 形态不合法：${refreshStatus.reason}，` +
        "桌面端以加密密文保存，插件没有解密能力），无法用它自动续期 —— 这不代表服务端把登录态作废。" +
        "请优先在设置面板点「启动 OrcaTerm」走 CDP 活 token；若 OrcaTerm 自身登录态也已失效，再在 OrcaTerm 窗口重新登录一次。"
    );
    err.credentialCode = LOCAL_REFRESH_UNAVAILABLE;
    throw err;
  }

  const envHome = typeof process.env.DSH_HOME === "string" ? process.env.DSH_HOME.trim() : "";
  const refreshFile = overrideFile || join(envHome || join(homedir(), ".dsh"), "orcaterm-connect-refresh.json");
  const identity = refreshIdentity(cred);
  const requestTuple = tokenTuple(cred?.token, cred?.refreshToken);
  let override = selectedOverride(await readOverrideStore(refreshFile), identity);

  const attempt = async (refreshToken) => {
    let res;
    try {
      res = await upstreamFetch(REFRESH_URL, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          origin: "https://orcaterm.com",
          referer: "https://orcaterm.com/",
          "user-agent": UA,
        },
        body: JSON.stringify({
          action: "OAuthRefreshToken",
          data: { accessToken: cred.token, ...(refreshToken ? { refreshToken } : {}) },
        }),
        timeoutMs: 30000,
      }, proxyMode);
    } catch (error) {
      const wrapped = new Error(`无法连接 ${REFRESH_URL}：${error?.message ?? error}`);
      wrapped.cause = error;
      throw wrapped;
    }

    const text = await res.text();
    let json;
    try { json = JSON.parse(text); } catch { throw new Error(`续期响应不是 JSON：${text.slice(0, 160)}`); }

    const r = json?.data?.Response;
    if (!r || r.Error || (r.Code != null && r.Code !== 0)) {
      const code = String(r?.Error?.Code ?? r?.Error?.Message ?? r?.Message ?? "");
      // 上游拒绝这枚 refresh 凭据：只能说明「插件手里这份刷新凭据不被接受」，
      // 不能断言服务端把登录态整体作废 —— 桌面端此刻可能仍是登录状态、CDP 活 token 照样能用。
      // 因此文案只说本地不可用，并先引导去走 CDP 主路径，重登是最后一步。
      const dead = /invalid[_\s-]?refresh[_\s-]?token/i.test(code) || /invalid[_\s-]?refresh/i.test(String(r?.Error?.Message ?? ""));
      const head = `凭证续期失败（${r?.Error?.Message || r?.Message || `Code ${r?.Code}`}）${dead ? "，服务端返回 INVALID_REFRESH_TOKEN" : ""}`;
      const err = new Error(
        dead
          ? `${head}：本地刷新凭据不可用（服务端不接受插件手里这份 refresh 凭据），插件无法用 data.bin 自动续期；这不代表登录态已整体作废。请优先在设置面板点「启动 OrcaTerm」走 CDP 活 token；若 OrcaTerm 窗口里的登录态也已失效，再在 OrcaTerm 窗口重新登录一次（微信扫码），登录成功后插件自动跟上，无需改配置。`
          : `${head}。续期未成功，可能 OrcaTerm 自身登录态已失效 —— 请在 OrcaTerm 窗口重新登录一次；或改用网页 Cookie。`
      );
      if (dead) err.credentialCode = credentialErrorCode("", "INVALID_REFRESH_TOKEN") || "INVALID_REFRESH_TOKEN";
      throw err;
    }
    if (!r.AccessToken) throw new Error(`续期未返回 token：${text.slice(0, 160)}`);

    const payload = parseJwt(r.AccessToken);
    const responseUserId = payload?.userId != null ? String(payload.userId) : "";
    if (identity.userId && responseUserId && responseUserId !== identity.userId) {
      throw new Error("续期响应账号身份不匹配，已拒绝保存或使用该 token");
    }
    const exp = payload?.exp ?? Math.floor(Date.now() / 1000) + Number(r.ExpiresIn || 7200);
    const result = {
      token: r.AccessToken,
      exp,
      userId: payload?.userId ?? cred.userId,
      newRefreshToken: typeof r.RefreshToken === "string" && r.RefreshToken ? r.RefreshToken : null,
      responseKeys: Object.keys(r),
    };
    // 原始请求起点用于识别请求前已切账号/重登，不能挂在结果对象上暴露凭证。
    oauthRequestContexts.set(result, Object.freeze(requestTuple));
    return result;
  };

  let next;
  try {
    // 两个字段一起发：access token 过期但 refresh token 仍有效时也能续上。
    next = await attempt(cred.refreshToken || "");
  } catch (firstError) {
    // refresh token 可能已被轮换（data.bin 不更新）：用上次成功续期保存的新 refresh token 再试一次。
    if (override && override.token !== cred.refreshToken) {
      try {
        next = await attempt(override.token);
        override = null;
      } catch (secondError) {
        const combined = new Error(`${firstError.message}；且回退的 refresh token 也失败：${secondError.message}`);
        combined.cause = secondError?.cause ?? secondError;
        combined.errors = [firstError, secondError];
        throw combined;
      }
    } else {
      throw firstError;
    }
  }

  if (next.newRefreshToken && next.newRefreshToken !== cred.refreshToken) {
    // 服务端轮换了 refresh token：按 source/userId/原 refresh 指纹分槽保存。
    try {
      await persistRefreshOverride(refreshFile, identity, next.newRefreshToken, Date.now());
    } catch {
      // 覆盖文件写入失败不影响本次已验证的续期结果。
    }
  }
  lastRefresh = {
    at: new Date().toISOString(),
    rotated: Boolean(next.newRefreshToken && next.newRefreshToken !== cred.refreshToken),
    responseKeys: next.responseKeys,
  };
  return next;
}

/**
 * 把续期结果回写桌面端 data.bin（仅在服务端轮换了新 refresh token 时）。
 *
 * 服务端换 token 会同时轮换 refresh token，而桌面端自己仍保存旧值；插件若只把新 token
 * 放在自己这边，桌面端下次刷新就会失败并掉登录（用户视角：在插件里用过之后，
 * OrcaTerm 的会话/登录态就断了）。因此这里做「读-改-写」：只覆盖 token 相关键、
 * 保留其它字段，临时文件 + rename 原子替换。
 *
 * @param {string} source data.bin 路径
 * @param {object} next 续期结果
 * @param {object} [expected] 请求起点凭据；省略时从 refresh 结果的 WeakMap 上下文读取
 */
async function persistDesktopOAuthTokens(source, next, expected) {
  const path = String(source || "");
  if (!path.toLowerCase().endsWith("data.bin")) return false;
  const exp = Number(next.exp);
  if (!Number.isFinite(exp)) return false;
  const expMs = expiryMs(exp);
  const requestTuple = oauthRequestContexts.get(next);
  const expectedTuple = expected === undefined
    ? requestTuple
    : tokenTuple(expected?.token ?? expected?.accessToken, expected?.refreshToken);

  return withFileLock(path, async (assertOwnership) => {
    // 必须在锁内重新读取：另一实例可能刚写入新 token 或更新了其它配置字段。
    let json;
    try {
      json = JSON.parse(await readFile(path, "utf8"));
    } catch {
      return false;
    }
    if (!json || typeof json !== "object" || Array.isArray(json)) return false;

    // 仅回写顶层 OAuth 字段，因此浅拷贝即可保留完整语义快照供 rename 前逐字段比较。
    const lockedSnapshot = { ...json };
    const lockedTuple = desktopTokenTuple(json);
    // OAuth 轮换只属于请求起点那份登录态；同账号重登也会更换 access/refresh 元组。
    if (next.newRefreshToken && expectedTuple && !sameTokenTuple(lockedTuple, expectedTuple)) return false;

    const currentPayload = parseJwt(json.oauth_access_token);
    const storedExpMs = expiryMs(json.oauth_expires_at);
    const tokenExpMs = expiryMs(currentPayload?.exp);
    const currentExpMs = storedExpMs == null ? tokenExpMs
      : tokenExpMs == null ? storedExpMs : Math.max(storedExpMs, tokenExpMs);
    // 过期时间更长的 token 更新；迟到的旧续期结果不能把它回退掉。
    if (currentExpMs != null && currentExpMs > expMs) return false;

    const currentJwtUserId = currentPayload?.userId != null ? String(currentPayload.userId) : "";
    const currentMetadataUserId = json.userId != null ? String(json.userId) : "";
    // 盘上 JWT 与 metadata 冲突时，账号身份不明，不能借残留 metadata 放行旧账号结果。
    if (currentJwtUserId && currentMetadataUserId && currentJwtUserId !== currentMetadataUserId) return false;
    const currentUserId = currentJwtUserId || currentMetadataUserId;
    const currentAccess = typeof json.oauth_access_token === "string" ? json.oauth_access_token.trim() : "";
    // OAuth 轮换回写必须仍针对盘上现存的登录态。桌面端登出会清空 access token；
    // 此时即使残留 userId metadata，旧账号在途 refresh 结果也不能重建 token/refresh。
    // 无 newRefreshToken 的首次/console 换 token 写入不受此限制。
    if (next.newRefreshToken && !currentAccess) return false;
    const nextAccess = next.token || json.oauth_access_token || "";
    const nextRefresh = next.newRefreshToken || json.oauth_refresh_token_v2 || "";
    const nextPayload = parseJwt(next.token);
    const nextJwtUserId = nextPayload?.userId != null ? String(nextPayload.userId) : "";
    const nextMetadataUserId = next.userId != null ? String(next.userId) : "";
    // access JWT 是账号强身份；metadata 只在 JWT 缺少 userId 时兜底，冲突一律拒绝。
    if (nextJwtUserId && nextMetadataUserId && nextJwtUserId !== nextMetadataUserId) return false;
    // 没有新 access token 时可沿用盘上身份；否则不能把无身份 token 假定为同账号。
    const nextUserId = nextJwtUserId || nextMetadataUserId || (!next.token ? currentUserId : "");
    if (next.token && !nextUserId) return false;
    // 刷新期间桌面端可能已切换账号；旧账号的续期结果不能写进新账号 data.bin。
    if (currentUserId && nextUserId && currentUserId !== nextUserId) return false;
    const currentTuple = [json.oauth_access_token || "", json.oauth_refresh_token_v2 || "", currentUserId];
    const nextTuple = [nextAccess, nextRefresh, nextUserId];
    // exp 相同时无法判断哪个响应更晚；token/userId 元组不同则保守保留盘上结果，
    // 避免并发回写把较新的同 expiry token 或轮换 refresh token 覆盖成旧组合。
    if (currentExpMs === expMs && currentTuple.some((value, index) => value !== nextTuple[index])) return false;

    const unchanged =
      (next.token ? json.oauth_access_token === next.token : true) &&
      (next.newRefreshToken ? json.oauth_refresh_token_v2 === next.newRefreshToken : true) &&
      Number(json.oauth_expires_at) === expMs &&
      (!next.userId || json.userId === String(next.userId));
    if (unchanged) return false;

    if (next.token) json.oauth_access_token = next.token;
    if (next.newRefreshToken) json.oauth_refresh_token_v2 = next.newRefreshToken;
    json.oauth_expires_at = expMs;
    if (nextUserId) json.userId = nextUserId;

    const beforeRename = async () => {
      await assertOwnership();
      // 桌面进程不参与插件锁：rename 前重读完整 JSON 语义快照，任何字段变化都拒绝合并，
      // 包括无关配置、userId、expiry 与 token。最后这次读取与 rename 之间仍有理论窗口。
      let latest;
      try {
        latest = JSON.parse(await readFile(path, "utf8"));
      } catch {
        throw new DesktopOAuthStateChangedError();
      }
      if (!isDeepStrictEqual(lockedSnapshot, latest)) {
        throw new DesktopOAuthStateChangedError();
      }
    };
    try {
      await writeFileAtomic(path, JSON.stringify(json), 0o600, { beforeRename });
    } catch (error) {
      if (error instanceof DesktopOAuthStateChangedError) return false;
      throw error;
    }
    return true;
  });
}

/** 用 __Secure-ot_session 换 AccessToken。 */
async function issueSessionToken(cred, { proxyMode } = {}) {
  let res;
  try {
    res = await upstreamFetch(ISSUE_URL, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        origin: ORIGIN,
        referer: `${ORIGIN}/terminal`,
        "user-agent": UA,
        cookie: cred.cookie,
      },
      body: JSON.stringify({ action: "OAuthIssueAccessToken", data: {} }),
      timeoutMs: 30000,
    }, proxyMode);
  } catch (error) {
    const wrapped = new Error(`无法连接 ${ORIGIN}：${error?.message ?? error}`);
    wrapped.cause = error;
    throw wrapped;
  }

  const text = await res.text();
  let json;
  try { json = JSON.parse(text); } catch { throw new Error(`续期响应不是 JSON：${text.slice(0, 160)}`); }

  const r = json?.data?.Response;
  if (!r || r.Error) {
    throw new Error(`凭证续期失败（${r?.Error?.Message || text.slice(0, 120)}）。可能是登录状态已过期 —— 请重新获取 __Secure-ot_session。`);
  }
  if (!r.AccessToken) throw new Error(`续期未返回 token：${text.slice(0, 160)}`);

  const payload = parseJwt(r.AccessToken);
  const exp = payload?.exp ?? Math.floor(Date.now() / 1000) + Number(r.ExpiresIn || 7200);
  return { token: r.AccessToken, exp, userId: payload?.userId };
}

  return {
    refreshOAuthToken,
    persistDesktopOAuthTokens,
    issueSessionToken,
    getLastRefresh: () => lastRefresh,
    resetLastRefresh: () => { lastRefresh = null; },
  };
}
